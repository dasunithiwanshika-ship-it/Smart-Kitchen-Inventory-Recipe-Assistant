"""
Smart Kitchen AI (olla) — Migration Validation Script

Validates:
  - `--dry-run` (default): offline verification of read-only SQLite sources and
    the merged plan (row counts, uniqueness, foreign keys, JSON, bcrypt format).
  - `--live`: post-migration read-only verification against Supabase PostgreSQL
    (`SUPABASE_DATABASE_URL`) comparing live PostgreSQL data to the merge plan.
"""

from __future__ import annotations
from psycopg2 import sql as pg_sql

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Dict, List

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from prepare_migration import (  # noqa: E402
    ENV_MIGRATION,
    TABLES_ORDER,
    build_merged_plan,
    load_env_migration,
)


def validate_merged_plan_offline() -> bool:
    merged, id_map, _ = build_merged_plan()
    errors: List[str] = []

    # 1. Unique primary keys in every merged table
    for tbl in TABLES_ORDER:
        ids = [r["id"] for r in merged[tbl]]
        if len(ids) != len(set(ids)):
            errors.append(f"[{tbl}] Duplicate primary key IDs in merged plan")

    # 2. Unique constraints (users.email, categories.name, storage_locations.name, food_items.barcode)
    emails = [u["email"].lower() for u in merged["users"]]
    if len(emails) != len(set(emails)):
        errors.append("[users] Duplicate emails in merged plan")

    cat_names = [c["name"].lower() for c in merged["categories"]]
    if len(cat_names) != len(set(cat_names)):
        errors.append("[categories] Duplicate category names in merged plan")

    loc_names = [s["name"].lower() for s in merged["storage_locations"]]
    if len(loc_names) != len(set(loc_names)):
        errors.append("[storage_locations] Duplicate storage location names in merged plan")

    barcodes = [f["barcode"] for f in merged["food_items"] if f.get("barcode")]
    if len(barcodes) != len(set(barcodes)):
        errors.append("[food_items] Duplicate barcodes in merged plan")

    # 3. Referential integrity across merged plan
    user_ids = {u["id"] for u in merged["users"]}
    cat_ids = {c["id"] for c in merged["categories"]}
    fi_ids = {f["id"] for f in merged["food_items"]}
    recipe_ids = {r["id"] for r in merged["recipes"]}
    inv_ids = {i["id"] for i in merged["inventory_items"]}

    for inv in merged["inventory_items"]:
        if inv["user_id"] not in user_ids:
            errors.append(f"[inventory_items id={inv['id']}] Missing user_id={inv['user_id']}")
        if inv.get("category_id") is not None and inv["category_id"] not in cat_ids:
            errors.append(f"[inventory_items id={inv['id']}] Missing category_id={inv['category_id']}")
        if inv.get("food_item_id") is not None and inv["food_item_id"] not in fi_ids:
            errors.append(f"[inventory_items id={inv['id']}] Missing food_item_id={inv['food_item_id']}")

    for lo in merged["leftovers"]:
        if lo["user_id"] not in user_ids:
            errors.append(f"[leftovers id={lo['id']}] Missing user_id={lo['user_id']}")
        if lo.get("inventory_item_id") is not None and lo["inventory_item_id"] not in inv_ids:
            errors.append(f"[leftovers id={lo['id']}] Missing inventory_item_id={lo['inventory_item_id']}")

    for ri in merged["recipe_ingredients"]:
        if ri["recipe_id"] not in recipe_ids:
            errors.append(f"[recipe_ingredients id={ri['id']}] Missing recipe_id={ri['recipe_id']}")
        if ri.get("food_item_id") is not None and ri["food_item_id"] not in fi_ids:
            errors.append(f"[recipe_ingredients id={ri['id']}] Missing food_item_id={ri['food_item_id']}")

    for hist in merged["consumption_history"]:
        if hist["user_id"] not in user_ids:
            errors.append(f"[consumption_history id={hist['id']}] Missing user_id={hist['user_id']}")

    for notif in merged["notifications"]:
        if notif["user_id"] not in user_ids:
            errors.append(f"[notifications id={notif['id']}] Missing user_id={notif['user_id']}")
        if notif.get("inventory_item_id") is not None and notif["inventory_item_id"] not in inv_ids:
            errors.append(f"[notifications id={notif['id']}] Missing inventory_item_id={notif['inventory_item_id']}")

    # 4. Data format checks (bcrypt hashes, JSON instructions, strict bools)
    for u in merged["users"]:
        hp = u["hashed_password"]
        if not (isinstance(hp, str) and hp.startswith(("$2b$", "$2a$", "$2y$")) and len(hp) == 60):
            errors.append(f"[users id={u['id']}] Invalid bcrypt hash format")
        if not isinstance(u["is_active"], bool) or not isinstance(u["notifications_enabled"], bool):
            errors.append(f"[users id={u['id']}] Non-boolean boolean field")

    for r in merged["recipes"]:
        try:
            parsed = json.loads(r["instructions"])
            if not isinstance(parsed, list):
                errors.append(f"[recipes id={r['id']}] instructions is not a JSON list")
        except Exception as exc:
            errors.append(f"[recipes id={r['id']}] Invalid JSON instructions: {exc}")

    print("=== Offline Merge Plan Validation ===")
    for tbl in TABLES_ORDER:
        print(f"  {tbl:20s}: {len(merged[tbl])} expected rows")
    print(f"  Remapped backend users          : {id_map['users']}")
    print(f"  Remapped backend inventory_items: {id_map['inventory_items']}")
    print(f"  Remapped backend leftovers      : {id_map['leftovers']}")
    print(f"  Remapped backend history        : {id_map['consumption_history']}")

    if errors:
        print("\nFAILED:")
        for e in errors:
            print(f"  - {e}")
        return False

    print("\n[PASS] Offline merge plan passed all schema, FK, uniqueness, and conversion checks.")
    return True


def validate_live_supabase() -> bool:
    import psycopg2
    from psycopg2 import sql

    merged, _, _ = build_merged_plan()
    env_file = load_env_migration(ENV_MIGRATION)
    db_url = os.environ.get("SUPABASE_DATABASE_URL") or env_file.get("SUPABASE_DATABASE_URL", "")
    if not db_url or "[YOUR-PASSWORD]" in db_url:
        raise RuntimeError(
            "SUPABASE_DATABASE_URL is missing or still contains [YOUR-PASSWORD]. "
            "Set it in .env.migration before running --live."
        )

    errors: List[str] = []
    conn = psycopg2.connect(db_url)
    conn.set_session(readonly=True)
    try:
        with conn.cursor() as cur:
            print("=== Live Supabase PostgreSQL Validation (Read-Only) ===")

            # 1. Table presence & exact row count comparison
            for tbl in TABLES_ORDER:
                cur.execute(
                    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name=%s)",
                    (tbl,),
                )
                exists = cur.fetchone()[0]
                if not exists:
                    errors.append(f"Missing table public.{tbl}")
                    continue

                cur.execute(f"SELECT COUNT(*) FROM public.{tbl}")
                actual_count = cur.fetchone()[0]
                expected_count = len(merged[tbl])
                status = "OK" if actual_count == expected_count else "MISMATCH"
                print(f"  {tbl:20s}: actual={actual_count}, expected={expected_count} [{status}]")
                if actual_count != expected_count:
                    errors.append(f"Row count mismatch on {tbl}: actual={actual_count}, expected={expected_count}")

            # 2. Duplicate checks
            cur.execute("SELECT COUNT(*), COUNT(DISTINCT LOWER(email)) FROM public.users")
            u_total, u_distinct = cur.fetchone()
            if u_total != u_distinct:
                errors.append(f"Duplicate user emails in Supabase: total={u_total}, distinct={u_distinct}")

            # 3. Orphaned FK checks
            fk_checks = [
                ("inventory_items.user_id", "SELECT COUNT(*) FROM public.inventory_items i LEFT JOIN public.users u ON i.user_id=u.id WHERE u.id IS NULL"),
                ("inventory_items.category_id", "SELECT COUNT(*) FROM public.inventory_items i LEFT JOIN public.categories c ON i.category_id=c.id WHERE i.category_id IS NOT NULL AND c.id IS NULL"),
                ("leftovers.user_id", "SELECT COUNT(*) FROM public.leftovers l LEFT JOIN public.users u ON l.user_id=u.id WHERE u.id IS NULL"),
                ("leftovers.inventory_item_id", "SELECT COUNT(*) FROM public.leftovers l LEFT JOIN public.inventory_items i ON l.inventory_item_id=i.id WHERE l.inventory_item_id IS NOT NULL AND i.id IS NULL"),
                ("recipe_ingredients.recipe_id", "SELECT COUNT(*) FROM public.recipe_ingredients ri LEFT JOIN public.recipes r ON ri.recipe_id=r.id WHERE r.id IS NULL"),
                ("consumption_history.user_id", "SELECT COUNT(*) FROM public.consumption_history ch LEFT JOIN public.users u ON ch.user_id=u.id WHERE u.id IS NULL"),
                ("notifications.user_id", "SELECT COUNT(*) FROM public.notifications n LEFT JOIN public.users u ON n.user_id=u.id WHERE u.id IS NULL"),
            ]
            for label, sql in fk_checks:
                cur.execute(sql)
                orphans = cur.fetchone()[0]
                if orphans > 0:
                    errors.append(f"Orphaned FK records for {label}: {orphans}")

            # 4. Leftover -> InventoryItem user consistency check
            cur.execute(
                """
                SELECT COUNT(*) FROM public.leftovers l
                JOIN public.inventory_items i ON l.inventory_item_id = i.id
                WHERE l.user_id <> i.user_id
                """
            )
            cross_user_leftovers = cur.fetchone()[0]
            if cross_user_leftovers > 0:
                errors.append(f"Cross-user leftover->inventory mismatch count: {cross_user_leftovers}")

            # 5. JSONB instructions & bcrypt hash format checks
            cur.execute("SELECT COUNT(*) FROM public.recipes WHERE jsonb_typeof(instructions) <> 'array'")
            bad_json = cur.fetchone()[0]
            if bad_json > 0:
                errors.append(f"Recipes with non-array JSONB instructions: {bad_json}")

            cur.execute("SELECT COUNT(*) FROM public.users WHERE hashed_password !~ '^\\$2[aby]\\$[0-9]{2}\\$.{53}$'")
            bad_hashes = cur.fetchone()[0]
            if bad_hashes > 0:
                errors.append(f"Users with unexpected password hash format: {bad_hashes}")

            # 6. Sequence sync verification (read-only)
            for tbl in TABLES_ORDER:
                cur.execute(f"SELECT COALESCE(MAX(id), 0) FROM public.{tbl}")
                max_id = cur.fetchone()[0]
                cur.execute("SELECT pg_get_serial_sequence(%s, 'id')", (f"public.{tbl}",))
                seq_reg = cur.fetchone()
                seq_name = seq_reg[0] if seq_reg else None
                if not seq_name:
                    errors.append(f"Missing sequence metadata for public.{tbl}")
                    continue

                cur.execute(
                    """
                    SELECT n.nspname, c.relname, COALESCE(s.increment_by, 1)
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    LEFT JOIN pg_sequences s ON s.schemaname = n.nspname AND s.sequencename = c.relname
                    WHERE c.oid = pg_get_serial_sequence(%s, 'id')::regclass
                    """,
                    (f"public.{tbl}",),
                )
                ident_row = cur.fetchone()
                if not ident_row:
                    errors.append(f"Missing sequence relation for public.{tbl}")
                    continue

                schema_name, seq_relname, increment_by = ident_row
                cur.execute(
                    pg_sql.SQL("SELECT last_value, is_called FROM {}.{}").format(
                        pg_sql.Identifier(schema_name),
                        pg_sql.Identifier(seq_relname),
                    )
                )
                last_val, is_called = cur.fetchone()
                next_val = (last_val + increment_by) if is_called else last_val
                if max_id > 0 and next_val <= max_id:
                    errors.append(f"Sequence out of sync for {tbl}: max_id={max_id}, next_val={next_val}")
                elif max_id == 0 and next_val < 1:
                    errors.append(f"Sequence invalid for empty table {tbl}: next_val={next_val}")

        if errors:
            print("\nFAILED:")
            for e in errors:
                print(f"  - {e}")
            return False

        print("\n[PASS] Live Supabase PostgreSQL database passed all validation checks.")
        return True
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate Smart Kitchen AI migration plan or live Supabase data.")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--dry-run", action="store_true", help="Validate offline SQLite merge plan (default).")
    group.add_argument("--live", action="store_true", help="Validate live Supabase PostgreSQL database (read-only).")
    args = parser.parse_args()

    ok = validate_live_supabase() if args.live else validate_merged_plan_offline()
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
