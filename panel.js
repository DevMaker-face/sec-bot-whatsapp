'use strict';

/**
 * panel.js — Panel local de configuración y control de INSE AI.
 *
 * Servidor HTTP sin dependencias pesadas (solo `http` + `qrcode` opcional) que
 * expone una interfaz web (panel-ui.html) para:
 *   - Ver estado de la conexión de WhatsApp, QR de vinculación y métricas.
 *   - Pausar/reanudar respuestas y reconectar la sesión.
 *   - Editar la configuración (se guarda en .env y se aplica en caliente).
 *   - Ver y aprobar/rechazar proveedores.
 *   - Revisar el aprendizaje implícito (intent_learning), interacciones y logs.
 *
 * Seguridad: escucha por defecto en 127.0.0.1 y exige token (PANEL_TOKEN; si
 * no está definido se genera uno aleatorio por sesión y se muestra en consola).
 */

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const { Writable } = require('stream');

const MAX_BODY_BYTES = 64 * 1024;
const LOG_RING_MAX = 800;
const LOG_RING = [];
const UI_FILE = path.join(__dirname, 'panel-ui.html');

// ---------------------------------------------------------------------------
// Logger con buffer circular para la pestaña de registros
// ---------------------------------------------------------------------------

function pushLog(entry) {
  LOG_RING.push(entry);
  while (LOG_RING.length > LOG_RING_MAX) LOG_RING.shift();
}

function createLogger(level = 'info') {
  const ring = new Writable({
    write(chunk, _enc, cb) {
      const text = chunk.toString();
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          pushLog({
            ts: obj.time || Date.now(),
            level: obj.level,
            msg: obj.msg || '',
            extra: Object.fromEntries(
              Object.entries(obj).filter(([k]) => !['time', 'level', 'msg', 'pid', 'hostname'].includes(k))
            )
          });
        } catch (_) {
          pushLog({ ts: Date.now(), level: 30, msg: line.trim(), extra: {} });
        }
      }
      cb();
    }
  });
  return pino({ level }, pino.multistream([{ stream: process.stdout }, { stream: ring }]));
}

function getLogs(limit = 200) {
  const lim = Math.max(1, Math.min(LOG_RING_MAX, Number(limit) || 200));
  return LOG_RING.slice(-lim);
}

// ---------------------------------------------------------------------------
// Esquema de configuración editable (claves de .env)
// ---------------------------------------------------------------------------

const CONFIG_SCHEMA = [
  // Grupos
  {
    key: 'GROUP_REPLY_MODE',
    label: 'Modo de respuesta en grupos',
    group: 'Grupos',
    type: 'select',
    options: ['intent', 'mention', 'all'],
    default: 'intent',
    help: 'intent = por intención del mensaje (recomendado); mention = solo menciones/respuestas/comandos; all = pregunta del rubro.'
  },
  {
    key: 'ALLOWED_GROUPS',
    label: 'Grupos permitidos',
    group: 'Grupos',
    type: 'csv',
    default: '',
    help: 'IDs de grupo separados por coma (ej: 120363...@g.us). Vacío = todos los grupos.'
  },
  { key: 'ONBOARDING_ON_ADD', label: 'Entrevista a nuevos miembros', group: 'Grupos', type: 'bool', default: '1' },
  { key: 'WELCOME_DM', label: 'Mensaje de bienvenida por privado', group: 'Grupos', type: 'bool', default: '1' },

  // Interacción por intención
  { key: 'INTENT_MIN_CONFIDENCE', label: 'Confianza mínima para responder', group: 'Intención', type: 'number', default: '0.75', min: 0.3, max: 0.99, step: 0.05 },
  { key: 'INTENT_USER_COOLDOWN_MS', label: 'Espera por usuario (ms)', group: 'Intención', type: 'number', default: '3000', min: 0 },
  { key: 'INTENT_MAX_PER_CHAT', label: 'Máximo de respuestas por chat', group: 'Intención', type: 'number', default: '8', min: 1 },
  { key: 'INTENT_WINDOW_MS', label: 'Ventana anti-flood (ms)', group: 'Intención', type: 'number', default: '60000', min: 10000 },
  { key: 'INTENT_CONTINUATION_MS', label: 'Continuidad conversacional (ms)', group: 'Intención', type: 'number', default: '120000', min: 0 },
  {
    key: 'INTENT_WAIT_HUMAN_MS',
    label: 'Espera antes de responder consulta técnica (ms)',
    group: 'Intención',
    type: 'number',
    default: '45000',
    min: 0,
    help: 'Da tiempo a que humanos del grupo respondan primero. 0 = responde de inmediato. La búsqueda de proveedor no espera.'
  },
  { key: 'INTENT_THREAD_IDLE_MS', label: 'Cierre de hilo por inactividad (ms)', group: 'Intención', type: 'number', default: '180000', min: 1000 },
  { key: 'INTENT_THREAD_NO_INTEREST_MS', label: 'Cierre de hilo por desinterés (ms)', group: 'Intención', type: 'number', default: '90000', min: 1000 },
  { key: 'INTENT_LEARNING', label: 'Aprendizaje implícito de señales', group: 'Intención', type: 'bool', default: '1' },

  // Respuestas
  { key: 'DISABLE_TYPING_SIMULATION', label: 'Desactivar simulación de escritura', group: 'Respuestas', type: 'bool', default: '0' },
  { key: 'MAX_BUBBLES', label: 'Máximo de burbujas por respuesta', group: 'Respuestas', type: 'number', default: '4', min: 1, max: 10 },
  { key: 'BUBBLE_MAX_LEN', label: 'Largo máximo de burbuja', group: 'Respuestas', type: 'number', default: '650', min: 200, max: 4000 },
  { key: 'TYPING_MIN_MS', label: 'Tipeo mínimo (ms)', group: 'Respuestas', type: 'number', default: '700', min: 0 },
  { key: 'TYPING_PER_CHAR_MS', label: 'Tipeo por carácter (ms)', group: 'Respuestas', type: 'number', default: '35', min: 0 },
  { key: 'TYPING_MAX_MS', label: 'Tipeo máximo (ms)', group: 'Respuestas', type: 'number', default: '5000', min: 0 },
  { key: 'SEND_GAP_MS', label: 'Pausa entre envíos (ms)', group: 'Respuestas', type: 'number', default: '800', min: 0 },
  { key: 'SEND_JITTER_MS', label: 'Jitter de envío (ms)', group: 'Respuestas', type: 'number', default: '500', min: 0 },
  { key: 'GLOBAL_SEND_GAP_MS', label: 'Pausa global entre envíos (ms)', group: 'Respuestas', type: 'number', default: '250', min: 0 },
  { key: 'RESEARCH_TIMEOUT_MS', label: 'Espera investigación web (ms)', group: 'Respuestas', type: 'number', default: '90000', min: 15000 },
  { key: 'DM_COOLDOWN_MS', label: 'Cooldown de moderación por DM (ms)', group: 'Respuestas', type: 'number', default: '86400000', min: 0 },

  // Administración
  {
    key: 'ADMIN_NUMBERS',
    label: 'Números administradores',
    group: 'Administración',
    type: 'csv',
    default: '',
    help: 'Números separados por coma solo con dígitos (ej: 56912345678).'
  },
  { key: 'OWNER_NUMBER', label: 'Número propietario', group: 'Administración', type: 'csv', default: '' },
  { key: 'BOT_NAME', label: 'Nombre del bot', group: 'Administración', type: 'text', default: 'INSE AI' },
  { key: 'LOG_LEVEL', label: 'Nivel de logs', group: 'Administración', type: 'select', options: ['debug', 'info', 'warn', 'error', 'silent'], default: 'info' },

  // Inteligencia
  { key: 'GEMINI_MODEL', label: 'Modelo principal', group: 'Inteligencia', type: 'text', default: 'gemini-3.6-flash' },
  { key: 'GEMINI_FALLBACK_MODEL', label: 'Modelo de respaldo', group: 'Inteligencia', type: 'text', default: 'gemini-3.5-flash-lite' },
  {
    key: 'GEMINI_THINKING_LEVEL',
    label: 'Nivel de razonamiento',
    group: 'Inteligencia',
    type: 'select',
    options: ['', 'MINIMAL', 'LOW', 'MEDIUM', 'HIGH'],
    default: '',
    help: 'Vacío = usa el nivel por tarea (LOW técnico, MINIMAL clasificación).'
  },
  {
    key: 'GEMINI_API_KEY',
    label: 'API key de Gemini',
    group: 'Inteligencia',
    type: 'secret',
    default: '',
    help: 'Se guarda en .env. Por seguridad nunca se muestra; déjala en blanco para no cambiarla.'
  }
];

const SCHEMA_BY_KEY = new Map(CONFIG_SCHEMA.map((item) => [item.key, item]));

function rawEnv(key) {
  const item = SCHEMA_BY_KEY.get(key);
  const value = process.env[key];
  if (value !== undefined && value !== '') return value;
  return item?.default ?? '';
}

function configPayload() {
  return CONFIG_SCHEMA.map((item) => {
    if (item.type === 'secret') {
      return {
        key: item.key,
        label: item.label,
        group: item.group,
        type: item.type,
        help: item.help || '',
        value: '',
        configured: Boolean(process.env[item.key])
      };
    }
    return {
      key: item.key,
      label: item.label,
      group: item.group,
      type: item.type,
      options: item.options,
      min: item.min,
      max: item.max,
      step: item.step,
      help: item.help || '',
      value: rawEnv(item.key)
    };
  });
}

function normalizeConfigValue(item, raw) {
  if (item.type === 'bool') {
    if (raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on') return '1';
    if (raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off' || raw === '') return '0';
    return null;
  }
  const str = String(raw ?? '').trim();
  if (item.type === 'number') {
    const n = Number(str);
    if (!Number.isFinite(n)) return null;
    let v = n;
    if (Number.isFinite(item.min)) v = Math.max(item.min, v);
    if (Number.isFinite(item.max)) v = Math.min(item.max, v);
    return String(v);
  }
  if (item.type === 'select') {
    return item.options.includes(str) ? str : null;
  }
  if (item.type === 'csv') {
    return str.replace(/[\r\n]+/g, ' ').slice(0, 2000);
  }
  if (item.type === 'secret') {
    return str.replace(/[\r\n]+/g, '').slice(0, 500);
  }
  return str.replace(/[\r\n]+/g, ' ').slice(0, 300);
}

function encodeEnvValue(value) {
  return /[\s#"']/.test(value) ? JSON.stringify(value) : value;
}

function updateEnvFile(envPath, updates) {
  let content = '';
  try {
    content = fs.readFileSync(envPath, 'utf8');
  } catch (_) {
    content = '';
  }
  const lines = content ? content.replace(/\r\n/g, '\n').split('\n') : [];
  for (const [key, value] of Object.entries(updates)) {
    const line = `${key}=${encodeEnvValue(value)}`;
    const activeRe = new RegExp(`^\\s*${key}\\s*=`);
    const commentedRe = new RegExp(`^\\s*#\\s*${key}\\s*=`);
    const activeIdx = lines.findIndex((l) => activeRe.test(l));
    if (activeIdx >= 0) {
      lines[activeIdx] = line;
      continue;
    }
    const commentedIdx = lines.findIndex((l) => commentedRe.test(l));
    if (commentedIdx >= 0) {
      lines[commentedIdx] = line;
      continue;
    }
    lines.push(line);
  }
  fs.writeFileSync(envPath, lines.join('\n'), 'utf8');
}

// ---------------------------------------------------------------------------
// Utilidades HTTP
// ---------------------------------------------------------------------------

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch (_) {
    return false;
  }
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Cuerpo demasiado grande'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (_) {
        reject(Object.assign(new Error('JSON inválido'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function normalizeSimpleJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const [userPart, server] = jid.split('@');
  if (!server) return jid;
  const user = userPart.split(':')[0];
  return user && server ? `${user}@${server}` : jid;
}

function isValidSimpleJid(jid) {
  return /^\d{5,20}@s\.whatsapp\.net$/.test(jid);
}

// ---------------------------------------------------------------------------
// Render de QR (opcional si está instalado `qrcode`)
// ---------------------------------------------------------------------------

let QRCode = null;
try {
  // eslint-disable-next-line global-require
  QRCode = require('qrcode');
} catch (_) {
  QRCode = null;
}
let qrCache = { text: '', dataUrl: null };

async function renderQr(text) {
  if (!text || !QRCode) return null;
  if (qrCache.text === text) return qrCache.dataUrl;
  try {
    const dataUrl = await QRCode.toDataURL(text, { width: 350, margin: 2 });
    qrCache = { text, dataUrl };
    return dataUrl;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Servidor del panel
// ---------------------------------------------------------------------------

function createPanelServer({
  bot = null,
  getBot = null,
  accountManager = null,
  logger = pino({ level: 'silent' }),
  envPath = path.join(__dirname, '.env'),
  reloadConfig = null,
  host = process.env.PANEL_HOST || '127.0.0.1',
  port = Number(process.env.PANEL_PORT || 3010),
  token = process.env.PANEL_TOKEN || ''
} = {}) {
  const resolveBot = () => {
    if (typeof getBot === 'function') return getBot();
    if (accountManager && typeof accountManager.getActive === 'function') return accountManager.getActive();
    return bot;
  };

  if (!resolveBot()) throw new Error('El panel requiere una instancia del bot (o un accountManager/getBot)');
  const authToken = token || crypto.randomBytes(18).toString('hex');
  const generatedToken = !token;

  // Si se generó un token aleatorio (no se definió PANEL_TOKEN), persístelo en .env
  // para que no se pierda entre reinicios y el usuario pueda recuperarlo.
  if (generatedToken) {
    try {
      updateEnvFile(envPath, { PANEL_TOKEN: authToken });
      process.env.PANEL_TOKEN = authToken;
    } catch (_) {
      /* no crítico: el token seguirá funcionando en esta sesión */
    }
  }
  let boundUrl = '';

  const isAuthorized = (req, url) => {
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ') && safeEqual(header.slice(7).trim(), authToken)) return true;
    const alt = String(req.headers['x-panel-token'] || '');
    if (alt && safeEqual(alt, authToken)) return true;
    const q = url.searchParams.get('token');
    if (q && safeEqual(q, authToken)) return true;
    return false;
  };

  async function buildStatus() {
    const b = resolveBot();
    const snapshot =
      typeof b.getStatusSnapshot === 'function'
        ? b.getStatusSnapshot()
        : {
            state: b.paused ? 'paused' : 'unknown',
            connected: Boolean(b.sock?.user),
            paused: Boolean(b.paused),
            stopped: Boolean(b.stopped),
            uptimeSec: 0,
            botJids: [],
            botName: b.config?.botName || 'INSE AI',
            qrText: b.lastQr?.text || null
          };
    let stats = null;
    let pendingProviders = 0;
    try {
      stats = await b.db.getStats();
      pendingProviders = (await b.db.listPendingProviders()).length;
    } catch (_) {
      stats = stats || null;
    }
    let qr = null;
    if (snapshot.qrText) {
      qr = await renderQr(snapshot.qrText);
      if (!qr) qr = snapshot.qrText;
    }
    const { qrText, ...botInfo } = snapshot;
    void qrText;
    return {
      ok: true,
      bot: botInfo,
      qr,
      stats,
      pendingProviders,
      config: {
        groupReplyMode: b.config?.groupReplyMode || 'intent',
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
        model: process.env.GEMINI_MODEL || 'gemini-3.6-flash',
        node: process.version
      }
    };
  }

  async function applyConfigUpdates(updates) {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw Object.assign(new Error('Se esperaba { updates: { CLAVE: valor } }'), { status: 400 });
    }
    const changes = {};
    const applied = [];
    for (const [key, raw] of Object.entries(updates)) {
      const item = SCHEMA_BY_KEY.get(key);
      if (!item) throw Object.assign(new Error(`Configuración desconocida: ${key}`), { status: 400 });
      const value = normalizeConfigValue(item, raw);
      if (value === null) throw Object.assign(new Error(`Valor inválido para ${key}`), { status: 400 });
      if (item.type === 'secret' && !value) continue;
      changes[key] = value;
      applied.push(key);
    }
    if (!applied.length) return { applied: [], items: configPayload() };

    updateEnvFile(envPath, changes);
    for (const [key, value] of Object.entries(changes)) {
      process.env[key] = value;
      if (key === 'GEMINI_API_KEY' || key === 'GOOGLE_API_KEY') {
        try {
          require('./gemini').resetClientForTests();
        } catch (_) {
          /* noop */
        }
      }
      if (key === 'LOG_LEVEL' && typeof logger.level === 'string') logger.level = value;
    }
    const b = resolveBot();
    if (typeof reloadConfig === 'function') {
      const fresh = reloadConfig();
      if (b && b.config) Object.assign(b.config, fresh);
      if (b && b.contextTracker && fresh.intent) {
        b.contextTracker.idleMs = fresh.intent.threadIdleMs;
        b.contextTracker.noInterestMs = fresh.intent.threadNoInterestMs;
      }
    }
    logger.info({ keys: applied }, 'Configuración actualizada desde el panel');
    return { applied, items: configPayload() };
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(UI_FILE);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(html);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('No se pudo cargar la interfaz: ' + err.message);
      }
      return;
    }

    if (!pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('No encontrado');
      return;
    }

    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { ok: false, error: 'No autorizado. Ingresa el token del panel.' });
      return;
    }

    try {
      if (method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, await buildStatus());
        return;
      }

      if (method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, { ok: true, items: configPayload() });
        return;
      }

      if ((method === 'PUT' || method === 'POST') && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const result = await applyConfigUpdates(body.updates);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'GET' && pathname === '/api/config/export') {
        const items = configPayload();
        const exportData = {};
        for (const item of items) {
          if (item.type === 'secret') continue; // nunca exportar secretos reales
          exportData[item.key] = item.value;
        }
        sendJson(res, 200, {
          ok: true,
          exportedAt: new Date().toISOString(),
          config: exportData,
          note: 'Los campos marcados como secretos (API keys, tokens, contraseñas) no se exportan por seguridad.'
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/config/import') {
        const body = await readJsonBody(req);
        if (!body || !body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
          throw Object.assign(new Error('Se esperaba { config: { CLAVE: valor } }'), { status: 400 });
        }
        const result = await applyConfigUpdates({ updates: body.config });
        sendJson(res, 200, { ok: true, imported: Object.keys(body.config).length, ...result });
        return;
      }

      if (method === 'POST' && pathname === '/api/control') {
        const body = await readJsonBody(req);
        const action = String(body.action || '');
        if (action === 'pause') {
          if (typeof bot.pause === 'function') resolveBot().pause();
          else bot.paused = true;
          sendJson(res, 200, { ok: true, action, status: await buildStatus() });
          return;
        }
        if (action === 'resume') {
          if (typeof bot.resume === 'function') resolveBot().resume();
          else bot.paused = false;
          sendJson(res, 200, { ok: true, action, status: await buildStatus() });
          return;
        }
        if (action === 'reconnect') {
          if (typeof bot.reconnect !== 'function') throw Object.assign(new Error('Reconexión no soportada'), { status: 501 });
          await resolveBot().reconnect();
          sendJson(res, 200, { ok: true, action, status: await buildStatus() });
          return;
        }
        sendJson(res, 400, { ok: false, error: `Acción desconocida: ${action}` });
        return;
      }

      if (method === 'GET' && pathname === '/api/providers') {
        const list = await resolveBot().db.listProviders({ limit: 200 });
        sendJson(res, 200, { ok: true, providers: list });
        return;
      }

      const providerAction = pathname.match(/^\/api\/providers\/(\d+)\/(approve|reject)$/);
      if (method === 'POST' && providerAction) {
        const id = Number(providerAction[1]);
        const approve = providerAction[2] === 'approve';
        const p = await resolveBot().db.setProviderPro(id, approve ? 1 : 0, approve ? 'active' : 'rejected');
        if (!p) {
          sendJson(res, 404, { ok: false, error: `No existe el proveedor #${id}` });
          return;
        }
        const jid = normalizeSimpleJid(p.user_id || '');
        if (isValidSimpleJid(jid) && typeof resolveBot().sendDM === 'function') {
          try {
            await resolveBot().sendDM(
              jid,
              approve
                ? `🎉 ¡Buenas noticias! Tu ficha de proveedor *${p.company || p.name}* fue verificada y ahora tiene el distintivo ⭐ *Proveedor Pro* en el directorio de INSE AI.`
                : 'Tu ficha de proveedor fue retirada del directorio de INSE AI. Si crees que es un error, contacta a un administrador del grupo.'
            );
          } catch (_) {
            /* no crítico */
          }
        }
        sendJson(res, 200, { ok: true, provider: p });
        return;
      }

      if (method === 'GET' && pathname === '/api/signals') {
        const rows = await resolveBot().db.listIntentSignals({ scope: 'global', limit: 300 });
        sendJson(res, 200, { ok: true, signals: rows });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/signals') {
        await resolveBot().db.clearIntentSignals({ scope: 'global' });
        resolveBot()._learnedCache = null;
        sendJson(res, 200, { ok: true, cleared: true });
        return;
      }

      if (method === 'GET' && pathname === '/api/interactions') {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 60));
        const rows = await resolveBot().db.getRecentInteractions(limit);
        sendJson(res, 200, { ok: true, interactions: rows });
        return;
      }

      if (method === 'GET' && pathname === '/api/logs') {
        const limit = Math.max(1, Math.min(400, Number(url.searchParams.get('limit')) || 200));
        sendJson(res, 200, { ok: true, logs: getLogs(limit) });
        return;
      }

      if (method === 'GET' && pathname === '/api/accounts') {
        sendJson(res, 200, {
          ok: true,
          accounts: accountManager ? accountManager.list() : [],
          active: accountManager ? accountManager.activeId : null
        });
        return;
      }

      const sel = pathname.match(/^\/api\/accounts\/([^\/]+)\/select$/);
      if (method === 'POST' && sel) {
        if (!accountManager) {
          sendJson(res, 400, { ok: false, error: 'Gestión de cuentas no disponible' });
          return;
        }
        const ok = accountManager.setActive(sel[1]);
        if (!ok) {
          sendJson(res, 404, { ok: false, error: `Cuenta no encontrada: ${sel[1]}` });
          return;
        }
        sendJson(res, 200, { ok: true, active: sel[1] });
        return;
      }

      if (method === 'GET' && pathname === '/api/groups') {
        const b = resolveBot();
        let groups = [];
        if (b && typeof b.getParticipatingGroups === 'function') {
          groups = await b.getParticipatingGroups();
        }
        sendJson(res, 200, { ok: true, groups, count: groups.length });
        return;
      }

      if (method === 'GET' && pathname === '/api/onboarding/pending') {
        const b = resolveBot();
        const chatId = url.searchParams.get('chatId') || '';
        let pending = [];
        if (b && typeof b.getPendingOnboarding === 'function' && chatId) {
          pending = b.getPendingOnboarding(chatId);
        }
        sendJson(res, 200, { ok: true, chatId, pending, count: pending.length });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Ruta no encontrada' });
    } catch (err) {
      const status = Number(err?.status) || 500;
      if (status >= 500) logger.warn({ err: err?.message, pathname }, 'Error atendiendo el panel');
      sendJson(res, status, { ok: false, error: err?.message || 'Error interno' });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        sendJson(res, 500, { ok: false, error: err?.message || 'Error interno' });
      } catch (_) {
        /* respuesta ya enviada */
      }
    });
  });

  return {
    server,
    token: authToken,
    generatedToken,
    get url() {
      return boundUrl;
    },
    async start() {
      await new Promise((resolve, reject) => {
        const onError = (err) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          resolve();
        });
      });
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : port;
      const shownHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
      boundUrl = `http://${shownHost}:${actualPort}`;
      console.log('');
      console.log('╔═══════════════════════════════════════════════════════════════════╗');
      console.log('║  PANEL DE CONTROL INSE AI                                        ║');
      console.log('║  URL: ' + boundUrl + (generatedToken ? '  '.repeat(Math.max(0, 40 - boundUrl.length)) + '║' : '║'));
      console.log('║  Token de acceso: ' + authToken + (generatedToken ? '  '.repeat(Math.max(0, 30 - authToken.length)) + '║' : '║'));
      if (generatedToken) {
        console.log('║  ⚠ El token se guardó en .env (PANEL_TOKEN) para no perderlo.   ║');
      }
      console.log('╚═══════════════════════════════════════════════════════════════════╝');
      console.log('');
      return boundUrl;
    },
    async stop() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    }
  };
}

module.exports = {
  createPanelServer,
  createLogger,
  getLogs,
  configPayload,
  updateEnvFile,
  CONFIG_SCHEMA
};
