/**
 * Метаданные базы данных каталога: источники, дата обновления, периодичность.
 *
 * Каталог формируется курируемой компиляцией открытых источников и
 * обновляется командой. Периодичность обновления — ежемесячно: этого
 * достаточно для формирования предложений в окна инноваций, при этом
 * каталог не пересобирается чаще, чем реально меняются данные вендоров.
 */
const UPDATE_FREQUENCY = 'ежемесячно';
const UPDATE_PERIOD_MONTHS = 1;

const DEFAULT_SOURCES = [
  {
    name: 'Каталог решений ФЦ БАС (карточки решений)',
    type: 'catalog',
    description: 'Карточки решений из открытого каталога ФЦ БАС, выгруженные в catalog_export_v4.csv '
      + 'и разобранные парсером каталога: название, тип, подтип, сценарии применения, кейсы, '
      + 'характеристики, цена.',
    access_type: 'выгрузка (CSV); автоматический API-доступ отсутствует',
    status: 'active',
  },
  {
    name: 'Открытые описания и публичные кейсы вендоров',
    type: 'vendor',
    description: 'Характеристики решений (производительность, точность, грузоподъёмность, сроки '
      + 'внедрения, цена) извлекаются из открытых описаний вендоров и публичных кейсов; '
      + 'числовые значения носят оценочный характер и подлежат верификации.',
    access_type: 'ручной сбор по открытым страницам вендоров; автоматический API-доступ отсутствует',
    status: 'active',
  },
  {
    name: 'Датасеты хакатона — параметры объектов',
    type: 'datasets',
    description: 'Датасеты_хакатон.xlsx: диапазоны параметров объектов (площадь, объём операций, '
      + 'численность персонала, зарплаты, смены, электроэнергия) для расчёта экономики.',
    access_type: 'файл, предоставленный организатором',
    status: 'active',
  },
];

const META_KEYS = {
  updatedAt: 'catalog_updated_at',
  frequency: 'catalog_update_frequency',
  api: 'catalog_api_connection',
  note: 'catalog_update_note',
};

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

function addMonths(isoDate, months) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
}

function formatRu(isoDate) {
  if (!isoDate) return '—';
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}.${parts[1]}.${parts[0]}`;
}

/**
 * Заполняет справочник источников и параметры обновления (если их ещё нет).
 */
function ensureMeta(db) {
  const count = db.prepare('SELECT COUNT(*) as cnt FROM catalog_sources').get().cnt;
  if (count === 0) {
    const insert = db.prepare(
      `INSERT INTO catalog_sources (name, type, url, last_updated, status, description, access_type)
       VALUES (@name, @type, @url, @lastUpdated, @status, @description, @accessType)`,
    );
    const updatedAt = todayISO();
    DEFAULT_SOURCES.forEach((source) => {
      insert.run({
        name: source.name,
        type: source.type,
        url: null,
        lastUpdated: updatedAt,
        status: source.status,
        description: source.description,
        accessType: source.access_type,
      });
    });
  }

  const setMeta = db.prepare(
    `INSERT INTO data_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO NOTHING`,
  );
  const current = db.prepare('SELECT value FROM data_meta WHERE key = ?').get(META_KEYS.updatedAt);
  setMeta.run(META_KEYS.updatedAt, current ? current.value : todayISO());
  setMeta.run(META_KEYS.frequency, UPDATE_FREQUENCY);
  setMeta.run(
    META_KEYS.api,
    'Подключение к внешним базам по API не используется: платформа работает на локальной БД, '
    + 'каталог обновляется из выгрузки CSV и открытых источников.',
  );
  setMeta.run(
    META_KEYS.note,
    'Дата обновления указывается в интерфейсе и в выгрузных документах (PDF, Excel) '
    + 'как дата актуальности данных каталога.',
  );
}

/**
 * Сведения о базе: дата обновления, периодичность, источники, счётчики.
 */
function getCatalogMeta(db) {
  ensureMeta(db);

  const metaRows = db.prepare('SELECT key, value FROM data_meta').all();
  const meta = {};
  metaRows.forEach((row) => { meta[row.key] = row.value; });

  const updatedAt = meta[META_KEYS.updatedAt] || todayISO();
  const nextUpdate = addMonths(updatedAt, UPDATE_PERIOD_MONTHS);

  const sources = db.prepare(
    `SELECT id, name, type, url, last_updated AS lastUpdated, status,
            description, access_type AS accessType, records
     FROM catalog_sources ORDER BY id`,
  ).all();

  const solutions = db.prepare('SELECT COUNT(*) as cnt FROM solutions').get().cnt;
  const verified = db.prepare('SELECT COUNT(*) as cnt FROM solutions WHERE verified = 1').get().cnt;

  return {
    updatedAt,
    updatedAtRu: formatRu(updatedAt),
    frequency: meta[META_KEYS.frequency] || UPDATE_FREQUENCY,
    nextUpdate,
    nextUpdateRu: formatRu(nextUpdate),
    apiConnection: meta[META_KEYS.api] || '',
    note: meta[META_KEYS.note] || '',
    sources,
    counts: { solutions, verified },
  };
}

/**
 * Фиксирует факт обновления базы: обновляет дату в справочнике источников,
 * в карточках решений и в метаданных.
 */
function stampRefresh(db, dateISO) {
  const date = dateISO || todayISO();
  db.prepare('UPDATE catalog_sources SET last_updated = ?').run(date);
  db.prepare('UPDATE solutions SET source_date = ?').run(date);
  db.prepare(
    `INSERT INTO data_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(META_KEYS.updatedAt, date);
  return date;
}

module.exports = { ensureMeta, getCatalogMeta, stampRefresh, formatRu, UPDATE_FREQUENCY };
