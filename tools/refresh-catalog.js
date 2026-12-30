#!/usr/bin/env node
/**
 * Ежемесячное обновление базы данных каталога.
 *
 * Порядок работы: команда получает свежую выгрузку каталога
 * (catalog_export_v4.csv), пересобирает таблицу решений и фиксирует
 * дату обновления базы — она показывается в интерфейсе платформы и
 * в выгрузных документах (PDF, Excel) как дата актуальности данных.
 *
 * Запуск:
 *   node tools/refresh-catalog.js                 # текущая дата
 *   node tools/refresh-catalog.js --date 2026-12-29
 *   node tools/refresh-catalog.js --csv data/catalog_export_v4.csv
 *
 * Планирование (Windows, Планировщик задач):
 *   schtasks /Create /TN "RoboPlatform: обновление каталога" /SC MONTHLY /D 1 /TR "node C:\...\tools\refresh-catalog.js"
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const { initDb, getDb } = require(path.join(ROOT, 'server', 'db'));
const { parseCatalogCsv } = require(path.join(ROOT, 'server', 'services', 'catalog-parser'));
const { stampRefresh, ensureMeta, getCatalogMeta } = require(path.join(ROOT, 'server', 'services', 'catalog-meta'));

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  if (index === -1 || index === process.argv.length - 1) return fallback;
  return process.argv[index + 1];
}

async function main() {
  const csvPath = path.resolve(ROOT, arg('csv', path.join(ROOT, 'catalog_export_v4.csv')));
  const date = arg('date', new Date().toISOString().slice(0, 10));

  if (!fs.existsSync(csvPath)) {
    console.error('Файл каталога не найден:', csvPath);
    process.exit(1);
  }

  initDb();
  const db = getDb();

  const solutions = await parseCatalogCsv(csvPath);
  if (!solutions.length) {
    console.error('В выгрузке не найдено ни одного решения.');
    process.exit(1);
  }

  const insert = db.prepare(`
    INSERT OR REPLACE INTO solutions
    (id, name, vendor, type, solution_type_id, category, subtype, description, features, applicable_to,
     throughput, payload, accuracy, operating_hours, footprint, autonomy, reliability,
     labor_reduction, productivity_lift, co2_reduction, power_kw, implementation_months,
     price, source, source_date, verified, rating, market_potential, region, industry, status, fit)
    VALUES (@id, @name, @vendor, @type, @solution_type_id, @category, @subtype, @description,
            @features, @applicable_to, @throughput, @payload, @accuracy, @operating_hours, @footprint,
            @autonomy, @reliability, @labor_reduction, @productivity_lift, @co2_reduction, @power_kw,
            @implementation_months, @price, @source, @source_date, @verified, @rating, @market_potential,
            @region, @industry, @status, @fit)
  `);

  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM solutions').run();
    solutions.forEach((s) => {
      const features = Array.isArray(s.features) ? JSON.stringify(s.features) : (s.features || '[]');
      insert.run({
        id: s.id, name: s.name, vendor: s.vendor, type: s.type,
        solution_type_id: s.solution_type_id || s.type || 'mobile',
        category: s.category || '', subtype: s.subtype || '', description: s.description || '',
        features, applicable_to: s.applicable_to || '', throughput: s.throughput, payload: s.payload,
        accuracy: s.accuracy, operating_hours: s.operating_hours, footprint: s.footprint,
        autonomy: s.autonomy, reliability: s.reliability, labor_reduction: s.labor_reduction,
        productivity_lift: s.productivity_lift, co2_reduction: s.co2_reduction, power_kw: s.power_kw,
        implementation_months: s.implementation_months, price: s.price, source: s.source || '',
        source_date: date, verified: s.verified || 0, rating: s.rating,
        market_potential: s.market_potential, region: s.region || '', industry: s.industry || '',
        status: s.status || '', fit: s.fit,
      });
    });
    // Служебная строка-заголовок, если она попала в выгрузку
    db.prepare(`DELETE FROM solutions WHERE name = 'Название' AND vendor = 'компания'`).run();
    ensureMeta(db);
    stampRefresh(db, date);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    console.error('Обновление не выполнено:', e.message);
    process.exit(1);
  }

  const meta = getCatalogMeta(db);
  console.log('База данных каталога обновлена');
  console.log('  дата обновления:      ', meta.updatedAtRu);
  console.log('  периодичность:        ', meta.frequency);
  console.log('  следующее обновление: ', meta.nextUpdateRu);
  console.log('  решений в каталоге:   ', meta.counts.solutions);
  console.log('  источников данных:    ', meta.sources.length);
}

main().catch((e) => { console.error(e); process.exit(1); });
