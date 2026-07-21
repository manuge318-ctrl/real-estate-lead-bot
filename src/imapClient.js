'use strict';

const imaps = require('imap-simple');
const { simpleParser } = require('mailparser');
const config = require('./config');
const logger = require('./logger');

// Timeouts para operaciones IMAP posteriores al connect/auth. imap-simple
// (sobre el módulo `imap`) NO impone ningún timeout en estos comandos: si el
// servidor deja la conexión en silencio durante un search/fetch largo o un
// addFlags, la promesa nunca resuelve y mata runCycle.
const IMAP_OP_TIMEOUT_MS    = 30_000; // openBox, search, addFlags
const IMAP_FETCH_TIMEOUT_MS = 60_000; // search con bodies completos (RFC822)
const IMAP_PARSE_TIMEOUT_MS = 15_000; // simpleParser por mensaje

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

function buildImapConfig() {
  return {
    imap: {
      user: config.imap.user,
      password: config.imap.password,
      host: config.imap.host,
      port: config.imap.port,
      tls: config.imap.tls,
      tlsOptions: { rejectUnauthorized: false },
      authTimeout: 10000,
      connTimeout: 15000,
    },
  };
}

// ──────────────────────────────────────────────────────────────
// Conexión IMAP persistente
//
// Mantenemos una única conexión durante todo el ciclo de vida del proceso.
// Gmail rate-limita la frecuencia de connect/auth (no el número simultáneo
// de conexiones); con 60s de polling abríamos 2880 conexiones/día por
// cuenta y entrábamos en degraded mode (síntoma del 15-jun).
//
// Estado interno del módulo:
//   - connection: instancia ImapSimple actual (o null)
//   - connectionState: 'disconnected' | 'connecting' | 'connected' | 'broken'
//   - currentBox: nombre de la caja seleccionada actualmente (cache para
//                 evitar reabrirla en operaciones consecutivas)
//   - lockChain: Promise FIFO que serializa todas las operaciones IMAP
//   - reconnectAttempts: contador para backoff exponencial
//   - noopTimer: heartbeat cada 9 min para evitar timeout de Gmail (~30 min)
// ──────────────────────────────────────────────────────────────

let connection = null;
let connectionState = 'disconnected';
let currentBox = null;
let lockChain = Promise.resolve();
let reconnectAttempts = 0;
let noopTimer = null;
let connectionGeneration = 0;

// Heartbeat: NOOP cada 9 min. Gmail cierra conexiones inactivas tras ~30 min.
// 9 min deja margen amplio sin saturar. El polling del bot (60s) actúa como
// heartbeat natural, así que el NOOP solo dispara cuando el bot está ocioso
// (ciclo colgado, fin de semana sin leads, etc.).
const NOOP_INTERVAL_MS = 9 * 60 * 1000;
const NOOP_TIMEOUT_MS  = 10_000;

// Backoff exponencial con jitter para reconexión. Si Gmail nos está
// rate-limitando, intentos agresivos empeoran la situación.
const RECONNECT_DELAYS_MS = [0, 2_000, 5_000, 15_000, 30_000];
function reconnectDelayMs(attempt) {
  const base = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
  if (base === 0) return 0;
  // Jitter ±20% para evitar sincronización si varias instancias reconectan.
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

/**
 * Serializa operaciones IMAP: una sola operación a la vez sobre la
 * conexión compartida. IMAP solo permite UNA mailbox seleccionada por
 * conexión, así que dos operaciones que abran cajas distintas en
 * paralelo se pisarían. El lock es FIFO.
 */
function withLock(fn) {
  const previous = lockChain;
  let release;
  lockChain = new Promise((r) => { release = r; });
  return previous.then(fn).finally(release);
}

/**
 * Conecta a IMAP con backoff. Si ya hay una conexión válida, la devuelve.
 * Si la última está marcada como rota, reconecta. Llamado desde dentro
 * del lock por cada operación.
 */
async function ensureConnected() {
  if (connectionState === 'connected' && connection) return connection;

  // Si quedó una conexión rota, intentar cerrarla por higiene.
  if (connection) {
    try { await safeEnd(connection); } catch { /* ignore */ }
    connection = null;
  }
  currentBox = null;
  stopNoop();

  const delay = reconnectDelayMs(reconnectAttempts);
  if (delay > 0) {
    logger.info(`[imap] Reintento de conexión #${reconnectAttempts} en ${delay}ms`);
    await new Promise((r) => setTimeout(r, delay));
  }

  connectionState = 'connecting';
  logger.info(`[imap] Conectando a ${config.imap.host}:${config.imap.port}...`);
  try {
    const conn = await imaps.connect(buildImapConfig());
    connectionGeneration++;
    attachConnectionListeners(conn, connectionGeneration);
    connection = conn;
    connectionState = 'connected';
    reconnectAttempts = 0;
    startNoop();
    logger.info('[imap] Conexión establecida y persistente.');
    return conn;
  } catch (err) {
    connectionState = 'broken';
    reconnectAttempts++;
    logger.warn(`[imap] Falló connect (intento ${reconnectAttempts}): ${err && err.message || err}`);
    throw err;
  }
}

/**
 * Cachea la caja seleccionada. Si la operación pide la misma caja
 * que ya está abierta, no reabre.
 */
async function ensureBoxOpen(folder) {
  if (currentBox === folder) return;
  const conn = await ensureConnected();
  try {
    await withTimeout(conn.openBox(folder), IMAP_OP_TIMEOUT_MS, `openBox(${folder})`);
    currentBox = folder;
  } catch (err) {
    handleOperationError(err, `openBox(${folder})`);
    throw err;
  }
}

/**
 * Heurística para distinguir errores de red/conexión (que invalidan la
 * conexión y exigen reconectar) de errores de protocolo IMAP (NO/BAD,
 * que se propagan sin romper la conexión).
 */
function isConnectionError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg  = String(err.message || '');
  if (['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTCONN', 'ECONNABORTED', 'EHOSTUNREACH'].includes(code)) {
    return true;
  }
  if (/not connected|write after end|connection closed|socket hang up|connection lost|connection.*ended/i.test(msg)) {
    return true;
  }
  // Nuestros propios timeouts: si una operación vence, asumimos conexión muerta.
  if (/^Timeout\b/.test(msg)) return true;
  return false;
}

/**
 * Procesa el error de una operación: si es de red, marca la conexión
 * como rota para que la próxima operación reconecte. Si es de protocolo,
 * la conexión sigue siendo válida (solo propagamos el error al caller).
 */
function handleOperationError(err, label) {
  if (isConnectionError(err)) {
    markBroken(`${label}: ${err && err.message || err}`);
  }
}

function markBroken(reason) {
  // No transicionar desde 'disconnected' (cierre intencional, los eventos
  // 'close'/'end' del shutdown no deben re-marcar como broken) ni desde
  // 'broken' (ya está).
  if (connectionState === 'broken' || connectionState === 'disconnected') return;
  logger.warn(`[imap] Conexión marcada como rota: ${reason}`);
  connectionState = 'broken';
  currentBox = null;
  stopNoop();
}

function attachConnectionListeners(conn, generation) {
  // Cada conexión queda etiquetada con su generación al crearse. Si un
  // evento llega tarde (p.ej. el 'close' de un socket viejo destruido por
  // safeEnd, después de que ya exista una conexión nueva), esta guarda
  // evita que marque como rota la conexión ACTUAL — solo actúa si la
  // conexión que disparó el evento sigue siendo la vigente.
  const isStale = () => connectionGeneration !== generation;

  conn.on('error', (err) => {
    if (isStale()) return;
    const msg = err && (err.code || err.message) || err;
    logger.warn(`[imap] event error: ${msg}`);
    if (isConnectionError(err)) markBroken(`event error: ${msg}`);
  });
  conn.on('close', () => {
    if (isStale()) {
      logger.info('[imap] event close de conexión obsoleta (ignorado)');
      return;
    }
    logger.warn('[imap] event close — conexión cerrada por el servidor o por nosotros');
    markBroken('event close');
  });
  conn.on('end', () => {
    if (isStale()) {
      logger.info('[imap] event end de conexión obsoleta (ignorado)');
      return;
    }
    logger.info('[imap] event end');
    markBroken('event end');
  });
}

function startNoop() {
  if (noopTimer) return;
  noopTimer = setInterval(() => {
    // NOOP debe entrar en el lock como cualquier otra operación, pero NO
    // queremos que un ciclo en curso lo retrase indefinidamente. Si el lock
    // está ocupado significa que hay tráfico real — el heartbeat es superfluo.
    if (connectionState !== 'connected' || !connection) return;
    runNoop().catch((err) => {
      logger.warn(`[imap] NOOP falló: ${err && err.message || err}`);
    });
  }, NOOP_INTERVAL_MS);
  if (noopTimer.unref) noopTimer.unref();
}

function stopNoop() {
  if (noopTimer) {
    clearInterval(noopTimer);
    noopTimer = null;
  }
}

async function runNoop() {
  return withLock(async () => {
    if (connectionState !== 'connected' || !connection) return;
    // imap-simple no expone NOOP, pero el cliente node-imap subyacente sí:
    // _send es interno pero estable desde hace años. Alternativamente, un
    // openBox a la caja actual es un round-trip equivalente.
    const inner = connection.imap;
    if (inner && typeof inner._send === 'function') {
      await withTimeout(
        new Promise((resolve, reject) => {
          inner._send('NOOP', (err) => err ? reject(err) : resolve());
        }),
        NOOP_TIMEOUT_MS,
        'NOOP heartbeat'
      ).catch((err) => {
        handleOperationError(err, 'NOOP');
        throw err;
      });
    }
  });
}

function getConnectionState() {
  return {
    state: connectionState,
    currentBox,
    reconnectAttempts,
  };
}

/**
 * Cierre limpio. Usado por SIGINT/SIGTERM para no dejar la conexión
 * zombi del lado de Gmail en redeploys.
 */
async function closeConnection() {
  stopNoop();
  const conn = connection;
  connection = null;
  connectionState = 'disconnected';
  currentBox = null;
  if (conn) {
    try { await safeEnd(conn); } catch { /* ignore */ }
  }
}

// Máximo que esperamos al cierre cortés antes de destruir el socket TCP.
// Si Gmail no responde al LOGOUT en este tiempo, la conexión queda como
// zombi (sigue ocupando una de las 15 conexiones IMAP simultáneas que Gmail
// permite por cuenta). En 60s/ciclo eso degrada toda la cuenta en pocas
// horas — exactamente lo que pasó el 15-jun.
const SAFE_END_GRACE_MS = 3_000;

/**
 * Cierra una conexión IMAP de forma robusta:
 *   1. Llama connection.end() (envía LOGOUT y cierra cortésmente).
 *   2. Espera al evento 'close' del cliente node-imap subyacente.
 *   3. Si en SAFE_END_GRACE_MS el socket sigue abierto, invoca
 *      connection.imap.destroy() para forzar el cierre TCP.
 * Nunca lanza: el cierre nunca debe propagar errores hacia el caller.
 */
async function safeEnd(connection) {
  if (!connection) return;

  return new Promise((resolve) => {
    let settled = false;
    let timeoutId = null;

    const done = () => {
      if (settled) return;
      settled = true;
      if (timeoutId) clearTimeout(timeoutId);
      resolve();
    };

    // 'close' es el evento más fiable según el propio comentario de
    // imap-simple (lib/imapSimple.js:57-59).
    try { connection.once('close', done); } catch { /* ignore */ }
    try { connection.once('end',   done); } catch { /* ignore */ }

    timeoutId = setTimeout(() => {
      if (settled) return;
      logger.warn(
        `safeEnd: connection.end() no cerró en ${SAFE_END_GRACE_MS}ms — forzando destroy() del socket TCP`
      );
      try {
        const inner = connection.imap;
        if (inner && typeof inner.destroy === 'function') {
          inner.destroy();
        } else if (inner && inner._sock && typeof inner._sock.destroy === 'function') {
          inner._sock.destroy();
        }
      } catch (err) {
        logger.warn(`safeEnd: error en destroy(): ${err && err.message || err}`);
      }
      // destroy() suele emitir 'close' inmediatamente; aún así, margen mínimo
      // por si el evento llega después del retorno del destroy().
      setTimeout(done, 100);
    }, SAFE_END_GRACE_MS);

    // Petición cortés. Si end() lanza, vamos directos al destroy via timeout.
    try {
      connection.end();
    } catch (err) {
      logger.warn(`safeEnd: error en end(): ${err && err.message || err}`);
    }
  });
}

/**
 * Normaliza un mensaje parseado por mailparser al formato
 * que espera emailParser.js (compatible con la forma anterior de Graph API).
 */
function normalizeMessage(uid, parsed, rawSource) {
  const fromAddr = parsed.from?.value?.[0] || {};
  // Preferir reply-to si existe (portales a veces ponen el lead ahí)
  const replyTo = parsed.replyTo?.value?.[0] || null;

  return {
    id: String(uid),
    // Message-ID del header RFC 5322 — globalmente único y estable, a diferencia
    // del UID IMAP que es local al buzón. Puede ser null si el email viene mal
    // formado; el caller debe hacer fallback a `id` si lo necesita.
    messageId: parsed.messageId || null,
    subject: parsed.subject || '',
    from: {
      emailAddress: {
        address: fromAddr.address || '',
        name: fromAddr.name || '',
      },
    },
    replyTo: replyTo
      ? { emailAddress: { address: replyTo.address || '', name: replyTo.name || '' } }
      : null,
    body: {
      // Preferir HTML para que emailParser pueda usar stripHtml con más contexto
      content: parsed.html || parsed.text || '',
      contentType: parsed.html ? 'html' : 'text',
    },
    html: parsed.html || '',
    text: parsed.text || '',
    date: parsed.date || null,
    raw: rawSource || null,
    receivedDateTime: parsed.date?.toISOString() || new Date().toISOString(),
  };
}

/**
 * Obtiene los mensajes no leídos del buzón configurado. Usa la conexión
 * persistente del módulo (no abre ni cierra nada).
 * @returns {Promise<Array<{uid: number, message: Object}>>}
 */
async function getUnreadEmails() {
  return withLock(async () => {
    const conn = await ensureConnected();
    await ensureBoxOpen(config.mailbox.folder);

    const since = new Date(Date.now() - config.maxEmailAgeHours * 60 * 60 * 1000);
    const searchCriteria = ['UNSEEN', ['SINCE', since]];
    const fetchOptions = {
      bodies: [''],   // RFC822 completo
      markSeen: false,
      struct: true,
    };

    let messages;
    try {
      messages = await withTimeout(
        conn.search(searchCriteria, fetchOptions),
        IMAP_FETCH_TIMEOUT_MS,
        'search UNSEEN'
      );
    } catch (err) {
      handleOperationError(err, 'search UNSEEN');
      throw err;
    }
    logger.info(`${messages.length} mensaje(s) no leído(s) en ${config.mailbox.folder}`);

    const batch = messages.slice(0, config.mailbox.emailsPerBatch);
    const result = [];

    for (const msg of batch) {
      const uid = msg.attributes.uid;
      try {
        const rawPart = msg.parts.find(p => p.which === '');
        if (!rawPart) {
          logger.warn(`UID ${uid}: no se encontró la parte RFC822`);
          continue;
        }
        const parsed = await withTimeout(simpleParser(rawPart.body), IMAP_PARSE_TIMEOUT_MS, `simpleParser UID ${uid}`);
        const normalized = normalizeMessage(uid, parsed, rawPart.body);
        logger.info(
          `  [UID ${uid}] De: "${normalized.from.emailAddress.name}" <${normalized.from.emailAddress.address}> | Asunto: "${normalized.subject}"`
        );
        result.push({ uid, message: normalized });
      } catch (err) {
        logger.error(`UID ${uid}: error al parsear el mensaje`, err);
      }
    }

    return result;
  });
}

/**
 * Marca un mensaje como leído por su UID. Usa la conexión persistente.
 * @param {string|number} uid
 */
async function markAsRead(uid) {
  return withLock(async () => {
    const conn = await ensureConnected();
    await ensureBoxOpen(config.mailbox.folder);
    try {
      await withTimeout(conn.addFlags(String(uid), ['\\Seen']), IMAP_OP_TIMEOUT_MS, `addFlags UID ${uid}`);
      logger.info(`UID ${uid} marcado como leído`);
    } catch (err) {
      handleOperationError(err, `addFlags UID ${uid}`);
      throw err;
    }
  });
}

/**
 * Marca varios UIDs como leídos en una sola operación. Usa la conexión
 * persistente y la caja ya abierta (típicamente recién hecha por
 * getUnreadEmails en el mismo ciclo).
 * @param {Array<string|number>} uids
 */
async function markMultipleAsRead(uids) {
  if (!uids.length) return;
  return withLock(async () => {
    const conn = await ensureConnected();
    await ensureBoxOpen(config.mailbox.folder);
    let ok = 0;
    const failed = [];
    for (const uid of uids) {
      try {
        await withTimeout(conn.addFlags(String(uid), ['\\Seen']), IMAP_OP_TIMEOUT_MS, `addFlags UID ${uid}`);
        logger.info(`  UID ${uid} marcado como leído`);
        ok++;
      } catch (err) {
        failed.push(uid);
        logger.error(`  UID ${uid}: error al marcar como leído — ${err && err.message || err}`);
        // Si fue error de red, marcar broken y abortar el resto:
        // los UIDs restantes se reintentarán en el próximo ciclo.
        if (isConnectionError(err)) {
          markBroken(`addFlags UID ${uid}: ${err && err.message || err}`);
          break;
        }
      }
    }
    const suffix = failed.length ? ` | ${failed.length} fallido(s): [${failed.join(', ')}]` : '';
    logger.info(`${ok}/${uids.length} mensaje(s) marcado(s) como leídos${suffix}`);
  });
}

/**
 * Carpetas candidatas para buscar valoraciones de Idealista (en orden de
 * preferencia). All Mail / Todos los conserva incluso si se archivan desde
 * INBOX. La primera env-configurable permite override sin tocar código.
 */
const VALORACIONES_FOLDER_CANDIDATES = [
  process.env.VALORACIONES_IMAP_FOLDER,
  '[Gmail]/All Mail',
  '[Gmail]/Todos',
  '[Google Mail]/All Mail',
  '[Google Mail]/Todos',
  'INBOX',
].filter(Boolean);

// Abre la primera carpeta candidata que exista. Actualiza currentBox al
// nombre real abierto. Se llama con el lock ya tomado.
//
// NO usamos la cache `currentBox` para valoraciones: si runCycle dejó
// INBOX abierta (que es también la última candidata-fallback), reusarla
// significaría perder cobertura de mensajes archivados que viven en
// [Gmail]/All Mail. Siempre intentamos en orden. openBox sobre la caja
// ya seleccionada es un round-trip rápido en node-imap (<100ms).
async function openValoracionesBoxWithCache() {
  const conn = await ensureConnected();
  let lastErr = null;
  for (const folder of VALORACIONES_FOLDER_CANDIDATES) {
    try {
      await withTimeout(conn.openBox(folder), IMAP_OP_TIMEOUT_MS, `openBox(${folder})`);
      currentBox = folder;
      return folder;
    } catch (err) {
      lastErr = err;
      if (isConnectionError(err)) {
        // Conexión rota durante el intento; abortar y dejar al caller reintentar.
        markBroken(`openBox(${folder}): ${err && err.message || err}`);
        throw err;
      }
      // Error de protocolo (carpeta no existe): probar siguiente.
    }
  }
  throw lastErr || new Error('No se pudo abrir ninguna carpeta candidata para valoraciones');
}

/**
 * Busca emails de valoraciones de Idealista en el buzón sin filtrar por
 * UNSEEN (incluye los ya leídos). Filtra por remitente y asunto en IMAP y
 * deja el filtrado fino por fecha al caller.
 *
 * @param {{ since: Date }} opts
 * @returns {Promise<Array<{uid:number, subject:string, from:string, date:Date|null, html:string}>>}
 */
async function searchValoracionEmails({ since } = {}) {
  if (!(since instanceof Date)) {
    throw new Error('searchValoracionEmails: "since" debe ser un Date');
  }
  return withLock(async () => {
    const conn = await ensureConnected();
    const folder = await openValoracionesBoxWithCache();
    logger.info(`[imap] Búsqueda de valoraciones en folder "${folder}" desde ${since.toISOString()}`);

    // SUBJECT 'valoraci' captura tanto "Nueva valoración" como
    // "Nuevas valoraciones"; el caller ajusta con regex después.
    const searchCriteria = [
      ['SINCE', since],
      ['FROM', 'noreply@idealista.com'],
      ['SUBJECT', 'valoraci'],
    ];
    const fetchOptions = {
      bodies: [''],
      markSeen: false,
      struct: true,
    };

    let messages;
    try {
      messages = await withTimeout(
        conn.search(searchCriteria, fetchOptions),
        IMAP_FETCH_TIMEOUT_MS,
        'search valoraciones'
      );
    } catch (err) {
      handleOperationError(err, 'search valoraciones');
      throw err;
    }
    logger.info(`[imap] ${messages.length} mensaje(s) candidato(s) de valoraciones`);

    const result = [];
    for (const msg of messages) {
      const uid = msg.attributes.uid;
      try {
        const rawPart = msg.parts.find(p => p.which === '');
        if (!rawPart) continue;
        const parsed = await withTimeout(simpleParser(rawPart.body), IMAP_PARSE_TIMEOUT_MS, `simpleParser UID ${uid}`);
        result.push({
          uid,
          subject: parsed.subject || '',
          from: (parsed.from?.value?.[0]?.address || '').toLowerCase(),
          date: parsed.date || null,
          html: parsed.html || parsed.text || '',
        });
      } catch (err) {
        logger.error(`[imap] UID ${uid}: error al parsear mensaje de valoraciones`, err);
      }
    }
    return result;
  });
}

module.exports = {
  getUnreadEmails,
  markMultipleAsRead,
  searchValoracionEmails,
  closeConnection,
  getConnectionState,
  // Exportados para tests sintéticos:
  _internal: { markBroken },
};
