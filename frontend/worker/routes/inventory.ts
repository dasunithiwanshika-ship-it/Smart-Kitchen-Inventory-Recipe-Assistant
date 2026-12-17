import { Hono } from 'hono';
import type { Client } from 'pg';
import { requireAuth } from '../auth';
import { withDb, withTransaction } from '../db';
import {
  calculateDaysUntilExpiry,
  determineStatus,
  enrichInventoryRow,
  todayUtcDateString,
} from '../expiry';
import type { AppVariables, InventoryItemOut, InventoryItemRow, WorkerEnv } from '../types';

export const INVENTORY_SELECT = `
  SELECT
    i.*,
    c.id AS cat_id,
    c.name AS cat_name,
    c.icon AS cat_icon,
    c.description AS cat_description
  FROM public.inventory_items i
  LEFT JOIN public.categories c ON i.category_id = c.id
`;

export async function consumeInventoryItemInTx(
  db: Client,
  env: WorkerEnv,
  userId: number,
  itemId: number,
  quantity?: number | null,
  action = 'consumed',
  wasteReason?: string | null
): Promise<InventoryItemOut | null> {
  const existing = await db.query<InventoryItemRow>(
    `${INVENTORY_SELECT} WHERE i.id = $1 AND i.user_id = $2 LIMIT 1`,
    [itemId, userId]
  );
  const item = existing.rows[0];
  if (!item) return null;

  const currentQty = Number(item.quantity);
  const consumedQty =
    quantity !== undefined && quantity !== null && quantity < currentQty
      ? Number(quantity)
      : currentQty;
  const remainingQty = currentQty - consumedQty;

  const categoryName = item.cat_name ?? 'Uncategorized';
  await db.query(
    `INSERT INTO public.consumption_history
       (user_id, food_name, category_name, quantity, unit, action, waste_reason, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
    [
      userId,
      item.food_name,
      categoryName,
      consumedQty,
      item.unit,
      action,
      action === 'wasted' || action === 'expired' ? (wasteReason ?? null) : null,
    ]
  );

  const newQty = remainingQty <= 0 ? 0 : remainingQty;
  const newStatus =
    remainingQty <= 0 ? (action === 'consumed' ? 'Consumed' : 'Wasted') : item.status;

  await db.query(
    `UPDATE public.inventory_items
     SET quantity = $1, status = $2, updated_at = NOW()
     WHERE id = $3 AND user_id = $4`,
    [newQty, newStatus, itemId, userId]
  );

  const refreshed = await db.query<InventoryItemRow>(
    `${INVENTORY_SELECT} WHERE i.id = $1 AND i.user_id = $2 LIMIT 1`,
    [itemId, userId]
  );
  return enrichInventoryRow(refreshed.rows[0], env);
}

export const inventoryRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

inventoryRoutes.use('*', requireAuth);

inventoryRoutes.get('/stats', async (c) => {
  const user = c.get('user');
  const rows = await withDb(c.env, async (db) => {
    const res = await db.query<InventoryItemRow>(
      `${INVENTORY_SELECT} WHERE i.user_id = $1 AND i.quantity > 0`,
      [user.id]
    );
    return res.rows;
  });

  const enriched = rows.map((r) => enrichInventoryRow(r, c.env));
  const totalQuantity = enriched.reduce((sum, it) => sum + it.quantity, 0);

  return c.json({
    total_items: enriched.length,
    total_quantity: Math.round(totalQuantity * 100) / 100,
    expiring_soon_items: enriched.filter((it) => it.status === 'Expiring Soon').length,
    critical_items: enriched.filter((it) => it.status === 'Critical').length,
    expired_items: enriched.filter((it) => it.status === 'Expired').length,
    fresh_items: enriched.filter((it) => it.status === 'Fresh').length,
    refrigerator_items: enriched.filter((it) => it.storage_location.toLowerCase() === 'refrigerator')
      .length,
    freezer_items: enriched.filter((it) => it.storage_location.toLowerCase() === 'freezer').length,
    pantry_items: enriched.filter((it) => it.storage_location.toLowerCase() === 'pantry').length,
    outside_items: enriched.filter((it) => it.storage_location.toLowerCase() === 'outside').length,
    leftover_items: enriched.filter((it) => it.is_leftover).length,
  });
});

inventoryRoutes.get('/', async (c) => {
  const user = c.get('user');
  const storageLocation = c.req.query('storage_location');
  const statusFilter = c.req.query('status');
  const categoryIdParam = c.req.query('category_id');
  const isLeftoverParam = c.req.query('is_leftover');
  const search = c.req.query('search');
  const sortBy = c.req.query('sort_by') ?? 'expiry_date_asc';

  const conditions: string[] = ['i.user_id = $1', 'i.quantity > 0'];
  const params: unknown[] = [user.id];

  if (storageLocation && storageLocation.toLowerCase() !== 'all') {
    params.push(storageLocation);
    conditions.push(`i.storage_location ILIKE $${params.length}`);
  }
  if (categoryIdParam) {
    const cid = Number.parseInt(categoryIdParam, 10);
    if (Number.isFinite(cid)) {
      params.push(cid);
      conditions.push(`i.category_id = $${params.length}`);
    }
  }
  if (isLeftoverParam !== undefined) {
    params.push(isLeftoverParam === 'true');
    conditions.push(`i.is_leftover = $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    const idx = params.length;
    conditions.push(
      `(i.food_name ILIKE $${idx} OR i.notes ILIKE $${idx} OR i.barcode ILIKE $${idx})`
    );
  }

  const rows = await withDb(c.env, async (db) => {
    const res = await db.query<InventoryItemRow>(
      `${INVENTORY_SELECT} WHERE ${conditions.join(' AND ')}`,
      params
    );
    return res.rows;
  });

  let enriched = rows.map((r) => enrichInventoryRow(r, c.env));

  if (statusFilter && statusFilter.toLowerCase() !== 'all') {
    const clean = statusFilter.toLowerCase().replace(/_/g, ' ');
    enriched = enriched.filter(
      (it) =>
        it.status.toLowerCase() === clean ||
        (clean === 'expiring soon' &&
          (it.status.toLowerCase() === 'expiring soon' || it.status.toLowerCase() === 'critical'))
    );
  }

  if (sortBy === 'expiry_date_asc') {
    enriched.sort((a, b) => {
      if (!a.expiry_date && !b.expiry_date) return 0;
      if (!a.expiry_date) return 1;
      if (!b.expiry_date) return -1;
      return a.expiry_date.localeCompare(b.expiry_date);
    });
  } else if (sortBy === 'name_asc') {
    enriched.sort((a, b) => a.food_name.toLowerCase().localeCompare(b.food_name.toLowerCase()));
  } else if (sortBy === 'quantity_desc') {
    enriched.sort((a, b) => b.quantity - a.quantity);
  } else if (sortBy === 'recent') {
    enriched.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  return c.json(enriched);
});

inventoryRoutes.post('/', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{
    food_name?: string;
    category_id?: number | null;
    barcode?: string | null;
    quantity?: number;
    unit?: string;
    storage_location?: string;
    purchase_date?: string;
    expiry_date?: string | null;
    image_url?: string | null;
    is_leftover?: boolean;
    notes?: string | null;
  }>();

  const foodName = (body.food_name ?? '').trim();
  const quantity = Number(body.quantity);
  if (!foodName || !Number.isFinite(quantity) || quantity <= 0) {
    return c.json({ detail: 'Valid food_name and quantity > 0 are required.' }, 422);
  }

  const purchaseDate = body.purchase_date || todayUtcDateString();
  const expiryDate = body.expiry_date || null;
  const days = calculateDaysUntilExpiry(expiryDate);
  const initialStatus = determineStatus(days, c.env);

  const created = await withDb(c.env, async (db) => {
    const ins = await db.query<{ id: number }>(
      `INSERT INTO public.inventory_items
         (user_id, food_name, category_id, barcode, quantity, unit, storage_location,
          purchase_date, expiry_date, image_url, is_leftover, notes, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      [
        user.id,
        foodName,
        body.category_id ?? null,
        body.barcode ?? null,
        quantity,
        body.unit || 'pieces',
        body.storage_location || 'Refrigerator',
        purchaseDate,
        expiryDate,
        body.image_url ?? null,
        Boolean(body.is_leftover),
        body.notes ?? null,
        initialStatus,
      ]
    );
    const res = await db.query<InventoryItemRow>(`${INVENTORY_SELECT} WHERE i.id = $1`, [
      ins.rows[0].id,
    ]);
    return res.rows[0];
  });

  return c.json(enrichInventoryRow(created, c.env), 201);
});

inventoryRoutes.get('/:id', async (c) => {
  const user = c.get('user');
  const itemId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isFinite(itemId)) {
    return c.json({ detail: 'Inventory item not found.' }, 404);
  }

  const row = await withDb(c.env, async (db) => {
    const res = await db.query<InventoryItemRow>(
      `${INVENTORY_SELECT} WHERE i.id = $1 AND i.user_id = $2 LIMIT 1`,
      [itemId, user.id]
    );
    return res.rows[0] ?? null;
  });

  if (!row) return c.json({ detail: 'Inventory item not found.' }, 404);
  return c.json(enrichInventoryRow(row, c.env));
});

inventoryRoutes.put('/:id', async (c) => {
  const user = c.get('user');
  const itemId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isFinite(itemId)) {
    return c.json({ detail: 'Inventory item not found.' }, 404);
  }

  const body = await c.req.json<Record<string, unknown>>();
  const allowedFields = [
    'food_name',
    'category_id',
    'barcode',
    'quantity',
    'unit',
    'storage_location',
    'purchase_date',
    'expiry_date',
    'image_url',
    'is_leftover',
    'notes',
    'status',
  ];

  const updated = await withDb(c.env, async (db) => {
    const existingRes = await db.query<InventoryItemRow>(
      'SELECT * FROM public.inventory_items WHERE id = $1 AND user_id = $2 LIMIT 1',
      [itemId, user.id]
    );
    const existing = existingRes.rows[0];
    if (!existing) return null;

    const sets: string[] = [];
    const params: unknown[] = [];

    for (const field of allowedFields) {
      if (field in body) {
        let val = body[field];
        if (field === 'expiry_date' && val === '') val = null;
        params.push(val);
        sets.push(`${field} = $${params.length}`);
      }
    }

    if ('expiry_date' in body && !('status' in body)) {
      const nextExpiry = body.expiry_date ? String(body.expiry_date) : null;
      const nextStatus = determineStatus(calculateDaysUntilExpiry(nextExpiry), c.env);
      params.push(nextStatus);
      sets.push(`status = $${params.length}`);
    }

    sets.push('updated_at = NOW()');
    params.push(itemId, user.id);

    await db.query(
      `UPDATE public.inventory_items SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND user_id = $${params.length}`,
      params
    );

    const res = await db.query<InventoryItemRow>(`${INVENTORY_SELECT} WHERE i.id = $1`, [itemId]);
    return res.rows[0];
  });

  if (!updated) return c.json({ detail: 'Inventory item not found.' }, 404);
  return c.json(enrichInventoryRow(updated, c.env));
});

inventoryRoutes.delete('/:id', async (c) => {
  const user = c.get('user');
  const itemId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isFinite(itemId)) {
    return c.json({ detail: 'Inventory item not found.' }, 404);
  }

  const deleted = await withDb(c.env, async (db) => {
    const res = await db.query(
      'DELETE FROM public.inventory_items WHERE id = $1 AND user_id = $2 RETURNING id',
      [itemId, user.id]
    );
    return res.rows.length > 0;
  });

  if (!deleted) return c.json({ detail: 'Inventory item not found.' }, 404);
  return c.body(null, 204);
});

inventoryRoutes.post('/:id/consume', async (c) => {
  const user = c.get('user');
  const itemId = Number.parseInt(c.req.param('id'), 10);
  if (!Number.isFinite(itemId)) {
    return c.json({ detail: 'Inventory item not found.' }, 404);
  }

  const body = await c.req.json<{
    quantity?: number | null;
    action?: string;
    waste_reason?: string | null;
  }>();

  const result = await withTransaction(c.env, (db) =>
    consumeInventoryItemInTx(
      db,
      c.env,
      user.id,
      itemId,
      body.quantity,
      body.action || 'consumed',
      body.waste_reason
    )
  );

  if (!result) return c.json({ detail: 'Inventory item not found.' }, 404);
  return c.json(result);
});
