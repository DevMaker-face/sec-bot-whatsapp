'use strict';

/**
 * context.js — Contextos múltiples de participación (hilos de tema) para grupos.
 *
 * En un grupo los mensajes no están hilados ni ordenados: varias conversaciones
 * ocurren a la vez y la gente cambia de tema sin avisar. Este módulo separa los
 * mensajes en "hilos" por palabras clave (detección de hilos para chat
 * multi-participante y segmentación por tema) y cierra un hilo cuando:
 *   - nadie vuelve a tocar el tema (inactividad: idleMs), o
 *   - nadie más muestra interés (hilo de un solo participante por noInterestMs).
 * Además detecta cambios de tema y entrega el contexto puntual del hilo para
 * responder sin mezclar conversaciones ni caer en bucles contextuales.
 */

const STOPWORDS = new Set([
  'que', 'como', 'cual', 'cuales', 'cuando', 'donde', 'quien', 'quienes', 'cuanto', 'cuanta', 'cuantos', 'cuantas',
  'porque', 'por', 'para', 'con', 'sin', 'que', 'del', 'las', 'los', 'una', 'uno', 'unos', 'unas', 'esta', 'este',
  'estos', 'estas', 'ese', 'esa', 'esos', 'esas', 'eso', 'esto', 'aqui', 'ahi', 'alli', 'desde', 'hasta', 'hacia',
  'entre', 'sobre', 'cada', 'todo', 'toda', 'todos', 'todas', 'otro', 'otra', 'otros', 'otras', 'muy', 'mas', 'menos',
  'poco', 'mucho', 'muchos', 'muchas', 'tan', 'tanto', 'tambien', 'tampoco', 'solo', 'sola', 'aun', 'ya', 'ahora',
  'luego', 'despues', 'antes', 'mientras', 'siempre', 'nunca', 'jamas', 'vez', 'veces', 'ser', 'estar', 'estoy',
  'estamos', 'estan', 'esta', 'estaba', 'fue', 'era', 'son', 'somos', 'van', 'voy', 'vamos', 'viene', 'tengo',
  'tienes', 'tiene', 'tenemos', 'tienen', 'haber', 'hay', 'hace', 'hacen', 'puedo', 'puedes', 'puede', 'pueden',
  'podria', 'podrian', 'debo', 'debes', 'debe', 'deben', 'quiero', 'quieres', 'quiere', 'quieren', 'necesito',
  'necesitas', 'necesita', 'necesitan', 'saber', 'sabe', 'saben', 'hacer', 'hago', 'haces', 'usa', 'usar', 'uso',
  'sirve', 'sirven', 'sigo', 'sigue', 'siguen', 'alguien', 'alguno', 'alguna', 'algun', 'algunos', 'algunas', 'nada',
  'nadie', 'nunca', 'hola', 'buenas', 'buenos', 'dias', 'tardes', 'noches', 'saludos', 'gracias', 'favor', 'porfa',
  'bien', 'mal', 'asi', 'ese', 'les', 'nos', 'nosotros', 'ustedes', 'usted', 'ella', 'ellos', 'ellas', 'mio', 'mia',
  'tuyo', 'suya', 'suyo', 'sus', 'mis', 'tus', 'nuestro', 'nuestra', 'pasa', 'pasa', 'paso', 'cosa', 'cosas', 'tema',
  'duda', 'dudas', 'pregunta', 'preguntas', 'consulta', 'consultas', 'ayuda', 'ayudar', 'ayuden', 'responder',
  'respuesta', 'respuestas', 'contestar', 'hablar', 'decir', 'dice', 'dijo', 'ver', 'mira', 'miren', 'fijate',
  'entonces', 'pero', 'aunque', 'sino', 'porque', 'pues', 'bueno', 'buena', 'ok', 'okay', 'vale', 'listo', 'claro',
  'mejor', 'peor', 'igual', 'mismo', 'misma', 'ademas', 'aparte', 'respecto', 'sobre', 'segun', 'contra', 'mediante'
]);

function normalizeTopicText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** Palabras clave significativas del mensaje (sin tildes, sin stopwords). */
function keywordsOf(text) {
  const norm = normalizeTopicText(text).replace(/[^a-z0-9\s]/g, ' ');
  const out = [];
  const seen = new Set();
  for (const tok of norm.split(/\s+/)) {
    if (tok.length < 3) continue;
    if (/^\d+$/.test(tok)) continue;
    if (STOPWORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/** Similitud de Dice entre las palabras clave de dos textos (0..1). */
function similarity(a, b) {
  const sa = new Set(keywordsOf(a));
  const sb = new Set(keywordsOf(b));
  if (!sa.size || !sb.size) return 0;
  let shared = 0;
  for (const k of sa) if (sb.has(k)) shared++;
  return (2 * shared) / (sa.size + sb.size);
}

/** Patrón compacto (hasta `max` palabras clave) para el aprendizaje de intención. */
function patternOf(text, max = 4) {
  return keywordsOf(text).slice(0, max).join(' ');
}

const FOLLOW_UP_RE = /^\s*(y|e|pero|entonces|ademas|tambien|otra\s+cosa|que\s+pasa|y\s+si|ops|a\s+proposito|bueno|mira|oye|sabes)\b/i;

/** Mensajes cortos o conectores que retoman el hilo del mismo usuario. */
function isShortFollowUp(text) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  const words = normalizeTopicText(clean).replace(/[^a-z0-9áéíóúñ\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length <= 5) return true;
  return FOLLOW_UP_RE.test(clean);
}

class ContextTracker {
  constructor({ idleMs = 180000, noInterestMs = 90000, maxMessages = 12, maxThreads = 40 } = {}) {
    this.idleMs = idleMs;
    this.noInterestMs = noInterestMs;
    this.maxMessages = maxMessages;
    this.maxThreads = maxThreads;
    this.chats = new Map();
    this.seq = 0;
  }

  _chat(chatId) {
    let chat = this.chats.get(chatId);
    if (!chat) {
      chat = { threads: [], byUser: new Map() };
      this.chats.set(chatId, chat);
    }
    return chat;
  }

  /**
   * Registra un mensaje y lo asigna a un hilo existente o a uno nuevo.
   * @returns {{thread: object|null, isNew: boolean, shifted: boolean, closed: object[]}}
   */
  observe(chatId, { userId, name = '', text = '', category = 'general', ts = Date.now() } = {}) {
    const chat = this._chat(chatId);
    const closed = this.pruneChat(chatId, ts);
    const clean = String(text || '');
    const kws = keywordsOf(clean);
    const prev = chat.byUser.get(userId);

    let thread = null;
    let isNew = false;
    if (kws.length) {
      let best = null;
      let bestScore = 0;
      for (const t of chat.threads) {
        if (t.closed) continue;
        let shared = 0;
        for (const k of kws) if (t.keySet.has(k)) shared++;
        if (!shared) continue;
        let score = shared / Math.max(1, Math.min(kws.length, 5));
        if (category && category !== 'general' && category === t.category) score += 0.15;
        if (t.participants.has(userId)) score += 0.05;
        if (score > bestScore) {
          best = t;
          bestScore = score;
        }
      }
      if (best && bestScore >= 0.2) {
        thread = best;
      } else {
        thread = {
          id: `th-${chatId}-${++this.seq}`,
          chatId,
          keys: [],
          keySet: new Set(),
          category: category || 'general',
          participants: new Set(),
          messages: [],
          createdAt: ts,
          lastTs: ts,
          closed: false,
          closeReason: null
        };
        chat.threads.push(thread);
        isNew = true;
        if (chat.threads.filter((t) => !t.closed).length > this.maxThreads) {
          const oldest = chat.threads.find((t) => !t.closed && t.id !== thread.id);
          if (oldest) {
            oldest.closed = true;
            oldest.closeReason = 'evicted';
            oldest.closedAt = ts;
          }
        }
      }
    } else if (prev && !prev.closed && isShortFollowUp(clean)) {
      thread = prev;
    }

    if (!thread) {
      return { thread: null, isNew: false, shifted: false, closed };
    }

    for (const k of kws) {
      if (!thread.keySet.has(k)) {
        thread.keySet.add(k);
        thread.keys.push(k);
      }
    }
    thread.messages.push({ userId, name: name || '', text: clean.slice(0, 300), ts });
    if (thread.messages.length > this.maxMessages) {
      thread.messages.splice(0, thread.messages.length - this.maxMessages);
    }
    thread.participants.add(userId);
    thread.lastTs = ts;
    if (!thread.category || thread.category === 'general') thread.category = category || 'general';

    // Cambio de tema: el usuario venía siguiendo un hilo activo distinto y trae
    // palabras clave nuevas (no es un seguimiento corto del mismo tema).
    const shifted = Boolean(prev && !prev.closed && prev.id !== thread.id && kws.length >= 2);
    chat.byUser.set(userId, thread);
    return { thread, isNew, shifted, closed };
  }

  /** Cierra hilos inactivos o sin interés de otros participantes. */
  pruneChat(chatId, now = Date.now()) {
    const chat = this.chats.get(chatId);
    if (!chat) return [];
    const closed = [];
    for (const t of chat.threads) {
      if (t.closed) continue;
      const idle = now - t.lastTs;
      const soloAge = now - t.createdAt;
      if (idle > this.idleMs) {
        t.closed = true;
        t.closeReason = 'idle';
        t.closedAt = now;
        closed.push(t);
      } else if (t.participants.size <= 1 && soloAge > this.noInterestMs) {
        t.closed = true;
        t.closeReason = 'no_interest';
        t.closedAt = now;
        closed.push(t);
      }
    }
    const keepClosedMs = Math.max(this.idleMs * 4, 60000);
    chat.threads = chat.threads.filter((t) => !t.closed || now - (t.closedAt || t.lastTs) < keepClosedMs);
    return closed;
  }

  tick(now = Date.now()) {
    const closed = [];
    for (const chatId of this.chats.keys()) closed.push(...this.pruneChat(chatId, now));
    return closed;
  }

  activeThreads(chatId) {
    const chat = this.chats.get(chatId);
    if (!chat) return [];
    return chat.threads.filter((t) => !t.closed);
  }

  getThread(chatId, threadId) {
    const chat = this.chats.get(chatId);
    if (!chat || !threadId) return null;
    return chat.threads.find((t) => t.id === threadId) || null;
  }

  isThreadActive(chatId, threadId) {
    const t = this.getThread(chatId, threadId);
    return Boolean(t && !t.closed);
  }

  /** Busca el hilo activo que mejor calza con un texto. */
  findThread(chatId, text) {
    const kws = keywordsOf(text);
    if (!kws.length) return null;
    let best = null;
    let bestScore = 0;
    for (const t of this.activeThreads(chatId)) {
      let shared = 0;
      for (const k of kws) if (t.keySet.has(k)) shared++;
      if (!shared) continue;
      const score = shared / Math.max(1, Math.min(kws.length, 5));
      if (score > bestScore) {
        best = t;
        bestScore = score;
      }
    }
    return bestScore >= 0.2 ? best : null;
  }

  /**
   * Mensajes recientes del hilo relacionado con `text` (contexto puntual para
   * responder). Si el texto es un seguimiento corto, usa el hilo del usuario.
   */
  contextFor(chatId, { text = '', userId = null, limit = 6, excludeText = '' } = {}) {
    let thread = this.findThread(chatId, text);
    if (!thread && userId) {
      const chat = this.chats.get(chatId);
      const prev = chat?.byUser.get(userId);
      if (prev && !prev.closed && isShortFollowUp(text)) thread = prev;
    }
    if (!thread) return [];
    return thread.messages
      .filter((m) => m.text !== excludeText)
      .slice(-limit)
      .map((m) => ({ userId: m.userId, name: m.name, text: m.text, ts: m.ts }));
  }

  close(chatId, threadId, reason = 'resolved') {
    const t = this.getThread(chatId, threadId);
    if (!t || t.closed) return null;
    t.closed = true;
    t.closeReason = reason;
    t.closedAt = Date.now();
    return t;
  }

  stats() {
    let active = 0;
    let closed = 0;
    for (const chat of this.chats.values()) {
      for (const t of chat.threads) {
        if (t.closed) closed++;
        else active++;
      }
    }
    return { chats: this.chats.size, active, closed };
  }
}

module.exports = {
  STOPWORDS,
  normalizeTopicText,
  keywordsOf,
  similarity,
  patternOf,
  isShortFollowUp,
  ContextTracker
};
