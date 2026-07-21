'use strict';

const ExcelJS = require('exceljs');
const { DateTime } = require('luxon');
const logger = require('./logger');
const config = require('./config');
const { findFileByMonthName, uploadFileToDrive } = require('./guardiasReader');
const { sendAgentNotification } = require('./mailer');

const MESES_ES = [
  'enero','febrero','marzo','abril','mayo','junio',
  'julio','agosto','septiembre','octubre','noviembre','diciembre',
];

const DIAS_SEMANA = [
  'LUNES','MARTES','MIÉRCOLES','JUEVES','VIERNES','SÁBADO','DOMINGO',
];

// Colores ARGB (mismo que el bot usa para leer)
const COLOR_GUARDIA    = 'FFFFC000'; // ámbar = de guardia
const COLOR_NO_GUARDIA = 'FFCC0066'; // rosa = no de guardia
const COLOR_DOMINGO    = 'FFD9D9D9'; // gris = domingo o festivo
const COLOR_HEADER     = 'FF1F4E79'; // azul oscuro cabecera

function fill(argb) {
  return { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

function thinBorder() {
  const s = { style: 'thin', color: { argb: 'FFB0B0B0' } };
  return { top: s, bottom: s, left: s, right: s };
}

/**
 * Genera un Buffer xlsx con la plantilla de guardias para el mes indicado.
 * La estructura es exactamente la que guardiasReader.js espera:
 *   - Fila 12: nombres de las comerciales en columnas F-M
 *   - Columna E: número del día
 *   - Columna D: nombre del día
 *   - Filas 14-44: un día por fila
 *   - Color FFFFC000 = de guardia
 */
async function generatePlantillaBuffer(year, month) {
  // Comerciales en orden, columnas F(6)-M(13)
  const comerciales = config.agentes
    ? config.agentes
        .filter(a => a.nombreExcel)
        .map(a => a.nombreExcel)
    : ['AGENT1','AGENT3','AGENT5','AGENT9','AGENT6','AGENT7','AGENT4','AGENT8'];

  const wb = new ExcelJS.Workbook();
  const mesNombre = MESES_ES[month].toUpperCase();
  const ws = wb.addWorksheet(`${mesNombre} ${year}`);

  // ── Filas 1-2: título e instrucciones ──────────────────────
  ws.mergeCells('A1:N1');
  const t = ws.getCell('A1');
  t.value = 'PLANTILLA DE GUARDIAS — INMOBILIARIA REALESTATEAGENCY';
  t.font = { bold: true, name: 'Calibri', size: 14, color: { argb: 'FF1F4E79' } };
  t.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 30;

  ws.mergeCells('A2:N2');
  const inst = ws.getCell('A2');
  inst.value =
    'INSTRUCCIONES: (1) El nombre de la hoja ya está puesto  |  ' +
    '(2) Pinta de ÁMBAR las celdas de las comerciales que estén de guardia cada día  |  ' +
    '(3) No muevas ni añadas filas ni columnas';
  inst.font = { italic: true, name: 'Calibri', size: 9, color: { argb: 'FF595959' } };
  inst.alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };
  ws.getRow(2).height = 30;

  // ── Filas 4-6: leyenda ──────────────────────────────────────
  ws.getCell('A4').value = 'LEYENDA:';
  ws.getCell('A4').font = { bold: true, name: 'Calibri', size: 10 };

  ws.getCell('B4').fill = fill(COLOR_GUARDIA);
  ws.getCell('B4').border = thinBorder();
  ws.getCell('C4').value = 'DE GUARDIA (pintar ÁMBAR)';
  ws.getCell('C4').font = { italic: true, name: 'Calibri', size: 9, color: { argb: 'FF595959' } };

  ws.getCell('B5').fill = fill(COLOR_NO_GUARDIA);
  ws.getCell('B5').border = thinBorder();
  ws.getCell('C5').value = 'NO de guardia (pintar ROSA o dejar sin color)';
  ws.getCell('C5').font = { italic: true, name: 'Calibri', size: 9, color: { argb: 'FF595959' } };

  ws.getCell('B6').fill = fill(COLOR_DOMINGO);
  ws.getCell('B6').border = thinBorder();
  ws.getCell('C6').value = 'Domingos o festivos (no hay guardia, pintar GRIS)';
  ws.getCell('C6').font = { italic: true, name: 'Calibri', size: 9, color: { argb: 'FF595959' } };

  // ── Fila 12: cabecera con nombres ──────────────────────────
  ws.getRow(12).height = 22;
  for (const [col, label] of [[4,'DÍA'],[5,'Nº']]) {
    const cell = ws.getCell(12, col);
    cell.value = label;
    cell.fill = fill(COLOR_HEADER);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Calibri', size: 11 };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = thinBorder();
  }
  comerciales.forEach((nombre, i) => {
    const cell = ws.getCell(12, 6 + i);
    cell.value = nombre;
    cell.fill = fill(COLOR_HEADER);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Calibri', size: 11 };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = thinBorder();
  });

  // ── Filas 14-44: días del mes ───────────────────────────────
  const diasEnMes = new Date(year, month + 1, 0).getDate(); // días reales del mes
  for (let dia = 1; dia <= 31; dia++) {
    const fila = 13 + dia;
    ws.getRow(fila).height = 18;

    if (dia > diasEnMes) {
      // Días que no existen en este mes: dejar vacíos en gris
      for (let col = 4; col <= 13; col++) {
        const cell = ws.getCell(fila, col);
        cell.fill = fill(COLOR_DOMINGO);
        cell.border = thinBorder();
      }
      continue;
    }

    const fecha = new Date(year, month, dia);
    const diaSemanaIdx = (fecha.getDay() + 6) % 7; // 0=lunes ... 6=domingo
    const esDomingo = diaSemanaIdx === 6;
    const nombreDia = DIAS_SEMANA[diaSemanaIdx];
    const colorCelda = esDomingo ? COLOR_DOMINGO : COLOR_NO_GUARDIA;

    // Columna D: nombre del día
    const cellD = ws.getCell(fila, 4);
    cellD.value = nombreDia;
    cellD.font = { bold: diaSemanaIdx >= 5, name: 'Calibri', size: 10 };
    cellD.alignment = { horizontal: 'left', vertical: 'middle' };
    cellD.border = thinBorder();
    cellD.fill = fill(esDomingo ? COLOR_DOMINGO : 'FFFFFFFF');

    // Columna E: número del día
    const cellE = ws.getCell(fila, 5);
    cellE.value = dia;
    cellE.alignment = { horizontal: 'center', vertical: 'middle' };
    cellE.border = thinBorder();
    cellE.fill = fill(esDomingo ? COLOR_DOMINGO : 'FFFFFFFF');

    // Columnas F-M: celdas de guardia
    for (let col = 6; col <= 13; col++) {
      const cell = ws.getCell(fila, col);
      cell.value = '';
      cell.fill = fill(colorCelda);
      cell.border = thinBorder();
    }
  }

  // ── Anchos de columna ────────────────────────────────────────
  ws.getColumn(1).width = 2;
  ws.getColumn(2).width = 3;
  ws.getColumn(3).width = 38;
  ws.getColumn(4).width = 13;
  ws.getColumn(5).width = 5;
  for (let col = 6; col <= 13; col++) ws.getColumn(col).width = 12;

  return wb.xlsx.writeBuffer();
}

/**
 * Comprueba si la plantilla del mes siguiente ya existe en Drive.
 * Si no existe, la genera y la sube. Si existe, avisa a Manuel.
 * Siempre avisa a info@ cuando sube una plantilla nueva.
 */
async function checkAndUploadNextMonthPlantilla() {
  const now = DateTime.now().setZone('Europe/Madrid');
  const next = now.plus({ months: 1 });
  const year = next.year;
  const month = next.month - 1; // 0-indexed para Date de JS
  const monthName = MESES_ES[month];
  const fileName = `Guardias ${monthName} ${year}.xlsx`;

  logger.info(`[guardiasPlantilla] Verificando plantilla para ${monthName} ${year}...`);

  try {
    const existing = await findFileByMonthName(monthName);
    if (existing) {
      logger.warn(`[guardiasPlantilla] La plantilla de ${monthName} ya existe en Drive: "${existing.name}"`);
      try {
        await sendAgentNotification(
          'manuelge31824@gmail.com',
          `⚠️ Plantilla de guardias de ${monthName} ya existía en Drive`,
          `Hola Manuel,\n\nEl bot ha intentado subir la plantilla de guardias para ${monthName} ${year} ` +
          `pero ya existe un archivo con ese mes en Drive: "${existing.name}".\n\n` +
          `No se ha subido nada nuevo. Si necesitas reemplazarla, hazlo manualmente.\n\n` +
          `— Bot Inmobiliaria RealEstateAgency`
        );
      } catch (err) {
        logger.error(`[guardiasPlantilla] Error notificando a Manuel: ${err.message}`);
      }
      return;
    }

    logger.info(`[guardiasPlantilla] Generando plantilla para ${monthName} ${year}...`);
    const buffer = await generatePlantillaBuffer(year, month);
    const uploaded = await uploadFileToDrive(Buffer.from(buffer), fileName);
    logger.info(`[guardiasPlantilla] Plantilla subida a Drive: "${uploaded.name}" (${uploaded.id})`);

    // Avisar a las coordinadoras
    try {
      await sendAgentNotification(
        'info@realestateagency.example.com',
        `📅 Plantilla de guardias de ${monthName.charAt(0).toUpperCase() + monthName.slice(1)} lista en Drive`,
        `Hola,\n\nYa está disponible en Google Drive la plantilla de guardias para ` +
        `${monthName.charAt(0).toUpperCase() + monthName.slice(1)} ${year}.\n\n` +
        `Nombre del archivo: ${fileName}\n\n` +
        `Por favor, rellena las celdas de ÁMBAR con las comerciales que estén de guardia ` +
        `cada día antes del 1 de ${monthName}.\n\n` +
        `— Bot Inmobiliaria RealEstateAgency`
      );
    } catch (err) {
      logger.error(`[guardiasPlantilla] Error notificando a info@: ${err.message}`);
    }
  } catch (err) {
    logger.error(`[guardiasPlantilla] Error al generar/subir plantilla: ${err.message}`);
    try {
      await sendAgentNotification(
        'manuelge31824@gmail.com',
        `❌ Error al generar plantilla de guardias de ${monthName}`,
        `El bot no ha podido generar o subir la plantilla de guardias para ${monthName} ${year}.\n\nError: ${err.message}\n\n— Bot Inmobiliaria RealEstateAgency`
      );
    } catch { /* silenciar */ }
  }
}

module.exports = { checkAndUploadNextMonthPlantilla };
