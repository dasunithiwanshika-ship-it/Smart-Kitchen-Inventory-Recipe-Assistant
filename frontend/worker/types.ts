export interface WorkerEnv extends Env {
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
  JWT_SECRET: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
}

export interface UserRow {
  id: number;
  email: string;
  hashed_password: string;
  full_name: string;
  is_active: boolean;
  notifications_enabled: boolean;
  notification_days_before_expiry: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface UserOut {
  id: number;
  email: string;
  full_name: string;
  is_active: boolean;
  notifications_enabled: boolean;
  notification_days_before_expiry: number;
  created_at: string;
}

export interface CategoryOut {
  id: number;
  name: string;
  icon: string | null;
  description: string | null;
}

export interface StorageLocationOut {
  id: number;
  name: string;
  icon: string | null;
  temperature_type: string | null;
}

export interface InventoryItemRow {
  id: number;
  user_id: number;
  food_name: string;
  category_id: number | null;
  food_item_id: number | null;
  barcode: string | null;
  quantity: number;
  unit: string;
  storage_location: string;
  purchase_date: string;
  expiry_date: string | null;
  image_url: string | null;
  is_leftover: boolean;
  notes: string | null;
  status: string;
  created_at: Date | string;
  updated_at: Date | string;
  cat_id?: number | null;
  cat_name?: string | null;
  cat_icon?: string | null;
  cat_description?: string | null;
}

export interface InventoryItemOut {
  id: number;
  user_id: number;
  food_name: string;
  category_id: number | null;
  barcode: string | null;
  quantity: number;
  unit: string;
  storage_location: string;
  purchase_date: string;
  expiry_date: string | null;
  image_url: string | null;
  is_leftover: boolean;
  notes: string | null;
  status: string;
  days_until_expiry: number | null;
  created_at: string;
  updated_at: string;
  category: CategoryOut | null;
}

export interface LeftoverRow {
  id: number;
  user_id: number;
  inventory_item_id: number | null;
  name: string;
  quantity: number;
  unit: string;
  prepared_date: string;
  use_before_date: string;
  storage_location: string;
  notes: string | null;
  is_consumed: boolean;
  created_at: Date | string;
}

export interface LeftoverOut {
  id: number;
  user_id: number;
  inventory_item_id: number | null;
  name: string;
  quantity: number;
  unit: string;
  prepared_date: string;
  use_before_date: string;
  storage_location: string;
  notes: string | null;
  is_consumed: boolean;
  days_remaining: number;
  created_at: string;
}

export interface RecipeRow {
  id: number;
  title: string;
  description: string | null;
  cuisine: string | null;
  prep_time_minutes: number;
  cook_time_minutes: number;
  difficulty: string;
  instructions: string[];
  image_url: string | null;
  calories: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  servings: number;
  is_system: boolean;
  created_by_user_id: number | null;
  created_at: Date | string;
}

export interface RecipeIngredientRow {
  id: number;
  recipe_id: number;
  food_item_id: number | null;
  ingredient_name: string;
  quantity: number | null;
  unit: string | null;
  is_optional: boolean;
  category_hint: string | null;
}

export interface RecipeIngredientOut {
  id: number;
  ingredient_name: string;
  quantity: number | null;
  unit: string | null;
  is_optional: boolean;
  is_available: boolean;
  is_expiring_soon: boolean;
}

export interface RecipeOut {
  id: number;
  title: string;
  description: string | null;
  cuisine: string | null;
  prep_time_minutes: number;
  cook_time_minutes: number;
  difficulty: string;
  instructions: string[];
  image_url: string | null;
  calories: number | null;
  protein_g: number | null;
  carbs_g: number | null;
  fat_g: number | null;
  servings: number;
  ingredients: RecipeIngredientOut[];
}

export interface RecipeRecommendationOut extends RecipeOut {
  match_percentage: number;
  matched_ingredients: string[];
  missing_ingredients: string[];
  expiring_ingredients_used: string[];
  leftovers_used: string[];
  recommendation_score: number;
  recommendation_reason: string;
}

export interface ConsumptionHistoryRow {
  id: number;
  user_id: number;
  food_name: string;
  category_name: string | null;
  quantity: number;
  unit: string;
  action: string;
  waste_reason: string | null;
  recorded_at: Date | string;
}

export type AppVariables = {
  user: UserRow;
};
