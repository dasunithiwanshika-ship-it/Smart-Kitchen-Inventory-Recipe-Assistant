import { calculateDaysUntilExpiry } from '../expiry';
import type { InventoryItemOut, LeftoverRow, RecipeIngredientRow } from '../types';

export interface RecipeScoreResult {
  match_percentage: number;
  matched_ingredients: string[];
  missing_ingredients: string[];
  expiring_ingredients_used: string[];
  leftovers_used: string[];
  recommendation_score: number;
  recommendation_reason: string;
}

export function evaluateRecipe(
  ingredients: RecipeIngredientRow[],
  inventoryItems: InventoryItemOut[],
  leftovers: LeftoverRow[]
): RecipeScoreResult {
  const invMap = new Map<string, { daysLeft: number; item: InventoryItemOut }>();
  for (const item of inventoryItems) {
    if (item.quantity <= 0) continue;
    const nameKey = item.food_name.trim().toLowerCase();
    const daysLeft = calculateDaysUntilExpiry(item.expiry_date) ?? 999;
    invMap.set(nameKey, { daysLeft, item });
  }

  const leftoverNames = leftovers
    .filter((l) => !l.is_consumed)
    .map((l) => l.name.trim().toLowerCase());

  const matchedIngredients: string[] = [];
  const missingIngredients: string[] = [];
  const expiringUsed: string[] = [];
  const leftoversUsed: string[] = [];

  let totalRequired = 0;
  let totalMatched = 0;
  let expiryScore = 0;

  for (const rIng of ingredients) {
    const ingName = rIng.ingredient_name.trim();
    const ingKey = ingName.toLowerCase();

    if (!rIng.is_optional) {
      totalRequired += 1;
    }

    let matched = false;
    for (const [userItemName, data] of invMap.entries()) {
      if (userItemName.includes(ingKey) || ingKey.includes(userItemName)) {
        matched = true;
        matchedIngredients.push(ingName);
        if (!rIng.is_optional) {
          totalMatched += 1;
        }
        const days = data.daysLeft;
        if (days <= 1) {
          expiryScore += 25.0;
          expiringUsed.push(`${ingName} (expires in ${Math.max(0, days)}d)`);
        } else if (days <= 3) {
          expiryScore += 15.0;
          expiringUsed.push(`${ingName} (expires in ${days}d)`);
        }
        break;
      }
    }

    if (!matched) {
      for (const loName of leftoverNames) {
        if (loName.includes(ingKey) || ingKey.includes(loName)) {
          matched = true;
          matchedIngredients.push(`${ingName} (from Leftover: ${loName})`);
          leftoversUsed.push(loName);
          if (!rIng.is_optional) {
            totalMatched += 1;
          }
          break;
        }
      }
    }

    if (!matched && !rIng.is_optional) {
      missingIngredients.push(ingName);
    }
  }

  const reqCount = Math.max(1, totalRequired);
  const matchPercentage = Math.round((totalMatched / reqCount) * 1000) / 10;
  const leftoverScore = leftoversUsed.length * 15.0;
  const missingPenalty = missingIngredients.length * 8.0;
  const rawScore = matchPercentage * 0.55 + expiryScore + leftoverScore - missingPenalty;
  const finalScore = Math.round(Math.min(100.0, Math.max(0.0, rawScore)) * 10) / 10;

  const reasons: string[] = [];
  if (expiringUsed.length > 0) {
    reasons.push(
      `Uses ${expiringUsed.length} ingredient${expiringUsed.length > 1 ? 's' : ''} approaching expiry: ${expiringUsed.join(', ')}.`
    );
  }
  if (leftoversUsed.length > 0) {
    reasons.push(`Great way to repurpose leftovers: ${leftoversUsed.join(', ')}.`);
  }
  if (matchPercentage >= 90.0) {
    reasons.push('You already have almost all the required ingredients!');
  } else if (matchPercentage >= 60.0) {
    reasons.push(`You have ${Math.trunc(matchPercentage)}% of ingredients on hand.`);
  } else if (reasons.length === 0) {
    reasons.push(
      `Requires ${missingIngredients.length} additional ingredient${missingIngredients.length !== 1 ? 's' : ''}.`
    );
  }

  return {
    match_percentage: matchPercentage,
    matched_ingredients: matchedIngredients,
    missing_ingredients: missingIngredients,
    expiring_ingredients_used: expiringUsed,
    leftovers_used: leftoversUsed,
    recommendation_score: finalScore,
    recommendation_reason: reasons.join(' '),
  };
}
