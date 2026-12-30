/**
 * Шрифт с кириллицей для PDF-выгрузок.
 *
 * Стандартные шрифты PDF (Helvetica) кириллицу не содержат: текст
 * выгружаемого отчёта отображается повреждённым. Поэтому при формировании
 * PDF подключается системный TrueType-шрифт с поддержкой кириллицы;
 * если такого шрифта в системе нет, используется запасной вариант.
 */
const fs = require('fs');

const CANDIDATES = {
  regular: [
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/times.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
  ],
  bold: [
    'C:/Windows/Fonts/arialbd.ttf',
    'C:/Windows/Fonts/timesbd.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  ],
};

const cache = {};

function findFont(kind) {
  if (cache[kind] !== undefined) return cache[kind];
  const found = CANDIDATES[kind].find((file) => {
    try { return fs.statSync(file).isFile(); } catch (e) { return false; }
  }) || null;
  cache[kind] = found;
  return found;
}

/**
 * Подключает шрифт с кириллицей к документу.
 * @returns {{regular: string, bold: string, unicode: boolean}}
 */
function applyFont(doc) {
  const regular = findFont('regular');
  if (!regular) {
    return { regular: 'Helvetica', bold: 'Helvetica-Bold', unicode: false };
  }
  doc.registerFont('doc', regular);
  const bold = findFont('bold');
  if (bold) doc.registerFont('doc-bold', bold);
  return { regular: 'doc', bold: bold ? 'doc-bold' : 'doc', unicode: true };
}

module.exports = { applyFont, findFont };
