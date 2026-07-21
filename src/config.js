'use strict';

const path = require('path');
require('dotenv').config();

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Variable de entorno requerida no definida: ${name}`);
  return value;
}

const config = {
  imap: {
    user: requireEnv('GMAIL_USER'),
    password: requireEnv('GMAIL_APP_PASSWORD'),
    host: process.env.IMAP_HOST || 'imap.gmail.com',
    port: parseInt(process.env.IMAP_PORT || '993', 10),
    tls: process.env.IMAP_TLS !== 'false',
  },
  mailbox: {
    folder: process.env.MAIL_FOLDER || 'INBOX',
    emailsPerBatch: parseInt(process.env.EMAILS_PER_BATCH || '20', 10),
  },
  anthropic: {
    apiKey: requireEnv('ANTHROPIC_API_KEY'),
    model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6',
  },
  smtp: {
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    user: process.env.SMTP_USER || process.env.GMAIL_USER || '',
    pass: process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || '',
  },
  resend: {
    apiKey: requireEnv('RESEND_API_KEY'),
    fromEmail: process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev',
  },
  agent: {
    name: process.env.AGENT_NAME || 'Agente Inmobiliario',
    email: requireEnv('AGENT_EMAIL'),
    phone: process.env.AGENT_PHONE || '',
    agency: process.env.AGENCY_NAME || 'Inmobiliaria',
  },
  // Directorio de persistencia (pendientes de asignación, contador de guardia).
  // En Railway el filesystem del contenedor es efímero: para no perder estado
  // en cada redeploy/reinicio, se monta un Volume y se apunta DATA_DIR ahí sin
  // tocar código. Default: data/ en la raíz del proyecto (comportamiento actual).
  dataDir: process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : path.join(__dirname, '..', 'data'),
  maxEmailAgeHours: parseInt(process.env.MAX_EMAIL_AGE_HOURS || '24', 10),
  pollIntervalMs: Math.max(5000, parseInt(process.env.POLL_INTERVAL_MS || '60000', 10)),
  testMode: process.env.TEST_MODE === 'true',
  testRedirectEmail: (process.env.TEST_REDIRECT_EMAIL || '').trim(),
  allowedSenders: (process.env.ALLOWED_SENDERS || 'noreply1@inmovilla.com')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  inmovilla: {
    apiToken:        process.env.INMOVILLA_API_TOKEN || '',
    codAgencia:      process.env.INMOVILLA_COD_AGENCIA || '',
    dryRun:          process.env.INMOVILLA_DRY_RUN !== 'false',
    keyOfficeAdmin: parseInt(process.env.INMOVILLA_KEY_OFFICE_ADMIN, 10) || 0,
    // Bypass quirúrgico de dry-run para pruebas controladas en producción:
    // si el email del lead está en esta lista, las escrituras al CRM
    // (POST /clientes/, POST /seguimientos/, PUT /clientes/) se ejecutan
    // de verdad aunque dryRun esté activo. Todo lo demás sigue simulado.
    realWriteWhitelist: (process.env.CRM_REAL_WRITE_WHITELIST || '')
      .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  },
  valoraciones: {
    comerciales: (process.env.COMERCIALES_VALORACIONES || '')
      .split(',').map(s => s.trim()).filter(Boolean),
    testRecipient: (process.env.VALORACIONES_TEST_RECIPIENT || '').trim(),
  },
  googleDrive: {
    folderId: process.env.GOOGLE_DRIVE_FOLDER_ID || '',
    credentialsPath:
      process.env.GOOGLE_CREDENTIALS_PATH ||
      path.join(__dirname, '..', 'google-credentials.json'),
    // Alternativa para Railway: JSON completo como variable de entorno.
    // Si está presente, tiene prioridad sobre credentialsPath.
    credentialsJson: process.env.GOOGLE_CREDENTIALS_JSON || null,
  },
  // SIMULATION_MODE=true (default) activa un modo de observación segura:
  // emails no se marcan leídos, no se envía nada real, CRM en dry-run.
  // Poner SIMULATION_MODE=false en Railway para pasar a producción real.
  simulationMode: process.env.SIMULATION_MODE !== 'false',
  // Direcciones (una o varias, separadas por comas) a las que se envía el
  // resumen legible de cada lead procesado en SIMULATION_MODE (email real,
  // no pasa por el bloqueo de simulación). Si se deja vacío, el envío del
  // resumen se omite sin error.
  monitorEmails: (process.env.MONITOR_EMAIL || '').split(',').map(s => s.trim()).filter(Boolean),
};

// Si SMTP no tiene user/pass explícitos, usar las credenciales de IMAP
if (!config.smtp.user) config.smtp.user = config.imap.user;
if (!config.smtp.pass) config.smtp.pass = config.imap.password;

// SIMULATION_MODE implica siempre INMOVILLA_DRY_RUN=true.
if (config.simulationMode) {
  config.inmovilla.dryRun = true;
}

module.exports = config;
