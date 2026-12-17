import { Hono } from 'hono';
import { requireAuth } from '../auth';
import { withDb } from '../db';
import { calculateDaysUntilExpiry, diffCalendarDays, enrichInventoryRow } from '../expiry';
import type {
  AppVariables,
  ConsumptionHistoryRow,
  InventoryItemOut,
  InventoryItemRow,
  LeftoverRow,
  WorkerEnv,
} from '../types';
import { INVENTORY_SELECT } from './inventory';
import { getRecipeRecommendationsForUser } from './recipes';

export const assistantRoutes = new Hono<{ Bindings: WorkerEnv; Variables: AppVariables }>();

assistantRoutes.use('*', requireAuth);

assistantRoutes.post('/chat', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<{ message?: string }>();
  const userMessage = (body.message ?? '').trim();
  const lowerMsg = userMessage.toLowerCase();

  const responsePayload = await withDb(c.env, async (db) => {
    const [invRes, loRes] = await Promise.all([
      db.query<InventoryItemRow>(
        `${INVENTORY_SELECT} WHERE i.user_id = $1 AND i.quantity > 0`,
        [user.id]
      ),
      db.query<LeftoverRow>(
        'SELECT * FROM public.leftovers WHERE user_id = $1 AND is_consumed = FALSE',
        [user.id]
      ),
    ]);

    const activeItems = invRes.rows.map((r) => enrichInventoryRow(r, c.env));
    const activeLeftovers = loRes.rows;

    const criticalItems: Array<[InventoryItemOut, number]> = [];
    const expiringSoonItems: Array<[InventoryItemOut, number]> = [];
    const freshItems: Array<[InventoryItemOut, number]> = [];

    for (const it of activeItems) {
      const days = calculateDaysUntilExpiry(it.expiry_date);
      if (days !== null) {
        if (days <= 1) criticalItems.push([it, days]);
        else if (days <= 3) expiringSoonItems.push([it, days]);
        else freshItems.push([it, days]);
      } else {
        freshItems.push([it, 999]);
      }
    }

    // Case 1: Expiring food questions
    if (['expire', 'expiring', 'spoiling', 'use first', 'urgent', 'bad'].some((w) => lowerMsg.includes(w))) {
      if (criticalItems.length === 0 && expiringSoonItems.length === 0) {
        return {
          reply:
            '🎉 Great news! You have no ingredients expiring in the next 3 days. Everything in your kitchen is fresh and well-stocked.',
          suggested_actions: ['View all inventory', 'Browse recipes', 'Add leftover'],
          referenced_items: freshItems.slice(0, 5).map(([it]) => it.food_name),
          provider_used: 'Smart Kitchen AI Grounded Engine',
        };
      }

      const urgentLines: string[] = [];
      const refItems: string[] = [];
      for (const [it, days] of criticalItems) {
        const dayStr = days === 0 ? 'TODAY' : days < 0 ? 'YESTERDAY' : 'tomorrow';
        urgentLines.push(
          `• **${it.food_name}** (${it.quantity} ${it.unit}) — 🔴 Expires ${dayStr} in ${it.storage_location}`
        );
        refItems.push(it.food_name);
      }
      for (const [it, days] of expiringSoonItems) {
        urgentLines.push(
          `• **${it.food_name}** (${it.quantity} ${it.unit}) — 🟠 Expires in ${days} days (${it.storage_location})`
        );
        refItems.push(it.food_name);
      }

      const recs = await getRecipeRecommendationsForUser(db, c.env, user.id, 2, 0);
      return {
        reply: `Here is what needs your attention first to avoid food waste:\n\n${urgentLines.join('\n')}\n\n💡 Would you like me to recommend recipes that use these items right now?`,
        suggested_actions: [
          'Cook Chicken Tomato Curry',
          'Convert to leftover',
          'View recipe recommendations',
        ],
        referenced_items: refItems,
        recipe_suggestions: recs.map((r) => ({
          title: r.title,
          score: r.recommendation_score,
          reason: r.recommendation_reason,
        })),
        provider_used: 'Smart Kitchen AI Grounded Engine',
      };
    }

    // Case 2: Cooking / recipe recommendations
    if (['cook', 'make', 'recipe', 'dinner', 'lunch', 'breakfast', 'eat'].some((w) => lowerMsg.includes(w))) {
      const topRecs = await getRecipeRecommendationsForUser(db, c.env, user.id, 3, 0);
      if (topRecs.length === 0) {
        return {
          reply:
            'You currently have limited items in your inventory. Add some pantry staples like pasta, rice, chicken, or vegetables to receive custom meal recommendations!',
          suggested_actions: ['Add Food Item', 'Scan Barcode'],
          provider_used: 'Smart Kitchen AI Grounded Engine',
        };
      }

      let reply =
        'Based on your actual kitchen inventory and urgency, here are the best meals you can cook today:\n\n';
      const recList = topRecs.map((r) => {
        reply += `🍲 **${r.title}** (Match: ${Math.trunc(r.match_percentage)}%)\n`;
        reply += `   ⏱ ${r.prep_time_minutes + r.cook_time_minutes} mins | Difficulty: ${r.difficulty}\n`;
        reply += `   ✨ *Why recommended:* ${r.recommendation_reason}\n\n`;
        return {
          id: r.id,
          title: r.title,
          match_percentage: r.match_percentage,
          recommendation_reason: r.recommendation_reason,
          cook_time_minutes: r.cook_time_minutes,
        };
      });

      return {
        reply: reply.trim(),
        suggested_actions: [`View ${topRecs[0].title}`, 'Show missing ingredients', 'Check leftovers'],
        referenced_items: topRecs[0].matched_ingredients.slice(0, 4),
        recipe_suggestions: recList,
        provider_used: 'Smart Kitchen AI Grounded Engine',
      };
    }

    // Case 3: Leftovers
    if (['leftover', 'leftovers', 'prepared', 'cooked'].some((w) => lowerMsg.includes(w))) {
      if (activeLeftovers.length === 0) {
        return {
          reply:
            "You don't have any saved leftovers recorded in your kitchen right now. You can log cooked portions via the 'Add Leftover' action to keep track of their freshness!",
          suggested_actions: ['Add Leftover', 'View Inventory'],
          provider_used: 'Smart Kitchen AI Grounded Engine',
        };
      }

      const loLines: string[] = [];
      const refItems: string[] = [];
      for (const lo of activeLeftovers) {
        const daysLeft = diffCalendarDays(String(lo.use_before_date));
        loLines.push(
          `• **${lo.name}** (${lo.quantity} ${lo.unit}) — 🍛 Use within ${Math.max(0, daysLeft)} day${daysLeft !== 1 ? 's' : ''} (${lo.storage_location})`
        );
        refItems.push(lo.name);
      }

      return {
        reply: `Here are your active cooked leftovers:\n\n${loLines.join('\n')}\n\n💡 Consider reheating these before starting fresh cooking to save time and prevent waste.`,
        suggested_actions: ['Mark leftover as eaten', 'View leftover recipes'],
        referenced_items: refItems,
        provider_used: 'Smart Kitchen AI Grounded Engine',
      };
    }

    // Case 4: Waste / Analytics
    if (['waste', 'wasting', 'lost', 'throw away', 'analytics', 'money'].some((w) => lowerMsg.includes(w))) {
      const histRes = await db.query<ConsumptionHistoryRow>(
        'SELECT action FROM public.consumption_history WHERE user_id = $1',
        [user.id]
      );
      const wastedCount = histRes.rows.filter(
        (h) => h.action === 'expired' || h.action === 'wasted'
      ).length;
      const consumedCount = histRes.rows.filter((h) => h.action === 'consumed').length;

      return {
        reply:
          `📊 **Kitchen Waste Summary:**\n` +
          `• You have successfully consumed **${consumedCount}** items.\n` +
          `• Recorded waste events: **${wastedCount}** items.\n\n` +
          `Top tip: Prioritize items with orange 🟠 or red 🔴 badges on your dashboard to keep your waste rate under 5%!`,
        suggested_actions: ['View full analytics', 'Check expiring items'],
        provider_used: 'Smart Kitchen AI Grounded Engine',
      };
    }

    // Default contextual response
    const itemsSummary = activeItems
      .slice(0, 6)
      .map((it) => it.food_name)
      .join(', ');
    return {
      reply:
        `Hello! I am your **Smart Kitchen Assistant** 🍳\n\n` +
        `I have direct access to your **${activeItems.length} inventory items** (including ${itemsSummary || 'your pantry items'}) and **${activeLeftovers.length} leftovers**.\n\n` +
        `Ask me anything like:\n` +
        `• *'What can I cook with my chicken and tomatoes?'*\n` +
        `• *'What is expiring soon in my fridge?'*\n` +
        `• *'What leftovers should I eat today?'*`,
      suggested_actions: ['What can I cook today?', 'What is expiring soon?', 'Check my leftovers'],
      referenced_items: activeItems.slice(0, 4).map((it) => it.food_name),
      provider_used: 'Smart Kitchen AI Grounded Engine',
    };
  });

  return c.json(responsePayload);
});
