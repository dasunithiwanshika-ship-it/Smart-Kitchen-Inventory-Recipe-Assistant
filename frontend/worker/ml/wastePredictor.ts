import type { ConsumptionHistoryRow, InventoryItemOut } from '../types';

const MIN_REQUIRED_DATA_POINTS = 3;

export interface WasteRiskPredictionItem {
  food_name: string;
  category_name: string;
  risk_level: 'Low' | 'Moderate' | 'High';
  confidence_score: number;
  predicted_waste_probability: number;
  recommendation: string;
  has_sufficient_data: boolean;
  data_points_count: number;
}

export interface WasteRiskPredictionOut {
  items: WasteRiskPredictionItem[];
  model_version: string;
  overall_kitchen_risk: string;
}

export function predictUserWasteRisks(
  activeItems: InventoryItemOut[],
  historyRecords: ConsumptionHistoryRow[]
): WasteRiskPredictionOut {
  const foodStats = new Map<
    string,
    {
      totalEntries: number;
      wastedEntries: number;
      consumedEntries: number;
    }
  >();

  for (const h of historyRecords) {
    const key = h.food_name.trim().toLowerCase();
    const cur = foodStats.get(key) ?? {
      totalEntries: 0,
      wastedEntries: 0,
      consumedEntries: 0,
    };
    cur.totalEntries += 1;
    if (h.action === 'expired' || h.action === 'wasted') {
      cur.wastedEntries += 1;
    } else if (h.action === 'consumed') {
      cur.consumedEntries += 1;
    }
    foodStats.set(key, cur);
  }

  const predictions: WasteRiskPredictionItem[] = [];
  let highRiskCount = 0;

  for (const item of activeItems) {
    const key = item.food_name.trim().toLowerCase();
    const catName = item.category?.name ?? 'Uncategorized';
    const stats = foodStats.get(key);

    if (!stats || stats.totalEntries < MIN_REQUIRED_DATA_POINTS) {
      predictions.push({
        food_name: item.food_name,
        category_name: catName,
        risk_level:
          item.status === 'Critical' || item.status === 'Expiring Soon' ? 'Moderate' : 'Low',
        confidence_score: 0.2,
        predicted_waste_probability: item.status === 'Expiring Soon' ? 0.25 : 0.1,
        recommendation:
          'Insufficient historical consumption logs. Continue logging meals to generate personalized ML waste predictions.',
        has_sufficient_data: false,
        data_points_count: stats?.totalEntries ?? 0,
      });
    } else {
      const totalEvents = stats.totalEntries;
      const wasteEvents = stats.wastedEntries;
      const historicalWasteRate = wasteEvents / totalEvents;

      let urgencyFactor = 0.0;
      if (item.status === 'Critical') urgencyFactor = 0.4;
      else if (item.status === 'Expiring Soon') urgencyFactor = 0.25;

      const wasteProb = Math.min(0.95, Math.round((historicalWasteRate * 0.7 + urgencyFactor) * 100) / 100);
      const confidence = Math.min(0.95, Math.round((0.5 + totalEvents * 0.08) * 100) / 100);

      let riskLevel: 'Low' | 'Moderate' | 'High';
      let recommendation: string;
      if (wasteProb >= 0.6) {
        riskLevel = 'High';
        highRiskCount += 1;
        recommendation = `High historical waste risk (${Math.trunc(historicalWasteRate * 100)}%). Prioritize in a recipe today or consider freezing.`;
      } else if (wasteProb >= 0.35) {
        riskLevel = 'Moderate';
        recommendation =
          'Moderate waste pattern. Consider preparing smaller portion sizes or batch cooking.';
      } else {
        riskLevel = 'Low';
        recommendation =
          'Healthy consumption pattern. You consistently consume this item before it spoils.';
      }

      predictions.push({
        food_name: item.food_name,
        category_name: catName,
        risk_level: riskLevel,
        confidence_score: confidence,
        predicted_waste_probability: wasteProb,
        recommendation,
        has_sufficient_data: true,
        data_points_count: totalEvents,
      });
    }
  }

  let overallRisk = 'Low';
  if (highRiskCount >= 2) overallRisk = 'High';
  else if (highRiskCount === 1) overallRisk = 'Moderate';

  return {
    items: predictions,
    model_version: 'SmartKitchen-WasteRisk-v1.0',
    overall_kitchen_risk: overallRisk,
  };
}
