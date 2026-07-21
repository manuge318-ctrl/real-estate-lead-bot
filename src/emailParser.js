'use strict';

const { parse } = require('node-html-parser');
const logger = require('./logger');

// ──────────────────────────────────────────────────────────────
// Patrones de detección de origen
// ──────────────────────────────────────────────────────────────

const PLATFORM_PATTERNS = {
  inmovilla: [
    /inmovilla\.com/i,
    // Asunto canónico: "Nuevo mensaje ... sobre tu inmueble"
    // Se evalúa sobre subject únicamente en detectPlatform
  ],
  idealista: [
    /idealista\.com/i,
    /noreply@idealista/i,
    /leads@idealista/i,
    /contacto.*idealista/i,
    /nuevo contacto.*idealista/i,
    /ha contactado contigo en idealista/i,
    /idealista.*interesado/i,
    /idealista\s*-\s*contacto/i,
  ],
  fotocasa: [
    /fotocasa\.es/i,
    /noreply@fotocasa/i,
    /leads@fotocasa/i,
    /contacto.*fotocasa/i,
    /nuevo lead.*fotocasa/i,
    /ha contactado contigo en fotocasa/i,
    /fotocasa.*interesado/i,
    /fotocasa\s*-\s*contacto/i,
  ],
  spainhouses: [
    /spainhouses\.net/i,
    /contactos@spainhouses/i,
  ],
};

// ──────────────────────────────────────────────────────────────
// SpainHouses (contactos@spainhouses.net)
// Notificación de "Nuevo Contacto a tu perfil profesional". Sin propertyRef
// (es contacto al perfil, no a un anuncio concreto). Tabla estructurada con
// labels: Fecha, Nombre, País, Idioma, Teléfono, Email, Observaciones.
// ──────────────────────────────────────────────────────────────

const SPAINHOUSES_FROM = 'contactos@spainhouses.net';

// ──────────────────────────────────────────────────────────────
// Fotocasa forwarded via Inmovilla
// Subject: "Contacto para ... con referencia XXXXX - De Fotocasa :app"
// Body:    "A [nombre] le interesa tu anuncio ..., con referencia XXXXX"
//          Table rows: Nombre / Teléfono / Email / Mensaje
// ──────────────────────────────────────────────────────────────

/**
 * Heurística: ¿el nombre extraído parece un nick de portal (silviucapl, juan23)
 * en vez de un nombre real de persona ("Juan Pérez")?
 */
function looksLikeNick(name) {
  if (!name) return false;
  const n = String(name).trim();
  if (!n) return false;
  // Contiene dígitos → nick
  if (/\d/.test(n)) return true;
  // Una sola palabra en minúsculas (sin mayúscula inicial) → nick
  if (!/\s/.test(n) && n === n.toLowerCase() && n.length >= 4) return true;
  return false;
}

/**
 * Busca patrones de auto-presentación en el cuerpo del email y devuelve el
 * candidato a nombre real. Solo se invoca cuando looksLikeNick(subjectName)
 * es true, así que conservamos el original si no encontramos nada claro.
 *
 * Devuelve string o null. La validación final ("¿esto es un nombre real?")
 * la hace anthropicClient.isPersonName en el caller.
 */
function findNameCandidateInBody(bodyText) {
  if (!bodyText) return null;
  const text = String(bodyText).slice(0, 2000); // límite por seguridad

  // Patrones ordenados de más explícito a menos. La captura es 1-4 palabras
  // que empiecen por mayúscula (típico nombre/apellido).
  const PATTERNS = [
    /(?:mi\s+nombre\s+es|me\s+llamo)\s+([A-ZÁÉÍÓÚÑ][\wáéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+){0,3})/i,
    /(?:buenos\s+d[ií]as|buenas\s+(?:tardes|noches))[,.\s]+soy\s+([A-ZÁÉÍÓÚÑ][\wáéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+){0,3})/i,
    /(?:hola[,.\s]+)?soy\s+([A-ZÁÉÍÓÚÑ][\wáéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñ]+){0,3})/i,
  ];

  for (const re of PATTERNS) {
    const m = text.match(re);
    if (m && m[1]) {
      const candidate = m[1].trim();
      if (candidate.length >= 2 && candidate.length <= 60) return candidate;
    }
  }
  return null;
}

const FOTOCASA_VIA_INMOVILLA = /fotocasa|habitaclia/i;
const FOTOCASA_BODY_INTRO    = /[Aa]\s+\S.+?\s+le\s+interesa\s+tu\s+anuncio/i;

function isFotocasaViaInmovilla(subject, rawHtml) {
  return FOTOCASA_VIA_INMOVILLA.test(subject) || FOTOCASA_BODY_INTRO.test(rawHtml);
}

// Detecta si el email de Habitaclia/Fotocasa es una notificación de
// llamada no atendida (no tiene email del cliente, solo teléfono).
const LLAMADA_NO_ATENDIDA_RE = /NO\s+ATENDIDA|llamada\s+no\s+atendida/i;

function isLlamadaNoAtendida(rawHtml) {
  return LLAMADA_NO_ATENDIDA_RE.test(rawHtml);
}

function parseFotocasaBody(rawHtml, subject) {
  // Ref: prefer subject "con referencia XXXXX"
  const propertyRef = (subject.match(/con\s+referencia\s+(\d+)/i) || [])[1] || null;

  // Extract table key/value pairs from HTML before stripping
  const tableData = {};
  try {
    const root = parse(rawHtml);
    for (const row of root.querySelectorAll('tr')) {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) {
        const key = cells[0].text.trim().replace(/:$/, '').toLowerCase();
        const val = cells[1].text.trim();
        if (key) tableData[key] = val;
      }
    }
  } catch { /* fall through */ }

  const bodyText = stripHtml(rawHtml);

  // Name: "A [nombre] le interesa tu anuncio"
  const nameRaw   = (bodyText.match(/\b[Aa]\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñA-ZÁÉÍÓÚÑ\s]+?)\s+le\s+interesa\s+tu\s+anuncio/) || [])[1];
  const buyerName = (nameRaw && nameRaw.trim()) || tableData['nombre'] || null;

  // Email: table cell is the safest source (avoids text-concatenation artifacts)
  const rawEmail  = tableData['email'] || tableData['e-mail'] || '';
  const emailClean = (rawEmail.match(/([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/) || [])[1] || null;

  // Phone: table cell; discard placeholder
  const rawPhone = tableData['teléfono'] || tableData['telefono'] || tableData['móvil'] || '';
  const phone    = /no especificado/i.test(rawPhone) ? null : (rawPhone || null);

  // Message: table cell
  const message = tableData['mensaje'] || tableData['message'] || null;

  // Ref fallback: body text
  const bodyRef = (bodyText.match(/con\s+referencia\s+(\d+)/i) || [])[1] || null;

  return { buyerName, email: emailClean, phone, message, propertyRef: propertyRef || bodyRef };
}

/**
 * Parser para notificaciones de llamada no atendida de Habitaclia/Fotocasa.
 * El cliente llamó pero no fue atendido. El email solo contiene el teléfono,
 * la ref del inmueble y la fecha/hora de la llamada. Sin nombre ni email
 * del cliente.
 */
function parseLlamadaNoAtendidaBody(rawHtml, subject) {
  const propertyRef = (subject.match(/con\s+referencia\s+([\w_]+)/i) || [])[1] || null;

  const tableData = {};
  try {
    const root = parse(rawHtml);
    for (const row of root.querySelectorAll('tr')) {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) {
        const key = normalizeLabel(cells[0].text);
        const val = cells[1].text.trim();
        if (key && val) tableData[key] = val;
      }
    }
  } catch { /* fall through */ }

  const phone = tableData['telefono'] || tableData['tel'] || null;
  const fechaHora = tableData['dia y hora'] || tableData['fecha'] || null;

  // Ref fallback desde tabla si no vino en el subject
  const refFromTable = (() => {
    for (const [, v] of Object.entries(tableData)) {
      const m = v.match(/Referencia:\s*([\w_]+)/i);
      if (m) return m[1];
    }
    return null;
  })();

  return {
    buyerName: null,
    email: null,
    phone,
    propertyRef: propertyRef || refFromTable,
    message: fechaHora ? `Llamada no atendida el ${fechaHora}` : 'Llamada no atendida',
  };
}

// Normaliza el label de una celda de tabla (lowercase, sin acentos, sin
// signos de puntuación finales) para mapear "Teléfono:" → "telefono".
function normalizeLabel(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[:\s]+$/, '')
    .trim();
}

/**
 * Parser dedicado para emails de SpainHouses (contactos@spainhouses.net).
 * El body es una tabla con filas <tr> de dos celdas: label | valor.
 * Labels esperados: Fecha, Nombre, País, Idioma, Teléfono, Email, Observaciones.
 *
 * Devuelve { buyerName, email, phone, message } con `null` en lo no encontrado.
 * Elimina el sufijo "[Traducir]" / "[Translate]" que SpainHouses añade junto
 * a Observaciones para enlazar al traductor.
 */
function parseSpainhousesBody(rawHtml, subject) {
  const tableData = {};
  try {
    const root = parse(rawHtml);
    for (const row of root.querySelectorAll('tr')) {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) {
        const key = normalizeLabel(cells[0].text);
        const val = cells[1].text.trim();
        if (key && val) tableData[key] = val;
      }
    }
  } catch { /* fall through al fallback regex */ }

  const bodyText = stripHtml(rawHtml);

  // Fallback regex sobre bodyText cuando la tabla no fue parseable.
  function fromRegex(labelAlts) {
    for (const label of labelAlts) {
      const re = new RegExp(`${label}\\s*[:\\-]?\\s*([^\\n\\r]+?)(?=\\s+(?:Fecha|Nombre|Pa[ií]s|Idioma|Tel[eé]fono|Email|E-?mail|Observaciones|Observacion)\\s*[:\\-]|$)`, 'i');
      const m = bodyText.match(re);
      if (m && m[1]) return m[1].trim();
    }
    return null;
  }

  const buyerName =
    tableData['nombre'] ||
    fromRegex(['Nombre']);

  const rawEmail =
    tableData['email'] ||
    tableData['e-mail'] ||
    fromRegex(['Email', 'E-?mail']) ||
    '';
  const email = (rawEmail.match(/([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/) || [])[1] || null;

  const phone =
    tableData['telefono'] ||
    tableData['tel'] ||
    fromRegex(['Tel[eé]fono', 'Tel']) ||
    null;

  // Intento directo sobre el texto plano: buscar "Observaciones:" y
  // capturar todo hasta el siguiente bloque de navegación/pie del email.
  // Más fiable que la tabla HTML cuando el mensaje contiene URLs.
  let message = null;
  try {
    const obsMatch = bodyText.match(
      /Observaciones\s*:\s*([\s\S]+?)(?=\n\s*(?:Responder|SpainHouses|©|\[Traducir)|\s*$)/i
    );
    if (obsMatch) {
      message = obsMatch[1]
        .replace(/\[\s*(?:traducir|translate)\s*[^\]]*\]/gi, '')
        .replace(/https?:\/\/[^\s]+/gi, '')
        .replace(/\s+/g, ' ')
        .trim() || null;
    }
  } catch { /* fall through */ }

  if (!message) {
    message =
      tableData['observaciones'] ||
      tableData['observacion'] ||
      fromRegex(['Observaciones', 'Observacion']) ||
      null;
  }

  return { buyerName: buyerName || null, email, phone, message };
}

// ──────────────────────────────────────────────────────────────
// Inmovilla "Nuevo mensaje" body — formato sin labels.
// Tras stripHtml el body queda como:
//   "...Tienes un nuevo mensaje que espera tu respuesta [NOMBRE] [TELÉFONO?]
//    [EMAIL] [MENSAJE] Responder desde idealista/tools [DESC INMUEBLE]Ref. [REF]..."
// El teléfono es opcional (el comprador puede no dejarlo). El delimitador
// "Responder desde" marca el fin del mensaje del cliente; todo lo posterior
// (datos del inmueble, legal, pie de Idealista) NO forma parte del mensaje.
// ──────────────────────────────────────────────────────────────

const RESPONDER_DESDE_RE = /Responder\s+desde\b/i;
const EMAIL_RE = /([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/;
const PHONE_BEFORE_EMAIL_RE = /(\d[\d\s]{5,20}\d)\s*$/;

function parseInmovillaBody(bodyText) {
  // Ancla final obligatoria: el botón "Responder desde idealista/tools" delimita
  // el fin del mensaje del comprador. Sin ella no podemos garantizar dónde
  // termina el texto real, así que devolvemos null en vez de capturar de más.
  const respMatch = bodyText.match(RESPONDER_DESDE_RE);
  if (!respMatch) return { phone: null, email: null, message: null };

  const head = bodyText.slice(0, respMatch.index);

  const emailMatch = head.match(EMAIL_RE);
  if (!emailMatch) return { phone: null, email: null, message: null };

  const email = emailMatch[1];
  const emailIdx = head.indexOf(email);
  const beforeEmail = head.slice(0, emailIdx);

  let phone = null;
  const phoneMatch = beforeEmail.match(PHONE_BEFORE_EMAIL_RE);
  if (phoneMatch) {
    const phoneRaw = phoneMatch[1].trim().replace(/\s+/g, ' ');
    if (/^\d[\d\s]+\d$/.test(phoneRaw)) phone = phoneRaw;
  }

  const messageRaw = head.slice(emailIdx + email.length).replace(/\s+/g, ' ').trim();
  const message = messageRaw || null;

  return { phone, email, message };
}

// ──────────────────────────────────────────────────────────────
// Idealista "oficina online" — chat general del cliente en su perfil
// profesional (NO sobre un anuncio concreto). Mismo remitente que los
// mensajes de Idealista sobre un inmueble (reply@idealista.com) pero
// asunto distinto ("... desde tu oficina online" en vez de "... sobre tu
// inmueble") y, crucialmente, el ORDEN de los campos en el cuerpo es
// distinto: nombre, EMAIL, TELÉFONO, mensaje (en el formato de inmueble
// concreto el teléfono va justo ANTES del email — ver parseInmovillaBody).
// Sin propertyRef por definición: no hay inmueble asociado.
// ──────────────────────────────────────────────────────────────

const IDEALISTA_CHAT_SUBJECT_NAME = /\bde\s+(.+?)\s+desde\s+tu\s+oficina\s+online/i;
// Teléfono español típico: 9 dígitos, opcionalmente agrupados con espacios/
// puntos/guiones (p. ej. "611 22 33 44"). A diferencia de PHONE_BEFORE_EMAIL_RE
// (anclado al final de una cadena), aquí el teléfono puede ir seguido de más
// texto (el mensaje), así que no anclamos al final.
const PHONE_STANDALONE_RE = /(\d(?:[\s.\-]?\d){8,11})/;

function parseIdealistaChatSubject(subject) {
  const nameMatch = subject.match(IDEALISTA_CHAT_SUBJECT_NAME);
  return { buyerName: nameMatch ? nameMatch[1].trim() : null };
}

function parseIdealistaChatBody(bodyText) {
  // Mismo delimitador final que el formato de inmueble concreto: todo lo
  // posterior a "Responder desde idealista/tools" es legal/pie, no mensaje.
  const respMatch = bodyText.match(RESPONDER_DESDE_RE);
  if (!respMatch) return { phone: null, email: null, message: null };

  const head = bodyText.slice(0, respMatch.index);

  const emailMatch = head.match(EMAIL_RE);
  if (!emailMatch) return { phone: null, email: null, message: null };

  const email = emailMatch[1];
  const emailIdx = head.indexOf(email);
  const afterEmail = head.slice(emailIdx + email.length);

  let phone = null;
  const phoneMatch = afterEmail.match(PHONE_STANDALONE_RE);
  if (phoneMatch) {
    phone = phoneMatch[1].trim().replace(/\s+/g, ' ');
  }

  const afterPhone = phone
    ? afterEmail.slice(afterEmail.indexOf(phoneMatch[0]) + phoneMatch[0].length)
    : afterEmail;
  const message = afterPhone.replace(/\s+/g, ' ').trim() || null;

  return { phone, email, message };
}

// ──────────────────────────────────────────────────────────────
// Inmovilla "Respuesta de X" — el comprador responde a un primer
// contacto. Body típico (tras stripHtml):
//   "...Tienes nuevos mensajes que esperan tu respuesta [NOMBRE]
//    [TELÉFONO] Mensajes de [NOMBRE] nuevos [MENSAJE] Responder
//    [DESC INMUEBLE] Ref. [REF] ..."
// El email del comprador NO aparece en este formato.
// ──────────────────────────────────────────────────────────────

const INMOVILLA_RESPUESTA_SUBJECT = /^\s*respuesta\s+de\s+(.+?)\s+sobre\s+tu\s+inmueble/i;

// Formularios de contacto de la web de RealEstateAgency: llegan vía Inmovilla con
// remitente noreply1@inmovilla.com y asunto del tipo
// "Formulario de contacto - realestateagency.example.com :app". El cuerpo es una
// tabla estructurada (Datos personales / Propiedad / Mensaje) — parser
// dedicado en parseRealEstateAgencyFormBody.
const REALESTATEAGENCY_FORM_SUBJECT_RE = /(?:formulario\s+de\s+contacto|petici[oó]n\s+de\s+cita).*realestateagency\.example\.com/i;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseRespuestaBody(rawHtml, subject) {
  const bodyText = stripHtml(rawHtml);

  const nameMatch = subject.match(INMOVILLA_RESPUESTA_SUBJECT);
  const buyerName = nameMatch ? nameMatch[1].trim() : null;

  // Teléfono: secuencia de dígitos y espacios. Si tenemos el nombre, anclamos
  // a "[nombre] [teléfono]" para evitar capturar números de la dirección/precio.
  let phone = null;
  if (buyerName) {
    const re = new RegExp(`\\b${escapeRegex(buyerName)}\\s+(\\d[\\d\\s]{5,20}\\d)\\b`, 'i');
    const m = bodyText.match(re);
    if (m) phone = m[1].trim().replace(/\s+/g, ' ');
  }
  if (!phone) {
    const m = bodyText.match(/\b(\d[\d\s]{5,20}\d)\b/);
    if (m) phone = m[1].trim().replace(/\s+/g, ' ');
  }

  // Referencia: "Ref. XXXXX"
  const refMatch = bodyText.match(/Ref\.\s*(\d+)/i);
  const propertyRef = refMatch ? refMatch[1] : null;

  // Mensaje: entre "Mensajes de [nombre] nuevos" y "Responder".
  let message = null;
  if (buyerName) {
    const re = new RegExp(
      `Mensajes\\s+de\\s+${escapeRegex(buyerName)}\\s+nuevos\\s+([\\s\\S]+?)\\s+Responder\\b`,
      'i'
    );
    const m = bodyText.match(re);
    if (m) {
      message = m[1]
        // Limpiar el prefijo "Mensajes de [nombre] nuevos" si quedó pegado
        // al inicio del mensaje (ocurre cuando el HTML aplana el espaciado)
        .replace(/^Mensajes\s+de\s+.+?\s+nuevos\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  if (!message && phone) {
    const re = new RegExp(`${escapeRegex(phone)}\\s+([\\s\\S]+?)\\s+Responder\\b`, 'i');
    const m = bodyText.match(re);
    if (m) {
      message = m[1]
        .replace(/^Mensajes\s+de\s+.+?\s+nuevos\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }

  return { buyerName, phone, propertyRef, message };
}

// ──────────────────────────────────────────────────────────────
// Formulario de contacto de la web de RealEstateAgency (vía Inmovilla).
// Cuerpo estructurado con tres bloques etiquetados:
//   Datos personales:
//     Nombre: ...
//     Email: ...
//     Telefono: ...
//   Propiedad:
//     Referencia: ...
//   Mensaje:
//     <texto libre hasta el final>
// El parser intenta primero la tabla HTML (label/valor) y cae a un parseo
// línea-a-línea sobre stripHtml si el HTML no es tabular.
// ──────────────────────────────────────────────────────────────

// Captura el valor que sigue a "Label:" parando en el siguiente label
// conocido o al final del texto. Necesario porque stripHtml suele aplastar
// el body a una sola línea (los <div> se vuelven espacios), por lo que un
// terminador "\n" no funciona. El \b previene matchear "Tel" dentro de
// "Telefono".
const NEXT_FORM_LABEL =
  '(?:Nombre|Email|E-?mail|Tel[eé]fono|Telefono|Tel|Referencia|Ref|Mensaje|Observaciones|Propiedad|Datos\\s+personales)\\s*:';

function matchLabel(text, label) {
  const re = new RegExp(
    `\\b${label}\\b\\s*:?\\s*(.+?)(?=\\s+${NEXT_FORM_LABEL}|\\s*$)`,
    'i'
  );
  const m = text.match(re);
  return m ? m[1].trim() : null;
}

function parseRealEstateAgencyFormBody(rawHtml, subject) {
  // Intento 1: parseo de tabla key/valor (HTML estructurado).
  const tableData = {};
  try {
    const root = parse(rawHtml);
    for (const row of root.querySelectorAll('tr')) {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) {
        const key = normalizeLabel(cells[0].text);
        const val = cells[1].text.trim();
        if (key && val) tableData[key] = val;
      }
    }
  } catch { /* fall through */ }

  // Intento 1.5: parseo línea a línea sobre el texto plano.
  // Necesario cuando rawHtml llega sin tabla HTML pero con formato
  // "Label: Valor\n" (caso del formulario web de RealEstateAgency).
  // matchLabel usa regex que no cruza \n, así que no alcanza campos
  // que estén en líneas separadas al label.
  const lineMap = {};
  try {
    // stripHtml colapsa los elementos de bloque (<div>, <p>, <h2>) en una
    // sola línea, perdiendo la separación entre campos. En su lugar,
    // insertamos \n antes de cada elemento de bloque para preservar la
    // estructura línea a línea del formulario.
    const plainForLines = rawHtml
      .replace(/<\/?(p|div|h[1-6]|br)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ').replace(/&#\d+;/g, '').replace(/&[a-z]+;/gi, '');
    const plainLines = plainForLines.split('\n').map(l => l.trim()).filter(Boolean);
    for (const line of plainLines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx < 1 || colonIdx > 30) continue;
      const key = normalizeLabel(line.slice(0, colonIdx));
      const val = line.slice(colonIdx + 1).trim();
      if (key && val) lineMap[key] = val;
    }
  } catch { /* fall through */ }

  const bodyText = stripHtml(rawHtml);

  // Intento 2: parseo línea-a-línea sobre el texto plano. La regex pide
  // "Label:" en una línea propia para evitar matchear sub-strings.
  const fromLine = (label) => matchLabel(bodyText, label);

  const buyerName =
    lineMap['nombre'] ||
    tableData['nombre'] ||
    fromLine('Nombre') ||
    null;

  const rawEmail =
    lineMap['email'] || lineMap['e-mail'] ||
    tableData['email'] || tableData['e-mail'] ||
    fromLine('Email') ||
    fromLine('E-?mail') ||
    '';
  const email = (rawEmail.match(EMAIL_RE) || [])[1] || null;

  const phone =
    lineMap['telefono'] || lineMap['tel'] ||
    tableData['telefono'] || tableData['tel'] ||
    fromLine('Tel[eé]fono') ||
    fromLine('Tel') ||
    null;

  const propertyRef =
    lineMap['referencia'] || lineMap['ref'] ||
    tableData['referencia'] || tableData['ref'] ||
    fromLine('Referencia') ||
    fromLine('Ref') ||
    null;

  // Mensaje: todo el texto que sigue a la etiqueta "Mensaje:" hasta el final
  // del cuerpo (o hasta un pie de email del relay si lo detectamos). Usamos
  // [\s\S] para permitir saltos de línea dentro del mensaje.
  let message = lineMap['mensaje'] || lineMap['observaciones'] ||
    tableData['mensaje'] || tableData['observaciones'] || null;
  if (!message) {
    const m = bodyText.match(/Mensaje\s*:?\s*([\s\S]+?)$/i);
    if (m) {
      message = m[1]
        // Cortar pies/relay típicos de Inmovilla si aparecen al final.
        .split(/\n\s*(?:Inmovilla|Este mensaje|Aviso legal|Para responder)/i)[0]
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  if (message) message = message || null;

  return { buyerName, email, phone, propertyRef, message: message || null };
}

// ──────────────────────────────────────────────────────────────
// Patrones de extracción del ASUNTO (Inmovilla)
// "Nuevo mensaje (con perfil) de NOMBRE sobre tu inmueble, con ref: REF, DESC"
// ──────────────────────────────────────────────────────────────

// Captura el nombre del comprador entre "de " y " sobre tu inmueble"
const INMOVILLA_SUBJECT_NAME = /\bde\s+(.+?)\s+sobre\s+tu\s+inmueble/i;
// Captura la referencia tras "con ref:"
const INMOVILLA_SUBJECT_REF  = /con\s+ref:\s*([^,\n]+)/i;
// Captura la descripción del inmueble tras la ref (todo lo que sigue a la primera coma después de ref)
const INMOVILLA_SUBJECT_DESC = /con\s+ref:[^,]+,\s*(.+)$/i;

// ──────────────────────────────────────────────────────────────
// Patrones de extracción del CUERPO
// ──────────────────────────────────────────────────────────────

const FIELD_PATTERNS = {
  name: [
    /nombre[:\s]+([^\n<]+)/i,
    /name[:\s]+([^\n<]+)/i,
    /cliente[:\s]+([^\n<]+)/i,
    /contacto[:\s]+([^\n<]+)/i,
    /de parte de[:\s]+([^\n<]+)/i,
    /usuario[:\s]+([^\n<]+)/i,
    /<td[^>]*>Nombre<\/td>\s*<td[^>]*>([^<]+)<\/td>/i,
    /<td[^>]*>name<\/td>\s*<td[^>]*>([^<]+)<\/td>/i,
  ],
  email: [
    /e[\s-]?mail[:\s]+([^\s<\n]+@[^\s<\n]+)/i,
    /correo[:\s]+([^\s<\n]+@[^\s<\n]+)/i,
    /email de contacto[:\s]+([^\s<\n]+@[^\s<\n]+)/i,
    /([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/,
  ],
  phone: [
    /tel[eé]fono[:\s]+([\d\s\+\-\(\)]{7,15})/i,
    /m[oó]vil[:\s]+([\d\s\+\-\(\)]{7,15})/i,
    /phone[:\s]+([\d\s\+\-\(\)]{7,15})/i,
    /tel[:\s]+([\d\s\+\-\(\)]{7,15})/i,
  ],
  property: [
    /propiedad[:\s]+([^\n<]+)/i,
    /inmueble[:\s]+([^\n<]+)/i,
    /anuncio[:\s]+([^\n<]+)/i,
    /referencia[:\s]+([^\n<]+)/i,
    /ref[:\s]+([^\n<]{3,60})/i,
    /piso[:\s]+([^\n<]+)/i,
    /casa[:\s]+([^\n<]+)/i,
    /apartamento[:\s]+([^\n<]+)/i,
    /(https?:\/\/(?:www\.)?(?:idealista|fotocasa|inmovilla)\.(?:com|es)\/[^\s"<]{10,})/i,
    /ha contactado por[:\s]+([^\n<]+)/i,
    /interesado en[:\s]+([^\n<]+)/i,
    /consulta sobre[:\s]+([^\n<]+)/i,
    /sobre el inmueble[:\s]+([^\n<]+)/i,
    /sobre la propiedad[:\s]+([^\n<]+)/i,
  ],
  message: [
    /mensaje[:\s]+([\s\S]{10,500}?)(?:\n\n|\r\n\r\n|$)/i,
    /comentario[:\s]+([\s\S]{10,500}?)(?:\n\n|\r\n\r\n|$)/i,
    /consulta[:\s]+([\s\S]{10,500}?)(?:\n\n|\r\n\r\n|$)/i,
  ],
};

// ──────────────────────────────────────────────────────────────
// Dominios de portales (para excluir sus emails de los leads)
// ──────────────────────────────────────────────────────────────

const PORTAL_DOMAINS = [
  'idealista.com', 'fotocasa.es', 'inmovilla.com',
  'habitaclia.com', 'pisos.com', 'spainhouses.net',
];

function isPortalEmail(address) {
  const domain = (address.split('@')[1] || '').toLowerCase();
  return PORTAL_DOMAINS.some(d => domain === d || domain.endsWith('.' + d));
}

// ──────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────

function stripHtml(html) {
  try {
    const root = parse(html);
    root.querySelectorAll('script, style').forEach(el => el.remove());
    return root.text.replace(/\s{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    return html.replace(/<[^>]+>/g, ' ').replace(/\s{2,}/g, ' ').trim();
  }
}

function extractField(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      return match[1].trim().replace(/\s+/g, ' ');
    }
  }
  return null;
}

// ──────────────────────────────────────────────────────────────
// Detección de plataforma
// ──────────────────────────────────────────────────────────────

function detectPlatform(email) {
  const subject     = email.subject || '';
  const fromAddress = email.from?.emailAddress?.address || '';
  const fromName    = email.from?.emailAddress?.name    || '';
  const bodyPreview = (email.body?.content || '').substring(0, 200);

  logger.info(`  [parser] Asunto: "${subject}" | De: ${fromAddress} | Body(200): "${bodyPreview.replace(/\s+/g, ' ')}"`);

  // SpainHouses: detección por remitente exacto. El parser dedicado en
  // parseLeadEmail extrae los datos de la tabla del email.
  if (fromAddress.toLowerCase() === SPAINHOUSES_FROM) {
    logger.info(`  [parser] Plataforma detectada: spainhouses (sender=${fromAddress})`);
    return 'spainhouses';
  }

  // Inmovilla: remitente contiene "inmovilla.com" O asunto tiene
  // "Nuevo mensaje" + "sobre tu inmueble"
  const isInmovillaSender  = /inmovilla\.com/i.test(fromAddress) || /inmovilla\.com/i.test(fromName);
  const isInmovillaSubject = /nuevo mensaje/i.test(subject) && /sobre tu inmueble/i.test(subject);

  if (isInmovillaSender || isInmovillaSubject) {
    // Filtrar newsletters y emails que no son leads de clientes.
    // "formulario de contacto" cubre los leads que envía la web de RealEstateAgency
    // a través del relay de Inmovilla; sin esto, el detector aborta antes
    // de llegar al parser dedicado de parseLeadEmail.
    const isLeadSubject  = /nuevo mensaje|contacto para|nueva solicitud|respuesta|formulario\s+de\s+contacto|petici[oó]n\s+de\s+cita/i.test(subject);
    const isNoiseSubject = /está pasando|newsletter|\bnews\b/i.test(subject);
    if (isNoiseSubject || !isLeadSubject) {
      logger.info(`  [parser] Inmovilla descartado (asunto no es lead): "${subject}"`);
      return null;
    }
    logger.info(`  [parser] Plataforma detectada: inmovilla (sender=${isInmovillaSender}, subject=${isInmovillaSubject})`);
    return 'inmovilla';
  }

  // Idealista "oficina online": chat general del cliente en su perfil
  // profesional, SIN inmueble asociado. Llega directo desde idealista.com
  // (reply@idealista.com), no vía el relay de Inmovilla — se distingue del
  // resto de mensajes de Idealista (que sí llegan "sobre tu inmueble") por
  // este asunto específico. Inmovilla NUNCA crea el contacto para estos
  // (confirmado por la agencia): el bot es quien debe darlo de alta.
  const isIdealistaChatSubject = /nuevo mensaje/i.test(subject) && /desde\s+tu\s+oficina\s+online/i.test(subject);
  if (isIdealistaChatSubject && /idealista\.com/i.test(fromAddress)) {
    logger.info(`  [parser] Plataforma detectada: idealista_chat (sender=${fromAddress})`);
    return 'idealista_chat';
  }

  const searchText = [subject, fromAddress, fromName, email.body?.content || '']
    .join(' ')
    .toLowerCase();

  for (const [platform, patterns] of Object.entries(PLATFORM_PATTERNS)) {
    if (platform === 'inmovilla') continue; // ya comprobado arriba
    const matchedPattern = patterns.find(p => p.test(searchText));
    if (matchedPattern) {
      logger.info(`  [parser] Plataforma detectada: ${platform} (patrón: ${matchedPattern})`);
      return platform;
    }
  }

  logger.info(`  [parser] No coincide con ningún patrón conocido`);
  return null;
}

// ──────────────────────────────────────────────────────────────
// Extracción específica de Inmovilla desde el asunto
// ──────────────────────────────────────────────────────────────

function parseInmovillaSubject(subject) {
  const nameMatch = subject.match(INMOVILLA_SUBJECT_NAME);
  const refMatch  = subject.match(INMOVILLA_SUBJECT_REF);
  const descMatch = subject.match(INMOVILLA_SUBJECT_DESC);

  return {
    buyerName:   nameMatch ? nameMatch[1].trim() : null,
    propertyRef: refMatch  ? refMatch[1].trim()  : null,
    propertyDesc: descMatch ? descMatch[1].trim() : null,
  };
}

// ──────────────────────────────────────────────────────────────
// Función principal
// ──────────────────────────────────────────────────────────────

/**
 * Detecta si el email es un lead inmobiliario y extrae sus datos.
 * @param {Object} graphMessage - Mensaje de Microsoft Graph API / IMAP
 * @returns {{ isLead: boolean, platform: string|null, lead: Object|null }}
 */
function parseLeadEmail(graphMessage) {
  const platform = detectPlatform(graphMessage);

  if (!platform) {
    return { isLead: false, platform: null, lead: null };
  }

  const rawHtml  = graphMessage.body?.content || '';
  const bodyText = graphMessage.body?.contentType === 'html'
    ? stripHtml(rawHtml)
    : rawHtml;

  const subject  = graphMessage.subject || '';
  const fullText = `${subject}\n${bodyText}`;

  // ── Respuesta de X (Inmovilla) — comprador responde a un primer contacto.
  // Sin email del comprador: solo notificamos al agente del inmueble.
  if (platform === 'inmovilla' && INMOVILLA_RESPUESTA_SUBJECT.test(subject)) {
    const r = parseRespuestaBody(rawHtml, subject);
    // Si el Reply-To tiene un email real del cliente (no de portal), lo
    // usamos y tratamos como lead normal en vez de solo notificar al agente.
    const replyToAddress = graphMessage.replyTo?.emailAddress?.address || null;
    const clientEmail = (replyToAddress && !isPortalEmail(replyToAddress))
      ? replyToAddress
      : null;

    logger.info(
      `  [parser] Respuesta Inmovilla → nombre="${r.buyerName}" tel="${r.phone}" ref="${r.propertyRef}" replyTo="${replyToAddress || 'none'}"`
    );
    if (r.message) {
      const preview = r.message.length > 200 ? r.message.slice(0, 200) + '…' : r.message;
      logger.info(`  [parser] Respuesta mensaje (${r.message.length} chars): "${preview}"`);
    }

    const lead = {
      platform,
      // Si tenemos email del cliente via Reply-To, tratamos como lead normal
      // (se generará respuesta automática). Si no, solo notificamos al agente.
      leadType: clientEmail ? undefined : 'respuesta',
      name: r.buyerName || 'Cliente',
      email: clientEmail,
      phone: r.phone,
      property: r.propertyRef,
      propertyRef: r.propertyRef,
      propertyDesc: null,
      message: r.message,
      subject,
      receivedAt: graphMessage.receivedDateTime,
      rawBody: bodyText,
      messageId: graphMessage.id,
    };
    return { isLead: true, platform, lead };
  }

  // ── Formulario web RealEstateAgency vía Inmovilla (dedicated parser) ─
  let realestateagencyFormData = null;
  if (platform === 'inmovilla' && REALESTATEAGENCY_FORM_SUBJECT_RE.test(subject)) {
    realestateagencyFormData = parseRealEstateAgencyFormBody(rawHtml, subject);
    const msgPrev = (realestateagencyFormData.message || '').slice(0, 80);
    logger.info(
      `  [parser] RealEstateAgency form → nombre="${realestateagencyFormData.buyerName}" email="${realestateagencyFormData.email}" tel="${realestateagencyFormData.phone}" ref="${realestateagencyFormData.propertyRef}" message="${msgPrev}${(realestateagencyFormData.message || '').length > 80 ? '…' : ''}"`
    );
  }

  // ── Fotocasa/Habitaclia via Inmovilla (dedicated parser) ───────────
  let fotocasaData = null;
  if (platform === 'inmovilla' && !realestateagencyFormData && isFotocasaViaInmovilla(subject, rawHtml)) {
    if (isLlamadaNoAtendida(rawHtml)) {
      // Llamada no atendida: solo teléfono y ref, sin email ni nombre del cliente.
      // Se trata como leadType 'llamada' — el agente debe devolver la llamada.
      fotocasaData = parseLlamadaNoAtendidaBody(rawHtml, subject);
      logger.info(
        `  [parser] Habitaclia/Fotocasa llamada no atendida → tel="${fotocasaData.phone}" ref="${fotocasaData.propertyRef}"`
      );
    } else {
      fotocasaData = parseFotocasaBody(rawHtml, subject);
      logger.info(
        `  [parser] Fotocasa via Inmovilla → nombre="${fotocasaData.buyerName}" ref="${fotocasaData.propertyRef}" email="${fotocasaData.email}"`
      );
    }
  }

  // ── SpainHouses (dedicated parser) ───────────────────────────
  let spainhousesData = null;
  if (platform === 'spainhouses') {
    spainhousesData = parseSpainhousesBody(rawHtml, subject);
    const msgPrev = (spainhousesData.message || '').slice(0, 80);
    logger.info(
      `  [parser] SpainHouses → nombre="${spainhousesData.buyerName}" email="${spainhousesData.email}" tel="${spainhousesData.phone}" message="${msgPrev}${(spainhousesData.message || '').length > 80 ? '…' : ''}"`
    );
  }

  // ── Datos del asunto Inmovilla ───────────────────────────────
  let subjectData = { buyerName: null, propertyRef: null, propertyDesc: null };
  let inmovillaBody = { phone: null, email: null, message: null };
  if (platform === 'inmovilla' && !fotocasaData && !realestateagencyFormData) {
    subjectData = parseInmovillaSubject(subject);
    logger.info(`  [parser] Inmovilla subject → nombre="${subjectData.buyerName}" ref="${subjectData.propertyRef}" desc="${subjectData.propertyDesc}"`);

    inmovillaBody = parseInmovillaBody(bodyText);
    if (inmovillaBody.phone || inmovillaBody.email || inmovillaBody.message) {
      const msgPrev = (inmovillaBody.message || '').slice(0, 80);
      logger.info(
        `  [parser] Inmovilla body → phone="${inmovillaBody.phone}" email="${inmovillaBody.email}" message="${msgPrev}${(inmovillaBody.message || '').length > 80 ? '…' : ''}"`
      );
    }

  }

  // ── Idealista directo: mismo delimitador "Responder desde idealista/tools"
  // que en los reenvíos vía Inmovilla. Sin esto, el mensaje del cliente caería
  // a FIELD_PATTERNS.message, que tras stripHtml crece hasta 500 chars y se
  // come datos del inmueble, textos legales y pie de Idealista.
  let idealistaBody = { phone: null, email: null, message: null };
  if (platform === 'idealista') {
    idealistaBody = parseInmovillaBody(bodyText);
    if (idealistaBody.phone || idealistaBody.email || idealistaBody.message) {
      const msgPrev = (idealistaBody.message || '').slice(0, 80);
      logger.info(
        `  [parser] Idealista body → phone="${idealistaBody.phone}" email="${idealistaBody.email}" message="${msgPrev}${(idealistaBody.message || '').length > 80 ? '…' : ''}"`
      );
    }
  }

  // ── Idealista "oficina online": chat general SIN inmueble asociado ────
  // Mismo remitente que "idealista directo" (reply@idealista.com) pero el
  // From NUNCA es el email real del cliente — es el buzón genérico de
  // notificaciones de Idealista. El email real viene en el Reply-To (así lo
  // confirma la plantilla real de Idealista) y, redundantemente, como mailto
  // en el cuerpo — usamos el Reply-To como fuente primaria y el cuerpo como
  // respaldo si faltara.
  let idealistaChatSubjectData = { buyerName: null };
  let idealistaChatBody = { phone: null, email: null, message: null };
  let idealistaChatReplyToEmail = null;
  if (platform === 'idealista_chat') {
    idealistaChatSubjectData = parseIdealistaChatSubject(subject);
    idealistaChatBody = parseIdealistaChatBody(bodyText);
    const replyToAddress = graphMessage.replyTo?.emailAddress?.address || null;
    idealistaChatReplyToEmail = (replyToAddress && !isPortalEmail(replyToAddress)) ? replyToAddress : null;
    logger.info(
      `  [parser] Idealista oficina online → nombre="${idealistaChatSubjectData.buyerName}" ` +
      `replyTo="${idealistaChatReplyToEmail}" body.email="${idealistaChatBody.email}" ` +
      `phone="${idealistaChatBody.phone}"`
    );
  }

  // ── Email del comprador ──────────────────────────────────────
  // Prioridad: parsers dedicados/anclados primero (mismo orden que phone);
  // el regex genérico FIELD_PATTERNS.email solo como último recurso, para
  // que un email suelto en el cuerpo (firma, disclaimer, pie de página) no
  // se cuele antes de que el parser anclado a "Responder desde" actúe.
  const fromAddress  = graphMessage.from?.emailAddress?.address || '';
  const isPortalFrom = platform === 'inmovilla'
    ? /inmovilla\.com/i.test(fromAddress)
    : platform === 'idealista_chat'
    ? /idealista\.com/i.test(fromAddress)
    : PLATFORM_PATTERNS[platform].some(p => p.test(fromAddress));

  let leadEmail =
    realestateagencyFormData?.email
    ?? spainhousesData?.email
    ?? fotocasaData?.email
    ?? inmovillaBody.email
    ?? idealistaBody.email
    ?? idealistaChatReplyToEmail
    ?? idealistaChatBody.email
    ?? (!isPortalFrom ? fromAddress : null)
    ?? extractField(fullText, FIELD_PATTERNS.email);

  if (leadEmail && isPortalEmail(leadEmail)) {
    leadEmail = null;
  }

  // ── Construcción del lead ────────────────────────────────────
  const lead = {
    platform,
    name: (fotocasaData && !fotocasaData.email && fotocasaData.message?.includes('Llamada'))
       ? null
       : (realestateagencyFormData?.buyerName
       || spainhousesData?.buyerName
       || fotocasaData?.buyerName
       || subjectData.buyerName
       || idealistaChatSubjectData.buyerName
       || extractField(fullText, FIELD_PATTERNS.name)
       || graphMessage.from?.emailAddress?.name
       || 'Cliente'),
    email:    leadEmail,
    phone:    realestateagencyFormData?.phone ?? spainhousesData?.phone ?? fotocasaData?.phone ?? inmovillaBody.phone ?? idealistaBody.phone ?? idealistaChatBody.phone ?? extractField(fullText, FIELD_PATTERNS.phone),
    // SpainHouses e Idealista "oficina online" son contactos al perfil
    // profesional, no a una propiedad concreta — no tienen ref ni
    // descripción de inmueble. Si dejamos que extractField capture texto
    // del body, recoge el cuerpo del email entero (o el pie de Idealista).
    property: (platform === 'spainhouses' || platform === 'idealista_chat')
           ? null
           : (realestateagencyFormData?.propertyRef
           || fotocasaData?.propertyRef
           || subjectData.propertyRef
           || subjectData.propertyDesc
           || extractField(fullText, FIELD_PATTERNS.property)),
    // Si el parser dedicado encontró el ancla "Responder desde" (mensaje del
    // cliente bien delimitado), confiamos en él aunque devuelva mensaje vacío:
    // evita que FIELD_PATTERNS.message capture la plantilla completa (datos
    // del inmueble, legal, pie de Idealista) cuando el comprador no escribió
    // texto adicional.
    message:  realestateagencyFormData
              ? realestateagencyFormData.message
              : spainhousesData
              ? spainhousesData.message
              : fotocasaData
              ? fotocasaData.message
              : (platform === 'inmovilla' && inmovillaBody.email)
                ? inmovillaBody.message
                : (platform === 'idealista' && idealistaBody.email)
                  ? idealistaBody.message
                  : (platform === 'idealista_chat' && idealistaChatBody.email)
                    ? idealistaChatBody.message
                    : extractField(fullText, FIELD_PATTERNS.message),
    subject,
    receivedAt:  graphMessage.receivedDateTime,
    rawBody:     bodyText,
    messageId:   graphMessage.id,
    // Campos extra sólo presentes en leads Inmovilla
    ...(platform === 'inmovilla' && {
      propertyRef:  realestateagencyFormData?.propertyRef || fotocasaData?.propertyRef || subjectData.propertyRef,
      propertyDesc: subjectData.propertyDesc,
    }),
  };

  if (lead.phone) {
    logger.info(`  [parser] Teléfono extraído: "${lead.phone}"`);
  }
  if (lead.message) {
    const preview = lead.message.length > 200 ? lead.message.slice(0, 200) + '…' : lead.message;
    logger.info(`  [parser] Mensaje extraído (${lead.message.length} chars): "${preview.replace(/\s+/g, ' ')}"`);
  }

  // Si es una llamada no atendida, marcar leadType para que
  // leadProcessor la trate igual que 'respuesta' (sin email del cliente,
  // solo notificación al agente).
  if (fotocasaData && !fotocasaData.email && fotocasaData.message?.includes('Llamada')) {
    lead.leadType = 'llamada';
  }

  return { isLead: true, platform, lead };
}

// ──────────────────────────────────────────────────────────────
// Rama "directo": emails genéricos que llegan a info@realestateagency.example.com
// y se reenvían a la cuenta del bot. Tres capas de filtrado antes de tratarlos
// como leads y un parser propio (sin propertyRef → Caso 6).
// ──────────────────────────────────────────────────────────────

// CAPA 1: remitentes descartados sin llamar a Claude.
const AUTO_DISCARD_EXACT = new Set([
  'noreply@idealista.com',
  'noreply1@inmovilla.com',
  'gabriel@emails.inmovilla.com',
  'transcripts@emails.inmovilla.com',
  'info@realestateagency.example.com', // evitar bucles con el propio buzón origen
]);

const AUTO_DISCARD_DOMAINS = [
  'semanal.idealista.com',
  'diario.idealista.com',
  'emails.inmovilla.com',
  'registradores.org',
];

const AUTO_DISCARD_LOCAL_PREFIXES = ['noreply', 'no-reply', 'newsletter'];

// Asuntos de notificaciones del sistema de Inmovilla (no leads). Vienen del
// mismo dominio que los leads reales, así que no se pueden filtrar por
// remitente. Los emails que matcheen se marcan como leídos para no ocupar
// el batch.
const SYSTEM_NOISE_SUBJECT_RE = /^\s*RGPD\b/i;

function isSystemNoiseSubject(subject) {
  if (!subject) return false;
  return SYSTEM_NOISE_SUBJECT_RE.test(subject);
}

function isAutoDiscardedSender(fromEmail, subject) {
  if (!fromEmail) return true;
  const addr = String(fromEmail).toLowerCase().trim();
  // Excepción: el plugin "Contacto desde la Web" de realestateagency.example.com
  // envía siempre desde este mismo buzón genérico de la agencia, pero es un
  // lead legítimo de un cliente real (su nombre/email real van embebidos en
  // el cuerpo — ver parseRealEstateAgencyWebDirectoLead). Se distingue únicamente
  // por este asunto fijo del plugin; cualquier OTRO correo desde esta
  // dirección (notificaciones del propio bot reenviadas, forwards manuales,
  // etc. — el bucle que este auto-descarte existe para evitar) sigue
  // descartándose exactamente como antes.
  if (isRealEstateAgencyWebDirectoLead(addr, subject)) return false;
  if (AUTO_DISCARD_EXACT.has(addr)) return true;
  const at = addr.indexOf('@');
  if (at < 0) return true;
  const local  = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (AUTO_DISCARD_DOMAINS.some(d => domain === d || domain.endsWith('.' + d))) return true;
  // Cualquier remitente que empiece por noreply@, no-reply@, newsletter@ (con o sin sufijo "+algo")
  if (AUTO_DISCARD_LOCAL_PREFIXES.some(p => local === p || local.startsWith(p + '+'))) return true;
  return false;
}

// CAPA 2: keywords en asunto o primeras 500 chars del body. Sin acentos, lowercase.
const GENERIC_LEAD_KEYWORDS = [
  'busco', 'buscando', 'interesado', 'interesada', 'comprar', 'alquilar', 'alquiler',
  'piso', 'casa', 'chalet', 'local', 'terreno', 'garaje', 'inmueble', 'propiedad',
  'vivienda', 'apartamento', 'informacion', 'presupuesto', 'visita', 'zona',
  'habitaciones', 'metros',
];

function normalizeForKeywords(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function hasGenericLeadKeyword(subject, body) {
  const text = normalizeForKeywords(`${subject || ''} ${String(body || '').slice(0, 500)}`);
  return GENERIC_LEAD_KEYWORDS.some(kw => new RegExp(`\\b${kw}\\b`).test(text));
}

// Parser para leads genéricos (platform='directo', leadType='generico').
// Sin propertyRef por definición → asignarLead lo trata como Caso 6.
const SPANISH_PHONE_RE = /(?:\+?34[\s.\-]?)?([6-9]\d{2})[\s.\-]?(\d{3})[\s.\-]?(\d{3})/;

function parseGenericLead(graphMessage) {
  const subject     = graphMessage.subject || '';
  const rawHtml     = graphMessage.body?.content || '';
  const bodyText    = graphMessage.body?.contentType === 'html' ? stripHtml(rawHtml) : rawHtml;
  const fromAddress = (graphMessage.from?.emailAddress?.address || '').toLowerCase() || null;
  const fromName    = graphMessage.from?.emailAddress?.name || null;
  const fullText    = `${subject}\n${bodyText}`;

  const name = fromName
    || extractField(fullText, FIELD_PATTERNS.name)
    || 'Cliente';

  const phoneMatch = bodyText.match(SPANISH_PHONE_RE);
  const phone = phoneMatch
    ? `${phoneMatch[1]} ${phoneMatch[2]} ${phoneMatch[3]}`
    : null;

  return {
    platform:     'directo',
    leadType:     'generico',
    name,
    email:        fromAddress,
    phone,
    property:     null,
    propertyRef:  null,
    propertyDesc: null,
    message:      bodyText || null,
    subject,
    receivedAt:   graphMessage.receivedDateTime,
    rawBody:      bodyText,
    messageId:    graphMessage.id,
  };
}

// ──────────────────────────────────────────────────────────────
// Contacto directo del plugin "Contacto desde la Web" de realestateagency.example.com
// (NO vía Inmovilla; plataforma propia 'realestateagency_web_directo'). El header
// From es siempre el buzón genérico de la agencia (info@realestateagency.example.com
// — ver AUTO_DISCARD_EXACT/isAutoDiscardedSender más arriba), NUNCA el
// cliente real. El plugin embebe el remitente y asunto reales del cliente
// dentro del cuerpo:
//   De: NOMBRE <email>
//   Asunto: TEXTO LIBRE
//
//   Cuerpo del mensaje:
//   <mensaje de texto libre del cliente>
//
//   --
//   Este mensaje se ha enviado desde un formulario de contacto en
//   realestateagency.example.com (http://www.realestateagency.example.com)
// Sin propertyRef: es un contacto genérico al perfil de la agencia, no a un
// inmueble concreto. Igual que idealista_chat, Inmovilla NO crea el contacto
// para este canal (el plugin no pasa por su relay) — el bot debe crear
// cliente + seguimiento vía POST y asignar por guardia (Caso 6).
// ──────────────────────────────────────────────────────────────

const REALESTATEAGENCY_WEB_DIRECTO_SENDER = 'info@realestateagency.example.com';
const REALESTATEAGENCY_WEB_DIRECTO_SUBJECT_RE = /contacto\s+desde\s+la\s+web/i;
// Corta el mensaje en el pie de página fijo del plugin (y todo lo que le
// siga: enlace, firma del propio sistema, etc.)
const REALESTATEAGENCY_WEB_DIRECTO_FOOTER_RE =
  /este\s+mensaje\s+se\s+ha\s+enviado\s+desde\s+un\s+formulario\s+de\s+contacto\b[\s\S]*$/i;
// Delimitador de firma tipo "--" que el plugin deja justo antes del pie de
// página fijo — se recorta aparte porque no siempre está pegado al footer
// (puede quedar colgando al final del mensaje tras quitar éste).
const TRAILING_SIGNATURE_DASH_RE = /[-–—]{1,3}\s*$/;
const EMBEDDED_FROM_RE =
  /\bDe:\s*(.+?)\s*<\s*([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})\s*>/i;
const EMBEDDED_SUBJECT_RE = /\bAsunto:\s*([^\n\r]+)/i;
// Label fijo del plugin justo antes del mensaje libre del cliente — cuando
// aparece, es un ancla más precisa que "Asunto:" (evita que la propia
// palabra "Cuerpo del mensaje:" quede pegada al principio del mensaje).
const EMBEDDED_BODY_LABEL_RE = /\bCuerpo\s+del\s+mensaje\s*:?/i;

/**
 * ¿Es este correo el plugin "Contacto desde la Web", pese a llegar desde el
 * buzón genérico de la agencia? Único punto de verdad para la excepción de
 * isAutoDiscardedSender y para el enrutado en leadProcessor.js — ambos deben
 * usar exactamente el mismo criterio para no divergir.
 */
function isRealEstateAgencyWebDirectoLead(fromEmail, subject) {
  const addr = String(fromEmail || '').toLowerCase().trim();
  return addr === REALESTATEAGENCY_WEB_DIRECTO_SENDER && REALESTATEAGENCY_WEB_DIRECTO_SUBJECT_RE.test(subject || '');
}

/**
 * Parser dedicado: nombre/email real del cliente desde "De: NOMBRE <email>"
 * embebido en el cuerpo (nunca desde el header From, que es engañoso: viene
 * siempre como info@realestateagency.example.com), asunto real desde "Asunto: ..."
 * embebido, mensaje = texto libre que sigue a esas dos líneas, cortando en
 * el pie de página fijo del plugin. Sin propertyRef por definición.
 *
 * Igual que en parseRealEstateAgencyFormBody, insertamos manualmente saltos de línea
 * antes de los tags de bloque para no perder la separación entre "De:",
 * "Asunto:" y el mensaje si el correo llega como HTML (stripHtml por sí solo
 * aplanaría todo a una sola línea).
 */
function parseRealEstateAgencyWebDirectoLead(graphMessage) {
  const subject = graphMessage.subject || '';
  const rawHtml = graphMessage.body?.content || '';
  const bodyText = graphMessage.body?.contentType === 'html'
    ? rawHtml
        .replace(/<\/?(p|div|h[1-6]|br)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ').replace(/&#\d+;/g, '').replace(/&[a-z]+;/gi, '')
    : rawHtml;

  const fromMatch = bodyText.match(EMBEDDED_FROM_RE);
  const buyerName = fromMatch ? fromMatch[1].trim() : null;
  const email     = fromMatch ? fromMatch[2].trim() : null;

  const subjectMatch = bodyText.match(EMBEDDED_SUBJECT_RE);
  const embeddedSubject = subjectMatch ? subjectMatch[1].trim() : null;

  // El mensaje empieza tras la etiqueta "Cuerpo del mensaje:" si aparece (la
  // más precisa: cualquier cosa antes es metadata del plugin, no texto del
  // cliente); si no, tras la línea "Asunto:" embebida; si tampoco, tras la
  // línea "De:". Termina en el pie de página fijo del plugin (y en el
  // delimitador de firma "--" que suele precederlo) si aparece.
  const bodyLabelMatch = bodyText.match(EMBEDDED_BODY_LABEL_RE);
  const anchorMatch = bodyLabelMatch || subjectMatch || fromMatch;
  let message = null;
  if (anchorMatch) {
    const tail = bodyText.slice(anchorMatch.index + anchorMatch[0].length);
    message = tail
      .replace(REALESTATEAGENCY_WEB_DIRECTO_FOOTER_RE, '')
      .replace(TRAILING_SIGNATURE_DASH_RE, '')
      .replace(/\s+/g, ' ')
      .trim() || null;
  }

  const phoneMatch = (message || bodyText).match(SPANISH_PHONE_RE);
  const phone = phoneMatch ? `${phoneMatch[1]} ${phoneMatch[2]} ${phoneMatch[3]}` : null;

  logger.info(
    `  [parser] RealEstateAgency web directo → nombre="${buyerName}" email="${email}" asunto_cliente="${embeddedSubject}" tel="${phone}"`
  );

  return {
    platform:     'realestateagency_web_directo',
    leadType:     'generico',
    name:         buyerName || 'Cliente',
    email,
    phone,
    property:     null,
    propertyRef:  null,
    propertyDesc: null,
    message,
    subject,
    receivedAt:   graphMessage.receivedDateTime,
    rawBody:      bodyText,
    messageId:    graphMessage.id,
  };
}

module.exports = {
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
};
