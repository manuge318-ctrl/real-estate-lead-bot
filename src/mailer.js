'use strict';

const path = require('path');
const fs = require('fs');
const { Resend } = require('resend');
const config = require('./config');
const logger = require('./logger');

let resendClient = null;

function getClient() {
  if (!resendClient) {
    resendClient = new Resend(config.resend.apiKey);
  }
  return resendClient;
}

function buildFrom() {
  return `"${config.agent.name} - ${config.agent.agency}" <${config.resend.fromEmail}>`;
}

// Timeout para las llamadas a Resend. El SDK v6 usa fetch() nativo y NO
// expone AbortSignal a través de PostOptions, así que envolvemos la promesa
// con Promise.race. La petición HTTP subyacente queda viva en background si
// vence el timeout (no es cancelable desde aquí), pero el await del ciclo
// libera y el flujo continúa. El watchdog de scheduledCycle es el respaldo
// final por si todo esto fallara.
const RESEND_TIMEOUT_MS = 20_000;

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

async function send(payload) {
  const { data, error } = await withTimeout(
    getClient().emails.send(payload),
    RESEND_TIMEOUT_MS,
    'Resend emails.send'
  );
  if (error) {
    const msg = error.message || JSON.stringify(error);
    throw new Error(`Resend error: ${msg}`);
  }
  return { messageId: data?.id, ...data };
}

/**
 * Buffer de captura para el resumen de monitorización (MONITOR_EMAIL). Cuando
 * está activo (no null), tanto logSimulacion (envíos simulados) como
 * captureForMonitor (envíos reales, ver sendLeadResponse/sendAgentNotification/
 * sendOfficeAdminUpdate) empujan aquí cada envío, para que leadProcessor
 * pueda construir un resumen legible con el contenido exacto de lo que se
 * envió (o se habría enviado, en SIMULATION_MODE). Solo hay un lead en
 * proceso a la vez (runCycle procesa secuencialmente), así que un único
 * buffer global es seguro, siguiendo el mismo patrón que _simCurrentMessageId
 * en leadProcessor.js.
 */
let _monitorCapture = null;

function startMonitorCapture() {
  _monitorCapture = [];
}

function stopMonitorCapture() {
  const captured = _monitorCapture || [];
  _monitorCapture = null;
  return captured;
}

/**
 * Empuja un envío al buffer de captura de MONITOR_EMAIL, si está activo.
 * Único punto de escritura en _monitorCapture — lo usan tanto logSimulacion
 * (SIMULATION_MODE) como cada función de envío real, para que el resumen
 * refleje fielmente lo ocurrido en cualquier modo.
 * @param {string} canal  Etiqueta del canal (p.ej. "respuesta al cliente")
 * @param {string} to     Destinatario real
 * @param {string} subject Asunto
 * @param {string} bodyText Cuerpo en texto plano
 */
function captureForMonitor(canal, to, subject, bodyText) {
  if (_monitorCapture) {
    _monitorCapture.push({ canal, to, subject, bodyText: String(bodyText || '') });
  }
}

/**
 * Loguea un email que en SIMULATION_MODE no se envía.
 * @param {string} canal  Etiqueta del canal (p.ej. "respuesta al cliente")
 * @param {string} to     Destinatario real
 * @param {string} subject Asunto
 * @param {string} bodyText Cuerpo en texto plano (se trunca a 400 chars)
 */
function logSimulacion(canal, to, subject, bodyText) {
  const preview = String(bodyText || '').replace(/\s+/g, ' ').trim();
  const short = preview.length > 400 ? preview.slice(0, 400) + '...' : preview;
  logger.info(
    `[SIMULACION] ${canal}\n` +
    `  Para:   ${to}\n` +
    `  Asunto: ${subject}\n` +
    `  Cuerpo: ${short}`
  );
  captureForMonitor(canal, to, subject, bodyText);
}

/**
 * True cuando los emails al cliente/agente deben redirigirse al destinatario
 * de pruebas en lugar de salir hacia el destinatario real.
 * Disparado por TEST_MODE=true o por INMOVILLA_DRY_RUN=true (modo prueba CRM).
 */
function isTestRedirectMode() {
  return config.testMode === true || config.inmovilla.dryRun === true;
}

/**
 * Aplica la redirección de pruebas: si está activada, sustituye `to` por
 * `VALORACIONES_TEST_RECIPIENT` y antepone una línea al cuerpo indicando el
 * destinatario real para que sea reconocible al revisarlo.
 *
 * Si el modo prueba está activo pero no hay testRecipient configurado, devuelve
 * `null` (el caller debe interpretarlo como "envío omitido").
 *
 * @param {string} realTo Destinatario real (producción)
 * @param {string} bodyText Cuerpo en texto plano
 * @param {string} channelLabel Etiqueta para logs (p.ej. "respuesta al cliente")
 * @returns {{ to:string, text:string, redirected:boolean } | null}
 */
function applyTestRedirect(realTo, bodyText, channelLabel) {
  if (!isTestRedirectMode()) {
    return { to: realTo, text: bodyText, redirected: false };
  }
  const testRecipient = config.testRedirectEmail;
  if (!testRecipient) {
    logger.warn(
      `Modo prueba activo (TEST_MODE/DRY_RUN) pero TEST_REDIRECT_EMAIL vacío: ` +
      `omitiendo ${channelLabel} a ${realTo}`
    );
    return null;
  }
  logger.info(`Modo prueba: redirigiendo ${channelLabel} de ${realTo} a ${testRecipient}`);
  const banner = `[PRUEBA - destinatario real: ${realTo}]\n\n`;
  return { to: testRecipient, text: banner + bodyText, redirected: true };
}

/**
 * Convierte texto plano a HTML simple preservando saltos de línea.
 * @param {string} text
 * @returns {string}
 */
function textToHtml(text) {
  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"></head>
<body style="font-family: Arial, sans-serif; font-size: 14px; color: #333; line-height: 1.6; max-width: 600px; margin: 0 auto; padding: 20px;">
${text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  .replace(/\n\n/g, '</p><p style="margin: 12px 0;">')
  .replace(/\n/g, '<br>')
  .replace(/^/, '<p style="margin: 12px 0;">')
  .replace(/$/, '</p>')}
</body>
</html>`;
}

/**
 * Envía el email de respuesta al lead.
 * @param {Object} lead - Datos del lead (debe incluir lead.email)
 * @param {string} subject - Asunto del email
 * @param {string} bodyText - Cuerpo en texto plano generado por Anthropic
 * @returns {Promise<Object>} Info del envío
 */
async function sendLeadResponse(lead, subject, bodyText) {
  if (!lead.email) {
    throw new Error(`Lead sin email: no se puede enviar respuesta (messageId: ${lead.messageId})`);
  }

  if (config.simulationMode) {
    logSimulacion('respuesta al cliente', lead.email, subject, bodyText);
    return { messageId: `sim-${Date.now()}`, simulated: true };
  }

  const redirect = applyTestRedirect(lead.email, bodyText, 'respuesta al cliente');
  if (redirect === null) return null; // modo prueba sin destinatario de pruebas

  const info = await send({
    from: buildFrom(),
    to: redirect.to,
    subject,
    text: redirect.text,
    html: textToHtml(redirect.text),
    headers: {
      'X-Mailer': 'InmobiliariaBot/1.0',
      'X-Lead-Platform': lead.platform,
      'X-Lead-MessageId': lead.messageId,
      ...(redirect.redirected ? { 'X-Test-Original-To': lead.email } : {}),
    },
  });
  logger.info(`Email enviado a ${redirect.to} | messageId: ${info.messageId}`);
  captureForMonitor('respuesta al cliente', redirect.to, subject, redirect.text);
  return info;
}

/**
 * Resuelve los destinatarios para el reenvío de valoraciones.
 * Si VALORACIONES_TEST_RECIPIENT está definido en .env, devuelve solo ese.
 * En caso contrario, devuelve la lista completa de comerciales.
 * @returns {{ recipients: string[], isTest: boolean }}
 */
function resolveValoracionesRecipients() {
  const testRecipient = config.valoraciones.testRecipient;
  if (testRecipient) {
    return { recipients: [testRecipient], isTest: true };
  }
  return { recipients: config.valoraciones.comerciales, isTest: false };
}

/**
 * Reenvía un email original (parseado) a una lista de destinatarios.
 * El cuerpo HTML/texto se reenvía tal cual, anteponiendo una cabecera
 * estilo "forward" con los datos del mensaje original.
 * @param {Object} message - Mensaje normalizado por imapClient.normalizeMessage
 * @param {string[]} recipients
 * @returns {Promise<Object>} info del envío
 */
async function forwardOriginalEmail(message, recipients) {
  if (!recipients?.length) {
    throw new Error('forwardOriginalEmail: lista de destinatarios vacía');
  }

  if (config.simulationMode) {
    logSimulacion(
      'reenvio de valoracion',
      recipients.join(', '),
      `Fwd: ${message.subject || ''}`,
      message.text || '[contenido HTML sin texto plano]'
    );
    return { messageId: `sim-${Date.now()}`, simulated: true };
  }

  const origFromAddr = message.from?.emailAddress?.address || '';
  const origFromName = message.from?.emailAddress?.name || '';
  const origFromDisplay = origFromName
    ? `${origFromName} <${origFromAddr}>`
    : origFromAddr;
  const origDate = message.date ? message.date.toUTCString() : '';
  const origSubject = message.subject || '';

  const forwardHeaderText =
    `---------- Mensaje reenviado ----------\n` +
    `De: ${origFromDisplay}\n` +
    `Fecha: ${origDate}\n` +
    `Asunto: ${origSubject}\n\n`;

  const forwardHeaderHtml =
    `<div style="font-family: Arial, sans-serif; font-size: 13px; color: #555; ` +
    `border-left: 3px solid #ccc; padding: 6px 12px; margin-bottom: 12px;">` +
    `<div><strong>---------- Mensaje reenviado ----------</strong></div>` +
    `<div><strong>De:</strong> ${escapeHtml(origFromDisplay)}</div>` +
    `<div><strong>Fecha:</strong> ${escapeHtml(origDate)}</div>` +
    `<div><strong>Asunto:</strong> ${escapeHtml(origSubject)}</div>` +
    `</div>`;

  const html = message.html
    ? forwardHeaderHtml + message.html
    : (message.text ? forwardHeaderHtml + textToHtml(message.text) : forwardHeaderHtml);
  const text = message.text
    ? forwardHeaderText + message.text
    : forwardHeaderText;

  const info = await send({
    from: buildFrom(),
    to: recipients,
    subject: origSubject ? `Fwd: ${origSubject}` : 'Fwd:',
    text,
    html,
    headers: {
      'X-Mailer': 'InmobiliariaBot/1.0',
      'X-Forwarded-From': origFromAddr,
    },
  });
  return info;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Envía el PDF semanal de valoraciones como adjunto.
 * @param {string[]} recipients
 * @param {string} pdfPath - Ruta absoluta al PDF generado
 * @param {{count: number, range: string, isTest: boolean}} meta
 * @returns {Promise<Object>} info del envío
 */
async function sendValoracionesReport(recipients, pdfPath, meta = {}) {
  if (!recipients?.length) {
    throw new Error('sendValoracionesReport: lista de destinatarios vacía');
  }

  const { count = 0, range = '', isTest = false } = meta;
  const subject = `Resumen semanal de valoraciones${range ? ` (${range})` : ''}`;

  if (config.simulationMode) {
    logSimulacion(
      'informe semanal valoraciones',
      recipients.join(', '),
      subject,
      `[${count} valoracion(es)${range ? ` | ${range}` : ''}] PDF: ${pdfPath}`
    );
    return { messageId: `sim-${Date.now()}`, simulated: true };
  }

  const intro =
    `Hola,\n\n` +
    `Adjunto encontraréis el resumen semanal con ${count} valoración(es) recibidas` +
    `${range ? ` entre ${range}` : ''}.\n\n` +
    `Un saludo.`;

  const pdfBuffer = await fs.promises.readFile(pdfPath);

  const info = await send({
    from: buildFrom(),
    to: recipients,
    subject,
    text: intro,
    html: textToHtml(intro),
    attachments: [
      {
        filename: path.basename(pdfPath),
        content: pdfBuffer,
        contentType: 'application/pdf',
      },
    ],
    headers: {
      'X-Mailer': 'InmobiliariaBot/1.0',
      'X-Report-Type': 'valoraciones-semanal',
      ...(isTest ? { 'X-Report-Test': '1' } : {}),
    },
  });
  return info;
}

/**
 * Envía una notificación al comercial asignado (o al destinatario de TEST).
 * @param {string} to - Email destino real (se redirige si TEST_MODE)
 * @param {string} subject
 * @param {string} bodyText
 * @returns {Promise<Object>} info del envío
 */
async function sendAgentNotification(to, subject, bodyText) {
  if (!to) throw new Error('sendAgentNotification: destinatario vacío');

  if (config.simulationMode) {
    logSimulacion('notificacion al agente', to, subject, bodyText);
    return { messageId: `sim-${Date.now()}`, simulated: true };
  }

  const redirect = applyTestRedirect(to, bodyText, 'notificación al agente');
  if (redirect === null) return null; // modo prueba sin destinatario de pruebas

  const info = await send({
    from: buildFrom(),
    to: redirect.to,
    subject,
    text: redirect.text,
    html: textToHtml(redirect.text),
    headers: {
      'X-Mailer': 'InmobiliariaBot/1.0',
      'X-Notification-Type': 'lead-assignment',
      'X-Notification-Original-To': to,
    },
  });
  logger.info(`Notificación enviada a ${redirect.to} | messageId: ${info.messageId}`);
  captureForMonitor('notificacion al agente', redirect.to, subject, redirect.text);
  return info;
}

const OFFICE_ADMIN_EMAIL = 'info@realestateagency.example.com';

/**
 * Envía a Office Admin un aviso para actualizar manualmente la demanda
 * del cliente en el CRM (cambiar "Gestionado por" al comercial asignado).
 *
 * Se usa en Caso 1, 2, 3, 4 y 6 (NO en Caso 5). En modo prueba se redirige a
 * VALORACIONES_TEST_RECIPIENT con el banner habitual.
 *
 * @param {Object} lead
 * @param {string} agentName Nombre del comercial asignado al cliente.
 * @returns {Promise<Object|null>} info del envío, o null si se omitió.
 */
async function sendOfficeAdminUpdate(lead, agentName) {
  const clienteNombre = lead.name || 'cliente';
  const clienteEmail = lead.email || '—';
  const comercial = agentName || 'el comercial asignado';

  // Inmovilla crea la demanda automáticamente junto con el contacto solo
  // cuando es Inmovilla quien procesa el lead del portal (platform ===
  // 'inmovilla'). Para el resto de plataformas es el bot quien crea el
  // contacto vía POST /clientes/, y ese POST NO genera ninguna demanda
  // asociada (confirmado en el CRM real: contacto y seguimiento presentes,
  // demanda ausente) — hay que crearla desde cero, no reasignar una existente.
  const accion = lead.platform === 'inmovilla'
    ? `Buscar la demanda de ${clienteNombre} y cambiar 'Gestionado por' a ${comercial}`
    : `Crear la demanda de ${clienteNombre} en el CRM y asignarla a ${comercial}`;

  const subject = `Acción CRM: actualizar demanda de ${clienteNombre}`;
  const bodyText =
    `Hola Office Admin, ha llegado un nuevo lead que requiere actualización manual en Demandas del CRM:\n\n` +
    `  • Cliente: ${clienteNombre} (${clienteEmail})\n` +
    `  • Acción: ${accion}\n\n` +
    `Un saludo,\nBot ${config.agent.agency}`;

  if (config.simulationMode) {
    logSimulacion('aviso a Office Admin', OFFICE_ADMIN_EMAIL, subject, bodyText);
    return { messageId: `sim-${Date.now()}`, simulated: true };
  }

  const redirect = applyTestRedirect(OFFICE_ADMIN_EMAIL, bodyText, 'aviso Office Admin');
  if (redirect === null) return null;

  const info = await send({
    from: buildFrom(),
    to: redirect.to,
    subject,
    text: redirect.text,
    html: textToHtml(redirect.text),
    headers: {
      'X-Mailer': 'InmobiliariaBot/1.0',
      'X-Notification-Type': 'office-admin-update',
      'X-Notification-Original-To': OFFICE_ADMIN_EMAIL,
    },
  });
  logger.info(`Aviso a Office Admin enviado a ${redirect.to} | messageId: ${info.messageId}`);
  captureForMonitor('aviso a Office Admin', redirect.to, subject, redirect.text);
  return info;
}

/**
 * Envía el resumen de monitorización de un lead procesado, en SIMULATION_MODE
 * o en producción real (ver MONITOR_ENABLED en leadProcessor.js — depende
 * solo de MONITOR_EMAIL, no de config.simulationMode). Es un email REAL: no
 * pasa por el bloqueo de config.simulationMode (para eso existe, para poder
 * observar en detalle lo que el bot hizo o habría hecho). Si MONITOR_EMAIL
 * no está configurado, no hace nada.
 * @param {string} subject
 * @param {string} bodyText
 * @returns {Promise<Object|null>} info del envío, o null si se omitió/falló
 */
async function sendMonitorSummary(subject, bodyText) {
  if (!config.monitorEmails.length) return null;

  try {
    const info = await send({
      from: buildFrom(),
      to: config.monitorEmails,
      subject,
      text: bodyText,
      html: textToHtml(bodyText),
      headers: {
        'X-Mailer': 'InmobiliariaBot/1.0',
        'X-Monitor-Summary': '1',
      },
    });
    logger.info(`[monitor] Resumen enviado a ${config.monitorEmails.join(', ')} | messageId: ${info.messageId}`);
    return info;
  } catch (err) {
    logger.error(`[monitor] Error enviando resumen a ${config.monitorEmails.join(', ')}: ${err.message}`);
    return null;
  }
}

/**
 * Verifica que el cliente de Resend está configurado correctamente.
 * Resend no expone un endpoint de "verify", así que comprobamos que
 * la API key está presente e instanciamos el cliente.
 */
async function verifySmtpConnection() {
  if (!config.resend.apiKey) {
    throw new Error('RESEND_API_KEY no configurada');
  }
  getClient();
  logger.info(`Cliente Resend inicializado | from: ${config.resend.fromEmail}`);
}

module.exports = {
  sendLeadResponse,
  sendAgentNotification,
  sendOfficeAdminUpdate,
  verifySmtpConnection,
  forwardOriginalEmail,
  resolveValoracionesRecipients,
  sendValoracionesReport,
  startMonitorCapture,
  stopMonitorCapture,
  sendMonitorSummary,
};
