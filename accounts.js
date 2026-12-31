'use strict';

/**
 * accounts.js — Gestor de cuentas multi-account para INSE AI.
 *
 * Permite ejecutar varias cuentas de WhatsApp en el mismo proceso, cada una
 * con:
 *   - Su propia sesión de autenticación de Baileys (carpeta sessions/<id>/).
 *   - Su propia base de datos SQLite (archivo data/<id>.db o DATABASE_PATH).
 *   - Su propia especialidad (perfil de dominio: sec, cocina, ...).
 *   - Su propia configuración (números admin, grupos permitidos, modo de respuesta, ...).
 *
 * El archivo `accounts.json` (raíz del proyecto) define las cuentas:
 *
 *   [
 *     { "id": "sec", "name": "INSE AI SEC", "specialty": "sec", "botName": "INSE AI", "enabled": true },
 *     { "id": "cocina", "name": "CocinaChat", "specialty": "cocina", "botName": "CocinaChat", "enabled": true }
 *   ]
 *
 * Si no existe accounts.json, se usa una cuenta por defecto construida desde
 * .env (comportamiento actual de un solo bot).
 */

const fs = require('fs');
const path = require('path');
const { Database, DEFAULT_DB_FILE } = require('./database');
const security = require('./security');

const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');
const DATA_DIR = path.join(__dirname, 'data');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function parseCsv(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function onlyDigits(v) {
  return String(v || '').replace(/\D/g, '');
}

/**
 * Carga la lista de cuentas desde accounts.json. Cada entrada se normaliza a
 * un objeto de configuración usable directamente por InseBot.
 * @returns {Array<{id,name,specialty,botName,enabled,sessionsDir,dbPath,ownerNumbers,adminNumbers,allowedGroups,groupReplyMode,intent,researchTimeoutMs,...}>}
 */
function loadAccounts() {
  ensureDir(DATA_DIR);
  let raw = [];
  try {
    raw = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
  } catch (_) {
    /* accounts.json no existe aún: se usará la cuenta por defecto de .env */
  }
  if (!Array.isArray(raw)) return [];

  return raw.map((a) => {
    const sessionsDir = a.sessionsDir || path.join(__dirname, 'sessions', a.id || 'default');
    const dbPath = a.dbPath || path.join(DATA_DIR, `${a.id || 'default'}.db`);
    const cfg = {
      accountId: a.id || 'default',
      specialty: a.specialty || security.DEFAULT_SPECIALTY_ID,
      botName: a.botName || 'INSE AI',
      sessionsDir,
      dbPath,
      ownerNumbers: parseCsv(a.ownerNumbers || '').map(onlyDigits).filter(Boolean),
      adminNumbers: [...new Set([...parseCsv(a.adminNumbers || '').map(onlyDigits), ...parseCsv(a.ownerNumbers || '').map(onlyDigits)].filter(Boolean))],
      allowedGroups: parseCsv(a.allowedGroups || []),
      groupReplyMode: a.groupReplyMode || 'intent',
      welcomeDm: a.welcomeDm !== false,
      onboardingOnAdd: a.onboardingOnAdd !== false,
      dmCooldownMs: a.dmCooldownMs ?? 24 * 60 * 60 * 1000,
      // Enrutador de intención
      intent: {
        minConfidence: a.intentMinConfidence ?? 0.75,
        perUserCooldownMs: a.intentUserCooldownMs ?? 3000,
        maxPerChat: a.intentMaxPerChat ?? 8,
        windowMs: a.intentWindowMs ?? 60000,
        continuationMs: a.intentContinuationMs ?? 120000,
        waitForHumanMs: a.intentWaitForHumanMs ?? 45000,
        threadIdleMs: a.intentThreadIdleMs ?? 180000,
        threadNoInterestMs: a.intentThreadNoInterestMs ?? 90000,
        learningEnabled: a.intentLearning !== false
      },
      researchTimeoutMs: a.researchTimeoutMs ?? 90000,
      bubbleMaxLen: a.bubbleMaxLen ?? 650,
      maxBubbles: a.maxBubbles ?? 4,
      typing: {
        enabled: a.disableTypingSimulation !== true,
        minMs: a.typingMinMs ?? 700,
        perCharMs: a.typingPerCharMs ?? 35,
        maxMs: a.typingMaxMs ?? 5000,
        bubbleMaxMs: a.typingBubbleMaxMs ?? 2200
      },
      pacing: {
        enabled: a.disableTypingSimulation !== true,
        chatGapMs: a.sendGapMs ?? 800,
        jitterMs: a.sendJitterMs ?? 500,
        globalGapMs: a.globalSendGapMs ?? 250
      }
    };
    return {
      id: a.id || 'default',
      name: a.name || a.id || 'default',
      specialty: cfg.specialty,
      botName: cfg.botName,
      enabled: a.enabled !== false,
      config: cfg
    };
  });
}

/**
 * Crea una instancia de InseBot para una cuenta, con su propia DB y sesión.
 * No la arranca (el caller llama a bot.start()).
 * @param {Object} account Cuenta normalizada por loadAccounts().
 * @returns {Promise<{account, db, bot}>}
 */
async function createBot(account) {
  ensureDir(account.config.sessionsDir);
  // Require perezoso para romper la dependencia circular index.js <-> accounts.js.
  const { InseBot } = require('./index');
  const db = new Database(account.config.dbPath);
  await db.init();
  const bot = new InseBot({ db, config: account.config });
  return { account, db, bot };
}

/**
 * AccountManager: arranca/detiene y localiza los bots de todas las cuentas.
 */
class AccountManager {
  constructor() {
    this.accounts = []; // configuración de cuentas
    this.bots = new Map(); // accountId -> { account, db, bot }
    this.activeId = null; // cuenta activa seleccionada (panel)
    this.started = false;
  }

  /** Lee accounts.json (o cuenta por defecto de .env si no existe). */
  load() {
    const accounts = loadAccounts();
    if (accounts.length === 0) {
      // Cuenta por defecto desde .env (comportamiento actual de un solo bot)
      const { loadConfig } = require('./index');
      const cfg = loadConfig();
      this.accounts = [{
        id: cfg.accountId || 'default',
        name: cfg.accountId || 'default',
        specialty: cfg.specialty,
        botName: cfg.botName,
        enabled: true,
        config: cfg
      }];
    } else {
      this.accounts = accounts;
    }
    return this.accounts;
  }

  /** Instancia (sin arrancar) los bots de todas las cuentas habilitadas. */
  async instantiate() {
    for (const acc of this.accounts) {
      if (!acc.enabled) continue;
      if (this.bots.has(acc.id)) continue;
      const created = await createBot(acc);
      this.bots.set(acc.id, created);
    }
    return this.bots;
  }

  /** Arranca todos los bots instanciados. */
  async startAll() {
    await this.instantiate();
    for (const [id, entry] of this.bots) {
      try {
        await entry.bot.start();
        entry.account.startedAt = Date.now();
      } catch (err) {
        entry.bot.logger.warn({ err: err?.message, account: id }, 'No se pudo arrancar el bot de la cuenta');
      }
    }
    this.started = true;
    return this.bots;
  }

  /** Detiene todos los bots. */
  async stopAll() {
    for (const [id, entry] of this.bots) {
      try {
        await entry.bot.stop();
      } catch (_) { /* noop */ }
    }
    this.bots.clear();
    this.started = false;
  }

  get(id) {
    return this.bots.get(id) ? this.bots.get(id).bot : null;
  }

  getEntry(id) {
    return this.bots.get(id) || null;
  }

  list() {
    return this.accounts.map((acc) => {
      const entry = this.bots.get(acc.id);
      const bot = entry ? entry.bot : null;
      return {
        id: acc.id,
        name: acc.name,
        specialty: acc.specialty,
        botName: acc.botName,
        enabled: acc.enabled,
        running: Boolean(bot && bot.connectionState === 'open'),
        paused: Boolean(bot && bot.paused),
        stopped: Boolean(bot && bot.stopped),
        state: bot ? bot.connectionState : null,
        qrText: bot ? bot.lastQr?.text || null : null
      };
    });
  }

  /** Devuelve el bot de la cuenta indicada, o el activo, o el primero en ejecución. */
  getActive(preferredId) {
    const id = preferredId || this.activeId;
    if (id && this.bots.has(id)) return this.bots.get(id).bot;
    for (const [, entry] of this.bots) {
      if (entry.bot.connectionState === 'open') return entry.bot;
    }
    const first = this.bots.values().next().value;
    return first ? first.bot : null;
  }

  /** Selecciona la cuenta activa que operará el panel. */
  setActive(id) {
    if (id && this.bots.has(id)) {
      this.activeId = id;
      return true;
    }
    return false;
  }
}

module.exports = {
  ACCOUNTS_FILE,
  loadAccounts,
  createBot,
  AccountManager,
  ensureDir,
  DATA_DIR
};
