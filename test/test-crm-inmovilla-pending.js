'use strict';
/**
 * Verifica el comportamiento confirmado con la agencia para leads de
 * plataforma "inmovilla" (Idealista/Fotocasa/Habitaclia/etc. vía Inmovilla):
 * Inmovilla crea el cliente y la demanda automáticamente, y genera su propio
 * seguimiento de auditoría por cada acción (incl. cambio de comercial). Por
 * tanto, para estos leads, el bot:
 *   - NUNCA crea cliente (POST /clientes/).
 *   - NUNCA crea seguimiento (POST /seguimientos/).
 *   - Solo busca el cliente y reasigna el comercial (PUT /clientes/) vía
 *     asignarLead(), igual que para el resto de plataformas.
 *   - Si el cliente no existe todavía, se encola (cola de pendientes ya
 *     existente) y se reintenta hasta un máximo de 2h, tras lo cual desiste.
 *
 * 100% offline: se intercepta https.request (API de Inmovilla) y se sustituye
 * mailer.js por un stub, sin tocar la red ni credenciales reales.
 *
 * Ejecutar: node test/test-crm-inmovilla-pending.js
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
// dry-run OFF a propósito: queremos comprobar que POST /clientes/ y
// POST /seguimientos/ realmente NUNCA se invocan para leads de Inmovilla (no
// que se omiten solo porque el dry-run los bloquearía), y que el PUT de
// reasignación sí ocurre de verdad.
process.env.SIMULATION_MODE       = 'false';
process.env.INMOVILLA_DRY_RUN     = 'false';

// ──────────────────────────────────────────────────────────────
// Mock de mailer.js: asignarLead() notifica al agente y a Office Admin en
// cada reasignación; con dry-run OFF esas llamadas intentarían enviar un
// email real vía Resend. Las sustituimos por una versión que no toca la red.
// ──────────────────────────────────────────────────────────────
const path = require('path');
const mailerPath = require.resolve('../src/mailer.js');
const mailerCalls = []; // { type: 'agentNotification'|'officeAdminUpdate', to, subject }
require.cache[mailerPath] = {
  id: mailerPath,
  filename: mailerPath,
  loaded: true,
  exports: {
    sendAgentNotification: async (to, subject) => {
      mailerCalls.push({ type: 'agentNotification', to, subject });
      return { simulated: true };
    },
    sendOfficeAdminUpdate: async () => {
      mailerCalls.push({ type: 'officeAdminUpdate' });
      return { simulated: true };
    },
  },
};

// ──────────────────────────────────────────────────────────────
// Mock de guardiasReader.js: asignarPorGuardia() (Caso 6) lee el Excel de
// guardias desde Google Drive. Devolvemos una única guardia fija para que la
// resolución sea determinista sin tocar red ni credenciales de Google.
// ──────────────────────────────────────────────────────────────
const guardiasReaderPath = require.resolve('../src/guardiasReader.js');
require.cache[guardiasReaderPath] = {
  id: guardiasReaderPath,
  filename: guardiasReaderPath,
  loaded: true,
  exports: {
    getGuardiaDelDia: async () => ['AGENTE1'],
  },
};

// ──────────────────────────────────────────────────────────────
// Mock de la API de Inmovilla (https.request) — sin red real.
// ──────────────────────────────────────────────────────────────
const https = require('https');
const { EventEmitter } = require('events');

let clienteExiste = false;
let clienteData = {}; // campos adicionales del cliente devuelto (keycomercial, etiquetas, etc.)
const calls = []; // { method, path }

function fakeRequest(options, callback) {
  const method = options.method;
  const reqPath = options.path;
  const callEntry = { method, path: reqPath, body: null };
  calls.push(callEntry);

  let status = 404;
  let body = '';

  // BASE_URL de leadAssigner.js incluye el prefijo /api/v1 (p. ej.
  // "/api/v1/clientes/buscar/?email=..."), así que usamos includes()/endsWith()
  // en vez de igualdad exacta para no acoplar el mock a ese prefijo.
  if (method === 'GET' && reqPath.includes('/clientes/buscar/')) {
    if (clienteExiste) {
      status = 200;
      body = JSON.stringify({ cod_cli: 424242, ...clienteData });
    } else {
      status = 404;
      body = '';
    }
  } else if (method === 'POST' && reqPath.endsWith('/clientes/')) {
    status = 200;
    body = JSON.stringify({ cod_cli: 999999 });
  } else if (method === 'PUT' && reqPath.includes('/clientes/')) {
    status = 200;
    body = JSON.stringify({ ok: true });
  } else if (method === 'POST' && reqPath.endsWith('/seguimientos/')) {
    status = 200;
    body = JSON.stringify({ cod_seg: 555 });
  } else if (method === 'GET' && reqPath.includes('/propiedades/')) {
    status = 200;
    body = JSON.stringify([{ keyagente: 777, cod_ofe: 111 }]);
  }

  const res = new EventEmitter();
  res.statusCode = status;
  const req = new EventEmitter();
  req.write = (chunk) => { callEntry.body = chunk; };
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
const pendingAssignments = require('../src/pendingAssignments');
const {
  registrarLeadEnCRM,
  asignarLead,
  retryPendingAssignments,
  getPendingResolutionOutcome,
  determinarAgenteFinal,
  NON_INMOVILLA_PENDING_MAX_MS,
} = require('../src/leadAssigner');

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

function noCreateCalls(callsList) {
  return !callsList.some(c =>
    (c.method === 'POST' && c.path.endsWith('/clientes/')) ||
    (c.method === 'POST' && c.path.endsWith('/seguimientos/'))
  );
}

// IDs únicos por ejecución para no colisionar con datos previos en disco.
const RUN_ID = Date.now();
const TEST_EMAIL_PENDING = `lead-inmovilla-pending-${RUN_ID}@test.com`;
const TEST_EMAIL_EXISTE  = `lead-inmovilla-existe-${RUN_ID}@test.com`;
const TEST_EMAIL_GIVEUP  = `lead-inmovilla-giveup-${RUN_ID}@test.com`;
const TEST_EMAIL_DIRECTO = `lead-directo-${RUN_ID}@test.com`;
const TEST_EMAIL_CASO3 = `lead-caso3-${RUN_ID}@test.com`;
const TEST_EMAIL_GIVEUP_DIRECTO = `lead-directo-giveup-${RUN_ID}@test.com`;
const TEST_EMAIL_REUSE = `lead-reuse-cliente-${RUN_ID}@test.com`;
const TEST_EMAIL_IDEALISTA_CHAT = `lead-idealista-chat-${RUN_ID}@test.com`;
const TEST_EMAIL_IDEALISTA_CHAT_RACE = `lead-idealista-chat-race-${RUN_ID}@test.com`;
const TEST_EMAIL_REALESTATEAGENCY_TAGLESS = `lead-realestateagency-tagless-${RUN_ID}@test.com`;
const ALL_TEST_EMAILS = [
  TEST_EMAIL_PENDING, TEST_EMAIL_EXISTE, TEST_EMAIL_GIVEUP, TEST_EMAIL_DIRECTO,
  TEST_EMAIL_CASO3, TEST_EMAIL_GIVEUP_DIRECTO, TEST_EMAIL_REUSE, TEST_EMAIL_IDEALISTA_CHAT,
  TEST_EMAIL_IDEALISTA_CHAT_RACE, TEST_EMAIL_REALESTATEAGENCY_TAGLESS,
];

function removeTestEntriesFromQueue() {
  const marked = pendingAssignments.load().map(e =>
    ALL_TEST_EMAILS.includes(e.lead.email) ? { ...e, _resolved: true } : e
  );
  pendingAssignments.updatePending(marked);
}

(async () => {
  console.log('\n=== 1. registrarLeadEnCRM (Inmovilla): no toca la red, nunca crea nada ===');

  const leadPendiente = {
    name: 'Cliente Pendiente',
    email: TEST_EMAIL_PENDING,
    phone: null,
    propertyRef: '19999',
    platform: 'inmovilla',
    message: 'Interesado en la propiedad',
  };

  let outcome;
  calls.length = 0;
  await testAsync('registrarLeadEnCRM no lanza', async () => {
    outcome = await registrarLeadEnCRM(leadPendiente, 12345, { source: 'inmovilla' });
  });

  test('outcome.pendingCrm === true', () => assert(outcome.pendingCrm === true));
  test('outcome.cod_cli === null', () => assert(outcome.cod_cli === null));
  test('outcome.clienteNuevo === false', () => assert(outcome.clienteNuevo === false));
  test('outcome.seguimiento === null', () => assert(outcome.seguimiento === null));
  test('NO se hizo NINGUNA llamada HTTP (ni siquiera de búsqueda)', () =>
    assert(calls.length === 0, `llamadas: ${JSON.stringify(calls)}`));

  console.log('\n=== 2. Lead de Inmovilla SIN cliente previo: asignarLead lo encola ===');
  calls.length = 0;
  clienteExiste = false;

  let asignacion;
  await testAsync('asignarLead no lanza', async () => {
    asignacion = await asignarLead(leadPendiente, { responseSent: true, logPrefix: '[test]' });
  });
  test('asignarLead devuelve razon=cliente_no_encontrado_pendiente', () =>
    assert(asignacion.razon === 'cliente_no_encontrado_pendiente', JSON.stringify(asignacion)));
  test('NO se creó cliente ni seguimiento al encolar', () => assert(noCreateCalls(calls), JSON.stringify(calls)));

  test('se encoló una entrada pendiente para el lead', () => {
    const entries = pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_PENDING);
    assert(entries.length === 1, `entradas encontradas: ${entries.length}`);
    assert(entries[0].intent === 'property-agent', `intent=${entries[0].intent}`);
  });

  console.log('\n=== 3. Reintento: Inmovilla ya creó el cliente → solo reasignación, SIN seguimiento ===');
  calls.length = 0;
  clienteExiste = true;
  clienteData = {}; // sin keycomercial ni etiquetas → Caso 1 (reasigna al agente del inmueble)

  await testAsync('retryPendingAssignments no lanza', async () => {
    await retryPendingAssignments();
  });

  test('se llamó a PUT /clientes/ (reasignación) y NUNCA a POST /clientes/ ni /seguimientos/', () => {
    assert(calls.some(c => c.method === 'PUT' && c.path.includes('/clientes/')), `llamadas: ${JSON.stringify(calls)}`);
    assert(noCreateCalls(calls), `llamadas: ${JSON.stringify(calls)}`);
  });

  test('la entrada pendiente se resolvió y se eliminó de la cola', () => {
    const remaining = pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_PENDING);
    assert(remaining.length === 0, `quedan: ${remaining.length}`);
  });

  test('getPendingResolutionOutcome refleja la reasignación', () => {
    const res = getPendingResolutionOutcome(leadPendiente);
    assert(res && res.resolved === true, JSON.stringify(res));
    assert(res.result && res.result.accion === 'asignado', JSON.stringify(res));
  });

  console.log('\n=== 4. Lead de Inmovilla CON cliente ya existente: solo reasignación, sin encolar ni crear seguimiento ===');
  calls.length = 0;
  clienteExiste = true;
  clienteData = {};
  const leadExiste = { ...leadPendiente, email: TEST_EMAIL_EXISTE };

  let crmOutcome;
  await testAsync('registrarLeadEnCRM (cliente ya existe) sigue sin tocar la red', async () => {
    crmOutcome = await registrarLeadEnCRM(leadExiste, 12345, { source: 'inmovilla' });
  });
  test('registrarLeadEnCRM.pendingCrm === true incluso con cliente existente', () =>
    assert(crmOutcome.pendingCrm === true));
  test('registrarLeadEnCRM no hizo ninguna llamada HTTP', () => assert(calls.length === 0, JSON.stringify(calls)));

  await testAsync('asignarLead resuelve de inmediato (sin encolar)', async () => {
    asignacion = await asignarLead(leadExiste, { responseSent: true, logPrefix: '[test]' });
  });
  test('asignarLead reasigna (accion=asignado), no queda pendiente', () =>
    assert(asignacion.accion === 'asignado', JSON.stringify(asignacion)));
  test('se llamó a PUT /clientes/ y NUNCA a POST /clientes/ ni /seguimientos/', () => {
    assert(calls.some(c => c.method === 'PUT' && c.path.includes('/clientes/')), `llamadas: ${JSON.stringify(calls)}`);
    assert(noCreateCalls(calls), `llamadas: ${JSON.stringify(calls)}`);
  });
  test('no se encoló nada para este lead', () =>
    assert(pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_EXISTE).length === 0));

  console.log('\n=== 5. Reintento agotado: cliente de Inmovilla sigue sin existir tras 2h → desiste ===');
  const leadGiveup = { ...leadPendiente, email: TEST_EMAIL_GIVEUP };
  clienteExiste = false;
  calls.length = 0;
  mailerCalls.length = 0;

  await testAsync('asignarLead encola el lead2', async () => {
    asignacion = await asignarLead(leadGiveup, { responseSent: true, logPrefix: '[test]' });
  });
  test('lead2 queda pendiente', () => assert(asignacion.razon === 'cliente_no_encontrado_pendiente'));

  const entriesRaw = pendingAssignments.load();
  const idx = entriesRaw.findIndex(e => e.lead.email === TEST_EMAIL_GIVEUP);
  test('entrada del lead2 localizada para manipular savedAt', () => assert(idx !== -1));
  entriesRaw[idx].savedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(); // 3h atrás
  pendingAssignments.updatePending(entriesRaw);

  await testAsync('retryPendingAssignments desiste tras 2h sin cliente', async () => {
    await retryPendingAssignments();
  });

  test('la entrada del lead2 se elimina de la cola tras desistir', () => {
    const remaining = pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_GIVEUP);
    assert(remaining.length === 0, `quedan: ${remaining.length}`);
  });
  test('getPendingResolutionOutcome(lead2) marca gaveUp=true', () => {
    const res = getPendingResolutionOutcome(leadGiveup);
    assert(res && res.gaveUp === true, JSON.stringify(res));
  });
  test('no se creó/reasignó nada durante el desistimiento', () => assert(noCreateCalls(calls), JSON.stringify(calls)));
  test('GAP1: se envió alerta a info@realestateagency.example.com al desistir', () => {
    const alert = mailerCalls.find(c => c.type === 'agentNotification' && c.to === 'info@realestateagency.example.com');
    assert(alert, `mailerCalls: ${JSON.stringify(mailerCalls)}`);
    assert(/requiere gestión manual/i.test(alert.subject), alert.subject);
  });

  console.log('\n=== 6. Otras plataformas (no Inmovilla) siguen creando cliente + seguimiento igual que antes ===');
  calls.length = 0;
  clienteExiste = false;
  const leadDirecto = {
    name: 'Cliente Directo',
    email: TEST_EMAIL_DIRECTO,
    phone: null,
    propertyRef: null,
    platform: 'directo',
    message: 'Hola, quiero información',
  };

  await testAsync('registrarLeadEnCRM (directo) no lanza', async () => {
    outcome = await registrarLeadEnCRM(leadDirecto, null, { source: 'directo' });
  });
  test('outcome.pendingCrm === false para plataforma directo', () => assert(outcome.pendingCrm === false));
  test('SÍ se llamó a POST /clientes/ para plataforma directo', () =>
    assert(calls.some(c => c.method === 'POST' && c.path.endsWith('/clientes/')), `llamadas: ${JSON.stringify(calls)}`));
  test('SÍ se llamó a POST /seguimientos/ para plataforma directo', () =>
    assert(calls.some(c => c.method === 'POST' && c.path.endsWith('/seguimientos/')), `llamadas: ${JSON.stringify(calls)}`));
  test('GAP4: outcome.cliente queda poblado con el cod_cli recién creado', () =>
    assert(outcome.cliente && outcome.cliente.cod_cli === 999999, JSON.stringify(outcome.cliente)));

  console.log('\n=== 7. GAP1: plataforma no-Inmovilla también desiste tras su propio tope, con alerta ===');
  // Nota: usamos un propertyRef (aunque hoy ningún parser de plataforma
  // no-Inmovilla lo genera realmente) porque, desde el fix de "resolver por
  // guardia sin encolar", un lead no-Inmovilla SIN propertyRef ya no pasa
  // nunca por la cola — se resuelve al instante (ver test 10). La cola de
  // pendientes para no-Inmovilla solo queda como red de seguridad para el
  // caso con propertyRef (reasignación al agente del inmueble), que sigue
  // necesitando un cod_cli real para el PUT.
  const leadGiveupDirecto = {
    name: 'Cliente Directo Giveup',
    email: TEST_EMAIL_GIVEUP_DIRECTO,
    phone: null,
    propertyRef: '77777',
    platform: 'directo',
    message: 'Hola, quiero información',
  };
  clienteExiste = false;
  calls.length = 0;
  mailerCalls.length = 0;

  await testAsync('asignarLead encola el lead (cliente no encontrado)', async () => {
    asignacion = await asignarLead(leadGiveupDirecto, { responseSent: true, logPrefix: '[test]' });
  });
  test('queda pendiente con intent=property-agent', () =>
    assert(asignacion.razon === 'cliente_no_encontrado_pendiente' && asignacion.intent === 'property-agent', JSON.stringify(asignacion)));

  const entriesDirecto = pendingAssignments.load();
  const idxDirecto = entriesDirecto.findIndex(e => e.lead.email === TEST_EMAIL_GIVEUP_DIRECTO);
  test('entrada localizada para manipular savedAt', () => assert(idxDirecto !== -1));
  entriesDirecto[idxDirecto].savedAt = new Date(Date.now() - (NON_INMOVILLA_PENDING_MAX_MS + 60 * 60 * 1000)).toISOString();
  pendingAssignments.updatePending(entriesDirecto);

  await testAsync('retryPendingAssignments desiste tras el tope no-Inmovilla', async () => {
    await retryPendingAssignments();
  });

  test('la entrada se elimina de la cola tras desistir', () => {
    const remaining = pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_GIVEUP_DIRECTO);
    assert(remaining.length === 0, `quedan: ${remaining.length}`);
  });
  test('se envió alerta de gestión manual también para plataforma directo', () => {
    const alert = mailerCalls.find(c => c.type === 'agentNotification' && c.to === 'info@realestateagency.example.com');
    assert(alert, `mailerCalls: ${JSON.stringify(mailerCalls)}`);
  });

  console.log('\n=== 8. GAP3: Casos 3/4 (etiqueta útil + comercial propio) NO consultan /propiedades/ ===');
  calls.length = 0;
  clienteExiste = true;
  clienteData = { keycomercial: 100001, etiquetas: [{ nombre: 'Comprador' }] };
  const leadCaso3 = { ...leadPendiente, email: TEST_EMAIL_CASO3 };

  await testAsync('asignarLead resuelve caso 3 sin lanzar', async () => {
    asignacion = await asignarLead(leadCaso3, { responseSent: true, logPrefix: '[test]' });
  });
  test('resultado es caso 3 (mantiene comercial actual)', () =>
    assert(asignacion.caso === 3 && asignacion.razon === 'caso_3', JSON.stringify(asignacion)));
  test('NO se llamó a /propiedades/ para resolver el caso 3', () =>
    assert(!calls.some(c => c.path.includes('/propiedades/')), `llamadas: ${JSON.stringify(calls)}`));
  test('NO se hizo ningún PUT de reasignación (se mantiene el comercial actual)', () =>
    assert(!calls.some(c => c.method === 'PUT'), `llamadas: ${JSON.stringify(calls)}`));

  console.log('\n=== 9. GAP4: asignarLead reutiliza el cliente pasado por registrarLeadEnCRM (sin buscar de nuevo) ===');
  calls.length = 0;
  clienteExiste = true; // si asignarLead buscara igualmente, esto haría pasar el test por error
  clienteData = {}; // no se usará: el mock de arriba solo aplica si se llama fetchClienteBy
  const leadReuse = { ...leadPendiente, email: TEST_EMAIL_REUSE };
  const clientePreResuelto = { cod_cli: 777777, keycomercial: null, etiquetas: [] };

  await testAsync('asignarLead con opts.cliente no lanza', async () => {
    asignacion = await asignarLead(leadReuse, { responseSent: true, logPrefix: '[test]', cliente: clientePreResuelto });
  });
  test('NO se llamó a GET /clientes/buscar/ (se reutilizó el cliente pasado)', () =>
    assert(!calls.some(c => c.method === 'GET' && c.path.includes('/clientes/buscar/')), `llamadas: ${JSON.stringify(calls)}`));
  test('se reasignó usando el cod_cli del cliente reutilizado (Caso 1: sin keycomercial)', () =>
    assert(asignacion.accion === 'asignado' && asignacion.cod_cli === 777777, JSON.stringify(asignacion)));
  test('se llamó a PUT /clientes/ (sin id en la URL, cod_cli=777777 en el body)', () =>
    assert(
      calls.some(c => c.method === 'PUT' && c.path.endsWith('/clientes/') && JSON.parse(c.body || '{}').cod_cli === 777777),
      `llamadas: ${JSON.stringify(calls)}`
    ));

  console.log('\n=== 10. idealista_chat sin propertyRef: guardia previsualizada YA en el POST, sin PUT ni aviso a Office Admin ===');
  calls.length = 0;
  mailerCalls.length = 0;
  clienteExiste = false;
  const leadIdealistaChat = {
    name: 'Test Chat Lead',
    email: TEST_EMAIL_IDEALISTA_CHAT,
    // Con espacios y prefijo +34 a propósito: la API de Inmovilla devuelve
    // 406 "El valor de telefono1 debe ser numerico o null" si se manda tal
    // cual — telefonoParaCRM debe limpiarlo antes de meterlo en el body.
    phone: '+34 611 22 33 44',
    propertyRef: null,
    platform: 'idealista_chat',
    message: 'Estaba interesado en la compra de un piso',
  };

  let finalKcChat;
  await testAsync('determinarAgenteFinal no lanza', async () => {
    finalKcChat = await determinarAgenteFinal(leadIdealistaChat);
  });
  test('determinarAgenteFinal previsualiza el keycomercial de guardia (AGENTE1=100001)', () =>
    assert(finalKcChat === 100001, `finalKcChat=${finalKcChat}`));

  let crmOutcomeChat;
  await testAsync('registrarLeadEnCRM (idealista_chat) no lanza', async () => {
    crmOutcomeChat = await registrarLeadEnCRM(leadIdealistaChat, finalKcChat, { source: 'idealista_chat' });
  });
  test('el POST /clientes/ incluye el keycomercial de guardia ya resuelto', () =>
    assert(
      crmOutcomeChat.clienteBody && crmOutcomeChat.clienteBody.keycomercial === 100001,
      JSON.stringify(crmOutcomeChat.clienteBody)
    ));
  test('telefono1 en el body es numérico (no string con espacios/prefijo), sin ceros perdidos', () =>
    assert(
      crmOutcomeChat.clienteBody &&
      crmOutcomeChat.clienteBody.telefono1 === 611223344 &&
      typeof crmOutcomeChat.clienteBody.telefono1 === 'number',
      JSON.stringify(crmOutcomeChat.clienteBody)
    ));
  test('el POST /seguimientos/ queda vinculado al keyagente y al cliente recién creado (keyprospecto)', () =>
    assert(
      crmOutcomeChat.seguimientoBody &&
      crmOutcomeChat.seguimientoBody.keyagente === 100001 &&
      crmOutcomeChat.seguimientoBody.keyprospecto === crmOutcomeChat.cod_cli,
      JSON.stringify(crmOutcomeChat.seguimientoBody)
    ));

  await testAsync('asignarLead (reutilizando el cliente recién creado) no lanza', async () => {
    asignacion = await asignarLead(leadIdealistaChat, {
      responseSent: true,
      logPrefix: '[test]',
      cliente: crmOutcomeChat.cliente,
    });
  });
  test('NO devuelve razon=cliente_no_encontrado_pendiente (el mensaje engañoso de "guardado en pendientes" no debe aparecer)', () =>
    assert(asignacion.razon !== 'cliente_no_encontrado_pendiente', JSON.stringify(asignacion)));
  test('se resuelve por guardia (caso 6), ya asignado desde el POST (sin PUT)', () =>
    assert(
      asignacion.caso === 6 && asignacion.via === 'guardia' && asignacion.accion === 'asignado' && asignacion.yaAsignado === true,
      JSON.stringify(asignacion)
    ));
  test('NO se encoló ninguna entrada pendiente para este lead', () =>
    assert(pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_IDEALISTA_CHAT).length === 0));
  test('NO se hizo ningún PUT de reasignación (el keycomercial ya venía correcto del POST)', () =>
    assert(!calls.some(c => c.method === 'PUT'), `llamadas: ${JSON.stringify(calls)}`));
  test('se notificó al comercial de guardia (AGENTE1)', () => {
    const notif = mailerCalls.find(c => c.type === 'agentNotification' && c.to === 'agente1@demo-inmobiliaria.com');
    assert(notif, `mailerCalls: ${JSON.stringify(mailerCalls)}`);
  });
  test('NO se avisó a Office Admin (nada que reconciliar: el cliente nació ya asignado)', () =>
    assert(!mailerCalls.some(c => c.type === 'officeAdminUpdate'), `mailerCalls: ${JSON.stringify(mailerCalls)}`));

  console.log('\n=== 11. idealista_chat sin propertyRef, cliente aún no localizable (red de seguridad): sigue avisando a Office Admin ===');
  calls.length = 0;
  mailerCalls.length = 0;
  clienteExiste = false;
  const leadIdealistaChatRace = {
    name: 'Cliente Sin Localizar',
    email: TEST_EMAIL_IDEALISTA_CHAT_RACE,
    phone: null,
    propertyRef: null,
    platform: 'idealista_chat',
    message: 'Hola, quiero información',
  };

  await testAsync('asignarLead sin opts.cliente (registrarLeadEnCRM no llegó a tiempo) no lanza', async () => {
    asignacion = await asignarLead(leadIdealistaChatRace, { responseSent: true, logPrefix: '[test]' });
  });
  test('se resuelve por guardia en el acto igualmente, sin encolar', () =>
    assert(asignacion.caso === 6 && asignacion.via === 'guardia' && !asignacion.yaAsignado, JSON.stringify(asignacion)));
  test('NO se encoló ninguna entrada pendiente para este lead', () =>
    assert(pendingAssignments.load().filter(e => e.lead.email === TEST_EMAIL_IDEALISTA_CHAT_RACE).length === 0));
  test('SÍ se avisó a Office Admin (aún no se sabe si el cliente nacerá con este keycomercial)', () =>
    assert(mailerCalls.some(c => c.type === 'officeAdminUpdate'), `mailerCalls: ${JSON.stringify(mailerCalls)}`));

  console.log('\n=== 12. BUG FIX: cliente YA existente sin etiqueta útil → determinarAgenteFinal SÍ previsualiza guardia ===');
  // Antes del fix, esta rama devolvía null (firma institucional por
  // defecto en la respuesta al cliente) aunque procesarCaso6/asignarPorGuardia
  // resolviera correctamente por guardia unos segundos después — divergencia
  // real detectada en producción con un lead de realestateagency_web_directo cuyo
  // email/teléfono ya existía en el CRM (de un contacto previo) sin ninguna
  // etiqueta útil (Comprador/Arrendatario/Vendedor). El bug es de
  // determinarAgenteFinal, no de una plataforma concreta — se reproduce igual
  // para cualquier plataforma no-Inmovilla.
  calls.length = 0;
  clienteExiste = true;
  clienteData = {}; // cliente existente, sin keycomercial ni etiquetas → sin tag útil
  const leadRealEstateAgencyTagless = {
    name: 'Cliente Sin Etiqueta',
    email: TEST_EMAIL_REALESTATEAGENCY_TAGLESS,
    phone: null,
    propertyRef: null,
    platform: 'realestateagency_web_directo',
    message: 'Estaría interesado en la compra de un piso',
  };

  let finalKcTagless;
  await testAsync('determinarAgenteFinal no lanza', async () => {
    finalKcTagless = await determinarAgenteFinal(leadRealEstateAgencyTagless);
  });
  test('determinarAgenteFinal previsualiza el keycomercial de guardia (AGENTE1=100001), NO devuelve null', () =>
    assert(finalKcTagless === 100001, `finalKcTagless=${finalKcTagless}`));

  await testAsync('asignarLead (mismo lead) también resuelve por guardia — misma elección que la previsualización', async () => {
    asignacion = await asignarLead(leadRealEstateAgencyTagless, { responseSent: true, logPrefix: '[test]' });
  });
  test('asignarLead confirma el mismo keycomercial que determinarAgenteFinal previsualizó (sin divergencia firma/asignación)', () =>
    assert(
      asignacion.caso === 6 && asignacion.via === 'guardia' && asignacion.keycomercial === finalKcTagless,
      JSON.stringify(asignacion)
    ));

  // ── Limpieza: no dejar entradas de prueba en la cola persistente ──────────
  removeTestEntriesFromQueue();

  console.log(`\n=== Resultado: ${passed} OK, ${failed} FALLIDOS ===\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
