'use strict';

/**
 * index.js — Orquestador de INSE AI (Chatbot Agéntico para Instaladores SEC Chile).
 *
 * Responsabilidades:
 *  - Conexión y sesión persistente de WhatsApp vía Baileys (QR en terminal).
 *  - Moderación activa anti-spam (enlaces externos y vcards) con aviso + DM.
 *  - Onboarding automático de nuevos miembros (bienvenida + entrevista por DM).
 *  - Respuesta técnica con RAG normativo (Pliegos RIC) y simulación humana (typing/delay/burbujas).
 *  - Matchmaking comercial y entrega de contactos EXCLUSIVAMENTE por DM.
 *  - Negociación/registro de proveedores por DM.
 *  - Escalación inteligente a especialistas (tabla de reputación).
 *  - Investigación autónoma web (manuales/fichas) cuando ningún humano responde en el grupo.
 *  - Gamificación: reacciones 👍/👎, Voltios de Comunidad y rangos.
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const pino = require('pino');
const { Database, DEFAULT_DB_FILE } = require('./database');
const gemini = require('./gemini');
const security = require('./security');
const specialties = require('./specialties');
const context = require('./context');

// Baileys 7.x es ESM-only: se carga con import() dinámico desde CommonJS (ver docs/migration/v7).
let _baileysPromise = null;
function loadBaileys() {
  if (!_baileysPromise) {
    _baileysPromise = import('@whiskeysockets/baileys').then((mod) => ({
      makeWASocket: mod.makeWASocket || mod.default,
      useMultiFileAuthState: mod.useMultiFileAuthState,
      fetchLatestBaileysVersion: mod.fetchLatestBaileysVersion,
      DisconnectReason: mod.DisconnectReason,
      Browsers: mod.Browsers,
      makeCacheableSignalKeyStore: mod.makeCacheableSignalKeyStore
    }));
  }
  return _baileysPromise;
}

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------

function parseCsv(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function onlyDigits(v) {
  return String(v || '').replace(/\D/g, '');
}

function loadConfig(overrides = {}) {
  const env = process.env;
  const typingEnabled = env.DISABLE_TYPING_SIMULATION !== '1';
  // Modo de respuesta en grupos: intent (por defecto, según intención del usuario),
  // mention (solo menciones/respuestas/comandos) o all (preguntas del rubro).
  const rawGroupMode = String(env.GROUP_REPLY_MODE || 'intent').toLowerCase();
  const groupReplyMode = ['intent', 'mention', 'all'].includes(rawGroupMode) ? rawGroupMode : 'intent';
  const cfg = {
    accountId: env.ACCOUNT_ID || 'default',
    specialty: env.SPECIALTY || 'sec',
    botName: env.BOT_NAME || 'INSE AI',
    sessionsDir: env.SESSIONS_DIR || path.join(__dirname, 'sessions'),
    dbPath: env.DATABASE_PATH || DEFAULT_DB_FILE,
    ownerNumbers: parseCsv(env.OWNER_NUMBER || env.ADMIN_NUMBERS).map(onlyDigits).filter(Boolean),
    adminNumbers: [...new Set([...parseCsv(env.ADMIN_NUMBERS).map(onlyDigits), ...parseCsv(env.OWNER_NUMBER).map(onlyDigits)].filter(Boolean))],
    allowedGroups: parseCsv(env.ALLOWED_GROUPS),
    groupReplyMode,
    groupReplyAll: groupReplyMode === 'all',
    // Enrutador de intenciones para grupos (sin comandos ni mención obligatoria)
    intent: {
      minConfidence: Math.min(0.99, Math.max(0.3, Number(env.INTENT_MIN_CONFIDENCE || 0.75))),
      perUserCooldownMs: Math.max(0, Number(env.INTENT_USER_COOLDOWN_MS || 3000)),
      maxPerChat: Math.max(1, Number(env.INTENT_MAX_PER_CHAT || 8)),
      windowMs: Math.max(10000, Number(env.INTENT_WINDOW_MS || 60000)),
      continuationMs: Math.max(0, Number(env.INTENT_CONTINUATION_MS || 120000)),
      // Espera antes de responder una consulta no dirigida al bot: deja que los
      // humanos del grupo respondan primero (0 = responde de inmediato).
      waitForHumanMs: Math.max(0, Number(env.INTENT_WAIT_HUMAN_MS ?? 45000)),
      // Cierre de hilos de tema: por inactividad o por desinterés (un solo participante).
      threadIdleMs: Math.max(1000, Number(env.INTENT_THREAD_IDLE_MS || 180000)),
      threadNoInterestMs: Math.max(1000, Number(env.INTENT_THREAD_NO_INTEREST_MS || 90000)),
      // Aprendizaje de señales implícitas de los usuarios (insistencia, rechazo)
      learningEnabled: env.INTENT_LEARNING !== '0'
    },
    researchTimeoutMs: Math.max(15000, Number(env.RESEARCH_TIMEOUT_MS || 90000)),
    bubbleMaxLen: Math.max(200, Number(env.BUBBLE_MAX_LEN || 650)),
    maxBubbles: Math.max(1, Number(env.MAX_BUBBLES || 4)),
    typing: {
      enabled: typingEnabled,
      minMs: Number(env.TYPING_MIN_MS || 700),
      perCharMs: Number(env.TYPING_PER_CHAR_MS || 35),
      maxMs: Number(env.TYPING_MAX_MS || 5000),
      bubbleMaxMs: Number(env.TYPING_BUBBLE_MAX_MS || 2200)
    },
    // Anti-ban: separación mínima entre envíos con jitter (Baileys no limita el ritmo por sí solo)
    pacing: {
      enabled: typingEnabled,
      chatGapMs: Math.max(0, Number(env.SEND_GAP_MS || 800)),
      jitterMs: Math.max(0, Number(env.SEND_JITTER_MS || 500)),
      globalGapMs: Math.max(0, Number(env.GLOBAL_SEND_GAP_MS || 250))
    },
    dmCooldownMs: Number(env.DM_COOLDOWN_MS || 24 * 60 * 60 * 1000),
    welcomeDm: env.WELCOME_DM !== '0',
    onboardingOnAdd: env.ONBOARDING_ON_ADD !== '0'
  };
  return { ...cfg, ...overrides };
}

// ---------------------------------------------------------------------------
// Helpers puros (JIDs, contenido de mensajes)
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isGroupJid(jid) {
  return typeof jid === 'string' && jid.endsWith('@g.us');
}

function isStatusBroadcast(jid) {
  return typeof jid === 'string' && (jid === 'status@broadcast' || jid.endsWith('@newsletter'));
}

function normalizeJid(jid) {
  if (!jid || typeof jid !== 'string') return '';
  const [userPart, server] = jid.split('@');
  if (!server) return jid;
  const user = userPart.split(':')[0];
  if (!user || !server) return jid;
  return `${user}@${server}`;
}

function jidDigits(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return onlyDigits(jid.split('@')[0].split(':')[0]);
}

function unwrapContent(message) {
  let m = message;
  let guard = 0;
  while (m && guard++ < 6) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else if (m.editedMessage?.message) m = m.editedMessage.message;
    else break;
  }
  return m || null;
}

function getContextInfo(content) {
  if (!content) return null;
  const fields = [
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'documentMessage',
    'audioMessage',
    'stickerMessage',
    'contactMessage',
    'contactsArrayMessage',
    'locationMessage'
  ];
  for (const f of fields) {
    if (content[f] && content[f].contextInfo) return content[f].contextInfo;
  }
  return null;
}

function extractContent(content) {
  const contextInfo = getContextInfo(content);
  const base = { text: '', type: 'unknown', contextInfo };
  if (!content) return base;

  if (typeof content.conversation === 'string') {
    return { ...base, text: content.conversation, type: 'text' };
  }
  if (content.extendedTextMessage) {
    return { ...base, text: content.extendedTextMessage.text || '', type: 'text' };
  }
  if (content.imageMessage) {
    return { ...base, text: content.imageMessage.caption || '', type: 'image', mimetype: content.imageMessage.mimetype };
  }
  if (content.videoMessage) {
    return { ...base, text: content.videoMessage.caption || '', type: 'video', mimetype: content.videoMessage.mimetype };
  }
  if (content.documentMessage) {
    return {
      ...base,
      text: content.documentMessage.caption || '',
      type: 'document',
      fileName: content.documentMessage.fileName || '',
      mimetype: content.documentMessage.mimetype
    };
  }
  if (content.audioMessage) return { ...base, type: 'audio' };
  if (content.stickerMessage) return { ...base, type: 'sticker' };
  if (content.contactMessage || content.contactsArrayMessage) {
    const name =
      content.contactMessage?.displayName ||
      content.contactsArrayMessage?.contacts?.[0]?.displayName ||
      'contacto';
    return { ...base, type: 'vcard', text: name };
  }
  if (content.locationMessage || content.liveLocationMessage) {
    return { ...base, type: 'location', text: content.locationMessage?.name || '' };
  }
  if (content.reactionMessage) {
    return {
      ...base,
      type: 'reaction',
      reactionKey: content.reactionMessage.key || null,
      reactionText: content.reactionMessage.text || ''
    };
  }
  if (content.protocolMessage || content.senderKeyDistributionMessage) {
    return { ...base, type: 'protocol' };
  }
  return base;
}

const POSITIVE_REACTIONS = ['👍', '❤️', '❤', '🙏', '💪', '✅', '🔥', '👏', '😍', '🤝', '💯', '👌'];
const NEGATIVE_REACTIONS = ['👎', '❌', '😡', '🤬', '💩'];

const GREETING_REGEX = /^\s*(hola|holi|buenas|buenos\s+d[ií]as|buenas\s+tardes|buenas\s+noches|hey|saludos|qu[eé]\s+tal)[\s!.,😊👋🙌]*$/i;
const THANKS_REGEX = /^\s*(gracias|muchas\s+gracias|se\s+agradece|thanks|ok\s+gracias|vale\s+gracias)[\s!.,🙏😊]*$/i;

// Respuestas cortas normalizadas (sin tildes ni mayúsculas) para los flujos guiados
function normAnswer(text) {
  return security
    .normalizeText(String(text || ''))
    .replace(/[¡!¿?.,;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isYes(text) {
  return /^(si|sip|sii|dale|ok|okay|claro|quiero|yes|de acuerdo|por supuesto|obvio|confirmo|confirmar|correcto|exacto)\b/.test(normAnswer(text));
}

function isNo(text) {
  return /^(no|nop|nel|paso|negativo)\b/.test(normAnswer(text));
}

function isCancel(text) {
  return /^(cancelar|salir|detener|parar|abortar|cancel)$/.test(normAnswer(text));
}

function helpText(botName = 'INSE AI') {
  return [
    `🤖 *${botName}* — Asistente para instaladores eléctricos SEC (Chile)`,
    '',
    'No necesitas comandos: escríbeme en lenguaje natural lo que necesitas y te entiendo. Por ejemplo:',
    '• «¿Qué diferencial debo usar en un circuito de enchufes?»',
    '• «Necesito un electricista en Valparaíso»',
    '• «¿Cuántos voltios tengo?» o «Muéstrame el ranking»',
    '• «Muéstrame los proveedores de energía solar en Biobío»',
    '• «Quiero registrarme como proveedor»',
    '',
    'En grupos respondo automáticamente cuando detecto que tu mensaje pide ayuda técnica, un proveedor o registrar servicios; no hace falta etiquetarme (mencionarme o responderme también funciona).',
    '',
    'Comandos opcionales: !menu, !proveedores [categoría] [región], !registrar, !perfil, !voltios, !rank, !estado.',
    '',
    'Categorías: emergencia, certificacion, solar, automatizacion, motores, proyectos, mantencion, materiales, instalacion.',
    '',
    '⚠️ En los grupos no se permiten enlaces externos ni contactos personales. Para promocionarte, regístrate como proveedor.'
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

class InseBot {
  constructor({ db, config, logger }) {
    this.db = db;
    this.config = config;
    this.logger = logger || pino({ level: 'info' });
    this.accountId = config.accountId || 'default';
    this.specialty = config.specialty || 'sec';
    const spec = specialties.getSpecialty(this.specialty) || specialties.getSpecialty(security.DEFAULT_SPECIALTY_ID);
    this.spec = spec || {};
    // Funciones de seguridad adaptadas a la especialidad de esta cuenta.
    // Para el perfil SEC (por defecto) equivalen al comportamiento actual.
    this.sec = security.createSecurity(this.specialty) || security;
    this.sock = null;
    this.botJids = new Set();
    this.metadataCache = new Map(); // groupJid -> { data, ts }
    this.pendingResearch = new Map(); // `${chatId}:${msgId}` -> entry
    this.recentAuthors = new Map(); // `${chatId}:${msgId}` -> { userId, name, chatId, ts }
    this.processed = new Map(); // msgId -> ts
    this.reactionSeen = new Map(); // `${chatId}:${targetId}:${reactorId}:${emoji}` -> ts
    this.dmCooldown = new Map(); // userId -> ts
    this.dailyAwards = new Map(); // userId -> { date, count }
    this.recentJoins = new Map(); // chatId -> [{ userId, ts, awarded }]
    this.reactionPointsSeen = new Map(); // `${chatId}:${targetId}:${reactorId}` -> ts
    this.lidToPhone = new Map(); // lidJid -> phoneJid
    // Grupos donde participa el bot (detectado automáticamente, sin que el admin los registre)
    this.groupsTracker = new Map(); // chatId -> { subject, participantCount, joinedAt, lastActivity }
    this.sentMessages = new Map(); // messageId -> { key, message, ts } (para getMessage / retry receipts)
    this.sendQueue = Promise.resolve();
    this.lastSendAt = 0;
    this.lastChatSendAt = new Map(); // chatId -> ts
    this.intentCooldown = new Map(); // `${chatId}:${userId}` -> ts (anti-flood de respuestas por intención)
    this.intentWindow = new Map(); // chatId -> [ts] (ventana deslizante de respuestas por intención)
    this.lastBotPrompt = new Map(); // chatId -> { userId, ts, threadId, text } (continuidad conversacional en grupo)
    // Contextos múltiples de participación (hilos de tema) y señales implícitas
    this.contextTracker = new context.ContextTracker({
      idleMs: Number(config?.intent?.threadIdleMs ?? 180000),
      noInterestMs: Number(config?.intent?.threadNoInterestMs ?? 90000)
    });
    this.pendingIntents = new Map(); // chatId -> Map(id -> pregunta en espera de respuesta humana)
    this.ignoredIntents = new Map(); // chatId -> [{ userId, text, threadId, ts }] (mensajes evaluados que no se respondieron)
    this.lastIntentReply = new Map(); // chatId -> { userId, text, ts } (última respuesta proactiva por intención)
    // Rastreador de estado de onboarding por miembro y grupo.
    // Clave: "${chatId}:${userId}" -> { status, step, startedAt, groupName }
    // status: 'pending' | 'welcome_sent' | 'started' | 'completed' | 'cancelled'
    this.onboardingTracker = new Map();
    this._learnedCache = null; // caché de señales aprendidas { ts, rows }
    this.pruneTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.stopped = false;
    this.paused = false; // pausa manual desde el panel de control
    this.connectionState = 'starting'; // starting | connecting | qr | open | closed
    this.lastQr = null; // { text, ts }
    this.connectedAt = null;
    this.startedAt = Date.now();
    this.ignoreCloseCount = 0; // cierres provocados por reconexión manual
    this.disconnectReason = null; // DisconnectReason de Baileys (se carga en connect())
  }

  // ------------------------- Sesión WhatsApp -------------------------

  async start() {
    if (!this.db.ready) await this.db.init();
    this.pruneTimer = setInterval(() => this.pruneCaches(), 60 * 1000);
    if (this.pruneTimer.unref) this.pruneTimer.unref();
    await this.connect();
  }

  async connect() {
    this.connectionState = 'connecting';
    const { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion, DisconnectReason, Browsers, makeCacheableSignalKeyStore } =
      await loadBaileys();
    this.disconnectReason = DisconnectReason;
    const { state, saveCreds } = await useMultiFileAuthState(this.config.sessionsDir);
    let version;
    try {
      const info = await fetchLatestBaileysVersion();
      version = info.version;
    } catch (_) {
      version = undefined;
    }

    const waLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });
    const keys =
      typeof makeCacheableSignalKeyStore === 'function' ? makeCacheableSignalKeyStore(state.keys, waLogger) : state.keys;

    const sock = makeWASocket({
      version,
      logger: waLogger,
      auth: { creds: state.creds, keys },
      browser: Browsers?.ubuntu ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '120.0.0'],
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      markOnlineOnConnect: false,
      // Recomendado en producción por Baileys: reenvío de mensajes (retry receipts) y caché de metadata de grupo
      getMessage: async (key) => this.getMessageForRetry(key),
      cachedGroupMetadata: async (jid) => this.cachedGroupMetadataFor(jid)
    });
    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (update) => {
      this.onConnectionUpdate(update).catch((err) => this.logger.error({ err: err?.message }, 'Error en connection.update'));
    });
    sock.ev.on('messages.upsert', (upsert) => {
      this.onMessagesUpsert(upsert).catch((err) => this.logger.error({ err: err?.stack || err }, 'Error en messages.upsert'));
    });
    sock.ev.on('messages.reaction', (reactions) => {
      this.onReactions(reactions).catch((err) => this.logger.error({ err: err?.message }, 'Error en messages.reaction'));
    });
    sock.ev.on('groups.update', (updates) => {
      for (const update of updates || []) {
        if (update?.id) this.metadataCache.delete(update.id);
      }
    });
    sock.ev.on('group-participants.update', (update) => {
      this.onGroupParticipantsUpdate(update).catch((err) =>
        this.logger.error({ err: err?.stack || err }, 'Error en group-participants.update')
      );
    });
  }

  async onConnectionUpdate(update) {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      this.lastQr = { text: qr, ts: Date.now() };
      this.connectionState = 'qr';
      this.printQr(qr);
    }

    if (connection === 'connecting') {
      this.connectionState = 'connecting';
      return;
    }

    if (connection === 'open') {
      this.reconnectAttempt = 0;
      this.connectionState = 'open';
      this.lastQr = null;
      this.connectedAt = Date.now();
      this.refreshBotJids();
      this.logger.info(
        { user: this.sock?.user?.id, name: this.sock?.user?.name, ai: gemini.isConfigured() },
        'INSE AI conectado a WhatsApp'
      );
      if (!gemini.isConfigured()) {
        this.logger.warn('GEMINI_API_KEY no configurada: las respuestas técnicas de IA no estarán disponibles hasta configurarla en .env');
      }
      // Obtener todos los grupos donde está el bot y registrarlos en la base de datos
      void this.syncTrackedGroups().catch((err) => this.logger.debug({ err: err?.message }, 'No se pudieron sincronizar grupos'));
      return;
    }

    if (connection === 'close') {
      this.connectionState = 'closed';
      this.connectedAt = null;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === this.disconnectReason?.loggedOut || statusCode === 401;
      // Cierre provocado por una reconexión manual desde el panel: no reintentar.
      if (this.ignoreCloseCount > 0) {
        this.ignoreCloseCount--;
        return;
      }
      this.logger.warn({ statusCode }, 'Conexión de WhatsApp cerrada');
      if (loggedOut) {
        this.logger.error(
          'Sesión de WhatsApp cerrada (logout). Elimina la carpeta sessions/ y reinicia para escanear un nuevo QR.'
        );
        this.stopped = true;
        return;
      }
      if (this.stopped) return;
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      // Backoff exponencial con jitter (máx 60 s) para no martillar WhatsApp si el corte persiste
      const restartRequired = statusCode === 515 || statusCode === this.disconnectReason?.restartRequired;
      const delay = restartRequired
        ? 1000
        : Math.min(60000, 2000 * Math.pow(2, Math.min(this.reconnectAttempt++, 5))) + Math.floor(Math.random() * 800);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect().catch((err) => this.logger.error({ err: err?.message }, 'Fallo al reconectar'));
      }, delay);
    }
  }

  printQr(qr) {
    this.logger.info('Escanea el código QR con WhatsApp (Dispositivos vinculados) para vincular INSE AI:');
    try {
      // eslint-disable-next-line global-require
      const qrcode = require('qrcode-terminal');
      qrcode.generate(qr, { small: true }, (ascii) => {
        // eslint-disable-next-line no-console
        console.log(ascii);
      });
    } catch (_) {
      // eslint-disable-next-line no-console
      console.log('QR (vincular dispositivo):\n' + qr);
    }
  }

  async stop() {
    this.stopped = true;
    this.connectionState = 'closed';
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    for (const entry of this.pendingResearch.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pendingResearch.clear();
    for (const map of this.pendingIntents.values()) {
      for (const entry of map.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
    }
    this.pendingIntents.clear();
    try {
      this.sock?.end?.(undefined);
    } catch (_) {
      /* noop */
    }
    try {
      await this.db.close();
    } catch (_) {
      /* noop */
    }
  }

  // ------------------------- Control desde el panel -------------------------

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  async reconnect() {
    if (this.stopped) throw new Error('El bot está detenido.');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connectionState = 'connecting';
    this.lastQr = null;
    if (this.sock) {
      this.ignoreCloseCount++;
      try {
        this.sock.end?.(undefined);
      } catch (_) {
        /* noop */
      }
    }
    this.sock = null;
    const guard = setTimeout(() => {
      this.ignoreCloseCount = 0;
    }, 5000);
    if (guard.unref) guard.unref();
    await this.connect();
  }

  getStatusSnapshot() {
    return {
      state: this.connectionState,
      connected: this.connectionState === 'open' && Boolean(this.sock?.user),
      paused: Boolean(this.paused),
      stopped: Boolean(this.stopped),
      startedAt: this.startedAt,
      connectedAt: this.connectedAt,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      botJids: this.botJidsList(),
      botName: this.sock?.user?.name || this.config.botName || 'INSE AI',
      qrText: this.lastQr?.text || null,
      qrTs: this.lastQr?.ts || null
    };
  }

  refreshBotJids() {
    this.botJids = new Set();
    const u = this.sock?.user;
    if (!u) return;
    for (const id of [u.id, u.lid, u.jid, u.phoneNumber]) {
      const n = normalizeJid(id);
      if (n) this.botJids.add(n);
    }
  }

  botJidsList() {
    if (!this.botJids.size) this.refreshBotJids();
    return [...this.botJids];
  }

  botPhoneDigits() {
    if (this.sock?.user?.id) return jidDigits(this.sock.user.id);
    return '';
  }

  pruneCaches() {
    const now = Date.now();
    for (const [id, ts] of this.processed) if (now - ts > 10 * 60 * 1000) this.processed.delete(id);
    for (const [k, v] of this.metadataCache) if (now - v.ts > 5 * 60 * 1000) this.metadataCache.delete(k);
    for (const [k, v] of this.recentAuthors) if (now - v.ts > 2 * 60 * 60 * 1000) this.recentAuthors.delete(k);
    for (const [k, ts] of this.reactionSeen) if (now - ts > 30 * 1000) this.reactionSeen.delete(k);
    for (const [k, ts] of this.reactionPointsSeen) if (now - ts > 10 * 60 * 1000) this.reactionPointsSeen.delete(k);
    for (const [k, ts] of this.dmCooldown) if (now - ts > this.config.dmCooldownMs) this.dmCooldown.delete(k);
    for (const [k, rec] of this.dailyAwards) if (rec.date !== todayKey()) this.dailyAwards.delete(k);
    for (const [k, list] of this.recentJoins) {
      const fresh = list.filter((j) => now - j.ts < 10 * 60 * 1000);
      if (fresh.length) this.recentJoins.set(k, fresh);
      else this.recentJoins.delete(k);
    }
    for (const [k, entry] of this.sentMessages) if (now - entry.ts > 60 * 60 * 1000) this.sentMessages.delete(k);
    for (const [k, ts] of this.lastChatSendAt) if (now - ts > 10 * 60 * 1000) this.lastChatSendAt.delete(k);
    for (const [k, ts] of this.intentCooldown) if (now - ts > 10 * 60 * 1000) this.intentCooldown.delete(k);
    for (const [k, list] of this.intentWindow) {
      const windowMs = this.config.intent?.windowMs || 60000;
      const recent = list.filter((t) => now - t < windowMs);
      if (recent.length) this.intentWindow.set(k, recent);
      else this.intentWindow.delete(k);
    }
    const continuationMs = this.config.intent?.continuationMs || 120000;
    for (const [k, entry] of this.lastBotPrompt) if (now - entry.ts > continuationMs) this.lastBotPrompt.delete(k);
    for (const [k, list] of this.ignoredIntents) {
      const fresh = list.filter((x) => now - x.ts < 10 * 60 * 1000);
      if (fresh.length) this.ignoredIntents.set(k, fresh);
      else this.ignoredIntents.delete(k);
    }
    for (const [k, entry] of this.lastIntentReply) if (now - entry.ts > continuationMs * 2) this.lastIntentReply.delete(k);
    try {
      const closedThreads = this.contextTracker.tick(now);
      for (const t of closedThreads) {
        this.logger.debug({ chatId: t.chatId, threadId: t.id, reason: t.closeReason }, 'Hilo de conversación cerrado');
      }
    } catch (_) {
      /* no crítico */
    }
  }

  isDuplicate(messageId) {
    if (!messageId) return false;
    if (this.processed.has(messageId)) return true;
    this.processed.set(messageId, Date.now());
    return false;
  }

  rememberAuthor(messageId, info) {
    if (!messageId) return;
    this.recentAuthors.set(messageId, { ...info, ts: Date.now() });
    if (this.recentAuthors.size > 4000) {
      const keys = this.recentAuthors.keys();
      for (let i = 0; i < 1000; i++) {
        const k = keys.next().value;
        if (k === undefined) break;
        this.recentAuthors.delete(k);
      }
    }
  }

  // ------------------------- Grupos / permisos -------------------------

  /** Cache para Baileys: devuelve solo metadata fresca; undefined para que Baileys la pida a WhatsApp. */
  cachedGroupMetadataFor(jid) {
    const cached = this.metadataCache.get(jid);
    if (cached && Date.now() - cached.ts < 4 * 60 * 1000) return cached.data;
    return undefined;
  }

  /** Mensajes propios para retry receipts (Baileys 7 exige devolver solo mensajes fromMe). */
  getMessageForRetry(key) {
    if (!key || !key.fromMe || !key.id) return undefined;
    const hit = this.sentMessages.get(key.id);
    if (!hit) return undefined;
    // refrescar LRU
    this.sentMessages.delete(key.id);
    this.sentMessages.set(key.id, hit);
    return hit.message;
  }

  rememberSentMessage(sent, fallbackText) {
    const id = sent?.key?.id;
    if (!id) return;
    const message = sent?.message || { conversation: String(fallbackText || '') };
    this.sentMessages.set(id, {
      key: { ...(sent.key || {}), id, fromMe: true },
      message,
      ts: Date.now()
    });
    if (this.sentMessages.size > 400) {
      const oldest = this.sentMessages.keys().next().value;
      if (oldest !== undefined) this.sentMessages.delete(oldest);
    }
  }

  rememberLidMapping(a, b) {
    if (!a || !b || a === b) return;
    const aLid = a.endsWith('@lid');
    const bLid = b.endsWith('@lid');
    if (aLid && !bLid) this.lidToPhone.set(a, b);
    else if (bLid && !aLid) this.lidToPhone.set(b, a);
    if (this.lidToPhone.size > 5000) {
      const first = this.lidToPhone.keys().next().value;
      if (first !== undefined) this.lidToPhone.delete(first);
    }
  }

  /** Devuelve el JID telefónico asociado a un usuario (si es PN lo deja igual; si es LID busca el mapeo). */
  phoneJidOf(userId) {
    if (!userId) return '';
    if (userId.endsWith('@lid')) return this.lidToPhone.get(userId) || '';
    return userId;
  }

  async getGroupMeta(chatId) {
    const cached = this.metadataCache.get(chatId);
    if (cached && Date.now() - cached.ts < 5 * 60 * 1000) return cached.data;
    try {
      const meta = await this.sock.groupMetadata(chatId);
      this.metadataCache.set(chatId, { data: meta, ts: Date.now() });
      return meta;
    } catch (err) {
      this.logger.debug({ err: err?.message, chatId }, 'No se pudo obtener metadata del grupo');
      return cached?.data || null;
    }
  }

  isParticipantAdmin(meta, userId) {
    if (!meta || !Array.isArray(meta.participants)) return false;
    const target = normalizeJid(userId);
    const digits = jidDigits(userId);
    return meta.participants.some((p) => {
      if (!p.admin) return false;
      const ids = [p.id, p.jid, p.lid, p.phoneNumber].filter(Boolean).map(normalizeJid);
      if (ids.includes(target)) return true;
      return digits && ids.some((id) => jidDigits(id) === digits);
    });
  }

  isBotAdmin(meta) {
    if (!meta) return false;
    return this.botJidsList().some((jid) => this.isParticipantAdmin(meta, jid));
  }

  isAdminUser(userId, altId = '') {
    const digits = [jidDigits(userId), jidDigits(altId)].filter(Boolean);
    if (!digits.length) return false;
    const admins = this.config.adminNumbers || [];
    return digits.some((d) => admins.includes(d));
  }

  // ------------------------- Envío human-like -------------------------

  async markRead(key) {
    try {
      await this.sock.readMessages([key]);
    } catch (_) {
      /* no crítico */
    }
  }

  typingDelay(length, bubbleIndex = 0) {
    const t = this.config.typing;
    if (!t.enabled) return 0;
    if (bubbleIndex > 0) {
      return Math.max(250, Math.min(t.bubbleMaxMs, 350 + Math.min(length, 400) * 18));
    }
    return Math.max(t.minMs, Math.min(t.maxMs, t.minMs + length * t.perCharMs));
  }

  /**
   * Envía texto simulando escritura humana: presencia composing, retraso dinámico
   * proporcional a la longitud y división en burbujas lógicas.
   * @returns {Promise<{messageIds: string[], bubbles: string[]}>}
   */
  /**
   * Serializa los envíos y aplica pacing anti-ban: separación mínima por chat y global,
   * con jitter aleatorio para no enviar a intervalos metronómicos.
   */
  async enqueueSend(chatId, payload, options) {
    const run = async () => {
      const pacing = this.config.pacing || {};
      const active = pacing.enabled !== false && this.config.typing?.enabled !== false;
      if (active) {
        const now = Date.now();
        const jitter = pacing.jitterMs ? Math.floor(Math.random() * (pacing.jitterMs + 1)) : 0;
        const sinceChat = now - (this.lastChatSendAt.get(chatId) || 0);
        const sinceAny = now - this.lastSendAt;
        const wait = Math.max(0, (pacing.chatGapMs || 0) + jitter - sinceChat, (pacing.globalGapMs || 0) - sinceAny);
        if (wait > 0) await sleep(wait);
        const stamp = Date.now();
        this.lastChatSendAt.set(chatId, stamp);
        this.lastSendAt = stamp;
      }
      return this.sock.sendMessage(chatId, payload, options);
    };
    const result = this.sendQueue.then(run, run);
    this.sendQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async sendHuman(chatId, text, { mentions = [], quote = null, maxBubbles = this.config.maxBubbles } = {}) {
    const clean = gemini.formatForWhatsApp(String(text || ''));
    if (!clean) return { messageIds: [], bubbles: [] };
    let bubbles = gemini.splitMessage(clean, this.config.bubbleMaxLen);
    if (bubbles.length > maxBubbles) {
      bubbles = bubbles.slice(0, maxBubbles);
    }

    const messageIds = [];
    try {
      await this.sock.sendPresenceUpdate('composing', chatId);
    } catch (_) {
      /* no crítico */
    }

    try {
      for (let i = 0; i < bubbles.length; i++) {
        const bubble = bubbles[i];
        const delay = this.typingDelay(bubble.length, i);
        if (delay > 0) await sleep(delay);
        const payload = { text: bubble };
        if (mentions && mentions.length && i === bubbles.length - 1) payload.mentions = mentions;
        const options = i === 0 && quote ? { quoted: quote } : undefined;
        // eslint-disable-next-line no-await-in-loop
        const sent = await this.enqueueSend(chatId, payload, options);
        this.rememberSentMessage(sent, bubble);
        if (sent?.key?.id) messageIds.push(sent.key.id);
      }
    } finally {
      try {
        await this.sock.sendPresenceUpdate('paused', chatId);
      } catch (_) {
        /* no crítico */
      }
    }
    return { messageIds, bubbles };
  }

  async sendDM(jid, text, opts = {}) {
    if (!jid) return { messageIds: [], bubbles: [] };
    try {
      return await this.sendHuman(jid, text, opts);
    } catch (err) {
      this.logger.warn({ jid, err: err?.message }, 'No se pudo enviar DM');
      return { messageIds: [], bubbles: [] };
    }
  }

  /**
   * Registra la interacción en SQLite y envía la respuesta human-like,
   * mapeando los IDs de los mensajes del bot a la interacción.
   */
  async recordAndSend({
    chatId,
    chatType,
    userId,
    userName,
    message,
    response,
    topic = null,
    category = null,
    answeredBy = 'inse_ai',
    mentions = [],
    quote = null,
    maxBubbles
  }) {
    const interactionId = await this.db.logInteraction({
      chatId,
      chatType,
      userId,
      userName,
      message,
      response,
      topic,
      category,
      answeredBy
    });
    const { messageIds } = await this.sendHuman(chatId, response, { mentions, quote, maxBubbles });
    if (messageIds.length) await this.db.addBotMessages(messageIds, interactionId);
    if (chatType === 'group') {
      let threadId = null;
      try {
        threadId = this.contextTracker.findThread(chatId, message)?.id || null;
      } catch (_) {
        /* no crítico */
      }
      this.lastBotPrompt.set(chatId, {
        ...(this.lastBotPrompt.get(chatId) || {}),
        userId,
        ts: Date.now(),
        text: String(message || ''),
        threadId
      });
    }
    return { interactionId, messageIds };
  }

  // ------------------------- Entrada de mensajes -------------------------

  async onMessagesUpsert(upsert) {
    if (!upsert) return;
    const { messages = [], type } = upsert;
    if (type && type !== 'notify') return;
    for (const msg of messages) {
      this.handleIncoming(msg).catch((err) =>
        this.logger.error({ err: err?.stack || err, msgId: msg?.key?.id }, 'Error procesando mensaje')
      );
    }
  }

  async handleIncoming(msg) {
    if (this.paused) return;
    if (!msg || !msg.key || !msg.message) return;
    const key = msg.key;
    const chatId = key.remoteJid;
    if (!chatId || key.fromMe) return;
    if (isStatusBroadcast(chatId)) return;
    if (!security.isValidWaJid(chatId)) return;

    const isGroup = isGroupJid(chatId);
    if (isGroup && this.config.allowedGroups.length && !this.config.allowedGroups.includes(chatId)) return;

    if (isGroup) this.trackGroup(chatId);

    const content = unwrapContent(msg.message);
    if (!content) return;
    const parsed = extractContent(content);
    if (!parsed || parsed.type === 'protocol' || parsed.type === 'unknown') return;

    const senderRaw = isGroup ? key.participant || parsed.contextInfo?.participant || '' : chatId;
    if (!senderRaw) return;
    const senderId = normalizeJid(senderRaw);
    if (!senderId) return;
    // Baileys 6.8+/7.x: en chats con direccionamiento LID, el JID alterno (PN) viaja en *Alt
    const altRaw = isGroup ? key.participantAlt || '' : key.remoteJidAlt || '';
    const senderAltId = altRaw ? normalizeJid(altRaw) : '';
    if (senderAltId) this.rememberLidMapping(senderId, senderAltId);
    if (this.botJidsList().includes(senderId) || (senderAltId && this.botJidsList().includes(senderAltId))) return;

    // Reacciones que lleguen por upsert (respaldo de messages.reaction)
    if (parsed.type === 'reaction') {
      await this.react({
        chatId,
        targetKey: parsed.reactionKey,
        emoji: parsed.reactionText,
        reactorId: senderId,
        reactorName: msg.pushName || ''
      });
      return;
    }

    if (this.isDuplicate(key.id) && !this.config.allowDuplicateIds) {
      return;
    }

    const senderName = (msg.pushName || '').trim();
    const text = security.sanitizeInput(parsed.text || '');
    const contextInfo = parsed.contextInfo || null;
    const visibleText = text || parsed.type;

    // Autor reciente: permite gamificar reacciones 👍 a mensajes humanos
    this.rememberAuthor(key.id, { userId: senderId, name: senderName, chatId, text: visibleText });

    if (isGroup) {
      const mod = await this.moderateGroupMessage({
        msg,
        chatId,
        senderId,
        senderAltId,
        senderName,
        parsed,
        text
      });
      if (mod.removed) return;

      // ¿Respondió un humano a una consulta pendiente de investigación?
      this.maybeCancelResearch(chatId, msg, senderId, text, contextInfo);

      // Gamificación por aportes (soluciones, bienvenidas, documentos)
      await this.creditContributions({ chatId, senderId, senderName, text, contextInfo });

      // Cola de onboarding: si el usuario escribió en el grupo y aún no
      // completó (ni canceló) la entrevista, se le envía el DM para iniciarla.
      await this.tryResumeOnboardingDM(chatId, senderId, senderName);
    }

    const isDM = !isGroup;
    let threadObs = null;
    if (isGroup && text && parsed.type === 'text') {
      // Contexto de grupo: ubica el mensaje en su hilo de tema (varias
      // conversaciones intercaladas) y detecta si cambió de tema.
      threadObs = this.observeGroupContext({ chatId, senderId, senderName, text });
      // "No te pregunté" / "no era para ti": rechazo a una intervención del bot
      if (this.handleRejectionSignal(chatId, text)) return;
    }
    const addressed = isDM || this.isAddressedToBot({ msg, text, contextInfo, parsed });

    if (addressed) {
      if (isGroup) this.cancelPendingIntentsForUser(chatId, senderId, 'addressed');
      await this.handleAddressed({ msg, chatId, isGroup, senderId, senderAltId, senderName, text, parsed, contextInfo });
      return;
    }
    if (!isGroup || !text || parsed.type !== 'text') return;

    // Señales implícitas sobre preguntas en espera de respuesta humana
    const consumed = await this.resolvePendingIntentsOnMessage({
      msg,
      chatId,
      senderId,
      senderName,
      text,
      contextInfo,
      parsed
    });
    if (consumed) return;

    // Modo clásico: responde automáticamente solo preguntas del rubro en grupo.
    if (this.config.groupReplyMode === 'all') {
      const topic = this.sec.classifyTopic(text);
      if (topic.allowed && topic.onScore > 0 && /[?¿]/.test(text)) {
        await this.handleAddressed({ msg, chatId, isGroup, senderId, senderAltId, senderName, text, parsed, contextInfo });
      }
      return;
    }
    if (this.config.groupReplyMode !== 'intent') return;

    // Cambio de tema: si el usuario se fue a otro hilo, no arrastrar la conversación anterior.
    const threadId = threadObs?.thread?.id || null;
    if (threadObs?.shifted) {
      this.lastBotPrompt.delete(chatId);
      this.logger.debug({ chatId, senderId, threadId }, 'Cambio de tema detectado en el grupo');
    }

    // Continuidad: si el bot acaba de responder a esta persona en el mismo hilo,
    // su siguiente mensaje se atiende como parte de la misma conversación.
    if (this.isIntentContinuation(chatId, senderId, threadId, text)) {
      this.noteProactiveReply(chatId, { userId: senderId, text, threadId });
      await this.handleAddressed({ msg, chatId, isGroup, senderId, senderAltId, senderName, text, parsed, contextInfo });
      return;
    }

    await this.maybeHandleByIntent({ msg, chatId, senderId, senderAltId, senderName, text, parsed, contextInfo, threadId });
  }

  mentionsBot(contextInfo, text) {
    const botJids = this.botJidsList();
    const mentioned = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid.map(normalizeJid) : [];
    if (mentioned.some((j) => botJids.includes(j))) return true;
    const digits = this.botPhoneDigits();
    if (digits && text.includes('@' + digits)) return true;
    // Algunos clientes escriben "@INSE AI" sin resolver mención
    if (/@?\bINSE\s*AI\b/i.test(text)) return true;
    for (const bj of botJids) {
      const d = jidDigits(bj);
      if (d && d.length >= 6 && text.includes('@' + d)) return true;
    }
    return false;
  }

  quotesBot(contextInfo) {
    if (!contextInfo) return false;
    const botJids = this.botJidsList();
    const quotedParticipant = contextInfo.participant ? normalizeJid(contextInfo.participant) : '';
    if (quotedParticipant && botJids.includes(quotedParticipant)) return true;
    return false;
  }

  // ------------------------- Moderación activa -------------------------

  async moderateGroupMessage({ msg, chatId, senderId, senderAltId = '', senderName, parsed, text }) {
    if (this.isAdminUser(senderId, senderAltId)) return { removed: false };

    const meta = await this.getGroupMeta(chatId);
    if (meta && this.isParticipantAdmin(meta, senderId)) return { removed: false };

    let violation = null;
    if (parsed.type === 'vcard') {
      violation = { kind: 'vcard' };
    } else if (text) {
      const links = security.findUnauthorizedLinks(text);
      if (links.unauthorized.length) violation = { kind: 'link', links: links.unauthorized };
    }
    if (!violation) return { removed: false };

    this.logger.info({ chatId, senderId, violation: violation.kind }, 'Moderación: mensaje no permitido');

    // 1) Eliminar el mensaje de forma limpia
    let deleted = false;
    try {
      await this.sock.sendMessage(chatId, { delete: msg.key });
      deleted = true;
    } catch (err) {
      this.logger.warn({ chatId, err: err?.message, botAdmin: this.isBotAdmin(meta) }, 'No se pudo eliminar el mensaje (¿el bot es admin?)');
    }

    // 2) Aviso discreto en el grupo
    try {
      const mention = security.mentionTag(senderId);
      const notice = deleted
        ? `⚠️ ${mention}, en este grupo no se permiten enlaces externos ni contactos personales sin autorización. Eliminé tu mensaje y te expliqué las reglas por privado. Para promocionarte, regístrate como proveedor verificado.`
        : `⚠️ ${mention}, en este grupo no se permiten enlaces externos ni contactos personales sin autorización. Te expliqué las reglas por privado. Para promocionarte, regístrate como proveedor verificado.`;
      await this.sendHuman(chatId, notice, { mentions: [senderId], maxBubbles: 1 });
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'No se pudo enviar aviso de moderación');
    }

    // 3) DM automático al infractor (con cooldown para no repetir cada vez)
    const lastDm = this.dmCooldown.get(senderId) || 0;
    if (Date.now() - lastDm > this.config.dmCooldownMs) {
      this.dmCooldown.set(senderId, Date.now());
      await this.db.setPending(senderId, { flow: 'provider_offer', data: {} });
      const dm = [
        `Hola${senderName ? ' ' + senderName : ''} 👋 Soy INSE AI, asistente del grupo.`,
        '',
        'Para mantener el grupo ordenado no se permiten enlaces externos ni contactos personales (vcards) sin autorización. Tu mensaje fue eliminado.',
        '',
        'Si ofreces servicios eléctricos puedes promocionarte de forma autorizada: regístrate como *proveedor verificado* y tu ficha aparecerá en el directorio. Así puedo recomendarte cuando alguien busque un especialista.',
        '',
        '¿Quieres registrar tus servicios ahora? Responde *SÍ* para comenzar o *NO* para continuar solo como miembro.',
        '',
        '_(Puedes escribir *cancelar* en cualquier momento para salir)._'
      ].join('\n');
      await this.sendDM(senderId, dm);
    }

    return { removed: true };
  }

  cancelResearchEntry(key, reason) {
    const entry = this.pendingResearch.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.pendingResearch.delete(key);
    this.logger.info({ key, reason }, 'Investigación autónoma cancelada');
  }

  maybeCancelResearch(chatId, msg, senderId, text, contextInfo) {
    if (!this.pendingResearch.size) return;
    void msg;
    const quotedId = contextInfo?.stanzaId || null;
    const quotedParticipant = contextInfo?.participant ? normalizeJid(contextInfo.participant) : null;
    const mentioned = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid.map(normalizeJid) : [];
    const clean = String(text || '').trim();
    const isCommand = Boolean(this.sec.parseCommand(clean));
    const looksLikeAnswer =
      !isCommand && clean.length >= 15 && !/[?¿]\s*$/.test(clean) && this.sec.classifyTopic(clean).onScore > 0;

    for (const [pKey, entry] of this.pendingResearch) {
      if (entry.chatId !== chatId) continue;
      if (entry.userId === senderId) continue;
      const responds =
        (quotedId && quotedId === entry.askMessageId) ||
        (quotedParticipant && quotedParticipant === entry.userId) ||
        mentioned.includes(entry.userId) ||
        looksLikeAnswer;
      if (responds) {
        this.cancelResearchEntry(pKey, 'un humano respondió en el grupo');
      }
    }
  }

  isAddressedToBot({ text, contextInfo }) {
    const command = this.sec.parseCommand(text || '');
    if (command && command.known) return true;
    if (this.mentionsBot(contextInfo, text || '')) return true;
    if (this.quotesBot(contextInfo)) return true;
    return false;
  }

  // ------------------------- Interacción basada en intención -------------------------

  isIntentContinuation(chatId, userId, threadId = null, text = '') {
    const entry = this.lastBotPrompt.get(chatId);
    if (!entry) return false;
    const ttl = this.config.intent?.continuationMs ?? 120000;
    if (Date.now() - entry.ts > ttl) {
      this.lastBotPrompt.delete(chatId);
      return false;
    }
    if (entry.userId !== userId) return false;
    // Multi-tema: si el mensaje pertenece a otro hilo, no es continuación.
    if (entry.threadId && threadId && entry.threadId !== threadId) return false;
    // Si el mensaje trae otro tema (sin relación con el anterior y no es un
    // seguimiento corto), se corta la continuidad para no caer en un bucle.
    if (entry.text && text) {
      const kws = context.keywordsOf(text).length;
      if (kws >= 2 && !context.isShortFollowUp(text) && context.similarity(entry.text, text) < 0.15) {
        return false;
      }
    }
    return true;
  }

  // ------------------------- Contexto, aprendizaje y espera -------------------------

  observeGroupContext({ chatId, senderId, senderName, text }) {
    try {
      const category = this.sec.classifyTopic(text).category || 'general';
      const obs = this.contextTracker.observe(chatId, { userId: senderId, name: senderName, text, category });
      for (const t of obs.closed) {
        this.logger.debug({ chatId, threadId: t.id, reason: t.closeReason }, 'Hilo de conversación cerrado');
      }
      return obs;
    } catch (err) {
      this.logger.debug({ err: err?.message }, 'Error actualizando contexto de grupo');
      return null;
    }
  }

  /** Registra que el bot respondió por iniciativa propia (para señales de rechazo). */
  noteProactiveReply(chatId, { userId, text, threadId = null }) {
    const now = Date.now();
    this.lastIntentReply.set(chatId, { userId, text, ts: now });
    const prev = this.lastBotPrompt.get(chatId) || {};
    this.lastBotPrompt.set(chatId, { ...prev, userId, ts: now, threadId, text });
  }

  /**
   * Los usuarios le hacen saber al bot que no correspondía intervenir
   * ("no te pregunté", "no era para ti"). Se aprende a no intervenir en ese
   * tema similar y se guarda silencio.
   */
  handleRejectionSignal(chatId, text) {
    if (!security.detectRejection(text).detected) return false;
    const last = this.lastIntentReply.get(chatId);
    if (!last) return false;
    const ttl = this.config.intent?.continuationMs ?? 120000;
    this.lastIntentReply.delete(chatId);
    this.lastBotPrompt.delete(chatId);
    if (Date.now() - last.ts > ttl) return false;
    this.learnIntentSignal(last.text, 'suppress', 1).catch(() => {});
    this.logger.info(
      { chatId, pattern: context.patternOf(last.text) },
      'Rechazo a una respuesta no solicitada: se aprende a no intervenir en ese tema'
    );
    return true;
  }

  async loadLearnedSignals() {
    if (this.config.intent?.learningEnabled === false) return [];
    const now = Date.now();
    if (this._learnedCache && now - this._learnedCache.ts < 30000) return this._learnedCache.rows;
    let rows = [];
    try {
      rows = await this.db.listIntentSignals({ scope: 'global', limit: 200 });
    } catch (_) {
      rows = [];
    }
    this._learnedCache = { ts: now, rows };
    return rows;
  }

  /** Ajusta la decisión de responder según interacciones previas de los usuarios. */
  adjustIntentWithLearning(intent, text, signals) {
    if (!intent || !Array.isArray(signals) || !signals.length) return intent;
    const minConfidence = this.config.intent?.minConfidence ?? 0.75;
    const kws = new Set(context.keywordsOf(text));
    if (!kws.size) return intent;
    let boost = 0;
    let suppress = 0;
    const learned = [];
    for (const row of signals) {
      if (row.scope && row.scope !== 'global') continue;
      const pat = String(row.pattern || '').split(' ').filter(Boolean);
      if (!pat.length) continue;
      const shared = pat.filter((t) => kws.has(t)).length;
      if (shared / pat.length < 0.75) continue;
      const w = Math.min(3, Math.abs(Number(row.weight) || 1));
      if (row.signal === 'must_respond') {
        boost += 0.06 * w;
        learned.push('must_respond');
      } else if (row.signal === 'suppress') {
        suppress += 0.12 * w;
        learned.push('suppress');
      }
    }
    if (boost > 0) {
      intent.confidence = Math.min(0.99, (Number(intent.confidence) || 0) + Math.min(0.2, boost));
      if (['smalltalk', 'other', 'human_conversation', 'off_topic'].includes(intent.intent) && !intent.command) {
        const topic = this.sec.classifyTopic(text);
        if (topic.allowed && topic.onScore > 0) {
          intent.intent = 'technical_question';
          intent.category = topic.category || intent.category || 'general';
        }
      }
      if (!['off_topic', 'smalltalk', 'human_conversation'].includes(intent.intent)) intent.should_respond = true;
    }
    if (suppress > 0) {
      intent.confidence = Math.max(0, (Number(intent.confidence) || 0) - Math.min(0.36, suppress));
      if (!intent.command && intent.confidence < minConfidence) intent.should_respond = false;
    }
    if (learned.length) intent.learned = [...new Set(learned)];
    return intent;
  }

  async learnIntentSignal(text, signal, delta = 1) {
    if (this.config.intent?.learningEnabled === false) return null;
    const pattern = context.patternOf(text);
    if (!pattern) return null;
    try {
      await this.db.bumpIntentSignal({ scope: 'global', pattern, signal, delta });
      this._learnedCache = null;
      this.logger.info({ pattern, signal, delta }, 'Señal de intención aprendida');
      return pattern;
    } catch (err) {
      this.logger.warn({ err: err?.message, signal }, 'No se pudo guardar la señal de intención');
      return null;
    }
  }

  /** Recuerda un mensaje evaluado que no se respondió, por si el usuario insiste. */
  rememberIgnoredIfCandidate({ chatId, userId, text, heuristic, quotedHuman = false, threadId = null }) {
    if (quotedHuman) return;
    const topic = this.sec.classifyTopic(text);
    const esc = security.detectEscalation(text);
    const worth =
      heuristic?.intent === 'technical_question' ||
      heuristic?.intent === 'provider_search' ||
      (topic.allowed && topic.onScore > 0 && gemini.looksLikeQuestion(text)) ||
      (esc.detected && topic.onScore > 0);
    if (!worth) return;
    const list = (this.ignoredIntents.get(chatId) || []).filter((x) => Date.now() - x.ts < 10 * 60 * 1000);
    if (list.some((x) => x.userId === userId && context.similarity(x.text, text) >= 0.6)) return;
    list.push({ userId, text, threadId, ts: Date.now() });
    while (list.length > 12) list.shift();
    this.ignoredIntents.set(chatId, list);
  }

  /** ¿El usuario está repitiendo o reclamando por algo que el bot dejó pasar? */
  findIgnoredCandidate(chatId, userId, text) {
    const list = (this.ignoredIntents.get(chatId) || []).filter((x) => Date.now() - x.ts < 10 * 60 * 1000);
    if (list.length) this.ignoredIntents.set(chatId, list);
    else this.ignoredIntents.delete(chatId);
    const hit = list.find((x) => x.userId === userId && context.similarity(x.text, text) >= 0.45);
    if (hit) return hit;
    if (security.detectEscalation(text).detected) {
      const own = list.filter((x) => x.userId === userId);
      const recent = own.filter((x) => Date.now() - x.ts < 2 * 60 * 1000);
      if (recent.length) return recent[recent.length - 1];
    }
    return null;
  }

  consumeIgnoredCandidate(chatId, candidate) {
    const list = this.ignoredIntents.get(chatId);
    if (!list) return;
    const rest = list.filter((x) => x !== candidate);
    if (rest.length) this.ignoredIntents.set(chatId, rest);
    else this.ignoredIntents.delete(chatId);
  }

  /** Tiempo de espera para que humanos del grupo respondan antes de intervenir. */
  pendingWaitMs(intent) {
    const cfg = this.config.intent || {};
    const wait = cfg.waitForHumanMs ?? 45000;
    if (!(wait > 0)) return 0;
    if (!intent || intent.command || intent.escalation || intent.repeated) return 0;
    // Solo consultas técnicas abiertas a la comunidad. La búsqueda de proveedor
    // tiene reglas explícitas propias (matchmaking inmediato, contacto solo por
    // DM) y no se difiere; perfil, voltios, registrar, oferta y órdenes tampoco.
    if (intent.intent !== 'technical_question') return 0;
    return wait;
  }

  schedulePendingIntent({ msg, chatId, senderAltId = '', senderId, senderName, text, parsed, contextInfo, intent, threadId = null }) {
    const waitMs = this.pendingWaitMs(intent);
    let map = this.pendingIntents.get(chatId);
    if (!map) {
      map = new Map();
      this.pendingIntents.set(chatId, map);
    }
    for (const other of map.values()) {
      if (context.similarity(other.text, text) >= 0.75) {
        this.logger.debug({ chatId, pendingId: other.id }, 'Pregunta similar ya en espera: no se duplica');
        return other;
      }
    }
    const entry = {
      id: String(msg?.key?.id || `${chatId}:${Date.now()}`),
      msgId: msg?.key?.id || '',
      chatId,
      userId: senderId,
      senderAltId,
      userName: senderName,
      text,
      parsed,
      msg,
      contextInfo,
      intent,
      threadId,
      keySet: new Set(context.keywordsOf(text)),
      ts: Date.now(),
      timer: null,
      fired: false,
      cancelled: false
    };
    entry.timer = setTimeout(() => {
      this.firePendingIntent(entry, { reason: 'no_human_answer' }).catch((err) =>
        this.logger.warn({ err: err?.message }, 'Error respondiendo intención diferida')
      );
    }, waitMs);
    if (entry.timer.unref) entry.timer.unref();
    map.set(entry.id, entry);
    this.logger.info(
      { chatId, userId: senderId, intent: intent.intent, waitMs },
      'Pregunta en espera: se da tiempo para que respondan humanos del grupo'
    );
    return entry;
  }

  cancelPendingIntent(entry, reason = 'cancelled') {
    if (!entry || entry.cancelled) return;
    entry.cancelled = true;
    if (entry.timer) clearTimeout(entry.timer);
    const map = this.pendingIntents.get(entry.chatId);
    if (map) {
      map.delete(entry.id);
      if (!map.size) this.pendingIntents.delete(entry.chatId);
    }
    this.logger.debug({ chatId: entry.chatId, userId: entry.userId, reason }, 'Pregunta en espera cancelada');
  }

  cancelPendingIntentsForUser(chatId, userId, reason = 'addressed') {
    const map = this.pendingIntents.get(chatId);
    if (!map) return;
    for (const entry of [...map.values()]) {
      if (entry.userId === userId) this.cancelPendingIntent(entry, reason);
    }
  }

  /**
   * Procesa la actividad humana del grupo respecto de las preguntas en espera:
   *  - el autor insiste o repite → la falta de respuesta es clara: se responde
   *    ya y se aprende que ese patrón merece respuesta;
   *  - otro miembro echa una mano → hay respuesta humana: el bot se calla y
   *    aprende a esperar;
   *  - otro miembro pregunta lo mismo → la consulta interesa: se responde y se aprende.
   * @returns {Promise<boolean>} true si el mensaje actual quedó consumido por la respuesta.
   */
  async resolvePendingIntentsOnMessage({ msg, chatId, senderId, text, contextInfo, parsed }) {
    void msg;
    void parsed;
    const map = this.pendingIntents.get(chatId);
    if (!map || !map.size) return false;
    const clean = String(text || '').trim();
    if (!clean) return false;
    const escalation = security.detectEscalation(clean);
    const cleanKws = new Set(context.keywordsOf(clean));
    const isQuestion = gemini.looksLikeQuestion(clean) || /[?¿]/.test(clean);
    const topic = this.sec.classifyTopic(clean);
    const quotedParticipant = contextInfo?.participant ? normalizeJid(contextInfo.participant) : '';

    for (const entry of [...map.values()]) {
      const sim = context.similarity(entry.text, clean);
      if (entry.userId === senderId) {
        if (escalation.detected || sim >= 0.5) {
          const fired = await this.firePendingIntent(entry, {
            reason: escalation.detected ? `insiste:${escalation.reason}` : 'repite'
          });
          if (fired) await this.learnIntentSignal(entry.text, 'must_respond', 1);
          return fired;
        }
        continue;
      }
      const quotedEntry = Boolean(
        contextInfo &&
          ((entry.msgId && contextInfo.stanzaId === entry.msgId) || (quotedParticipant && quotedParticipant === entry.userId))
      );
      let shared = 0;
      for (const k of cleanKws) if (entry.keySet.has(k)) shared++;
      const related = shared >= 1;
      // Otro miembro pregunta lo mismo o insiste sobre lo mismo → se responde ya
      if (sim >= 0.5 && (isQuestion || escalation.detected)) {
        const fired = await this.firePendingIntent(entry, { reason: 'otro_usuario_pregunta' });
        if (fired) await this.learnIntentSignal(entry.text, 'must_respond', 1);
        return fired;
      }
      // Un humano respondió la consulta → el bot se queda callado y aprende a esperar
      const helpful = this.sec.detectHelpfulContribution(clean, { isReply: quotedEntry || related });
      const answers = quotedEntry || (related && !isQuestion && (helpful.helpful || (topic.allowed && topic.onScore > 0)));
      if (answers) {
        this.cancelPendingIntent(entry, 'answered_by_human');
        await this.learnIntentSignal(entry.text, 'wait_for_human', 1);
        return false;
      }
    }
    return false;
  }

  async firePendingIntent(entry, { reason = 'no_human_answer' } = {}) {
    if (!entry || entry.fired || entry.cancelled) return false;
    entry.fired = true;
    if (entry.timer) clearTimeout(entry.timer);
    const map = this.pendingIntents.get(entry.chatId);
    if (map) {
      map.delete(entry.id);
      if (!map.size) this.pendingIntents.delete(entry.chatId);
    }
    if (!this.allowIntentResponse(entry.chatId, entry.userId)) {
      this.logger.debug({ chatId: entry.chatId, userId: entry.userId, reason }, 'Respuesta diferida limitada por anti-flood');
      return false;
    }
    this.logger.info(
      { chatId: entry.chatId, userId: entry.userId, intent: entry.intent?.intent, reason },
      'Respuesta por intención (los humanos no respondieron o el usuario insistió)'
    );
    await this.dispatchIntent({
      intent: entry.intent,
      msg: entry.msg,
      chatId: entry.chatId,
      isGroup: true,
      senderId: entry.userId,
      senderAltId: entry.senderAltId || '',
      senderName: entry.userName,
      text: entry.text,
      parsed: entry.parsed,
      contextInfo: entry.contextInfo,
      quote: entry.msg,
      threadId: entry.threadId || null
    });
    return true;
  }

  /** Anti-flood para respuestas inferidas por intención (no aplica a menciones/comandos ni DM). */
  allowIntentResponse(chatId, userId) {
    const cfg = this.config.intent || {};
    const now = Date.now();
    const key = `${chatId}:${userId}`;
    const last = this.intentCooldown.get(key) || 0;
    if (now - last < (cfg.perUserCooldownMs ?? 3000)) return false;
    const windowMs = cfg.windowMs || 60000;
    const recent = (this.intentWindow.get(chatId) || []).filter((t) => now - t < windowMs);
    if (recent.length >= (cfg.maxPerChat || 8)) {
      this.intentWindow.set(chatId, recent);
      return false;
    }
    recent.push(now);
    this.intentWindow.set(chatId, recent);
    this.intentCooldown.set(key, now);
    return true;
  }

  shouldAskIntentAI({ text }) {
    if (!gemini.isConfigured()) return false;
    const clean = String(text || '').trim();
    if (clean.length < 12) return false;
    const topic = this.sec.classifyTopic(clean);
    if (topic.offScore > 0 && topic.onScore === 0) return false;
    if (!gemini.looksLikeQuestion(clean)) return false;
    return topic.onScore >= 1 || this.sec.detectProviderRequest(clean) || this.sec.detectProviderOffer(clean);
  }

  /**
   * Enrutador de grupo sin comandos ni mención: detecta si el mensaje busca al
   * asistente (consulta técnica, proveedor, oferta de servicios, datos propios)
   * y responde; ignora charla casual y conversaciones entre miembros.
   */
  async maybeHandleByIntent({ msg, chatId, senderId, senderAltId = '', senderName, text, parsed, contextInfo, threadId = null }) {
    const clean = String(text || '').trim();
    if (!clean || clean.length < 3) return;
    const minConfidence = this.config.intent?.minConfidence ?? 0.75;
    const quotedRaw = contextInfo?.participant ? normalizeJid(contextInfo.participant) : '';
    const quotedHuman = Boolean(quotedRaw && !this.botJidsList().includes(quotedRaw));

    const heuristic = gemini.heuristicIntent({ text: clean, chatType: 'group', addressed: false, quotedHuman });
    let intent = heuristic;

    const askAI =
      gemini.isConfigured() &&
      !quotedHuman &&
      !heuristic.command &&
      ((!heuristic.should_respond && this.shouldAskIntentAI({ text: clean })) ||
        (heuristic.should_respond && heuristic.confidence < minConfidence));
    if (askAI) {
      const threadContext = this.contextTracker.contextFor(chatId, {
        text: clean,
        userId: senderId,
        limit: 5,
        excludeText: clean
      });
      const ai = await gemini.classifyIntent({ text: clean, chatType: 'group', addressed: false, quotedHuman, threadContext });
      if (ai) intent = ai;
    }

    // Aprendizaje: señales implícitas acumuladas de interacciones anteriores
    const signals = await this.loadLearnedSignals();
    intent = this.adjustIntentWithLearning(intent, clean, signals);

    // ¿El usuario insiste sobre (o repite) algo que antes se dejó pasar?
    const repeated = this.findIgnoredCandidate(chatId, senderId, clean);
    if (repeated) {
      intent.repeated = true;
      if (
        !intent.should_respond ||
        intent.confidence < minConfidence ||
        ['smalltalk', 'other', 'human_conversation', 'off_topic'].includes(intent.intent)
      ) {
        const topic = this.sec.classifyTopic(clean);
        intent.intent = topic.allowed && topic.onScore > 0 ? 'technical_question' : 'help';
        intent.category = topic.category || intent.category || 'general';
        intent.should_respond = true;
        intent.confidence = Math.max(Number(intent.confidence) || 0, minConfidence + 0.05);
      }
    }

    if (!intent || !intent.should_respond) {
      this.rememberIgnoredIfCandidate({ chatId, userId: senderId, text: clean, heuristic, intent, quotedHuman, threadId });
      this.logger.debug({ chatId, senderId, intent: intent?.intent, confidence: intent?.confidence }, 'Mensaje de grupo ignorado (sin intención que requiera al bot)');
      return;
    }
    if (intent.confidence < minConfidence) {
      this.rememberIgnoredIfCandidate({ chatId, userId: senderId, text: clean, heuristic, intent, quotedHuman, threadId });
      this.logger.debug({ chatId, senderId, intent: intent.intent, confidence: intent.confidence }, 'Intención bajo el umbral de confianza');
      return;
    }
    // Saludos/gracias/charla/offtopic no se responden sin dirección explícita
    if (
      !intent.command &&
      ['greeting', 'thanks', 'smalltalk', 'human_conversation', 'off_topic', 'other'].includes(intent.intent)
    ) {
      return;
    }
    // Comandos de administración inferidos: solo si quien escribe es admin (en silencio si no)
    if (intent.adminOnly && !this.isAdminUser(senderId, senderAltId)) {
      this.logger.debug({ chatId, senderId }, 'Acción administrativa inferida ignorada (no admin)');
      return;
    }

    // Consultas abiertas a la comunidad: primero se da tiempo a que respondan humanos
    const waitMs = this.pendingWaitMs(intent);
    if (waitMs > 0) {
      this.schedulePendingIntent({
        msg,
        chatId,
        senderAltId,
        senderId,
        senderName,
        text: clean,
        parsed,
        contextInfo,
        intent,
        threadId
      });
      return;
    }

    if (!this.allowIntentResponse(chatId, senderId)) {
      this.logger.debug({ chatId, senderId }, 'Respuesta por intención limitada por anti-flood');
      return;
    }
    if (repeated) {
      this.consumeIgnoredCandidate(chatId, repeated);
      await this.learnIntentSignal(repeated.text, 'must_respond', 1);
    }

    this.logger.info(
      {
        chatId,
        senderId,
        intent: intent.intent,
        confidence: intent.confidence,
        source: intent.source,
        learned: intent.learned,
        repeated: Boolean(repeated)
      },
      'Respuesta activada por intención'
    );
    await this.dispatchIntent({
      intent,
      msg,
      chatId,
      isGroup: true,
      senderId,
      senderAltId,
      senderName,
      text: clean,
      parsed,
      contextInfo,
      quote: msg,
      threadId
    });
  }

  async dispatchIntent({ intent, msg, chatId, isGroup, senderId, senderAltId = '', senderName, text, parsed, contextInfo, quote, threadId = null }) {
    void parsed;
    void contextInfo;
    const chatType = isGroup ? 'group' : 'dm';
    const quoteArg = isGroup ? quote || msg : null;
    if (isGroup) this.noteProactiveReply(chatId, { userId: senderId, text, threadId });

    if (intent.command && intent.command.name) {
      await this.handleCommand({
        command: { name: intent.command.name, args: intent.command.args || '', known: true },
        msg,
        chatId,
        isGroup,
        senderId,
        senderAltId,
        senderName,
        quote: quoteArg,
        originalText: text
      });
      return;
    }

    switch (intent.intent) {
      case 'provider_search':
        await this.handleProviderMatchmaking({
          msg,
          chatId,
          isGroup,
          senderId,
          senderName,
          text,
          cls: { ...intent, category: intent.category || 'general', region: intent.region || this.sec.extractRegion(text) },
          quote: quoteArg
        });
        return;
      case 'service_offer':
        await this.handleServiceOffer({ msg, chatId, isGroup, senderId, senderName, text, quote: quoteArg });
        return;
      case 'technical_question':
        await this.handleTechnicalQuestion({
          msg,
          chatId,
          isGroup,
          senderId,
          senderName,
          text,
          cls: intent,
          topicCheck: this.sec.classifyTopic(text),
          quote: quoteArg
        });
        return;
      case 'help':
        await this.recordAndSend({
          chatId,
          chatType,
          userId: senderId,
          userName: senderName,
          message: text,
          response:
            'Cuéntame tu consulta eléctrica o lo que necesitas del grupo y te oriento (por ejemplo: «¿qué diferencial uso en un enchufe?», «necesito un electricista en Valparaíso» o «quiero registrarme como proveedor»).',
          topic: 'help',
          category: 'general',
          quote: quoteArg
        });
        return;
      default:
        this.logger.debug({ intent: intent.intent }, 'Intención sin manejador directo');
    }
    void chatType;
  }

  canAward(userId) {
    const date = todayKey();
    const rec = this.dailyAwards.get(userId);
    if (!rec || rec.date !== date) return true;
    return rec.count < 8;
  }

  consumeAward(userId) {
    const date = todayKey();
    const rec = this.dailyAwards.get(userId);
    if (!rec || rec.date !== date) this.dailyAwards.set(userId, { date, count: 1 });
    else rec.count += 1;
  }

  async creditContributions({ chatId, senderId, senderName, text, contextInfo }) {
    if (!text) return;

    // Bienvenidas a nuevos miembros
    if (security.detectWelcomeContribution(text)) {
      const joins = this.recentJoins.get(chatId) || [];
      for (const join of joins) {
        if (join.awarded) continue;
        const mentioned = Array.isArray(contextInfo?.mentionedJid) && contextInfo.mentionedJid.map(normalizeJid).includes(join.userId);
        const quoted = contextInfo?.participant && normalizeJid(contextInfo.participant) === join.userId;
        if ((mentioned || quoted) && this.canAward(senderId)) {
          join.awarded = true;
          this.consumeAward(senderId);
          await this.db
            .addVoltios({ userId: senderId, name: senderName, points: 3 })
            .catch((err) => this.logger.warn({ err: err?.message }, 'Error sumando voltios por bienvenida'));
        }
      }
      return;
    }

    const isReply = Boolean(contextInfo?.quotedMessage || contextInfo?.stanzaId);
    const result = this.sec.detectHelpfulContribution(text, { isReply });
    if (!result.helpful) return;
    if (!this.canAward(senderId)) return;
    this.consumeAward(senderId);
    try {
      await this.db.addVoltios({
        userId: senderId,
        name: senderName,
        points: result.points,
        isAnswer: result.reason === 'respuesta_tecnica'
      });
      this.logger.debug({ senderId, points: result.points, reason: result.reason }, 'Voltios otorgados');
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'Error otorgando voltios');
    }
  }

  // ------------------------- Ruteo de mensajes dirigidos -------------------------

  async handleAddressed({ msg, chatId, isGroup, senderId, senderAltId = '', senderName, text, parsed, contextInfo }) {
    void contextInfo;
    const chatType = isGroup ? 'group' : 'dm';
    const quote = isGroup ? msg : null;

    // 1) Comandos
    const command = this.sec.parseCommand(text);
    if (command) {
      if (command.known) {
        await this.handleCommand({ command, msg, chatId, isGroup, senderId, senderAltId, senderName, quote });
      } else {
        await this.recordAndSend({
          chatId,
          chatType,
          userId: senderId,
          userName: senderName,
          message: text,
          response: 'No reconocí ese comando. Puedes escribirme en lenguaje natural lo que necesitas o *!menu* para ver la ayuda.',
          topic: 'command',
          quote
        });
        await this.markRead(msg.key);
      }
      return;
    }

    // 2) Blindaje anti prompt-injection (tiene prioridad sobre cualquier flujo)
    if (text) {
      const injection = security.detectPromptInjection(text);
      if (injection.detected) {
        this.logger.warn({ senderId, reason: injection.reason }, 'Intento de prompt-injection bloqueado');
        await this.recordAndSend({
          chatId,
          chatType,
          userId: senderId,
          userName: senderName,
          message: text,
          response: this.sec.IMMUTABLE.INJECTION,
          topic: 'security_blocked',
          quote
        });
        return;
      }
    }

    // 3) Mensajes sin texto (imagen, audio, sticker, ubicación)
    if (!text) {
      const response = ['image', 'video', 'document'].includes(parsed.type)
        ? 'Recibí tu archivo. Por ahora solo puedo analizar texto: descríbeme tu consulta eléctrica (marca, modelo, norma o lo que necesitas saber) y te ayudo.'
        : 'Por ahora solo puedo procesar mensajes de texto. Escríbeme tu consulta sobre instalaciones eléctricas o normativa SEC.';
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: `[${parsed.type}]`,
        response,
        topic: 'other',
        category: 'general',
        quote
      });
      await this.markRead(msg.key);
      return;
    }

    await this.markRead(msg.key);

    // 4) Flujos guiados por DM (onboarding / negociación / registro de proveedor)
    if (!isGroup) {
      const pending = await this.db.getPending(senderId);
      if (pending && pending.flow) {
        const handled = await this.handlePendingFlow({ pending, chatId, senderId, senderName, text });
        if (handled !== false) return;
      }
    }

    // 4b) Acciones pedidas en lenguaje natural (sin comandos): perfil, voltios, ranking,
    // proveedores, registrar, ayuda y administración de proveedores.
    const natural = this.sec.detectNaturalCommand(text);
    if (natural) {
      if (natural.adminOnly && !this.isAdminUser(senderId, senderAltId)) {
        if (!isGroup) {
          await this.recordAndSend({
            chatId,
            chatType,
            userId: senderId,
            userName: senderName,
            message: text,
            response: 'Esa acción es solo para administradores del bot.',
            topic: 'command',
            category: 'general',
            quote
          });
        }
        return;
      }
      await this.handleCommand({
        command: { name: natural.name, args: natural.args || '', known: true },
        msg,
        chatId,
        isGroup,
        senderId,
        senderAltId,
        senderName,
        quote
      });
      return;
    }

    // 5) Saludos / agradecimientos rápidos (sin consumir IA)
    if (GREETING_REGEX.test(text)) {
      const response = isGroup
        ? `¡Hola${senderName ? ' ' + senderName : ''}! 👋 Soy INSE AI. Escríbeme tu consulta eléctrica o lo que necesites del grupo (también puedes mencionarme).`
        : `¡Hola${senderName ? ' ' + senderName : ''}! 👋 Soy *INSE AI*, tu asistente para instalaciones eléctricas y normativa SEC (Chile).\n\nPuedes preguntarme lo que necesites sobre tableros, empalmes, certificación TE1/TE2/TE3, Pliegos RIC y más.\n\nNo necesitas comandos: pregúntame en tus palabras, por ejemplo «¿Cuántos voltios tengo?» o «Necesito un electricista en Valparaíso».`;
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response,
        topic: 'greeting',
        category: 'general',
        quote
      });
      return;
    }
    if (THANKS_REGEX.test(text)) {
      const response = '¡De nada! 🙌 Si tienes otra duda eléctrica o de normativa SEC, aquí estoy. Si te fui útil, reacciona con 👍 a mi respuesta.';
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response,
        topic: 'greeting',
        category: 'general',
        quote
      });
      return;
    }

    // 6) Control de temática estricto
    const topicCheck = this.sec.classifyTopic(text);
    if (!topicCheck.allowed) {
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response: this.sec.IMMUTABLE.OUT_OF_TOPIC,
        topic: 'offtopic',
        category: 'general',
        quote
      });
      return;
    }

    // 7) Intención comercial / proveedor (heurística + IA si aporta)
    let cls = gemini.heuristicClassify(text);
    if (
      gemini.isConfigured() &&
      (cls.needs_provider || cls.offers_service || cls.topic === 'commercial' || /recomiend|proveedor|presupuesto|cotiza|instalador|electricista|contacto/i.test(text))
    ) {
      try {
        cls = await gemini.classifyMessage(text);
      } catch (_) {
        /* conservar heurística */
      }
    }

    if (cls.needs_provider) {
      await this.handleProviderMatchmaking({ msg, chatId, isGroup, senderId, senderName, text, cls, quote });
      return;
    }
    if (cls.offers_service) {
      await this.handleServiceOffer({ msg, chatId, isGroup, senderId, senderName, text, quote });
      return;
    }

    // 8) Consulta técnica (RAG RIC + escalación + investigación autónoma)
    await this.handleTechnicalQuestion({ msg, chatId, isGroup, senderId, senderName, text, cls, topicCheck, quote });
  }

  // ------------------------- Respuesta técnica -------------------------

  async handleTechnicalQuestion({ msg, chatId, isGroup, senderId, senderName, text, cls, topicCheck, quote }) {
    const chatType = isGroup ? 'group' : 'dm';
    const category = cls?.category && cls.category !== 'general' ? cls.category : topicCheck?.category || 'general';
    const region = cls?.region || this.sec.extractRegion(text) || null;

    if (!gemini.isConfigured()) {
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response: 'Mi servicio de inteligencia no está disponible en este momento. Intenta nuevamente más tarde o consulta con un especialista del grupo.',
        topic: 'technical',
        category,
        quote
      });
      return;
    }

    let profile = null;
    try {
      profile = await this.db.getProfile(senderId);
    } catch (_) {
      /* no crítico */
    }

    const [matched, validated] = await Promise.all([this.db.searchKnowledge(text, 5), this.db.getValidatedKnowledge(20)]);
    const knowledgeMap = new Map();
    for (const k of [...matched, ...validated]) {
      if (k && !knowledgeMap.has(k.id)) knowledgeMap.set(k.id, k);
    }
    const knowledge = [...knowledgeMap.values()].slice(0, 8);

    // Contexto puntual del hilo relacionado (varias conversaciones a la vez en grupo)
    let threadContext = [];
    if (isGroup) {
      try {
        threadContext = this.contextTracker.contextFor(chatId, {
          text,
          userId: senderId,
          limit: 5,
          excludeText: text
        });
      } catch (_) {
        threadContext = [];
      }
    }

    let answer;
    try {
      answer = await gemini.askTechnical({
        question: text,
        knowledge,
        userContext: {
          region: region || profile?.region || null,
          specialty: profile?.specialty || null,
          isGroup
        },
        threadContext
      });
    } catch (err) {
      this.logger.error({ err: err?.message }, 'Error consultando el motor de inteligencia');
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response: 'Tuve un problema procesando tu consulta. Intenta nuevamente en unos minutos.',
        topic: 'technical_error',
        category,
        quote
      });
      return;
    }

    const reply = answer.text || this.sec.IMMUTABLE.NO_SPEC;
    await this.recordAndSend({
      chatId,
      chatType,
      userId: senderId,
      userName: senderName,
      message: text,
      response: reply,
      topic: answer.unknown ? 'technical_no_spec' : 'technical',
      category,
      quote
    });

    if (!answer.unknown) return;

    // Escalación inteligente a humanos: mejor experto por reputación (Voltios)
    let expert = null;
    try {
      expert = await this.db.getExpert({
        category: category !== 'general' ? category : null,
        region: region || profile?.region || null,
        excludeUserId: senderId
      });
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'No se pudo consultar reputación');
    }
    if (expert) {
      const expertJid = normalizeJid(expert.user_id);
      const validJid = security.isValidWaJid(expertJid);
      try {
        if (isGroup && validJid) {
          const mention = security.mentionTag(expertJid);
          await this.sendHuman(
            chatId,
            `Ese dato no está en mi base normativa actual, pero ${mention} es quien mejor domina el tema. Te pasé su contacto por privado 📩`,
            { mentions: [expertJid], maxBubbles: 1 }
          );
        }
        await this.sendDM(senderId, this.formatExpertContact(expert), validJid ? { mentions: [expertJid] } : {});
      } catch (err) {
        this.logger.warn({ err: err?.message }, 'No se pudo enviar escalación a especialista');
      }
    }

    // Investigación autónoma web: en grupo espera a que ningún humano responda; en DM investiga de inmediato
    if (isGroup) {
      this.scheduleResearch({
        chatId,
        userId: senderId,
        userName: senderName,
        question: text,
        askMessageId: msg.key.id,
        category,
        region
      });
    } else {
      this.runResearchAndDM({
        userId: senderId,
        userName: senderName,
        question: text,
        category,
        region
      }).catch((err) => this.logger.warn({ err: err?.message }, 'Error en investigación autónoma'));
    }
  }

  formatExpertContact(expert) {
    const jid = normalizeJid(expert.user_id || '');
    const tag = security.isValidWaJid(jid) ? security.mentionTag(jid) : '';
    return [
      '👷 *Especialista sugerido por INSE AI*',
      `• Nombre: ${expert.display_name || expert.name || 'Especialista'}${tag ? ` (${tag})` : ''}`,
      `• Rango: ${expert.rank || 'Aprendiz'} — ${Number(expert.voltios) || 0} voltios`,
      expert.specialty ? `• Especialidad: ${expert.specialty}` : null,
      expert.region ? `• Región: ${expert.region}` : null,
      expert.certification ? `• Certificación SEC: ${expert.certification}` : null,
      '',
      'Es un miembro de la comunidad con buena reputación en el tema. Puedes contactarlo por este chat.'
    ]
      .filter(Boolean)
      .join('\n');
  }

  // ------------------------- Matchmaking comercial -------------------------

  async handleProviderMatchmaking({ chatId, isGroup, senderId, senderName, text, cls, quote }) {
    const chatType = isGroup ? 'group' : 'dm';
    const region = cls?.region || this.sec.extractRegion(text) || null;
    let category = cls?.category && cls.category !== 'general' ? cls.category : this.sec.detectCategory(text);
    if (!category || category === 'general') category = null;

    let providers = [];
    const searchOrder = [
      { category, region },
      { category: null, region },
      { category, region: null },
      { category: null, region: null }
    ];
    for (const filters of searchOrder) {
      // eslint-disable-next-line no-await-in-loop
      providers = await this.db.findProviders({ ...filters, limit: 5 });
      if (providers.length) break;
    }

    if (!providers.length) {
      const response =
        'Todavía no tengo proveedores verificados registrados para esa necesidad. Si eres instalador o proveedor, dime «quiero registrarme como proveedor» (o escribe *!registrar*) y te guío para aparecer en el directorio.';
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response,
        topic: 'commercial_missing',
        category: category || 'general',
        answeredBy: 'matchmaking',
        quote
      });
      return;
    }

    let choice = null;
    try {
      choice = await gemini.matchmake({ query: text, category, region, providers });
    } catch (_) {
      /* fallback dentro de matchmake */
    }
    const chosen = (choice && providers.find((p) => Number(p.id) === Number(choice.providerId))) || providers[0];
    const contactBlock = this.formatProviderContact(chosen, choice?.reason);
    const contactJid = normalizeJid(chosen.user_id || '');
    const mentions = security.isValidWaJid(contactJid) ? [contactJid] : [];

    if (isGroup) {
      // Los contactos se entregan EXCLUSIVAMENTE por DM
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response: '📩 Te envié por mensaje privado el contacto del proveedor verificado que mejor coincide con tu consulta.',
        topic: 'matchmaking',
        category: category || chosen.category,
        answeredBy: 'matchmaking',
        quote,
        maxBubbles: 1
      });
      await this.sendDM(senderId, contactBlock, { mentions });
      if (mentions.length === 0 && chosen.phone) {
        this.logger.debug({ providerId: chosen.id }, 'Proveedor sin JID válido: se envió con teléfono');
      }
    } else {
      await this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: text,
        response: contactBlock,
        topic: 'matchmaking',
        category: category || chosen.category,
        answeredBy: 'matchmaking',
        mentions
      });
    }
  }

  formatProviderContact(p, reason) {
    const jid = normalizeJid(p.user_id || '');
    const tag = security.isValidWaJid(jid) ? security.mentionTag(jid) : p.phone || 'Contacto disponible en el directorio';
    return [
      '✅ *Proveedor verificado — INSE AI*',
      reason ? `_${reason}_` : null,
      '',
      `• *${p.company || p.name}*${p.company && p.name && p.company !== p.name ? ` (contacto: ${p.name})` : ''}`,
      `• Categoría: ${p.category}`,
      `• Región: ${p.region}${p.comuna ? ' — ' + p.comuna : ''}`,
      p.specialization ? `• Especialidad: ${p.specialization}` : null,
      p.certification ? `• Certificación SEC: ${p.certification}` : null,
      p.is_pro ? '• ⭐ Proveedor Pro' : null,
      p.description ? `• ${p.description}` : null,
      '',
      `📞 Contacto: ${tag}`
    ]
      .filter(Boolean)
      .join('\n');
  }

  async handleServiceOffer({ chatId, isGroup, senderId, senderName, text, quote }) {
    const chatType = isGroup ? 'group' : 'dm';
    const existing = await this.db.getProviderByUser(senderId);
    if (existing && existing.status === 'active') {
      const response = 'Ya tienes una ficha de proveedor verificada en el directorio. Si quieres actualizarla, dime «quiero actualizar mi ficha de proveedor» (o escribe *!registrar*) y te guío de nuevo.';
      await this.recordAndSend({ chatId, chatType, userId: senderId, userName: senderName, message: text, response, topic: 'commercial_offer', category: 'general', quote });
      return;
    }

    if (!isGroup) {
      await this.startProviderFlow({
        chatId,
        userId: senderId,
        senderName,
        preface: '¡Excelente! Vamos a registrar tus servicios en el directorio de proveedores verificados de INSE AI.'
      });
      return;
    }

    await this.recordAndSend({
      chatId,
      chatType,
      userId: senderId,
      userName: senderName,
      message: text,
      response: `¡Gracias por ofrecer tus servicios, ${security.mentionTag(senderId)}! Para promocionarlos en el grupo necesitas estar registrado como proveedor verificado. Te escribí por privado para comenzar el registro 📩`,
      topic: 'commercial_offer',
      category: 'general',
      mentions: [senderId],
      quote
    });
    await this.startProviderFlow({ chatId: senderId, userId: senderId, senderName });
  }

  // ------------------------- Flujos guiados por DM -------------------------

  async logFlowReply({ chatId, senderId, senderName, message, response, topic, category = 'general' }) {
    return this.recordAndSend({
      chatId,
      chatType: 'dm',
      userId: senderId,
      userName: senderName,
      message: message || '',
      response,
      topic,
      category
    });
  }

  async handlePendingFlow({ pending, chatId, senderId, senderName, text }) {
    const clean = (text || '').trim();
    if (isCancel(clean)) {
      await this.db.setPending(senderId, null);
      await this.logFlowReply({
        chatId,
        senderId,
        senderName,
        message: clean,
        response: 'Listo, cancelé el proceso. Cuando quieras retomarlo, pídemelo en tus palabras o escribe *!menu*.',
        topic: 'flow_cancelled'
      });
      return true;
    }
    switch (pending.flow) {
      case 'onboarding':
        return this.handleOnboardingStep({ pending, chatId, senderId, senderName, text: clean });
      case 'provider_offer':
        await this.handleProviderOfferAnswer({ pending, chatId, senderId, senderName, text: clean });
        return true;
      case 'provider_registration':
        await this.handleProviderRegistrationStep({ pending, chatId, senderId, senderName, text: clean });
        return true;
      default:
        await this.db.setPending(senderId, null);
        await this.logFlowReply({
          chatId,
          senderId,
          senderName,
          message: clean,
          response: 'Perdí el hilo de ese proceso. Pregúntame en tus palabras o escribe *!menu* para ver lo que puedo hacer.',
          topic: 'flow_unknown'
        });
        return true;
    }
  }

  // ---------- Rastreador de estado de onboarding y grupos ----------

  /** Clave de almacenamiento para el onboarding de un miembro en un grupo. */
  _onboardingKey(chatId, userId) {
    return `${chatId}:${userId}`;
  }

  /** Devuelve el estado actual de onboarding de un miembro en un grupo. */
  getOnboardingStatus(chatId, userId) {
    return this.onboardingTracker.get(this._onboardingKey(chatId, userId)) || null;
  }

  /** Establece/actualiza el estado de onboarding de un miembro. */
  setOnboardingStatus(chatId, userId, status, step = null, groupName = null) {
    const key = this._onboardingKey(chatId, userId);
    const now = Date.now();
    const entry = {
      status, // 'pending' | 'welcome_sent' | 'started' | 'completed' | 'cancelled'
      step: step ?? null,
      groupName: groupName ?? null,
      updatedAt: now
    };
    const prev = this.onboardingTracker.get(key);
    if (prev && !entry.startedAt) entry.startedAt = prev.startedAt;
    if (status === 'started' && (!prev || !prev.startedAt)) entry.startedAt = now;
    this.onboardingTracker.set(key, entry);
    return entry;
  }

  /** Lista los miembros de un grupo que aún no han completado el onboarding. */
  getPendingOnboarding(chatId) {
    const pending = [];
    const prefix = `${chatId}:`;
    for (const [key, entry] of this.onboardingTracker) {
      if (key.startsWith(prefix) && entry.status !== 'completed' && entry.status !== 'cancelled') {
        const userId = key.slice(prefix.length);
        pending.push({ userId, ...entry });
      }
    }
    return pending;
  }

  /** Registra un grupo donde participa el bot (detectado automáticamente) y lo persiste en DB. */
  trackGroup(chatId, subject, participantCount = null) {
    const now = Date.now();
    const prev = this.groupsTracker.get(chatId);
    this.groupsTracker.set(chatId, {
      subject: subject || 'Sin nombre',
      participantCount: participantCount ?? (prev ? prev.participantCount : null),
      joinedAt: prev ? prev.joinedAt : now,
      lastActivity: now
    });
    // Persistir en base de datos (no bloqueante)
    void this.db.upsertTrackedGroup({
      chatId,
      subject: subject || 'Sin nombre',
      participantCount
    }).catch(() => { /* no crítico */ });
  }

  /** Devuelve todos los grupos donde participa el bot (desde la base de datos). */
  async getParticipatingGroups() {
    try {
      const rows = await this.db.listTrackedGroups();
      return rows.map((g) => ({
        id: g.chat_id,
        subject: g.subject,
        participantCount: g.participant_count,
        joinedAt: g.joined_at,
        lastActivity: g.last_activity
      }));
    } catch (_) {
      // Fallback a tracker en memoria si la DB falla
      return Array.from(this.groupsTracker.entries()).map(([chatId, info]) => ({
        id: chatId,
        ...info
      }));
    }
  }

  /** Sincroniza todos los grupos de WhatsApp con la base de datos (llamado al conectar). */
  async syncTrackedGroups() {
    if (!this.sock) return;
    try {
      const all = await this.sock.groupFetchAllMetadata();
      const groups = Object.entries(all || {});
      for (const [jid, meta] of groups) {
        if (!jid || !jid.endsWith('@g.us')) continue;
        await this.db.upsertTrackedGroup({
          chatId: jid,
          subject: meta?.subject || 'Sin nombre',
          participantCount: meta?.participants?.length ?? null
        });
        this.groupsTracker.set(jid, {
          subject: meta?.subject || 'Sin nombre',
          participantCount: meta?.participants?.length ?? null,
          joinedAt: Date.now(),
          lastActivity: Date.now()
        });
      }
      this.logger.info({ count: groups.length }, 'Grupos sincronizados desde WhatsApp');
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'No se pudo obtener la lista de grupos de WhatsApp');
    }
  }

  // ---------- Onboarding de nuevos miembros ----------

  async startOnboardingDM({ userId, senderName, groupName }) {
    const existing = await this.db.getProfile(userId);
    if (existing && existing.onboarding_complete) {
      await this.db.setPending(userId, null);
      await this.sendDM(
        userId,
        `¡Hola de nuevo${existing.name ? ' ' + existing.name : ''}! 👋 Ya tienes tu perfil profesional registrado en INSE AI. Pídeme lo que necesites en tus palabras (o escribe *!menu*), y si quieres ofrecer tus servicios dime «quiero registrarme como proveedor».`
      );
      // Marcar como completado si ya tiene perfil
      // (se asume que el grupo es el último conocido; se deja el registro previo si existe)
      return;
    }
    await this.db.upsertProfile(userId, { onboarding_step: 0, onboarding_complete: 0 });
    await this.db.setPending(userId, { flow: 'onboarding', step: 0 });
    const safeGroup = groupName ? String(groupName).replace(/[*_~`]/g, '').slice(0, 60) : '';
    const intro = (this.spec && this.spec.onboardingIntro)
      ? this.spec.onboardingIntro(senderName, groupName)
      : [
          `¡Hola${senderName ? ' ' + senderName : ''}! 👋 Soy *INSE AI*, el asistente${safeGroup ? ` del grupo *${safeGroup}*` : ''}.`,
          safeGroup
            ? 'En el grupo compartimos dudas de instalaciones eléctricas y normativa SEC entre colegas.'
            : 'Te ayudo con dudas de instalaciones eléctricas, normativa SEC y trámites entre colegas.',
          'Para conocernos, ¿cómo te llamas?'
        ].join('\n\n');
    await this.sendDM(userId, intro);
  }

  async endOnboardingEarly({ chatId, senderId, senderName, text, profile, response }) {
    await this.db.setPending(senderId, null);
    await this.logFlowReply({ chatId, senderId, senderName, message: text, response, topic: 'onboarding' });
    this.setOnboardingStatus(chatId, senderId, 'cancelled', null, null);
    void profile;
  }

  /**
   * Cola de onboarding por mensaje en grupo: si un usuario se unió al grupo pero
   * no completó la entrevista, y escribe algo en el grupo, se le envía el DM para
   * iniciar/reanudar la entrevista. Con cooldown de 24h para no hacer spam.
   * Devuelve true si se (re)inició la entrevista por DM.
   */
  async tryResumeOnboardingDM(chatId, userId, senderName) {
    const status = this.getOnboardingStatus(chatId, userId);
    if (!status) return false;
    if (status.status === 'completed' || status.status === 'cancelled') return false;

    // Cooldown: no reenviar DM de onboarding más de una vez cada 24h por usuario
    const cdKey = `onboarding:${userId}`;
    const now = Date.now();
    const last = this.dmCooldown.get(cdKey);
    const cooldownMs = 24 * 60 * 60 * 1000;
    if (last && now - last < cooldownMs) return false;

    // Si ya hay un flujo de onboarding activo en pending, no duplicar
    try {
      const pending = await this.db.getPending(userId);
      if (pending && pending.flow === 'onboarding') return false;
    } catch (_) {
      /* si falla la lectura de pending, igual intentamos iniciar */
    }

    const meta = await this.getGroupMeta(chatId);
    const groupName = meta?.subject || 'el grupo';

    this.setOnboardingStatus(chatId, userId, 'started', 0, groupName);
    this.dmCooldown.set(cdKey, now);

    try {
      await this.startOnboardingDM({ userId, senderName, groupName });
      return true;
    } catch (err) {
      this.logger.warn({ err: err?.message, participant: userId }, 'No se pudo reanudar onboarding por DM');
      return false;
    }
  }

  async handleOnboardingStep({ pending, chatId, senderId, senderName, text }) {
    const step = Number(pending.step ?? 0);
    const profile = (await this.db.getProfile(senderId)) || {};
    const reply = (response) =>
      this.logFlowReply({ chatId, senderId, senderName, message: text, response, topic: 'onboarding' });

    // El modelo infiere si el usuario cierra o da por terminada la conversación:
    // se respeta sin seguir preguntando (lo avanzado queda guardado en su perfil).
    const replyStage = step >= 4 ? 'provider_offer' : `interview_${step}`;
    const conv = await gemini.inferConversationReply({ text, stage: replyStage });
    if (step <= 3 && conv.action === 'end') {
      await this.endOnboardingEarly({
        chatId,
        senderId,
        senderName,
        text,
        profile,
        response: `Sin problema${profile.name ? ', ' + profile.name : ''}. Guardé lo que me contaste; cuando quieras seguimos por aquí. ¡Buen día!`
      });
      return true;
    }

    if (step === 0) {
      const name = text.slice(0, 80);
      if (name.length < 2) {
        await reply('Necesito un nombre válido. ¿Cómo te llamas?');
        return true;
      }
      await this.db.upsertProfile(senderId, { name, onboarding_step: 1 });
      await this.db.setPending(senderId, { flow: 'onboarding', step: 1 });
      await reply(
        `Encantado de conocerte, ${name}. 👋 ¿Qué certificación SEC tienes? (ej: TE1, TE2, TE3, Clase A-D o «ninguna»)`
      );
      return true;
    }

    if (step === 1) {
      const certification = text.slice(0, 80);
      await this.db.upsertProfile(senderId, { certification, onboarding_step: 2 });
      await this.db.setPending(senderId, { flow: 'onboarding', step: 2 });
      await reply('Bien. ¿En qué región de Chile trabajas? (ej: Metropolitana, Valparaíso, Biobío...)');
      return true;
    }

    if (step === 2) {
      const region = this.sec.extractRegion(text);
      if (!region) {
        await reply('No reconocí la región. Escríbela de nuevo, por favor.\nRegiones: ' + this.sec.REGION_NAMES.join(', ') + '.');
        return true;
      }
      await this.db.upsertProfile(senderId, { region, onboarding_step: 3 });
      await this.db.setPending(senderId, { flow: 'onboarding', step: 3 });
      await reply(
        `Perfecto, ${region} 🇨🇱. ¿A qué te dedicas principalmente? (ej: instalaciones domiciliarias, tableros, energía solar, automatización...)`
      );
      return true;
    }

    if (step === 3) {
      // Completar perfil
      const specialty = text.slice(0, 120);
      await this.db.upsertProfile(senderId, { specialty, onboarding_step: 4, onboarding_complete: 1 });
      await this.db.setPending(senderId, { flow: 'onboarding', step: 4 });
      await this.db
        .addVoltios({ userId: senderId, name: profile.name || senderName, points: 5 })
        .catch((err) => this.logger.warn({ err: err?.message }, 'Error sumando voltios por perfil'));

      // Marcar onboarding como completado (perfil creado)
      this.setOnboardingStatus(chatId, senderId, 'completed', 4, null);

      const bits = [
        profile.certification && `certificación ${profile.certification}`,
        profile.region,
        specialty && specialty !== 'general' ? specialty : null
      ].filter(Boolean);
      const done = `¡Listo${profile.name ? ', ' + profile.name : ''}! ✅ Ya tienes tu perfil en la comunidad${bits.length ? ` (${bits.join(', ')})` : ''}.`;
      const askProvider =
        'Cuéntame, ¿ofreces servicios como instalador y te gustaría aparecer en el directorio de proveedores verificados? Si quieres, te guío para registrarte.';
      await reply(`${done}\n\n${askProvider}`);
      return true;
    }

    // step === 4 → espera la respuesta sobre registrarse como proveedor
    if (conv.action === 'accept') {
      await this.startProviderFlow({
        chatId,
        userId: senderId,
        senderName,
        preface: '¡Genial! Vamos a crear tu ficha de proveedor verificado.'
      });
      return true;
    }
    if (conv.action === 'decline' || conv.action === 'end') {
      await this.endOnboardingEarly({
        chatId,
        senderId,
        senderName,
        text,
        profile,
        response:
          'Perfecto, sigues como miembro de la comunidad. Cuando quieras ofrecer tus servicios, escríbeme «quiero registrarme como proveedor» y te guío.'
      });
      return true;
    }
    // ¿Pregunta sobre el registro/directorio? Responder breve y seguir esperando.
    if (conv.action === 'question') {
      await reply(
        'El directorio reúne a instaladores verificados del grupo: cuando alguien busca un proveedor, le recomiendo el que mejor calza y le comparto tu contacto solo por privado.\n\n¿Te gustaría registrarte? Dime «sí» o «no».'
      );
      return true;
    }
    // Cambió de tema: se suelta el flujo y se atiende su mensaje normal.
    await this.db.setPending(senderId, null);
    return false;
  }

  // ---------- Oferta de registro tras moderación ----------

  async handleProviderOfferAnswer({ chatId, senderId, senderName, text }) {
    if (isYes(text)) {
      await this.startProviderFlow({
        chatId,
        userId: senderId,
        senderName,
        preface: '¡Genial! Vamos a crear tu ficha de proveedor verificado.'
      });
      return;
    }
    if (isNo(text)) {
      await this.db.setPending(senderId, null);
      await this.logFlowReply({
        chatId,
        senderId,
        senderName,
        message: text,
        response:
          'Sin problema. Seguiré moderando los enlaces y contactos del grupo para mantenerlo ordenado. Si algún día quieres promocionar tus servicios, dime «quiero registrarme como proveedor» y te guío.',
        topic: 'provider_offer'
      });
      return;
    }
    await this.logFlowReply({
      chatId,
      senderId,
      senderName,
      message: text,
      response: 'Responde *SÍ* para registrar tus servicios como proveedor verificado o *NO* para continuar solo como miembro. (Escribe *cancelar* para salir).',
      topic: 'provider_offer'
    });
  }

  // ---------- Registro / negociación de proveedores ----------

  async startProviderFlow({ chatId, userId, senderName, preface = '' }) {
    const data = { name: senderName || '' };
    await this.db.upsertProfile(userId, {});
    await this.db.setPending(userId, { flow: 'provider_registration', step: 'name', data });
    const intro = [
      preface || 'Vamos a registrar tus servicios en el directorio de proveedores verificados de INSE AI.',
      '',
      'Te haré unas preguntas breves. Escribe *cancelar* si quieres salir en cualquier momento.',
      '',
      '1/6 · ¿Cuál es el nombre de tu empresa o de tu servicio? (si es tu nombre, responde *sí*)'
    ].join('\n');
    await this.logFlowReply({
      chatId,
      senderId: userId,
      senderName,
      message: '',
      response: intro,
      topic: 'provider_registration'
    });
  }

  buildProviderSummary(data) {
    return [
      '📋 *Resumen de tu ficha*',
      `• Empresa/servicio: ${data.name || '—'}`,
      `• Categoría: ${data.category || 'instalacion'}`,
      `• Región: ${data.region || '—'}${data.comuna ? ' — ' + data.comuna : ''}`,
      data.specialty ? `• Especialidad: ${data.specialty}` : null,
      `• Certificación SEC: ${data.certification || 'No indicada'}`,
      `• Contacto: ${data.phone || '—'}`,
      data.description ? `• Descripción: ${data.description}` : null
    ]
      .filter(Boolean)
      .join('\n');
  }

  async handleProviderRegistrationStep({ pending, chatId, senderId, senderName, text }) {
    const step = pending.step || 'name';
    const data = { ...(pending.data || {}) };
    const reply = (response) =>
      this.logFlowReply({
        chatId,
        senderId,
        senderName,
        message: text,
        response,
        topic: 'provider_registration',
        category: data.category || 'commercial'
      });
    const go = async (nextStep, patch, prompt) => {
      Object.assign(data, patch);
      await this.db.setPending(senderId, { flow: 'provider_registration', step: nextStep, data });
      await reply(prompt);
    };

    switch (step) {
      case 'name': {
        let name;
        if ((isYes(text) || /^(mismo|misma|mi nombre)$/i.test(normAnswer(text))) && (data.name || senderName)) {
          name = data.name || senderName;
        } else if (text.length < 2) {
          await reply('Necesito un nombre válido. ¿Cuál es el nombre de tu empresa o servicio?');
          return;
        } else {
          name = text.slice(0, 80);
        }
        await go(
          'description',
          { name },
          `Gracias, ${name}. ✍️\n\n2/6 · Describe brevemente los servicios que ofreces (ej: instalación de tableros, emergencias 24/7, certificación TE1, energía solar).`
        );
        return;
      }
      case 'description': {
        if (text.length < 10) {
          await reply('Cuéntame un poco más (al menos una frase) sobre los servicios que ofreces, por favor.');
          return;
        }
        const inferred = await gemini.inferProviderFields(text);
        await go(
          'region',
          {
            rawDescription: text.slice(0, 500),
            description: inferred.description,
            category: inferred.category,
            specialty: inferred.specialty
          },
          `Anotado. Clasifiqué tu servicio en la categoría *${inferred.category}* (${inferred.specialty}).\n\n3/6 · ¿En qué región de Chile operas? (ej: Metropolitana, Valparaíso, Biobío...)`
        );
        return;
      }
      case 'region': {
        const region = this.sec.extractRegion(text);
        if (!region) {
          await reply('No reconocí la región. Escríbela de nuevo.\nRegiones: ' + this.sec.REGION_NAMES.join(', ') + '.');
          return;
        }
        await go(
          'comuna',
          { region },
          `Región: *${region}*.\n\n4/6 · ¿En qué comuna(s) trabajas? (si cubres toda la región escribe *toda la región*).`
        );
        return;
      }
      case 'comuna': {
        const comuna = text.slice(0, 80);
        await go('certification', { comuna }, 'Listo.\n\n5/6 · ¿Qué certificación SEC tienes? (TE1, TE2, TE3, Clase A/B/C/D, o escribe *ninguna*)');
        return;
      }
      case 'certification': {
        const certification = text.slice(0, 80);
        await go(
          'phone',
          { certification },
          'Perfecto.\n\n6/6 · ¿Qué número de contacto quieres mostrar? (escribe *sí* para usar tu número de WhatsApp)'
        );
        return;
      }
      case 'phone': {
        let phone = null;
        if (isYes(text) || /^(mismo|este|el mismo)$/i.test(normAnswer(text))) {
          const pn = this.phoneJidOf(senderId);
          if (pn && pn.endsWith('@s.whatsapp.net')) phone = jidDigits(pn);
        } else {
          const digits = onlyDigits(text);
          if (digits.length >= 8) {
            phone = digits.length === 9 && digits.startsWith('9') ? '56' + digits : digits;
          }
        }
        if (!phone) {
          await reply('No reconocí un número válido. Escríbeme solo los dígitos (ej: 56912345678) o responde *sí* para usar tu número de WhatsApp.');
          return;
        }
        const summary = this.buildProviderSummary({ ...data, phone });
        await go('confirm', { phone }, `${summary}\n\n¿Confirmas que publiquemos esta ficha en el directorio de proveedores verificados? (Responde *SÍ* o *NO*)`);
        return;
      }
      case 'confirm': {
        if (isYes(text)) {
          const profile = await this.db.getProfile(senderId);
          const providerData = {
            userId: senderId,
            name: (profile?.name || senderName || data.name || 'Proveedor').slice(0, 80),
            company: (data.name || profile?.name || senderName || 'Proveedor').slice(0, 100),
            category: data.category || 'instalacion',
            region: data.region || 'Sin especificar',
            comuna: data.comuna || null,
            specialization: data.specialty || null,
            certification: data.certification && /^(ninguna|no|sin)$/i.test(data.certification.trim()) ? null : data.certification || null,
            phone: data.phone || jidDigits(this.phoneJidOf(senderId)) || jidDigits(senderId),
            description: data.description || null,
            isPro: 0,
            status: 'active'
          };
          const result = await this.db.registerProvider(providerData);
          await this.db.setPending(senderId, null);
          await this.db
            .addVoltios({ userId: senderId, name: providerData.name, points: 5 })
            .catch((err) => this.logger.warn({ err: err?.message }, 'Error sumando voltios por registro'));
          await reply(
            [
              `✅ *¡Ficha publicada!* (ID ${result.id})`,
              '',
              this.buildProviderSummary({ ...data, name: providerData.company, phone: providerData.phone }),
              '',
              result.updated
                ? 'Actualicé tu ficha existente en el directorio.'
                : 'Ya apareces en el directorio de proveedores verificados: cuando alguien pida un especialista de tu categoría y región, INSE AI te recomendará por mensaje privado.',
              '',
              'El distintivo ⭐ *Proveedor Pro* lo asigna un administrador tras verificar tus antecedentes.',
              'Para modificar tu ficha dime «quiero actualizar mi ficha de proveedor» (o escribe *!registrar*). Para ver tus datos, pregunta «¿cuál es mi perfil?».'
            ].join('\n')
          );
          return;
        }
        if (isNo(text)) {
          await this.db.setPending(senderId, null);
          await reply('Entendido, no publiqué tu ficha. Puedes retomarlo cuando quieras diciéndome «quiero registrarme como proveedor» o con *!registrar*.');
          return;
        }
        await reply('Responde *SÍ* para publicar tu ficha o *NO* para cancelar. (Escribe *cancelar* para salir).');
        return;
      }
      default:
        await this.db.setPending(senderId, null);
        await reply('Algo se desordenó con el registro. Dime «quiero registrarme como proveedor» o escribe *!registrar* para comenzar de nuevo.');
    }
  }

  // ------------------------- Comandos -------------------------

  async handleCommand({ command, msg, chatId, isGroup, senderId, senderAltId = '', senderName, quote }) {
    await this.markRead(msg.key);
    const chatType = isGroup ? 'group' : 'dm';
    const reply = (response, extra = {}) => {
      return this.recordAndSend({
        chatId,
        chatType,
        userId: senderId,
        userName: senderName,
        message: `!${command.name}${command.args ? ' ' + command.args : ''}`,
        response,
        topic: 'command',
        category: 'general',
        quote,
        ...extra
      });
    };

    switch (command.name) {
      case 'menu':
      case 'ayuda':
        await reply((this.spec && this.spec.helpText) ? this.spec.helpText(this.config.botName) : helpText(this.config.botName));
        return;

      case 'perfil': {
        const profile = await this.db.getProfile(senderId);
        const rep = await this.db.getReputation(senderId);
        const provider = await this.db.getProviderByUser(senderId);
        const lines = ['👤 *Tu perfil en INSE AI*'];
        if (profile && (profile.name || profile.onboarding_complete)) {
          lines.push(
            `• Nombre: ${profile.name || '—'}`,
            `• Certificación SEC: ${profile.certification || 'No indicada'}`,
            `• Región: ${profile.region || 'No indicada'}`,
            `• Especialidad: ${profile.specialty || 'No indicada'}`
          );
        } else {
          lines.push('Aún no tienes perfil profesional. Cuando ingreses a un grupo o completes el registro, lo guardo aquí.');
        }
        lines.push('', `⚡ Reputación: ${rep?.voltios || 0} voltios — ${rep?.rank || 'Aprendiz'}`);
        if (provider && provider.status === 'active') {
          lines.push(
            '',
            `🏪 Proveedor verificado: *${provider.company || provider.name}* (${provider.category}, ${provider.region})${provider.is_pro ? ' ⭐ Pro' : ''} — ID ${provider.id}`
          );
        }
        await reply(lines.join('\n'));
        return;
      }

      case 'voltios':
      case 'reputacion': {
        const rep = await this.db.getReputation(senderId);
        await reply(
          [
            '⚡ *Voltios de Comunidad*',
            '',
            `• Voltios: ${rep?.voltios || 0}`,
            `• Rango: ${rep?.rank || 'Aprendiz'}`,
            `• Puntaje de autoridad: ${Number(rep?.authority_score || 0).toFixed(1)}`,
            `• Respuestas destacadas: ${rep?.answers_count || 0}`,
            `• Gracias recibidas: ${rep?.thanks_count || 0}`,
            '',
            'Ganas voltios al aportar soluciones técnicas, compartir documentos oficiales y recibir 👍 en tus mensajes.'
          ].join('\n')
        );
        return;
      }

      case 'rank': {
        const top = await this.db.getTopExperts(5);
        if (!top.length) {
          await reply('Todavía no hay especialistas con voltios en la comunidad. ¡Sé el primero en aportar soluciones y aparecer en el ranking!');
          return;
        }
        const mentions = [];
        const medals = ['🥇', '🥈', '🥉', '4️⃣', '5️⃣'];
        const lines = ['🏆 *Ranking de especialistas INSE AI*', ''];
        top.forEach((e, i) => {
          const jid = normalizeJid(e.user_id);
          let name = e.display_name || e.name || 'Miembro';
          if (security.isValidWaJid(jid)) {
            mentions.push(jid);
            name = security.mentionTag(jid);
          }
          lines.push(
            `${medals[i] || '•'} ${name} — ${e.voltios} voltios · ${e.rank || 'Aprendiz'}${e.specialty ? ' · ' + e.specialty : ''}${e.region ? ' (' + e.region + ')' : ''}`
          );
        });
        await reply(lines.join('\n'), { mentions });
        return;
      }

      case 'proveedores':
      case 'proveedor':
        await this.handleProvidersCommand({ command, isGroup, senderId, reply });
        return;

      case 'registrar': {
        const existing = await this.db.getProviderByUser(senderId);
        const preface = existing
          ? `Vamos a actualizar tu ficha actual (${existing.company || existing.name}) en el directorio de proveedores verificados.`
          : undefined;
        if (isGroup) {
          await reply('📩 Te escribí por privado para registrar tu ficha de proveedor verificado.');
          await this.startProviderFlow({ chatId: senderId, userId: senderId, senderName, preface });
        } else {
          await this.startProviderFlow({ chatId, userId: senderId, senderName, preface });
        }
        return;
      }

      case 'aprobar': {
        if (!this.isAdminUser(senderId, senderAltId)) {
          await reply('Solo un administrador puede aprobar proveedores Pro.');
          return;
        }
        const id = Number(String(command.args || '').trim());
        if (!Number.isFinite(id) || id <= 0) {
          await reply('Uso: *!aprobar <ID>* (el ID aparece en la ficha del proveedor).');
          return;
        }
        const p = await this.db.setProviderPro(id, 1, 'active');
        if (!p) {
          await reply(`No encontré al proveedor con ID ${id}.`);
          return;
        }
        await reply(`✅ Proveedor #${p.id} (${p.company || p.name}) ahora es ⭐ *Proveedor Pro*.`);
        const pj = normalizeJid(p.user_id || '');
        if (security.isValidWaJid(pj)) {
          await this.sendDM(
            pj,
            `🎉 ¡Buenas noticias! Tu ficha de proveedor *${p.company || p.name}* fue verificada y ahora tiene el distintivo ⭐ *Proveedor Pro* en el directorio de INSE AI.`
          );
        }
        return;
      }

      case 'rechazar': {
        if (!this.isAdminUser(senderId, senderAltId)) {
          await reply('Solo un administrador puede retirar proveedores.');
          return;
        }
        const id = Number(String(command.args || '').trim());
        if (!Number.isFinite(id) || id <= 0) {
          await reply('Uso: *!rechazar <ID>*');
          return;
        }
        const p = await this.db.setProviderPro(id, 0, 'rejected');
        if (!p) {
          await reply(`No encontré al proveedor con ID ${id}.`);
          return;
        }
        await reply(`🚫 Proveedor #${p.id} (${p.company || p.name}) fue retirado del directorio.`);
        const pj = normalizeJid(p.user_id || '');
        if (security.isValidWaJid(pj)) {
          await this.sendDM(pj, 'Tu ficha de proveedor fue retirada del directorio de INSE AI. Si crees que es un error, contacta a un administrador del grupo.');
        }
        return;
      }

      case 'pendientes': {
        if (!this.isAdminUser(senderId, senderAltId)) {
          await reply('Solo un administrador puede ver los proveedores pendientes.');
          return;
        }
        const list = await this.db.listPendingProviders();
        if (!list.length) {
          await reply('No hay proveedores pendientes de verificación.');
          return;
        }
        const lines = ['📋 *Proveedores sin estado Pro*', ''];
        for (const p of list) {
          lines.push(
            `#${p.id} · ${p.company || p.name} — ${p.category} · ${p.region}${p.status !== 'active' ? ' · ' + p.status : ''}`
          );
        }
        lines.push('', 'Usa *!aprobar <ID>* para dar el estado Pro o *!rechazar <ID>* para retirar del directorio.');
        await reply(lines.join('\n'));
        return;
      }

      case 'estado': {
        if (!this.isAdminUser(senderId, senderAltId)) {
          await reply('Solo un administrador puede ver el estado del bot.');
          return;
        }
        const stats = await this.db.getStats();
        await reply(
          [
            '🤖 *Estado de INSE AI*',
            '',
            `• Motor de inteligencia: ${gemini.isConfigured() ? 'operativo' : 'sin configurar'}`,
            `• Interactions registradas: ${stats.interactions}`,
            `• Conocimiento: ${stats.knowledge} entradas (${stats.validatedKnowledge} validadas)`,
            `• Proveedores: ${stats.providers}`,
            `• Usuarios con reputación: ${stats.users}`,
            `• Investigaciones pendientes: ${this.pendingResearch.size}`
          ].join('\n')
        );
        return;
      }

      default:
        await reply('Comando no reconocido. Escríbeme lo que necesitas en tus palabras o usa *!menu* para ver la ayuda.');
    }
  }

  async handleProvidersCommand({ command, isGroup, senderId, reply }) {
    const args = command.args || '';
    let category = this.sec.detectCategory(args);
    if (category === 'general') category = null;
    const region = this.sec.extractRegion(args);

    let providers = await this.db.findProviders({ category, region, limit: 5 });
    if (!providers.length && (category || region)) {
      providers = await this.db.findProviders({ limit: 5 });
    }
    if (!providers.length) {
      await reply('Todavía no hay proveedores verificados en el directorio. Si eres instalador o proveedor, dime «quiero registrarme como proveedor» o escribe *!registrar*.');
      return;
    }

    const mentions = [];
    const lines = ['🏪 *Proveedores verificados*', ''];
    for (const p of providers.slice(0, 5)) {
      const jid = normalizeJid(p.user_id || '');
      let contact = p.phone || 'por definir';
      if (security.isValidWaJid(jid)) {
        mentions.push(jid);
        contact = security.mentionTag(jid);
      }
      lines.push(`• *${p.company || p.name}* — ${p.category} · ${p.region}${p.comuna ? ' (' + p.comuna + ')' : ''}${p.is_pro ? ' ⭐ Pro' : ''}`);
      if (p.specialization) lines.push(`  🔧 ${p.specialization}`);
      if (p.certification) lines.push(`  🎖️ ${p.certification}`);
      lines.push(`  📞 ${contact}`, '');
    }
    const textOut = lines.join('\n').trim();

    if (isGroup) {
      await reply('📩 Te envié la lista de proveedores verificados por privado. Los contactos solo se comparten por mensaje directo.');
      await this.sendDM(senderId, textOut, { mentions });
    } else {
      await reply(textOut, { mentions });
    }
  }

  // ------------------------- Investigación autónoma web -------------------------

  scheduleResearch({ chatId, userId, userName, question, askMessageId, category, region }) {
    if (!gemini.isConfigured()) return;
    const key = `${chatId}:${askMessageId}`;
    if (this.pendingResearch.has(key)) return;
    const timer = setTimeout(() => {
      this.pendingResearch.delete(key);
      this.runResearchAndDM({ userId, userName, question, category, region, groupChatId: chatId, askMessageId }).catch((err) =>
        this.logger.warn({ err: err?.message }, 'Error en investigación autónoma')
      );
    }, this.config.researchTimeoutMs);
    if (timer.unref) timer.unref();
    this.pendingResearch.set(key, { chatId, userId, userName, question, askMessageId, category, region, timer });
    this.logger.info({ chatId, userId, timeoutMs: this.config.researchTimeoutMs }, 'Investigación autónoma programada');
  }

  async runResearchAndDM({ userId, userName, question, category, region, groupChatId = null, askMessageId = null }) {
    void region;
    void askMessageId;
    if (!gemini.isConfigured()) return;

    let research;
    try {
      research = await gemini.researchWeb({ question });
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'La investigación web falló');
      return;
    }

    const text = (research?.text || '').trim();
    const sources = research?.sources || [];
    if (!text || (!sources.length && gemini.isNoSpecifiedAnswer(text))) {
      this.logger.info({ userId }, 'Investigación web sin resultados confiables');
      return;
    }

    const safeQuestion = question.length > 140 ? question.slice(0, 137) + '…' : question;
    const lines = [
      '🔎 *Investigación INSE AI*',
      groupChatId ? `Sobre tu consulta en el grupo: «${safeQuestion}»` : `Sobre tu consulta: «${safeQuestion}»`,
      '',
      text
    ];
    if (sources.length) {
      lines.push('', '📎 *Fuentes:*');
      for (const s of sources.slice(0, 5)) {
        lines.push(`• ${s.title ? s.title + ' — ' : ''}${s.uri}`);
      }
    }
    const response = security.filterOutput(lines.join('\n'), security.getSecretValues());
    await this.sendDM(userId, response);
    try {
      await this.db.logInteraction({
        chatId: userId,
        chatType: 'dm',
        userId,
        userName: userName || '',
        message: question,
        response,
        topic: 'research',
        category: category || 'general',
        answeredBy: 'web_research'
      });
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'No se pudo registrar la investigación');
    }
  }

  // ------------------------- Feedback reactivo (👍 / 👎) -------------------------

  async onReactions(reactions) {
    if (!Array.isArray(reactions)) return;
    for (const r of reactions) {
      if (!r) continue;
      const targetKey = r.key || null;
      const reaction = r.reaction || {};
      const reactionKey = reaction.key || {};
      const chatId = reactionKey.remoteJid || targetKey?.remoteJid || '';
      if (!chatId) continue;
      const isGroup = isGroupJid(chatId);
      const reactorRaw = isGroup ? reactionKey.participant || reactionKey.remoteJid || '' : reactionKey.remoteJid || '';
      await this.react({
        chatId,
        targetKey,
        emoji: reaction.text || '',
        reactorId: normalizeJid(reactorRaw),
        reactorName: ''
      });
    }
  }

  async react({ chatId, targetKey, emoji, reactorId }) {
    if (!emoji || !targetKey?.id || !reactorId || !chatId) return;
    if (this.botJidsList().includes(reactorId)) return;
    const dedupeKey = `${chatId}:${targetKey.id}:${reactorId}:${emoji}`;
    if (this.reactionSeen.has(dedupeKey)) return;
    this.reactionSeen.set(dedupeKey, Date.now());

    const positive = POSITIVE_REACTIONS.includes(emoji) || emoji.includes('👍') || emoji.includes('❤');
    const negative = NEGATIVE_REACTIONS.includes(emoji) || emoji.includes('👎');
    if (!positive && !negative) return;
    const isGroup = isGroupJid(chatId);

    // 1) ¿La reacción apunta a un mensaje de INSE AI?
    let interaction = null;
    try {
      interaction = await this.db.getInteractionByBotMessage(targetKey.id);
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'No se pudo buscar la interacción del mensaje reaccionado');
    }
    if (interaction) {
      if (positive) {
        await this.db.setFeedback(interaction.id, 'like');
        try {
          if (interaction.response) {
            const { entry } = await this.db.addKnowledge({
              question: interaction.message,
              answer: interaction.response,
              source: 'user_feedback',
              category: interaction.category || 'general'
            });
            if (entry) await this.db.voteKnowledge(entry.question, 'like');
          }
        } catch (err) {
          this.logger.warn({ err: err?.message }, 'No se pudo guardar conocimiento desde 👍');
        }
      } else {
        await this.db.setFeedback(interaction.id, 'dislike');
        try {
          await this.db.voteKnowledge(interaction.message, 'dislike');
        } catch (_) {
          /* no crítico */
        }
        this.handleNegativeFeedback(interaction).catch((err) =>
          this.logger.warn({ err: err?.message }, 'Error en automejora por 👎')
        );
      }
      return;
    }

    // 2) ¿👍 a un aporte de otro miembro del grupo? → Voltios por "gracias"
    if (positive && isGroup) {
      const author = this.recentAuthors.get(targetKey.id);
      if (!author || author.chatId !== chatId || author.userId === reactorId) return;
      const pointKey = `${chatId}:${targetKey.id}:${reactorId}`;
      if (this.reactionPointsSeen.has(pointKey)) return;
      this.reactionPointsSeen.set(pointKey, Date.now());
      try {
        await this.db.addVoltios({ userId: author.userId, name: author.name, points: 10, isThanks: true });
        this.logger.info({ author: author.userId, points: 10 }, 'Voltios otorgados por 👍 a un aporte de la comunidad');
      } catch (err) {
        this.logger.warn({ err: err?.message }, 'No se pudieron sumar voltios por reacción');
      }
    }
  }

  async handleNegativeFeedback(interaction) {
    let improved = null;
    try {
      improved = await gemini.improveFromFeedback({
        question: interaction.message,
        answer: interaction.response,
        feedback: 'dislike'
      });
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'No se pudo generar corrección automática');
    }
    if (improved) {
      try {
        await this.db.addKnowledge({
          question: improved.question,
          answer: improved.answer,
          source: 'correction',
          category: improved.category
        });
      } catch (err) {
        this.logger.warn({ err: err?.message }, 'No se pudo guardar la corrección');
      }
    }

    const owner = this.config.ownerNumbers[0];
    if (owner) {
      const trim = (s, n = 280) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
      const notice = [
        '📉 *Feedback negativo en INSE AI*',
        '',
        `• Pregunta: ${trim(interaction.message)}`,
        `• Respuesta: ${trim(interaction.response)}`,
        `• Chat: ${interaction.chat_id}`
      ];
      if (improved) notice.push('', 'Propuse y guardé esta corrección en la base de conocimiento:', trim(improved.answer, 400));
      await this.sendDM(owner + '@s.whatsapp.net', notice.join('\n'));
    }
  }

  // ------------------------- Onboarding de nuevos miembros -------------------------

  async onGroupParticipantsUpdate(update) {
    if (!update || !update.id) return;
    if (update.action !== 'add') return;
    const chatId = update.id;
    if (!isGroupJid(chatId)) return;
    if (this.config.allowedGroups.length && !this.config.allowedGroups.includes(chatId)) return;

    const participants = Array.isArray(update.participants) ? update.participants : [];
    if (!participants.length) return;

    const meta = await this.getGroupMeta(chatId);
    const groupName = meta?.subject || 'el grupo';
    const joins = this.recentJoins.get(chatId) || [];

    for (const raw of participants) {
      const p = normalizeJid(raw);

      // Registrar el grupo automáticamente (el bot está presente si recibe este evento)
      this.trackGroup(chatId, groupName);

      if (!p || this.botJidsList().includes(p)) continue;

      joins.push({ userId: p, ts: Date.now(), awarded: false });
      this.recentJoins.set(chatId, joins);

      const mention = security.mentionTag(p);
      const welcomeParts = [
        (this.spec && this.spec.welcomeText)
          ? this.spec.welcomeText(mention, groupName, this.config.welcomeDm, this.config.onboardingOnAdd)
          : `👋 ¡Bienvenido/a, ${mention}! Soy *INSE AI*, el asistente del grupo.\n\nAquí compartimos dudas de instalaciones eléctricas y normativa SEC entre colegas (sin enlaces externos ni contactos personales, por favor).`
      ];
      if (this.config.welcomeDm && this.config.onboardingOnAdd) {
        welcomeParts.push('Te escribí por privado para conocerte.');
      }
      const welcome = welcomeParts.join('\n\n');
      try {
        await this.sendHuman(chatId, welcome, { mentions: [p] });
      } catch (err) {
        this.logger.warn({ err: err?.message }, 'No se pudo enviar la bienvenida');
      }

      // Rastreamos que se envió la bienvenida a este miembro
      this.setOnboardingStatus(chatId, p, 'welcome_sent', 0, groupName);

      if (this.config.welcomeDm && this.config.onboardingOnAdd) {
        try {
          await this.startOnboardingDM({ userId: p, senderName: '', groupName });
          // Marcar que se inició la entrevista por DM
          this.setOnboardingStatus(chatId, p, 'started', 0, groupName);
        } catch (err) {
          this.logger.warn({ err: err?.message, participant: p }, 'No se pudo iniciar el onboarding por DM');
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Utilidades de módulo
// ---------------------------------------------------------------------------

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------

async function main() {
  const panelModule = require('./panel');
  const { AccountManager } = require('./accounts');
  const logger = panelModule.createLogger(process.env.LOG_LEVEL || 'info');

  const accountManager = new AccountManager();
  accountManager.load();
  await accountManager.startAll();

  logger.info({ accounts: accountManager.list().length }, 'Cuentas de WhatsApp cargadas');

  const activeBot = () => accountManager.getActive(process.env.ACTIVE_ACCOUNT_ID);

  let panel = null;
  if (String(process.env.PANEL_ENABLED || '1') !== '0') {
    try {
      panel = panelModule.createPanelServer({
        getBot: activeBot,
        logger,
        accountManager,
        reloadConfig: () => loadConfig()
      });
      const panelUrl = await panel.start();
      logger.info(
        { url: panelUrl, token: panel.generatedToken ? panel.token : '(PANEL_TOKEN)' },
        'Panel de control disponible'
      );
    } catch (err) {
      logger.warn({ err: err?.message }, 'No se pudo iniciar el panel de control');
      panel = null;
    }
  }

  const shutdown = async (signal) => {
    logger.info({ signal }, 'Apagando INSE AI...');
    try {
      if (panel) await panel.stop();
    } catch (_) {
      /* noop */
    }
    try {
      await accountManager.stopAll();
    } catch (_) {
      /* noop */
    }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error({ reason: reason?.stack || reason }, 'Unhandled rejection'));
  process.on('uncaughtException', (err) => logger.error({ err: err?.stack || err }, 'Uncaught exception'));
}

module.exports = {
  InseBot,
  loadConfig,
  helpText,
  // helpers exportados para pruebas
  normalizeJid,
  isGroupJid,
  isStatusBroadcast,
  unwrapContent,
  extractContent,
  getContextInfo,
  jidDigits,
  onlyDigits,
  _internals: {
    POSITIVE_REACTIONS,
    NEGATIVE_REACTIONS,
    GREETING_REGEX,
    THANKS_REGEX
  }
};

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('No se pudo iniciar INSE AI:', err);
    process.exit(1);
  });
}

