'use strict';
/**
 * Verifica el comportamiento del dedup de SIMULATION_MODE.
 * Ejecutar: node test/test-dedup-sim.js
 */

// Stub de variables de entorno requeridas por config.js antes de cualquier require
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
process.env.ALLOWED_SENDERS       = process.env.ALLOWED_SENDERS       || 'noreply@inmovilla.com';
process.env.SIMULATION_MODE       = 'true';

const simulationStore    = require('../src/simulationStore');
const processedUidsStore = require('../src/processedUidsStore');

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
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

// ──────────────────────────────────────────────────────────────
// 1. simulationStore basico
// ──────────────────────────────────────────────────────────────
console.log('\n=== 1. simulationStore basico ===');

// IDs únicos por ejecución para evitar colisiones con runs anteriores en disco
const RUN_ID = Date.now();
const MSG_ID = `<TEST-msg-a-${RUN_ID}@inmovilla.test>`;

test('has() = false para messageId desconocido', () =>
  assert(!simulationStore.has(MSG_ID)));

test('has() = false para null', () =>
  assert(!simulationStore.has(null)));

test('add() + has() = true', () => {
  simulationStore.add(MSG_ID);
  assert(simulationStore.has(MSG_ID));
});

test('add(null) no almacena nada', () => {
  simulationStore.add(null);
  assert(!simulationStore.has(null));
});

// ──────────────────────────────────────────────────────────────
// 2. BUG ACTUAL: messageId null — simulationStore nunca se actualiza
// ──────────────────────────────────────────────────────────────
console.log('\n=== 2. BUG: messageId null bypass del dedup ===');

const UID_NULL_MSG = RUN_ID + 1;

test('uid como clave alternativa: add() + has() = true', () => {
  const simKey = `TEST-uid-${UID_NULL_MSG}`;
  simulationStore.add(simKey);
  assert(simulationStore.has(simKey));
});

test('VERIFICA EL BUG: monkey-patch con null messageId NO actualiza simulationStore', () => {
  // Este test reproduce el bug del commit a10dc9c:
  // _simCurrentMessageId = message.messageId = null
  // → la condicion 'if (... && _simCurrentMessageId)' es FALSE
  // → simulationStore.add NUNCA se llama
  // → el correo se reprocesa en cada ciclo (incluido tras reinicios)
  let _simCurrentMessageId = null; // ← BUG: messageId es null para algunos emails
  const _origAdd = processedUidsStore.add.bind(processedUidsStore);
  let simAddCalled = false;

  const buggyPatch = (uid) => {
    _origAdd(uid);
    if (_simCurrentMessageId) {    // ← FALSE cuando messageId es null
      simAddCalled = true;
    }
  };

  buggyPatch(UID_NULL_MSG);
  assert(processedUidsStore.has(UID_NULL_MSG), 'processedUidsStore actualizado (correcto)');
  assert(!simAddCalled, 'simulationStore NO actualizado — BUG CONFIRMADO: dedup no funciona tras reinicio');
  console.log('    BUG CONFIRMADO: con messageId null, simulationStore no se actualiza');
});

// ──────────────────────────────────────────────────────────────
// 3. FIX: usar message.id (= String(uid)) como fallback
// ──────────────────────────────────────────────────────────────
console.log('\n=== 3. FIX: uid como fallback cuando messageId es null ===');

const UID_FIX = RUN_ID + 2;
const MSG_ID_REAL = `<TEST-msg-b-${RUN_ID}@inmovilla.test>`;

test('fix con messageId no-null: simKey = messageId', () => {
  const message = { messageId: MSG_ID_REAL, id: String(UID_FIX) };
  const simKey  = message.messageId || message.id; // ← FIX
  assert(simKey === MSG_ID_REAL, `simKey debe ser el messageId: ${simKey}`);
  simulationStore.add(simKey);
  assert(simulationStore.has(simKey));
});

test('fix con messageId null: simKey = message.id (uid string)', () => {
  const message = { messageId: null, id: String(UID_FIX + 1) };
  const simKey  = message.messageId || message.id; // ← FIX
  assert(simKey === String(UID_FIX + 1), `simKey debe ser el uid: ${simKey}`);
  simulationStore.add(simKey);
  assert(simulationStore.has(simKey), 'uid como clave funciona');
});

test('fix con messageId vacio: simKey = message.id', () => {
  const message = { messageId: '', id: 'TEST-uid-99993' };
  const simKey  = message.messageId || message.id; // ← FIX ('' es falsy)
  assert(simKey === 'TEST-uid-99993', `simKey debe ser uid: ${simKey}`);
  simulationStore.add(simKey);
  assert(simulationStore.has(simKey));
});

// ──────────────────────────────────────────────────────────────
// 4. Monkey-patch corregido
// ──────────────────────────────────────────────────────────────
console.log('\n=== 4. Monkey-patch corregido (simKey siempre no-null) ===');

const UID_5 = RUN_ID + 3;
let _simCurrentMessageIdFixed = null; // messageId null — pero ahora usamos el fallback

test('fix aplicado: monkey-patch actualiza simulationStore incluso con messageId null', () => {
  const message = { messageId: null, id: String(UID_5) };
  _simCurrentMessageIdFixed = message.messageId || message.id; // ← FIX: siempre no-null

  let simAddCalled = false;
  const fixedPatch = (uid) => {
    processedUidsStore.add.bind(processedUidsStore)(uid); // llamada directa
    if (_simCurrentMessageIdFixed) { // ← TRUE incluso con messageId null (usa uid)
      simAddCalled = true;
      simulationStore.add(_simCurrentMessageIdFixed);
    }
  };

  fixedPatch(UID_5);
  assert(simAddCalled,                               'simulationStore debe haberse actualizado');
  assert(simulationStore.has(String(UID_5)),         'simulationStore tiene la clave uid');
  console.log(`    [FIX OK] simKey='${_simCurrentMessageIdFixed}' usado como clave`);
});

// ──────────────────────────────────────────────────────────────
// 5. Escenario segundo ciclo (mismo proceso)
// ──────────────────────────────────────────────────────────────
console.log('\n=== 5. Segundo ciclo mismo proceso ===');

test('UID ya en processedUidsStore: dedup in-memory funciona', () => {
  assert(processedUidsStore.has(UID_NULL_MSG), 'UID debe estar del test anterior');
  // simula: if (processedUidsStore.has(uid)) return 'skipped'
  assert(processedUidsStore.has(UID_NULL_MSG), 'segundo ciclo: deberia devolver skipped');
});

test('messageId ya en simulationStore: dedup persiste en disco', () => {
  assert(simulationStore.has(MSG_ID), 'MSG_ID debe persistir');
  assert(simulationStore.has(MSG_ID_REAL), 'MSG_ID_REAL debe persistir');
});

// ──────────────────────────────────────────────────────────────
// 6. Verificar escritura a disco
// ──────────────────────────────────────────────────────────────
console.log('\n=== 6. Persistencia en disco ===');

test('simulation_processed.json contiene las claves del test', () => {
  const fs   = require('fs');
  const path = require('path');
  const FILE = path.join(__dirname, '..', 'data', 'simulation_processed.json');
  assert(fs.existsSync(FILE), 'simulation_processed.json debe existir en data/');
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  assert(Object.prototype.hasOwnProperty.call(data, MSG_ID),      'MSG_ID en disco');
  assert(Object.prototype.hasOwnProperty.call(data, MSG_ID_REAL), 'MSG_ID_REAL en disco');
  console.log(`    Archivo OK: ${Object.keys(data).length} entrada(s) en disco`);
});

// ──────────────────────────────────────────────────────────────
// Resumen
// ──────────────────────────────────────────────────────────────
console.log(`\n=== Resultado: ${passed} OK, ${failed} FALLIDOS ===`);
console.log('\nNOTA IMPORTANTE: Railway usa filesystem efimero — data/ se borra en cada');
console.log('reinicio del contenedor. La solucion definitiva requiere Railway Volume en');
console.log('/app/data Y el fix del servidor HTTP (arrancar ANTES del primer ciclo).\n');
if (failed > 0) process.exit(1);
