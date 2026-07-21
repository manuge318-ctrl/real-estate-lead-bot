'use strict';

const fs = require('fs');
const path = require('path');

const LOG_DIR = path.join(__dirname, '..', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'bot.log');
const LEADS_FILE = path.join(LOG_DIR, 'leads.jsonl');

if (!fs.existsSync(LOG_DIR)) {
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch { /* silencioso */ }
}

function timestamp() {
  return new Date().toISOString();
}

function formatLine(level, message) {
  return `[${timestamp()}] [${level.toUpperCase()}] ${message}`;
}

function writeToFile(line) {
  try {
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch {
    // Silenciar errores de escritura en log para no romper el flujo
  }
}

const logger = {
  info(message) {
    const line = formatLine('INFO', message);
    console.log(line);
    writeToFile(line);
  },
  warn(message) {
    const line = formatLine('WARN', message);
    console.warn(line);
    writeToFile(line);
  },
  error(message, err) {
    const detail = err ? ` | ${err.message || err}` : '';
    const line = formatLine('ERROR', message + detail);
    console.error(line);
    writeToFile(line);
    if (err && err.stack) {
      writeToFile(err.stack);
    }
  },
  /**
   * Registra un lead procesado en formato JSONL para auditoría.
   * @param {Object} lead
   * @param {'sent'|'skipped'|'error'} status
   * @param {string} [note]
   */
  logLead(lead, status, note) {
    const entry = JSON.stringify({
      timestamp: timestamp(),
      status,
      platform: lead.platform,
      name: lead.name,
      email: lead.email,
      phone: lead.phone || null,
      property: lead.property,
      propertyRef: lead.propertyRef || null,
      message: lead.message || null,
      messageId: lead.messageId,
      note: note || null,
    });
    try {
      fs.appendFileSync(LEADS_FILE, entry + '\n', 'utf8');
    } catch {
      // Silenciar
    }
    logger.info(`Lead [${status}] ${lead.platform} | ${lead.name} <${lead.email}>${note ? ' | ' + note : ''}`);
  },
};

module.exports = logger;
