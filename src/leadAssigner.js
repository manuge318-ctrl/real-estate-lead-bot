'use strict';

const fs    = require('fs');
const path  = require('path');
const https = require('https');
const config = require('./config');
const logger = require('./logger');
const { sendAgentNotification, sendOfficeAdminUpdate } = require('./mailer');
const { load: loadPending, addPending, updatePending } = require('./pendingAssignments');
const { getGuardiaDelDia } = require('./guardiasReader');

const BASE_URL = 'https://procesos.inmovilla.com/api/v1';
const COUNTER_PATH = path.join(config.dataDir, 'guardia_counter.json');

// ──────────────────────────────────────────────────────────────
// Datos de agentes — cargados desde config/agentes.json
// Para añadir/quitar comerciales o cambiar emails/teléfonos,
// edita ese archivo sin tocar código.
// ──────────────────────────────────────────────────────────────

let _agentesConfig;
try {
  _agentesConfig = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'config', 'agentes.json'), 'utf8')
  );
} catch (err) {
  throw new Error(`[leadAssigner] No se pudo cargar config/agentes.json: ${err.message}`);
}

const DIRECTORA_REFS  = _agentesConfig.directoraRefs;
const DIRECTORA_EMAIL = _agentesConfig.directoraEmail;

const COMERCIALES_KEYCOMERCIAL = {};
const KEYCOMERCIAL_EMAILS      = {};
const KEYCOMERCIAL_NAMES       = {};
const KEYCOMERCIAL_PHONES      = {};
const KEYCOMERCIAL_FULLNAMES   = {};

for (const c of _agentesConfig.comerciales) {
  COMERCIALES_KEYCOMERCIAL[c.nombreExcel] = c.keycomercial;
  KEYCOMERCIAL_EMAILS[c.keycomercial]     = c.email;
  KEYCOMERCIAL_NAMES[c.keycomercial]      = c.nombreCorto;
  KEYCOMERCIAL_PHONES[c.keycomercial]     = c.telefono;
  KEYCOMERCIAL_FULLNAMES[c.keycomercial]  = c.nombreCompleto;
}

// Office Admin: su keycomercial viene del env (INMOVILLA_KEY_OFFICE_ADMIN);
// solo cargamos nombre y teléfono desde el JSON.
if (_agentesConfig.officeAdminInfo) {
  const kcOfficeAdmin = Number(config.inmovilla.keyOfficeAdmin);
  if (kcOfficeAdmin) {
    KEYCOMERCIAL_PHONES[kcOfficeAdmin]    = _agentesConfig.officeAdminInfo.telefono;
    KEYCOMERCIAL_FULLNAMES[kcOfficeAdmin] = _agentesConfig.officeAdminInfo.nombreCompleto;
  }
}

function emailForKeycomercial(kc) {
  if (kc == null) return null;
  return KEYCOMERCIAL_EMAILS[Number(kc)] || null;
}

function nameForKeycomercial(kc) {
  if (kc == null) return null;
  return KEYCOMERCIAL_NAMES[Number(kc)] || null;
}

function phoneForKeycomercial(kc) {
  if (kc == null) return null;
  return KEYCOMERCIAL_PHONES[Number(kc)] || null;
}

/**
 * Bypass quirúrgico de dry-run para pruebas controladas en producción
 * (ver CRM_REAL_WRITE_WHITELIST). Solo afecta a las escrituras al CRM
 * Inmovilla; el resto del pipeline sigue en simulación.
 */
function shouldBypassDryRun(email) {
  const list = config.inmovilla.realWriteWhitelist;
  if (!list.length || !email) return false;
  return list.includes(String(email).trim().toLowerCase());
}

/**
 * Devuelve los datos de firma del comercial asignado al inmueble, listos para
 * incluir al pie del email de respuesta al cliente.
 * @param {number|string|null} kc keycomercial del agente
 * @returns {{ name: string|null, email: string|null, phone: string|null }}
 */
function getAgentSignature(kc) {
  if (kc == null) return { name: null, email: null, phone: null };
  const id = Number(kc);
  return {
    name:  KEYCOMERCIAL_FULLNAMES[id] || KEYCOMERCIAL_NAMES[id] || null,
    email: KEYCOMERCIAL_EMAILS[id]    || null,
    phone: KEYCOMERCIAL_PHONES[id]    || null,
  };
}

function getDirectoraSignature() {
  const sig = _agentesConfig.directoraSignature || {};
  return {
    name:  sig.nombreCompleto || null,
    email: sig.email          || _agentesConfig.directoraEmail || null,
    phone: sig.telefono       || null,
  };
}

function firstName(s) {
  if (!s) return null;
  const w = String(s).trim().split(/\s+/)[0];
  if (!w) return null;
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

// Detecta si el mensaje del cliente solicita explícitamente contacto/llamada
function clienteSolicitaContacto(message) {
  if (!message) return false;
  const norm = String(message).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  return /\b(?:llama|llamar|llamame|llamarme|llamen|llamenme|contacta|contactar|contactame|contactarme|contacten|contactenme|escribe|escribir|escribeme|escribirme|escriban|escribanme|whatsapp)\b/.test(norm);
}

// Normaliza un nombre quitando tildes y pasando a mayúsculas, para hacer el
// lookup tolerante a variaciones con/sin acentos.
function normalizeNombre(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().trim();
}

function lookupKeycomercial(nombre) {
  if (!nombre) return null;
  if (Object.prototype.hasOwnProperty.call(COMERCIALES_KEYCOMERCIAL, nombre)) {
    return COMERCIALES_KEYCOMERCIAL[nombre];
  }
  const target = normalizeNombre(nombre);
  for (const [k, v] of Object.entries(COMERCIALES_KEYCOMERCIAL)) {
    if (normalizeNombre(k) === target) return v;
  }
  return null;
}

// ──────────────────────────────────────────────────────────────
// HTTP helper
// ──────────────────────────────────────────────────────────────

// Timeout para una petición HTTP a Inmovilla. Cubre tanto la conexión inicial
// como el silencio TCP del peer durante una respuesta a medias: si el socket
// queda mudo más de este tiempo, `req.destroy(err)` cierra la conexión y la
// promesa rechaza. Sin esto, una respuesta que nunca llega cuelga runCycle
// para siempre.
const INMOVILLA_REQ_TIMEOUT_MS = 10_000;

// Rate limiting de Inmovilla para /propiedades/ (10 req/min = 1 cada 6s).
// Dejamos 6.1s de margen para absorber variaciones de reloj del servidor.
const PROPIEDADES_MIN_INTERVAL_MS = 6_100;
// Tiempo de espera antes de reintentar tras un 408 (suficiente para que
// se libere una ranura del rate-limit de 10/min en el servidor).
const RATE_LIMIT_RETRY_DELAY_MS  = 8_000;
// Espera adicional si el primer reintento también devuelve 408.
// 15s cubre ~2.5 ranuras del bucket de 10/min (1 cada 6s).
const RATE_LIMIT_RETRY2_DELAY_MS = 15_000;

// Timestamp de la última llamada al endpoint /propiedades/.
// Compartido entre obtenerComercialPropiedad y registrarLeadEnCRM para
// que el throttle sea efectivo incluso cuando ambos se llaman en secuencia.
let _lastPropiedadesCallMs = 0;

// HTTP raw: promesa básica sin throttle ni retry.
// Todos los callers internos pasan por apiRequest() que añade esas capas.
function _rawApiRequest(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(BASE_URL + endpoint);
    const bodyStr = body ? JSON.stringify(body) : null;

    const options = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method,
      headers: {
        'Token': config.inmovilla.apiToken,
        'Accept': 'application/json',
        ...(bodyStr && {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        }),
      },
      timeout: INMOVILLA_REQ_TIMEOUT_MS,
    };

    // Guardia contra doble-settle: si el timeout dispara primero, ignoramos
    // los eventos posteriores ('error', 'end') de la conexión destruida.
    let settled = false;
    const safeResolve = (value) => { if (!settled) { settled = true; resolve(value); } };
    const safeReject  = (err)   => { if (!settled) { settled = true; reject(err);   } };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode === 404) {
          // 404 → recurso no encontrado: devolver null en lugar de lanzar
          safeResolve(null);
          return;
        }
        if (res.statusCode >= 400) {
          safeReject(new Error(`Inmovilla API ${res.statusCode}: ${data}`));
          return;
        }
        try {
          safeResolve(data ? JSON.parse(data) : null);
        } catch {
          safeResolve(data || null);
        }
      });
      res.on('error', safeReject);
    });

    req.on('error', safeReject);
    req.on('timeout', () => {
      // Node emite 'timeout' pero NO aborta solo; hay que destruir el socket
      // explícitamente para que el handler 'error' propague el rechazo.
      req.destroy(new Error(`Inmovilla timeout tras ${INMOVILLA_REQ_TIMEOUT_MS}ms (${method} ${endpoint})`));
    });
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

/**
 * Punto de entrada para todas las llamadas a la API de Inmovilla.
 * Añade dos capas sobre _rawApiRequest:
 *
 * 1. Throttle preventivo para /propiedades/ (rate limit: 10/min).
 *    Si la última llamada fue hace menos de PROPIEDADES_MIN_INTERVAL_MS,
 *    espera el tiempo restante antes de lanzar la petición. Esto evita
 *    superar el rate limit cuando el bot procesa un backlog de leads.
 *
 * 2. Retry automático en caso de 408 (rate limit superado a pesar del
 *    throttle, p.ej. si hay otra fuente de llamadas concurrente).
 *    Espera RATE_LIMIT_RETRY_DELAY_MS y reintenta UNA vez. Si el segundo
 *    intento también devuelve 408, propaga el error al caller.
 */
async function apiRequest(method, endpoint, body) {
  // Throttle preventivo solo para /propiedades/
  if (endpoint.startsWith('/propiedades/')) {
    const now = Date.now();
    const elapsed = now - _lastPropiedadesCallMs;
    if (_lastPropiedadesCallMs > 0 && elapsed < PROPIEDADES_MIN_INTERVAL_MS) {
      const waitMs = PROPIEDADES_MIN_INTERVAL_MS - elapsed;
      logger.info(
        `[inmovilla] Throttle ${method} /propiedades/: esperando ${Math.round(waitMs / 1000)}s ` +
        `(${Math.round(elapsed / 1000)}s desde la ultima llamada)`
      );
      await new Promise(r => setTimeout(r, waitMs));
    }
    _lastPropiedadesCallMs = Date.now();
  }

  // Primer intento
  try {
    return await _rawApiRequest(method, endpoint, body);
  } catch (err) {
    if (!/Inmovilla API 408/.test(err.message)) throw err;

    // Reintento 1/2 — espera RATE_LIMIT_RETRY_DELAY_MS (8s)
    logger.warn(
      `[inmovilla] Rate limit 408 en ${method} ${endpoint} — ` +
      `reintento 1/2 en ${RATE_LIMIT_RETRY_DELAY_MS / 1000}s`
    );
    await new Promise(r => setTimeout(r, RATE_LIMIT_RETRY_DELAY_MS));
    if (endpoint.startsWith('/propiedades/')) _lastPropiedadesCallMs = Date.now();

    try {
      return await _rawApiRequest(method, endpoint, body);
    } catch (err2) {
      if (!/Inmovilla API 408/.test(err2.message)) throw err2;

      // Reintento 2/2 — espera RATE_LIMIT_RETRY2_DELAY_MS (15s)
      logger.warn(
        `[inmovilla] Rate limit 408 persiste en ${method} ${endpoint} — ` +
        `reintento 2/2 en ${RATE_LIMIT_RETRY2_DELAY_MS / 1000}s`
      );
      await new Promise(r => setTimeout(r, RATE_LIMIT_RETRY2_DELAY_MS));
      if (endpoint.startsWith('/propiedades/')) _lastPropiedadesCallMs = Date.now();

      // Tercer intento. Si también falla, el error se propaga al caller.
      return await _rawApiRequest(method, endpoint, body);
    }
  }
}

// Cinturón secundario: envuelve cualquier promesa con un timeout. Si la
// promesa subyacente no resuelve antes de `ms`, este rechaza con un error
// etiquetado. Existe por si una capa más profunda (DNS, lib externa, etc.)
// se cuelga sin disparar el timeout HTTP de apiRequest.
function withTimeout(promise, ms, label) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`Timeout ${label} tras ${ms}ms`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

// Cinturón para lecturas de /clientes/ (sin throttle ni retry): margen
// sobre el timeout HTTP de 10s.
const CRM_READ_TIMEOUT_MS = 12_000;
// Cinturón para /propiedades/: cubre throttle (6.1s) + HTTP×3 (30s)
// + sleep1 (8s) + sleep2 (15s) + margen. Total: ~65s.
const CRM_PROPIEDADES_TIMEOUT_MS = 65_000;
// Para determinarAgenteFinal que puede encadenar buscarCliente (12s) +
// obtenerComercialPropiedad (65s). Margen: 5s extra.
const CRM_RESOLVE_TIMEOUT_MS = 82_000;

// ──────────────────────────────────────────────────────────────
// Tipos de seguimiento (enum CRM) — cargados al arrancar
// ──────────────────────────────────────────────────────────────
let _tiposeguimientoEnum = [];
let _keytiposegDefault = null;

// ──────────────────────────────────────────────────────────────
// Contador rotativo de guardia (persistente en data/guardia_counter.json)
// ──────────────────────────────────────────────────────────────

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function loadCounter() {
  try {
    if (!fs.existsSync(COUNTER_PATH)) return null;
    return JSON.parse(fs.readFileSync(COUNTER_PATH, 'utf8'));
  } catch (err) {
    logger.warn(`[guardia] No se pudo leer ${COUNTER_PATH}: ${err.message}`);
    return null;
  }
}

function saveCounter(state) {
  try {
    fs.mkdirSync(path.dirname(COUNTER_PATH), { recursive: true });
    fs.writeFileSync(COUNTER_PATH, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    logger.warn(`[guardia] No se pudo escribir ${COUNTER_PATH}: ${err.message}`);
  }
}

function readGuardiaIndex(numGuardias) {
  const today = todayKey();
  const state = loadCounter();
  if (!state || state.date !== today) return 0;
  const i = Number(state.index) || 0;
  return ((i % numGuardias) + numGuardias) % numGuardias;
}

function advanceGuardiaIndex(numGuardias) {
  const today = todayKey();
  const state = loadCounter() || { date: today, index: 0 };
  if (state.date !== today) { state.date = today; state.index = 0; }
  state.index = ((state.index || 0) + 1) % numGuardias;
  saveCounter(state);
}

// ──────────────────────────────────────────────────────────────
// Notificación al comercial
// ──────────────────────────────────────────────────────────────

function buildAgentNotification(lead, scenario, opts = {}) {
  const agentName = opts.agentName || 'compañero/a';
  const refLabel = lead.propertyRef || lead.property || '—';
  const subjectRef = lead.propertyRef || '—';
  const subject = `Nuevo lead: ${lead.name || 'Cliente'} - Ref ${subjectRef}`;

  const lines = [
    `Hola ${agentName},`,
    ``,
    `Te ha llegado un nuevo lead inmobiliario.`,
    ``,
    `Datos del cliente:`,
    `  • Nombre:    ${lead.name || '—'}`,
    `  • Email:     ${lead.email || '—'}`,
    `  • Teléfono:  ${lead.phone ? (esTelefonoValido(lead.phone) ? lead.phone : 'no facilitado') : '—'}`,
    `  • Inmueble:  ${refLabel}`,
  ];

  if (clienteSolicitaContacto(lead.message)) {
    lines.push(``, `**⚠️ El cliente solicita que le llames/contactes**`);
  }

  if (lead.message) {
    lines.push(``, `Mensaje del cliente:`, lead.message);
  }

  lines.push(``, `— Bot inmobiliario`);

  return { subject, text: lines.join('\n') };
}

/**
 * Devuelve el nombre completo del comercial para usar en el aviso a Office Admin
 * Salas. Acepta keycomercial (number) o nombre tal cual viene del Excel.
 */
function fullNameForAgent({ keycomercial, nombre } = {}) {
  if (keycomercial != null) {
    const id = Number(keycomercial);
    if (KEYCOMERCIAL_FULLNAMES[id]) return KEYCOMERCIAL_FULLNAMES[id];
    if (KEYCOMERCIAL_NAMES[id])     return KEYCOMERCIAL_NAMES[id];
  }
  if (nombre) {
    const target = normalizeNombre(nombre);
    for (const [k, v] of Object.entries(COMERCIALES_KEYCOMERCIAL)) {
      if (normalizeNombre(k) === target) {
        return KEYCOMERCIAL_FULLNAMES[v] || KEYCOMERCIAL_NAMES[v] || nombre;
      }
    }
    return nombre;
  }
  return null;
}

async function avisarOfficeAdmin(lead, agentName, { logPrefix = '[leadAssigner]' } = {}) {
  try {
    const info = await sendOfficeAdminUpdate(lead, agentName);
    if (info === null) {
      logger.info(`${logPrefix} Aviso a Office Admin omitido (modo prueba sin test recipient).`);
    }
  } catch (err) {
    logger.error(`${logPrefix} Error enviando aviso a Office Admin: ${err.message}`);
  }
}

async function notifyAgent(destEmail, lead, scenario, opts = {}) {
  if (!destEmail) {
    logger.warn(`[leadAssigner] notifyAgent sin destinatario (${scenario}). Omitiendo.`);
    return { sent: false, reason: 'sin_destinatario' };
  }

  // La redirección a VALORACIONES_TEST_RECIPIENT en modo prueba (TEST_MODE o
  // INMOVILLA_DRY_RUN) la centraliza mailer.sendAgentNotification, que además
  // antepone al cuerpo "[PRUEBA - destinatario real: <agente real>]".
  const { subject, text } = buildAgentNotification(lead, scenario, opts);
  try {
    const info = await sendAgentNotification(destEmail, subject, text);
    if (info === null) {
      return { sent: false, reason: 'test_mode_sin_test_recipient', destEmail };
    }
    return { sent: true, destEmail };
  } catch (err) {
    logger.error(`[leadAssigner] Error enviando notificación a ${destEmail}: ${err.message}`);
    return { sent: false, reason: 'error', error: err.message, destEmail };
  }
}

// ──────────────────────────────────────────────────────────────
// CRM helpers
// ──────────────────────────────────────────────────────────────

/**
 * Busca un cliente en el CRM por email; si no aparece, intenta por teléfono.
 * Devuelve el primer cliente encontrado o null.
 */
async function buscarCliente({ email, phone } = {}) {
  return withTimeout(
    _buscarClienteImpl({ email, phone }),
    CRM_READ_TIMEOUT_MS,
    'buscarCliente'
  );
}

async function _buscarClienteImpl({ email, phone } = {}) {
  if (email) {
    try {
      const found = await fetchClienteBy(`email=${encodeURIComponent(email)}`);
      if (found) return found;
    } catch (err) {
      logger.warn(`[leadAssigner] Error buscando cliente por email "${email}": ${err.message}`);
    }
  }

  if (phone && esTelefonoValido(phone)) {
    const last9 = normalizePhoneLast9(phone);
    if (last9) {
      // Inmovilla puede almacenar el teléfono con o sin prefijo internacional.
      // Probamos primero con los últimos 9 dígitos (caso más habitual en ES) y,
      // si no aparece, con los dígitos completos. En ambos casos validamos por
      // últimos 9 dígitos contra los campos de teléfono del cliente devuelto.
      const fullDigits = String(phone).replace(/\D/g, '');
      const queries = fullDigits !== last9 ? [last9, fullDigits] : [last9];

      for (const q of queries) {
        try {
          const found = await fetchClienteBy(`telefono=${encodeURIComponent(q)}`);
          if (!found) continue;
          const candidates = clientePhonesLast9(found);
          if (candidates.includes(last9)) return found;
          logger.warn(
            `[leadAssigner] Cliente devuelto por teléfono "${q}" no casa por últimos 9 dígitos ` +
            `(lead=${last9}, cliente=${candidates.join(',') || '∅'}); se ignora`
          );
        } catch (err) {
          logger.warn(`[leadAssigner] Error buscando cliente por teléfono "${q}": ${err.message}`);
        }
      }
    }
  }

  return null;
}

// Reduce un teléfono a solo dígitos: quita espacios/guiones/paréntesis y el
// prefijo +34/34 si lo hay. '' si no queda ningún dígito. Compartida por
// esTelefonoValido (validación) y telefonoParaCRM (formato para la API).
function limpiarDigitosTelefono(phone) {
  if (!phone) return '';
  return String(phone)
    .replace(/[\s\-\(\)]/g, '')
    .replace(/^\+?34/, '')
    .replace(/\D/g, '');
}

/**
 * Devuelve false si el teléfono es claramente inválido (todos los dígitos iguales,
 * secuencias conocidas de relleno, o longitud fuera de rango). true en cualquier
 * otro caso. Se usa para evitar buscar en el CRM con teléfonos fantasma como
 * 000000000 que devolverían falsos positivos.
 */
function esTelefonoValido(phone) {
  if (!phone) return false;
  const digits = limpiarDigitosTelefono(phone);
  if (digits.length < 9 || digits.length > 12) return false;
  if (/^(\d)\1+$/.test(digits)) return false; // 000000000, 111111111, etc.
  if (['123456789', '987654321', '123456780', '000000000'].includes(digits)) return false;
  return true;
}

/**
 * Formatea un teléfono para los campos telefono1/telefono2 de la API de
 * Inmovilla, que exige un valor numérico o null (un string con espacios o
 * guiones, p. ej. "611 22 33 44", devuelve 406 "debe ser numerico o null").
 * null si tras limpiar no queda ningún dígito.
 */
function telefonoParaCRM(phone) {
  const digits = limpiarDigitosTelefono(phone);
  return digits ? Number(digits) : null;
}

// Devuelve los últimos 9 dígitos del teléfono (formato canónico para España).
// Si el input tiene menos de 9 dígitos numéricos, devuelve null.
function normalizePhoneLast9(phone) {
  if (phone == null) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 9) return null;
  return digits.slice(-9);
}

// Extrae los últimos 9 dígitos de cualquier campo con pinta de teléfono en el
// objeto cliente devuelto por Inmovilla (telefono, movil, telefono1, etc.).
function clientePhonesLast9(cliente) {
  if (!cliente || typeof cliente !== 'object') return [];
  const out = new Set();
  for (const [key, value] of Object.entries(cliente)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    if (!/(tel|fon|movil|phone)/i.test(key)) continue;
    const n = normalizePhoneLast9(value);
    if (n) out.add(n);
  }
  return [...out];
}

async function fetchClienteBy(query) {
  const result = await apiRequest('GET', `/clientes/buscar/?${query}`);
  if (!result) return null;
  return Array.isArray(result) ? result[0] || null : result;
}

/**
 * Obtiene el keyagente asignado a una propiedad por su referencia.
 * Devuelve null si la propiedad no existe o no tiene agente (inmueble de la directora).
 */
async function obtenerComercialPropiedad(referencia) {
  return withTimeout(
    _obtenerComercialPropiedadImpl(referencia),
    CRM_PROPIEDADES_TIMEOUT_MS,
    `obtenerComercialPropiedad(${referencia})`
  );
}

async function _obtenerComercialPropiedadImpl(referencia) {
  const result = await apiRequest('GET', `/propiedades/?ref=${encodeURIComponent(referencia)}`);
  if (!result) return null;
  const propiedad = Array.isArray(result) ? result[0] : result;
  return propiedad?.keyagente ?? null;
}

function emailDelAgenteCliente(cliente) {
  const agente = cliente?.agente || {};
  const kc = agente.keycomercial ?? agente.id ?? cliente?.keycomercial;
  // El mapping estático KEYCOMERCIAL_EMAILS es autoritativo: en el CRM varios
  // agentes pueden tener el buzón compartido info@realestateagency.example.com en
  // agente.email, lo que enviaría la notificación a Office Admin en lugar
  // del agente real. Solo caemos a agente.email si la keycomercial no está
  // en el mapping (agente nuevo aún sin registrar).
  const fromMapping = emailForKeycomercial(kc);
  if (fromMapping) return fromMapping;
  return agente.email || null;
}

// ──────────────────────────────────────────────────────────────
// Clasificación del contacto por etiquetas de Inmovilla
// ──────────────────────────────────────────────────────────────

function clienteEtiquetas(cliente) {
  const set = new Set();
  if (Array.isArray(cliente?.etiquetas)) {
    for (const t of cliente.etiquetas) {
      if (t && typeof t.nombre === 'string') set.add(t.nombre.trim());
    }
  }
  return set;
}

function tieneDemanda(cliente) {
  const tags = clienteEtiquetas(cliente);
  return tags.has('Comprador') || tags.has('Arrendatario');
}

function tienePropiedad(cliente) {
  return clienteEtiquetas(cliente).has('Vendedor');
}

function esOfficeAdmin(cliente) {
  const target = Number(config.inmovilla.keyOfficeAdmin);
  if (!target) return false;
  const candidates = [
    cliente?.keycomercial,
    cliente?.agente?.keycomercial,
    cliente?.agente?.id,
  ];
  return candidates.some(v => v != null && Number(v) === target);
}

// ──────────────────────────────────────────────────────────────
// Asignación por guardia del día
// ──────────────────────────────────────────────────────────────

// Selecciona la guardia del día según el índice rotativo persistido, sin
// ningún efecto secundario (no avanza el índice, no notifica, no toca CRM).
// La comparten asignarPorGuardia (que sí avanza/confirma la elección) y
// previsualizarKeycomercialGuardia (usada por determinarAgenteFinal para que
// el bot pueda incluir el keycomercial ya en el POST de creación del
// cliente) — así ambas ven siempre la misma elección para el mismo lead
// mientras nada más adelante el índice entre medias.
function elegirGuardiaPorIndice(guardias) {
  const idx = readGuardiaIndex(guardias.length);
  const elegida = guardias[idx];
  const keycomercial = lookupKeycomercial(elegida);
  return { idx, elegida, keycomercial };
}

/**
 * Adelanta, sin efectos secundarios, qué keycomercial tocaría por guardia hoy
 * si se resolviera ahora mismo. La usa determinarAgenteFinal para los leads
 * sin propertyRef y sin cliente todavía en el CRM (plataformas no-Inmovilla):
 * así registrarLeadEnCRM puede crear el cliente ya con el keycomercial
 * correcto desde el POST inicial, en vez de necesitar un PUT de reasignación
 * después. Nunca lanza; devuelve null ante cualquier problema (Excel no
 * disponible, sin guardias hoy, nombre sin mapeo) para que el caller se
 * comporte igual que si no se pudiera determinar agente alguno.
 */
async function previsualizarKeycomercialGuardia() {
  try {
    const guardias = await getGuardiaDelDia(new Date());
    if (!Array.isArray(guardias) || guardias.length === 0) return null;
    const { keycomercial } = elegirGuardiaPorIndice(guardias);
    return keycomercial || null;
  } catch {
    return null;
  }
}

async function asignarPorGuardia(cliente, lead, { logPrefix = '[leadAssigner]', responseSent = false } = {}) {
  let guardias;
  try {
    guardias = await getGuardiaDelDia(new Date());
  } catch (err) {
    logger.warn(`${logPrefix} No se pudo obtener guardia del día: ${err.message}`);
    // Avisar a Office Admin para que suba el Excel o revise Drive,
    // ya que sin guardia el lead queda sin asignar silenciosamente.
    try {
      const { sendAgentNotification } = require('./mailer');
      const subject = '⚠️ Error al leer el Excel de guardias — lead sin asignar';
      const body =
        `Hola Office Admin,\n\n` +
        `El bot no ha podido leer el Excel de guardias de Google Drive ` +
        `y un lead ha quedado sin asignar a ningún comercial.\n\n` +
        `Error: ${err.message}\n\n` +
        `Por favor, verifica que el Excel del mes está subido correctamente ` +
        `en la carpeta de Drive y que tiene el nombre correcto (con el mes en español).\n\n` +
        `— Bot ${config.agent.agency}`;
      await sendAgentNotification('info@realestateagency.example.com', subject, body);
      logger.info(`${logPrefix} Aviso enviado a Office Admin por error en Excel de guardias`);
    } catch (notifyErr) {
      logger.error(`${logPrefix} Error enviando aviso a Office Admin por fallo de guardias: ${notifyErr.message}`);
    }
    return { accion: 'sin_cambios', razon: 'guardia_error', error: err.message };
  }

  if (!Array.isArray(guardias) || guardias.length === 0) {
    logger.warn(`${logPrefix} Hoy no hay comerciales de guardia. Sin asignación.`);
    return { accion: 'sin_cambios', razon: 'sin_guardias_hoy' };
  }

  const { idx, elegida, keycomercial } = elegirGuardiaPorIndice(guardias);
  const destEmail = emailForKeycomercial(keycomercial);
  const dryRun = config.inmovilla.dryRun;
  const bypass = dryRun && shouldBypassDryRun(lead.email);

  if (!keycomercial) {
    logger.warn(
      `${logPrefix} No hay keycomercial mapeado para guardia "${elegida}". Sin asignación.`
    );
    return { accion: 'sin_cambios', razon: 'guardia_sin_mapeo', comercial: elegida, indice: idx };
  }

  const agentName = nameForKeycomercial(keycomercial) || firstName(elegida);

  if (bypass) {
    logger.info(`${logPrefix} [CRM] Bypass de dry-run activo para ${lead.email} (whitelist) — ejecutando PUT real (guardia).`);
  }

  if (dryRun && !bypass) {
    logger.info(
      `${logPrefix} DRY-RUN guardia — asignaría a "${elegida}" (kc=${keycomercial}, ${destEmail || 'sin email'}) ` +
      `cod_cli=${cliente?.cod_cli ?? 'sin_cliente'} (${lead.name} <${lead.email}>)`
    );
    await notifyAgent(destEmail, lead, `guardia del día (${elegida})`, { responseSent, agentName });
    return { accion: 'dry_run_guardia', comercial: elegida, keycomercial, indice: idx, cod_cli: cliente?.cod_cli };
  }

  // Modo real: si el cliente ya existe y su keycomercial YA coincide con el
  // de esta guardia (lo fijó registrarLeadEnCRM en el POST de creación a
  // partir de este mismo previsualizarKeycomercialGuardia), no hay nada que
  // reasignar — nos ahorramos el PUT y, en procesarCaso6, el aviso a
  // Office Admin (no hay ninguna demanda previa que reconciliar: el
  // contacto acaba de nacer). Si el keycomercial es distinto (contacto
  // preexistente sin etiqueta útil, con otro comercial o ninguno), sí hace
  // falta el PUT real. Si no hay cliente todavía, solo notificamos — el
  // cliente aparecerá luego vía el POST de registrarLeadEnCRM; si por alguna
  // carrera no coincidiera, procesarCaso6 mantiene el aviso a Office Admin como
  // red de seguridad.
  let yaAsignado = false;
  if (cliente?.cod_cli) {
    if (Number(cliente.keycomercial) === Number(keycomercial)) {
      yaAsignado = true;
      advanceGuardiaIndex(guardias.length);
      logger.info(
        `${logPrefix} Guardia "${elegida}" (kc=${keycomercial}) ya asignada al crear cod_cli=${cliente.cod_cli} ` +
        `— sin PUT (${lead.name} <${lead.email}>)`
      );
    } else {
      try {
        // La API de Inmovilla espera PUT /clientes/ (sin id en la URL) con
        // cod_cli en el body para identificar al cliente a actualizar — la
        // ruta /clientes/{cod_cli} no está documentada para PUT (sí para DELETE).
        await apiRequest('PUT', '/clientes/', { cod_cli: cliente.cod_cli, keycomercial });
        advanceGuardiaIndex(guardias.length);
        logger.info(
          `${logPrefix} Asignado por guardia: "${elegida}" (kc=${keycomercial}) → cod_cli=${cliente.cod_cli} ` +
          `(${lead.name} <${lead.email}>)`
        );
      } catch (err) {
        logger.error(`${logPrefix} Error en PUT /clientes/${cliente.cod_cli} (guardia): ${err.message}`);
        return { accion: 'error', via: 'guardia', comercial: elegida, keycomercial, cod_cli: cliente.cod_cli, error: err.message };
      }
    }
  } else {
    advanceGuardiaIndex(guardias.length);
    logger.info(
      `${logPrefix} Guardia "${elegida}" (kc=${keycomercial}) seleccionada para lead sin cliente CRM aún ` +
      `(${lead.name} <${lead.email}>) — solo notificación.`
    );
  }

  await notifyAgent(destEmail, lead, `guardia del día (${elegida})`, { responseSent, agentName });

  return { accion: 'asignado', via: 'guardia', comercial: elegida, keycomercial, cod_cli: cliente?.cod_cli, indice: idx, yaAsignado, bypassApplied: bypass };
}

// ──────────────────────────────────────────────────────────────
// Caso 6 (lead sin propertyRef)
// ──────────────────────────────────────────────────────────────

/**
 * Caso 6: lead sin propertyRef.
 * - Con etiqueta útil (Comprador/Arrendatario/Vendedor) y comercial actual
 *   distinto de Office Admin → notificar al comercial actual (no se toca el
 *   keycomercial del cliente).
 * - Sin etiqueta útil o comercial actual = Office Admin → asignar al
 *   comercial de guardia del día y notificarle.
 * En el subcaso de guardia, además, avisar a Office Admin para que
 * actualice manualmente la demanda en el CRM — salvo que el cliente ya
 * naciera asignado a ese mismo keycomercial (ver asignarPorGuardia:
 * yaAsignado), en cuyo caso no hay ninguna demanda previa que reconciliar.
 */
async function procesarCaso6(cliente, lead, { responseSent = false, logPrefix = '[leadAssigner]' } = {}) {
  const tieneTagUtil = tieneDemanda(cliente) || tienePropiedad(cliente);
  const isOfficeAdmin = esOfficeAdmin(cliente);

  if (tieneTagUtil && !isOfficeAdmin && cliente.keycomercial) {
    logger.info(
      `${logPrefix} Caso 6: cliente con etiqueta útil y comercial actual kc=${cliente.keycomercial}. ` +
      `Notificando al comercial actual.`
    );
    const result = await notificarComercialActual(cliente, lead, { caso: 6, responseSent, logPrefix });
    return { ...result, caso: 6 };
  }

  logger.info(
    `${logPrefix} Caso 6: ${isOfficeAdmin ? 'comercial actual es Office Admin' : 'sin etiqueta útil'}. ` +
    `Asignando por guardia.`
  );
  const result = await asignarPorGuardia(cliente, lead, { logPrefix, responseSent });
  // Si el cliente ya nació asignado a este keycomercial (yaAsignado, ver
  // asignarPorGuardia), no hay ninguna demanda previa que Office Admin deba
  // reconciliar manualmente — el aviso solo tiene sentido cuando de verdad
  // hubo una reasignación real (PUT) o el cliente aún no existe.
  if (!result.yaAsignado) {
    const fullName = fullNameForAgent({ keycomercial: result.keycomercial, nombre: result.comercial });
    await avisarOfficeAdmin(lead, fullName, { logPrefix });
  }
  return { ...result, caso: 6 };
}

// ──────────────────────────────────────────────────────────────
// Flujo principal
// ──────────────────────────────────────────────────────────────

/**
 * Orquesta la asignación de un lead. Precedencia de reglas:
 *   - Caso 6: lead sin propertyRef → guardia o comercial actual según etiquetas
 *   - Caso 5: propiedad de la directora (ref en DIRECTORA_REFS) → notificar a dirección, no tocar CRM
 *   - Caso 1: contacto de Office Admin (kc=79439) o sin keycomercial → reasignar al agente del inmueble + notificar
 *   - Caso 4: contacto con etiqueta "Vendedor" → no tocar CRM, notificar al comercial actual
 *   - Caso 3: contacto con etiqueta "Comprador" o "Arrendatario" → no tocar CRM, notificar al comercial actual
 *   - Caso 2: contacto sin etiqueta útil → reasignar al agente del inmueble + notificar
 *
 * En los casos 1, 2 y 6 se envía además un aviso a Office Admin para
 * actualizar manualmente la demanda en el CRM (salvo en Caso 6 cuando el
 * cliente ya nace asignado al keycomercial de guardia vía el POST de
 * registrarLeadEnCRM — ver procesarCaso6 / asignarPorGuardia — porque
 * entonces no hay ninguna demanda previa que reconciliar). En los casos 3 y 4
 * no hace falta: Inmovilla actualiza la demanda automáticamente sin cambiar
 * el comercial asignado al contacto.
 *
 * Si el cliente no aparece en el CRM, se guarda en pendientes para reintentar.
 *
 * DRY_RUN: ningún PUT al CRM ni envío de email; solo logs.
 *
 * Nunca lanza excepción.
 */
async function asignarLead(lead, opts = {}) {
  const responseSent = opts.responseSent === true;
  const logPrefix = opts.logPrefix || '[leadAssigner]';
  const { name, email, phone, propertyRef } = lead;

  logger.info(`${logPrefix} Procesando lead: ${name} <${email}> | Tel: ${phone || '—'} | Ref: ${propertyRef || 'sin ref'}`);

  // Si el caller (leadProcessor) ya localizó o creó el cliente en
  // registrarLeadEnCRM, lo reutilizamos para no repetir la búsqueda y evitar
  // una carrera contra nosotros mismos. Si no se pasa nada (leads de
  // Inmovilla, reintentos vía retryPendingAssignments, o llamadas directas
  // como en los tests), se hace la búsqueda como hasta ahora.
  let cliente = opts.cliente || null;
  if (cliente) {
    logger.info(`${logPrefix} Reutilizando cliente ya resuelto (cod_cli=${cliente.cod_cli ?? '—'}), sin repetir búsqueda en el CRM.`);
  } else {
    try {
      cliente = await buscarCliente({ email, phone });
    } catch (err) {
      logger.warn(`${logPrefix} Error buscando cliente en CRM: ${err.message}`);
      return { accion: 'sin_cambios', razon: 'error_buscando_cliente', error: err.message };
    }
  }

  if (!cliente) {
    // La cola de pendientes existe para un caso concreto: leads de Inmovilla
    // donde el propio Inmovilla creará el contacto por su cuenta (con cierto
    // retraso) y solo hace falta esperar a que aparezca para reasignar el
    // comercial. Para el resto de plataformas (directo, idealista_chat,
    // spainhouses...) no hay ningún proceso externo que vaya a crear ese
    // cliente — el bot es quien lo hace vía registrarLeadEnCRM. Si además el
    // lead no tiene propertyRef, no hace falta esperar a nada para decidir el
    // comercial: se resuelve YA por Caso 6 (guardia o comercial actual, este
    // último inaplicable aquí porque sin cliente no hay etiquetas que
    // consultar). asignarPorGuardia ya tolera cliente=null: notifica al
    // comercial de guardia, avanza el rotativo y avisa a Office Admin para
    // que fije manualmente el comercial en el CRM en cuanto el cliente exista
    // — el mismo mecanismo que ya se usaba para el caso Inmovilla sin cliente.
    if (lead.platform !== 'inmovilla' && !propertyRef) {
      logger.info(
        `${logPrefix} Cliente no encontrado en CRM (email=${email}, tel=${phone || '—'}), plataforma ` +
        `"${lead.platform}" sin ref de propiedad — resolviendo por Caso 6 (guardia) sin encolar.`
      );
      return procesarCaso6(null, lead, { responseSent, logPrefix });
    }

    const intent = propertyRef ? 'property-agent' : 'caso6';
    logger.info(
      `${logPrefix} Cliente no encontrado en CRM (email=${email}, tel=${phone || '—'}). ` +
      `Guardando en pendientes (intent=${intent}).`
    );
    addPending(lead, { intent, responseSent });
    return { accion: 'sin_cambios', razon: 'cliente_no_encontrado_pendiente', intent };
  }

  return asignarConCliente(cliente, lead, { responseSent, logPrefix });
}

/**
 * Aplica los 6 casos sobre un cliente ya localizado en el CRM.
 * Se invoca desde asignarLead y desde retryPendingAssignments.
 */
async function asignarConCliente(cliente, lead, { responseSent = false, logPrefix = '[leadAssigner]' } = {}) {
  const { propertyRef } = lead;
  const tagsList = [...clienteEtiquetas(cliente)];
  logger.info(
    `${logPrefix} Cliente: cod_cli=${cliente.cod_cli} | keycomercial=${cliente.keycomercial ?? '—'} | ` +
    `etiquetas=[${tagsList.join(', ') || '—'}]`
  );

  // Caso 6: lead sin propertyRef
  if (!propertyRef) {
    return procesarCaso6(cliente, lead, { responseSent, logPrefix });
  }

  // Caso 5: propiedad de la directora → notificar a dirección, no tocar CRM
  if (DIRECTORA_REFS.includes(propertyRef)) {
    logger.info(
      `${logPrefix} Caso 5: Propiedad "${propertyRef}" pertenece a la directora. ` +
      `Notificando a ${DIRECTORA_EMAIL}, sin tocar CRM ni avisar a Office Admin.`
    );
    const notify = await notifyAgent(DIRECTORA_EMAIL, lead, 'caso 5: propiedad de la directora', {
      responseSent,
      agentName: 'Dirección',
    });
    return { accion: 'sin_cambios', razon: 'propiedad_directora', caso: 5, cod_cli: cliente.cod_cli, notify };
  }

  // Casos 4 / 3: contacto con relación productiva y comercial propio → no
  // tocar CRM, solo notificar al comercial actual. Se evalúan ANTES de
  // consultar /propiedades/ porque no necesitan saber quién es el agente del
  // inmueble — así nos ahorramos esa llamada (limitada a 10/min) cuando no
  // hace falta. El resultado final es idéntico al de antes; solo cambia el
  // momento en que se resuelve el agente del inmueble (ver Casos 1/2 abajo).
  if (!esOfficeAdmin(cliente) && cliente.keycomercial) {
    if (tienePropiedad(cliente)) {
      return notificarComercialActual(cliente, lead, { caso: 4, responseSent, logPrefix });
    }
    if (tieneDemanda(cliente)) {
      return notificarComercialActual(cliente, lead, { caso: 3, responseSent, logPrefix });
    }
  }

  // Casos 1 / 2: sí necesitan el agente del inmueble para reasignar.
  let keyagente;
  try {
    keyagente = await obtenerComercialPropiedad(propertyRef);
  } catch (err) {
    logger.warn(`${logPrefix} Error obteniendo agente de propiedad "${propertyRef}": ${err.message}`);
    return { accion: 'sin_cambios', razon: 'error_obteniendo_agente', error: err.message };
  }

  // Propiedad sin agente y ref no listada en DIRECTORA_REFS → caso inesperado
  if (!keyagente) {
    logger.warn(
      `${logPrefix} propiedad sin agente desconocida: ref "${propertyRef}" no tiene keyagente ` +
      `y no está en DIRECTORA_REFS. Caso inesperado, no se hace nada.`
    );
    return { accion: 'sin_cambios', razon: 'propiedad_sin_agente_desconocida', cod_cli: cliente.cod_cli };
  }

  // Caso 1: contacto de Office Admin (o sin keycomercial) → reasignar al agente del inmueble
  if (esOfficeAdmin(cliente) || !cliente.keycomercial) {
    return reasignarAlAgenteInmueble(cliente, lead, keyagente, { caso: 1, responseSent, logPrefix });
  }

  // Caso 2: sin etiqueta útil → reasignar al agente del inmueble
  return reasignarAlAgenteInmueble(cliente, lead, keyagente, { caso: 2, responseSent, logPrefix });
}

async function reasignarAlAgenteInmueble(cliente, lead, keyagente, { caso, responseSent = false, logPrefix = '[leadAssigner]' } = {}) {
  const destEmail = emailForKeycomercial(keyagente);
  const agentName = nameForKeycomercial(keyagente);
  const cod_cli = cliente.cod_cli;
  const fromKc = cliente.keycomercial ?? null;
  const scenario = `caso ${caso}: agente del inmueble (kc=${keyagente})`;

  const fullName = fullNameForAgent({ keycomercial: keyagente });
  logger.info(`${logPrefix} [debug] fullName para aviso Office Admin: ${fullName}, keyagente: ${keyagente}`);

  const bypass = config.inmovilla.dryRun && shouldBypassDryRun(lead.email);
  if (bypass) {
    logger.info(`${logPrefix} [CRM] Bypass de dry-run activo para ${lead.email} (whitelist) — ejecutando PUT real.`);
  }

  if (config.inmovilla.dryRun && !bypass) {
    logger.info(
      `${logPrefix} DRY-RUN — Caso ${caso}: reasignaría cod_cli=${cod_cli} de kc=${fromKc ?? '—'} a kc=${keyagente}, ` +
      `notificaría a ${destEmail || '(sin email)'}`
    );
    const notify = await notifyAgent(destEmail, lead, scenario, { responseSent, agentName });
    await avisarOfficeAdmin(lead, fullName, { logPrefix });
    return { accion: 'dry_run', caso, keyagente, cod_cli, fromKc, notify };
  }

  try {
    // Ver comentario equivalente en asignarPorGuardia: PUT /clientes/ (sin id
    // en la URL), cod_cli va en el body.
    await apiRequest('PUT', '/clientes/', { cod_cli, keycomercial: keyagente });
    logger.info(`${logPrefix} Caso ${caso}: cod_cli=${cod_cli} reasignado de kc=${fromKc ?? '—'} a kc=${keyagente}`);
  } catch (err) {
    logger.error(`${logPrefix} Caso ${caso}: error en PUT /clientes/${cod_cli}: ${err.message}`);
    return { accion: 'error', caso, keyagente, cod_cli, error: err.message };
  }

  const notify = await notifyAgent(destEmail, lead, scenario, { responseSent, agentName });
  await avisarOfficeAdmin(lead, fullName, { logPrefix });
  return { accion: 'asignado', caso, keyagente, cod_cli, notify, bypassApplied: bypass };
}

async function notificarComercialActual(cliente, lead, { caso, keyagente = null, responseSent = false, logPrefix = '[leadAssigner]' } = {}) {
  const destEmail = emailDelAgenteCliente(cliente);
  const kcActual = cliente.agente?.keycomercial ?? cliente.agente?.id ?? cliente.keycomercial;
  const agentName = nameForKeycomercial(kcActual) || firstName(cliente.agente?.nombre);
  let fullName = fullNameForAgent({ keycomercial: kcActual, nombre: cliente.agente?.nombre });
  const officeAdminKc = Number(config.inmovilla.keyOfficeAdmin);
  if (officeAdminKc && Number(kcActual) === officeAdminKc) {
    if (keyagente) {
      const fallback = fullNameForAgent({ keycomercial: keyagente });
      logger.warn(
        `${logPrefix} Caso ${caso}: kcActual=${kcActual} es Office Admin (no debería ocurrir tras filtro Caso 1). ` +
        `Usando agente del inmueble kc=${keyagente} (${fallback}) para el aviso a Office Admin.`
      );
      fullName = fallback;
    } else {
      logger.warn(
        `${logPrefix} Caso ${caso}: kcActual=${kcActual} es Office Admin y no hay keyagente disponible. ` +
        `Revisar datos del cliente cod_cli=${cliente.cod_cli}: el aviso a Office Admin podría indicarla a sí misma.`
      );
    }
  }
  const agenteNombre = cliente.agente?.nombre || cliente.agente?.email || `kc=${cliente.keycomercial}`;
  const scenario = `caso ${caso}: comercial actual (${agenteNombre})`;

  logger.info(
    `${logPrefix} Caso ${caso}: cod_cli=${cliente.cod_cli} mantiene kc=${cliente.keycomercial}. ` +
    `Notificando a ${destEmail || '(sin email)'}.`
  );

  const notify = await notifyAgent(destEmail, lead, scenario, { responseSent, agentName });
  // En casos 3 y 4 Inmovilla actualiza la demanda automáticamente sin cambiar
  // el comercial, así que no hace falta avisar a Office Admin. El aviso solo
  // se mantiene cuando esta función la invoca el caso 6.
  if (caso === 6) {
    await avisarOfficeAdmin(lead, fullName, { logPrefix });
  }
  return { accion: 'sin_cambios', razon: `caso_${caso}`, caso, cod_cli: cliente.cod_cli, notify };
}

// ──────────────────────────────────────────────────────────────
// Determinación del agente final (sin efectos secundarios)
// ──────────────────────────────────────────────────────────────

/**
 * Devuelve la keycomercial del agente que finalmente quedará asignado al lead
 * aplicando la misma lógica de los 6 casos que asignarLead, pero SIN efectos
 * (no toca CRM, no notifica). Se usa antes de generar la respuesta al cliente
 * para que la firma coincida con el destinatario real de la notificación.
 *
 * Casos:
 *   1, 2 → agente del inmueble (keyagente)
 *   3, 4 → comercial actual del contacto (cliente.keycomercial)
 *   5    → null (propiedad de dirección, firma por defecto)
 *   6    → comercial actual si el contacto tiene tag útil y no es Office Admin
 *          Salas; null si la asignación irá a guardia (kc desconocida hasta
 *          que se aplica el rotativo en el PUT).
 *
 * Nunca lanza; ante errores devuelve null para que el caller use la firma
 * por defecto.
 *
 * @returns {Promise<number|null>}
 */
async function determinarAgenteFinal(lead) {
  // Cinturón global: aunque las lecturas internas ya tienen su propio
  // withTimeout, este envuelve la cadena completa por si alguna combinación
  // (DNS, event loop saturado) hace que el timeout interno no actúe.
  try {
    return await withTimeout(
      _determinarAgenteFinalImpl(lead),
      CRM_RESOLVE_TIMEOUT_MS,
      'determinarAgenteFinal'
    );
  } catch (err) {
    logger.warn(`[leadAssigner] determinarAgenteFinal abortado: ${err.message}`);
    return null;
  }
}

async function _determinarAgenteFinalImpl(lead) {
  try {
    const { email, phone, propertyRef } = lead;

    if (propertyRef && DIRECTORA_REFS.includes(propertyRef)) {
      return null;
    }

    let cliente = null;
    try { cliente = await buscarCliente({ email, phone }); } catch { /* abajo */ }

    let keyagente = null;
    if (propertyRef) {
      try { keyagente = await obtenerComercialPropiedad(propertyRef); } catch { /* abajo */ }
    }

    if (!cliente) {
      // Sin cliente todavía y sin propertyRef en plataforma no-Inmovilla: el
      // agente final no depende de ninguna propiedad (no hay /propiedades/
      // que consultar) sino de la guardia del día — la misma que aplicará
      // procesarCaso6 más adelante en asignarLead. Adelantarla aquí permite
      // que registrarLeadEnCRM incluya el keycomercial ya en el POST de
      // creación del cliente, en vez de necesitar un PUT después.
      if (!propertyRef && lead.platform !== 'inmovilla') {
        return previsualizarKeycomercialGuardia();
      }
      return keyagente ?? null;
    }

    if (!propertyRef) {
      const isOfficeAdmin = esOfficeAdmin(cliente);
      const tieneTagUtil  = tieneDemanda(cliente) || tienePropiedad(cliente);
      if (tieneTagUtil && !isOfficeAdmin && cliente.keycomercial) {
        return Number(cliente.keycomercial);
      }
      // Cliente ya existente pero sin etiqueta útil (o etiqueta de Office Admin
      // Salas): asignarLead resolverá por guardia en procesarCaso6 exactamente
      // igual que si el cliente no existiera todavía (ver rama !cliente más
      // arriba) — adelantamos aquí esa misma previsualización para que la
      // respuesta al cliente pueda salir firmada por el agente correcto. Sin
      // este fallback, la firma caía al valor institucional por defecto aunque
      // el PUT real reasignara correctamente por guardia unos segundos después
      // (bug real: cliente preexistente sin etiqueta útil en el CRM).
      return previsualizarKeycomercialGuardia();
    }

    if (!keyagente) {
      return cliente.keycomercial ? Number(cliente.keycomercial) : null;
    }

    if (esOfficeAdmin(cliente) || !cliente.keycomercial) return keyagente;

    if (tienePropiedad(cliente) || tieneDemanda(cliente)) {
      return Number(cliente.keycomercial);
    }

    return keyagente;
  } catch {
    return null;
  }
}

// ──────────────────────────────────────────────────────────────
// Registro de leads en CRM (cliente + seguimiento)
// ──────────────────────────────────────────────────────────────

/**
 * Carga los tipos de seguimiento desde el CRM y elige el keytiposeg por
 * defecto para leads de portal. Se llama una vez al arrancar el bot.
 * Rate limit de Inmovilla: 2 req/min en /enums/, así que no se repite.
 */
async function cargarEnumsSeguimiento() {
  try {
    const result = await apiRequest('GET', '/enums/?tiposeguimiento');
    if (!Array.isArray(result)) {
      logger.warn('[leadAssigner] GET /enums/?tiposeguimiento respuesta inesperada — seguimientos sin tipo por defecto');
      return;
    }
    _tiposeguimientoEnum = result;
    const candidato = result.find(t => /\b(lead|portal|web)\b/i.test(String(t.nombre || '')));
    if (candidato) {
      _keytiposegDefault = candidato.valor;
      logger.info(`[leadAssigner] keytiposeg para leads: ${_keytiposegDefault} ("${candidato.nombre}")`);
    } else if (result.length > 0) {
      // Si ningún nombre contiene "lead", "portal" o "web", usa el primero disponible.
      // Ajusta manualmente revisando GET /enums/?tiposeguimiento de tu agencia.
      _keytiposegDefault = result[0].valor;
      logger.warn(
        `[leadAssigner] Sin tipo "lead/portal/web" en enums — usando el primero: ` +
        `${_keytiposegDefault} ("${result[0].nombre}"). Ajusta KEYTIPOSEG_DEFAULT si no es el correcto.`
      );
    } else {
      logger.warn('[leadAssigner] GET /enums/?tiposeguimiento vacío — seguimientos se crearán sin keytiposeg');
    }
  } catch (err) {
    logger.warn(`[leadAssigner] No se pudieron cargar enums de seguimiento: ${err.message}`);
  }
}

/**
 * Localiza o crea el cliente en el CRM y registra un seguimiento.
 * Nunca lanza: captura todos los errores internamente y los loguea.
 *
 * Los leads de plataforma "inmovilla" (Idealista, Fotocasa, Habitaclia, etc.
 * cuando llegan vía Inmovilla) son un caso especial confirmado por la
 * agencia: Inmovilla crea el cliente y la demanda automáticamente, y además
 * cada acción en su CRM (alta de cliente, cambio de comercial, etc.) genera
 * su propio seguimiento de auditoría. Por eso, para esos leads, esta función
 * NO hace nada — ni busca, ni crea cliente, ni crea seguimiento: crearía
 * duplicados y seguimientos redundantes. Lo único que debe tocar el CRM para
 * estos leads es la reasignación de comercial (PUT /clientes/), que ya hace
 * asignarLead() por su cuenta (con su propia cola de pendientes/reintento si
 * el cliente todavía no existe — ver retryPendingAssignments más abajo).
 *
 * @param {Object} lead
 * @param {number|null} keycomercial  agente ya resuelto por la lógica del bot
 * @param {Object} [opts]
 * @param {string} [opts.source='portal']  fuente del lead para el asunto
 */
async function registrarLeadEnCRM(lead, keycomercial, { source = 'portal' } = {}) {
  const { email, phone, name } = lead;
  const logPfx = '[CRM-registro]';
  const bypass = config.inmovilla.dryRun && shouldBypassDryRun(email);
  if (bypass) {
    logger.info(`${logPfx} [CRM] Bypass de dry-run activo para ${email} (whitelist) — ejecutando POST real.`);
  }
  const outcome = {
    cod_cli: null,
    // Objeto cliente localizado o creado aquí (con al menos cod_cli), listo
    // para que el caller (leadProcessor) se lo pase a asignarLead() y así se
    // ahorre una búsqueda redundante — ver asignarLead(opts.cliente). null si
    // es un lead de Inmovilla (pendingCrm) o si no se pudo localizar/crear.
    cliente: null,
    seguimiento: null,
    // Campos adicionales usados por el resumen de monitorización
    // (MONITOR_EMAIL): permiten mostrar qué se habría creado en el CRM
    // aunque config.inmovilla.dryRun esté activo y no haya respuesta real.
    clienteNuevo: false,
    clienteBody: null,
    seguimientoBody: null,
    // true cuando es un lead de Inmovilla: esta función no hace nada (ver
    // comentario arriba) — el resumen de monitorización debe mirar en su
    // lugar el resultado de asignarLead (reasignación de comercial).
    pendingCrm: false,
    // true cuando el bypass de dry-run (CRM_REAL_WRITE_WHITELIST) hizo que
    // las escrituras de este lead se ejecutaran de verdad pese al dry-run.
    bypassApplied: bypass,
  };

  if (lead.platform === 'inmovilla') {
    logger.info(
      `${logPfx} Lead de Inmovilla (${email}) — el bot no crea cliente ni seguimiento (Inmovilla los genera ` +
      `automáticamente, incl. el seguimiento de auditoría de cada acción). La búsqueda y reasignación de ` +
      `comercial las gestiona asignarLead().`
    );
    outcome.pendingCrm = true;
    return outcome;
  }

  // Paso 1: buscar cliente existente
  let cod_cli = null;
  try {
    const existing = await buscarCliente({ email, phone });
    if (existing) {
      cod_cli = existing.cod_cli;
      outcome.cliente = existing;
      logger.info(`${logPfx} Cliente ya existe: cod_cli=${cod_cli} (${email})`);
    }
  } catch (err) {
    logger.warn(`${logPfx} Error buscando cliente: ${err.message}`);
  }

  // Paso 2: crear cliente si no existe
  if (!cod_cli) {
    outcome.clienteNuevo = true;
    try {
      const parts = String(name || '').trim().split(/\s+/);
      const nombre = parts[0] || '';
      const apellidos = parts.slice(1).join(' ') || '';
      const body = { nombre, apellidos, email: email || '' };
      if (keycomercial) {
        body.keycomercial = keycomercial;
        body.captadopor   = keycomercial;
      }
      if (esTelefonoValido(phone)) {
        const telefono1 = telefonoParaCRM(phone);
        if (telefono1 != null) body.telefono1 = telefono1;
      }
      outcome.clienteBody = body;
      if (config.inmovilla.dryRun && !bypass) {
        logger.info(`${logPfx} DRY-RUN — crearía cliente: ${JSON.stringify(body)}`);
      } else {
        const created = await apiRequest('POST', '/clientes/', body);
        cod_cli = created?.cod_cli ?? created?.id ?? null;
        // El cliente recién creado no tiene aún etiquetas (Comprador/Vendedor/
        // etc.) ni agente asignado en el CRM más allá del keycomercial que
        // acabamos de enviar, así que lo reconstruimos localmente con lo que
        // ya sabemos en vez de fiarnos de lo que devuelva el POST.
        if (cod_cli) outcome.cliente = { ...body, cod_cli, etiquetas: [] };
        logger.info(`${logPfx} Cliente creado: cod_cli=${cod_cli} (${email})`);
      }
    } catch (err) {
      logger.warn(`${logPfx} Error creando cliente: ${err.message}`);
    }
  }

  outcome.cod_cli = cod_cli;

  // Paso 3: crear seguimiento
  if (!cod_cli && (!config.inmovilla.dryRun || bypass)) {
    logger.warn(`${logPfx} Sin cod_cli — no se puede crear el seguimiento`);
    return outcome;
  }

  try {
    const body = {
      keyprospecto: cod_cli,
      asunto: `Lead de ${source}`,
      descrip: lead.message ? String(lead.message).slice(0, 2000) : '',
    };
    if (_keytiposegDefault != null) body.keytiposeg = _keytiposegDefault;
    if (keycomercial)               body.keyagente  = keycomercial;

    // Intentar añadir keyofe si hay referencia de propiedad
    if (lead.propertyRef) {
      try {
        const propResult = await apiRequest('GET', `/propiedades/?ref=${encodeURIComponent(lead.propertyRef)}`);
        const prop = Array.isArray(propResult) ? propResult[0] : propResult;
        const codOfer = prop?.cod_ofe ?? prop?.cod_ofer ?? prop?.codOfe ?? null;
        if (codOfer) body.keyofe = codOfer;
      } catch (propErr) {
        logger.warn(`${logPfx} No se pudo obtener cod_ofer para ref ${lead.propertyRef}: ${propErr.message}`);
      }
    }

    outcome.seguimientoBody = body;
    if (config.inmovilla.dryRun && !bypass) {
      logger.info(`${logPfx} DRY-RUN — crearía seguimiento: ${JSON.stringify(body)}`);
    } else {
      const seg = await apiRequest('POST', '/seguimientos/', body);
      outcome.seguimiento = seg;
      logger.info(`${logPfx} Seguimiento creado (cod_cli=${cod_cli}): ${JSON.stringify(seg)}`);
    }
  } catch (err) {
    logger.warn(`${logPfx} Error creando seguimiento: ${err.message}`);
  }

  return outcome;
}

// ──────────────────────────────────────────────────────────────
// Reintentos de pendientes
// ──────────────────────────────────────────────────────────────

// Tiempo máximo que se reintenta la búsqueda + reasignación de un lead de
// Inmovilla mientras esperamos a que Inmovilla cree el cliente por su
// cuenta. Pasado este margen sin que aparezca, se desiste (WARN + alerta) y
// se deja de reintentar.
const INMOVILLA_PENDING_MAX_MS = 2 * 60 * 60 * 1000; // 2 horas

// Tiempo máximo que se reintenta para el resto de plataformas (directo,
// spainhouses, etc.). A diferencia de Inmovilla, aquí el propio bot es quien
// debería haber creado el cliente (POST /clientes/ en registrarLeadEnCRM):
// si ese POST falló silenciosamente, sin este tope la cola reintentaría para
// siempre una búsqueda de un cliente que nunca va a aparecer. Más generoso
// que el de Inmovilla porque no hay ninguna garantía externa de que el
// cliente vaya a crearse solo — este margen es solo para absorber caídas
// temporales de la API antes de desistir y avisar para gestión manual.
const NON_INMOVILLA_PENDING_MAX_MS = 8 * 60 * 60 * 1000; // 8 horas

// Registro en memoria (no persistente) del resultado de la reasignación de
// comercial para leads de Inmovilla que estaban en cola, más los "waiters"
// (callbacks) suscritos por leadProcessor.js para enviar el resumen de
// MONITOR_EMAIL en cuanto se conoce el estado final, sin sondear con un
// temporizador fijo. Ambos se pierden en cada reinicio del proceso: si
// Railway reinicia el contenedor con pendientes en cola (filesystem
// efímero), esa cola Y sus resúmenes en espera desaparecen a la vez.
// Aceptable de momento (es puramente observacional); solución definitiva:
// Railway Volume en /app/data.
const _pendingResolutionOutcomes = new Map();
const _pendingResolutionWaiters = new Map(); // key -> Array<fn(outcome)>

function pendingOutcomeKey(lead) {
  return `${lead.email || ''}|${lead.propertyRef || ''}`;
}

function getPendingResolutionOutcome(lead) {
  return _pendingResolutionOutcomes.get(pendingOutcomeKey(lead)) || null;
}

/**
 * Suscribe un callback que se invoca en cuanto se conozca el resultado final
 * de un lead de Inmovilla en cola (resuelto o desistido tras el tope de
 * reintento). Si el resultado ya está disponible (p. ej. porque se resolvió
 * antes de suscribirse), invoca el callback de inmediato.
 * @param {Object} lead
 * @param {(outcome: {resolved?:boolean, gaveUp?:boolean, result?:Object, elapsedMs:number}) => void} callback
 */
function onPendingResolution(lead, callback) {
  const existing = getPendingResolutionOutcome(lead);
  if (existing) {
    callback(existing);
    return;
  }
  const key = pendingOutcomeKey(lead);
  const list = _pendingResolutionWaiters.get(key) || [];
  list.push(callback);
  _pendingResolutionWaiters.set(key, list);
}

function notifyPendingResolution(lead, outcome) {
  const key = pendingOutcomeKey(lead);
  _pendingResolutionOutcomes.set(key, outcome);
  const waiters = _pendingResolutionWaiters.get(key);
  if (!waiters) return;
  _pendingResolutionWaiters.delete(key);
  for (const cb of waiters) {
    try {
      cb(outcome);
    } catch (err) {
      logger.error(`[leadAssigner] Error en waiter de resolución pendiente: ${err.message}`);
    }
  }
}

/**
 * Avisa por email cuando un lead pendiente se desiste sin haberse podido
 * asignar (nunca apareció en el CRM dentro del tope de reintento). Reutiliza
 * el mailer existente y el mismo destinatario que el resto de avisos
 * operativos del bot; nunca lanza.
 */
async function alertarPendienteDesistido(lead, entry, elapsedMs) {
  const subject = `Lead no procesado automáticamente, requiere gestión manual: ${lead.name || lead.email || 'sin nombre'}`;
  const body =
    `Hola,\n\n` +
    `El bot no ha podido completar la asignación automática del siguiente lead: nunca apareció ` +
    `en el CRM tras ${Math.round(elapsedMs / 60000)} min (${entry.retries || 0} intento(s)). ` +
    `Requiere revisión y gestión manual:\n\n` +
    `  • Nombre:     ${lead.name || '—'}\n` +
    `  • Email:      ${lead.email || '—'}\n` +
    `  • Teléfono:   ${lead.phone || '—'}\n` +
    `  • Referencia: ${lead.propertyRef || '—'}\n` +
    `  • Plataforma: ${lead.platform || '—'}\n` +
    `  • Mensaje:    ${lead.message || '—'}\n\n` +
    `— Bot ${config.agent.agency}`;
  try {
    await sendAgentNotification('info@realestateagency.example.com', subject, body);
  } catch (err) {
    logger.error(`[leadAssigner] Error enviando alerta de lead desistido (${lead.email || '—'}): ${err.message}`);
  }
}

async function retryPendingAssignments() {
  const entries = loadPending();
  if (!entries.length) return;

  logger.info(`[leadAssigner] Revisando ${entries.length} pendiente(s)...`);

  for (const entry of entries) {
    const { lead } = entry;
    const esInmovilla = lead.platform === 'inmovilla';
    const responseSent = entry.responseSent === true;
    entry.retries = (entry.retries || 0) + 1;
    entry.lastRetryAt = new Date().toISOString();

    let cliente = null;
    try {
      cliente = await buscarCliente({ email: lead.email, phone: lead.phone });
    } catch (err) {
      logger.warn(`[leadAssigner] [retry] Error buscando cliente ${lead.email}: ${err.message}`);
      continue;
    }

    if (!cliente) {
      // Tope de reintento: si el cliente nunca aparece en el CRM (Inmovilla
      // nunca lo creó, o el POST /clientes/ de registrarLeadEnCRM falló
      // silenciosamente para otras plataformas), no tiene sentido reintentar
      // para siempre. El tope es más corto para Inmovilla porque ahí solo
      // esperamos a que un proceso externo cree el contacto; para el resto
      // de plataformas es más generoso porque el propio bot debería haberlo
      // creado, y solo desiste como red de seguridad.
      const elapsedMs = Date.now() - Date.parse(entry.savedAt);
      const maxMs = esInmovilla ? INMOVILLA_PENDING_MAX_MS : NON_INMOVILLA_PENDING_MAX_MS;
      if (elapsedMs > maxMs) {
        logger.warn(
          `[leadAssigner] [retry] Cliente ${esInmovilla ? 'de Inmovilla ' : ''}${lead.email} ` +
          `(ref ${lead.propertyRef || '—'}) no ha aparecido en el CRM tras ${Math.round(elapsedMs / 60000)} min ` +
          `(${entry.retries} intentos). Desistiendo — no se reasignará el comercial para este lead.`
        );
        if (esInmovilla) {
          notifyPendingResolution(lead, { gaveUp: true, elapsedMs, resolvedAt: new Date().toISOString() });
        }
        await alertarPendienteDesistido(lead, entry, elapsedMs);
        entry._resolved = true;
      } else {
        logger.info(
          `[leadAssigner] [retry] ${lead.email}${esInmovilla ? ' (Inmovilla)' : ''} sigue sin encontrarse en CRM ` +
          `(intento ${entry.retries}, ${Math.round(elapsedMs / 60000)} min transcurridos)`
        );
      }
      continue;
    }

    const result = await asignarConCliente(cliente, lead, {
      responseSent,
      logPrefix: '[leadAssigner] [retry]',
    });

    // Cualquier resultado distinto de un error transitorio resuelve el pendiente
    const transitorio =
      result.accion === 'error' ||
      result.razon === 'error_obteniendo_agente' ||
      result.razon === 'error_buscando_cliente';
    if (!transitorio) {
      entry._resolved = true;
      if (esInmovilla) {
        const elapsedMs = Date.now() - Date.parse(entry.savedAt);
        notifyPendingResolution(lead, { resolved: true, result, elapsedMs, resolvedAt: new Date().toISOString() });
      }
    }
  }

  const remaining = entries.filter(e => !e._resolved);
  updatePending(entries);

  const resolved = entries.length - remaining.length;
  if (resolved) logger.info(`[leadAssigner] ${resolved} pendiente(s) resuelto(s). ${remaining.length} pendiente(s).`);
}

module.exports = {
  buscarCliente,
  obtenerComercialPropiedad,
  asignarLead,
  retryPendingAssignments,
  asignarPorGuardia,
  determinarAgenteFinal,
  cargarEnumsSeguimiento,
  registrarLeadEnCRM,
  getPendingResolutionOutcome,
  onPendingResolution,
  emailForKeycomercial,
  nameForKeycomercial,
  phoneForKeycomercial,
  getAgentSignature,
  getDirectoraSignature,
  clienteSolicitaContacto,
  KEYCOMERCIAL_EMAILS,
  KEYCOMERCIAL_NAMES,
  KEYCOMERCIAL_PHONES,
  DIRECTORA_REFS,
  INMOVILLA_PENDING_MAX_MS,
  NON_INMOVILLA_PENDING_MAX_MS,
};
