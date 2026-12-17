import { Hono } from 'hono';
import { requireAuth } from '../auth';
import { withDb } from '../db';
import { enrichInventoryRow } from '../expiry';
import { predictUserWasteRisks } from '../ml/wastePredictor';
import type {
  AppVariables,
  ConsumptionHistoryRow,
  InventoryItemRow,
  WorkerEnv,
} from '../types';
import { INVENTORY_SELECT } from './inventory';

export const analyticsRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

analyticsRoutes.use('*', requireAuth);

analyticsRoutes.get('/waste', async (c) => {
  const user = c.get('user');
  const days = Math.min(365, Math.max(7, Number.parseInt(c.req.query('days') ?? '30', 10) || 30));
  const sinceDate = new Date(Date.now() - days * 86_400_000).toISOString();

  const records = await withDb(c.env, async (db) => {
    const res = await db.query<ConsumptionHistoryRow>(
      `SELECT * FROM public.consumption_history
       WHERE user_id = $1 AND recorded_at >= $2`,
      [user.id, sinceDate]
    );
    return res.rows;
  });

  const totalConsumed = records.filter((r) => r.action === 'consumed').length;
  const totalExpired = records.filter((r) => r.action === 'expired').length;
  const totalWasted = records.filter((r) => r.action === 'wasted').length;

  const totalWasteEvents = totalExpired + totalWasted;
  const totalEvents = records.length;
  const wasteRate =
    totalEvents > 0 ? Math.round((totalWasteEvents / totalEvents) * 1000) / 10 : 0.0;

  const wasteByFood = new Map<string, { count: number; quantity: number; unit: string }>();
  const wasteByCategory = new Map<string, { count: number; quantity: number }>();

  for (const r of records) {
    if (r.action === 'expired' || r.action === 'wasted') {
      const qty = Number(r.quantity);
      const foodEntry = wasteByFood.get(r.food_name) ?? { count: 0, quantity: 0, unit: r.unit };
      foodEntry.count += 1;
      foodEntry.quantity += qty;
      wasteByFood.set(r.food_name, foodEntry);

      const cat = r.category_name || 'Other';
      const catEntry = wasteByCategory.get(cat) ?? { count: 0, quantity: 0 };
      catEntry.count += 1;
      catEntry.quantity += qty;
      wasteByCategory.set(cat, catEntry);
    }
  }

  const mostWasted = Array.from(wasteByFood.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5)
    .map(([foodName, val]) => ({
      food_name: foodName,
      quantity: `${Math.round(val.quantity * 10) / 10} ${val.unit}`,
      wasted_times: String(val.count),
    }));

  const totalWasteQty =
    Array.from(wasteByCategory.values()).reduce((sum, v) => sum + v.quantity, 0) || 1.0;

  const categoryBreakdown = Array.from(wasteByCategory.entries()).map(([catName, val]) => ({
    category_name: catName,
    wasted_count: val.count,
    wasted_quantity_approx_kg: Math.round(val.quantity * 0.4 * 100) / 100,
    percentage_of_total_waste: Math.round((val.quantity / totalWasteQty) * 1000) / 10,
  }));

  const moneySaved = Math.round(totalConsumed * 2.8 * 100) / 100;

  return c.json({
    timeframe: `Last ${days} Days`,
    total_consumed_items: totalConsumed,
    total_expired_items: totalExpired,
    total_wasted_items: totalWasted,
    waste_rate_percentage: wasteRate,
    most_wasted_items: mostWasted,
    category_breakdown: categoryBreakdown,
    estimated_money_saved_usd: moneySaved,
  });
});

analyticsRoutes.get('/predictions', async (c) => {
  const user = c.get('user');

  const { activeItems, historyRecords } = await withDb(c.env, async (db) => {
    const [invRes, histRes] = await Promise.all([
      db.query<InventoryItemRow>(
        `${INVENTORY_SELECT} WHERE i.user_id = $1 AND i.quantity > 0`,
        [user.id]
      ),
      db.query<ConsumptionHistoryRow>(
        'SELECT * FROM public.consumption_history WHERE user_id = $1',
        [user.id]
      ),
    ]);
    return {
      activeItems: invRes.rows.map((r) => enrichInventoryRow(r, c.env)),
      historyRecords: histRes.rows,
    };
  });

  return c.json(predictUserWasteRisks(activeItems, historyRecords));
});
