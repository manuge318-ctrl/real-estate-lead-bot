'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const config = require('./config');
const logger = require('./logger');

const client = new Anthropic({ apiKey: config.anthropic.apiKey });

// Modelo más rápido y económico para la clasificación binaria SI/NO de la CAPA 3.
// Se usa SOLO en isGenericRealEstateLead, no en la generación de respuesta.
const CLASSIFICATION_MODEL = 'claude-sonnet-4-6';

const PORTAL_LABELS = {
  idealista:            'Idealista',
  idealista_chat:       'Idealista',
  fotocasa:             'Fotocasa',
  directo:              'consulta directa',
  realestateagency_web_directo: 'consulta directa',
};

function getPortalLabel(lead) {
  if (lead.platform !== 'inmovilla') {
    return PORTAL_LABELS[lead.platform] || lead.platform;
  }
  // Inmovilla reenvía leads de distintos portales; detectar cuál por asunto/cuerpo
  const text = `${lead.subject || ''} ${lead.rawBody || ''}`;
  if (/idealista/i.test(text)) return 'Idealista';
  if (/fotocasa/i.test(text)) return 'Fotocasa';
  if (/habitaclia/i.test(text)) return 'Habitaclia';
  return 'Inmovilla';
}

// Prompt de sistema cacheado para reducir costes (TTL 5 min en Anthropic)
const SYSTEM_PROMPT = `Eres un agente inmobiliario profesional, amable y cercano de la agencia ${config.agent.agency}.

Tu objetivo es responder a leads (clientes potenciales) que han consultado propiedades en portales
inmobiliarios como Idealista y Fotocasa.

Directrices:
- Escribe en español, tono profesional pero cálido
- MUY BREVE: máximo 3 frases cortas en el cuerpo, sin párrafos largos ni relleno
  1) Saludo + agradecimiento mencionando la propiedad. Puedes referirte a su dirección o referencia si se conoce, PERO NUNCA menciones el precio del inmueble.
  2) Confirma que un agente de ${config.agent.agency} se pondrá en contacto con el cliente en breve para facilitarle información y/o coordinar una visita.
  3) Si el cliente ha pedido explícitamente que le llamen o escriban (por teléfono, WhatsApp, email), confírmalo: "Como nos pide, nos pondremos en contacto con usted cuanto antes". Si no lo ha pedido explícitamente, omite esta frase.
- NUNCA invites al cliente a llamar/contactar a la agencia. Es el agente quien contacta al cliente, no al revés.
- NUNCA menciones el precio del inmueble, aunque aparezca en los datos.
- No incluyas introducciones extensas, listas, ni cierres ceremoniosos
- No inventes detalles del inmueble que no se te proporcionen
- Si no se conoce el nombre del cliente, usa "Estimado/a cliente"
- Firma SIEMPRE con exactamente estos datos del agente real (uno por línea, sin etiquetas tipo "Tel:" ni "Email:"):
  [nombre]
  [email]
  [teléfono]
  ${config.agent.agency}`;

/**
 * Comprueba que el texto generado por Claude conserva el email del agente
 * en la firma. Si falta, lo registra y añade un bloque de firma correcto
 * al final como salvavidas — preferible a enviar un email sin forma real
 * de contactar al agente.
 */
function ensureSignatureEmail(text, { name, email, phone }) {
  if (!email) return text;
  if (text.includes(email)) return text;
  logger.warn(
    `[firma] El email del agente (${email}) no aparece en el texto generado por Claude — añadiendo firma de respaldo`
  );
  const fallbackSignature = [name, email, phone, config.agent.agency].filter(Boolean).join('\n');
  return `${text.trim()}\n\n${fallbackSignature}`;
}

/**
 * Genera una respuesta personalizada para un lead inmobiliario.
 * @param {Object} lead - Datos del lead extraídos del email
 * @param {Object} [opts]
 * @param {{name:string|null,email:string|null,phone:string|null}|null} [opts.signature]
 *   Datos del agente asignado al inmueble para la firma. Si falta o falta algún
 *   campo, se usa el valor por defecto de config.agent.
 * @returns {Promise<string>} Texto del email de respuesta
 */
async function generateLeadResponse(lead, opts = {}) {
  const portalLabel = getPortalLabel(lead);
  const sig = opts.signature || {};
  const signName  = sig.name  || config.agent.name;
  const signEmail = sig.email || config.agent.email;
  const signPhone = sig.phone || config.agent.phone;

  // Descripción de la propiedad: lo más específico posible
  let propertyInfo;
  if (lead.propertyRef && lead.propertyDesc) {
    propertyInfo = `Propiedad consultada: "${lead.propertyDesc}" (ref. ${lead.propertyRef})`;
  } else if (lead.propertyRef) {
    propertyInfo = `Referencia del inmueble consultado: ${lead.propertyRef}`;
  } else if (lead.propertyDesc) {
    propertyInfo = `Inmueble consultado: "${lead.propertyDesc}"`;
  } else if (lead.property) {
    propertyInfo = lead.property.startsWith('http')
      ? `URL del inmueble consultado: ${lead.property}`
      : `Propiedad consultada: "${lead.property}"`;
  } else {
    propertyInfo = 'No se especificó la propiedad exacta consultada';
  }

  const messageInfo = lead.message
    ? `Mensaje del cliente: "${lead.message}"`
    : 'El cliente no dejó mensaje adicional';

  const clientePideContacto = require('./leadAssigner').clienteSolicitaContacto(lead.message);
  const contactoHint = clientePideContacto
    ? 'IMPORTANTE: el cliente ha pedido EXPLÍCITAMENTE que le contactemos (por teléfono, WhatsApp o email). Confirma en la respuesta que nos pondremos en contacto con él, sin pedirle que sea él quien llame o escriba.'
    : 'El cliente NO ha pedido explícitamente que le contactemos; simplemente confirma que un agente se pondrá en contacto en breve.';

  const userPrompt = `Genera un email de respuesta para este lead inmobiliario:

- Nombre del cliente: ${lead.name || 'Desconocido'}
- Email: ${lead.email || 'No disponible'}
- Teléfono: ${lead.phone || 'No proporcionado'}
- Portal de origen: ${portalLabel}
- ${propertyInfo}
- ${messageInfo}

${contactoHint}

RECORDATORIOS CRÍTICOS:
- NO menciones precio del inmueble bajo ninguna circunstancia.
- NO invites al cliente a llamarnos o escribirnos. Es nuestro agente quien contacta a él.
- Sí puedes mencionar la dirección o referencia de la propiedad si se conoce.

Datos del agente para la firma (úsalos EXACTAMENTE como están, no inventes nada):
- Nombre: ${signName}
- Email: ${signEmail}
- Teléfono: ${signPhone}
- Agencia: ${config.agent.agency}

La firma debe ir al final, una línea por dato, en este orden y SIN etiquetas (sin "Tel:", "Email:", etc.):
${signName}
${signEmail}
${signPhone}
${config.agent.agency}

Escribe SOLO el cuerpo del email (sin asunto, sin encabezados HTML), listo para enviar.`;

  logger.info(`Generando respuesta con Anthropic para lead de ${lead.platform}...`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);

  let response;
  try {
    response = await client.messages.create(
      {
        model: config.anthropic.model,
        max_tokens: 1024,
        system: [
          {
            type: 'text',
            text: SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [
          {
            role: 'user',
            content: userPrompt,
          },
        ],
      },
      { signal: controller.signal }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const text = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('');

  logger.info(`Respuesta generada (${text.length} chars). Cache: ${JSON.stringify(response.usage)}`);

  return ensureSignatureEmail(text, { name: signName, email: signEmail, phone: signPhone });
}

/**
 * Genera el asunto del email de respuesta.
 * @param {Object} lead
 * @returns {string}
 */
function buildResponseSubject(lead) {
  const portalLabel = getPortalLabel(lead);

  // Preferir ref + desc, luego property genérico
  const propLabel = lead.propertyRef
    ? `ref. ${lead.propertyRef}`
    : lead.propertyDesc
      ? lead.propertyDesc.substring(0, 60)
      : lead.property && !lead.property.startsWith('http')
        ? lead.property.substring(0, 60)
        : null;

  if (propLabel) {
    return `Re: Consulta sobre ${propLabel} - ${config.agent.agency}`;
  }
  // Sin referencia identificable: asunto genérico limpio según plataforma.
  // Evita que el subject del email del portal o etiquetas internas
  // (como "consulta directa") aparezcan en el email al cliente.
  if (lead.platform === 'spainhouses') {
    return `Re: Su consulta inmobiliaria - ${config.agent.agency}`;
  }
  if (lead.platform === 'directo' || lead.platform === 'realestateagency_web_directo') {
    return `Re: Su consulta - ${config.agent.agency}`;
  }
  return `Re: Su consulta en ${portalLabel} - ${config.agent.agency}`;
}

/**
 * CAPA 3 del filtrado de leads genéricos: pregunta a Claude si el email es una
 * consulta de un particular buscando inmueble para comprar o alquilar.
 * Devuelve true solo si la respuesta empieza por "SI" (acentos ignorados).
 *
 * @param {string} subject Asunto del email
 * @param {string} bodyText Body en texto plano (se truncan los primeros 800 chars)
 * @returns {Promise<boolean>}
 */
async function isGenericRealEstateLead(subject, bodyText) {
  const snippet = String(bodyText || '').slice(0, 800);
  const userPrompt =
    `Asunto: "${subject || ''}"\n` +
    `Cuerpo (primeros 800 caracteres):\n${snippet}\n\n` +
    `¿Es este email una consulta de un particular buscando inmueble para comprar o alquilar? ` +
    `Responde únicamente con SI o NO.`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);

  let response;
  try {
    response = await client.messages.create(
      {
        model: CLASSIFICATION_MODEL,
        max_tokens: 8,
        messages: [{ role: 'user', content: userPrompt }],
      },
      { signal: controller.signal }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const text = response.content
    .filter(b => b.type === 'text')
    .map(b => b.text)
    .join('')
    .trim()
    .toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');

  logger.info(`  [generic-gate] Claude responde: "${text}"`);
  return /^SI\b/.test(text);
}

/**
 * Clasifica un segundo mensaje de un cliente que ya nos había escrito sobre el
 * mismo inmueble. Devuelve:
 *   - 'info'    → añade información útil (disponibilidad, datos, aclaraciones).
 *   - 'queja'   → se queja por tardanza, urge respuesta.
 *   - 'ambiguo' → mensaje existe pero no aporta info ni queja claras (saludo
 *                 vacío, envío accidental) o el campo viene vacío.
 *
 * Mensaje vacío → 'ambiguo' (no se llama al modelo).
 * Error/timeout del modelo → 'queja' (preserva la urgencia ante incertidumbre).
 *
 * @param {string} messageText
 * @returns {Promise<'info'|'queja'|'ambiguo'>}
 */
async function classifySecondMessage(messageText) {
  const text = String(messageText || '').trim();
  if (!text) {
    logger.info('  [classify-second-msg] mensaje vacío → ambiguo (sin llamada al modelo)');
    return 'ambiguo';
  }

  const snippet = text.slice(0, 800);
  const userPrompt =
    `Un cliente escribió a una agencia inmobiliaria sobre un inmueble y, sin haber recibido respuesta del agente todavía, vuelve a escribir. Este es su segundo mensaje:\n\n` +
    `"${snippet}"\n\n` +
    `Clasifícalo en UNA de estas tres categorías:\n` +
    `- INFO: añade información útil concreta (disponibilidad para visita, preguntas concretas sobre el inmueble, datos personales, aclaraciones, condiciones de compra/alquiler).\n` +
    `- QUEJA: expresa frustración, urge respuesta, pregunta por qué no le han contestado.\n` +
    `- AMBIGUO: el mensaje existe pero no aporta información concreta ni se queja claramente (saludo solo, "hola", emoji suelto, mensaje que parece envío accidental).\n\n` +
    `Responde únicamente con INFO, QUEJA o AMBIGUO.`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await client.messages.create(
      {
        model: CLASSIFICATION_MODEL,
        max_tokens: 8,
        messages: [{ role: 'user', content: userPrompt }],
      },
      { signal: controller.signal }
    );
    const out = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim()
      .toUpperCase();
    logger.info(`  [classify-second-msg] Claude responde: "${out}"`);
    if (/^INFO\b/.test(out)) return 'info';
    if (/^AMBIGUO\b/.test(out)) return 'ambiguo';
    return 'queja';
  } catch (err) {
    logger.warn(`  [classify-second-msg] error/timeout: ${err.message} → queja (por defecto)`);
    return 'queja';
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Genera el email de acuse de recibo para un segundo mensaje del cliente
 * clasificado como "info" (aporta información, no es queja). Agradece la
 * información, referencia lo que aportó y NO se disculpa por tardanza.
 *
 * @param {Object} lead
 * @param {Object} [opts]
 * @param {{name:string|null,email:string|null,phone:string|null}|null} [opts.signature]
 * @returns {Promise<string>}
 */
async function generateAcknowledgmentResponse(lead, opts = {}) {
  const sig = opts.signature || {};
  const signName  = sig.name  || config.agent.name;
  const signEmail = sig.email || config.agent.email;
  const signPhone = sig.phone || config.agent.phone;

  const refLabel = lead.propertyRef
    ? `ref. ${lead.propertyRef}`
    : (lead.propertyDesc || (lead.property && !lead.property.startsWith('http') ? lead.property : null) || 'el inmueble consultado');

  const userPrompt = `Un cliente ya nos había escrito sobre un inmueble y ahora envía un SEGUNDO mensaje aportando información adicional (disponibilidad, aclaraciones, datos extra). Genera un acuse de recibo BREVE.

Reglas obligatorias:
- NO te disculpes por la tardanza. El cliente NO se ha quejado.
- Máximo 2 frases cortas en el cuerpo:
  1) Agradece el mensaje y reconoce la información concreta que ha aportado (referencia 1-2 datos del mensaje sin copiarlo entero).
  2) Confirma que un agente de ${config.agent.agency} se pondrá en contacto pronto para concretar.
- Tono profesional y cálido.
- Si no se conoce el nombre, usa "Estimado/a cliente".
- NUNCA menciones el precio del inmueble aunque aparezca en los datos.
- NUNCA invites al cliente a llamarnos o escribirnos. Es nuestro agente quien contacta a él.

Datos:
- Cliente: ${lead.name || 'Desconocido'}
- Propiedad: ${refLabel}
- Mensaje del cliente: "${lead.message || '(sin texto)'}"

La firma debe ir al final, una línea por dato, en este orden y SIN etiquetas (sin "Tel:", "Email:", etc.):
${signName}
${signEmail}
${signPhone}
${config.agent.agency}

Escribe SOLO el cuerpo del email (sin asunto, sin encabezados HTML).`;

  logger.info('Generando acuse de recibo (segundo mensaje, caso info) con Anthropic...');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);

  let response;
  try {
    response = await client.messages.create(
      {
        model: config.anthropic.model,
        max_tokens: 1024,
        system: [
          {
            type: 'text',
            text: SYSTEM_PROMPT,
            cache_control: { type: 'ephemeral' },
          },
        ],
        messages: [{ role: 'user', content: userPrompt }],
      },
      { signal: controller.signal }
    );
  } finally {
    clearTimeout(timeoutId);
  }

  const text = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('');

  logger.info(`Acuse de recibo generado (${text.length} chars). Cache: ${JSON.stringify(response.usage)}`);
  return ensureSignatureEmail(text, { name: signName, email: signEmail, phone: signPhone });
}

/**
 * Determina si el cuerpo de un mensaje hace referencia a una propiedad
 * concreta identificable (por dirección, calle+número, o algún identificador
 * específico), en lugar de ser una consulta genérica sin propiedad concreta.
 *
 * Devuelve true si el cliente menciona una propiedad específica, false si
 * es genérico. Ante error/timeout, devuelve true (conservador: prefiere
 * que Office Admin revise manualmente a responder mal).
 */
async function mentionsSpecificProperty(messageText) {
  const text = String(messageText || '').trim();
  if (!text) return false; // mensaje vacío → no menciona nada → genérico

  const snippet = text.slice(0, 800);
  const userPrompt =
    `Un cliente escribe a una agencia inmobiliaria. Analiza si su mensaje hace referencia a UNA PROPIEDAD CONCRETA identificable, o si es una consulta GENÉRICA sin propiedad específica.\n\n` +
    `Mensaje:\n"${snippet}"\n\n` +
    `Una propiedad CONCRETA es cuando menciona una dirección (calle + número), una zona muy específica con detalles, o algún identificador único de un anuncio.\n\n` +
    `Una propiedad GENÉRICA es cuando solo describe lo que busca en abstracto (presupuesto, número de habitaciones, zona general), pide el catálogo, o solicita asesoramiento sin mencionar un inmueble concreto.\n\n` +
    `Responde únicamente con CONCRETA o GENERICA.`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);

  try {
    const response = await client.messages.create(
      {
        model: CLASSIFICATION_MODEL,
        max_tokens: 8,
        messages: [{ role: 'user', content: userPrompt }],
      },
      { signal: controller.signal }
    );
    const out = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim()
      .toUpperCase();
    logger.info(`  [mentions-property] Claude responde: "${out}"`);
    return /^CONCRETA\b/.test(out);
  } catch (err) {
    logger.warn(`  [mentions-property] error/timeout: ${err.message} → CONCRETA (conservador, lo enviará a revisión manual)`);
    return true;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Confirma con Claude si una cadena candidata es un nombre propio de persona.
 * Se usa como salvaguarda final cuando reglas locales han extraído un posible
 * nombre del cuerpo de un email (p.ej. tras "Mi nombre es X" o "Soy X").
 *
 * Devuelve true si Claude responde "SI", false en caso contrario.
 * Ante error/timeout, devuelve false (conservador: mantiene el nombre original).
 *
 * @param {string} candidate Texto candidato a ser un nombre de persona
 * @returns {Promise<boolean>}
 */
async function isPersonName(candidate) {
  const text = String(candidate || '').trim();
  if (!text || text.length < 2 || text.length > 60) return false;

  const userPrompt =
    `Analiza si esta cadena de texto es un nombre propio de una persona ` +
    `(nombre, o nombre y apellido). NO es un nombre de persona si: es un sustantivo común ` +
    `(comprador, cliente, interesado), un nombre geográfico, una profesión, ` +
    `una palabra suelta que no parece nombre, o cualquier otra cosa.\n\n` +
    `Cadena a analizar: "${text}"\n\n` +
    `Responde únicamente con SI o NO.`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await client.messages.create(
      {
        model: CLASSIFICATION_MODEL,
        max_tokens: 8,
        messages: [{ role: 'user', content: userPrompt }],
      },
      { signal: controller.signal }
    );
    const out = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim()
      .toUpperCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '');
    logger.info(`  [isPersonName] "${text}" → Claude responde: "${out}"`);
    return /^SI\b/.test(out);
  } catch (err) {
    logger.warn(`  [isPersonName] error/timeout: ${err.message} → NO (conservador)`);
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

module.exports = {
  generateLeadResponse,
  buildResponseSubject,
  isGenericRealEstateLead,
  classifySecondMessage,
  generateAcknowledgmentResponse,
  mentionsSpecificProperty,
  isPersonName,
};
