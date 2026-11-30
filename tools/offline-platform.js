/**
 * Офлайн-сервис платформы роботизации.
 *
 * Задача: дать тот же HTTP-API, что и боевой сервис (Express + SQLite),
 * но без базы данных, без express и без единой npm-зависимости.
 * Каталог берётся напрямую из CSV `catalog_export_v4.csv`, расчёт и
 * симуляция — из чистых сервисов `server/services/calculation.js` и
 * `server/services/simulation.js` (они зависят только от `shared/*`).
 *
 * Запуск из корня каталога платформы:
 *     node tools/offline-platform.js
 *
 * Переменные окружения:
 *     PORT         — порт HTTP-сервера (по умолчанию 5003)
 *     CATALOG_CSV  — путь к каталогу решений (по умолчанию ../catalog_export_v4.csv)
 *
 * Маршруты:
 *     GET  /api/health
 *     GET  /api/catalog/solutions
 *     GET  /api/catalog/solutions/:id
 *     POST /api/calculation
 *     POST /api/simulation/run
 */

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const calculation = require('../server/services/calculation');
const simulation = require('../server/services/simulation');

const ROOT_DIR = path.join(__dirname, '..');
const CATALOG_CSV = process.env.CATALOG_CSV
    ? path.resolve(process.env.CATALOG_CSV)
    : path.join(ROOT_DIR, 'catalog_export_v4.csv');
const PORT = Number(process.env.PORT) || 5003;
const MAX_BODY_BYTES = 10 * 1024 * 1024; // тот же лимит, что у express.json()

// ---------------------------------------------------------------------------
// Разбор CSV
// ---------------------------------------------------------------------------

/**
 * Разбирает CSV в массив массивов строк.
 * Поддерживает кавычки, экранированные кавычки (""), переводы строк
 * внутри кавычек и разделитель по умолчанию «;».
 */
function parseCsv(text, separator) {
    const sep = separator || ';';
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let fieldStarted = false;
    let i = 0;

    while (i < text.length) {
        const ch = text[i];

        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i += 2;
                    continue;
                }
                inQuotes = false;
                i += 1;
                continue;
            }
            field += ch;
            i += 1;
            continue;
        }

        if (ch === '"') {
            inQuotes = true;
            fieldStarted = true;
            i += 1;
            continue;
        }
        if (ch === sep) {
            row.push(field);
            field = '';
            fieldStarted = true;
            i += 1;
            continue;
        }
        if (ch === '\r') {
            i += 1;
            continue;
        }
        if (ch === '\n') {
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
            fieldStarted = false;
            i += 1;
            continue;
        }

        field += ch;
        fieldStarted = true;
        i += 1;
    }

    if (fieldStarted || field.length > 0) {
        row.push(field);
        rows.push(row);
    }

    return rows;
}

/** Убирает BOM в начале строки. */
function stripBOM(str) {
    if (!str) return str;
    if (str.charCodeAt(0) === 0xFEFF) return str.slice(1);
    return str;
}

// Русские заголовки CSV → английские поля записи каталога.
const HEADER_MAP = {
    'id': 'id',
    'Название': 'name',
    'тип': 'type',
    'статус': 'status',
    'компания': 'vendor',
    'описание': 'description',
    'Тип': 'category',
    'Подтип': 'subtype',
    'Сценарий': 'scenario',
    'Кейсы': 'cases',
    'УГТ': 'rating',
    'Рын Потенциал': 'market_potential',
    'Регион': 'region',
    'Отрасль': 'industry',
    'Цена изделия': 'price',
};

// Позиционный порядок колонок (как в боевом парсере) — запасной вариант,
// если первая строка файла не распознана как заголовок.
const CSV_HEADERS = ['id', 'name', 'type', 'status', 'vendor', 'description', 'category',
    'subtype', 'scenario', 'cases', 'rating', 'market_potential', 'region', 'industry', 'price'];

/**
 * Разбирает CSV каталога в массив сырых записей (строковые значения).
 */
function readCatalogRows(filePath) {
    const text = fs.readFileSync(filePath, 'utf8');
    const rows = parseCsv(text, ';');
    if (!rows.length) return [];

    const first = rows[0].map(stripBOM);
    const known = first.every((h) => Object.prototype.hasOwnProperty.call(HEADER_MAP, h));

    const dataRows = known ? rows.slice(1) : rows;
    const order = known ? null : CSV_HEADERS;

    const out = [];
    dataRows.forEach((cells) => {
        const record = {};
        if (known) {
            first.forEach((header, idx) => {
                record[HEADER_MAP[header]] = cells[idx] === undefined ? '' : cells[idx];
            });
        } else {
            order.forEach((key, idx) => {
                record[key] = cells[idx] === undefined ? '' : cells[idx];
            });
        }
        out.push(record);
    });

    return out;
}

// ---------------------------------------------------------------------------
// Построение записей каталога
// ---------------------------------------------------------------------------

// Тип решения → код типа для справочника solution_types.
const CATEGORY_MAP = {
    'Мобильные роботы': 'mobile',
    'Автономные наземные транспортные средства': 'agv',
    'Роботы-манипуляторы': 'manipulator',
    'Стационарные роботизированные системы': 'stationary',
    'Робот-уборщик': 'cleaning',
    'Роботы-уборщики': 'cleaning',
    'Роботы-доставщики': 'delivery',
    'Роботы-инспекторы': 'inspection',
    'Программное обеспечение': 'software',
    'ПО': 'software',
    'ПО БРС': 'software',
    'БАС': 'inspection',
    'Антропоморфные роботы': 'custom',
    'Мобильные манипуляторы': 'manipulator',
    'Морские роботы': 'custom',
    'Другое': 'custom',
};

/**
 * Переводит строку CSV в запись каталога: английские поля + метрики.
 * Логика один в один соответствует боевому парсеру, чтобы офлайн-каталог
 * совпадал с боевым до последнего поля.
 */
function buildSolution(data, sourceDate) {
    const priceStr = (data.price || '').replace(/\s/g, '').replace(',', '.');
    const price = parseFloat(priceStr) || null;
    const rating = data.rating ? parseFloat(data.rating) : null;
    const marketPotential = data.market_potential ? parseFloat(data.market_potential) : null;

    let applicableTo = [];
    const industry = (data.industry || '').trim().toLowerCase();
    const scenario = (data.scenario || '').trim().toLowerCase();
    const category = (data.category || '').trim();
    const subtype = (data.subtype || '').trim();
    const description = (data.description || '').trim().toLowerCase();
    const cases = (data.cases || '').trim().toLowerCase();

    // Отрасль → применимые типы объектов
    if (industry.includes('торгов')) {
        applicableTo.push('warehouse', 'retail');
    }
    if (industry.includes('промышл')) {
        applicableTo.push('warehouse', 'terminal', 'manufacturing');
    }
    if (industry.includes('сельск')) {
        applicableTo.push('custom', 'farm');
    }
    if (industry.includes('логистик') || industry.includes('транспорт')) {
        applicableTo.push('terminal', 'warehouse');
    }
    if (industry.includes('авиа') || industry.includes('аэропорт')) {
        applicableTo.push('airport');
    }
    if (industry.includes('медицин') || industry.includes('здравоохран')) {
        applicableTo.push('medical');
    }
    if (industry.includes('безопасн') || industry.includes('охран')) {
        applicableTo.push('airport', 'terminal', 'warehouse', 'campus', 'security_site');
    }
    if (industry.includes('жкх') || industry.includes('коммунал')) {
        applicableTo.push('campus', 'terminal', 'municipal');
    }
    if (industry.includes('строитель')) {
        applicableTo.push('warehouse', 'terminal', 'construction_site');
    }
    if (industry.includes('энерг') || industry.includes('топлив') || industry.includes('тэк')) {
        applicableTo.push('warehouse', 'terminal', 'energy_facility');
    }
    if (industry.includes('лесн') || industry.includes('лесхоз')) {
        applicableTo.push('warehouse', 'terminal', 'forest');
    }
    if (industry.includes('сельское')) {
        applicableTo.push('custom', 'farm');
    }

    // Сценарий применения → применимые типы объектов
    if (scenario.includes('склад') || scenario.includes('логистик') || scenario.includes('внутрисклад')) {
        if (!applicableTo.includes('warehouse')) applicableTo.push('warehouse');
    }
    if (scenario.includes('производствен') || scenario.includes('внутрипроизвод')) {
        applicableTo.push('warehouse', 'terminal', 'manufacturing');
    }
    if (scenario.includes('перевозк') || scenario.includes('транспорт')) {
        applicableTo.push('terminal', 'warehouse');
    }
    if (scenario.includes('багаж') || scenario.includes('аэропорт')) {
        applicableTo.push('airport');
    }
    if (scenario.includes('уборк') || scenario.includes('клининг') || scenario.includes('улиц')) {
        applicableTo.push('campus', 'retail', 'medical', 'airport', 'municipal');
    }
    if (scenario.includes('питание') || scenario.includes('доставк') || scenario.includes('еда')) {
        applicableTo.push('medical', 'campus');
    }
    if (scenario.includes('инвентар') || scenario.includes('склад')) {
        applicableTo.push('warehouse', 'terminal');
    }
    if (scenario.includes('мониторинг') || scenario.includes('патрул') || scenario.includes('охран')) {
        applicableTo.push('airport', 'terminal', 'warehouse', 'campus', 'security_site');
    }
    if (scenario.includes('вспашк') || scenario.includes('урожай') || scenario.includes('сбор') || scenario.includes('поле')) {
        applicableTo.push('custom', 'farm');
    }
    if (scenario.includes('птицевод') || scenario.includes('вакцин')) {
        applicableTo.push('custom', 'farm');
    }
    if (scenario.includes('водн') || scenario.includes('труб') || scenario.includes('диагност')) {
        applicableTo.push('terminal', 'campus', 'municipal', 'energy_facility');
    }
    if (scenario.includes('зарядк')) {
        applicableTo.push('terminal', 'airport', 'campus');
    }
    if (scenario.includes('торг') || scenario.includes('вендинг') || scenario.includes('магазин')) {
        applicableTo.push('retail', 'warehouse');
    }
    if (scenario.includes('производство') || scenario.includes('сборк') || scenario.includes('погрузк') || scenario.includes('укладк') || scenario.includes('сварк')) {
        applicableTo.push('warehouse', 'terminal', 'manufacturing');
    }
    if (scenario.includes('сельск') || scenario.includes('агро') || scenario.includes('ферм') || scenario.includes('посев')) {
        applicableTo.push('custom', 'farm');
    }
    if (scenario.includes('лесн') || scenario.includes('лесхоз') || scenario.includes('лесозаготов')) {
        applicableTo.push('warehouse', 'terminal', 'forest');
    }
    if (scenario.includes('строит') || scenario.includes('дорожн') || scenario.includes('асфальт') || scenario.includes('бульдозер') || scenario.includes('катк')) {
        applicableTo.push('warehouse', 'terminal', 'construction_site');
    }
    if (scenario.includes('энерг') || scenario.includes('трубопровод') || scenario.includes('лэн') || scenario.includes('электро')) {
        applicableTo.push('warehouse', 'terminal', 'energy_facility');
    }

    // Ключевые слова в описании и кейсах
    const combinedText = scenario + ' ' + description + ' ' + cases;
    if (combinedText.includes('аэропорт') || combinedText.includes('багаж') || combinedText.includes('перевозк грузов на закрытых площадк')) {
        applicableTo.push('airport');
    }
    if (combinedText.includes('терминал') || combinedText.includes('кросс-док') || combinedText.includes('cross-dock')) {
        applicableTo.push('terminal');
    }
    if (combinedText.includes('медучрежд') || combinedText.includes('больниц') || combinedText.includes('поликлиник') || combinedText.includes('лекарств') || combinedText.includes('биоматериал') || combinedText.includes('анализ') || combinedText.includes('медицинск')) {
        applicableTo.push('medical');
    }
    if (combinedText.includes('университет') || combinedText.includes('кампус') || combinedText.includes('мфц') || combinedText.includes('бизнес-центр') || combinedText.includes('офисн')) {
        applicableTo.push('campus');
    }
    if (combinedText.includes('магазин') || combinedText.includes('торгов') || combinedText.includes('ритейл') || combinedText.includes('супермаркет') || combinedText.includes('маркетплейс') || combinedText.includes('e-commerce') || combinedText.includes('интернет-магазин')) {
        applicableTo.push('retail');
    }

    applicableTo = [...new Set(applicableTo)];
    if (applicableTo.length === 0) applicableTo = ['warehouse'];

    const typeId = CATEGORY_MAP[category] || 'custom';
    const name = data.name || '';

    // Грузоподъёмность — из названия или описания
    let payload = null;
    const payloadMatch = name.match(/грузоподъ[её]мност[ьи].*?(\d[\d\s\u00A0]*)\s*(кг|т|тонн)/i) ||
        description.match(/грузоподъ[её]мност[ьи].*?(\d[\d\s\u00A0]*)\s*(кг|т|тонн)/i);
    if (payloadMatch) {
        const val = parseFloat(payloadMatch[1].replace(/\s/g, '').replace(/\u00A0/g, ''));
        if (!isNaN(val)) {
            payload = payloadMatch[2].toLowerCase().startsWith('т') ? val * 1000 : val;
        }
    }

    // Автономность — из названия или описания
    let autonomy = null;
    const autMatch = name.match(/автономн[а-я]*\s*(\d[\d\s\u00A0]*)\s*ч/i) ||
        description.match(/автономн[а-я]*\s*(\d[\d\s\u00A0]*)\s*ч/i);
    if (autMatch) {
        const val = parseFloat(autMatch[1].replace(/\s/g, '').replace(/\u00A0/g, ''));
        if (!isNaN(val)) autonomy = val;
    }

    // Габариты — из описания или кейсов
    let footprint = null;
    const footprintMatch = description.match(/габарит[а-я]*\s*[\d×x\s\u00A0]*(\d[\d\s\u00A0]*)\s*[мм]/i) ||
        description.match(/площад[ьи].*?(\d[\d\s\u00A0]*)\s*м[²2]/i) ||
        cases.match(/площад[ьи].*?(\d[\d\s\u00A0]*)\s*м[²2]/i);
    if (footprintMatch) {
        const val = parseFloat(footprintMatch[1].replace(/\s/g, '').replace(/\u00A0/g, ''));
        if (!isNaN(val)) footprint = val;
    }

    // Производительность — из кейсов внедрения
    let throughput = null;
    if (data.cases) {
        // «производительность ... с 4 до 8 тысяч отгрузок за смену» → значение «за смену»
        const shiftMatch = data.cases.match(/(\d+\s*(?:тыс|тысяч|т\.?\s*ы\.?\s*с)?)\s*(?:отгрузок?|посыл|заказ|короб|ед|pallet|паллет|операци|посад|груз)\s*(?:за|v)\s*смен/i);
        if (shiftMatch) {
            let n = shiftMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
            n = n.replace(/тыс/g, '000').replace(/тысяч/g, '000').replace(/т\.?\s*ы\.?\s*с/g, '000');
            const val = parseFloat(n);
            if (!isNaN(val)) throughput = val;
        }
        // «X шт/ч», «X ед/ч», «X короб/ч» — явная почасовая производительность
        if (!throughput) {
            const thMatch2 = data.cases.match(/(\d[\d\s\u00A0]*)\s*(?:шт|ед|короб|посыл|паллет|заказ)\/?ч/i);
            if (thMatch2) {
                const val = parseFloat(thMatch2[1].replace(/\s/g, '').replace(/\u00A0/g, ''));
                if (!isNaN(val)) throughput = val;
            }
        }
        // «пропускная способность X» / «производительность X» с единицами в час
        if (!throughput) {
            const thMatch3 = data.cases.match(/(?:пропускн|производительност)\s*\D*(\d[\d\s\u00A0]*)\s*(?:шт|ед|короб|посыл|паллет|заказ|тонн)\/?ч/i);
            if (thMatch3) {
                const val = parseFloat(thMatch3[1].replace(/\s/g, '').replace(/\u00A0/g, ''));
                if (!isNaN(val)) throughput = val;
            }
        }
        // «X роботов ... Y заказов в год» — пересчёт на робота в час
        if (!throughput) {
            const robotMatch = data.cases.match(/(\d+)\s*роботов?/i);
            const yearMatch = data.cases.match(/(\d[\d\s\u00A0]*(?:тыс|млн)?)\s*заказ.*?(?:год|в год|за год)/i);
            if (robotMatch && yearMatch) {
                const robots = parseInt(robotMatch[1]);
                let orders = yearMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                orders = orders.replace(/тыс/g, '000').replace(/млн/g, '000000');
                const totalOrders = parseFloat(orders);
                if (!isNaN(totalOrders) && robots > 0) {
                    throughput = Math.round(totalOrders / robots / 365 / 16);
                }
            }
        }
        // «X роботов ... Y млн заказов» без «год» — считаем годовой объём
        if (!throughput) {
            const robotMatch = data.cases.match(/(\d+)\s*роботов?/i);
            const ordersMatch = data.cases.match(/(\d[\d\s\u00A0]*(?:тыс|млн)?)\s*заказ/i);
            if (robotMatch && ordersMatch) {
                const robots = parseInt(robotMatch[1]);
                let orders = ordersMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                orders = orders.replace(/тыс/g, '000').replace(/млн/g, '000000');
                const totalOrders = parseFloat(orders);
                if (!isNaN(totalOrders) && robots > 0) {
                    throughput = Math.round(totalOrders / robots / 365 / 16);
                }
            }
        }
        // «X роботов ... Y операций в год»
        if (!throughput) {
            const robotMatch = data.cases.match(/(\d+)\s*роботов?/i);
            const opsMatch = data.cases.match(/(\d[\d\s\u00A0]*(?:тыс|млн)?)\s*(?:операци|отгруз|груз|посыл).*?(?:год|в год|за год)/i);
            if (robotMatch && opsMatch) {
                const robots = parseInt(robotMatch[1]);
                let ops = opsMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                ops = ops.replace(/тыс/g, '000').replace(/млн/g, '000000');
                const totalOps = parseFloat(ops);
                if (!isNaN(totalOps) && robots > 0) {
                    throughput = Math.round(totalOps / robots / 365 / 16);
                }
            }
        }
        // «X роботов ... Y операций» без «год»
        if (!throughput) {
            const robotMatch = data.cases.match(/(\d+)\s*роботов?/i);
            const opsMatch = data.cases.match(/(\d[\d\s\u00A0]*(?:тыс|млн)?)\s*(?:операци|отгруз|груз|посыл)/i);
            if (robotMatch && opsMatch) {
                const robots = parseInt(robotMatch[1]);
                let ops = opsMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                ops = ops.replace(/тыс/g, '000').replace(/млн/g, '000000');
                const totalOps = parseFloat(ops);
                if (!isNaN(totalOps) && robots > 0) {
                    throughput = Math.round(totalOps / robots / 365 / 16);
                }
            }
        }
        // «X тыс. паллет/сутки» — суточный объём
        if (!throughput) {
            const dailyMatch = data.cases.match(/(\d[\d\s\u00A0]*(?:тыс|тысяч)?)\s*(?:паллет|поддон|посыл|груз|короб)\s*(?:\/сут|в\s*сутк|за\s*сутк)/i);
            if (dailyMatch) {
                let n = dailyMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                n = n.replace(/тыс/g, '000').replace(/тысяч/g, '000');
                const daily = parseFloat(n);
                if (!isNaN(daily)) {
                    throughput = Math.round(daily / 16);
                }
            }
        }
        // «X роботов ... Y человеко-часов» — грубая оценка
        if (!throughput) {
            const robotMatch = data.cases.match(/(\d+)\s*роботов?/i);
            const laborMatch = data.cases.match(/(\d[\d\s\u00A0]*)\s*человеко-час/i);
            if (robotMatch && laborMatch) {
                const robots = parseInt(robotMatch[1]);
                let labor = laborMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                const laborHours = parseFloat(labor);
                if (!isNaN(laborHours) && robots > 0) {
                    throughput = Math.round(laborHours / robots / 365 / 16 * 15);
                }
            }
        }
        // «X единиц в месяц»
        if (!throughput) {
            const monthlyMatch = data.cases.match(/(\d+)\s*(?:единиц?|шт|роботов?)\s*в\s*месяц/i);
            if (monthlyMatch) {
                const monthly = parseInt(monthlyMatch[1]);
                if (!isNaN(monthly)) {
                    throughput = Math.round(monthly / 30 / 16);
                }
            }
        }
        // «X кг/смену» или «X тонн/смену»
        if (!throughput) {
            const shiftPayloadMatch = data.cases.match(/(\d[\d\s\u00A0]*(?:тыс|тысяч)?)\s*(?:кг|тонн)\s*(?:\/смен|за\s*смен|в\s*смен)/i);
            if (shiftPayloadMatch) {
                let n = shiftPayloadMatch[1].replace(/\s/g, '').replace(/\u00A0/g, '');
                n = n.replace(/тыс/g, '000').replace(/тысяч/g, '000');
                const payloadPerShift = parseFloat(n);
                if (!isNaN(payloadPerShift)) {
                    const avgPayload = payload || 100;
                    throughput = Math.round(payloadPerShift / avgPayload / 16);
                }
            }
        }
        // «время ... Y секунд» — время цикла
        if (!throughput) {
            const cycleMatch = data.cases.match(/(?:время|цикл|сбор|сборк).*?(\d[\d\s\u00A0]*)\s*сек/i);
            if (cycleMatch) {
                const cycleSec = parseFloat(cycleMatch[1].replace(/\s/g, ''));
                if (!isNaN(cycleSec) && cycleSec > 0) {
                    throughput = Math.round(3600 / cycleSec);
                }
            }
        }
    }

    // Режим работы — из описания
    let operatingHours = 16;
    const ohMatch = description.match(/(\d+)\s*ч\/сут/i) || description.match(/работ[аы]\s*(\d+)\s*ч/i);
    if (ohMatch) {
        const val = parseInt(ohMatch[1]);
        if (!isNaN(val) && val > 0 && val <= 24) operatingHours = val;
    }

    // Надёжность и точность — из рейтинга
    let reliability = 97.0;
    if (rating && rating > 0) {
        reliability = Math.min(99, 90 + rating);
    }
    let accuracy = 98.5;
    if (rating && rating > 0) {
        accuracy = Math.min(99.9, 95 + rating * 0.5);
    }

    // Мощность — оценка по грузоподъёмности и типу решения
    let powerKw = null;
    if (payload) {
        if (typeId === 'agv' || category.includes('грузов') || category.includes('тягач') || category.includes('погрузчик')) {
            powerKw = Math.max(2, payload / 500);
        } else if (typeId === 'mobile') {
            powerKw = Math.max(0.5, payload / 1000);
        } else if (typeId === 'stationary') {
            powerKw = Math.max(5, payload / 100);
        } else if (typeId === 'cleaning') {
            powerKw = 1.5;
        }
    }

    // Срок внедрения — по типу решения и статусу
    let implMonths = 6;
    if (data.status === 'rnd') implMonths = 18;
    else if (data.status === 'piloting') implMonths = 12;
    else if (typeId === 'stationary') implMonths = 12;
    else if (typeId === 'manipulator') implMonths = 8;

    // Заявленный эффект по труду и производительности — по типу решения
    let laborReduction = null;
    let productivityLift = null;
    if (typeId === 'mobile' || typeId === 'agv') {
        laborReduction = 0.35;
        productivityLift = 0.25;
    } else if (typeId === 'stationary') {
        laborReduction = 0.5;
        productivityLift = 0.6;
    } else if (typeId === 'cleaning') {
        laborReduction = 0.3;
        productivityLift = 0.2;
    } else if (typeId === 'manipulator') {
        laborReduction = 0.4;
        productivityLift = 0.35;
    } else if (typeId === 'delivery') {
        laborReduction = 0.25;
        productivityLift = 0.2;
    } else if (typeId === 'inspection') {
        laborReduction = 0.2;
        productivityLift = 0.15;
    } else if (typeId === 'software') {
        laborReduction = 0.15;
        productivityLift = 0.4;
    }

    return {
        id: data.id,
        name: name,
        vendor: data.vendor || '',
        type: data.type || '',
        solution_type_id: typeId,
        category: category || '',
        subtype: data.subtype || '',
        description: data.description || '',
        features: [],
        applicable_to: applicableTo.join(','),
        throughput: throughput,
        payload: payload,
        accuracy: accuracy,
        operating_hours: operatingHours,
        footprint: footprint,
        autonomy: autonomy,
        reliability: reliability,
        labor_reduction: laborReduction,
        productivity_lift: productivityLift,
        co2_reduction: 0.1,
        power_kw: powerKw,
        implementation_months: implMonths,
        price: price,
        source: 'ФЦ БАС каталог 2008',
        source_date: sourceDate,
        verified: data.type === 'brs' ? 1 : 0,
        rating: rating,
        market_potential: marketPotential,
        region: data.region || '',
        industry: data.industry || '',
        status: data.status || '',
        fit: rating ? (rating / 9 * 100) : 80,
    };
}

// ---------------------------------------------------------------------------
// Хранилище каталога в памяти
// ---------------------------------------------------------------------------

/** Метка времени в формате SQLite datetime('now'). */
function sqliteNow() {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

const state = {
    solutions: [],
    byId: new Map(),
    loadedAt: null,
};

/**
 * Загружает каталог из CSV в память.
 * Дубликаты id пропускаются (первое вхождение выигрывает) — как в боевом сервисе.
 */
function loadCatalog() {
    if (!fs.existsSync(CATALOG_CSV)) {
        throw new Error('Файл каталога не найден: ' + CATALOG_CSV);
    }
    const sourceDate = new Date().toISOString().split('T')[0];
    const now = sqliteNow();
    const rows = readCatalogRows(CATALOG_CSV);
    const seen = new Set();
    const solutions = [];

    rows.forEach((row) => {
        if (!row.id || !row.name) return;
        const id = stripBOM(row.id);
        if (seen.has(id)) return;
        seen.add(id);
        const sol = buildSolution(row, sourceDate);
        sol.id = id;
        sol.created_at = now;
        sol.updated_at = now;
        solutions.push(sol);
    });

    state.solutions = solutions;
    state.byId = new Map(solutions.map((s) => [s.id, s]));
    state.loadedAt = now;
    return solutions.length;
}

// ---------------------------------------------------------------------------
// Аналоги SQL-фильтров SQLite
// ---------------------------------------------------------------------------

/**
 * Сворачивает регистр ASCII-символов (кириллица остаётся регистрозависимой,
 * как в SQLite с default LIKE).
 */
function foldAscii(str) {
    return String(str).replace(/[A-Za-z]/g, (c) => c.toLowerCase());
}

/**
 * Аналог SQL LIKE: % — любая последовательность символов, _ — один символ.
 * Регистронезависимо только для ASCII (поведение SQLite по умолчанию).
 */
function likeMatch(value, pattern) {
    const text = foldAscii(value == null ? '' : value);
    const pat = foldAscii(pattern == null ? '' : pattern);

    let regex = '';
    for (let i = 0; i < pat.length; i++) {
        const ch = pat[i];
        if (ch === '%') {
            regex += '[\\s\\S]*';
        } else if (ch === '_') {
            regex += '[\\s\\S]';
        } else {
            regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
    }

    try {
        return new RegExp('^' + regex + '$').test(text);
    } catch (e) {
        return false;
    }
}

/** Число из строки запроса (как parseInt/parseFloat в SQLite-драйвере). */
function toInt(value, fallback) {
    const parsed = parseInt(value, 10);
    return isNaN(parsed) ? fallback : parsed;
}

function toFloat(value, fallback) {
    const parsed = parseFloat(value);
    return isNaN(parsed) ? fallback : parsed;
}

/**
 * Фильтрует и сортирует каталог так же, как боевой SQL-запрос:
 *   WHERE (applicable_to LIKE ? OR applicable_to = ?)
 *     AND (type = ? OR solution_type_id = ?)
 *     AND (name LIKE ? OR vendor LIKE ? OR description LIKE ?)
 *     AND fit >= ?
 *   ORDER BY fit DESC, price ASC
 */
function querySolutions(query) {
    const objectType = query.get('object_type');
    const type = query.get('type');
    const search = query.get('search') || query.get('q');
    const minFit = query.get('min_fit');

    let list = state.solutions.slice();

    if (objectType) {
        list = list.filter((s) => likeMatch(s.applicable_to, '%' + objectType + '%') || s.applicable_to === objectType);
    }
    if (type) {
        list = list.filter((s) => s.type === type || s.solution_type_id === type);
    }
    if (search) {
        const like = '%' + search + '%';
        list = list.filter((s) => likeMatch(s.name, like) || likeMatch(s.vendor, like) || likeMatch(s.description, like));
    }
    if (minFit) {
        const min = toFloat(minFit, null);
        if (min !== null) {
            list = list.filter((s) => s.fit !== null && s.fit >= min);
        }
    }

    // SQLite: NULL меньше любого числа, поэтому при ASC пустые цены идут первыми.
    list.sort((a, b) => {
        if (a.fit !== b.fit) {
            if (a.fit === null) return 1;
            if (b.fit === null) return -1;
            return b.fit - a.fit;
        }
        if (a.price !== b.price) {
            if (a.price === null) return -1;
            if (b.price === null) return 1;
            return a.price - b.price;
        }
        return 0;
    });

    return list;
}

// ---------------------------------------------------------------------------
// HTTP-слой
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Тело запроса слишком велико'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (!text.trim()) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(text));
            } catch (e) {
                reject(new Error('Некорректный JSON'));
            }
        });
        req.on('error', reject);
    });
}

/**
 * Сборка ответа расчёта — ровно как в server/routes/calculation.js.
 */
function buildCalculationResponse(params, solution) {
    const result = calculation.calcAll(params, solution);
    const paybackClass = calculation.classifyPayback(result.purchaseScenario.payback);

    // Все warnings реалистичности из всех сценариев
    const allRealismWarnings = [];
    ['baseScenario', 'purchaseScenario', 'raasScenario', 'loanScenario'].forEach((key) => {
        const sc = result[key];
        if (sc && sc.realism && Array.isArray(sc.realism.warnings)) {
            sc.realism.warnings.forEach((w) => allRealismWarnings.push(Object.assign({}, w, { scenario: key })));
        }
    });

    // Минимальная достоверность по всем сценариям
    const minConfidence = ['baseScenario', 'purchaseScenario', 'raasScenario', 'loanScenario'].reduce((acc, key) => {
        const sc = result[key];
        const c = sc && sc.realism && typeof sc.realism.confidenceScore === 'number' ? sc.realism.confidenceScore : 100;
        return Math.min(acc, c);
    }, 100);

    return Object.assign({}, result, {
        paybackClass: paybackClass,
        realismWarnings: allRealismWarnings,
        confidenceScore: minConfidence,
        sourceDataVersion: 'demo-dataset-v1',
        calculationDate: new Date().toISOString(),
    });
}

/**
 * Запуск симуляции до конца — ровно как в server/routes/simulation.js.
 */
function buildSimulationResponse(params, solution, model, overrides) {
    const sim = simulation.runSimulation({ params, solution, model, overrides });
    return {
        ok: true,
        simulation: simulation.getSnapshot(sim.id),
    };
}

async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const query = url.searchParams;

    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
    }

    // --- GET /api/health ---
    if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { status: 'ok', timestamp: new Date().toISOString() });
        return;
    }

    // --- GET /api/catalog/solutions ---
    if (req.method === 'GET' && pathname === '/api/catalog/solutions') {
        const limit = toInt(query.get('limit'), 50);
        const offset = toInt(query.get('offset'), 0);
        const all = querySolutions(query);
        const page = all.slice(offset, offset + limit);
        sendJson(res, 200, {
            solutions: page,
            total: all.length,
            limit: limit,
            offset: offset,
        });
        return;
    }

    // --- GET /api/catalog/solutions/:id ---
    const solutionMatch = pathname.match(/^\/api\/catalog\/solutions\/([^/]+)$/);
    if (req.method === 'GET' && solutionMatch) {
        const id = decodeURIComponent(solutionMatch[1]);
        const sol = state.byId.get(id);
        if (!sol) {
            sendJson(res, 404, { error: 'Решение не найдено' });
            return;
        }
        sendJson(res, 200, sol);
        return;
    }

    // --- POST /api/calculation ---
    if (req.method === 'POST' && pathname === '/api/calculation') {
        let body;
        try {
            body = await readBody(req);
        } catch (e) {
            sendJson(res, 400, { error: e.message });
            return;
        }
        const { params, solution } = body || {};
        if (!params || !solution) {
            sendJson(res, 400, { error: 'Требуются параметры объекта и решение' });
            return;
        }
        try {
            sendJson(res, 200, buildCalculationResponse(params, solution));
        } catch (e) {
            console.error('Calculation error:', e);
            sendJson(res, 500, { error: 'Ошибка расчёта', details: e.message });
        }
        return;
    }

    // --- POST /api/simulation/run ---
    if (req.method === 'POST' && pathname === '/api/simulation/run') {
        let body;
        try {
            body = await readBody(req);
        } catch (e) {
            sendJson(res, 400, { error: e.message });
            return;
        }
        const { params, solution, model = 'purchase', overrides } = body || {};
        if (!params || !solution) {
            sendJson(res, 400, { error: 'Требуются params и solution' });
            return;
        }
        try {
            sendJson(res, 200, buildSimulationResponse(params, solution, model, overrides));
        } catch (e) {
            console.error('[simulation]', e);
            if (e && /требуются|не найден/i.test(String(e.message || ''))) {
                sendJson(res, 400, { error: e.message });
                return;
            }
            sendJson(res, 500, { error: 'Ошибка симуляции', details: e && e.message });
        }
        return;
    }

    // --- всё остальное ---
    sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((e) => {
        console.error('Unhandled error:', e);
        if (!res.headersSent) {
            sendJson(res, 500, { error: 'Внутренняя ошибка', details: e.message });
        } else {
            res.end();
        }
    });
});

function start() {
    const count = loadCatalog();
    server.listen(PORT, () => {
        console.log('Offline platform service: http://localhost:' + PORT);
        console.log('Catalog: ' + CATALOG_CSV + ' (' + count + ' solutions, loaded at ' + state.loadedAt + ')');
    });
}

if (require.main === module) {
    start();
}

// Экспорт для проверочных скриптов (не используется в HTTP-сервере).
module.exports = {
    parseCsv,
    readCatalogRows,
    buildSolution,
    loadCatalog,
    querySolutions,
    state,
    CATALOG_CSV,
};
