import { Hono } from 'hono';
import type { Client } from 'pg';
import { requireAuth } from '../auth';
import { withDb, withTransaction } from '../db';
import { enrichInventoryRow } from '../expiry';
import { evaluateRecipe } from '../ml/recipeScorer';
import type {
  AppVariables,
  InventoryItemRow,
  LeftoverRow,
  RecipeIngredientOut,
  RecipeIngredientRow,
  RecipeOut,
  RecipeRecommendationOut,
  RecipeRow,
  WorkerEnv,
} from '../types';
import { consumeInventoryItemInTx, INVENTORY_SELECT } from './inventory';

function normalizeUnit(unit?: string | null): string {
  const u = (unit ?? '').trim().toLowerCase();
  const aliases: Record<string, string> = {
    g: 'g',
    gram: 'g',
    grams: 'g',
    kg: 'kg',
    kilogram: 'kg',
    kilograms: 'kg',
    oz: 'oz',
    ounce: 'oz',
    ounces: 'oz',
    lb: 'lb',
    lbs: 'lb',
    pound: 'lb',
    pounds: 'lb',
    ml: 'ml',
    milliliter: 'ml',
    milliliters: 'ml',
    l: 'l',
    liter: 'l',
    liters: 'l',
    litre: 'l',
    litres: 'l',
    tbsp: 'tbsp',
    tablespoon: 'tbsp',
    tablespoons: 'tbsp',
    tsp: 'tsp',
    teaspoon: 'tsp',
    teaspoons: 'tsp',
    cup: 'cup',
    cups: 'cup',
    piece: 'count',
    pieces: 'count',
    pc: 'count',
    pcs: 'count',
    unit: 'count',
    units: 'count',
    whole: 'count',
    clove: 'count',
    cloves: 'count',
    slice: 'count',
    slices: 'count',
    egg: 'count',
    eggs: 'count',
  };
  return aliases[u] ?? u;
}

function convertQuantity(
  qty: number | null | undefined,
  fromUnit: string | null | undefined,
  toUnit: string | null | undefined,
  availableQty: number
): number {
  const needed = qty != null && qty > 0 ? qty : 1.0;
  const fu = normalizeUnit(fromUnit);
  const tu = normalizeUnit(toUnit);

  if (fu === tu || !fu || !tu) {
    return Math.round(Math.min(needed, availableQty) * 100) / 100;
  }

  const weightToG: Record<string, number> = { g: 1.0, kg: 1000.0, oz: 28.3495, lb: 453.592 };
  if (fu in weightToG && tu in weightToG) {
    const converted = (needed * weightToG[fu]) / weightToG[tu];
    return Math.round(Math.min(converted, availableQty) * 100) / 100;
  }

  const volToMl: Record<string, number> = { ml: 1.0, l: 1000.0, tbsp: 15.0, tsp: 5.0, cup: 240.0 };
  if (fu in volToMl && tu in volToMl) {
    const converted = (needed * volToMl[fu]) / volToMl[tu];
    return Math.round(Math.min(converted, availableQty) * 100) / 100;
  }

  if (needed > availableQty) {
    return Math.round(Math.min(1.0, availableQty) * 100) / 100;
  }
  return Math.round(Math.min(needed, availableQty) * 100) / 100;
}

function toRecipeOut(recipe: RecipeRow, ingredients: RecipeIngredientOut[]): RecipeOut {
  return {
    id: recipe.id,
    title: recipe.title,
    description: recipe.description,
    cuisine: recipe.cuisine,
    prep_time_minutes: recipe.prep_time_minutes,
    cook_time_minutes: recipe.cook_time_minutes,
    difficulty: recipe.difficulty,
    instructions: Array.isArray(recipe.instructions) ? recipe.instructions : [],
    image_url: recipe.image_url,
    calories: recipe.calories,
    protein_g: recipe.protein_g,
    carbs_g: recipe.carbs_g,
    fat_g: recipe.fat_g,
    servings: recipe.servings,
    ingredients,
  };
}

export async function getRecipeRecommendationsForUser(
  db: Client,
  env: WorkerEnv,
  userId: number,
  limit = 10,
  minScore = 0
): Promise<RecipeRecommendationOut[]> {
  const [invRes, loRes, recRes, ingRes] = await Promise.all([
    db.query<InventoryItemRow>(
      `${INVENTORY_SELECT} WHERE i.user_id = $1 AND i.quantity > 0`,
      [userId]
    ),
    db.query<LeftoverRow>(
      'SELECT * FROM public.leftovers WHERE user_id = $1 AND is_consumed = FALSE',
      [userId]
    ),
    db.query<RecipeRow>('SELECT * FROM public.recipes ORDER BY id ASC'),
    db.query<RecipeIngredientRow>('SELECT * FROM public.recipe_ingredients ORDER BY id ASC'),
  ]);

  const userItems = invRes.rows.map((r) => enrichInventoryRow(r, env));
  const userLeftovers = loRes.rows;

  const ingsByRecipe = new Map<number, RecipeIngredientRow[]>();
  for (const ing of ingRes.rows) {
    const list = ingsByRecipe.get(ing.recipe_id) ?? [];
    list.push(ing);
    ingsByRecipe.set(ing.recipe_id, list);
  }

  const invNames = userItems.map((i) => i.food_name.trim().toLowerCase());
  const expiringNames = userItems
    .filter((i) => i.status === 'Critical' || i.status === 'Expiring Soon')
    .map((i) => i.food_name.trim().toLowerCase());

  const scored: RecipeRecommendationOut[] = [];

  for (const recipe of recRes.rows) {
    const recipeIngs = ingsByRecipe.get(recipe.id) ?? [];
    const evalResult = evaluateRecipe(recipeIngs, userItems, userLeftovers);

    if (evalResult.recommendation_score >= minScore || evalResult.match_percentage > 0) {
      const enrichedIngredients: RecipeIngredientOut[] = recipeIngs.map((ing) => {
        const key = ing.ingredient_name.trim().toLowerCase();
        const isAvail = invNames.some((k) => k.includes(key) || key.includes(k));
        const isExpiring = expiringNames.some((k) => k.includes(key) || key.includes(k));
        return {
          id: ing.id,
          ingredient_name: ing.ingredient_name,
          quantity: ing.quantity,
          unit: ing.unit,
          is_optional: Boolean(ing.is_optional),
          is_available: isAvail,
          is_expiring_soon: isExpiring,
        };
      });

      scored.push({
        ...toRecipeOut(recipe, enrichedIngredients),
        ...evalResult,
      });
    }
  }

  scored.sort((a, b) => b.recommendation_score - a.recommendation_score);
  return scored.slice(0, limit);
}

export const recipesRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

recipesRoutes.get('/', async (c) => {
  const cuisine = c.req.query('cuisine');
  const difficulty = c.req.query('difficulty');
  const search = c.req.query('search');

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (cuisine) {
    params.push(`%${cuisine}%`);
    conditions.push(`cuisine ILIKE $${params.length}`);
  }
  if (difficulty) {
    params.push(difficulty);
    conditions.push(`difficulty ILIKE $${params.length}`);
  }
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`title ILIKE $${params.length}`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const results = await withDb(c.env, async (db) => {
    const [recRes, ingRes] = await Promise.all([
      db.query<RecipeRow>(`SELECT * FROM public.recipes ${where} ORDER BY id ASC`, params),
      db.query<RecipeIngredientRow>('SELECT * FROM public.recipe_ingredients ORDER BY id ASC'),
    ]);

    const ingsByRecipe = new Map<number, RecipeIngredientOut[]>();
    for (const ing of ingRes.rows) {
      const list = ingsByRecipe.get(ing.recipe_id) ?? [];
      list.push({
        id: ing.id,
        ingredient_name: ing.ingredient_name,
        quantity: ing.quantity,
        unit: ing.unit,
        is_optional: Boolean(ing.is_optional),
        is_available: false,
        is_expiring_soon: false,
      });
      ingsByRecipe.set(ing.recipe_id, list);
    }

    return recRes.rows.map((r) => toRecipeOut(r, ingsByRecipe.get(r.id) ?? []));
  });

  return c.json(results);
});

recipesRoutes.get('/recommendations', requireAuth, async (c) => {
  const user = c.get('user');
  const limit = Math.min(50, Math.max(1, Number.parseInt(c.req.query('limit') ?? '10', 10) || 10));
  const minScore = Math.max(0, Number.parseFloat(c.req.query('min_score') ?? '0') || 0);

  const recs = await withDb(c.env, (db) =>
    getRecipeRecommendationsForUser(db, c.env, user.id, limit, minScore)
  );
  return c.json(recs);
});

recipesRoutes.get('/:id', async (c) => {
  const recipeId = Number.parseInt(c.req.param('id') ?? '', 10);
  if (!Number.isFinite(recipeId)) {
    return c.json({ detail: 'Recipe not found.' }, 404);
  }

  const recipe = await withDb(c.env, async (db) => {
    const recRes = await db.query<RecipeRow>('SELECT * FROM public.recipes WHERE id = $1 LIMIT 1', [
      recipeId,
    ]);
    const rec = recRes.rows[0];
    if (!rec) return null;

    const ingRes = await db.query<RecipeIngredientRow>(
      'SELECT * FROM public.recipe_ingredients WHERE recipe_id = $1 ORDER BY id ASC',
      [recipeId]
    );
    const ings: RecipeIngredientOut[] = ingRes.rows.map((ing) => ({
      id: ing.id,
      ingredient_name: ing.ingredient_name,
      quantity: ing.quantity,
      unit: ing.unit,
      is_optional: Boolean(ing.is_optional),
      is_available: false,
      is_expiring_soon: false,
    }));
    return toRecipeOut(rec, ings);
  });

  if (!recipe) return c.json({ detail: 'Recipe not found.' }, 404);
  return c.json(recipe);
});

recipesRoutes.post('/:id/cook', requireAuth, async (c) => {
  const user = c.get('user');
  const recipeId = Number.parseInt(c.req.param('id') ?? '', 10);
  if (!Number.isFinite(recipeId)) {
    return c.json({ detail: 'Recipe not found.' }, 404);
  }

  let ingredientIds: number[] | undefined;
  try {
    const body = await c.req.json<{ ingredient_ids?: number[] }>();
    ingredientIds = body?.ingredient_ids;
  } catch {
    ingredientIds = undefined;
  }

  const result = await withTransaction(c.env, async (db) => {
    const recRes = await db.query<RecipeRow>('SELECT * FROM public.recipes WHERE id = $1 LIMIT 1', [
      recipeId,
    ]);
    const recipe = recRes.rows[0];
    if (!recipe) return null;

    const ingRes = await db.query<RecipeIngredientRow>(
      'SELECT * FROM public.recipe_ingredients WHERE recipe_id = $1 ORDER BY id ASC',
      [recipeId]
    );

    const invRes = await db.query<InventoryItemRow>(
      `${INVENTORY_SELECT} WHERE i.user_id = $1 AND i.quantity > 0`,
      [user.id]
    );

    const userItems = invRes.rows.map((r) => ({ ...r, quantity: Number(r.quantity) }));
    userItems.sort((a, b) => {
      if (!a.expiry_date && !b.expiry_date) return 0;
      if (!a.expiry_date) return 1;
      if (!b.expiry_date) return -1;
      return String(a.expiry_date).localeCompare(String(b.expiry_date));
    });

    const selectedSet = ingredientIds ? new Set(ingredientIds) : null;
    const consumedResults: Array<{
      inventory_item_id: number;
      food_name: string;
      deducted_quantity: number;
      remaining_quantity: number;
      unit: string;
      fully_consumed: boolean;
    }> = [];

    for (const ing of ingRes.rows) {
      if (selectedSet !== null && !selectedSet.has(ing.id)) continue;

      const ingName = ing.ingredient_name.trim().toLowerCase();
      const matchingItems = userItems.filter((it) => {
        if (it.quantity <= 0) return false;
        const fn = it.food_name.trim().toLowerCase();
        return fn.includes(ingName) || ingName.includes(fn);
      });
      if (matchingItems.length === 0) continue;

      let remainingToDeduct = ing.quantity != null && ing.quantity > 0 ? ing.quantity : 1.0;
      for (const item of matchingItems) {
        if (item.quantity <= 0 || remainingToDeduct <= 0) continue;

        const deductQty = convertQuantity(remainingToDeduct, ing.unit, item.unit, item.quantity);
        if (deductQty <= 0) continue;

        const prevQty = item.quantity;
        const updated = await consumeInventoryItemInTx(
          db,
          c.env,
          user.id,
          item.id,
          deductQty,
          'consumed'
        );
        if (!updated) continue;

        item.quantity = updated.quantity;
        const actualDeducted = Math.round((prevQty - updated.quantity) * 100) / 100;
        consumedResults.push({
          inventory_item_id: item.id,
          food_name: item.food_name,
          deducted_quantity: actualDeducted,
          remaining_quantity: Math.round(updated.quantity * 100) / 100,
          unit: item.unit,
          fully_consumed: updated.quantity <= 0,
        });

        if (normalizeUnit(ing.unit) === normalizeUnit(item.unit)) {
          remainingToDeduct = Math.round(Math.max(0.0, remainingToDeduct - actualDeducted) * 100) / 100;
        } else {
          remainingToDeduct = 0.0;
        }
      }
    }

    const count = consumedResults.length;
    const message =
      count > 0
        ? `Marked ${count} ingredient${count !== 1 ? 's' : ''} as consumed from your inventory.`
        : 'No matching inventory items needed deduction.';

    return {
      recipe_id: recipe.id,
      recipe_title: recipe.title,
      consumed_items: consumedResults,
      message,
    };
  });

  if (!result) return c.json({ detail: 'Recipe not found.' }, 404);
  return c.json(result);
});
