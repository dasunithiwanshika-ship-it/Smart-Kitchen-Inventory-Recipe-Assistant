import { Hono } from 'hono';
import { requireAuth } from '../auth';
import { withDb } from '../db';
import type { AppVariables, WorkerEnv } from '../types';

async function lookupBarcode(env: WorkerEnv, rawBarcode: string) {
  const cleanCode = rawBarcode.trim();

  // 1. Search local food_items catalog
  const localItem = await withDb(env, async (db) => {
    const res = await db.query<{
      name: string;
      category_id: number | null;
      cat_name: string | null;
      default_unit: string | null;
      typical_shelf_life_days: number | null;
      image_url: string | null;
      calories_per_100g: number | null;
    }>(
      `SELECT f.name, f.category_id, c.name AS cat_name, f.default_unit,
              f.typical_shelf_life_days, f.image_url, f.calories_per_100g
       FROM public.food_items f
       LEFT JOIN public.categories c ON f.category_id = c.id
       WHERE f.barcode = $1
       LIMIT 1`,
      [cleanCode]
    );
    return res.rows[0] ?? null;
  });

  if (localItem) {
    const catName = localItem.cat_name ?? 'Other';
    let suggestedStorage = 'Refrigerator';
    if (['Grains', 'Spices', 'Snacks', 'Bakery'].includes(catName)) {
      suggestedStorage = 'Pantry';
    } else if (catName === 'Frozen') {
      suggestedStorage = 'Freezer';
    }

    return {
      found: true,
      barcode: cleanCode,
      food_name: localItem.name,
      category_id: localItem.category_id,
      category_name: catName,
      default_unit: localItem.default_unit || 'pieces',
      typical_shelf_life_days: localItem.typical_shelf_life_days || 7,
      image_url: localItem.image_url,
      calories_per_100g: localItem.calories_per_100g,
      suggested_storage: suggestedStorage,
    };
  }

  // 2. Fallback to OpenFoodFacts API (4s timeout)
  try {
    const url = `https://world.openfoodfacts.org/api/v0/product/${encodeURIComponent(cleanCode)}.json`;
    const response = await fetch(url, {
      headers: { 'User-Agent': 'SmartKitchenAI - CloudflareWorkers' },
      signal: AbortSignal.timeout(4000),
    });

    if (response.ok) {
      const data = (await response.json()) as {
        status?: number;
        product?: {
          product_name_en?: string;
          product_name?: string;
          generic_name?: string;
          brands?: string;
          image_front_url?: string;
          image_url?: string;
          categories_hierarchy?: string[];
        };
      };

      if (data.status === 1 && data.product) {
        const product = data.product;
        const productName =
          product.product_name_en ||
          product.product_name ||
          product.generic_name ||
          'Unknown Product';
        const brand = product.brands || '';
        const imageUrl = product.image_front_url || product.image_url || null;
        const categoriesStr = (product.categories_hierarchy ?? []).join(' ').toLowerCase();

        let categoryName = 'Other';
        let suggestedStorage = 'Pantry';
        let typicalShelfLife = 14;

        if (['dairy', 'milk', 'cheese', 'yogurt'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Dairy';
          suggestedStorage = 'Refrigerator';
          typicalShelfLife = 7;
        } else if (['meat', 'chicken', 'beef', 'poultry'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Meat';
          suggestedStorage = 'Refrigerator';
          typicalShelfLife = 3;
        } else if (['fish', 'seafood', 'salmon', 'shrimp'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Seafood';
          suggestedStorage = 'Refrigerator';
          typicalShelfLife = 2;
        } else if (['vegetable', 'plant', 'produce'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Vegetables';
          suggestedStorage = 'Refrigerator';
          typicalShelfLife = 6;
        } else if (['fruit', 'berry', 'apple', 'banana'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Fruits';
          suggestedStorage = 'Refrigerator';
          typicalShelfLife = 5;
        } else if (['frozen', 'ice-cream'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Frozen';
          suggestedStorage = 'Freezer';
          typicalShelfLife = 90;
        } else if (['bread', 'bakery', 'pastry'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Bakery';
          suggestedStorage = 'Pantry';
          typicalShelfLife = 4;
        } else if (['cereal', 'grain', 'rice', 'pasta'].some((w) => categoriesStr.includes(w))) {
          categoryName = 'Grains';
          suggestedStorage = 'Pantry';
          typicalShelfLife = 180;
        }

        const catId = await withDb(env, async (db) => {
          const res = await db.query<{ id: number }>(
            'SELECT id FROM public.categories WHERE name ILIKE $1 LIMIT 1',
            [categoryName]
          );
          return res.rows[0]?.id ?? null;
        });

        return {
          found: true,
          barcode: cleanCode,
          food_name: productName,
          category_id: catId,
          category_name: categoryName,
          default_unit: 'pieces',
          typical_shelf_life_days: typicalShelfLife,
          image_url: imageUrl,
          brand,
          suggested_storage: suggestedStorage,
        };
      }
    }
  } catch {
    // Graceful fallback if OpenFoodFacts times out or is unreachable
  }

  return {
    found: false,
    barcode: cleanCode,
    food_name: null,
    suggested_storage: 'Refrigerator',
    typical_shelf_life_days: 7,
  };
}

export const barcodeRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

barcodeRoutes.use('*', requireAuth);

barcodeRoutes.post('/scan', async (c) => {
  const body = await c.req.json<{ barcode?: string }>();
  const code = (body.barcode ?? '').trim();
  if (code.length < 3) {
    return c.json({ detail: 'Valid barcode string is required.' }, 400);
  }
  const result = await lookupBarcode(c.env, code);
  return c.json(result);
});

barcodeRoutes.get('/lookup/:barcode', async (c) => {
  const result = await lookupBarcode(c.env, c.req.param('barcode'));
  return c.json(result);
});
