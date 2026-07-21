'use strict';

/**
 * Registro persistente de Message-IDs procesados en SIMULATION_MODE.
 *
 * A diferencia de processedUidsStore (keyed por UID IMAP local), aquí
 * usamos el Message-ID del header RFC 5322, globalmente único y estable.
 * Retención de 7 días: más larga que processedUidsStore para cubrir
 * periodos de observación extendidos sin riesgo de reprocesar correos
 * que permanecen UNSEEN porque en SIMULATION_MODE no se marcan leídos.
 */

const fs   = require('fs');
const path = require('path');
const logger = require('./logger');

const FILE_PATH      = path.join(__dirname, '..', 'data', 'simulation_processed.json');
const RETENTION_MS   = 7 * 24 * 60 * 60 * 1000; // 7 días

let store = {}; // { messageId: processedAtISO }

function load() {
  try {
    const dir = path.dirname(FILE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(FILE_PATH)) {
      store = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
    }
  } catch (err) {
    logger.warn(`[simulationStore] Error cargando ${FILE_PATH}: ${err.message}`);
    store = {};
  }
}

function pruneOld() {
  const cutoff = Date.now() - RETENTION_MS;
  let removed = 0;
  for (const [id, iso] of Object.entries(store)) {
    const t = Date.parse(iso);
    if (!Number.isNaN(t) && t < cutoff) {
      delete store[id];
      removed++;
    }
  }
  if (removed > 0) {
    logger.info(`[simulationStore] Purgados ${removed} Message-ID(s) (>7 dias)`);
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
    logger.error(`[simulationStore] Error guardando ${FILE_PATH}: ${err.message}`);
  }
}

function has(messageId) {
  if (!messageId) return false;
  return Object.prototype.hasOwnProperty.call(store, String(messageId));
}

function add(messageId) {
  if (!messageId) return;
  store[String(messageId)] = new Date().toISOString();
  save();
}

load();

module.exports = { has, add };
