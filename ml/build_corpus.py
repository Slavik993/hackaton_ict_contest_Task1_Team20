# -*- coding: utf-8 -*-
"""
Сборка обучающего корпуса для моделей платформы роботизации.

Источники:
  * data/platform.db — каталог решений (импорт каталога ФЦ БАС);
  * catalog_export_v4.csv — исходная выгрузка ФЦ БАС (справочно, сверка объёма).

Результат: ml/artifacts/corpus.json
  catalog      — решения с функциональным классом и каноническим текстом
  pairs        — контрастивные пары «описание задачи / решение / жёсткий негатив»
  eval_queries — экспертный набор запросов с ожидаемыми функциональными классами
"""
import json
import sqlite3
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

import domain  # noqa: E402

DB = ROOT / "data" / "platform.db"
CSV = ROOT / "catalog_export_v4.csv"
OUT = HERE / "artifacts" / "corpus.json"


def load_catalog():
    db = sqlite3.connect(str(DB))
    db.row_factory = sqlite3.Row
    rows = [dict(r) for r in db.execute("SELECT * FROM solutions")]
    db.close()

    catalog, skipped = [], 0
    for row in rows:
        if domain.is_header_row(row):
            skipped += 1
            continue
        applicable = [a.strip() for a in (row.get("applicable_to") or "").split(",") if a.strip()]
        catalog.append(
            {
                "id": row["id"],
                "name": row.get("name") or "",
                "vendor": row.get("vendor") or "",
                "category": row.get("category") or "",
                "subtype": row.get("subtype") or "",
                "description": (row.get("description") or "")[:600],
                "applicable_to": applicable,
                "industry": row.get("industry") or "",
                "solution_type_id": row.get("solution_type_id") or "",
                "fit": float(row.get("fit") or 0),
                "price": row.get("price"),
                "verified": row.get("verified"),
                "status": row.get("status") or "",
                "metrics": {
                    "throughput": row.get("throughput"),
                    "payload": row.get("payload"),
                    "accuracy": row.get("accuracy"),
                    "reliability": row.get("reliability"),
                    "labor_reduction": row.get("labor_reduction"),
                    "productivity_lift": row.get("productivity_lift"),
                    "co2_reduction": row.get("co2_reduction"),
                    "power_kw": row.get("power_kw"),
                    "implementation_months": row.get("implementation_months"),
                },
                "func_class": domain.classify(row),
                "text": domain.solution_text(row),
            }
        )
    return catalog, skipped


def build_pairs(catalog):
    pairs = []
    for item in catalog:
        obj_types = item["applicable_to"] or ["custom"]
        for obj_type in obj_types[:3]:
            if obj_type not in domain.OBJECT_TYPES:
                continue
            for anchor in domain.anchor_texts(item, obj_type):
                # жёсткий негатив: решение той же применимости, но другого класса
                negatives = [
                    c
                    for c in catalog
                    if c["func_class"] != item["func_class"]
                    and set(c["applicable_to"]) & set(item["applicable_to"])
                ]
                if not negatives:
                    negatives = [c for c in catalog if c["func_class"] != item["func_class"]]
                if not negatives:
                    continue
                neg = negatives[hash(anchor) % len(negatives)]
                pairs.append(
                    {
                        "anchor": anchor,
                        "positive": item["text"],
                        "positive_id": item["id"],
                        "negative": neg["text"],
                        "negative_id": neg["id"],
                        "func_class": item["func_class"],
                        "object_type": obj_type,
                    }
                )
    return pairs


def csv_row_count():
    import csv

    if not CSV.exists():
        return None
    with CSV.open(encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f, delimiter=";"))
    return len([r for r in rows if any((v or "").strip() for v in r.values())])


def main():
    catalog, skipped = load_catalog()
    pairs = build_pairs(catalog)

    classes = {}
    for item in catalog:
        classes[item["func_class"]] = classes.get(item["func_class"], 0) + 1

    data = {
        "catalog": catalog,
        "pairs": pairs,
        "eval_queries": [
            {"query": q, "object_type": ot, "expected_classes": ec}
            for q, ot, ec in domain.EVAL_QUERIES
        ],
        "stats": {
            "solutions_in_db": len(catalog) + skipped,
            "solutions_used": len(catalog),
            "header_rows_skipped": skipped,
            "csv_rows": csv_row_count(),
            "pairs": len(pairs),
            "eval_queries": len(domain.EVAL_QUERIES),
            "classes": classes,
        },
    }

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"[corpus] решений в БД: {data['stats']['solutions_in_db']} "
          f"(служебных строк отброшено: {skipped})")
    print(f"[corpus] строк в выгрузке ФЦ БАС: {data['stats']['csv_rows']}")
    print(f"[corpus] решений в обучении: {data['stats']['solutions_used']}")
    print(f"[corpus] контрастивных пар: {len(pairs)}")
    print(f"[corpus] экспертных запросов: {len(domain.EVAL_QUERIES)}")
    print("[corpus] распределение по функциональным классам:")
    for k, v in sorted(classes.items(), key=lambda kv: -kv[1]):
        print(f"    {k:14s} {v:4d}  {domain.CLASSES[k][0]}")
    print(f"[corpus] сохранено: {OUT}")


if __name__ == "__main__":
    main()
