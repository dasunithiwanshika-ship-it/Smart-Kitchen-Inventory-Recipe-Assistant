import { Hono } from 'hono';
import { requireAuth } from '../auth';
import { withDb, withTransaction } from '../db';
import { diffCalendarDays, todayUtcDateString, toIso } from '../expiry';
import type { AppVariables, LeftoverOut, LeftoverRow, WorkerEnv } from '../types';

function serializeLeftover(row: LeftoverRow): LeftoverOut {
  const useBefore = String(row.use_before_date).slice(0, 10);
  return {
    id: row.id,
    user_id: row.user_id,
    inventory_item_id: row.inventory_item_id,
    name: row.name,
    quantity: Number(row.quantity),
    unit: row.unit,
    prepared_date: String(row.prepared_date).slice(0, 10),
    use_before_date: useBefore,
    storage_location: row.storage_location,
    notes: row.notes,
    is_consumed: Boolean(row.is_consumed),
    days_remaining: diffCalendarDays(useBefore),
    created_at: toIso(row.created_at),
  };
}

export const leftoversRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

leftoversRoutes.use('*', requireAuth);

leftoversRoutes.get('/', async (c) => {
  const user = c.get('user');
  const includeConsumed = c.req.query('include_consumed') === 'true';

  const rows = await withDb(c.env, async (db) => {
    const sql = includeConsumed
      ? 'SELECT * FROM public.leftovers WHERE user_id = $1 ORDER BY use_before_date ASC'
      : 'SELECT * FROM public.leftovers WHERE user_id = $1 AND is_consumed = FALSE ORDER BY use_before_date ASC';
    const res = await db.query<LeftoverRow>(sql, [user.id]);
    return res.rows;
  });

  return c.json(rows.map(serializeLeftover));
});

leftoversRoutes.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{
    inventory_item_id?: number | null;
    name?: string;
    quantity?: number;
    unit?: string;
    prepared_date?: string;
    use_before_date?: string;
    storage_location?: string;
    notes?: string | null;
  }>();

  const name = (body.name ?? '').trim();
  const quantity = Number(body.quantity);
  if (!name || !Number.isFinite(quantity) || quantity <= 0 || !body.use_before_date) {
    return c.json({ detail: 'Valid name, quantity > 0, and use_before_date are required.' }, 422);
  }

  const row = await withDb(c.env, async (db) => {
    const res = await db.query<LeftoverRow>(
      `INSERT INTO public.leftovers
         (user_id, inventory_item_id, name, quantity, unit, prepared_date, use_before_date,
          storage_location, notes, is_consumed)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, FALSE)
       RETURNING *`,
      [
        user.id,
        body.inventory_item_id ?? null,
        name,
        quantity,
        body.unit || 'g',
        body.prepared_date || todayUtcDateString(),
        body.use_before_date,
        body.storage_location || 'Refrigerator',
        body.notes ?? null,
      ]
    );
    return res.rows[0];
  });

  return c.json(serializeLeftover(row), 201);
});

leftoversRoutes.post('/:id/consume', async (c) => {
  const user = c.get('user');
  const leftoverId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isFinite(leftoverId)) {
    return c.json({ detail: 'Leftover not found.' }, 404);
  }

  const row = await withTransaction(c.env, async (db) => {
    const res = await db.query<LeftoverRow>(
      `UPDATE public.leftovers
       SET is_consumed = TRUE
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [leftoverId, user.id]
    );
    const lo = res.rows[0];
    if (!lo) return null;

    await db.query(
      `INSERT INTO public.consumption_history
         (user_id, food_name, category_name, quantity, unit, action, recorded_at)
       VALUES ($1, $2, 'Prepared / Leftovers', $3, $4, 'consumed', NOW())`,
      [user.id, `Leftover: ${lo.name}`, lo.quantity, lo.unit]
    );
    return lo;
  });

  if (!row) return c.json({ detail: 'Leftover not found.' }, 404);
  return c.json(serializeLeftover(row));
});

leftoversRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const leftoverId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isFinite(leftoverId)) {
    return c.json({ detail: 'Leftover not found.' }, 404);
  }

  const deleted = await withDb(c.env, async (db) => {
    const res = await db.query(
      'DELETE FROM public.leftovers WHERE id = $1 AND user_id = $2 RETURNING id',
      [leftoverId, user.id]
    );
    return res.rows.length > 0;
  });

  if (!deleted) return c.json({ detail: 'Leftover not found.' }, 404);
  return c.body(null, 204);
});
