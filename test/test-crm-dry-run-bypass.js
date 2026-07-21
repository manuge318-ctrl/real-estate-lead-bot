'use strict';
/**
 * Verifica el bypass quirúrgico de dry-run (CRM_REAL_WRITE_WHITELIST): con
 * SIMULATION_MODE=true / INMOVILLA_DRY_RUN=true (comportamiento por defecto),
 * los emails de la whitelist deben disparar POST/PUT reales al CRM, y
 * cualquier otro email debe seguir en dry-run tal cual.
 *
 * 100% offline: se intercepta https.request (API de Inmovilla) y se sustituye
 * mailer.js/guardiasReader.js por stubs, sin tocar la red ni credenciales
 * reales.
 *
 * Ejecutar: node test/test-crm-dry-run-bypass.js
 */

// ─── Stub de variables de entorno requeridas por config.js ───────────────────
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
process.env.ALLOWED_SENDERS       = process.env.ALLOWED_SENDERS       || 'noreply1@inmovilla.com';

// Comportamiento por defecto a propósito: dry-run ON vía SIMULATION_MODE.
process.env.SIMULATION_MODE   = 'true';
process.env.INMOVILLA_DRY_RUN = 'true';

const RUN_ID = Date.now();
const WHITELISTED_EMAIL = `bypass-${RUN_ID}@test.com`;
const NORMAL_EMAIL      = `normal-${RUN_ID}@test.com`;
// Mayúsculas + espacios a propósito: el parseo debe ser case-insensitive y
// tolerar espacios alrededor de cada email, igual que ALLOWED_SENDERS.
process.env.CRM_REAL_WRITE_WHITELIST = ` ${WHITELISTED_EMAIL.toUpperCase()} , otro@test.com`;

// ──────────────────────────────────────────────────────────────
// Mock de mailer.js (evita tocar Resend real).
// ──────────────────────────────────────────────────────────────
const mailerPath = require.resolve('../src/mailer.js');
require.cache[mailerPath] = {
  id: mailerPath,
  filename: mailerPath,
  loaded: true,
  exports: {
    sendAgentNotification: async () => ({ simulated: true }),
    sendOfficeAdminUpdate: async () => ({ simulated: true }),
  },
};

// ──────────────────────────────────────────────────────────────
// Mock de la API de Inmovilla (https.request) — sin red real.
// ──────────────────────────────────────────────────────────────
const https = require('https');
const { EventEmitter } = require('events');

const calls = []; // { method, path }

function fakeRequest(options, callback) {
  const method = options.method;
  const reqPath = options.path;
  calls.push({ method, path: reqPath });

  let status = 404;
  let body = '';

  if (method === 'GET' && reqPath.includes('/clientes/buscar/')) {
    status = 404;
    body = '';
  } else if (method === 'POST' && reqPath.endsWith('/clientes/')) {
    status = 200;
    body = JSON.stringify({ cod_cli: 555001 });
  } else if (method === 'POST' && reqPath.endsWith('/seguimientos/')) {
    status = 200;
    body = JSON.stringify({ cod_seg: 777001 });
  }

  const res = new EventEmitter();
  res.statusCode = status;
  const req = new EventEmitter();
  req.write = () => {};
  req.end = () => {
    process.nextTick(() => {
      callback(res);
      process.nextTick(() => {
        if (body) res.emit('data', body);
        res.emit('end');
      });
    });
  };
  req.destroy = () => {};
  return req;
}

https.request = fakeRequest;

// ──────────────────────────────────────────────────────────────
const config = require('../src/config');
const { registrarLeadEnCRM } = require('../src/leadAssigner');

let passed = 0;
let failed = 0;

async function testAsync(name, fn) {
  try {
    await fn();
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

function createCalls(callsList) {
  return callsList.filter(c =>
    (c.method === 'POST' && c.path.endsWith('/clientes/')) ||
    (c.method === 'POST' && c.path.endsWith('/seguimientos/'))
  );
}

(async () => {
  console.log('=== Config: whitelist parseada correctamente (case-insensitive, trim) ===');
  assert(
    config.inmovilla.realWriteWhitelist.includes(WHITELISTED_EMAIL.toLowerCase()),
    'la whitelist debe incluir el email normalizado a minúsculas'
  );
  assert(config.inmovilla.dryRun === true, 'dry-run debe seguir activo globalmente (SIMULATION_MODE=true)');
  passed++; console.log('  PASS  whitelist y dryRun global correctos');

  console.log('\n=== 1. Email SIN whitelist: sigue en dry-run, ningún POST real ===');
  calls.length = 0;
  const leadNormal = { name: 'Lead Normal', email: NORMAL_EMAIL, phone: '600000000', platform: 'directo', message: 'hola' };
  const outcomeNormal = await registrarLeadEnCRM(leadNormal, 900001, { source: 'test' });

  await testAsync('no se hizo ninguna llamada HTTP real (dry-run respetado)', async () => {
    assert(createCalls(calls).length === 0, `se esperaban 0 llamadas reales, hubo ${createCalls(calls).length}`);
  });
  await testAsync('outcome.bypassApplied es false para email normal', async () => {
    assert(outcomeNormal.bypassApplied === false, 'bypassApplied debía ser false');
  });
  await testAsync('outcome.cod_cli sigue null (nunca se creó cliente real)', async () => {
    assert(outcomeNormal.cod_cli === null, `cod_cli debía ser null, fue ${outcomeNormal.cod_cli}`);
  });

  console.log('\n=== 2. Email EN whitelist: bypass activo, POST reales ejecutados ===');
  calls.length = 0;
  const leadBypass = { name: 'Lead Bypass', email: WHITELISTED_EMAIL, phone: '600000001', platform: 'directo', message: 'hola bypass' };
  const outcomeBypass = await registrarLeadEnCRM(leadBypass, 900001, { source: 'test' });

  await testAsync('se hizo el POST /clientes/ real', async () => {
    assert(calls.some(c => c.method === 'POST' && c.path.endsWith('/clientes/')), 'faltó el POST /clientes/ real');
  });
  await testAsync('se hizo el POST /seguimientos/ real', async () => {
    assert(calls.some(c => c.method === 'POST' && c.path.endsWith('/seguimientos/')), 'faltó el POST /seguimientos/ real');
  });
  await testAsync('outcome.bypassApplied es true', async () => {
    assert(outcomeBypass.bypassApplied === true, 'bypassApplied debía ser true');
  });
  await testAsync('outcome.cod_cli refleja el cod_cli real devuelto por Inmovilla', async () => {
    assert(outcomeBypass.cod_cli === 555001, `cod_cli debía ser 555001, fue ${outcomeBypass.cod_cli}`);
  });
  await testAsync('outcome.seguimiento refleja el codseg real devuelto por Inmovilla', async () => {
    assert(outcomeBypass.seguimiento && outcomeBypass.seguimiento.cod_seg === 777001, 'seguimiento.cod_seg debía ser 777001');
  });

  console.log('\n=== 3. Sin CRM_REAL_WRITE_WHITELIST definida: comportamiento actual sin cambios ===');
  const originalWhitelist = config.inmovilla.realWriteWhitelist;
  config.inmovilla.realWriteWhitelist = [];
  calls.length = 0;
  const leadNoEnv = { name: 'Lead Sin Env', email: WHITELISTED_EMAIL, phone: '600000002', platform: 'directo', message: 'hola' };
  const outcomeNoEnv = await registrarLeadEnCRM(leadNoEnv, 900001, { source: 'test' });
  await testAsync('con whitelist vacía, el mismo email ya NO activa el bypass', async () => {
    assert(createCalls(calls).length === 0, 'no debía haber llamadas reales con whitelist vacía');
    assert(outcomeNoEnv.bypassApplied === false, 'bypassApplied debía ser false con whitelist vacía');
  });
  config.inmovilla.realWriteWhitelist = originalWhitelist;

  console.log(`\n=== Resultado: ${passed} OK, ${failed} FALLIDOS ===`);
  process.exit(failed > 0 ? 1 : 0);
})();
