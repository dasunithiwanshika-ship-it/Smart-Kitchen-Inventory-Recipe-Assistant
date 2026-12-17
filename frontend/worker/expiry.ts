import type { InventoryItemOut, InventoryItemRow, WorkerEnv } from './types';

const MS_PER_DAY = 86_400_000;

export function todayUtcDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

export function diffCalendarDays(targetYmd: string, baseYmd = todayUtcDateString()): number {
  const [ty, tm, td] = targetYmd.slice(0, 10).split('-').map(Number);
  const [by, bm, bd] = baseYmd.slice(0, 10).split('-').map(Number);
  const targetUtc = Date.UTC(ty, tm - 1, td);
  const baseUtc = Date.UTC(by, bm - 1, bd);
  return Math.round((targetUtc - baseUtc) / MS_PER_DAY);
}

export function calculateDaysUntilExpiry(expiryDate: string | null | undefined): number | null {
  if (!expiryDate) return null;
  return diffCalendarDays(expiryDate);
}

export function determineStatus(
  daysUntilExpiry: number | null,
  env?: Pick<WorkerEnv, 'EXPIRY_CRITICAL_DAYS' | 'EXPIRY_WARNING_DAYS'>,
  warningOverride?: number
): string {
  if (daysUntilExpiry === null) return 'Fresh';
  const crit = Number(env?.EXPIRY_CRITICAL_DAYS ?? '1');
  const warn = warningOverride ?? Number(env?.EXPIRY_WARNING_DAYS ?? '3');

  if (daysUntilExpiry < 0) return 'Expired';
  if (daysUntilExpiry <= crit) return 'Critical';
  if (daysUntilExpiry <= warn) return 'Expiring Soon';
  return 'Fresh';
}

export function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

export function enrichInventoryRow(
  row: InventoryItemRow,
  env?: Pick<WorkerEnv, 'EXPIRY_CRITICAL_DAYS' | 'EXPIRY_WARNING_DAYS'>
): InventoryItemOut {
  const days = calculateDaysUntilExpiry(row.expiry_date);
  const dynamicStatus =
    row.quantity <= 0 && (row.status === 'Consumed' || row.status === 'Wasted')
      ? row.status
      : determineStatus(days, env);

  const category =
    row.cat_id != null && row.cat_name != null
      ? {
          id: row.cat_id,
          name: row.cat_name,
          icon: row.cat_icon ?? null,
          description: row.cat_description ?? null,
        }
      : null;

  return {
    id: row.id,
    user_id: row.user_id,
    food_name: row.food_name,
    category_id: row.category_id,
    barcode: row.barcode,
    quantity: Number(row.quantity),
    unit: row.unit,
    storage_location: row.storage_location,
    purchase_date: String(row.purchase_date).slice(0, 10),
    expiry_date: row.expiry_date ? String(row.expiry_date).slice(0, 10) : null,
    image_url: row.image_url,
    is_leftover: Boolean(row.is_leftover),
    notes: row.notes,
    status: dynamicStatus,
    days_until_expiry: days,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    category,
  };
}
