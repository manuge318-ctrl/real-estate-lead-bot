'use strict';

const fs = require('fs');
const { google } = require('googleapis');
const ExcelJS = require('exceljs');
const config = require('./config');
const logger = require('./logger');

// Timeout para operaciones de Google Drive. Sin esto, si Drive no responde
// la promesa queda colgada indefinidamente en background.
const DRIVE_TIMEOUT_MS = 15_000;

function withTimeout(promise, label) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`[guardias] Timeout ${label} tras ${DRIVE_TIMEOUT_MS}ms`)),
      DRIVE_TIMEOUT_MS
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

const agentesConfig = JSON.parse(
  fs.readFileSync(require('path').join(__dirname, '..', 'config', 'agentes.json'), 'utf8')
);
const _guardiasConfig = agentesConfig.guardias;

// ──────────────────────────────────────────────────────────────
// Constantes del calendario / colores / layout del Excel
// ──────────────────────────────────────────────────────────────

const MESES_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

// Colores ARGB del Excel (mayúsculas, sin '#') — desde config/agentes.json
const COLOR_GUARDIA_SEMANA = _guardiasConfig.colores.semana;
const COLOR_GUARDIA_SABADO = _guardiasConfig.colores.sabado;
const COLOR_NO_GUARDIA      = _guardiasConfig.colores.noGuardia;

const XLSX_MIMETYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// Layout del Excel (1-indexed, igual que ExcelJS) — desde config/agentes.json
const ROW_HEADER_NAMES = _guardiasConfig.excel.rowHeaderNames;
const COL_DAY_NUMBER   = _guardiasConfig.excel.colDayNumber;
const COL_FIRST_NAME   = _guardiasConfig.excel.colFirstName;
const COL_LAST_NAME    = _guardiasConfig.excel.colLastName;

// ──────────────────────────────────────────────────────────────
// Estado interno (caché en memoria)
// ──────────────────────────────────────────────────────────────

let driveClient = null;
let cache = null; // { monthKey: 'YYYY-MM', dayMap: { [dayNumber]: [name, ...] } }

// ──────────────────────────────────────────────────────────────
// Auth y descarga desde Google Drive
// ──────────────────────────────────────────────────────────────

function getDriveClient() {
  if (driveClient) return driveClient;

  let auth;
  if (config.googleDrive.credentialsJson) {
    // Credenciales inyectadas como JSON en variable de entorno (Railway).
    let credentials;
    try {
      credentials = JSON.parse(config.googleDrive.credentialsJson);
    } catch (err) {
      throw new Error(`[guardias] GOOGLE_CREDENTIALS_JSON no es JSON válido: ${err.message}`);
    }
    auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/drive'],
    });
  } else {
    // Fallback: archivo en disco (desarrollo local).
    const credentialsPath = config.googleDrive.credentialsPath;
    if (!require('fs').existsSync(credentialsPath)) {
      throw new Error(`[guardias] No se encontró el archivo de credenciales: ${credentialsPath}`);
    }
    auth = new google.auth.GoogleAuth({
      keyFile: credentialsPath,
      scopes: ['https://www.googleapis.com/auth/drive'],
    });
  }

  driveClient = google.drive({ version: 'v3', auth });
  return driveClient;
}

async function findMonthlyFile(monthIndex) {
  const monthName = MESES_ES[monthIndex];
  const drive = getDriveClient();
  const folderId = config.googleDrive.folderId;

  const q = [
    `'${folderId}' in parents`,
    `mimeType = '${XLSX_MIMETYPE}'`,
    `name contains '${monthName}'`,
    'trashed = false',
  ].join(' and ');

  const res = await drive.files.list({
    q,
    fields: 'files(id, name, modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 10,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = res.data.files || [];
  if (!files.length) {
    throw new Error(
      `[guardias] No se encontró ningún Excel para "${monthName}" en la carpeta de Drive`
    );
  }
  return files[0];
}

async function downloadFile(fileId) {
  const drive = getDriveClient();
  const res = await drive.files.get(
    { fileId, alt: 'media' },
    { responseType: 'arraybuffer' }
  );
  return Buffer.from(res.data);
}

/**
 * Comprueba si ya existe un archivo en Drive cuyo nombre contiene monthName.
 * @param {string} monthName  — nombre del mes en español minúsculas (ej. 'agosto')
 * @returns {Promise<Object|null>} — el archivo si existe, null si no
 */
async function findFileByMonthName(monthName) {
  const drive = getDriveClient();
  const folderId = config.googleDrive.folderId;
  const q = [
    `'${folderId}' in parents`,
    `mimeType = '${XLSX_MIMETYPE}'`,
    `name contains '${monthName}'`,
    'trashed = false',
  ].join(' and ');
  const res = await drive.files.list({
    q,
    fields: 'files(id, name, modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 5,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = res.data.files || [];
  return files.length ? files[0] : null;
}

/**
 * Sube un buffer xlsx a Google Drive con el nombre indicado.
 * @param {Buffer} buffer
 * @param {string} fileName
 * @returns {Promise<{id: string, name: string}>}
 */
async function uploadFileToDrive(buffer, fileName) {
  const { Readable } = require('stream');
  const drive = getDriveClient();
  const folderId = config.googleDrive.folderId;
  const res = await drive.files.create({
    requestBody: {
      name: fileName,
      parents: [folderId],
      mimeType: XLSX_MIMETYPE,
    },
    media: {
      mimeType: XLSX_MIMETYPE,
      body: Readable.from(buffer),
    },
    fields: 'id, name',
    supportsAllDrives: true,
  });
  return res.data;
}

// ──────────────────────────────────────────────────────────────
// Parseo del workbook
// ──────────────────────────────────────────────────────────────

function readCellText(cell) {
  const v = cell && cell.value;
  if (v == null) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v).trim();
  if (typeof v === 'object') {
    if (Array.isArray(v.richText)) return v.richText.map(r => r.text).join('').trim();
    if (typeof v.text === 'string') return v.text.trim();
    if (typeof v.result !== 'undefined') return String(v.result).trim();
  }
  return String(v).trim();
}

// Clasifica el relleno de una celda en una categoría conocida.
// El sábado puede venir como ARGB FF595959 o como theme color
// ({ theme: 1, tint: ~0.35 }), que es como Excel codifica el "gris claro"
// derivado del color de texto del tema.
function classifyFill(cell) {
  const fill = cell && cell.fill;
  if (!fill || fill.type !== 'pattern' || fill.pattern !== 'solid') return 'none';
  const fg = fill.fgColor;
  if (!fg) return 'none';

  if (fg.argb) {
    const a = String(fg.argb).toUpperCase();
    if (a === COLOR_GUARDIA_SEMANA) return 'azul';
    if (a === COLOR_GUARDIA_SABADO) return 'gris';
    if (a === COLOR_NO_GUARDIA)     return 'rosa';
    return 'other';
  }
  // Sin ARGB → color del tema. Sábado se guarda como theme:1 con tint > 0.
  if (fg.theme === 1 && typeof fg.tint === 'number' && fg.tint > 0.1) return 'gris';
  if (fg.theme === 0) return 'blanco';
  return 'other';
}

async function parseWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);

  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error('[guardias] El workbook descargado no tiene hojas');

  // 1. Leer los nombres de las comerciales en la fila 14, columnas E..M
  const namesByCol = {};
  const headerRow = sheet.getRow(ROW_HEADER_NAMES);
  for (let c = COL_FIRST_NAME; c <= COL_LAST_NAME; c++) {
    const name = readCellText(headerRow.getCell(c));
    if (name) namesByCol[c] = name;
  }

  // 2. Recorrer las filas debajo del header buscando celdas coloreadas
  const dayMap = {};
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber <= ROW_HEADER_NAMES) return;

    const rawDay = row.getCell(COL_DAY_NUMBER).value;
    const dayNumber = typeof rawDay === 'number'
      ? rawDay
      : parseInt(String(rawDay || '').trim(), 10);
    if (!dayNumber || dayNumber < 1 || dayNumber > 31) return;

    const guardias = [];
    for (let c = COL_FIRST_NAME; c <= COL_LAST_NAME; c++) {
      const cat = classifyFill(row.getCell(c));
      if (cat === 'azul' || cat === 'gris') {
        const name = namesByCol[c];
        if (name) guardias.push(name);
      }
    }
    dayMap[dayNumber] = guardias;
  });

  return dayMap;
}

// ──────────────────────────────────────────────────────────────
// Caché por mes
// ──────────────────────────────────────────────────────────────

function monthKey(year, monthIndex) {
  return `${year}-${String(monthIndex + 1).padStart(2, '0')}`;
}

async function loadMonth(year, monthIndex) {
  const key = monthKey(year, monthIndex);
  const file = await withTimeout(findMonthlyFile(monthIndex), 'findMonthlyFile');
  logger.info(`[guardias] Descargando "${file.name}" (${file.id}) para ${key}`);
  const buffer = await withTimeout(downloadFile(file.id), 'downloadFile');
  const dayMap = await parseWorkbook(buffer);
  cache = { monthKey: key, dayMap };
  const conGuardia = Object.values(dayMap).filter(a => a.length > 0).length;
  logger.info(`[guardias] ${key} cargado | ${conGuardia} día(s) con guardia`);
  return cache;
}

async function ensureMonthLoaded(year, monthIndex) {
  const key = monthKey(year, monthIndex);
  if (cache && cache.monthKey === key) return cache;
  return loadMonth(year, monthIndex);
}

// ──────────────────────────────────────────────────────────────
// API pública
// ──────────────────────────────────────────────────────────────

/**
 * Devuelve los nombres de las comerciales de guardia en la fecha dada.
 * Si la fecha cae en domingo, se usa el lunes siguiente.
 *
 * @param {Date|string|number} fecha
 * @returns {Promise<string[]>}
 */
async function getGuardiaDelDia(fecha) {
  const d = fecha instanceof Date ? new Date(fecha.getTime()) : new Date(fecha);
  if (Number.isNaN(d.getTime())) {
    throw new Error('[guardias] Fecha inválida en getGuardiaDelDia');
  }

  // Domingo → lunes siguiente (puede saltar a otro mes)
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);

  const { dayMap } = await ensureMonthLoaded(d.getFullYear(), d.getMonth());
  return dayMap[d.getDate()] || [];
}

function _clearCache() { cache = null; }

module.exports = {
  getGuardiaDelDia,
  _clearCache,
  findFileByMonthName,
  uploadFileToDrive,
  // exportados para tests:
  COLOR_GUARDIA_SEMANA,
  COLOR_GUARDIA_SABADO,
  COLOR_NO_GUARDIA,
};
