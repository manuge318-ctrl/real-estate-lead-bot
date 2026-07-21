'use strict';

const { parse } = require('node-html-parser');
const logger = require('./logger');

const PROPERTY_TYPES = [
  'piso', 'casa', 'chalet', 'estudio', 'ático', 'atico',
  'dúplex', 'duplex', 'apartamento', 'local', 'garaje', 'trastero',
  'finca', 'villa', 'adosado', 'pareado', 'unifamiliar', 'oficina',
  'nave', 'terreno', 'solar',
];

const TYPE_RE = new RegExp(`\\b(${PROPERTY_TYPES.join('|')})\\b`, 'i');
const SURFACE_RE = /(\d{1,5})\s*m\s*[²2]/i;
const PRICE_RE = /(\d{1,3}(?:[.\s]\d{3})+|\d{4,9})\s*€/;
const INTENTION_RE = /(vender\s+(?:en\s+|entre\s+|antes\s+de\s+|en\s+m[aá]s\s+de\s+)?[^.,;\n<]{2,60}|sin\s+intenci[oó]n[^.,;\n<]{0,60}|no\s+vende[^.,;\n<]{0,40})/i;
const ADDRESS_RE = /\b((?:calle|c\/|avenida|avda\.?|av\.?|plaza|pza\.?|paseo|ronda|carretera|ctra\.?|camino|travesía|travesia|gran\s+v[ií]a|ps\.?|po\.?)[^\n<.,;]{3,120})/i;

function stripHtml(html) {
  try {
    const root = parse(html);
    root.querySelectorAll('script, style').forEach(el => el.remove());
    return root.text;
  } catch {
    return String(html).replace(/<[^>]+>/g, ' ');
  }
}

function normalizeWhitespace(s) {
  return String(s || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
}

function countSurfaces(text) {
  return (text.match(new RegExp(SURFACE_RE.source, 'gi')) || []).length;
}

function findBlocks(html) {
  const root = parse(html || '');
  const candidates = root.querySelectorAll('tr, td, table, div, p, li, article, section');
  const blocks = [];
  const seen = new Set();

  for (const el of candidates) {
    const text = normalizeWhitespace(el.text);
    if (!text) continue;
    if (text.length < 20 || text.length > 1500) continue;
    if (countSurfaces(text) !== 1) continue;
    if (seen.has(text)) continue;
    seen.add(text);
    blocks.push(text);
  }

  return blocks;
}

function extractFromBlock(block) {
  const text = normalizeWhitespace(block);

  // Formato Idealista: "Dirección  N valoración(es) el DD/MM/YYYY  Propietario/a  Intención  Tipo  Superficie  Precio"
  // Intentar extraer dirección cortando antes del patrón "N valoración"
  let address = null;
  const valoracionIdx = text.search(/\d+\s+valoraci[oó]n/i);
  if (valoracionIdx > 5) {
    address = text.slice(0, valoracionIdx).trim();
    // Limpiar residuos al final de la dirección
    address = address.replace(/[\s,·|•\-–—]+$/, '').trim();
  }

  // Si no encontramos el patrón "N valoración", usar ADDRESS_RE como fallback
  if (!address) {
    const addressMatch = text.match(ADDRESS_RE);
    if (addressMatch) {
      address = normalizeWhitespace(addressMatch[1]);
    } else {
      // Último fallback: primer segmento antes de un separador
      const beforeSurface = text.slice(0, text.search(SURFACE_RE) ?? text.length);
      const lastSegment = beforeSurface.split(/[|·•·\-—]/).map(s => s.trim()).filter(Boolean).pop();
      if (lastSegment && lastSegment.length >= 4 && lastSegment.length <= 120) {
        address = lastSegment;
      }
    }
  }

  // Descartar bloques cuya "dirección" es solo el tipo de inmueble (ej. "Piso")
  // Son subelementos del bloque principal, no entradas independientes.
  if (address && TYPE_RE.test(address) && address.split(' ').length <= 2) {
    return null;
  }

  const surfaceMatch = text.match(SURFACE_RE);
  const surface = surfaceMatch ? `${surfaceMatch[1]} m²` : null;

  const priceMatch = text.match(PRICE_RE);
  const price = priceMatch ? `${priceMatch[1].replace(/\s/g, '.')} €` : null;

  const typeMatch = text.match(TYPE_RE);
  const type = typeMatch ? capitalize(typeMatch[1]) : null;

  // Intención: extraer solo la parte de intención real, sin datos del inmueble
  let intention = null;
  const intentionMatch = text.match(INTENTION_RE);
  if (intentionMatch) {
    // Cortar la intención antes del tipo de inmueble o superficie
    intention = intentionMatch[1]
      .replace(/\s+(piso|casa|chalet|duplex|atico|apartamento|local|garaje|nave|terreno|solar|finca|villa|adosado|oficina)\b.*/i, '')
      .replace(/\s+\d+\s*m\s*[²2].*/i, '')
      .trim();
    intention = normalizeWhitespace(intention) || null;
  }

  if (!surface && !price && !address && !type) return null;

  return { address, type, surface, price, intention };
}

function fallbackByText(html) {
  const text = normalizeWhitespace(stripHtml(html));
  const results = [];
  const re = new RegExp(SURFACE_RE.source, 'gi');
  let match;
  while ((match = re.exec(text)) !== null) {
    const start = Math.max(0, match.index - 220);
    const end = Math.min(text.length, match.index + 220);
    const slice = text.slice(start, end);
    const entry = extractFromBlock(slice);
    if (entry) results.push(entry);
  }
  return dedupe(results);
}

function dedupe(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    const key = `${e.address}|${e.type}|${e.surface}|${e.price}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function capitalize(s) {
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/**
 * Extrae todas las valoraciones del HTML de un email "Nuevas valoraciones".
 * @param {string} html
 * @param {Date|string} receivedAt
 * @returns {Array<{address, type, surface, price, intention, receivedAt}>}
 */
function parseValoraciones(html, receivedAt) {
  if (!html) return [];

  const iso = receivedAt
    ? (receivedAt instanceof Date ? receivedAt.toISOString() : new Date(receivedAt).toISOString())
    : new Date().toISOString();

  const blocks = findBlocks(html);
  let entries = blocks.map(extractFromBlock).filter(Boolean);
  entries = dedupe(entries);

  if (!entries.length) {
    entries = fallbackByText(html);
  }

  if (!entries.length) {
    logger.warn('[valoracionesParser] No se extrajo ninguna valoración del HTML');
    return [];
  }

  return entries.map(e => ({ ...e, receivedAt: iso }));
}

module.exports = { parseValoraciones };
