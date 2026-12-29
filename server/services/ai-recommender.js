const fs = require('fs');
const path = require('path');
const { getDb } = require('../db');
const { calcScenario } = require('./calculation');
const { estimateServiceCostPerMonth } = require('../../shared/calc-core');
const mlClient = require('./ml-client');

const WEIGHTS_PATH = path.join(__dirname, '..', '..', 'ml', 'artifacts', 'weights.json');

let weightsCache = { data: null, mtimeMs: 0 };

/**
 * Обученные веса ранжирования (ml/artifacts/weights.json).
 * Если файла нет — платформа работает на базовой эвристике.
 */
function loadWeights() {
  try {
    if (!fs.existsSync(WEIGHTS_PATH)) return null;
    const stat = fs.statSync(WEIGHTS_PATH);
    if (stat.mtimeMs !== weightsCache.mtimeMs) {
      weightsCache = {
        data: JSON.parse(fs.readFileSync(WEIGHTS_PATH, 'utf8')),
        mtimeMs: stat.mtimeMs,
      };
    }
    return weightsCache.data;
  } catch (e) {
    return null;
  }
}

function buildSolutionFeatures(solution) {
  const m = solution.metrics || {};
  return {
    throughput: Number(m.throughput) || Number(solution.throughput) || 0,
    payload: Number(m.payload) || Number(solution.payload) || 0,
    accuracy: Number(m.accuracy) || Number(solution.accuracy) || 0,
    reliability: Number(m.reliability) || Number(solution.reliability) || 70,
    power_kw: Number(m.powerKw) || Number(solution.power_kw) || 0,
    price: Number(solution.price) || 0,
    fit: Number(solution.fit) || 50,
  };
}

/**
 * Параметры объекта приводятся к внутренним именам.
 * В БД параметры хранятся в snake_case (corridor_width, power_capacity,
 * capex_budget), а расчётные функции ожидают camelCase — без сопоставления
 * проверки ограничений для аэропортов и терминалов не срабатывали.
 */
function buildObjectFeatures(params = {}) {
  const budgetMillions = params.capex_budget ?? params.capexBudget;
  return {
    area: Number(params.area) || 0,
    operations: Number(params.operations) || 0,
    staff: Number(params.staff) || 0,
    corridorWidth: Number(params.corridorWidth ?? params.corridor_width) || 2.5,
    floorFlatness: Number(params.floorFlatness ?? params.floor_flatness) || 5,
    powerAvailable: Number(params.powerAvailable ?? params.power_capacity) || 50,
    budget: budgetMillions ? Number(budgetMillions) * 1e6 : Infinity,
  };
}

function textSimilarity(text = '', query = '') {
  if (!text || !query) return 0;

  const normalize = (str) =>
    str
      .toLowerCase()
      .replace(/[^\wа-яё\s]/gi, ' ')
      .split(/\s+/)
      .filter(Boolean);

  const textTokens = new Set(normalize(text));
  const queryTokens = normalize(query);

  if (queryTokens.length === 0) return 0;

  let matches = 0;
  for (const token of queryTokens) {
    if (textTokens.has(token)) matches++;
  }

  return matches / queryTokens.length;
}

function constraintCheck(params, solution) {
  const obj = buildObjectFeatures(params);
  const sol = buildSolutionFeatures(solution);
  const reasons = [];
  let penalties = 0;

  if (sol.price > obj.budget) {
    reasons.push('Превышает бюджет');
    penalties += 0.4;
  }

  if (sol.power_kw > obj.powerAvailable) {
    reasons.push('Не хватает мощности');
    penalties += 0.3;
  }

  const footprint = Number(solution.footprint) || 1.2;
  if (footprint > obj.corridorWidth) {
    reasons.push('Не проходит по ширине коридора');
    penalties += 0.5;
  }

  const score = Math.max(0, 1 - penalties);
  return {
    ok: score > 0.4,
    score,
    reasons,
  };
}

function economicScore(params, solution) {
  try {
    const result = calcScenario(params, solution);

    const roi = Math.min(Math.max(result.roi || 0, 0), 200) / 200;
    const paybackMonths = result.payback > 0 ? result.payback * 12 : 60;
    const paybackScore = Math.max(0, 1 - paybackMonths / 60);
    const npv = result.npv
      ? Math.min(Math.max(result.npv / 5000000, 0), 1)
      : 0.3;

    return 0.4 * roi + 0.35 * paybackScore + 0.25 * npv;
  } catch (e) {
    return 0.3;
  }
}

function dbRowToSolution(row) {
  if (!row) return null;

  let features = [];
  try {
    features = JSON.parse(row.features || '[]');
  } catch (e) {
    features = [];
  }

  const metrics = {
    throughput: row.throughput,
    payload: row.payload,
    accuracy: row.accuracy,
    operatingHours: row.operating_hours,
    footprint: row.footprint,
    autonomy: row.autonomy,
    reliability: row.reliability,
    laborReduction: row.labor_reduction,
    productivityLift: row.productivity_lift,
    co2Reduction: row.co2_reduction,
    powerKw: row.power_kw,
    implementation: row.implementation_months,
    capexPerUnit: row.price,
    // В каталоге ФЦ БАС стоимость обслуживания не указана — приводим её к
    // отраслевому ориентиру (2,5% CAPEX/год), как в клиентском каталоге.
    serviceCostPerMonth: estimateServiceCostPerMonth(row.price),
  };

  return {
    id: row.id,
    name: row.name,
    vendor: row.vendor,
    type: row.type || row.solution_type_id,
    solution_type_id: row.solution_type_id,
    category: row.category,
    subtype: row.subtype,
    description: row.description,
    features,
    applicableTo: (row.applicable_to || '').split(',').map(s => s.trim()).filter(Boolean),
    metrics,
    price: row.price,
    source: row.source,
    source_date: row.source_date,
    verified: row.verified,
    rating: row.rating,
    market_potential: row.market_potential,
    region: row.region,
    industry: row.industry,
    status: row.status,
    fit: row.fit,
    throughput: row.throughput,
    payload: row.payload,
    accuracy: row.accuracy,
    operating_hours: row.operating_hours,
    footprint: row.footprint,
    power_kw: row.power_kw,
    reliability: row.reliability,
    labor_reduction: row.labor_reduction,
    productivity_lift: row.productivity_lift,
    co2_reduction: row.co2_reduction,
    implementation_months: row.implementation_months,
  };
}

function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

/**
 * Ранжирование решений.
 * @param {object} params        параметры объекта
 * @param {Array}  solutions     решения
 * @param {string} query         свободный запрос пользователя
 * @param {object} semantic      { scores: {id: score} } семантика от ML-сервиса
 * @param {string} objectTypeId  тип объекта (для признака применимости)
 * @param {object} weights       обученные веса (или null -> базовая эвристика)
 */
async function rankSolutions(params, solutions, query = '', semantic = null, objectTypeId = '', weights = null) {
  const candidates = solutions.map((solution) => {
    const constraints = constraintCheck(params, solution);
    if (!constraints.ok) {
      return {
        solution,
        blocked: true,
        explanation: constraints.reasons.join(', ') || 'Не подходит по ограничениям',
      };
    }

    const solFeatures = buildSolutionFeatures(solution);
    const econ = economicScore(params, solution);
    const textScore = textSimilarity(
      `${solution.description || ''} ${solution.features || ''}`,
      query
    );
    const semanticScore = semantic && semantic.scores ? Number(semantic.scores[solution.id] || 0) : 0;
    const appMatch = objectTypeId && Array.isArray(solution.applicableTo)
      ? (solution.applicableTo.includes(objectTypeId) ? 1 : 0)
      : 0;

    return {
      solution,
      blocked: false,
      constraints,
      solFeatures,
      econ,
      textScore,
      semanticScore,
      features: {
        sem_tuned: semanticScore,
        tok_sim: textScore,
        fit: solFeatures.fit / 100,
        app_match: appMatch,
        econ,
        constraints: constraints.score,
      },
    };
  });

  const active = candidates.filter((c) => !c.blocked);

  // Оценка ансамблем деревьев, обученным в ML-контуре (если сервис доступен)
  let gbmById = null;
  if (active.length > 0 && weights && weights.features && weights.gbm_available !== false) {
    const matrix = active.map((c) => weights.features.map((f) => Number(c.features[f] || 0)));
    const gbmScores = await mlClient.scoreFeatures(matrix, weights.features);
    if (gbmScores && gbmScores.length === active.length) {
      gbmById = {};
      active.forEach((c, i) => {
        gbmById[c.solution.id] = gbmScores[i];
      });
    }
  }

  const ranked = candidates.map((candidate, index) => {
    if (candidate.blocked) {
      return {
        ...candidate.solution,
        aiScore: 0,
        scoreMode: 'blocked',
        explanation: candidate.explanation,
      };
    }

    const { solution, constraints, solFeatures, econ, textScore, semanticScore, features } = candidate;

    let score;
    let scoreMode;
    if (gbmById && gbmById[solution.id] !== undefined) {
      // Итог складывается из двух составляющих: ML оценивает смысловое
      // соответствие задаче, экономика — привлекательность решения.
      // Без такой смеси в выдачу могли попадать релевантные, но заведомо
      // неэкономичные решения.
      score = 0.6 * Math.min(Math.max(gbmById[solution.id], 0), 1) + 0.4 * econ;
      scoreMode = 'ml-ensemble';
    } else if (weights && weights.weights && weights.features) {
      let sum = 0;
      for (const f of weights.features) {
        sum += Number(weights.weights[f] || 0) * Number(features[f] || 0);
      }
      const mlScore = sigmoid(sum + Number(weights.intercept || 0));
      score = 0.6 * mlScore + 0.4 * econ;
      scoreMode = 'ml-linear';
    } else {
      score = 0.35 * econ + 0.30 * constraints.score + 0.20 * textScore + 0.15 * (solFeatures.fit / 100);
      scoreMode = 'baseline';
    }

    const reasons = [];
    if (econ > 0.6) reasons.push('Высокая экономическая эффективность');
    if (constraints.score > 0.8) reasons.push('Хорошо подходит под параметры объекта');
    if (semanticScore > 0.45) reasons.push('Семантическое совпадение с описанием задачи');
    else if (textScore > 0.4) reasons.push('Совпадение с описанием задачи');
    if (solFeatures.fit > 70) reasons.push('Высокий рейтинг решения');

    return {
      ...solution,
      aiScore: Math.round(score * 1000) / 10,
      scoreMode,
      components: {
        semantic: Math.round(semanticScore * 1000) / 1000,
        text: Math.round(textScore * 1000) / 1000,
        econ: Math.round(econ * 1000) / 1000,
        constraints: Math.round(constraints.score * 1000) / 1000,
        fit: Math.round(solFeatures.fit * 10) / 10,
      },
      explanation: reasons.length > 0 ? reasons.join(' • ') : 'Базовое соответствие',
      economicPreview: (() => {
        try {
          return calcScenario(params, solution);
        } catch (e) {
          return null;
        }
      })(),
    };
  });

  return ranked
    .filter((s) => s.aiScore > 0)
    .sort((a, b) => b.aiScore - a.aiScore);
}

/**
 * Подбор решений для объекта.
 * Семантическая составляющая подключается, если доступен ML-сервис с
 * дообученной моделью; иначе используется базовая эвристика платформы.
 */
async function recommend({ objectTypeId, params = {}, query = '', limit = 10 }) {
  const db = getDb();

  let solutions = db
    .prepare(
      `SELECT * FROM solutions 
       WHERE applicable_to LIKE ? OR applicable_to = 'all'
       ORDER BY fit DESC`
    )
    .all(`%${objectTypeId}%`);

  if (!solutions || solutions.length === 0) {
    return [];
  }

  const converted = solutions.map(dbRowToSolution).filter(Boolean);

  let semantic = null;
  if (query && query.trim()) {
    const ids = converted.map((s) => s.id);
    const scores = await mlClient.semanticScoresFor(query.trim(), ids);
    if (scores) semantic = { scores, model: 'ml-service' };
  }

  const weights = loadWeights();
  const ranked = await rankSolutions(params, converted, query, semantic, objectTypeId, weights);

  return ranked.slice(0, Math.min(limit, 30));
}

module.exports = {
  recommend,
  rankSolutions,
  constraintCheck,
  economicScore,
  buildSolutionFeatures,
  buildObjectFeatures,
  dbRowToSolution,
  loadWeights,
};
