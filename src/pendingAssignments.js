'use strict';
const fs   = require('fs');
const path = require('path');
const logger = require('./logger');
const config = require('./config');

// NOTA: por defecto config.dataDir vive en el filesystem efímero del
// contenedor (se borra en cada redeploy o reinicio) — un pendiente encolado
// aquí (asignación/reasignación de agente cuando el cliente aún no existe en
// el CRM) se pierde silenciosamente si el proceso se reinicia antes de
// resolverse. Aceptable de momento: el bot simplemente deja de reintentar ese
// lead concreto, sin duplicar nada. Solución: apuntar DATA_DIR a un Railway
// Volume (ver config.js).
const FILE_PATH = path.join(config.dataDir, 'pending_assignments.json');

function load() {
  try {
    if (!fs.existsSync(FILE_PATH)) return [];
    return JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
  } catch (err) {
    logger.warn(`[pendingAssignments] Error cargando ${FILE_PATH}: ${err.message}`);
    return [];
  }
}

function save(entries) {
  try {
    fs.mkdirSync(path.dirname(FILE_PATH), { recursive: true });
    const tmp = FILE_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
    fs.renameSync(tmp, FILE_PATH);
  } catch (err) {
    logger.error(`[pendingAssignments] Error guardando ${FILE_PATH}: ${err.message}`);
  }
}

function addPending(lead, meta = {}) {
  const entries = load();
  const intent = meta.intent || (lead.propertyRef ? 'property-agent' : 'caso6');
  const exists = entries.some(
    e => e.lead.email === lead.email && e.lead.propertyRef === lead.propertyRef && e.intent === intent
  );
  if (exists) return;
  const { rawBody, ...leadData } = lead;  // omit rawBody (demasiado grande)
  entries.push({
    id:           `${lead.email}_${lead.propertyRef || 'noref'}_${Date.now()}`,
    savedAt:      new Date().toISOString(),
    retries:      0,
    lastRetryAt:  null,
    intent,
    responseSent: meta.responseSent === true,
    lead:         leadData,
  });
  save(entries);
}

/**
 * Aplica los resultados de un ciclo de reintento sobre el estado MÁS RECIENTE
 * del archivo en disco, no sobre la copia en memoria con la que arrancó el
 * ciclo. Esto evita perder entradas añadidas por addPending() mientras el
 * reintento estaba en curso (las llamadas al CRM pueden tardar varios
 * segundos por entrada): sobrescribir a ciegas con un snapshot desactualizado
 * borraría esas adiciones concurrentes.
 *
 * @param {Array} processed - entradas procesadas este ciclo (de load()), ya
 *   mutadas con sus contadores al día (retries, lastRetryAt) y, si se
 *   resolvieron, marcadas con _resolved=true.
 */
function updatePending(processed) {
  const fresh = load();
  const processedById = new Map(processed.map(e => [e.id, e]));

  const merged = fresh
    .filter(e => {
      const p = processedById.get(e.id);
      return !(p && p._resolved);
    })
    .map(e => {
      const p = processedById.get(e.id);
      if (!p) return e;
      const { _resolved, ...clean } = p;
      return clean;
    });

  save(merged);
}

module.exports = { load, addPending, updatePending };
