'use strict';
const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const config = require('./config');

const FILE_PATH = path.join(config.dataDir, 'processed_uids.json');

// Margen de seguridad por encima de MAX_EMAIL_AGE_HOURS: más allá de esa
// ventana, el SINCE de la búsqueda IMAP nunca volvería a devolvernos estos
// UIDs de todas formas, así que no hace falta recordarlos para siempre.
const PRUNE_MARGIN_HOURS = 24;

let store = {}; // { uid: processedAtISO }

function load() {
  try {
    const dir = path.dirname(FILE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(FILE_PATH)) {
      store = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
    }
  } catch (err) {
    logger.warn(`[processedUidsStore] Error cargando ${FILE_PATH}: ${err.message}`);
    store = {};
  }
}

function pruneOld() {
  const maxAgeMs = (config.maxEmailAgeHours + PRUNE_MARGIN_HOURS) * 60 * 60 * 1000;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const [uid, iso] of Object.entries(store)) {
    const t = Date.parse(iso);
    if (!Number.isNaN(t) && t < cutoff) {
      delete store[uid];
      removed++;
    }
  }
  if (removed > 0) {
    logger.info(`[processedUidsStore] Purgados ${removed} UID(s) fuera de la ventana de IMAP`);
  }
}

function save() {
  try {
    pruneOld();
    const dir = path.dirname(FILE_PATH);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = FILE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmp, FILE_PATH);
  } catch (err) {
    logger.error(`[processedUidsStore] Error guardando ${FILE_PATH}: ${err.message}`);
  }
}

function has(uid) {
  return Object.prototype.hasOwnProperty.call(store, String(uid));
}

function add(uid) {
  store[String(uid)] = new Date().toISOString();
  save();
}

load();

module.exports = { has, add };
