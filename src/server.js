'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { DateTime } = require('luxon');
const config = require('./config');
const { runCycle } = require('./leadProcessor');
const { verifySmtpConnection } = require('./mailer');
const { retryPendingAssignments, cargarEnumsSeguimiento } = require('./leadAssigner');
const pendingAssignments = require('./pendingAssignments');
const { runWeeklyReport } = require('./valoracionesReport');
const { checkAndUploadNextMonthPlantilla } = require('./guardiasPlantilla');
const { closeConnection: closeImapConnection, getConnectionState: getImapConnectionState } = require('./imapClient');
const logger = require('./logger');

// Verifica que config.dataDir exista y sea escribible (pendientes de
// asignación y contador de guardia se persisten ahí). Si DATA_DIR apunta a un
// Volume de Railway mal montado o sin permisos, es mejor fallar ruidosamente
// al arrancar que perder pendientes en silencio ciclo tras ciclo.
function checkDataDirWritable() {
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const probePath = path.join(config.dataDir, '.write-test');
    fs.writeFileSync(probePath, '');
    fs.unlinkSync(probePath);
    return true;
  } catch (err) {
    logger.error(
      `DATA_DIR "${config.dataDir}" no es escribible (${err.message}). ` +
      `Los pendientes de asignación y el contador de guardia NO se podrán persistir.`
    );
    return false;
  }
}

// ──────────────────────────────────────────────────────────────
// Health-check HTTP (útil para monitorización)
// ──────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT || '3000', 10);

let lastCycleStats = null;
let lastCycleTime = null;
let cycleCount = 0;
let isRunning = false;
let currentCycleToken = null;
let isReportRunning = false;
let cycleIntervalId = null;

// ──────────────────────────────────────────────────────────────
// Lock cross-proceso del scheduler: durante un redeploy en Railway puede
// haber una ventana en la que el contenedor saliente sigue vivo (a mitad de
// un runCycle) mientras el entrante ya arrancó — isRunning por sí solo no
// sirve aquí porque es una variable en memoria local a cada proceso. Este
// fichero en DATA_DIR (compartido si hay un Volume montado) funciona como
// heartbeat: cada intento de ciclo escribe pid+hora, y el arranque de un
// proceso nuevo se asoma a ese heartbeat antes de lanzar su primer ciclo.
// ──────────────────────────────────────────────────────────────
const SCHEDULER_LOCK_FILE = path.join(config.dataDir, 'scheduler.lock');
const SCHEDULER_LOCK_STALE_MS = Math.max(3 * 60 * 1000, config.pollIntervalMs * 3);
const SCHEDULER_LOCK_STARTUP_GRACE_MS = Math.min(config.pollIntervalMs, 15000);

function readSchedulerLock() {
  try {
    return JSON.parse(fs.readFileSync(SCHEDULER_LOCK_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeSchedulerLock() {
  try {
    fs.mkdirSync(path.dirname(SCHEDULER_LOCK_FILE), { recursive: true });
    fs.writeFileSync(SCHEDULER_LOCK_FILE, JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString() }));
  } catch (err) {
    logger.warn(`[scheduler] No se pudo escribir el lock (${SCHEDULER_LOCK_FILE}): ${err.message}`);
  }
}

function removeSchedulerLock() {
  try {
    fs.unlinkSync(SCHEDULER_LOCK_FILE);
  } catch {
    // Sin fichero que borrar o sin permisos — no bloqueante.
  }
}

// Si al arrancar detectamos un heartbeat reciente de OTRO proceso, esperamos
// un margen corto (no indefinido: si el heartbeat quedó huérfano por un
// crash, no queremos bloquear el arranque para siempre) antes del primer
// ciclo, para reducir el riesgo de procesar el mismo email dos veces.
async function waitForStaleSchedulerLock() {
  const lock = readSchedulerLock();
  if (!lock || lock.pid === process.pid) return;
  const age = Date.now() - Date.parse(lock.updatedAt || '');
  if (Number.isNaN(age) || age >= SCHEDULER_LOCK_STALE_MS) return;
  logger.warn(
    `[scheduler] Lock activo de otro proceso (pid=${lock.pid}, actualizado hace ${Math.round(age / 1000)}s) ` +
    `— probable solape de redeploy. Esperando ${SCHEDULER_LOCK_STARTUP_GRACE_MS / 1000}s antes del primer ciclo.`
  );
  await new Promise(resolve => setTimeout(resolve, SCHEDULER_LOCK_STARTUP_GRACE_MS));
}

const httpServer = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      uptime: process.uptime(),
      lastCycleTime,
      lastCycleStats,
      cycleCount,
      pollIntervalMs: config.pollIntervalMs,
      imap: getImapConnectionState(),
    }));
    return;
  }

  if (req.method === 'POST' && req.url === '/cycle') {
    if (isRunning) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'cycle_in_progress' }));
      return;
    }
    // Forzar un ciclo inmediato (útil para pruebas)
    runCycle()
      .then(stats => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ triggered: true, stats }));
      })
      .catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    return;
  }

  // Trigger manual del informe semanal de valoraciones, sin esperar al
  // disparo del viernes. Pensado para invocarse desde dentro del contenedor
  // (railway run -- curl …), no expuesto públicamente. La guardia evita que
  // dos invocaciones paralelas generen dos PDFs y dos envíos.
  if (req.method === 'POST' && req.url === '/valoraciones-report') {
    if (isReportRunning) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'report_in_progress' }));
      return;
    }
    isReportRunning = true;
    logger.info('[valoracionesReport] Disparo manual vía POST /valoraciones-report');
    runWeeklyReport()
      .then(result => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ triggered: true, result }));
      })
      .catch(err => {
        logger.error('[valoracionesReport] Error en disparo manual', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      })
      .finally(() => {
        isReportRunning = false;
      });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

// ──────────────────────────────────────────────────────────────
// Bucle de polling
// ──────────────────────────────────────────────────────────────

// Watchdog: si un runCycle excede este tiempo, asumimos que está colgado en
// un await externo (IMAP/CRM/SMTP) que nunca resolverá y liberamos el flag
// isRunning para que el siguiente tick pueda arrancar. La promesa colgada
// sigue viva en background; el rejected log nos lo señaliza.
const CYCLE_WATCHDOG_MS = 5 * 60 * 1000;

async function scheduledCycle() {
  if (isRunning) {
    logger.warn('El ciclo anterior aún está en ejecución, omitiendo este tick');
    return;
  }
  isRunning = true;
  writeSchedulerLock();

  // Token único para asociar el watchdog a este ciclo: si el ciclo termina
  // limpiamente, marcamos el token como "settled" para que el watchdog
  // (cuando dispare) no resetee isRunning de un ciclo NUEVO que ya empezó.
  const cycleToken = Symbol('cycle');
  let settled = false;
  const watchdogId = setTimeout(() => {
    if (settled) return;
    logger.error(
      `[watchdog] runCycle excede ${CYCLE_WATCHDOG_MS / 1000}s sin terminar — ` +
      `forzando isRunning=false para no bloquear ticks futuros. La promesa colgada ` +
      `seguirá viva en background; revisa el log inmediatamente anterior para localizar la causa.`
    );
    if (currentCycleToken === cycleToken) {
      isRunning = false;
      currentCycleToken = null;
    }
  }, CYCLE_WATCHDOG_MS);
  currentCycleToken = cycleToken;

  try {
    lastCycleStats = await runCycle();
    lastCycleTime = new Date().toISOString();
    cycleCount++;
  } catch (err) {
    logger.error('Error inesperado en el ciclo programado', err);
  } finally {
    settled = true;
    clearTimeout(watchdogId);
    // Solo liberamos isRunning si el watchdog no lo ha hecho ya (en cuyo
    // caso un ciclo nuevo podría estar corriendo y no debemos pisarlo).
    if (currentCycleToken === cycleToken) {
      isRunning = false;
      currentCycleToken = null;
    }
  }
}

// ──────────────────────────────────────────────────────────────
// Arranque
// ──────────────────────────────────────────────────────────────

async function start() {
  logger.info('════════════════════════════════════════');
  logger.info('  Inmobiliaria Lead Bot arrancando...');
  logger.info(`  Buzón: ${config.imap.user} (${config.mailbox.folder})`);
  logger.info(`  Intervalo: ${config.pollIntervalMs / 1000}s`);
  logger.info(`  Agente: ${config.agent.name} (${config.agent.agency})`);
  logger.info('════════════════════════════════════════');

  const dataDirWritable = checkDataDirWritable();
  const pendingCount = pendingAssignments.load().length;
  logger.info(
    `DATA_DIR: ${config.dataDir} (${pendingCount} pendiente(s) cargado(s)${dataDirWritable ? '' : ' — NO ESCRIBIBLE'})`
  );

  if (config.simulationMode) {
    logger.info('');
    logger.info('  *** SIMULATION_MODE = true ***');
    logger.info('  - Emails: NO se envian — se loguean con prefijo [SIMULACION]');
    logger.info('  - IMAP:   correos NO se marcan como leidos en el buzon');
    logger.info('  - CRM:    INMOVILLA_DRY_RUN=true forzado (ningun write real)');
    logger.info('  Para pasar a produccion: SIMULATION_MODE=false en Railway');
    logger.info('');
  } else {
    logger.info('  Modo: PRODUCCION (SIMULATION_MODE=false)');
    // SIMULATION_MODE e INMOVILLA_DRY_RUN son ejes independientes (a
    // diferencia del sentido inverso: SIMULATION_MODE=true SÍ fuerza
    // dryRun=true — ver config.js). Si alguien pasa a producción real sin
    // saber que además hay que tocar INMOVILLA_DRY_RUN, los emails a
    // clientes/agentes se redirigirán a TEST_REDIRECT_EMAIL (o se omitirán
    // si no está configurado — ver isTestRedirectMode en mailer.js) y el
    // CRM seguirá en dry-run sin escribir nada real, de forma silenciosa.
    if (config.inmovilla.dryRun) {
      logger.warn('');
      logger.warn('  ⚠️  ATENCION: SIMULATION_MODE esta desactivado pero INMOVILLA_DRY_RUN sigue en true (o no definida).');
      logger.warn('  Los emails reales a clientes/agentes se redirigiran a TEST_REDIRECT_EMAIL (o se omitiran si no');
      logger.warn('  esta configurado), y el CRM no escribira nada real. Si esto no es intencional, cambia');
      logger.warn('  INMOVILLA_DRY_RUN=false en Railway.');
      logger.warn('');
    }
  }

  if (config.inmovilla.realWriteWhitelist.length) {
    logger.info(
      `  [CRM] Bypass de dry-run activo (CRM_REAL_WRITE_WHITELIST) para: ${config.inmovilla.realWriteWhitelist.join(', ')}`
    );
  }

  // Verificar SMTP antes de arrancar (no bloqueante: si falla, se loguea y continúa)
  if (!config.simulationMode) {
    try {
      await verifySmtpConnection();
    } catch (err) {
      logger.warn('Fallo en la verificación SMTP. Revisa las credenciales. El bot continuará arrancando.', err);
    }
  } else {
    logger.info('[SIMULACION] Verificacion SMTP omitida (no se enviaran emails reales)');
  }

  // El servidor HTTP arranca ANTES del primer ciclo para que Railway pueda
  // alcanzar /health desde el primer segundo. Si el servidor arrancara después
  // del ciclo inicial (que puede tardar 60-120s procesando un backlog de emails),
  // Railway asumiría que el contenedor no responde y lo reiniciaría, borrando
  // data/ (filesystem efímero) y causando reprocesado de todos los emails.
  await new Promise((resolve, reject) => {
    httpServer.listen(PORT, resolve);
    httpServer.once('error', reject);
  });
  logger.info(`Health-check disponible en http://localhost:${PORT}/health`);
  logger.info(`Trigger manual: POST http://localhost:${PORT}/cycle`);

  // Cargar tipos de seguimiento del CRM una vez al arrancar (rate limit: 2 req/min)
  await cargarEnumsSeguimiento();

  // Antes del primer ciclo: si otro proceso dejó un heartbeat reciente
  // (solape de redeploy), esperamos un margen corto — ver waitForStaleSchedulerLock.
  await waitForStaleSchedulerLock();

  // Primer ciclo inmediato al arrancar
  await scheduledCycle();

  // Polling periódico
  cycleIntervalId = setInterval(scheduledCycle, config.pollIntervalMs);

  // Reintentos de asignación cada minuto (Caso 6 espera a que el cliente
  // aparezca en el CRM, por eso se reintenta de forma frecuente).
  const RETRY_INTERVAL_MS = 60 * 1000;
  setInterval(() => {
    retryPendingAssignments().catch(err =>
      logger.error('Error en retryPendingAssignments', err)
    );
  }, RETRY_INTERVAL_MS);

  // Informe semanal de valoraciones — viernes 09:00 Europe/Madrid
  scheduleWeeklyValoracionesReport();

  // Plantilla de guardias del mes siguiente — día 25 de cada mes a las 09:00
  const MAX_TIMEOUT_MS = 20 * 24 * 60 * 60 * 1000; // 20 días — límite seguro

  const scheduleNextPlantilla = () => {
    const now = DateTime.now().setZone('Europe/Madrid');
    let next = now.set({ day: 25, hour: 9, minute: 0, second: 0, millisecond: 0 });
    if (next <= now) next = next.plus({ months: 1 });
    const msUntil = next.toMillis() - now.toMillis();

    if (msUntil > MAX_TIMEOUT_MS) {
      // Demasiado lejos para un solo setTimeout — recomprobar en 20 días
      logger.info(
        `[guardiasPlantilla] Próxima plantilla el ${next.toFormat('dd/MM/yyyy')} ` +
        `— recomprobando en 20 días (evitando overflow de setTimeout)`
      );
      setTimeout(scheduleNextPlantilla, MAX_TIMEOUT_MS);
      return;
    }

    logger.info(
      `[guardiasPlantilla] Plantilla programada para ` +
      `${next.toFormat('dd/MM/yyyy HH:mm')} (en ${Math.round(msUntil / 60000)} min)`
    );
    setTimeout(async () => {
      await checkAndUploadNextMonthPlantilla();
      scheduleNextPlantilla();
    }, msUntil);
  };
  scheduleNextPlantilla();
}

// ──────────────────────────────────────────────────────────────
// Programador del informe semanal de valoraciones
// ──────────────────────────────────────────────────────────────

const MADRID_TZ = 'Europe/Madrid';
const FRIDAY = 5; // luxon: monday=1 … sunday=7

function msUntilNextFriday9am(from = DateTime.now().setZone(MADRID_TZ)) {
  let next = from.set({ hour: 9, minute: 0, second: 0, millisecond: 0 });
  let daysAhead = (FRIDAY - next.weekday + 7) % 7;
  if (daysAhead === 0 && from >= next) {
    daysAhead = 7;
  }
  next = next.plus({ days: daysAhead });
  return { ms: next.toMillis() - from.toMillis(), at: next };
}

function scheduleWeeklyValoracionesReport() {
  const { ms, at } = msUntilNextFriday9am();
  logger.info(
    `Informe semanal valoraciones programado para ${at.toISO()} (Europe/Madrid: ${at.setZone(MADRID_TZ).toFormat('yyyy-LL-dd HH:mm ZZZZ')}) — en ${Math.round(ms / 60000)} min`
  );
  setTimeout(async () => {
    try {
      const result = await runWeeklyReport();
      logger.info(
        `Informe semanal valoraciones ejecutado | enviado: ${result.sent} | entradas: ${result.count}`
      );
    } catch (err) {
      logger.error('Error generando/enviando informe semanal de valoraciones', err);
    } finally {
      scheduleWeeklyValoracionesReport();
    }
  }, ms);
}

// ──────────────────────────────────────────────────────────────
// Manejo de señales de cierre
// ──────────────────────────────────────────────────────────────

// Cierre ordenado: cancela el polling YA (para no arrancar ningún ciclo
// nuevo), espera con tope a que un ciclo en curso termine (si Railway envía
// SIGTERM a mitad de un runCycle y cortamos en seco, el contenedor entrante
// puede leer el mismo email UNSEEN y procesarlo por segunda vez), y solo
// entonces cierra IMAP/HTTP. Si lo omitimos, además la conexión IMAP queda
// zombi del lado de Gmail durante hasta 2h (TCP keepalive) y consume cupo.
const SHUTDOWN_CYCLE_WAIT_MS = 20 * 1000;

async function gracefulShutdown(signal) {
  logger.info(`Señal ${signal} recibida. Iniciando cierre ordenado...`);

  if (cycleIntervalId) {
    clearInterval(cycleIntervalId);
    cycleIntervalId = null;
    logger.info('[scheduler] Polling periódico cancelado.');
  }

  if (isRunning) {
    logger.info(`[scheduler] Esperando a que el ciclo en curso termine (tope ${SHUTDOWN_CYCLE_WAIT_MS / 1000}s)...`);
    const waitStart = Date.now();
    while (isRunning && Date.now() - waitStart < SHUTDOWN_CYCLE_WAIT_MS) {
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (isRunning) {
      logger.warn('[scheduler] El ciclo en curso no terminó a tiempo — cerrando igualmente.');
    } else {
      logger.info('[scheduler] Ciclo en curso terminado.');
    }
  }

  removeSchedulerLock();

  try {
    await closeImapConnection();
    logger.info('Conexión IMAP cerrada.');
  } catch (err) {
    logger.warn(`Error cerrando IMAP en shutdown: ${err && err.message || err}`);
  }
  httpServer.close(() => {
    logger.info('Servidor HTTP cerrado. Hasta luego.');
    process.exit(0);
  });
  // Salvavidas: si httpServer.close se cuelga (conexiones residuales),
  // forzar exit pasados 5s.
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error('Promesa rechazada sin manejar', reason instanceof Error ? reason : new Error(String(reason)));
});

start();
