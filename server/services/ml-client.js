/**
 * Клиент ML-сервиса платформы (необязательный компонент).
 *
 * Платформа работает и без ML-сервиса: при недоступности сервиса подбор
 * решений считается по базовой (эвристической) формуле. Если сервис доступен,
 * семантическая составляющая берётся из дообученной модели.
 */
const http = require('http');
const https = require('https');
const { URL } = require('url');

const ML_SERVICE_URL = process.env.ML_SERVICE_URL || 'http://127.0.0.1:8010';
const ML_TIMEOUT_MS = Number(process.env.ML_TIMEOUT_MS || 2000);

let cache = { ok: false, checkedAt: 0 };
const HEALTH_TTL_MS = 30000;

function postJson(path, body, timeoutMs = ML_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(path, ML_SERVICE_URL);
    } catch (e) {
      reject(e);
      return;
    }
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': payload.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            reject(new Error('ML service returned non-JSON'));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('ML service timeout'));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function getJson(path, timeoutMs = ML_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(path, ML_SERVICE_URL);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(new Error('ML service returned non-JSON'));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('ML service timeout')));
    req.on('error', reject);
    req.end();
  });
}

/** Проверка доступности ML-сервиса с кэшем на HEALTH_TTL_MS. */
async function isAvailable() {
  const now = Date.now();
  if (now - cache.checkedAt < HEALTH_TTL_MS) return cache.ok;
  try {
    const res = await getJson('/health', 1200);
    cache = { ok: res && res.status === 'ok', checkedAt: now };
  } catch (e) {
    cache = { ok: false, checkedAt: now };
  }
  return cache.ok;
}

/**
 * Семантические оценки решений по свободному запросу.
 * @returns {Promise<{scores: Object<string, number>, model: string}|null>}
 */
async function semanticScores(query, objectType, limit = 30) {
  if (!query) return null;
  try {
    const res = await postJson('/similar', { text: query, object_type: objectType, limit });
    if (!res || !Array.isArray(res.results)) return null;
    const scores = {};
    for (const item of res.results) scores[item.id] = item.score;
    return { scores, model: 'ml-service' };
  } catch (e) {
    return null;
  }
}

/**
 * Косинусная близость запроса ко всем перечисленным решениям (а не только к топу).
 * @returns {Promise<Object<string, number>|null>}
 */
async function semanticScoresFor(query, ids) {
  if (!query || !ids || ids.length === 0) return null;
  try {
    const res = await postJson('/semantic', { text: query, ids });
    if (!res || !res.scores) return null;
    return res.scores;
  } catch (e) {
    return null;
  }
}

/**
 * Оценка признаков ансамблем деревьев, обученным в ML-контуре.
 * @returns {Promise<number[]|null>}
 */
async function scoreFeatures(features, featureOrder) {
  if (!features || features.length === 0) return null;
  try {
    const res = await postJson('/score', { features, feature_order: featureOrder });
    if (!res || !Array.isArray(res.scores)) return null;
    return res.scores;
  } catch (e) {
    return null;
  }
}

module.exports = {
  ML_SERVICE_URL,
  isAvailable,
  semanticScores,
  semanticScoresFor,
  scoreFeatures,
  getJson,
  postJson,
};
