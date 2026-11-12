"""
Smart Kitchen AI (olla) — SQLite to Supabase PostgreSQL Migration Script

Reads both SQLite databases strictly in READ-ONLY mode (`?mode=ro`), merges all
10 tables with deterministic ID remapping, converts SQLite types to PostgreSQL
types, and preserves bcrypt hashes and foreign-key relationships.

Default mode is `--dry-run` (no PostgreSQL connection, no writes).
Pass `--execute` only after explicit approval and configuring `.env.migration`.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parents[2]
ROOT_DB = REPO_ROOT / "smart_kitchen.db"
BACKEND_DB = REPO_ROOT / "backend" / "smart_kitchen.db"
SCHEMA_SQL = Path(__file__).resolve().parent / "supabase_schema.sql"
ENV_MIGRATION = REPO_ROOT / ".env.migration"

TABLES_ORDER = [
    "categories",
    "storage_locations",
    "users",
    "food_items",
    "recipes",
    "recipe_ingredients",
    "inventory_items",
    "leftovers",
    "consumption_history",
    "notifications",
]


def load_env_migration(path: Path) -> Dict[str, str]:
    env_vars: Dict[str, str] = {}
    if not path.exists():
        return env_vars
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        env_vars[key] = val
    return env_vars


def open_sqlite_readonly(db_path: Path) -> sqlite3.Connection:
    if not db_path.exists():
        raise FileNotFoundError(f"SQLite database not found: {db_path}")
    uri = f"file:{db_path.as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    return conn


def to_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "t", "yes")
    return bool(value)


def to_utc_iso(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat()
    text = str(value).strip()
    if not text:
        return None
    dt = datetime.fromisoformat(text)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def to_json_instructions(value: Any) -> str:
    if isinstance(value, list):
        return json.dumps(value)
    if isinstance(value, str):
        parsed = json.loads(value)
        if not isinstance(parsed, list):
            raise ValueError("Recipe instructions JSON must be a list")
        return json.dumps(parsed)
    raise ValueError(f"Unsupported instructions type: {type(value)}")


def fetch_all(conn: sqlite3.Connection, table: str) -> List[Dict[str, Any]]:
    rows = conn.execute(f'SELECT * FROM "{table}" ORDER BY id ASC').fetchall()
    return [dict(r) for r in rows]


def build_merged_plan() -> Tuple[Dict[str, List[Dict[str, Any]]], Dict[str, Dict[int, int]], List[str]]:
    """
    Read both SQLite DBs in read-only mode and produce:
      - merged_rows[table]: list of normalized records ready for PostgreSQL
      - backend_id_maps[table]: old backend id -> new merged id
      - warnings: any non-fatal notices
    """
    root_conn = open_sqlite_readonly(ROOT_DB)
    backend_conn = open_sqlite_readonly(BACKEND_DB)
    warnings: List[str] = []

    try:
        merged: Dict[str, List[Dict[str, Any]]] = {t: [] for t in TABLES_ORDER}
        id_map: Dict[str, Dict[int, int]] = {t: {} for t in TABLES_ORDER}

        # 1. categories (deduplicate by lower(name))
        root_cats = fetch_all(root_conn, "categories")
        backend_cats = fetch_all(backend_conn, "categories")
        cat_by_name: Dict[str, int] = {}
        max_cat_id = 0
        for row in root_cats:
            merged["categories"].append(row)
            cat_by_name[row["name"].strip().lower()] = row["id"]
            max_cat_id = max(max_cat_id, row["id"])
        for row in backend_cats:
            key = row["name"].strip().lower()
            if key in cat_by_name:
                id_map["categories"][row["id"]] = cat_by_name[key]
            else:
                max_cat_id += 1
                new_row = {**row, "id": max_cat_id}
                merged["categories"].append(new_row)
                cat_by_name[key] = max_cat_id
                id_map["categories"][row["id"]] = max_cat_id

        # 2. storage_locations (deduplicate by lower(name))
        root_locs = fetch_all(root_conn, "storage_locations")
        backend_locs = fetch_all(backend_conn, "storage_locations")
        loc_by_name: Dict[str, int] = {}
        max_loc_id = 0
        for row in root_locs:
            merged["storage_locations"].append(row)
            loc_by_name[row["name"].strip().lower()] = row["id"]
            max_loc_id = max(max_loc_id, row["id"])
        for row in backend_locs:
            key = row["name"].strip().lower()
            if key in loc_by_name:
                id_map["storage_locations"][row["id"]] = loc_by_name[key]
            else:
                max_loc_id += 1
                new_row = {**row, "id": max_loc_id}
                merged["storage_locations"].append(new_row)
                loc_by_name[key] = max_loc_id
                id_map["storage_locations"][row["id"]] = max_loc_id

        # 3. users (check duplicate emails; never silently discard)
        root_users = fetch_all(root_conn, "users")
        backend_users = fetch_all(backend_conn, "users")
        user_by_email: Dict[str, int] = {}
        max_user_id = 0
        for row in root_users:
            norm = {
                **row,
                "email": row["email"].strip().lower(),
                "is_active": to_bool(row["is_active"], True),
                "notifications_enabled": to_bool(row["notifications_enabled"], True),
                "created_at": to_utc_iso(row["created_at"]),
                "updated_at": to_utc_iso(row["updated_at"]),
            }
            if not str(norm["hashed_password"]).startswith("$2"):
                raise ValueError(f"Root user id={row['id']} does not have a valid bcrypt hash")
            merged["users"].append(norm)
            user_by_email[norm["email"]] = norm["id"]
            max_user_id = max(max_user_id, norm["id"])

        for row in backend_users:
            email_key = row["email"].strip().lower()
            if email_key in user_by_email:
                raise RuntimeError(
                    f"Duplicate email detected across databases for backend user id={row['id']}. "
                    "Manual resolution required before merging."
                )
            max_user_id += 1
            norm = {
                **row,
                "id": max_user_id,
                "email": email_key,
                "is_active": to_bool(row["is_active"], True),
                "notifications_enabled": to_bool(row["notifications_enabled"], True),
                "created_at": to_utc_iso(row["created_at"]),
                "updated_at": to_utc_iso(row["updated_at"]),
            }
            if not str(norm["hashed_password"]).startswith("$2"):
                raise ValueError(f"Backend user id={row['id']} does not have a valid bcrypt hash")
            merged["users"].append(norm)
            user_by_email[email_key] = max_user_id
            id_map["users"][row["id"]] = max_user_id

        # 4. food_items (deduplicate by barcode if set, else lower(name))
        root_fi = fetch_all(root_conn, "food_items")
        backend_fi = fetch_all(backend_conn, "food_items")
        fi_by_barcode: Dict[str, int] = {}
        fi_by_name: Dict[str, int] = {}
        max_fi_id = 0
        for row in root_fi:
            merged["food_items"].append(row)
            if row.get("barcode"):
                fi_by_barcode[row["barcode"].strip()] = row["id"]
            fi_by_name[row["name"].strip().lower()] = row["id"]
            max_fi_id = max(max_fi_id, row["id"])

        for row in backend_fi:
            bc = row["barcode"].strip() if row.get("barcode") else None
            name_key = row["name"].strip().lower()
            existing_id = fi_by_barcode.get(bc) if bc else fi_by_name.get(name_key)
            if existing_id is not None:
                id_map["food_items"][row["id"]] = existing_id
            else:
                max_fi_id += 1
                new_cat = id_map["categories"].get(row["category_id"], row["category_id"]) if row.get("category_id") else None
                new_row = {**row, "id": max_fi_id, "category_id": new_cat}
                merged["food_items"].append(new_row)
                if bc:
                    fi_by_barcode[bc] = max_fi_id
                fi_by_name[name_key] = max_fi_id
                id_map["food_items"][row["id"]] = max_fi_id

        # 5. recipes (deduplicate system recipes by lower(title); keep all custom recipes)
        root_recipes = fetch_all(root_conn, "recipes")
        backend_recipes = fetch_all(backend_conn, "recipes")
        sys_recipe_by_title: Dict[str, int] = {}
        max_recipe_id = 0
        for row in root_recipes:
            is_sys = to_bool(row["is_system"], True)
            norm = {
                **row,
                "is_system": is_sys,
                "instructions": to_json_instructions(row["instructions"]),
                "created_at": to_utc_iso(row["created_at"]),
            }
            merged["recipes"].append(norm)
            if is_sys:
                sys_recipe_by_title[row["title"].strip().lower()] = row["id"]
            max_recipe_id = max(max_recipe_id, row["id"])

        deduped_backend_recipes = set()
        for row in backend_recipes:
            is_sys = to_bool(row["is_system"], True)
            title_key = row["title"].strip().lower()
            if is_sys and title_key in sys_recipe_by_title:
                id_map["recipes"][row["id"]] = sys_recipe_by_title[title_key]
                deduped_backend_recipes.add(row["id"])
            else:
                max_recipe_id += 1
                new_creator = (
                    id_map["users"].get(row["created_by_user_id"], row["created_by_user_id"])
                    if row.get("created_by_user_id") is not None
                    else None
                )
                norm = {
                    **row,
                    "id": max_recipe_id,
                    "is_system": is_sys,
                    "created_by_user_id": new_creator,
                    "instructions": to_json_instructions(row["instructions"]),
                    "created_at": to_utc_iso(row["created_at"]),
                }
                merged["recipes"].append(norm)
                id_map["recipes"][row["id"]] = max_recipe_id

        # 6. recipe_ingredients
        root_ri = fetch_all(root_conn, "recipe_ingredients")
        backend_ri = fetch_all(backend_conn, "recipe_ingredients")
        max_ri_id = 0
        existing_ri_keys = set()
        for row in root_ri:
            norm = {**row, "is_optional": to_bool(row["is_optional"], False)}
            merged["recipe_ingredients"].append(norm)
            existing_ri_keys.add((norm["recipe_id"], norm["ingredient_name"].strip().lower()))
            max_ri_id = max(max_ri_id, norm["id"])

        for row in backend_ri:
            mapped_recipe_id = id_map["recipes"].get(row["recipe_id"], row["recipe_id"])
            ing_key = (mapped_recipe_id, row["ingredient_name"].strip().lower())
            if row["recipe_id"] in deduped_backend_recipes and ing_key in existing_ri_keys:
                continue
            max_ri_id += 1
            mapped_fi = id_map["food_items"].get(row["food_item_id"], row["food_item_id"]) if row.get("food_item_id") else None
            norm = {
                **row,
                "id": max_ri_id,
                "recipe_id": mapped_recipe_id,
                "food_item_id": mapped_fi,
                "is_optional": to_bool(row["is_optional"], False),
            }
            merged["recipe_ingredients"].append(norm)
            id_map["recipe_ingredients"][row["id"]] = max_ri_id

        # 7. inventory_items (preserve all root + remap all backend)
        root_inv = fetch_all(root_conn, "inventory_items")
        backend_inv = fetch_all(backend_conn, "inventory_items")
        max_inv_id = 0
        for row in root_inv:
            norm = {
                **row,
                "is_leftover": to_bool(row["is_leftover"], False),
                "created_at": to_utc_iso(row["created_at"]),
                "updated_at": to_utc_iso(row["updated_at"]),
            }
            merged["inventory_items"].append(norm)
            max_inv_id = max(max_inv_id, norm["id"])

        for row in backend_inv:
            max_inv_id += 1
            mapped_user = id_map["users"][row["user_id"]]
            mapped_cat = id_map["categories"].get(row["category_id"], row["category_id"]) if row.get("category_id") else None
            mapped_fi = id_map["food_items"].get(row["food_item_id"], row["food_item_id"]) if row.get("food_item_id") else None
            norm = {
                **row,
                "id": max_inv_id,
                "user_id": mapped_user,
                "category_id": mapped_cat,
                "food_item_id": mapped_fi,
                "is_leftover": to_bool(row["is_leftover"], False),
                "created_at": to_utc_iso(row["created_at"]),
                "updated_at": to_utc_iso(row["updated_at"]),
            }
            merged["inventory_items"].append(norm)
            id_map["inventory_items"][row["id"]] = max_inv_id

        # 8. leftovers (preserve all root + remap all backend)
        root_lo = fetch_all(root_conn, "leftovers")
        backend_lo = fetch_all(backend_conn, "leftovers")
        max_lo_id = 0
        for row in root_lo:
            norm = {
                **row,
                "is_consumed": to_bool(row["is_consumed"], False),
                "created_at": to_utc_iso(row["created_at"]),
            }
            merged["leftovers"].append(norm)
            max_lo_id = max(max_lo_id, norm["id"])

        for row in backend_lo:
            max_lo_id += 1
            mapped_user = id_map["users"][row["user_id"]]
            mapped_inv = (
                id_map["inventory_items"][row["inventory_item_id"]]
                if row.get("inventory_item_id") is not None
                else None
            )
            norm = {
                **row,
                "id": max_lo_id,
                "user_id": mapped_user,
                "inventory_item_id": mapped_inv,
                "is_consumed": to_bool(row["is_consumed"], False),
                "created_at": to_utc_iso(row["created_at"]),
            }
            merged["leftovers"].append(norm)
            id_map["leftovers"][row["id"]] = max_lo_id

        # 9. consumption_history (preserve all root + remap all backend)
        root_hist = fetch_all(root_conn, "consumption_history")
        backend_hist = fetch_all(backend_conn, "consumption_history")
        max_hist_id = 0
        for row in root_hist:
            norm = {**row, "recorded_at": to_utc_iso(row["recorded_at"])}
            merged["consumption_history"].append(norm)
            max_hist_id = max(max_hist_id, norm["id"])

        for row in backend_hist:
            max_hist_id += 1
            norm = {
                **row,
                "id": max_hist_id,
                "user_id": id_map["users"][row["user_id"]],
                "recorded_at": to_utc_iso(row["recorded_at"]),
            }
            merged["consumption_history"].append(norm)
            id_map["consumption_history"][row["id"]] = max_hist_id

        # 10. notifications (preserve all root + remap all backend)
        root_notif = fetch_all(root_conn, "notifications")
        backend_notif = fetch_all(backend_conn, "notifications")
        max_notif_id = 0
        for row in root_notif:
            norm = {
                **row,
                "is_read": to_bool(row["is_read"], False),
                "created_at": to_utc_iso(row["created_at"]),
            }
            merged["notifications"].append(norm)
            max_notif_id = max(max_notif_id, norm["id"])

        for row in backend_notif:
            max_notif_id += 1
            mapped_inv = (
                id_map["inventory_items"][row["inventory_item_id"]]
                if row.get("inventory_item_id") is not None
                else None
            )
            norm = {
                **row,
                "id": max_notif_id,
                "user_id": id_map["users"][row["user_id"]],
                "inventory_item_id": mapped_inv,
                "is_read": to_bool(row["is_read"], False),
                "created_at": to_utc_iso(row["created_at"]),
            }
            merged["notifications"].append(norm)
            id_map["notifications"][row["id"]] = max_notif_id

        return merged, id_map, warnings
    finally:
        root_conn.close()
        backend_conn.close()


def print_plan_summary(merged: Dict[str, List[Dict[str, Any]]], id_map: Dict[str, Dict[int, int]], warnings: List[str]) -> None:
    print("=== Smart Kitchen AI (olla) — Dry-Run Merge Plan ===")
    print(f"Root DB   : {ROOT_DB} (read-only)")
    print(f"Backend DB: {BACKEND_DB} (read-only)")
    print("\nMerged row counts by table:")
    for tbl in TABLES_ORDER:
        print(f"  - {tbl:20s}: {len(merged[tbl])}")

    print("\nBackend DB -> Merged ID remapping (non-reference / remapped rows):")
    for tbl in ["users", "inventory_items", "leftovers", "consumption_history", "notifications"]:
        mapping = id_map[tbl]
        print(f"  - {tbl:20s}: {mapping if mapping else '{}'}")

    if warnings:
        print("\nWarnings:")
        for w in warnings:
            print(f"  - {w}")


def execute_migration(merged: Dict[str, List[Dict[str, Any]]]) -> None:
    import psycopg2
    from psycopg2.extras import execute_values

    env_file = load_env_migration(ENV_MIGRATION)
    db_url = os.environ.get("SUPABASE_DATABASE_URL") or env_file.get("SUPABASE_DATABASE_URL", "")
    if not db_url or "[YOUR-PASSWORD]" in db_url:
        raise RuntimeError(
            "SUPABASE_DATABASE_URL is missing or still contains [YOUR-PASSWORD]. "
            "Update .env.migration before running --execute."
        )

    schema_ddl = SCHEMA_SQL.read_text(encoding="utf-8")

    conn = psycopg2.connect(db_url)
    conn.autocommit = False
    try:
        with conn.cursor() as cur:
            # 1. Idempotent DDL (CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS)
            cur.execute(schema_ddl)

            # 2. Guard against running into already-populated user tables
            cur.execute("SELECT COUNT(*) FROM public.users")
            existing_users = cur.fetchone()[0]
            if existing_users > 0:
                raise RuntimeError(
                    f"Target public.users already contains {existing_users} rows. "
                    "Aborting to prevent duplicate or partial data."
                )

            # 3. Insert all 10 tables in dependency order
            insert_specs = {
                "categories": "id, name, icon, description",
                "storage_locations": "id, name, icon, temperature_type",
                "users": (
                    "id, email, hashed_password, full_name, is_active, notifications_enabled, "
                    "notification_days_before_expiry, created_at, updated_at"
                ),
                "food_items": (
                    "id, name, category_id, barcode, default_unit, typical_shelf_life_days, image_url, calories_per_100g"
                ),
                "recipes": (
                    "id, title, description, cuisine, prep_time_minutes, cook_time_minutes, difficulty, "
                    "instructions, image_url, calories, protein_g, carbs_g, fat_g, servings, is_system, "
                    "created_by_user_id, created_at"
                ),
                "recipe_ingredients": (
                    "id, recipe_id, food_item_id, ingredient_name, quantity, unit, is_optional, category_hint"
                ),
                "inventory_items": (
                    "id, user_id, food_name, category_id, food_item_id, barcode, quantity, unit, "
                    "storage_location, purchase_date, expiry_date, image_url, is_leftover, notes, status, "
                    "created_at, updated_at"
                ),
                "leftovers": (
                    "id, user_id, inventory_item_id, name, quantity, unit, prepared_date, use_before_date, "
                    "storage_location, notes, is_consumed, created_at"
                ),
                "consumption_history": (
                    "id, user_id, food_name, category_name, quantity, unit, action, waste_reason, recorded_at"
                ),
                "notifications": (
                    "id, user_id, inventory_item_id, title, message, notification_type, is_read, created_at"
                ),
            }

            for tbl in TABLES_ORDER:
                rows = merged[tbl]
                if not rows:
                    continue
                cols_str = insert_specs[tbl]
                col_names = [c.strip() for c in cols_str.split(",")]
                values = [tuple(row[c] for c in col_names) for row in rows]
                sql = f"INSERT INTO public.{tbl} ({cols_str}) VALUES %s"
                execute_values(cur, sql, values)

            # 4. Synchronize IDENTITY sequences for all tables
            for tbl in TABLES_ORDER:
                cur.execute(
                    f"""
                    SELECT setval(
                        pg_get_serial_sequence('public.{tbl}', 'id'),
                        COALESCE((SELECT MAX(id) FROM public.{tbl}), 1),
                        (SELECT COUNT(*) > 0 FROM public.{tbl})
                    );
                    """
                )

        conn.commit()
        print("Migration committed successfully to Supabase PostgreSQL.")
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare or execute Smart Kitchen AI SQLite -> Supabase migration.")
    parser.add_argument(
        "--execute",
        action="store_true",
        help="Execute the migration against SUPABASE_DATABASE_URL (omit for dry-run).",
    )
    args = parser.parse_args()

    merged, id_map, warnings = build_merged_plan()
    print_plan_summary(merged, id_map, warnings)

    if not args.execute:
        print("\n[DRY-RUN COMPLETE] No connection to Supabase was made and no data was modified.")
        return

    execute_migration(merged)


if __name__ == "__main__":
    main()
