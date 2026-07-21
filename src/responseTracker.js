'use strict';

const fs   = require('fs');
const path = require('path');
const logger = require('./logger');
const config = require('./config');

const DATA_DIR  = config.dataDir;
const DATA_FILE = path.join(DATA_DIR, 'answered_leads.json');

// Entradas más antiguas que esto se purgan automáticamente al guardar, para
// evitar que el archivo crezca sin límite y que cada escritura (síncrona,
// bloquea el event loop) se vuelva progresivamente más lenta con el tiempo.
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90 días

// In-memory cache, loaded once at startup
let answered = {};

function load() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      answered = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (err) {
    logger.error(`[responseTracker] Error cargando ${DATA_FILE}`, err);
    answered = {};
  }
}

// Elimina entradas más antiguas que MAX_AGE_MS. Se invoca antes de cada
// save() para mantener el archivo acotado sin necesitar un proceso aparte.
function pruneOld() {
  const cutoff = Date.now() - MAX_AGE_MS;
  let removed = 0;
  for (const [key, iso] of Object.entries(answered)) {
    const t = Date.parse(iso);
    if (!Number.isNaN(t) && t < cutoff) {
      delete answered[key];
      removed++;
    }
  }
  if (removed > 0) {
    logger.info(`[responseTracker] Purgadas ${removed} entrada(s) de más de 90 días`);
  }
}

function save() {
  pruneOld();
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(answered, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function makeKey(buyerEmail, propertyRef, messageId) {
  const ref = propertyRef || (messageId ? `msgid:${messageId}` : null);
  if (!ref) return null;
  return `${(buyerEmail || '').toLowerCase()}::${ref.trim()}`;
}

/**
 * Returns true if this buyer+property combo was already answered.
 * Uses messageId as fallback key when propertyRef is not available.
 */
function hasBeenAnswered(buyerEmail, propertyRef, messageId) {
  if (!buyerEmail) return false;
  const key = makeKey(buyerEmail, propertyRef, messageId);
  if (!key) return false;
  return Object.prototype.hasOwnProperty.call(answered, key);
}

/**
 * Records that this buyer+property combo was answered.
 * Uses messageId as fallback key when propertyRef is not available.
 */
function markAnswered(buyerEmail, propertyRef, messageId) {
  if (!buyerEmail) return;
  const key = makeKey(buyerEmail, propertyRef, messageId);
  if (!key) return;
  answered[key] = new Date().toISOString();
  save();
}

/**
 * Returns the ISO timestamp of when this buyer+property combo was first
 * answered, or null if not found.
 */
function getAnsweredAt(buyerEmail, propertyRef, messageId) {
  if (!buyerEmail) return null;
  const key = makeKey(buyerEmail, propertyRef, messageId);
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(answered, key) ? answered[key] : null;
}

// Load on require
load();

module.exports = { hasBeenAnswered, markAnswered, getAnsweredAt };
