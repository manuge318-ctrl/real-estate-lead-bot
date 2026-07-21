'use strict';

const fs   = require('fs');
const path = require('path');
const logger = require('./logger');

const DATA_DIR    = path.join(__dirname, '..', 'data');
const DATA_FILE   = path.join(DATA_DIR, 'discarded_genericos.json');
const MAX_ENTRIES = 500;

// Array en orden de inserción para que el "evict oldest" sea trivial.
// Set paralelo para lookups O(1).
let entries = [];
let index   = new Set();

function load() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(DATA_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(parsed)) {
      entries = parsed.slice(-MAX_ENTRIES);
      index   = new Set(entries.map(e => e.messageId));
    }
  } catch (err) {
    logger.warn(`[discardedGenericos] Error cargando ${DATA_FILE}: ${err.message}`);
    entries = [];
    index   = new Set();
  }
}

function save() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    logger.error(`[discardedGenericos] Error guardando ${DATA_FILE}: ${err.message}`);
  }
}

function isDiscarded(messageId) {
  if (!messageId) return false;
  return index.has(messageId);
}

function markDiscarded(messageId, meta = {}) {
  if (!messageId) return;
  if (index.has(messageId)) return;
  entries.push({
    messageId,
    discardedAt: new Date().toISOString(),
    ...meta,
  });
  index.add(messageId);
  // FIFO: descartar los más antiguos hasta cumplir el cap.
  while (entries.length > MAX_ENTRIES) {
    const removed = entries.shift();
    if (removed) index.delete(removed.messageId);
  }
  save();
}

load();

module.exports = { isDiscarded, markDiscarded };
