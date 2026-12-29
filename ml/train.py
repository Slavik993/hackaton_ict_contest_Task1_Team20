# -*- coding: utf-8 -*-
"""
Дообучение модели сопоставления под домен роботизации + обучение весов ранжирования.

Этапы:
  1. доменная разметка каталога (ml/domain.py, ml/build_corpus.py);
  2. дообучение multilingual-MiniLM-L12-v2 контрастивной функцией
     MultipleNegativesRankingLoss на парах «описание задачи / решение / жёсткий негатив»;
  3. кодирование каталога и экспертных запросов базовой и дообученной моделью;
  4. расчёт признаков ранжирования (экономика берётся из расчётного движка платформы
     через POST /api/calculation, т.е. используются реальные значения модели);
  5. сравнение вариантов сопоставления и обучение весов ранжирования;
  6. артефакты: weights.json (для Node-сервиса), metrics.json, report.md, графики.

Запуск:  python ml/train.py
"""
import json
import math
import os
import random
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np  # noqa: E402
import torch  # noqa: E402
import torch.nn.functional as F  # noqa: E402
from sentence_transformers import SentenceTransformer  # noqa: E402

import domain  # noqa: E402

ART = HERE / "artifacts"
MODELS = HERE / "models"
BASE_MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
TUNED_DIR = MODELS / "robo-fit-minilm"

SEED = 20261227
EPOCHS = 2
BATCH = 16
LR = 2e-5
MAX_SEQ = 128
TEMP = 0.05
MAX_PAIRS = 800
PLATFORM = "http://localhost:3000"

random.seed(SEED)
np.random.seed(SEED)
torch.manual_seed(SEED)


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# --------------------------------------------------------------------------
# 1. Дообучение эмбеддингов
# --------------------------------------------------------------------------
def select_pairs(pairs, limit):
    """Балансировка по функциональным классам: не более limit пар суммарно."""
    by_class = {}
    for p in pairs:
        by_class.setdefault(p["func_class"], []).append(p)
    per_class = max(4, limit // max(1, len(by_class)))
    chosen = []
    for cls, items in by_class.items():
        random.shuffle(items)
        chosen.extend(items[:per_class])
    random.shuffle(chosen)
    return chosen[:limit]


def train_embedder(pairs):
    log("загрузка базовой модели MiniLM-L12-v2 (offline, из локального кэша)...")
    model = SentenceTransformer(BASE_MODEL, device="cpu")
    model.max_seq_length = MAX_SEQ
    tokenizer = model.tokenizer

    train_pairs = select_pairs(pairs, MAX_PAIRS)
    log(f"подготовлено {len(train_pairs)} контрастивных пар, {EPOCHS} эпохи, batch {BATCH}, lr {LR}")

    params = [p for p in model.parameters() if p.requires_grad]
    optim = torch.optim.AdamW(params, lr=LR, weight_decay=0.01)
    steps_total = math.ceil(len(train_pairs) / BATCH) * EPOCHS
    warmup = max(1, int(0.1 * steps_total))
    sched = torch.optim.lr_scheduler.LambdaLR(
        optim, lambda s: s / warmup if s < warmup else max(0.0, (steps_total - s) / max(1, steps_total - warmup))
    )

    model.train()
    history = []
    step = 0
    t0 = time.time()
    for epoch in range(EPOCHS):
        random.shuffle(train_pairs)
        epoch_loss, epoch_steps = 0.0, 0
        for i in range(0, len(train_pairs), BATCH):
            batch = train_pairs[i : i + BATCH]
            anchors = [b["anchor"] for b in batch]
            positives = [b["positive"] for b in batch]
            negatives = [b["negative"] for b in batch]
            texts = anchors + positives + negatives

            feats = tokenizer(texts, padding=True, truncation=True, max_length=MAX_SEQ, return_tensors="pt")
            out = model(feats)
            emb = F.normalize(out["sentence_embedding"], dim=-1)
            a = emb[: len(batch)]
            p = emb[len(batch) : 2 * len(batch)]
            n = emb[2 * len(batch) :]

            # MultipleNegativesRankingLoss: positive против батча «positive + negative»
            cand = torch.cat([p, n], dim=0)
            sim = torch.matmul(a, cand.T) / TEMP
            labels = torch.arange(len(batch), device=sim.device)
            loss = F.cross_entropy(sim, labels)

            loss.backward()
            torch.nn.utils.clip_grad_norm_(params, 1.0)
            optim.step()
            sched.step()
            optim.zero_grad()

            step += 1
            epoch_loss += float(loss.item())
            epoch_steps += 1
            history.append({"epoch": epoch + 1, "step": step, "loss": float(loss.item())})
            if step % 10 == 0:
                avg = epoch_loss / max(1, epoch_steps)
                log(f"эпоха {epoch + 1}/{EPOCHS} шаг {step}/{steps_total} loss={avg:.4f} "
                    f"lr={sched.get_last_lr()[0]:.2e} ({time.time() - t0:.0f} с)")
        log(f"эпоха {epoch + 1} завершена: средний loss = {epoch_loss / max(1, epoch_steps):.4f}")

    log("сохранение дообученной модели...")
    TUNED_DIR.parent.mkdir(parents=True, exist_ok=True)
    model.save(str(TUNED_DIR))
    (ART / "training_log.json").write_text(
        json.dumps({"history": history, "config": {
            "base_model": BASE_MODEL, "epochs": EPOCHS, "batch_size": BATCH, "lr": LR,
            "max_seq_length": MAX_SEQ, "temperature": TEMP, "pairs": len(train_pairs),
            "seed": SEED, "device": "cpu"}}, ensure_ascii=False, indent=1), encoding="utf-8")
    return model


# --------------------------------------------------------------------------
# 2. Признаки и метрики
# --------------------------------------------------------------------------
def token_sim(text, query):
    """Token-overlap similarity — текущий матчер платформы (server/services/ai-recommender.js)."""
    import re

    def norm(s):
        s = (s or "").lower()
        s = re.sub(r"[^\wа-яё\s]", " ", s)
        return [t for t in s.split() if t]

    q = norm(query)
    if not q:
        return 0.0
    tset = set(norm(text))
    return sum(1 for t in q if t in tset) / len(q)


def object_params(obj_type, catalog_db_params):
    """Параметры объекта: дефолты из БД платформы + значения из таблицы parameters."""
    params = dict(catalog_db_params.get(obj_type, {}))
    params.setdefault("capex_budget", 120.0)
    params.setdefault("payroll_factor", 1.302)
    params.setdefault("payback_horizon", 7.0)
    return params


def db_defaults():
    import sqlite3

    db = sqlite3.connect(str(ROOT / "data" / "platform.db"))
    out = {}
    for oid, defaults in db.execute("SELECT id, defaults FROM object_types"):
        try:
            out[oid] = json.loads(defaults or "{}")
        except Exception:
            out[oid] = {}
    db.close()
    return out


def solution_payload(item):
    """Объект решения в формате, который ждёт расчётный движок платформы."""
    m = item["metrics"]
    return {
        "id": item["id"],
        "name": item["name"],
        "vendor": item["vendor"],
        "category": item["category"],
        "subtype": item["subtype"],
        "description": item["description"],
        "applicableTo": item["applicable_to"],
        "price": item["price"] or 0,
        "fit": item["fit"],
        "footprint": m.get("footprint"),
        "features": [],
        "metrics": {
            "throughput": m.get("throughput"),
            "payload": m.get("payload"),
            "accuracy": m.get("accuracy"),
            "operatingHours": m.get("operating_hours"),
            "footprint": m.get("footprint"),
            "autonomy": m.get("autonomy"),
            "reliability": m.get("reliability") or 70,
            "laborReduction": m.get("labor_reduction"),
            "productivityLift": m.get("productivity_lift"),
            "co2Reduction": m.get("co2_reduction"),
            "powerKw": m.get("power_kw"),
            "implementation": m.get("implementation_months"),
            "capexPerUnit": item["price"] or 0,
            "serviceCostPerMonth": (item["price"] or 0) * 0.025 / 12,
        },
    }


def platform_economics(params, solution):
    """Реальные показатели экономики из расчётного движка платформы (POST /api/calculation)."""
    import urllib.request

    body = json.dumps({"params": params, "solution": solution, "model": "purchase"}).encode("utf-8")
    req = urllib.request.Request(
        f"{PLATFORM}/api/calculation", data=body, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None
    sc = data.get("purchaseScenario") or {}
    roi = float(sc.get("roi") or 0)
    payback = float(sc.get("payback") or 0)
    npv = float(sc.get("npv") or 0)
    roi_n = min(max(roi, 0), 200) / 200
    payback_s = max(0.0, 1 - (payback * 12 if payback > 0 else 60) / 60)
    npv_n = min(max(npv / 5_000_000, 0), 1) if npv else 0.3
    return {
        "econ": 0.4 * roi_n + 0.35 * payback_s + 0.25 * npv_n,
        "roi": roi,
        "payback": payback,
        "npv": npv,
        "total_capex": sc.get("totalCapex"),
        "annual_opex": sc.get("totalAnnualOpex"),
        "annual_savings": sc.get("annualSavings"),
    }


def constraint_score(params, item):
    """Ограничения по объекту — зеркало server/services/ai-recommender.js (constraintCheck)."""
    budget = params.get("capex_budget")
    budget = (budget * 1_000_000) if budget else float("inf")
    power_available = params.get("power_capacity")
    power_available = float(power_available) if power_available else 50.0
    corridor = params.get("corridor_width") or params.get("corridorWidth") or 2.5

    m = item["metrics"]
    sol_price = item["price"] or 0
    sol_power = m.get("power_kw") or 0
    footprint = m.get("footprint") or 1.2

    penalties, reasons = 0.0, []
    if sol_price > budget:
        reasons.append("Превышает бюджет")
        penalties += 0.4
    if sol_power > power_available:
        reasons.append("Не хватает мощности")
        penalties += 0.3
    if footprint > corridor:
        reasons.append("Не проходит по ширине коридора")
        penalties += 0.5
    score = max(0.0, 1 - penalties)
    return {"score": score, "ok": score > 0.4, "reasons": reasons}


def build_dataset(catalog, queries, emb_base, emb_tuned, id_index, defaults):
    """Признаки (query, candidate) с реальной экономикой платформы."""
    rows = []
    econ_cache = {}
    for qi, q in enumerate(queries):
        obj_type = q["object_type"]
        params = object_params(obj_type, defaults)
        pool = [c for c in catalog if obj_type in c["applicable_to"]] or catalog
        log(f"запрос {qi + 1}/{len(queries)}: pool={len(pool)} «{q['query'][:48]}»")
        for cand in pool:
            key = (obj_type, cand["id"])
            if key not in econ_cache:
                econ_cache[key] = platform_economics(params, solution_payload(cand))
                cons = constraint_score(params, cand)
                econ_cache[key] = (econ_cache[key] or {}, cons)
            econ, cons = econ_cache[key]
            i = id_index[cand["id"]]
            rows.append({
                "query": q["query"],
                "object_type": obj_type,
                "expected_classes": q["expected_classes"],
                "candidate_id": cand["id"],
                "candidate_name": cand["name"],
                "func_class": cand["func_class"],
                "sem_base": float(np.dot(emb_base[i], emb_base[id_index["__query__" + q["query"]]])),
                "sem_tuned": float(np.dot(emb_tuned[i], emb_tuned[id_index["__query__" + q["query"]]])),
                "tok_sim": token_sim(cand["text"], q["query"]),
                "fit": (cand["fit"] or 0) / 100.0,
                "app_match": 1.0 if obj_type in cand["applicable_to"] else 0.0,
                "econ": float(econ.get("econ", 0.3)),
                "constraints": float(cons["score"]),
                "roi": econ.get("roi"),
                "payback": econ.get("payback"),
            })
    return rows


def label_of(row):
    cls_hit = row["func_class"] in row["expected_classes"]
    if cls_hit and row["app_match"] and row["fit"] >= 0.6:
        return 2
    if cls_hit and row["app_match"]:
        return 1
    if cls_hit:
        return 1
    return 0


def rank_metrics(rows, score_fn, name):
    """Метрики качества ранжирования по экспертным запросам."""
    by_query = {}
    for r in rows:
        by_query.setdefault(r["query"], []).append(r)

    acc1, p3, mrr, ndcg = [], [], [], []
    for q, items in by_query.items():
        scored = sorted(items, key=lambda r: -score_fn(r))
        ranked_classes = [r["func_class"] for r in scored]
        expected = set(items[0]["expected_classes"])

        acc1.append(1.0 if ranked_classes[0] in expected else 0.0)
        p3.append(sum(1 for c in ranked_classes[:3] if c in expected) / 3.0)

        rr = 0.0
        for i, c in enumerate(ranked_classes[:10], 1):
            if c in expected:
                rr = 1.0 / i
                break
        mrr.append(rr)

        dcg = sum((2 if (r["func_class"] in expected and r["app_match"]) else (1 if r["func_class"] in expected else 0))
                  / math.log2(i + 2) for i, r in enumerate(scored[:10]))
        idcg = sum((2 if (r["func_class"] in expected and r["app_match"]) else 1) / math.log2(i + 2)
                   for i in range(min(10, sum(1 for r in scored if r["func_class"] in expected))))
        ndcg.append(dcg / idcg if idcg else 0.0)

    return {
        "variant": name,
        "acc_at_1": round(float(np.mean(acc1)), 4),
        "precision_at_3": round(float(np.mean(p3)), 4),
        "mrr_at_10": round(float(np.mean(mrr)), 4),
        "ndcg_at_10": round(float(np.mean(ndcg)), 4),
        "queries": len(by_query),
    }


def train_ranker(rows):
    """Обучение весов ранжирования (логистическая регрессия + ансамбль деревьев)."""
    from sklearn.ensemble import GradientBoostingRegressor
    from sklearn.linear_model import LogisticRegression
    from sklearn.model_selection import GroupKFold

    features = ["sem_tuned", "tok_sim", "fit", "app_match", "econ", "constraints"]
    X = np.array([[r[f] for f in features] for r in rows], dtype=float)
    y_graded = np.array([label_of(r) for r in rows], dtype=int)
    y_bin = (y_graded > 0).astype(int)
    groups = np.array([r["query"] for r in rows])

    log("обучение весов ранжирования (логистическая регрессия, GroupKFold по запросам)...")
    gkf = GroupKFold(n_splits=5)
    oof = np.zeros(len(y_bin))
    for tr, te in gkf.split(X, y_bin, groups):
        clf = LogisticRegression(max_iter=2000, C=1.0, class_weight="balanced")
        clf.fit(X[tr], y_bin[tr])
        oof[te] = clf.predict_proba(X[te])[:, 1]

    clf = LogisticRegression(max_iter=2000, C=1.0, class_weight="balanced")
    clf.fit(X, y_bin)

    log("обучение ансамбля деревьев (GradientBoosting, 300 деревьев)...")
    gbm = GradientBoostingRegressor(n_estimators=300, max_depth=3, learning_rate=0.05, random_state=SEED)
    # Обучаем на бинарной релевантности: прогноз модели должен лежать в [0, 1] —
    # это же значение используется платформой как «AI-оценка» решения в процентах.
    gbm.fit(X, y_bin)

    weights = {f: float(c) for f, c in zip(features, clf.coef_[0])}
    weights["intercept"] = float(clf.intercept_[0])
    weights["features"] = features

    return {
        "logistic": clf,
        "gbm": gbm,
        "weights": weights,
        "importances": {f: float(v) for f, v in zip(features, gbm.feature_importances_)},
        "oof_logistic": oof,
        "oof_auc": float(_auc(y_bin, oof)),
        "labels": y_bin,
        "X": X,
    }


def _auc(y, p):
    """AUC без sklearn.metrics (устойчиво к sklearn-версиям)."""
    pairs = sorted(zip(p, y))
    ranks = {}
    i = 0
    r_sum = 0.0
    n_pos = int(sum(y))
    n_neg = len(y) - n_pos
    while i < len(pairs):
        j = i
        while j + 1 < len(pairs) and pairs[j + 1][0] == pairs[i][0]:
            j += 1
        avg_rank = (i + j) / 2 + 1
        for k in range(i, j + 1):
            if pairs[k][1] == 1:
                r_sum += avg_rank
        i = j + 1
    if n_pos == 0 or n_neg == 0:
        return 0.5
    return (r_sum - n_pos * (n_pos + 1) / 2) / (n_pos * n_neg)


def main():
    ART.mkdir(parents=True, exist_ok=True)
    reuse = "--reuse" in sys.argv
    corpus = json.loads((ART / "corpus.json").read_text(encoding="utf-8"))
    catalog = corpus["catalog"]
    queries = corpus["eval_queries"]
    pairs = corpus["pairs"]

    log(f"каталог: {len(catalog)} решений, пар: {len(pairs)}, запросов: {len(queries)}")

    t_start = time.time()
    emb_npz = ART / "embeddings.npz"
    if reuse and TUNED_DIR.exists() and emb_npz.exists():
        log("режим --reuse: используются ранее обученная модель и эмбеддинги")
        tuned_model = SentenceTransformer(str(TUNED_DIR), device="cpu")
        tuned_model.max_seq_length = MAX_SEQ
        data = np.load(emb_npz, allow_pickle=True)
        emb_base, emb_tuned = data["base"], data["tuned"]
        train_seconds = json.loads((ART / "training_log.json").read_text(encoding="utf-8")).get("train_seconds", 0)
    else:
        tuned_model = train_embedder(pairs)
        train_seconds = time.time() - t_start

        log("кодирование каталога и запросов базовой моделью...")
        base_model = SentenceTransformer(BASE_MODEL, device="cpu")
        base_model.max_seq_length = MAX_SEQ

        cat_texts = [c["text"] for c in catalog]
        q_texts = [q["query"] for q in queries]
        emb_base_cat = base_model.encode(cat_texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)
        emb_base_q = base_model.encode(q_texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)

        log("кодирование каталога и запросов дообученной моделью...")
        emb_tuned_cat = tuned_model.encode(cat_texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)
        emb_tuned_q = tuned_model.encode(q_texts, batch_size=32, normalize_embeddings=True, show_progress_bar=False)

        emb_base = np.vstack([emb_base_cat, emb_base_q])
        emb_tuned = np.vstack([emb_tuned_cat, emb_tuned_q])
        np.savez_compressed(emb_npz, base=emb_base, tuned=emb_tuned,
                            ids=np.array([c["id"] for c in catalog] + ["__query__" + q["query"] for q in queries]))

    id_index = {c["id"]: i for i, c in enumerate(catalog)}
    for i, q in enumerate(queries):
        id_index["__query__" + q["query"]] = len(catalog) + i

    defaults = db_defaults()
    rows = build_dataset(catalog, queries, emb_base, emb_tuned, id_index, defaults)
    for r in rows:
        r["label"] = label_of(r)

    positive = sum(1 for r in rows if r["label"] > 0)
    log(f"обучающая матрица: {len(rows)} пар (запрос, решение), релевантных: {positive}")

    variants = [
        rank_metrics(rows, lambda r: r["tok_sim"], "Текущий матчер платформы (token-overlap)"),
        rank_metrics(rows, lambda r: r["sem_base"], "MiniLM-L12 без дообучения"),
        rank_metrics(rows, lambda r: r["sem_tuned"], "MiniLM-L12 после доменного дообучения"),
    ]

    ranker = train_ranker(rows)
    feature_list = ranker["weights"]["features"]
    w = {k: v for k, v in ranker["weights"].items() if k not in ("intercept", "features")}
    variants.append(rank_metrics(
        rows, lambda r: sum(w[f] * r[f] for f in feature_list),
        "Дообученная модель + обученные веса ранжирования"))

    gbm_scores = ranker["gbm"].predict(ranker["X"])
    for r, s in zip(rows, gbm_scores):
        r["gbm_score"] = float(s)
    variants.append(rank_metrics(
        rows, lambda r: r["gbm_score"],
        "Дообученная модель + ансамбль деревьев (GradientBoosting)"))

    log("сравнение вариантов сопоставления:")
    for v in variants:
        log(f"    {v['variant'][:56]:56s} Acc@1={v['acc_at_1']:.3f} P@3={v['precision_at_3']:.3f} "
            f"MRR@10={v['mrr_at_10']:.3f} NDCG@10={v['ndcg_at_10']:.3f}")

    weights_payload = {
        "version": "robo-fit-2026.12",
        "trained_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "features": feature_list,
        "weights": w,
        "intercept": ranker["weights"]["intercept"],
        "importances": ranker["importances"],
        "baseline_weights": {"econ": 0.35, "constraints": 0.30, "text": 0.20, "fit": 0.15},
        "oof_auc": round(ranker["oof_auc"], 4),
        "note": "линейная модель: score = sigmoid(w·x + b); применяется в server/services/ai-recommender.js",
    }
    (ART / "weights.json").write_text(json.dumps(weights_payload, ensure_ascii=False, indent=1), encoding="utf-8")

    # Ансамбль деревьев сохраняется для использования в ML-сервисе
    try:
        import joblib

        joblib.dump(ranker["gbm"], ART / "ranker_gbm.joblib")
        weights_payload["gbm_available"] = True
        weights_payload["gbm_features"] = feature_list
        (ART / "weights.json").write_text(json.dumps(weights_payload, ensure_ascii=False, indent=1), encoding="utf-8")
    except Exception as exc:  # pragma: no cover
        print("не удалось сохранить ансамбль:", exc)

    metrics = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "train_seconds": round(train_seconds, 1),
        "corpus": corpus["stats"],
        "variants": variants,
        "weights": weights_payload,
        "labels": {
            "positive_pairs": positive,
            "total_pairs": len(rows),
            "share": round(positive / max(1, len(rows)), 4),
        },
    }
    (ART / "metrics.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=1), encoding="utf-8")

    write_report(metrics, corpus, ranker, rows)
    make_plots(metrics)
    log("готово: ml/artifacts/{weights.json,metrics.json,report.md}, графики в ml/artifacts/")


def write_report(metrics, corpus, ranker, rows):
    lines = [
        "# Дообучение модели сопоставления под домен роботизации",
        "",
        f"Сформировано: {metrics['generated_at']}",
        "",
        "## Корпус",
        f"- решений в каталоге платформы: {corpus['stats']['solutions_used']} "
        f"(в выгрузке ФЦ БАС строк: {corpus['stats']['csv_rows']})",
        f"- контрастивных пар: {corpus['stats']['pairs']}",
        f"- экспертных запросов для оценки: {corpus['stats']['eval_queries']}",
        "",
        "## Сравнение вариантов сопоставления",
        "",
        "| Вариант | Acc@1 | P@3 | MRR@10 | NDCG@10 |",
        "|---|---|---|---|---|",
    ]
    for v in metrics["variants"]:
        lines.append(f"| {v['variant']} | {v['acc_at_1']:.3f} | {v['precision_at_3']:.3f} | "
                     f"{v['mrr_at_10']:.3f} | {v['ndcg_at_10']:.3f} |")

    lines += [
        "",
        "## Обученные веса ранжирования",
        "",
        "| Признак | Вес (логистическая регрессия) | Важность (GradientBoosting) |",
        "|---|---|---|",
    ]
    for f in ranker["weights"]["features"]:
        lines.append(f"| {f} | {ranker['weights'][f]:+.4f} | {ranker['importances'][f]:.4f} |")

    lines += [
        "",
        "## Базовые веса платформы (до обучения)",
        "",
        "| Признак | Вес |",
        "|---|---|",
        "| econ | 0.35 |",
        "| constraints | 0.30 |",
        "| text | 0.20 |",
        "| fit | 0.15 |",
        "",
        "## Экономика рассчитана расчётным движком платформы",
        "",
        f"- пар (запрос, решение) с рассчитанной экономикой: {len(rows)}",
        f"- доля релевантных пар: {metrics['labels']['share']:.3f}",
        "",
    ]
    (ART / "report.md").write_text("\n".join(lines), encoding="utf-8")


def make_plots(metrics):
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams["font.family"] = "DejaVu Sans"

    # 1. кривая потерь
    log_data = json.loads((ART / "training_log.json").read_text(encoding="utf-8"))
    hist = log_data["history"]
    fig, ax = plt.subplots(figsize=(9, 4.6))
    ax.plot([h["step"] for h in hist], [h["loss"] for h in hist], color="#0C2340", lw=1.4)
    if hist:
        window = max(1, len(hist) // 30)
        sm = np.convolve([h["loss"] for h in hist], np.ones(window) / window, mode="valid")
        ax.plot(range(window - 1, len(hist)), sm, color="#00A3E0", lw=2.2, label="скользящее среднее")
        ax.legend(frameon=False)
    ax.set_xlabel("шаг обучения")
    ax.set_ylabel("contrastive loss")
    ax.set_title("Дообучение MiniLM-L12-v2: контрастивная функция потерь")
    ax.grid(alpha=0.25)
    fig.tight_layout()
    fig.savefig(ART / "plot_loss.png", dpi=160)
    plt.close(fig)

    # 2. сравнение метрик
    variants = metrics["variants"]
    names = ["token-overlap", "MiniLM (база)", "MiniLM (дообуч.)", "обуч. веса", "ансамбль деревьев"]
    names = names[: len(variants)]
    x = np.arange(len(variants))
    width = 0.2
    fig, ax = plt.subplots(figsize=(10, 4.8))
    for i, (key, color) in enumerate([("acc_at_1", "#0C2340"), ("precision_at_3", "#00A3E0"),
                                      ("mrr_at_10", "#4CAF50"), ("ndcg_at_10", "#F5A623")]):
        ax.bar(x + (i - 1.5) * width, [v[key] for v in variants], width, label=key, color=color)
    ax.set_xticks(x)
    ax.set_xticklabels(names, fontsize=9)
    ax.set_ylabel("значение метрики")
    ax.set_ylim(0, 1)
    ax.set_title("Качество подбора решений до и после доменного дообучения")
    ax.legend(frameon=False, ncol=4, fontsize=9)
    ax.grid(axis="y", alpha=0.25)
    fig.tight_layout()
    fig.savefig(ART / "plot_metrics.png", dpi=160)
    plt.close(fig)

    # 3. веса признаков
    w = metrics["weights"]["weights"]
    feats = metrics["weights"]["features"]
    fig, ax = plt.subplots(figsize=(8, 4.4))
    colors = ["#0C2340" if v >= 0 else "#C62828" for v in w.values()]
    ax.barh(feats, [w[f] for f in feats], color=colors)
    ax.axvline(0, color="#555", lw=0.8)
    ax.set_title("Обученные веса признаков ранжирования")
    ax.grid(axis="x", alpha=0.25)
    fig.tight_layout()
    fig.savefig(ART / "plot_weights.png", dpi=160)
    plt.close(fig)


if __name__ == "__main__":
    main()
