'use strict';

/**
 * database.js — Persistencia local de INSE AI (SQLite).
 *
 * Tablas:
 *   interactions        — cada consulta/respuesta y su feedback (👍/👎)
 *   learned_knowledge   — base de conocimiento interna (automejora continua)
 *   verified_providers  — directorio comercial para matchmaking por DM
 *   user_reputation     — gamificación ("Voltios de Comunidad" y rangos)
 *   user_profiles       — perfil profesional + estado de onboarding/negociación
 *   bot_messages        — mapa mensaje del bot -> interacción (para reacciones)
 *
 * Driver: usa el paquete `sqlite3` si está disponible y compilado; si no,
 * usa el módulo nativo `node:sqlite` (Node >= 22.5). Así funciona sin
 * dependencias nativas adicionales.
 */

const path = require('path');

const DEFAULT_DB_FILE = path.join(__dirname, 'sec_bot_memory.db');

// ---------------------------------------------------------------------------
// Backend SQLite (sqlite3 o node:sqlite)
// ---------------------------------------------------------------------------

let Sqlite3 = null;
try {
  // eslint-disable-next-line global-require
  Sqlite3 = require('sqlite3').verbose ? require('sqlite3') : require('sqlite3');
} catch (_) {
  Sqlite3 = null;
}

class Sqlite3Backend {
  constructor(filename) {
    this.db = new Sqlite3.Database(filename);
  }
  exec(sql) {
    return new Promise((resolve, reject) => {
      this.db.exec(sql, (err) => (err ? reject(err) : resolve()));
    });
  }
  run(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function onRun(err) {
        if (err) return reject(err);
        resolve({ changes: this.changes, lastInsertRowid: this.lastID });
      });
    });
  }
  get(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
    });
  }
  all(sql, params = []) {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
  }
  close() {
    return new Promise((resolve, reject) => {
      this.db.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

class NodeSqliteBackend {
  constructor(filename) {
    let DatabaseSync;
    try {
      // eslint-disable-next-line global-require
      ({ DatabaseSync } = require('node:sqlite'));
    } catch (e) {
      throw new Error(
        'No hay driver SQLite disponible. Instala sqlite3 (npm install sqlite3) o usa Node >= 22.5 (node:sqlite).'
      );
    }
    this.db = new DatabaseSync(filename);
  }
  async exec(sql) {
    this.db.exec(sql);
  }
  async run(sql, params = []) {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...params.map(normalizeParam));
    return {
      changes: Number(res.changes || 0),
      lastInsertRowid: Number(res.lastInsertRowid || 0)
    };
  }
  async get(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.get(...params.map(normalizeParam));
  }
  async all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params.map(normalizeParam));
  }
  async close() {
    this.db.close();
  }
}

function normalizeParam(v) {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

function createBackend(filename) {
  if (Sqlite3) return new Sqlite3Backend(filename);
  return new NodeSqliteBackend(filename);
}

// ---------------------------------------------------------------------------
// Rangos (gamificación)
// ---------------------------------------------------------------------------

const RANKS = Object.freeze([
  { min: 1000, name: 'Leyenda Eléctrica' },
  { min: 500, name: 'Experto SEC' },
  { min: 250, name: 'Maestro Electricista' },
  { min: 100, name: 'Instalador Certificado' },
  { min: 30, name: 'Instalador' },
  { min: 0, name: 'Aprendiz' }
]);

function rankFromVoltios(voltios) {
  const v = Number(voltios) || 0;
  for (const r of RANKS) {
    if (v >= r.min) return r.name;
  }
  return 'Aprendiz';
}

function authorityFrom(row) {
  const voltios = Number(row.voltios) || 0;
  const answers = Number(row.answers_count) || 0;
  const thanks = Number(row.thanks_count) || 0;
  return Math.round((answers * 2 + thanks * 3 + voltios * 0.1) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Esquema
// ---------------------------------------------------------------------------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS interactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  chat_type TEXT DEFAULT 'group',
  user_id TEXT NOT NULL,
  user_name TEXT,
  message TEXT NOT NULL,
  response TEXT,
  topic TEXT,
  category TEXT,
  answered_by TEXT DEFAULT 'inse_ai',
  feedback TEXT,
  feedback_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_interactions_user ON interactions(user_id);
CREATE INDEX IF NOT EXISTS idx_interactions_chat ON interactions(chat_id);
CREATE INDEX IF NOT EXISTS idx_interactions_feedback ON interactions(feedback);

CREATE TABLE IF NOT EXISTS learned_knowledge (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL UNIQUE,
  answer TEXT NOT NULL,
  source TEXT DEFAULT 'community',
  category TEXT,
  validated INTEGER DEFAULT 0,
  likes INTEGER DEFAULT 0,
  dislikes INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_knowledge_validated ON learned_knowledge(validated);

CREATE TABLE IF NOT EXISTS verified_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  name TEXT NOT NULL,
  company TEXT,
  category TEXT NOT NULL DEFAULT 'instalacion',
  region TEXT NOT NULL DEFAULT 'Sin especificar',
  comuna TEXT,
  specialization TEXT,
  certification TEXT,
  phone TEXT,
  description TEXT,
  is_pro INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_providers_cat_region ON verified_providers(category, region);
CREATE INDEX IF NOT EXISTS idx_providers_user ON verified_providers(user_id);

CREATE TABLE IF NOT EXISTS user_reputation (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL UNIQUE,
  name TEXT,
  voltios INTEGER DEFAULT 0,
  authority_score REAL DEFAULT 0,
  answers_count INTEGER DEFAULT 0,
  thanks_count INTEGER DEFAULT 0,
  rank TEXT DEFAULT 'Aprendiz',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_reputation_voltios ON user_reputation(voltios);

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id TEXT PRIMARY KEY,
  name TEXT,
  certification TEXT,
  region TEXT,
  specialty TEXT,
  onboarding_step INTEGER DEFAULT 0,
  onboarding_complete INTEGER DEFAULT 0,
  pending TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS bot_messages (
  message_id TEXT PRIMARY KEY,
  interaction_id INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bot_messages_interaction ON bot_messages(interaction_id);

CREATE TABLE IF NOT EXISTS intent_learning (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL DEFAULT 'global',
  pattern TEXT NOT NULL,
  signal TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0,
  hits INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(scope, pattern, signal)
);
CREATE INDEX IF NOT EXISTS idx_intent_learning_scope ON intent_learning(scope);

CREATE TABLE IF NOT EXISTS tracked_groups (
  chat_id TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL DEFAULT 'Sin nombre',
  participant_count INTEGER DEFAULT 0,
  joined_at TEXT DEFAULT CURRENT_TIMESTAMP,
  last_activity TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_tracked_groups_chat ON tracked_groups(chat_id);
`;

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

class Database {
  constructor(filename = process.env.DATABASE_PATH || DEFAULT_DB_FILE) {
    this.filename = filename;
    this.backend = null;
    this.ready = false;
  }

  get driver() {
    return Sqlite3 ? 'sqlite3' : 'node:sqlite';
  }

  async init() {
    if (this.ready) return this;
    this.backend = createBackend(this.filename);
    await this.backend.exec('PRAGMA foreign_keys = ON;');
    await this.backend.exec(SCHEMA);
    this.ready = true;
    return this;
  }

  async close() {
    if (!this.backend) return;
    try {
      await this.backend.close();
    } finally {
      this.backend = null;
      this.ready = false;
    }
  }

  _run(sql, params) {
    return this.backend.run(sql, params);
  }
  _get(sql, params) {
    return this.backend.get(sql, params);
  }
  _all(sql, params) {
    return this.backend.all(sql, params);
  }

  _assertReady() {
    if (!this.ready) throw new Error('Database no inicializada. Llama a db.init() primero.');
  }

  // ------------------------- Interacciones -------------------------

  async logInteraction({
    chatId,
    chatType = 'group',
    userId,
    userName = '',
    message,
    response = null,
    topic = null,
    category = null,
    answeredBy = 'inse_ai'
  }) {
    this._assertReady();
    const r = await this._run(
      `INSERT INTO interactions (chat_id, chat_type, user_id, user_name, message, response, topic, category, answered_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [chatId, chatType, userId, userName, message, response, topic, category, answeredBy]
    );
    return r.lastInsertRowid;
  }

  async setInteractionResponse(interactionId, response, { topic, category, answeredBy = 'inse_ai' } = {}) {
    this._assertReady();
    await this._run(
      `UPDATE interactions
         SET response = ?, topic = COALESCE(?, topic), category = COALESCE(?, category),
             answered_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [response, topic || null, category || null, answeredBy, interactionId]
    );
  }

  async getInteraction(id) {
    this._assertReady();
    return this._get('SELECT * FROM interactions WHERE id = ?', [id]);
  }

  async setFeedback(interactionId, feedback, at = new Date().toISOString()) {
    this._assertReady();
    const value = feedback === 'like' || feedback === '👍' ? 'like' : feedback === 'dislike' || feedback === '👎' ? 'dislike' : null;
    if (!value) return { updated: false, interaction: await this.getInteraction(interactionId) };
    const r = await this._run(
      `UPDATE interactions SET feedback = ?, feedback_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [value, at, interactionId]
    );
    return { updated: r.changes > 0, interaction: await this.getInteraction(interactionId) };
  }

  async addBotMessage(messageId, interactionId) {
    this._assertReady();
    if (!messageId) return;
    await this._run(
      `INSERT INTO bot_messages (message_id, interaction_id) VALUES (?, ?)
       ON CONFLICT(message_id) DO UPDATE SET interaction_id = excluded.interaction_id`,
      [messageId, interactionId]
    );
  }

  async addBotMessages(messageIds, interactionId) {
    for (const id of messageIds || []) {
      await this.addBotMessage(id, interactionId);
    }
  }

  async getInteractionByBotMessage(messageId) {
    this._assertReady();
    if (!messageId) return null;
    const link = await this._get('SELECT interaction_id FROM bot_messages WHERE message_id = ?', [messageId]);
    if (!link) return null;
    return this.getInteraction(link.interaction_id);
  }

  async getRecentInteractions(limit = 20) {
    this._assertReady();
    return this._all('SELECT * FROM interactions ORDER BY id DESC LIMIT ?', [limit]);
  }

  // ------------------------- Conocimiento -------------------------

  async getKnowledgeByQuestion(question) {
    this._assertReady();
    return this._get('SELECT * FROM learned_knowledge WHERE question = ?', [question]);
  }

  /**
   * Inserta conocimiento; si la pregunta ya existe devuelve la entrada existente.
   * @returns {{entry: object, created: boolean}}
   */
  async addKnowledge({ question, answer, source = 'community', category = null, validated = 0 }) {
    this._assertReady();
    if (!question || !answer) throw new Error('question y answer son obligatorios');
    const existing = await this.getKnowledgeByQuestion(question);
    if (existing) {
      if (!existing.validated && answer && answer !== existing.answer && (source === 'correction' || source === 'admin')) {
        await this._run(
          `UPDATE learned_knowledge SET answer = ?, source = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [answer, source, existing.id]
        );
        return { entry: await this.getKnowledgeByQuestion(question), created: false };
      }
      return { entry: existing, created: false };
    }
    const r = await this._run(
      `INSERT INTO learned_knowledge (question, answer, source, category, validated) VALUES (?, ?, ?, ?, ?)`,
      [question, answer, source, category, validated ? 1 : 0]
    );
    return { entry: await this._get('SELECT * FROM learned_knowledge WHERE id = ?', [r.lastInsertRowid]), created: true };
  }

  async voteKnowledge(question, vote) {
    this._assertReady();
    const entry = await this.getKnowledgeByQuestion(question);
    if (!entry) return null;
    const delta = vote === 'like' ? 1 : -1;
    await this._run(
      `UPDATE learned_knowledge
          SET likes = likes + ?, dislikes = dislikes + ?,
              validated = CASE WHEN (likes + ?) - (dislikes + ?) >= 2 THEN 1 ELSE validated END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [vote === 'like' ? 1 : 0, vote === 'dislike' ? 1 : 0, vote === 'like' ? 1 : 0, vote === 'dislike' ? 1 : 0, entry.id]
    );
    if (delta === 0) return this.getKnowledgeByQuestion(question);
    return this.getKnowledgeByQuestion(question);
  }

  async validateKnowledge(question, validated = 1) {
    this._assertReady();
    await this._run(
      `UPDATE learned_knowledge SET validated = ?, updated_at = CURRENT_TIMESTAMP WHERE question = ?`,
      [validated ? 1 : 0, question]
    );
    return this.getKnowledgeByQuestion(question);
  }

  async getValidatedKnowledge(limit = 25) {
    this._assertReady();
    return this._all(
      `SELECT * FROM learned_knowledge WHERE validated = 1 ORDER BY likes DESC, updated_at DESC LIMIT ?`,
      [limit]
    );
  }

  async searchKnowledge(text, limit = 5) {
    this._assertReady();
    const tokens = tokenizeForSearch(text);
    // Candidatos: validados o con votos positivos, más recientes.
    const rows = await this._all(
      `SELECT * FROM learned_knowledge
        ORDER BY validated DESC, likes DESC, updated_at DESC
        LIMIT 400`
    );
    if (!rows.length) return [];
    if (!tokens.length) return rows.slice(0, limit);

    const normQuery = normalizeLower(text);
    const scored = [];
    for (const row of rows) {
      const q = normalizeLower(row.question || '');
      const a = normalizeLower(row.answer || '');
      let score = 0;
      for (const t of tokens) {
        if (q.includes(t)) score += 3;
        if (a.includes(t)) score += 1;
      }
      if (q && normQuery.includes(q)) score += 10;
      if (score > 0) {
        if (row.validated) score += 2;
        score += Math.min(3, (Number(row.likes) || 0) * 0.5);
        scored.push({ ...row, score });
      }
    }
    scored.sort((x, y) => y.score - x.score);
    return scored.slice(0, limit);
  }

  // ------------------------- Proveedores -------------------------

  async registerProvider(data) {
    this._assertReady();
    const {
      userId = null,
      name,
      company = null,
      category = 'instalacion',
      region = 'Sin especificar',
      comuna = null,
      specialization = null,
      certification = null,
      phone = null,
      description = null,
      isPro = 0,
      status = 'active'
    } = data || {};
    if (!name) throw new Error('El proveedor requiere nombre');

    const existing = userId ? await this.getProviderByUser(userId) : null;
    if (existing) {
      await this._run(
        `UPDATE verified_providers
            SET name = ?, company = ?, category = ?, region = ?, comuna = ?, specialization = ?,
                certification = ?, phone = ?, description = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [name, company, category, region, comuna, specialization, certification, phone, description, existing.id]
      );
      return { id: existing.id, updated: true, provider: await this._get('SELECT * FROM verified_providers WHERE id = ?', [existing.id]) };
    }
    const r = await this._run(
      `INSERT INTO verified_providers
         (user_id, name, company, category, region, comuna, specialization, certification, phone, description, is_pro, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, name, company, category, region, comuna, specialization, certification, phone, description, isPro ? 1 : 0, status]
    );
    return { id: r.lastInsertRowid, updated: false, provider: await this._get('SELECT * FROM verified_providers WHERE id = ?', [r.lastInsertRowid]) };
  }

  async getProvider(id) {
    this._assertReady();
    return this._get('SELECT * FROM verified_providers WHERE id = ?', [id]);
  }

  async getProviderByUser(userId) {
    this._assertReady();
    return this._get('SELECT * FROM verified_providers WHERE user_id = ?', [userId]);
  }

  async findProviders({ category = null, region = null, query = null, limit = 5, includeInactive = false } = {}) {
    this._assertReady();
    const where = [];
    const params = [];
    if (!includeInactive) where.push("status = 'active'");
    if (category) {
      where.push('LOWER(category) = LOWER(?)');
      params.push(category);
    }
    if (region) {
      where.push('LOWER(region) = LOWER(?)');
      params.push(region);
    }
    if (query) {
      const like = `%${String(query).toLowerCase()}%`;
      where.push(
        '(LOWER(name) LIKE ? OR LOWER(COALESCE(company, \'\')) LIKE ? OR LOWER(COALESCE(specialization, \'\')) LIKE ? OR LOWER(COALESCE(description, \'\')) LIKE ? OR LOWER(category) LIKE ?)'
      );
      params.push(like, like, like, like, like);
    }
    const sql = `SELECT * FROM verified_providers ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY is_pro DESC, updated_at DESC LIMIT ?`;
    params.push(limit);
    return this._all(sql, params);
  }

  async listPendingProviders() {
    this._assertReady();
    return this._all("SELECT * FROM verified_providers WHERE is_pro = 0 ORDER BY created_at DESC LIMIT 30");
  }

  /** Lista todos los proveedores (para el panel de control). */
  async listProviders({ limit = 200 } = {}) {
    this._assertReady();
    const lim = Math.max(1, Math.min(500, Number(limit) || 200));
    return this._all('SELECT * FROM verified_providers ORDER BY id DESC LIMIT ?', [lim]);
  }

  async setProviderPro(id, isPro = 1, status = 'active') {
    this._assertReady();
    await this._run(
      `UPDATE verified_providers SET is_pro = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [isPro ? 1 : 0, status, id]
    );
    return this.getProvider(id);
  }

  // ------------------------- Reputación / gamificación -------------------------

  async addVoltios({ userId, name = null, points = 0, isAnswer = false, isThanks = false }) {
    this._assertReady();
    if (!userId) return null;
    const pts = Math.trunc(Number(points) || 0);
    await this._run(
      `INSERT INTO user_reputation (user_id, name, voltios, answers_count, thanks_count)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         voltios = voltios + excluded.voltios,
         answers_count = answers_count + excluded.answers_count,
         thanks_count = thanks_count + excluded.thanks_count,
         name = COALESCE(excluded.name, user_reputation.name),
         updated_at = CURRENT_TIMESTAMP`,
      [userId, name, Math.max(0, pts), isAnswer ? 1 : 0, isThanks ? 1 : 0]
    );
    const row = await this.getReputation(userId);
    if (!row) return null;
    const rank = rankFromVoltios(row.voltios);
    const authority = authorityFrom(row);
    await this._run(
      `UPDATE user_reputation SET rank = ?, authority_score = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`,
      [rank, authority, userId]
    );
    return { ...row, rank, authority_score: authority };
  }

  async getReputation(userId) {
    this._assertReady();
    return this._get(
      `SELECT ur.*, COALESCE(ur.name, up.name) AS display_name, up.region, up.specialty, up.certification
         FROM user_reputation ur
         LEFT JOIN user_profiles up ON up.user_id = ur.user_id
        WHERE ur.user_id = ?`,
      [userId]
    );
  }

  async getTopExperts(limit = 5) {
    this._assertReady();
    return this._all(
      `SELECT ur.*, COALESCE(ur.name, up.name) AS display_name, up.region, up.specialty, up.certification
         FROM user_reputation ur
         LEFT JOIN user_profiles up ON up.user_id = ur.user_id
        WHERE ur.voltios > 0
        ORDER BY ur.voltios DESC, ur.thanks_count DESC
        LIMIT ?`,
      [limit]
    );
  }

  /**
   * Busca el mejor especialista para escalar una consulta.
   * Prioriza coincidencia de especialidad + región, y luego relaja los filtros.
   */
  async getExpert({ category = null, region = null, excludeUserId = null } = {}) {
    this._assertReady();
    const base = `SELECT ur.*, COALESCE(ur.name, up.name) AS display_name, up.region, up.specialty, up.certification
                    FROM user_reputation ur
                    LEFT JOIN user_profiles up ON up.user_id = ur.user_id
                   WHERE ur.voltios > 0 AND ur.user_id != COALESCE(?, '')`;
    const attempts = [];
    if (category && region) attempts.push({ where: 'AND up.region = ? AND LOWER(up.specialty) LIKE ?', params: [region, `%${String(category).toLowerCase()}%`] });
    if (region) attempts.push({ where: 'AND up.region = ?', params: [region] });
    if (category) attempts.push({ where: 'AND LOWER(up.specialty) LIKE ?', params: [`%${String(category).toLowerCase()}%`] });
    attempts.push({ where: '', params: [] });

    for (const att of attempts) {
      const sql = `${base} ${att.where} ORDER BY ur.voltios DESC, ur.thanks_count DESC LIMIT 1`;
      // eslint-disable-next-line no-await-in-loop
      const row = await this._get(sql, [excludeUserId || '', ...att.params]);
      if (row) return row;
    }
    return null;
  }

  // ------------------------- Perfiles / onboarding -------------------------

  async getProfile(userId) {
    this._assertReady();
    const row = await this._get('SELECT * FROM user_profiles WHERE user_id = ?', [userId]);
    if (row) row.pending = safeParseJson(row.pending);
    return row || null;
  }

  async upsertProfile(userId, fields = {}) {
    this._assertReady();
    const existing = await this._get('SELECT * FROM user_profiles WHERE user_id = ?', [userId]);
    const allowed = ['name', 'certification', 'region', 'specialty', 'onboarding_step', 'onboarding_complete'];
    const updates = {};
    for (const key of allowed) {
      if (fields[key] !== undefined) updates[key] = fields[key];
    }
    if (!existing) {
      const cols = ['user_id', ...Object.keys(updates)];
      const vals = [userId, ...Object.values(updates)];
      const r = await this._run(
        `INSERT INTO user_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        vals
      );
      void r;
    } else if (Object.keys(updates).length) {
      const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
      await this._run(
        `UPDATE user_profiles SET ${sets}, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`,
        [...Object.values(updates), userId]
      );
    } else {
      await this._run('UPDATE user_profiles SET updated_at = CURRENT_TIMESTAMP WHERE user_id = ?', [userId]);
    }
    const row = await this._get('SELECT * FROM user_profiles WHERE user_id = ?', [userId]);
    row.pending = safeParseJson(row.pending);
    return row;
  }

  async setPending(userId, pending) {
    this._assertReady();
    await this.upsertProfile(userId, {});
    await this._run(
      'UPDATE user_profiles SET pending = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?',
      [pending ? JSON.stringify(pending) : null, userId]
    );
    return this.getProfile(userId);
  }

  async getPending(userId) {
    const p = await this.getProfile(userId);
    return p ? p.pending || null : null;
  }

  async completeOnboarding(userId) {
    await this.upsertProfile(userId, { onboarding_complete: 1, onboarding_step: 99 });
    return this.setPending(userId, null);
  }

  // ------------------------- Aprendizaje de intención -------------------------

  /**
   * Acumula una señal implícita de los usuarios para un patrón de mensaje.
   * Señales: must_respond (el usuario insistió o repitió: quería respuesta),
   * wait_for_human (un humano respondió antes: conviene esperar),
   * suppress (rechazó una respuesta no solicitada del bot).
   */
  async bumpIntentSignal({ scope = 'global', pattern, signal, delta = 1 }) {
    this._assertReady();
    const cleanPattern = normalizeLower(String(pattern || '')).trim().slice(0, 120);
    if (!cleanPattern || !signal) return null;
    const d = Number(delta) || 1;
    await this._run(
      `INSERT INTO intent_learning (scope, pattern, signal, weight, hits)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT(scope, pattern, signal) DO UPDATE SET
         weight = weight + excluded.weight,
         hits = hits + 1,
         updated_at = CURRENT_TIMESTAMP`,
      [scope, cleanPattern, signal, d]
    );
    return this._get(
      'SELECT * FROM intent_learning WHERE scope = ? AND pattern = ? AND signal = ?',
      [scope, cleanPattern, signal]
    );
  }

  async listIntentSignals({ scope = 'global', limit = 200 } = {}) {
    this._assertReady();
    return this._all(
      'SELECT * FROM intent_learning WHERE scope = ? ORDER BY ABS(weight) DESC, updated_at DESC LIMIT ?',
      [scope, Math.max(1, Math.min(1000, Number(limit) || 200))]
    );
  }

  async getIntentSignal({ scope = 'global', pattern, signal }) {
    this._assertReady();
    return this._get('SELECT * FROM intent_learning WHERE scope = ? AND pattern = ? AND signal = ?', [
      scope,
      normalizeLower(String(pattern || '')).trim(),
      signal
    ]);
  }

  async clearIntentSignals({ scope = 'global' } = {}) {
    this._assertReady();
    await this._run('DELETE FROM intent_learning WHERE scope = ?', [scope]);
  }

  // ------------------------- Estadísticas -------------------------

  async getStats() {
    this._assertReady();
    const one = async (sql) => (await this._get(sql)) || {};
    const interactions = await one('SELECT COUNT(*) AS c FROM interactions');
    const knowledge = await one('SELECT COUNT(*) AS c FROM learned_knowledge');
    const validated = await one('SELECT COUNT(*) AS c FROM learned_knowledge WHERE validated = 1');
    const providers = await one('SELECT COUNT(*) AS c FROM verified_providers');
    const users = await one('SELECT COUNT(*) AS c FROM user_reputation');
    const intentSignals = await one('SELECT COUNT(*) AS c FROM intent_learning');
    return {
      interactions: interactions.c || 0,
      knowledge: knowledge.c || 0,
      validatedKnowledge: validated.c || 0,
      providers: providers.c || 0,
      users: users.c || 0,
      intentSignals: intentSignals.c || 0
    };
  }

  // ------------------------- Grupos rastreados -------------------------

  async upsertTrackedGroup({ chatId, subject, participantCount = null }) {
    this._assertReady();
    if (!chatId) return null;
    const existing = await this._get('SELECT * FROM tracked_groups WHERE chat_id = ?', [chatId]);
    const now = new Date().toISOString();
    const count = participantCount != null ? Number(participantCount) : (existing ? existing.participant_count : 0);
    if (existing) {
      await this._run(
        `UPDATE tracked_groups
           SET subject = COALESCE(?, subject),
               participant_count = ?,
               last_activity = ?
         WHERE chat_id = ?`,
        [subject || existing.subject, count, now, chatId]
      );
    } else {
      await this._run(
        `INSERT INTO tracked_groups (chat_id, subject, participant_count, joined_at, last_activity)
           VALUES (?, ?, ?, ?, ?)`,
        [chatId, subject || 'Sin nombre', count, now, now]
      );
    }
    return this.getTrackedGroup(chatId);
  }

  async getTrackedGroup(chatId) {
    this._assertReady();
    return this._get('SELECT * FROM tracked_groups WHERE chat_id = ?', [chatId]);
  }

  async listTrackedGroups() {
    this._assertReady();
    return this._all('SELECT * FROM tracked_groups ORDER BY last_activity DESC');
  }

  async updateTrackedGroupActivity(chatId) {
    this._assertReady();
    if (!chatId) return;
    await this._run(
      `UPDATE tracked_groups SET last_activity = CURRENT_TIMESTAMP WHERE chat_id = ?`,
      [chatId]
    );
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeLower(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

const STOPWORDS = new Set([
  'para', 'como', 'cuando', 'donde', 'porque', 'sobre', 'entre', 'desde', 'hasta', 'tiene', 'tengo',
  'puedo', 'puede', 'cual', 'cuales', 'esta', 'este', 'estos', 'estas', 'solo', 'pero', 'mas', 'muy',
  'con', 'sin', 'por', 'que', 'los', 'las', 'del', 'una', 'uno', 'unos', 'unas', 'hay', 'ser', 'son',
  'fue', 'era', 'esto', 'eso', 'algo', 'todo', 'cada', 'otro', 'otra', 'hacer', 'debo', 'debe', 'segun',
  'estoy', 'estan', 'tambien', 'entonces', 'buenas', 'hola', 'favor', 'gracias', 'usted', 'ustedes'
]);

function tokenizeForSearch(text) {
  const norm = normalizeLower(text || '');
  const raw = norm.match(/[a-z0-9ñ]{4,}/g) || [];
  const out = [];
  const seen = new Set();
  for (const t of raw) {
    if (STOPWORDS.has(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function safeParseJson(text) {
  if (!text) return null;
  if (typeof text === 'object') return text;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

module.exports = {
  Database,
  DEFAULT_DB_FILE,
  RANKS,
  rankFromVoltios,
  authorityFrom
};
