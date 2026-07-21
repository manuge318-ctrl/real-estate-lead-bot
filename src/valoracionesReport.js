'use strict';

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const { DateTime } = require('luxon');

const { searchValoracionEmails } = require('./imapClient');
const { parseValoraciones } = require('./valoracionesParser');
const {
  sendValoracionesReport,
  resolveValoracionesRecipients,
} = require('./mailer');
const logger = require('./logger');

const DATA_DIR = path.join(__dirname, '..', 'data');
const MADRID_TZ = 'Europe/Madrid';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const VALORACIONES_SENDER = 'noreply@idealista.com';
const VALORACIONES_SUBJECT_RE = /nuevas?\s+valoraci[oó]n/i;

function formatDate(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch {
    return iso || '—';
  }
}

function pdfFileName(now) {
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `valoraciones_${yyyy}-${mm}-${dd}.pdf`;
}

function buildPdf(entries, outPath, weekRange) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' });
    const stream = fs.createWriteStream(outPath);
    doc.pipe(stream);

    doc.fontSize(18).text('Resumen semanal de valoraciones', { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(11).fillColor('#555')
      .text(`Idealista — ${weekRange}`, { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(10).fillColor('#777')
      .text(`Total: ${entries.length} valoración(es)`, { align: 'center' });
    doc.moveDown(1);

    if (!entries.length) {
      doc.fontSize(12).fillColor('#000')
        .text('No se han recibido valoraciones esta semana.', { align: 'center' });
      doc.end();
      stream.on('finish', () => resolve(outPath));
      stream.on('error', reject);
      return;
    }

    const sorted = [...entries].sort(
      (a, b) => new Date(a.receivedAt) - new Date(b.receivedAt)
    );

    const headers = ['Fecha', 'Dirección', 'Tipo', 'm²', 'Precio', 'Intención'];
    const widths  = [62,      170,         60,     45,    70,       108];
    const startX = doc.page.margins.left;
    let y = doc.y;

    doc.fontSize(9).fillColor('#000');
    doc.font('Helvetica-Bold');
    drawRow(doc, headers, widths, startX, y, '#eeeeee');
    y = doc.y;
    doc.font('Helvetica');

    for (const v of sorted) {
      const cells = [
        formatDate(v.receivedAt),
        v.address || '—',
        v.type || '—',
        v.surface || '—',
        v.price || '—',
        v.intention || '—',
      ];
      const rowHeight = drawRow(doc, cells, widths, startX, y, null);
      y += rowHeight;

      if (y > doc.page.height - doc.page.margins.bottom - 40) {
        doc.addPage();
        y = doc.page.margins.top;
      }
    }

    doc.end();
    stream.on('finish', () => resolve(outPath));
    stream.on('error', reject);
  });
}

function drawRow(doc, cells, widths, startX, y, fillColor) {
  const padding = 4;
  const heights = cells.map((cell, i) =>
    doc.heightOfString(String(cell), { width: widths[i] - padding * 2 })
  );
  const rowHeight = Math.max(...heights) + padding * 2;

  if (fillColor) {
    const totalWidth = widths.reduce((a, b) => a + b, 0);
    doc.rect(startX, y, totalWidth, rowHeight).fill(fillColor);
    doc.fillColor('#000');
  }

  let x = startX;
  for (let i = 0; i < cells.length; i++) {
    doc.text(String(cells[i]), x + padding, y + padding, {
      width: widths[i] - padding * 2,
    });
    x += widths[i];
  }

  doc.y = y + rowHeight;
  return rowHeight;
}

// Ventana del informe: [now − 7 días, now), anclada en Europe/Madrid.
function reportWindow(now) {
  const end = DateTime.fromJSDate(now).setZone(MADRID_TZ);
  const start = end.minus({ milliseconds: WEEK_MS });
  return { start, end, startMs: start.toMillis(), endMs: end.toMillis() };
}

function weekRangeLabel(now) {
  const { start, end } = reportWindow(now);
  const fmt = (dt) => dt.toFormat('dd/MM/yyyy HH:mm');
  return `${fmt(start)} → ${fmt(end)} (Europe/Madrid)`;
}

/**
 * Recolecta las valoraciones de la ventana directamente desde IMAP.
 * El buzón es la fuente única de verdad (no se usa store en disco).
 */
async function collectEntriesFromMailbox(startMs, endMs) {
  // SINCE en IMAP es granular a día; pedimos 1 día extra de margen y luego
  // filtramos finamente por message.date en [startMs, endMs).
  const sinceForImap = new Date(startMs - DAY_MS);
  const messages = await searchValoracionEmails({ since: sinceForImap });

  const entries = [];
  let matched = 0;
  let droppedByDate = 0;
  let droppedBySubjectOrSender = 0;

  for (const msg of messages) {
    if (msg.from !== VALORACIONES_SENDER || !VALORACIONES_SUBJECT_RE.test(msg.subject)) {
      droppedBySubjectOrSender++;
      continue;
    }
    if (!msg.date) {
      droppedByDate++;
      continue;
    }
    const t = msg.date.getTime();
    if (t < startMs || t >= endMs) {
      droppedByDate++;
      continue;
    }
    matched++;
    const parsed = parseValoraciones(msg.html, msg.date);
    if (parsed.length) entries.push(...parsed);
  }

  logger.info(
    `[valoracionesReport] IMAP: ${messages.length} candidato(s) | ${matched} en ventana | ` +
    `${droppedByDate} fuera de fecha | ${droppedBySubjectOrSender} descartado(s) por remitente/asunto | ` +
    `${entries.length} valoración(es) extraída(s)`
  );

  return entries;
}

async function runWeeklyReport() {
  const now = new Date();
  const { startMs, endMs } = reportWindow(now);
  const range = weekRangeLabel(now);

  const { recipients, isTest } = resolveValoracionesRecipients();
  if (!recipients.length) {
    logger.warn(
      '[valoracionesReport] Sin destinatarios configurados (COMERCIALES_VALORACIONES vacío). Se omite el envío.'
    );
    return { sent: false, count: 0, pdfPath: null, recipients: [] };
  }

  const entries = await collectEntriesFromMailbox(startMs, endMs);

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const pdfPath = path.join(DATA_DIR, pdfFileName(now));

  await buildPdf(entries, pdfPath, range);
  logger.info(
    `[valoracionesReport] PDF generado: ${pdfPath} | ${entries.length} valoración(es) | ${range}`
  );

  await sendValoracionesReport(recipients, pdfPath, {
    count: entries.length,
    range,
    isTest,
  });
  logger.info(
    `[valoracionesReport] PDF enviado a ${recipients.join(', ')}${isTest ? ' [VALORACIONES_TEST_RECIPIENT]' : ''}`
  );

  return { sent: true, count: entries.length, pdfPath, recipients };
}

module.exports = { runWeeklyReport, buildPdf };
