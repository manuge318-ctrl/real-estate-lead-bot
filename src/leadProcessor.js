'use strict';

const { getUnreadEmails, markAsRead, markMultipleAsRead } = require('./imapClient');
const {
  parseLeadEmail,
  stripHtml,
  isAutoDiscardedSender,
  isSystemNoiseSubject,
  hasGenericLeadKeyword,
  parseGenericLead,
  looksLikeNick,
  findNameCandidateInBody,
  isRealEstateAgencyWebDirectoLead,
  parseRealEstateAgencyWebDirectoLead,
} = require('./emailParser');
const {
  generateLeadResponse,
  buildResponseSubject,
  isGenericRealEstateLead,
  classifySecondMessage,
  generateAcknowledgmentResponse,
  mentionsSpecificProperty,
  isPersonName,
} = require('./anthropicClient');
const {
  sendLeadResponse,
  sendAgentNotification,
  sendOfficeAdminUpdate,
  forwardOriginalEmail,
  resolveValoracionesRecipients,
  startMonitorCapture,
  stopMonitorCapture,
  sendMonitorSummary,
} = require('./mailer');
const { hasBeenAnswered, markAnswered, getAnsweredAt } = require('./responseTracker');
const processedUidsStore = require('./processedUidsStore');
const simulationStore = require('./simulationStore');
const { isDiscarded, markDiscarded } = require('./discardedGenericos');
const {
  asignarLead,
  obtenerComercialPropiedad,
  determinarAgenteFinal,
  registrarLeadEnCRM,
  onPendingResolution,
  getAgentSignature,
  getDirectoraSignature,
  KEYCOMERCIAL_EMAILS,
  nameForKeycomercial,
  clienteSolicitaContacto,
  DIRECTORA_REFS,
} = require('./leadAssigner');
const config = require('./config');
const logger = require('./logger');

const ALLOWED_SENDERS = [
  ...config.allowedSenders,
  // Portales conocidos cuyo parser dedicado vive en emailParser.js. Se
  // hardcodean junto a los del .env para que el conocimiento del portal y
  // su parser queden en el código (mismo patrón que Inmovilla/Idealista/
  // Fotocasa, que tampoco están todos en .env).
  'contactos@spainhouses.net',
  // Idealista envía los mensajes de "oficina online" (chat del perfil
  // profesional, sin inmueble asociado) directamente desde este remitente,
  // sin pasar por el relay de Inmovilla. Sin incluirlo aquí, caerían en
  // processDirectoLead() y se les asignaría reply@idealista.com como email
  // del cliente (el From genérico de Idealista, no el cliente real) — ver
  // detección dedicada platform==='idealista_chat' en emailParser.js.
  'reply@idealista.com',
];
if (config.testMode) ALLOWED_SENDERS.push('manuelge31824@gmail.com');

// ──────────────────────────────────────────────────────────────
// Dedup sincronizado: en SIMULATION_MODE, cada processedUidsStore.add()
// también escribe el Message-ID actual en simulationStore (persistente
// entre reinicios). Así, si el proceso muere a mitad de un ciclo tras
// haber llamado processedUidsStore.add(), el Message-ID ya está en disco
// y el siguiente arranque no reprocesa ese correo.
// _simCurrentMessageId se fija al inicio de processMessage y es seguro
// porque los mensajes se procesan secuencialmente en runCycle.
// ──────────────────────────────────────────────────────────────
// Clave activa de dedup para el mensaje que se está procesando ahora.
// Preferimos el Message-ID del header RFC 5322 (globalmente único y estable
// entre reinicios); si el email viene sin ese header (emailer mal configurado),
// usamos message.id = String(uid) como fallback. La clave es SIEMPRE no-null.
let _simCurrentMessageId = null;
{
  const _origAdd = processedUidsStore.add.bind(processedUidsStore);
  processedUidsStore.add = (uid) => {
    _origAdd(uid);
    if (config.simulationMode && _simCurrentMessageId) {
      logger.info(`  [SIMULACION] dedup-sync: guardando clave=${_simCurrentMessageId} (UID ${uid})`);
      simulationStore.add(_simCurrentMessageId);
    }
  };
}

const VALORACIONES_SENDER = 'noreply@idealista.com';
const VALORACIONES_SUBJECT_RE = /nuevas?\s+valoraci[oó]n/i;

function isValoracionEmail(message) {
  const sender = (message.from?.emailAddress?.address || '').toLowerCase();
  if (sender !== VALORACIONES_SENDER) return false;
  return VALORACIONES_SUBJECT_RE.test(message.subject || '');
}

// Tiempo máximo que esperamos a asignarLead antes de pasar al siguiente email.
// Si tarda más, la asignación CRM sigue corriendo en background y el batch
// continúa para no bloquearse por un PUT lento al CRM o una guardia.
const ASIGNAR_TIMEOUT_MS = 3000;

/**
 * Reintenta `fn` hasta `attempts` veces (con espera fija `delayMs` entre
 * intentos) antes de propagar el último error. Pensado para pasos "baratos
 * de repetir" (p. ej. un envío SMTP) que siguen a uno "caro" (p. ej. una
 * llamada a Anthropic) cuyo resultado ya tenemos y no queremos recalcular.
 */
async function withRetries(fn, { attempts = 3, delayMs = 2000, label = 'operación' } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts) {
        logger.warn(`  [processor] Intento ${i}/${attempts} fallido en ${label}: ${err.message}. Reintentando...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastErr;
}

/**
 * Espera a asignarLead hasta ASIGNAR_TIMEOUT_MS; si tarda más, continúa
 * sin bloquear. Los errores se loguean tanto si llegan dentro del timeout
 * como si llegan después.
 */
async function asignarLeadConTimeout(lead, opts, logPrefix = '[processor]') {
  const asignacion = asignarLead(lead, { ...opts, logPrefix: opts.logPrefix || logPrefix }).catch(err => {
    logger.error(`${logPrefix} Error inesperado en asignarLead`, err);
    return { accion: 'error', error: err.message };
  });

  let timeoutId;
  const timeout = new Promise(resolve => {
    timeoutId = setTimeout(() => resolve({ __timeout: true }), ASIGNAR_TIMEOUT_MS);
  });

  const result = await Promise.race([asignacion, timeout]);
  clearTimeout(timeoutId);

  if (result && result.__timeout) {
    logger.warn(
      `${logPrefix} asignarLead tardó >${ASIGNAR_TIMEOUT_MS}ms — continuando sin bloquear el batch ` +
      `(la asignación sigue en background para ${lead.email || lead.name || 'lead'})`
    );
  }
  return result;
}

/**
 * Lanza registrarLeadEnCRM y devuelve tanto la promesa (que el caller sigue
 * gestionando igual que antes: awaited en modo monitor, fire-and-forget en
 * producción) como una referencia mutable que queda rellena en cuanto la
 * promesa resuelve. Por qué: cuando ya localizó/creó el cliente aquí, se lo
 * pasamos a asignarLead (ver uso más abajo) para que no repita la misma
 * búsqueda por su cuenta — evitando una carrera contra sí mismo. Si para
 * cuando se necesita (tras generar y enviar la respuesta al cliente, unos
 * segundos después) todavía no ha resuelto, `ref.current` sigue en null y
 * asignarLead cae a su búsqueda propia como hasta ahora — no se añade ninguna
 * espera nueva.
 */
function registrarLeadEnCRMTracked(lead, finalKc, opts) {
  const ref = { current: null };
  const promise = registrarLeadEnCRM(lead, finalKc, opts)
    .then(result => { ref.current = result; return result; })
    .catch(err => { ref.current = null; throw err; });
  return { promise, ref };
}

// ──────────────────────────────────────────────────────────────
// Resumen de monitorización (MONITOR_EMAIL): cada lead procesado por completo
// (nuevo o contacto repetido) envía un email REAL con un resumen legible de
// lo que el bot hizo (o habría hecho, en SIMULATION_MODE). Se activa solo
// cuando MONITOR_EMAIL está configurado, independientemente de
// SIMULATION_MODE — útil también en los primeros días de producción real,
// mientras se sigue de cerca cada lead además de las notificaciones reales
// normales. El propio resumen (subject, sección CRM) refleja qué modo estaba
// activo — ver sendMonitorSummaryForLead.
// ──────────────────────────────────────────────────────────────
const MONITOR_ENABLED = config.monitorEmails.length > 0;

// Para leads de plataforma Inmovilla, asignarLead() busca el cliente y lo
// reasigna (PUT /clientes/) pero, si el cliente todavía no existe (el bot
// casi siempre gana la carrera a Inmovilla), lo encola para reintento — ver
// retryPendingAssignments() en leadAssigner.js. En vez de esperar un margen
// fijo, el resumen de MONITOR_EMAIL para estos leads se suscribe al momento
// exacto en que ese pendiente se resuelve (onPendingResolution) y se envía
// entonces — ni antes ni con un temporizador arbitrario.

function formatElapsedMinutes(ms) {
  if (ms == null) return null;
  const minutes = ms / 60000;
  return minutes < 1 ? '<1 min' : `${Math.round(minutes)} min`;
}

/**
 * Describe en una línea cómo se resolvió el agente comercial a partir del
 * resultado de asignarLead (caso 1-6, vía guardia Excel, etc.), incluyendo
 * los estados sintéticos que genera el resumen diferido de leads de
 * Inmovilla (ver dispatchMonitorSummary/onPendingResolution): reasignado tras
 * espera en cola (con el tiempo que tardó Inmovilla en crear el contacto) o
 * desistido tras agotar el tope de reintento.
 */
function describeAsignacion(asignacion) {
  if (!asignacion) return 'No disponible';
  if (asignacion.__timeout) {
    return (
      'Resolución en curso en segundo plano (tardó más de 3s) — probablemente ya se completó; ' +
      'revisa los logs o el CRM para confirmar el resultado final.'
    );
  }
  if (asignacion.gaveUp) {
    return (
      `Cliente NO creado por Inmovilla tras ${formatElapsedMinutes(asignacion.elapsedMs) || 'el tope de reintento'} ` +
      `— revisar manualmente`
    );
  }
  if (asignacion.accion === 'error') return `Error durante la asignación: ${asignacion.error || '—'}`;
  if (asignacion.razon === 'cliente_no_encontrado_pendiente') {
    return 'Cliente no encontrado en el CRM — guardado en pendientes para reintento';
  }
  if (asignacion.via === 'guardia' || asignacion.accion === 'dry_run_guardia') {
    return `Guardia del Excel del día → ${asignacion.comercial || '—'} (keycomercial=${asignacion.keycomercial ?? '—'})`;
  }
  const kc = asignacion.keyagente ?? asignacion.keycomercial ?? '—';
  const casoLabels = {
    1: `Caso 1 (contacto de Office Admin o sin comercial) → agente del inmueble, kc=${kc}`,
    2: `Caso 2 (sin etiqueta útil) → agente del inmueble, kc=${kc}`,
    3: `Caso 3 (etiqueta Comprador/Arrendatario) → mantiene comercial actual, kc=${kc}`,
    4: `Caso 4 (etiqueta Vendedor) → mantiene comercial actual, kc=${kc}`,
    5: `Caso 5 (propiedad de la directora) → notificación a dirección`,
    6: `Caso 6 (sin referencia de propiedad) → comercial actual o guardia, kc=${kc}`,
  };
  const base = asignacion.caso != null ? (casoLabels[asignacion.caso] || `Caso ${asignacion.caso}`) : (asignacion.razon || asignacion.accion || '—');
  if (asignacion.inmovillaElapsedMs != null) {
    return `${base} (Inmovilla tardó ${formatElapsedMinutes(asignacion.inmovillaElapsedMs)} en crear el contacto)`;
  }
  return base;
}

function findCapture(captures, canal) {
  return captures.filter(c => c.canal === canal);
}

function formatCaptureBlock(captures, canal, { includeTo = false, timedOut = false } = {}) {
  const matches = findCapture(captures, canal);
  if (!matches.length) {
    return timedOut
      ? '(pendiente de confirmar — puede haberse enviado en segundo plano tras este resumen, revisa logs)'
      : '(no se envió)';
  }
  return matches
    .map(c => {
      const to = includeTo ? `Para: ${c.to}\n` : '';
      return `${to}Asunto: ${c.subject}\n\n${c.bodyText.trim()}`;
    })
    .join('\n\n---\n\n');
}

/**
 * Construye y envía el resumen legible de un lead procesado, tanto en
 * SIMULATION_MODE (captures = envíos simulados) como en producción real
 * (captures = envíos reales, ver captureForMonitor en mailer.js). Nunca
 * lanza: cualquier error se loguea y se descarta, para no afectar al flujo
 * principal de procesamiento del lead.
 *
 * @param {Object} lead
 * @param {Object} opts
 * @param {Array}  opts.captures    Envíos capturados (mailer.js) — simulados o reales según el modo
 * @param {Object|null} opts.crm    Resultado de registrarLeadEnCRM, o null
 * @param {number|null} opts.finalKc  keycomercial resuelto para la firma
 * @param {Object|null} opts.signature Firma usada en la respuesta al cliente
 * @param {Object|null} opts.asignacion Resultado de asignarLeadConTimeout
 * @param {string} [opts.repeatedLabel] Si es contacto repetido, etiqueta del caso
 */
async function sendMonitorSummaryForLead(lead, opts) {
  const { captures, crm, finalKc, signature, asignacion, repeatedLabel } = opts;
  const refLabel = lead.propertyRef || '—';
  // El tag refleja el modo real bajo el que se procesó ESTE lead, para que
  // el resumen nunca sugiera (en producción real) que algo fue simulado, ni
  // al revés.
  const modeTag = config.simulationMode ? '[SIMULACIÓN]' : '[PRODUCCIÓN]';
  const subject = `${modeTag} Lead: ${lead.name || 'Sin nombre'} — Ref ${refLabel}`;

  const lines = [];
  lines.push(repeatedLabel ? `*** CONTACTO REPETIDO — ${repeatedLabel} ***` : '*** Lead nuevo ***');

  lines.push('', '— DATOS DEL LEAD —');
  lines.push(`Nombre:     ${lead.name || '—'}`);
  lines.push(`Email:      ${lead.email || '—'}`);
  lines.push(`Teléfono:   ${lead.phone || '—'}`);
  lines.push(`Referencia: ${refLabel}`);
  lines.push(`Plataforma: ${lead.platform || '—'}`);

  lines.push('', '— MENSAJE ORIGINAL DEL CLIENTE —');
  lines.push(lead.message ? String(lead.message).trim() : '(sin mensaje)');

  lines.push('', '— AGENTE RESUELTO —');
  if (signature && finalKc) {
    lines.push(`Nombre:       ${signature.name || '—'}`);
    lines.push(`Keycomercial: ${finalKc}`);
  } else {
    lines.push('No se pudo determinar un agente — se usó la firma por defecto.');
  }
  if (asignacion !== undefined) {
    lines.push(`Resolución:   ${describeAsignacion(asignacion)}`);
  } else if (lead.propertyRef) {
    lines.push('Resolución:   Por referencia de propiedad (agente del inmueble)');
  } else {
    lines.push('Resolución:   Sin referencia de propiedad');
  }

  lines.push('', '— RESPUESTA AL CLIENTE —');
  lines.push(formatCaptureBlock(captures, 'respuesta al cliente'));

  const asignacionTimedOut = !!asignacion?.__timeout;

  lines.push('', '— NOTIFICACIÓN AL AGENTE —');
  lines.push(formatCaptureBlock(captures, 'notificacion al agente', { includeTo: true, timedOut: asignacionTimedOut }));

  lines.push('', '— AVISO A OFFICE ADMIN —');
  const officeAdminMatches = findCapture(captures, 'aviso a Office Admin');
  if (officeAdminMatches.length) {
    lines.push(formatCaptureBlock(captures, 'aviso a Office Admin'));
  } else {
    lines.push(
      asignacionTimedOut
        ? '(pendiente de confirmar — puede haberse enviado en segundo plano tras este resumen, revisa logs)'
        : '(no aplica)'
    );
  }

  // El header refleja config.inmovilla.dryRun (no config.simulationMode):
  // SIMULATION_MODE=true fuerza dryRun=true, pero en producción real
  // (SIMULATION_MODE=false) dryRun puede seguir activo si INMOVILLA_DRY_RUN
  // no se ha puesto a "false" explícitamente todavía (fase transicional).
  // El bloque "BYPASS DE DRY-RUN" de más abajo solo puede aparecer cuando
  // dryRun es true (ver bypassApplied en leadAssigner.registrarLeadEnCRM) —
  // con dryRun=false ya no haría falta ningún bypass y, en efecto, nunca
  // se muestra: no necesita gating adicional aquí.
  lines.push('', `— CRM INMOVILLA${config.inmovilla.dryRun ? ' (dry-run)' : ' (real)'} —`);
  if (!crm) {
    lines.push('No aplica (contacto repetido: no se vuelve a registrar en el CRM).');
  } else if (crm.pendingCrm) {
    lines.push(
      'No aplica: Inmovilla crea el cliente y la demanda automáticamente para este lead, y genera su propio ' +
      'seguimiento de auditoría por cada acción (incl. cambio de comercial). El bot solo reasigna el ' +
      'comercial si hace falta — ver "Resolución" en Agente resuelto.'
    );
  } else {
    lines.push(`Cliente: ${crm.clienteNuevo ? 'NUEVO' : 'EXISTENTE'}${crm.cod_cli ? ` (cod_cli=${crm.cod_cli})` : ''}`);
    if (crm.clienteBody) lines.push(`  Datos: ${JSON.stringify(crm.clienteBody)}`);
    lines.push(`Seguimiento: ${crm.seguimientoBody ? JSON.stringify(crm.seguimientoBody) : '(no se creó)'}`);
    if (crm.bypassApplied) {
      const codseg = crm.seguimiento?.cod_seg ?? crm.seguimiento?.id ?? crm.seguimiento?.codseg ?? null;
      lines.push(
        '',
        '*** BYPASS DE DRY-RUN ACTIVO (CRM_REAL_WRITE_WHITELIST) — escritura REAL ejecutada ***',
        `cod_cli real: ${crm.cod_cli ?? '—'}`,
        `codseg real:  ${codseg ?? '—'}`
      );
    }
  }

  if (asignacion?.bypassApplied) {
    lines.push(
      '',
      '*** BYPASS DE DRY-RUN ACTIVO (CRM_REAL_WRITE_WHITELIST) — reasignación PUT real ejecutada ***',
      `cod_cli real: ${asignacion.cod_cli ?? '—'}`
    );
  }

  const bodyText = lines.join('\n');

  try {
    await sendMonitorSummary(subject, bodyText);
  } catch (err) {
    logger.error(`[monitor] Error inesperado construyendo/enviando el resumen: ${err.message}`);
  }
}

/**
 * Solo para leads de plataforma Inmovilla que quedaron en cola (cliente aún
 * no existía en el CRM): se suscribe a onPendingResolution para enviar el
 * resumen MONITOR_EMAIL en el instante exacto en que retryPendingAssignments()
 * (leadAssigner.js) resuelve la reasignación o desiste tras el tope de 2h —
 * sin sondear con un temporizador fijo. El registro CRM (`crm`) no necesita
 * refrescarse: para leads de Inmovilla es un valor estático (el bot nunca
 * crea cliente ni seguimiento — ver registrarLeadEnCRM).
 *
 * Nota: tanto la cola de pendientes como estas suscripciones viven en
 * memoria del proceso. Si Railway reinicia el contenedor (filesystem
 * efímero) mientras un lead sigue en cola, la cola Y el resumen en espera se
 * pierden juntos — aceptable de momento, es puramente observacional.
 */
function deferMonitorSummaryUntilResolved(lead, opts) {
  const leadArrivedAt = Date.now();
  onPendingResolution(lead, (outcome) => {
    const elapsedMs = outcome.elapsedMs ?? (Date.now() - leadArrivedAt);
    const asignacion = outcome.gaveUp
      ? { gaveUp: true, elapsedMs }
      : { ...outcome.result, inmovillaElapsedMs: elapsedMs };
    sendMonitorSummaryForLead(lead, { ...opts, asignacion }).catch(err =>
      logger.error(`[monitor] Error enviando resumen diferido (Inmovilla) para ${lead.email}: ${err.message}`)
    );
  });
}

/**
 * Punto único de envío del resumen MONITOR_EMAIL para leads nuevos (no
 * contacto repetido). Para leads de Inmovilla que quedaron en cola (cliente
 * no encontrado en la búsqueda inicial), el envío se difiere hasta que se
 * resuelva — ver deferMonitorSummaryUntilResolved. En cualquier otro caso
 * (cliente ya existía, u otra plataforma) se envía de inmediato, como hasta
 * ahora.
 */
async function dispatchMonitorSummary(lead, opts) {
  if (lead.platform === 'inmovilla' && opts.asignacion?.razon === 'cliente_no_encontrado_pendiente') {
    deferMonitorSummaryUntilResolved(lead, opts);
  } else {
    await sendMonitorSummaryForLead(lead, opts);
  }
}

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

/**
 * Procesa un contacto repetido. Clasifica el mensaje del cliente con Claude:
 *  - 'info'    → acuse de recibo (Anthropic) + aviso NO urgente al agente con
 *                la información que ha aportado.
 *  - 'queja'   → respuesta disculpando la tardanza + aviso URGENTE al agente.
 *  - 'ambiguo' → respuesta neutra (sin disculpa) + aviso indicando que el
 *                cliente escribió sin aportar info. El aviso al agente se
 *                marca como URGENTE solo si han pasado >12h desde el primer
 *                contacto; <12h queda como aviso normal (probable envío
 *                accidental).
 * Si el clasificador falla (timeout/error) cae a 'queja' por seguridad.
 */
async function processContactoRepetido(uid, lead) {
  const classification = await classifySecondMessage(lead.message);
  logger.info(`  [repetido] Clasificación del segundo mensaje: ${classification}`);

  if (classification === 'info') {
    return await processContactoRepetidoInfo(uid, lead);
  }
  if (classification === 'queja') {
    return await processContactoRepetidoQueja(uid, lead);
  }

  // ambiguo: decisión por tiempo desde el primer contacto.
  const firstAtIso = getAnsweredAt(lead.email, lead.propertyRef, lead.messageId);
  const leadDateMs = lead.date ? new Date(lead.date).getTime() : Date.now();
  let elapsedMs = null;
  if (firstAtIso) {
    const t = Date.parse(firstAtIso);
    if (!Number.isNaN(t)) elapsedMs = leadDateMs - t;
  }
  // Sin fecha registrada (datos anteriores al tracking) → conservador: urgente.
  const isUrgent = elapsedMs == null ? true : elapsedMs > TWELVE_HOURS_MS;
  const elapsedLabel = elapsedMs == null
    ? 'desconocido'
    : `${(elapsedMs / (60 * 60 * 1000)).toFixed(1)}h`;
  logger.info(
    `  [repetido/ambiguo] Tiempo desde primer contacto: ${elapsedLabel} → aviso ${isUrgent ? 'URGENTE' : 'normal'}`
  );
  return await processContactoRepetidoSinInfo(uid, lead, { urgent: isUrgent });
}

/**
 * Resuelve el agente comercial del inmueble. Centralizado para evitar
 * duplicación entre las ramas info/queja del contacto repetido.
 */
async function resolveAgentForRepetido(lead, logTag) {
  if (!lead.propertyRef) return null;
  try {
    return await obtenerComercialPropiedad(lead.propertyRef);
  } catch (err) {
    logger.warn(`  ${logTag} Error obteniendo agente para ref ${lead.propertyRef}: ${err.message}`);
    return null;
  }
}

/**
 * Caso A: el cliente aporta información nueva (disponibilidad, aclaraciones).
 * Acuse de recibo generado con Anthropic firmado por el agente del inmueble,
 * y aviso no urgente al agente con el mensaje del cliente citado.
 */
async function processContactoRepetidoInfo(uid, lead) {
  if (MONITOR_ENABLED) startMonitorCapture();

  // 1. Resolver agente del inmueble (necesario para firma y destino del aviso).
  const keyagente = await resolveAgentForRepetido(lead, '[repetido/info]');
  const signature = keyagente ? getAgentSignature(keyagente) : null;

  // 2. Acuse de recibo al cliente (Anthropic). Fallback a plantilla si falla.
  const clientSubject = buildResponseSubject(lead);
  let clientText;
  try {
    clientText = await generateAcknowledgmentResponse(lead, { signature });
  } catch (err) {
    logger.warn(`  [repetido/info] Anthropic falló (${err.message}). Usando plantilla.`);
    clientText =
      `Estimado/a ${lead.name || 'cliente'}, gracias por la información adicional que nos ha enviado. ` +
      `En breve un agente de ${config.agent.agency} se pondrá en contacto con usted para concretar.\n\n` +
      `Un saludo,\n${config.agent.agency}`;
  }

  try {
    await sendLeadResponse(lead, clientSubject, clientText);
  } catch (err) {
    logger.error(`  [repetido/info] Error enviando acuse de recibo a ${lead.email}: ${err.message}`);
    if (MONITOR_ENABLED) stopMonitorCapture();
    return 'skipped';
  }

  // 3. Aviso (NO urgente) al agente del inmueble, con la info citada.
  if (keyagente) {
    const destEmail = KEYCOMERCIAL_EMAILS[keyagente];
    const agentName = nameForKeycomercial(keyagente) || 'compañero/a';
    if (destEmail) {
      const refLabel = lead.propertyRef || '—';
      const quoted = (lead.message || '(sin texto)').trim();
      const subject = `${lead.name || 'Un cliente'} ha añadido información - Ref ${refLabel}`;
      const body =
        `Hola ${agentName}, el cliente ${lead.name || '—'} (${lead.email || '—'}, ${lead.phone || '—'}) ` +
        `ha vuelto a escribir sobre el inmueble ref ${refLabel} para añadir información.\n\n` +
        `Mensaje del cliente:\n` +
        `«${quoted}»\n\n` +
        `Ya recibió un acuse de recibo automático. Cuando puedas, contacta para confirmar lo que pide.\n\n` +
        `— Bot ${config.agent.agency}`;
      try {
        await sendAgentNotification(destEmail, subject, body);
        logger.info(`  [repetido/info] Aviso enviado a kc=${keyagente} (${destEmail})`);
      } catch (err) {
        logger.error(`  [repetido/info] Error notificando al agente kc=${keyagente}: ${err.message}`);
      }
    } else {
      logger.warn(`  [repetido/info] Sin email para keycomercial=${keyagente}, omitiendo aviso.`);
    }
  } else {
    logger.info(`  [repetido/info] Sin agente conocido para ref "${lead.propertyRef || '—'}", omitiendo aviso.`);
  }

  if (MONITOR_ENABLED) {
    const captures = stopMonitorCapture();
    await sendMonitorSummaryForLead(lead, {
      captures,
      crm: null,
      finalKc: keyagente,
      signature,
      repeatedLabel: 'Info añadida por el cliente',
    });
  }

  processedUidsStore.add(uid);
  logger.logLead(lead, 'sent', 'contacto repetido (info) — acuse generado + aviso no urgente');
  return 'sent';
}

/**
 * Caso B: el cliente se queja por tardanza / mensaje ambiguo (fallback).
 * Respuesta breve disculpando la tardanza + aviso URGENTE al agente.
 * (Comportamiento original previo a la clasificación.)
 */
async function processContactoRepetidoQueja(uid, lead) {
  if (MONITOR_ENABLED) startMonitorCapture();

  // 1. Respuesta breve al cliente (plantilla fija, con disculpa).
  const clientText =
    `Estimado/a ${lead.name || 'cliente'}, gracias por su interés y disculpe la tardanza en responder. ` +
    `En breve un agente de ${config.agent.agency} se pondrá en contacto con usted.\n\n` +
    `Un saludo,\n${config.agent.agency}`;
  const clientSubject = buildResponseSubject(lead);

  try {
    await sendLeadResponse(lead, clientSubject, clientText);
  } catch (err) {
    logger.error(`  [repetido/queja] Error enviando respuesta breve a ${lead.email}: ${err.message}`);
    if (MONITOR_ENABLED) stopMonitorCapture();
    return 'skipped';
  }

  // 2. Aviso URGENTE al agente del inmueble.
  const keyagente = await resolveAgentForRepetido(lead, '[repetido/queja]');
  if (keyagente) {
    const destEmail = KEYCOMERCIAL_EMAILS[keyagente];
    const agentName = nameForKeycomercial(keyagente) || 'compañero/a';
    if (destEmail) {
      const refLabel = lead.propertyRef || '—';
      const subject = `⚠️ URGENTE: ${lead.name || 'Un cliente'} ha vuelto a contactar - Ref ${refLabel}`;
      const body =
        `Hola ${agentName}, el cliente ${lead.name || '—'} (${lead.email || '—'}, ${lead.phone || '—'}) ` +
        `ha vuelto a contactar por el inmueble ref ${refLabel}. ` +
        `Ya recibió una respuesta automática anteriormente. Es importante que le contactes cuanto antes.\n\n` +
        `— Bot ${config.agent.agency}`;
      try {
        await sendAgentNotification(destEmail, subject, body);
        logger.info(`  [repetido/queja] Aviso urgente enviado a kc=${keyagente} (${destEmail})`);
      } catch (err) {
        logger.error(`  [repetido/queja] Error notificando al agente kc=${keyagente}: ${err.message}`);
      }
    } else {
      logger.warn(`  [repetido/queja] Sin email para keycomercial=${keyagente}, omitiendo aviso urgente.`);
    }
  } else {
    logger.info(`  [repetido/queja] Sin agente conocido para ref "${lead.propertyRef || '—'}", omitiendo aviso urgente.`);
  }

  if (MONITOR_ENABLED) {
    const captures = stopMonitorCapture();
    await sendMonitorSummaryForLead(lead, {
      captures,
      crm: null,
      finalKc: keyagente,
      signature: keyagente ? getAgentSignature(keyagente) : null,
      repeatedLabel: 'Queja por tardanza',
    });
  }

  processedUidsStore.add(uid);
  logger.logLead(lead, 'sent', 'contacto repetido (queja) — respuesta breve + aviso urgente');
  return 'sent';
}

/**
 * Caso ambiguo: el cliente ha vuelto a escribir pero el mensaje no aporta
 * información ni se queja. Respuesta neutra (sin disculpa) y aviso al agente
 * indicando que ha vuelto a escribir sin aportar info. El aviso se marca como
 * URGENTE si han pasado >12h desde el primer contacto (parámetro `urgent`).
 */
async function processContactoRepetidoSinInfo(uid, lead, { urgent }) {
  const logTag = urgent ? '[repetido/ambiguo/urg]' : '[repetido/ambiguo/normal]';

  if (MONITOR_ENABLED) startMonitorCapture();

  // 1. Resolver agente del inmueble (destino del aviso).
  const keyagente = await resolveAgentForRepetido(lead, logTag);

  // 2. Respuesta neutra al cliente, sin disculpas.
  const clientText =
    `Estimado/a ${lead.name || 'cliente'}, hemos recibido su mensaje. ` +
    `En breve un agente de ${config.agent.agency} se pondrá en contacto con usted.\n\n` +
    `Un saludo,\n${config.agent.agency}`;
  const clientSubject = buildResponseSubject(lead);

  try {
    await sendLeadResponse(lead, clientSubject, clientText);
  } catch (err) {
    logger.error(`  ${logTag} Error enviando respuesta neutra a ${lead.email}: ${err.message}`);
    if (MONITOR_ENABLED) stopMonitorCapture();
    return 'skipped';
  }

  // 3. Aviso al agente del inmueble; urgencia condicional.
  if (keyagente) {
    const destEmail = KEYCOMERCIAL_EMAILS[keyagente];
    const agentName = nameForKeycomercial(keyagente) || 'compañero/a';
    if (destEmail) {
      const refLabel = lead.propertyRef || '—';
      const prefix = urgent ? '⚠️ URGENTE: ' : '';
      const subject = `${prefix}${lead.name || 'Un cliente'} ha vuelto a escribir (sin info nueva) - Ref ${refLabel}`;
      const urgencyLine = urgent
        ? 'Han pasado más de 12h desde la respuesta automática anterior; conviene contactar cuanto antes.'
        : 'Es un contacto reciente (<12h) y sin información nueva; posible envío accidental, sin urgencia.';
      const body =
        `Hola ${agentName}, el cliente ${lead.name || '—'} (${lead.email || '—'}, ${lead.phone || '—'}) ` +
        `ha vuelto a escribir sobre el inmueble ref ${refLabel} pero no ha aportado información adicional.\n\n` +
        `${urgencyLine}\n\n` +
        `— Bot ${config.agent.agency}`;
      try {
        await sendAgentNotification(destEmail, subject, body);
        logger.info(`  ${logTag} Aviso ${urgent ? 'urgente' : 'normal'} enviado a kc=${keyagente} (${destEmail})`);
      } catch (err) {
        logger.error(`  ${logTag} Error notificando al agente kc=${keyagente}: ${err.message}`);
      }
    } else {
      logger.warn(`  ${logTag} Sin email para keycomercial=${keyagente}, omitiendo aviso.`);
    }
  } else {
    logger.info(`  ${logTag} Sin agente conocido para ref "${lead.propertyRef || '—'}", omitiendo aviso.`);
  }

  if (MONITOR_ENABLED) {
    const captures = stopMonitorCapture();
    await sendMonitorSummaryForLead(lead, {
      captures,
      crm: null,
      finalKc: keyagente,
      signature: keyagente ? getAgentSignature(keyagente) : null,
      repeatedLabel: `Ambiguo (${urgent ? 'urgente, >12h' : 'normal, <12h'})`,
    });
  }

  processedUidsStore.add(uid);
  logger.logLead(
    lead,
    'sent',
    `contacto repetido (ambiguo/${urgent ? 'urgente' : 'normal'}) — respuesta neutra + aviso sin info`
  );
  return 'sent';
}

/**
 * Procesa una notificación de llamada no atendida (Habitaclia/Fotocasa).
 * El cliente llamó pero no fue atendido. No hay email del cliente.
 * Acción: notificar al agente del inmueble para que devuelva la llamada
 * + aviso a Office Admin para que actualice demandas.
 */
async function processLlamadaNoAtendida(uid, lead) {
  if (!lead.propertyRef) {
    logger.warn(`  [llamada] UID ${uid}: sin referencia, no se puede determinar el agente. Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', 'Llamada sin referencia');
    return 'skipped';
  }

  const dedupKey = `llamada:${lead.phone || 'no-phone'}`;
  if (hasBeenAnswered(dedupKey, lead.propertyRef, lead.messageId)) {
    logger.info(
      `  [llamada] Duplicado: ${lead.phone || '—'} ya notificado sobre ref "${lead.propertyRef}"`
    );
    processedUidsStore.add(uid);
    logger.logLead(lead, 'duplicate', 'Llamada duplicada');
    return 'duplicate';
  }

  let keyagente = null;
  try {
    keyagente = await obtenerComercialPropiedad(lead.propertyRef);
  } catch (err) {
    logger.error(`  [llamada] Error obteniendo agente para ref ${lead.propertyRef}: ${err.message}`);
    return 'skipped';
  }

  if (!keyagente) {
    logger.info(
      `  [llamada] Propiedad ${lead.propertyRef} sin agente (directora). Sin notificación.`
    );
    markAnswered(dedupKey, lead.propertyRef, lead.messageId);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'sent', 'sin agente del inmueble');
    return 'sent';
  }

  const destEmail = KEYCOMERCIAL_EMAILS[keyagente];
  const agentName = nameForKeycomercial(keyagente) || 'compañero/a';

  if (!destEmail) {
    logger.warn(`  [llamada] Sin email para keycomercial=${keyagente}. Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', `sin email para kc=${keyagente}`);
    return 'skipped';
  }

  const refLabel = lead.propertyRef;
  const subject = `📞 Llamada no atendida: ${lead.phone || '—'} - Ref ${refLabel}`;
  const body =
    `Hola ${agentName},\n\n` +
    `Has recibido una llamada no atendida de un posible cliente interesado en el inmueble ref ${refLabel}.\n\n` +
    `  • Teléfono: ${lead.phone || '—'}\n` +
    `  • ${lead.message || 'Llamada no atendida'}\n\n` +
    `Por favor, devuélvele la llamada cuanto antes.\n\n` +
    `— Bot ${config.agent.agency}`;

  try {
    await sendAgentNotification(destEmail, subject, body);
    logger.info(`  [llamada] Notificación enviada a kc=${keyagente} (${destEmail})`);
  } catch (err) {
    logger.error(`  [llamada] Error notificando al agente kc=${keyagente}: ${err.message}`);
    return 'skipped';
  }

  // Aviso a Office Admin para que actualice demandas
  const fullName = nameForKeycomercial(keyagente) || 'el agente asignado';
  await avisarOfficeAdmin(lead, fullName, { logPrefix: '[llamada]' });

  markAnswered(dedupKey, lead.propertyRef, lead.messageId);
  processedUidsStore.add(uid);
  logger.logLead(lead, 'sent', `llamada → ${destEmail}`);
  return 'sent';
}

/**
 * Procesa un email "Respuesta de X sobre tu inmueble" (Inmovilla).
 * No envía respuesta al comprador (no tenemos su email): notifica al agente
 * que lleva el inmueble.
 */
async function processRespuestaLead(uid, lead) {
  if (!lead.propertyRef) {
    logger.warn(`  [respuesta] UID ${uid}: sin referencia, no se puede determinar el agente. Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', 'Respuesta sin referencia');
    return 'skipped';
  }

  // Fallback en cascada: phone > messageId > uid, para que dos
  // respondedores distintos sin teléfono sobre la misma propiedad
  // nunca colisionen en la misma clave de dedupe.
  const dedupKey = `respuesta:${lead.phone || lead.messageId || `uid-${uid}`}`;
  if (hasBeenAnswered(dedupKey, lead.propertyRef, lead.messageId)) {
    logger.info(
      `  [respuesta] Duplicado: ${lead.name} (${lead.phone || '—'}) ya notificado sobre ref "${lead.propertyRef}"`
    );
    processedUidsStore.add(uid);
    logger.logLead(lead, 'duplicate', 'Respuesta duplicada');
    return 'duplicate';
  }

  let keyagente = null;
  try {
    keyagente = await obtenerComercialPropiedad(lead.propertyRef);
  } catch (err) {
    logger.error(`  [respuesta] Error obteniendo agente para ref ${lead.propertyRef}: ${err.message}`);
    return 'skipped'; // se reintenta en el próximo ciclo
  }

  if (!keyagente) {
    logger.info(
      `  [respuesta] Propiedad ${lead.propertyRef} sin agente (directora). Sin notificación.`
    );
    markAnswered(dedupKey, lead.propertyRef, lead.messageId);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'sent', 'sin agente del inmueble');
    return 'sent';
  }

  const destEmail = KEYCOMERCIAL_EMAILS[keyagente];
  if (!destEmail) {
    logger.warn(`  [respuesta] Sin email para keycomercial=${keyagente}. Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', `sin email para kc=${keyagente}`);
    return 'skipped';
  }

  const agentName = nameForKeycomercial(keyagente) || 'compañero/a';
  const msgPreview = lead.message
    ? (lead.message.length > 500 ? lead.message.slice(0, 500) + '…' : lead.message)
    : '';
  const notifSubject = `Nuevo lead: ${lead.name || 'Cliente'} - Ref ${lead.propertyRef}`;
  const bodyLines = [
    `Hola ${agentName},`,
    ``,
    `${lead.name || 'Un cliente'} ha respondido sobre tu inmueble.`,
    ``,
    `Datos del cliente:`,
    `  • Nombre:    ${lead.name || '—'}`,
    `  • Email:     ${lead.email || '—'}`,
    `  • Teléfono:  ${lead.phone || '—'}`,
    `  • Inmueble:  ${lead.propertyRef}`,
  ];
  if (clienteSolicitaContacto(lead.message)) {
    bodyLines.push(``, `**⚠️ El cliente solicita que le llames/contactes**`);
  }
  if (msgPreview) {
    bodyLines.push(``, `Mensaje del cliente:`, msgPreview);
  }
  bodyLines.push(``, `— Bot inmobiliario`);
  const notifBody = bodyLines.join('\n');

  // La redirección a VALORACIONES_TEST_RECIPIENT en modo prueba (TEST_MODE o
  // INMOVILLA_DRY_RUN) se centraliza en mailer.sendAgentNotification, que
  // antepone al cuerpo "[PRUEBA - destinatario real: <agente real>]".
  try {
    const info = await sendAgentNotification(destEmail, notifSubject, notifBody);
    if (info === null) {
      // modo prueba activo pero sin VALORACIONES_TEST_RECIPIENT configurado
      markAnswered(dedupKey, lead.propertyRef, lead.messageId);
      processedUidsStore.add(uid);
      logger.logLead(lead, 'sent', `respuesta omitida (modo prueba sin test recipient)`);
      return 'sent';
    }
    logger.info(`  [respuesta] Notificación enviada para kc=${keyagente} (destinatario real: ${destEmail})`);
  } catch (err) {
    logger.error(`  [respuesta] Error notificando para kc=${keyagente}: ${err.message}`);
    return 'skipped'; // no marcamos respondido, reintenta
  }

  markAnswered(dedupKey, lead.propertyRef, lead.messageId);
  processedUidsStore.add(uid);
  logger.logLead(lead, 'sent', `respuesta → ${destEmail}`);
  return 'sent';
}

/**
 * Procesa un email genérico reenviado a la cuenta del bot (no proviene de un
 * remitente autorizado de portal). Aplica tres capas de filtrado:
 *
 *  1. Lista de remitentes/dominios auto-descartados (sin llamar a Claude).
 *  2. Búsqueda de keywords en asunto/body (sin llamar a Claude).
 *  3. Confirmación con Claude (pregunta SI/NO).
 *
 * Los leads que pasen las 3 capas se procesan como Caso 6 (sin propertyRef).
 */
async function processDirectoLead(uid, message, senderAddress) {
  // Short-circuit: si ya descartamos este email por CAPA 3 en un ciclo
  // anterior, saltamos sin pasar por las capas (no se llama a Claude).
  // El email permanece NO LEÍDO en IMAP a propósito, para que las
  // coordinadoras lo vean.
  const discardKey = message.messageId || (message.id ? `uid:${message.id}` : null);
  if (discardKey && isDiscarded(discardKey)) {
    logger.info(
      `  [processor] UID ${uid} omitido (directo): ya descartado previamente por CAPA 3 ` +
      `(messageId=${discardKey})`
    );
    processedUidsStore.add(uid);
    return 'skipped';
  }

  const subject = message.subject || '';

  // CAPA 1
  if (isAutoDiscardedSender(senderAddress, subject)) {
    logger.info(`  [processor] UID ${uid} omitido: remitente auto-descartado (${senderAddress})`);
    processedUidsStore.add(uid);
    return 'skipped';
  }

  // Excepción de CAPA 1: contacto legítimo del plugin "Contacto desde la
  // Web" de realestateagency.example.com. Llega con el mismo remitente que el propio
  // buzón de la agencia, pero con un asunto reconocible del plugin — el
  // nombre/email real del cliente van embebidos en el cuerpo (parser
  // dedicado). Es un formato conocido y confiable, así que no pasa por
  // CAPA 2 (keywords) ni CAPA 3 (confirmación con Claude).
  if (isRealEstateAgencyWebDirectoLead(senderAddress, subject)) {
    return await processRealEstateAgencyWebDirectoLead(uid, message);
  }

  const rawHtml = message.body?.content || '';
  const bodyText = message.body?.contentType === 'html' ? stripHtml(rawHtml) : rawHtml;

  // CAPA 2
  if (!hasGenericLeadKeyword(subject, bodyText)) {
    logger.info(
      `  [processor] UID ${uid} omitido (directo): sin keywords inmobiliarias en asunto/body ` +
      `(de=${senderAddress}, asunto="${subject.slice(0, 80)}")`
    );
    processedUidsStore.add(uid);
    return 'skipped';
  }

  // CAPA 3: confirmación con Claude
  logger.info(
    `  [processor] UID ${uid} (directo): pasa CAPA 1+2, consultando a Claude ` +
    `(de=${senderAddress}, asunto="${subject.slice(0, 80)}")`
  );
  let confirmed;
  try {
    confirmed = await isGenericRealEstateLead(subject, bodyText);
  } catch (err) {
    logger.error(`  [processor] UID ${uid} (directo): error en CAPA 3 (Claude). Omitiendo.`, err);
    processedUidsStore.add(uid);
    return 'skipped';
  }

  if (!confirmed) {
    logger.info(
      `  [processor] UID ${uid} descartado (directo): Claude responde NO ` +
      `(de=${senderAddress}, asunto="${subject.slice(0, 80)}")`
    );
    if (discardKey) {
      markDiscarded(discardKey, {
        from: senderAddress,
        subject: subject.slice(0, 200),
      });
      logger.info(`  [processor] UID ${uid}: persistido en discarded_genericos.json (messageId=${discardKey})`);
    }
    processedUidsStore.add(uid);
    return 'skipped';
  }

  // Pasa las tres capas → construir lead genérico
  const lead = parseGenericLead(message);
  logger.info(`Lead detectado de directo: ${lead.name} <${lead.email}> | Tel: ${lead.phone || '—'}`);

  if (!lead.email) {
    logger.warn(`Lead directo sin email extraíble (UID: ${uid}). Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', 'Directo sin email');
    return 'skipped';
  }

  return await respondAndAssignGenericLead(uid, lead, { logPrefix: '[leadAssigner] (directo)' });
}

/**
 * Procesa un lead del plugin "Contacto desde la Web" de realestateagency.example.com
 * (platform 'realestateagency_web_directo'): mismo remitente que el propio buzón de
 * la agencia, pero un asunto reconocible del plugin ya nos garantiza que es
 * un lead legítimo (ver isRealEstateAgencyWebDirectoLead) — a diferencia de
 * processDirectoLead, no hace falta CAPA 2 (keywords) ni CAPA 3 (Claude),
 * así que vamos directos al parser dedicado y a la cola común de
 * respuesta+asignación.
 */
async function processRealEstateAgencyWebDirectoLead(uid, message) {
  const lead = parseRealEstateAgencyWebDirectoLead(message);
  logger.info(`Lead detectado de realestateagency_web_directo: ${lead.name} <${lead.email}> | Tel: ${lead.phone || '—'}`);

  if (!lead.email) {
    logger.warn(`Lead realestateagency_web_directo sin email extraíble en el cuerpo (UID: ${uid}). Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', 'RealEstateAgency web directo sin email');
    return 'skipped';
  }

  return await respondAndAssignGenericLead(uid, lead, { logPrefix: '[leadAssigner] (realestateagency_web_directo)' });
}

/**
 * Cola común a cualquier lead sin propertyRef que ya pasó el filtrado de su
 * plataforma (CAPA 1-3 de processDirectoLead, o el parser dedicado + check
 * de asunto de processRealEstateAgencyWebDirectoLead): dedup, aviso de revisión
 * manual si el cliente menciona una propiedad concreta sin ref identificable
 * y, si no, determina agente, registra en CRM, responde al cliente y asigna
 * (Caso 6 / guardia).
 */
async function respondAndAssignGenericLead(uid, lead, { logPrefix }) {
  // Dedupé: sin propertyRef → clave email + messageId
  if (hasBeenAnswered(lead.email, lead.propertyRef, lead.messageId)) {
    logger.info(`  [processor] Lead duplicado (${lead.platform}): ${lead.email} ya respondido (messageId=${lead.messageId})`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'duplicate', `${lead.platform} duplicado`);
    return 'duplicate';
  }

  // Clasificación: ¿el cliente menciona una propiedad concreta (dirección,
  // calle+número, etc.) que no pudimos identificar como ref del CRM? Si es
  // así, no podemos responder con la firma del agente correcto, así que
  // notificamos a Office Admin para revisión manual y dejamos el email
  // sin leer para que también sea visible en la bandeja.
  const mencionaPropiedad = await mentionsSpecificProperty(lead.message);
  if (mencionaPropiedad) {
    logger.info(
      `  [processor] UID ${uid} (${lead.platform}): el cliente menciona una propiedad concreta sin ref identificable. ` +
      `Notificando a Office Admin para revisión manual; el email queda sin leer.`
    );
    try {
      // Construimos un mensaje específico para que Office Admin entienda que tiene
      // que atender el lead manualmente (no que actualice una demanda, como
      // en el aviso normal del Caso 6). Usamos directamente la primitiva de
      // envío con un cuerpo personalizado vía sendAgentNotification, no
      // sendOfficeAdminUpdate (que tiene plantilla fija).
      const clienteNombre = lead.name || 'cliente';
      const clienteEmail  = lead.email || '—';
      const clientePhone  = lead.phone || '—';
      const subject = `Lead requiere atención manual: ${clienteNombre} menciona propiedad sin ref`;
      const body =
        `Hola Office Admin, ha llegado un nuevo lead que requiere atención MANUAL:\n\n` +
        `  • Cliente: ${clienteNombre} (${clienteEmail})\n` +
        `  • Teléfono: ${clientePhone}\n\n` +
        `El cliente menciona una propiedad concreta en su mensaje, pero el bot no ha podido identificar su referencia en el CRM. ` +
        `Por favor, identifica la propiedad manualmente y atiende el lead tú misma (no se ha enviado respuesta automática al cliente).\n\n` +
        `Mensaje original del cliente:\n` +
        `«${lead.message || '(sin texto)'}»\n\n` +
        `— Bot ${config.agent.agency}`;
      await sendAgentNotification('info@realestateagency.example.com', subject, body);
      logger.info(`  [processor] Aviso enviado a Office Admin (revisión manual) para ${clienteEmail}`);
    } catch (err) {
      logger.error(`  [processor] Error notificando a Office Admin: ${err.message}`);
    }
    // NO marcamos como leído (sigue como 'skipped'), NO añadimos a processedUidsStore,
    // NO marcamos como answered. El email queda visible en la bandeja para humanos
    // y, si vuelve a entrar al ciclo, se reclasifica.
    return 'skipped';
  }

  // Lead genérico legítimo (sin propiedad concreta): determinar agente vía
  // determinarAgenteFinal y responder con la firma correcta. asignarLead lo
  // enruta al Caso 6 (guardia o comercial actual según etiquetas).
  let signature = null;
  const finalKc = await determinarAgenteFinal(lead);
  if (finalKc) {
    signature = getAgentSignature(finalKc);
    logger.info(
      `  [processor] (${lead.platform}) Firma del agente final kc=${finalKc}: ${signature.name || '—'} <${signature.email || '—'}> ${signature.phone || '—'}`
    );
  } else {
    logger.info(`  [processor] (${lead.platform}) No se pudo determinar agente final — usando firma por defecto`);
  }

  if (MONITOR_ENABLED) startMonitorCapture();

  // Registrar lead en CRM: localizar/crear cliente y anotar seguimiento. En
  // modo monitor se espera el resultado para poder incluirlo en el resumen;
  // fuera de ese modo sigue siendo no bloqueante (fire-and-forget).
  let crmInfo = null;
  const { promise: crmPromise, ref: crmRef } = registrarLeadEnCRMTracked(lead, finalKc, { source: lead.platform });
  if (MONITOR_ENABLED) {
    crmInfo = await crmPromise.catch(err => {
      logger.warn(`  [monitor] Error registrando lead en CRM: ${err.message}`);
      return null;
    });
  } else {
    crmPromise.catch(() => {});
  }

  const responseText = await generateLeadResponse(lead, { signature });
  const responseSubject = buildResponseSubject(lead);
  await sendLeadResponse(lead, responseSubject, responseText);

  const asignacion = await asignarLeadConTimeout(
    lead,
    { responseSent: true, cliente: crmRef.current?.cliente || null },
    logPrefix
  );

  if (MONITOR_ENABLED) {
    const captures = stopMonitorCapture();
    await dispatchMonitorSummary(lead, { captures, crm: crmInfo, finalKc, signature, asignacion });
  }

  markAnswered(lead.email, lead.propertyRef, lead.messageId);
  processedUidsStore.add(uid);
  logger.logLead(lead, 'sent');
  return 'sent';
}

/**
 * Procesa un único mensaje normalizado.
 *
 * Retorna uno de:
 *  - 'sent'       → procesado correctamente, marcar como leído
 *  - 'forwarded'  → valoración reenviada, marcar como leído
 *  - 'duplicate'  → ya respondido en un ciclo previo (dedup), marcar como leído
 *  - 'skipped'    → descartado (no es lead, no pasa filtros, sin email, etc.),
 *                   DEJAR como NO LEÍDO para que un humano pueda revisarlo
 *  - lanza excepción en error transitorio (también se queda no leído)
 */
async function processMessage(uid, message) {
  // simKey: preferimos Message-ID RFC 5322 (globalmente único, estable entre
  // reinicios). Si el email no lo tiene (emailer mal configurado, algunos portales
  // lo omiten), caemos al UID como string — es estable dentro del mismo buzón.
  const simKey = message.messageId || message.id; // message.id = String(uid), siempre definido
  _simCurrentMessageId = simKey;

  if (processedUidsStore.has(uid)) {
    logger.info(`  [processor] UID ${uid} ya procesado en esta sesión, omitiendo`);
    return 'skipped';
  }

  // SIMULATION_MODE: dedup adicional por simKey (estable entre reinicios
  // del bot) para evitar reprocesar correos que siguen como UNSEEN porque en
  // este modo no se marcan como leídos. Va ANTES del add(uid) de abajo: ese
  // add() sincroniza con simulationStore (ver monkey-patch más arriba), así
  // que si fuera antes, esta comprobación se auto-satisfaría siempre.
  if (config.simulationMode && simulationStore.has(simKey)) {
    logger.info(`  [processor] [SIMULACION] mensaje ya procesado (clave=${simKey}), omitiendo`);
    return 'skipped';
  }

  // Reclamamos el UID YA, antes de decidir si es un lead y muy especialmente
  // antes de llamar a Anthropic: si dos ciclos (dos procesos, p. ej. durante
  // un solape de redeploy) leen este mismo UID casi a la vez, el segundo debe
  // encontrar has(uid)=true aquí arriba y devolver 'skipped' en vez de generar
  // su propia respuesta con Anthropic y duplicar el envío al cliente. Los
  // add(uid) que quedan más abajo en cada rama son ahora no-ops idempotentes
  // (se dejan por claridad de cada salida, no hace falta quitarlos).
  processedUidsStore.add(uid);

  // Notificaciones del sistema (RGPD aceptada / NO aceptada, etc.): no son
  // leads. Se marcan como leídas para que no ocupen el batch.
  if (isSystemNoiseSubject(message.subject)) {
    logger.info(`  [processor] UID ${uid} descartado (notificación sistema): "${message.subject}"`);
    processedUidsStore.add(uid);
    return 'noise';
  }

  // Reenvío de valoraciones de Idealista (antes del filtro de allowed senders,
  // ya que noreply@idealista.com no está en la whitelist de leads)
  if (isValoracionEmail(message)) {
    const { recipients, isTest } = resolveValoracionesRecipients();
    if (!recipients.length) {
      logger.warn(
        `  [valoraciones] UID ${uid}: sin destinatarios configurados (COMERCIALES_VALORACIONES vacío). Omitiendo.`
      );
      processedUidsStore.add(uid);
      return 'skipped';
    }
    logger.info(
      `  [valoraciones] UID ${uid}: detectada valoración de Idealista — reenviando a ${recipients.length} destinatario(s)${isTest ? ' (modo TEST)' : ''}`
    );
    await forwardOriginalEmail(message, recipients);
    logger.info(
      `  [valoraciones] UID ${uid}: reenviado a ${recipients.join(', ')}${isTest ? ' [VALORACIONES_TEST_RECIPIENT]' : ''}`
    );
    // El informe semanal se construye leyendo IMAP en el momento del disparo
    // (ver valoracionesReport.collectEntriesFromMailbox), por lo que aquí ya
    // no se persiste nada: el buzón es la fuente única de verdad.

    processedUidsStore.add(uid);
    return 'forwarded';
  }

  // Emails de remitentes no autorizados: intentar la rama "directo" (emails
  // genéricos reenviados desde info@realestateagency.example.com). Tres capas de filtro
  // antes de tratarlos como lead.
  const senderAddress = (message.from?.emailAddress?.address || '').toLowerCase();
  if (!ALLOWED_SENDERS.includes(senderAddress)) {
    return await processDirectoLead(uid, message, senderAddress);
  }

  logger.info(`  [processor] Analizando UID ${uid}...`);
  const { isLead, platform, lead } = parseLeadEmail(message);

  if (!isLead) {
    logger.info(`  [processor] UID ${uid} omitido: no es un lead inmobiliario`);
    processedUidsStore.add(uid);
    return 'skipped';
  }

  logger.info(`Lead detectado de ${platform}: ${lead.name} <${lead.email}>`);

  // Si el nombre extraído parece un nick de portal y hay candidato en el
  // cuerpo, verificar con Claude si es un nombre real y sobrescribir.
  // Solo se invoca a la IA cuando ambas reglas locales dan positivo —
  // en la mayoría de leads ni siquiera se llama.
  if (lead.name && looksLikeNick(lead.name) && lead.message) {
    const candidate = findNameCandidateInBody(lead.message);
    if (candidate) {
      try {
        const isReal = await isPersonName(candidate);
        if (isReal) {
          logger.info(
            `  [processor] Nombre del subject parece un nick ("${lead.name}"); ` +
            `usando nombre del cuerpo: "${candidate}"`
          );
          lead.name = candidate;
        }
      } catch (err) {
        logger.warn(`  [processor] Error validando candidato a nombre: ${err.message}`);
      }
    }
  }

  // Flujo especial: "Respuesta de X" — el comprador responde a un primer
  // contacto. No hay email del lead y NO se debe enviar respuesta automática:
  // solo notificamos al agente del inmueble.
  if (lead.leadType === 'respuesta') {
    return await processRespuestaLead(uid, lead);
  }

  if (lead.leadType === 'llamada') {
    return await processLlamadaNoAtendida(uid, lead);
  }

  if (!lead.email) {
    logger.warn(`Lead sin email extraíble (UID: ${uid}). Omitiendo.`);
    processedUidsStore.add(uid);
    logger.logLead(lead, 'skipped', 'Sin email del lead');
    return 'skipped';
  }

  // Contacto repetido: ya respondimos a este cliente sobre el mismo inmueble
  // en un ciclo previo. Enviamos una respuesta breve disculpando la tardanza
  // y avisamos al agente con urgencia.
  if (hasBeenAnswered(lead.email, lead.propertyRef, lead.messageId)) {
    logger.info(
      `  [processor] Contacto repetido: ${lead.email} ya fue respondido sobre ref "${lead.propertyRef}". ` +
      `Enviando respuesta breve y aviso urgente al agente.`
    );
    return await processContactoRepetido(uid, lead);
  }

  // Firma del email al cliente: debe coincidir con el agente que recibirá la
  // notificación. En Casos 1/2 ese agente es el del inmueble; en Casos 3/4 es
  // el comercial actual del contacto. determinarAgenteFinal aplica la misma
  // lógica de los 6 casos sin tocar el CRM, evitando la inconsistencia entre
  // firma e identidad del agente notificado.
  let signature = null;
  const finalKc = await determinarAgenteFinal(lead);
  if (finalKc) {
    signature = getAgentSignature(finalKc);
    logger.info(
      `  [processor] Firma del agente final kc=${finalKc}: ${signature.name || '—'} <${signature.email || '—'}> ${signature.phone || '—'}`
    );
  } else if (lead.propertyRef && DIRECTORA_REFS.includes(lead.propertyRef)) {
    signature = getDirectoraSignature();
    logger.info(`  [processor] Propiedad ${lead.propertyRef} es de la directora — usando firma de la directora`);
  } else {
    logger.info(`  [processor] No se pudo determinar agente final — usando firma por defecto`);
  }

  if (MONITOR_ENABLED) startMonitorCapture();

  // Registrar lead en CRM: localizar/crear cliente y anotar seguimiento. En
  // modo monitor se espera el resultado para poder incluirlo en el resumen;
  // fuera de ese modo sigue siendo no bloqueante (fire-and-forget).
  let crmInfo = null;
  const { promise: crmPromise, ref: crmRef } = registrarLeadEnCRMTracked(lead, finalKc, { source: platform });
  if (MONITOR_ENABLED) {
    crmInfo = await crmPromise.catch(err => {
      logger.warn(`  [monitor] Error registrando lead en CRM: ${err.message}`);
      return null;
    });
  } else {
    crmPromise.catch(() => {});
  }

  // El UID ya quedó reclamado en processedUidsStore más arriba (antes de
  // llamar a Anthropic), así que un fallo aquí abajo YA NO se reintentará en
  // el siguiente ciclo — a diferencia del comportamiento previo. Generar la
  // respuesta (Anthropic) es el paso caro; solo reintentamos en el acto el
  // envío (SMTP), que es barato de repetir y el más propenso a fallos
  // transitorios. Si algo falla igualmente (incluida la propia llamada a
  // Anthropic), alertamos para seguimiento manual en vez de perder el lead
  // en silencio.
  let responseText;
  try {
    responseText = await generateLeadResponse(lead, { signature });
    const subject = buildResponseSubject(lead);
    await withRetries(() => sendLeadResponse(lead, subject, responseText), {
      attempts: 3,
      delayMs: 2000,
      label: `envío de respuesta a ${lead.email} (UID ${uid})`,
    });
  } catch (err) {
    logger.error(
      `  [processor] Fallo generando/enviando la respuesta para ${lead.email} (UID ${uid}) — requiere seguimiento manual.`,
      err
    );
    try {
      await sendAgentNotification(
        'info@realestateagency.example.com',
        `⚠️ Respuesta al lead fallida — seguimiento manual (${lead.email})`,
        `El bot no pudo generar o enviar la respuesta para ${lead.name || 'un lead'} <${lead.email}> ` +
        `tras varios intentos.\n\nError: ${err.message}` +
        (responseText ? `\n\nRespuesta que se había generado:\n\n${responseText}` : '') +
        `\n\n— Bot ${config.agent.agency}`
      );
    } catch (notifyErr) {
      logger.error(`  [processor] Error adicional avisando del fallo de envío: ${notifyErr.message}`);
    }
    logger.logLead(lead, 'error', `Fallo generando/enviando respuesta: ${err.message}`);
    return 'error';
  }

  // Asignación en el CRM de Inmovilla: esperamos hasta 3s para no bloquear
  // el batch si Inmovilla está lento. Si vence el timeout, la asignación
  // sigue en background y este email ya queda como 'sent'. Para leads no
  // Inmovilla, si registrarLeadEnCRM ya resolvió el cliente, se lo pasamos
  // para que no repita la búsqueda (para leads de Inmovilla crmRef.current
  // es siempre null — pendingCrm — así que aquí no cambia nada).
  const asignacion = await asignarLeadConTimeout(
    lead,
    { responseSent: true, cliente: crmRef.current?.cliente || null },
    '[leadAssigner]'
  );

  if (MONITOR_ENABLED) {
    const captures = stopMonitorCapture();
    await dispatchMonitorSummary(lead, { captures, crm: crmInfo, finalKc, signature, asignacion });
  }

  markAnswered(lead.email, lead.propertyRef, lead.messageId);
  processedUidsStore.add(uid);
  logger.logLead(lead, 'sent');
  return 'sent';
}

/**
 * Ciclo principal: obtiene emails no leídos, procesa los que sean leads
 * y marca todos como leídos en una sola conexión al final.
 */
async function runCycle() {
  logger.info('Iniciando ciclo de revisión del buzón...');

  let entries;
  try {
    entries = await getUnreadEmails();
  } catch (err) {
    logger.error('Error al obtener emails via IMAP', err);
    return { processed: 0, sent: 0, forwarded: 0, duplicate: 0, skipped: 0, errors: 1 };
  }

  logger.info(`${entries.length} email(s) no leído(s) encontrado(s)`);

  const stats = { processed: 0, sent: 0, forwarded: 0, duplicate: 0, noise: 0, skipped: 0, errors: 0 };
  const uidsToMark = [];

  for (const { uid, message } of entries) {
    stats.processed++;
    try {
      const result = await processMessage(uid, message);
      // Solo se marca como leído cuando el bot ha completado el trabajo sobre
      // ese email: enviado, reenviado, o detectado como duplicado de un envío
      // previo. Cualquier otro outcome ('skipped' o excepción) deja el email
      // como NO LEÍDO para que sea visible en la bandeja.
      if (result === 'sent') {
        stats.sent++;
        uidsToMark.push(uid);
      } else if (result === 'forwarded') {
        stats.forwarded++;
        uidsToMark.push(uid);
      } else if (result === 'duplicate') {
        stats.duplicate++;
        uidsToMark.push(uid);
      } else if (result === 'noise') {
        stats.noise++;
        uidsToMark.push(uid);
      } else if (result === 'error') {
        // Ya se generó la respuesta con Anthropic pero el envío falló tras
        // reintentos (ver processMessage) — el UID ya está en
        // processedUidsStore, así que NO se reintentará en un ciclo
        // posterior. Queda sin marcar como leído a propósito (visible en la
        // bandeja) y ya se avisó para seguimiento manual.
        stats.errors++;
      } else {
        stats.skipped++;
      }
      // Belt-and-suspenders: en SIMULATION_MODE garantizamos que la clave
      // queda registrada para CUALQUIER resultado (incluyendo 'skipped').
      // El monkey-patch de processedUidsStore.add ya escribe en simulationStore
      // en los paths que llaman add(); esto cubre los paths que no lo hacen
      // (p. ej. processDirectoLead cuando el mensaje menciona una propiedad
      // concreta y salta sin add). La clave es message.messageId || message.id
      // (nunca null). Llamar simulationStore.add() dos veces es idempotente.
      if (config.simulationMode) {
        const simKeyCycle = message.messageId || message.id;
        simulationStore.add(simKeyCycle);
      }
    } catch (err) {
      stats.errors++;
      logger.error(`Error procesando UID ${uid} — se reintentará en el siguiente ciclo`, err);
      // No se añade a uidsToMark ni a processedUids: el email quedará como
      // no leído y será reintentado en el siguiente ciclo
    }
  }

  // Marcar en bloque solo los emails procesados correctamente (sent/forwarded/duplicate).
  // Los 'skipped' permanecen no leídos a propósito.
  // En SIMULATION_MODE se omite el marcado: los correos permanecen UNSEEN en el
  // buzón y la deduplicación se delega a simulationStore (por Message-ID).
  if (!config.simulationMode && uidsToMark.length) {
    await markMultipleAsRead(uidsToMark).catch(err =>
      logger.error('Error al marcar mensajes como leídos', err)
    );
  }

  logger.info(
    `Ciclo completado | procesados: ${stats.processed} | enviados: ${stats.sent} | ` +
    `reenviados: ${stats.forwarded} | duplicados: ${stats.duplicate} | ` +
    `ruido sistema: ${stats.noise} | omitidos (no leídos): ${stats.skipped} | ` +
    `errores: ${stats.errors}`
  );

  return stats;
}

// processMessage se exporta únicamente para permitir pruebas unitarias
// (test/test-monitor-defer-inmovilla.js) sin necesidad de IMAP real; el bot
// en producción solo usa runCycle.
module.exports = { runCycle, processMessage };
