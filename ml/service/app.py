# -*- coding: utf-8 -*-
"""
ML-сервис платформы роботизации.

Отдаёт семантическое сопоставление запроса и решений каталога по дообученной модели
(ml/models/robo-fit-minilm) и хранит в памяти эмбеддинги каталога.

Запуск:
    python ml/service/app.py                 # порт 8010 по умолчанию
    ML_PORT=8011 python ml/service/app.py

Эндпоинты:
    GET  /health   — состояние сервиса и версия модели
    POST /embed    — {"texts": ["..."]} -> {"vectors": [[...]], "dim": 384}
    POST /similar  — {"text": "...", "object_type": "airport", "limit": 10}
    POST /rank     — {"query": "...", "object_type": "airport", "limit": 10}
    GET  /weights  — обученные веса ранжирования (ml/artifacts/weights.json)
"""
import json
import os
import sqlite3
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ML_DIR = HERE.parent
ROOT = ML_DIR.parent
sys.path.insert(0, str(ML_DIR))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import numpy as np  # noqa: E402
from flask import Flask, jsonify, request  # noqa: E402

import domain  # noqa: E402

BASE_MODEL = "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2"
TUNED_DIR = ML_DIR / "models" / "robo-fit-minilm"
ART = ML_DIR / "artifacts"
DB = ROOT / "data" / "platform.db"
PORT = int(os.environ.get("ML_PORT", "8010"))

app = Flask(__name__)

STATE = {
    "model": None,
    "model_name": BASE_MODEL,
    "catalog": [],
    "embeddings": None,
    "id_index": {},
    "weights": None,
    "ready": False,
    "started_at": time.time(),
    "load_seconds": 0,
}


def load_catalog():
    db = sqlite3.connect(str(DB))
    db.row_factory = sqlite3.Row
    rows = [dict(r) for r in db.execute("SELECT * FROM solutions")]
    db.close()
    items = []
    for row in rows:
        if domain.is_header_row(row):
            continue
        items.append({
            "id": row["id"],
            "name": row.get("name") or "",
            "vendor": row.get("vendor") or "",
            "category": row.get("category") or "",
            "subtype": row.get("subtype") or "",
            "description": (row.get("description") or "")[:400],
            "applicable_to": [a.strip() for a in (row.get("applicable_to") or "").split(",") if a.strip()],
            "fit": float(row.get("fit") or 0),
            "price": row.get("price"),
            "func_class": domain.classify(row),
            "text": domain.solution_text(row),
        })
    return items


def load_weights():
    path = ART / "weights.json"
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


@app.before_request
def _warmup():
    if not STATE["ready"] and request.endpoint != "health":
        load_all()
    return None


def load_all():
    from sentence_transformers import SentenceTransformer

    t0 = time.time()
    model_dir = TUNED_DIR if TUNED_DIR.exists() else BASE_MODEL
    model = SentenceTransformer(str(model_dir), device="cpu")
    model.max_seq_length = 128

    catalog = load_catalog()
    emb_path = ART / "embeddings.npz"
    vectors = None
    if emb_path.exists():
        try:
            data = np.load(emb_path, allow_pickle=True)
            ids = [str(x) for x in data["ids"]]
            cat_ids = [c["id"] for c in catalog]
            if cat_ids == ids[: len(cat_ids)]:
                vectors = data["tuned"][: len(cat_ids)]
        except Exception:
            vectors = None
    if vectors is None:
        vectors = model.encode([c["text"] for c in catalog], batch_size=32,
                               normalize_embeddings=True, show_progress_bar=False)

    STATE.update({
        "model": model,
        "model_name": "robo-fit-minilm" if TUNED_DIR.exists() else BASE_MODEL,
        "catalog": catalog,
        "embeddings": vectors,
        "id_index": {c["id"]: i for i, c in enumerate(catalog)},
        "weights": load_weights(),
        "ready": True,
        "load_seconds": round(time.time() - t0, 2),
    })

    gbm_path = ART / "ranker_gbm.joblib"
    if gbm_path.exists():
        try:
            import joblib

            STATE["gbm"] = joblib.load(gbm_path)
        except Exception as exc:
            print("[ml-service] ансамбль не загружен:", exc, flush=True)
    print(f"[ml-service] модель: {STATE['model_name']}, решений в каталоге: {len(catalog)}, "
          f"загрузка {STATE['load_seconds']} с", flush=True)


def embed_texts(texts):
    vecs = STATE["model"].encode(list(texts), batch_size=32, normalize_embeddings=True,
                                 show_progress_bar=False)
    return [[float(x) for x in v] for v in vecs]


@app.get("/health")
def health():
    return jsonify({
        "status": "ok" if STATE["ready"] else "loading",
        "model": STATE["model_name"],
        "catalog_size": len(STATE["catalog"]),
        "dim": int(STATE["embeddings"].shape[1]) if STATE["embeddings"] is not None else 0,
        "weights_version": (STATE["weights"] or {}).get("version"),
        "uptime_seconds": round(time.time() - STATE["started_at"], 1),
    })


@app.post("/embed")
def embed():
    data = request.get_json(force=True) or {}
    texts = data.get("texts") or []
    if not isinstance(texts, list) or not texts:
        return jsonify({"error": "texts is required"}), 400
    vectors = embed_texts(texts)
    return jsonify({"vectors": vectors, "dim": len(vectors[0]) if vectors else 0})


def _similar(text, object_type=None, limit=10):
    q = STATE["model"].encode([text], normalize_embeddings=True, show_progress_bar=False)[0]
    sims = STATE["embeddings"] @ q
    order = np.argsort(-sims)
    results = []
    for idx in order:
        item = STATE["catalog"][int(idx)]
        if object_type and object_type not in item["applicable_to"]:
            continue
        results.append({
            "id": item["id"],
            "name": item["name"],
            "vendor": item["vendor"],
            "category": item["category"],
            "subtype": item["subtype"],
            "func_class": item["func_class"],
            "fit": item["fit"],
            "price": item["price"],
            "score": round(float(sims[int(idx)]), 6),
        })
        if len(results) >= limit:
            break
    return results


@app.post("/similar")
def similar():
    data = request.get_json(force=True) or {}
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"error": "text is required"}), 400
    limit = int(data.get("limit") or 10)
    return jsonify({"results": _similar(text, data.get("object_type"), limit)})


@app.post("/rank")
def rank():
    data = request.get_json(force=True) or {}
    query = (data.get("query") or "").strip()
    if not query:
        return jsonify({"error": "query is required"}), 400
    limit = int(data.get("limit") or 10)
    results = _similar(query, data.get("object_type"), limit)
    return jsonify({
        "results": results,
        "weights": STATE["weights"],
        "model": STATE["model_name"],
    })


@app.post("/semantic")
def semantic():
    """Косинусная близость запроса к указанным решениям каталога (всем, а не только топу)."""
    data = request.get_json(force=True) or {}
    text = (data.get("text") or "").strip()
    ids = data.get("ids") or []
    if not text or not ids:
        return jsonify({"error": "text and ids are required"}), 400
    q = STATE["model"].encode([text], normalize_embeddings=True, show_progress_bar=False)[0]
    scores = {}
    for solution_id in ids:
        index = STATE["id_index"].get(solution_id)
        if index is None:
            continue
        scores[solution_id] = round(float(STATE["embeddings"][index] @ q), 6)
    return jsonify({"scores": scores, "model": STATE["model_name"]})


@app.post("/score")
def score():
    """Оценка ансамблем деревьев: на вход — матрица признаков в порядке weights.features."""
    data = request.get_json(force=True) or {}
    features = data.get("features")
    if not features:
        return jsonify({"error": "features is required"}), 400
    gbm = STATE.get("gbm")
    if gbm is None:
        return jsonify({"error": "gbm model is not available"}), 503
    order = (STATE["weights"] or {}).get("features")
    if order and data.get("feature_order") and list(data["feature_order"]) != list(order):
        return jsonify({"error": "feature order mismatch"}), 400
    scores = gbm.predict(np.array(features, dtype=float))
    return jsonify({"scores": [float(s) for s in scores], "model": "gbm"})


@app.get("/weights")
def weights():
    return jsonify(STATE["weights"] or {})


if __name__ == "__main__":
    print(f"[ml-service] запуск на http://127.0.0.1:{PORT}", flush=True)
    load_all()
    app.run(host="127.0.0.1", port=PORT, threaded=True)
