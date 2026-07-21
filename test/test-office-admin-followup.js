'use strict';
/**
 * Verifica que el aviso a Office Admin (sendOfficeAdminUpdate) distingue
 * el texto de la acción según lead.platform, confirmado empíricamente en el
 * CRM real: cuando Inmovilla procesa el lead del portal (platform ===
 * 'inmovilla'), crea la demanda automáticamente junto con el contacto — solo
 * hay que reasignarla ("Buscar la demanda... y cambiar 'Gestionado por'").
 * Para cualquier otra plataforma, es el bot quien crea el contacto vía POST
 * /clientes/, y ese POST NO genera ninguna demanda asociada — hay que
 * crearla desde cero ("Crear la demanda... y asignarla a").
 *
 * 100% offline: SIMULATION_MODE=true + captura vía start/stopMonitorCapture,
 * sin tocar Resend real.
 *
 * Ejecutar: node test/test-patricia-demanda-texto.js
 */

process.env.GMAIL_USER            = process.env.GMAIL_USER            || 'test@test.com';
process.env.GMAIL_APP_PASSWORD    = process.env.GMAIL_APP_PASSWORD    || 'testpass';
process.env.ANTHROPIC_API_KEY     = process.env.ANTHROPIC_API_KEY     || 'sk-ant-test';
process.env.INMOVILLA_API_TOKEN   = process.env.INMOVILLA_API_TOKEN   || 'testtoken';
process.env.INMOVILLA_COD_AGENCIA = process.env.INMOVILLA_COD_AGENCIA || '9999';
process.env.RESEND_API_KEY        = process.env.RESEND_API_KEY        || 're_test';
process.env.RESEND_FROM_EMAIL     = process.env.RESEND_FROM_EMAIL     || 'bot@test.com';
process.env.AGENT_NAME            = process.env.AGENT_NAME            || 'Test Agent';
process.env.AGENT_EMAIL           = process.env.AGENT_EMAIL           || 'agent@test.com';
process.env.AGENT_PHONE           = process.env.AGENT_PHONE           || '+34 600 000 000';
process.env.AGENCY_NAME           = process.env.AGENCY_NAME           || 'Test Agency';
process.env.SIMULATION_MODE       = 'true';

const { sendOfficeAdminUpdate, startMonitorCapture, stopMonitorCapture } = require('../src/mailer');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (e) {
    console.error(`  FAIL  ${name}: ${e.message}`);
    failed++;
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}

async function captureAviso(lead, agentName) {
  startMonitorCapture();
  await sendOfficeAdminUpdate(lead, agentName);
  const captures = stopMonitorCapture();
  const aviso = captures.find(c => c.canal === 'aviso a Office Admin');
  if (!aviso) throw new Error(`no se capturó el aviso a Office Admin: ${JSON.stringify(captures)}`);
  return aviso.bodyText;
}

(async () => {
  console.log('\n=== platform "inmovilla": reasignar demanda existente ===');
  const bodyInmovilla = await captureAviso(
    { name: 'John Doe', email: 'carlos@test.com', platform: 'inmovilla' },
    'Test Agent A'
  );
  test('usa "Buscar la demanda" (reasignar, no crear)', () =>
    assert(bodyInmovilla.includes("Buscar la demanda de John Doe y cambiar 'Gestionado por' a Test Agent A"), bodyInmovilla));
  test('NO usa "Crear la demanda"', () =>
    assert(!bodyInmovilla.includes('Crear la demanda'), bodyInmovilla));

  console.log('\n=== platform "idealista_chat": crear demanda desde cero ===');
  const bodyChat = await captureAviso(
    { name: 'Jane Roe', email: 'marta@test.com', platform: 'idealista_chat' },
    'Test Agent A'
  );
  test('usa "Crear la demanda" (el POST /clientes/ del bot no la genera)', () =>
    assert(bodyChat.includes('Crear la demanda de Jane Roe en el CRM y asignarla a Test Agent A'), bodyChat));
  test('NO usa "Buscar la demanda"', () =>
    assert(!bodyChat.includes('Buscar la demanda'), bodyChat));

  console.log('\n=== platform "directo": mismo tratamiento que cualquier no-Inmovilla ===');
  const bodyDirecto = await captureAviso(
    { name: 'Sam Smith', email: 'luis@test.com', platform: 'directo' },
    'Test Agent B'
  );
  test('usa "Crear la demanda"', () =>
    assert(bodyDirecto.includes('Crear la demanda de Sam Smith en el CRM y asignarla a Test Agent B'), bodyDirecto));

  console.log(`\n=== Resultado: ${passed} OK, ${failed} FALLIDOS ===\n`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => {
  console.error('ERROR FATAL:', e);
  process.exit(1);
});
