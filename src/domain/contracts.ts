import { z } from "zod";
import { LocationScopeSchema, RetailerSlugSchema, StoreScopeSchema } from "./location";
import {
  OfferProvenanceSchema,
  PromoTypeSchema,
  SourceTypeSchema,
} from "./provenance";

export const MeasurementUnitSchema = z.enum([
  "kg",
  "g",
  "l",
  "ml",
  "buc",
  "pack",
]);
export type MeasurementUnit = z.infer<typeof MeasurementUnitSchema>;

export const NormalizedUnitSchema = z.enum(["kg", "l", "buc"]);
export type NormalizedUnit = z.infer<typeof NormalizedUnitSchema>;

export const UnitDimensionSchema = z.enum(["mass", "volume", "count"]);
export type UnitDimension = z.infer<typeof UnitDimensionSchema>;

export const ProcessingStateSchema = z.enum([
  "fresh_raw",
  "frozen",
  "cooked_deli",
  "canned",
  "dried",
  "dairy_liquid",
  "dairy_cultured",
  "dairy_solid",
  "bakery",
  "pantry",
  "beverage",
  "personal_care",
  "household",
]);
export type ProcessingState = z.infer<typeof ProcessingStateSchema>;

export const PricingModeSchema = z.enum(["fixed_pack", "per_kg_variable"]);
export type PricingMode = z.infer<typeof PricingModeSchema>;

export const InStockStatusSchema = z.enum([
  "in_stock",
  "low_stock",
  "out_of_stock",
  "unknown",
]);
export type InStockStatus = z.infer<typeof InStockStatusSchema>;

const PositiveMoneySchema = z.number().positive().finite();
const NonNegativeMoneySchema = z.number().min(0).finite();
const IsoDatetimeSchema = z.string().datetime({ offset: true });

function roundToBani(value: number): number {
  return Math.round(value * 100);
}

export const RawOfferSchema = z
  .object({
    external_id: z.string().min(1),
    retailer_slug: RetailerSlugSchema,
    store_branch_id: z.string().min(1).nullable().default(null),
    raw_title: z.string().min(1),
    raw_brand: z.string().min(1).nullable().default(null),
    category_hint: z.string().min(1).nullable().default(null),
    canonical_product_slug: z.string().min(1).nullable().default(null),
    concept_id: z.string().min(1).nullable().optional(),
    processing_state: ProcessingStateSchema.nullable().optional(),
    pricing_mode: PricingModeSchema,
    pack_size_value: z.number().positive().finite(),
    pack_size_unit: MeasurementUnitSchema,
    currency: z.literal("RON"),
    regular_price_ron: PositiveMoneySchema,
    promo_price_ron: PositiveMoneySchema.nullable().default(null),
    effective_price_ron: PositiveMoneySchema,
    normalized_unit_price_ron: PositiveMoneySchema.nullable().default(null),
    normalized_unit: NormalizedUnitSchema.nullable().default(null),
    loyalty_required: z.boolean().default(false),
    loyalty_program: z.string().min(1).nullable().default(null),
    min_quantity: z.number().int().min(1).default(1),
    bundle_rule: z.string().min(1).nullable().default(null),
    in_stock_status: InStockStatusSchema.default("unknown"),
    provenance: OfferProvenanceSchema,
  })
  .superRefine((offer, ctx) => {
    if (offer.promo_price_ron !== null) {
      if (roundToBani(offer.promo_price_ron) > roundToBani(offer.regular_price_ron)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["promo_price_ron"],
          message: "promo_price_ron cannot exceed regular_price_ron",
        });
      }
      if (roundToBani(offer.effective_price_ron) !== roundToBani(offer.promo_price_ron)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["effective_price_ron"],
          message:
            "effective_price_ron must equal promo_price_ron when a promo price is present",
        });
      }
    } else if (
      roundToBani(offer.effective_price_ron) !== roundToBani(offer.regular_price_ron)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["effective_price_ron"],
        message:
          "effective_price_ron must equal regular_price_ron when promo_price_ron is null",
      });
    }

    if (offer.loyalty_required && !offer.loyalty_program) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["loyalty_program"],
        message: "loyalty_program is required when loyalty_required is true",
      });
    }

    if (offer.provenance.promo_type === "loyalty_card" && !offer.loyalty_required) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["loyalty_required"],
        message: 'loyalty_required must be true when promo_type is "loyalty_card"',
      });
    }

    if (
      offer.provenance.store_scope === "branch_verified" &&
      !offer.store_branch_id
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["store_branch_id"],
        message:
          'store_branch_id is required when provenance.store_scope is "branch_verified"',
      });
    }

    const hasUnitPrice = offer.normalized_unit_price_ron !== null;
    const hasUnit = offer.normalized_unit !== null;
    if (hasUnitPrice !== hasUnit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["normalized_unit_price_ron"],
        message:
          "normalized_unit_price_ron and normalized_unit must either both be set or both be null",
      });
    }
  });

export type RawOffer = z.infer<typeof RawOfferSchema>;

export const CanonicalProductSchema = z
  .object({
    id: z.string().min(1),
    slug: z.string().min(2),
    name_ro: z.string().min(1),
    name_en: z.string().min(1),
    brand: z.string().min(1).nullable().default(null),
    is_store_brand: z.boolean().default(false),
    store_brand_retailer: RetailerSlugSchema.nullable().default(null),
    category: z.string().min(1),
    subcategory: z.string().min(1).nullable().default(null),
    base_unit: NormalizedUnitSchema,
    standard_pack_size: z.number().positive().finite(),
    standard_pack_unit: MeasurementUnitSchema,
    attributes: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .default({}),
    aliases: z.array(z.string().min(1)).default([]),
  })
  .superRefine((product, ctx) => {
    if (product.is_store_brand && !product.store_brand_retailer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["store_brand_retailer"],
        message: "store_brand_retailer is required when is_store_brand is true",
      });
    }
  });

export type CanonicalProduct = z.infer<typeof CanonicalProductSchema>;

export const ClarificationChipSchema = z.object({
  label: z.string().min(1),
  suggested_query: z.string().min(1),
  canonical_category: z.string().min(1).nullable().default(null),
  canonical_product_slug: z.string().min(1).nullable().default(null),
});
export type ClarificationChip = z.infer<typeof ClarificationChipSchema>;

export const ParsedListItemSchema = z
  .object({
    id: z.string().min(1),
    raw_text: z.string().min(1),
    normalized_query: z.string().min(1),
    quantity: z.number().positive().finite(),
    unit: MeasurementUnitSchema,
    quantity_explicit: z.boolean().default(true),
    canonical_category: z.string().min(1).nullable().default(null),
    concept_id: z.string().min(1).nullable().optional(),
    processing_state: ProcessingStateSchema.nullable().optional(),
    brand_preference: z.string().min(1).nullable().default(null),
    cut_or_variant: z.string().min(1).nullable().default(null),
    allow_store_brand_equivalent: z.boolean().default(true),
    is_ambiguous: z.boolean().default(false),
    ambiguity_reason: z.string().min(1).nullable().default(null),
    clarification_chips: z.array(ClarificationChipSchema).default([]),
    confidence_score: z.number().min(0).max(1),
  })
  .superRefine((item, ctx) => {
    if (item.is_ambiguous) {
      if (!item.ambiguity_reason) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["ambiguity_reason"],
          message: "ambiguity_reason is required when is_ambiguous is true",
        });
      }
      if (item.clarification_chips.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["clarification_chips"],
          message:
            "At least one clarification chip is required when is_ambiguous is true",
        });
      }
    }
  });

export type ParsedListItem = z.infer<typeof ParsedListItemSchema>;

export const OptimizationWarningSchema = z.object({
  code: z.enum([
    "stale_offer",
    "expiring_soon",
    "low_confidence",
    "loyalty_required",
    "unverified_branch_scope",
    "partial_match",
    "substitute_used",
    "fixture_data_notice",
  ]),
  severity: z.enum(["info", "warning", "critical"]),
  message: z.string().min(1),
  item_id: z.string().min(1).nullable().default(null),
  retailer_slug: RetailerSlugSchema.nullable().default(null),
  offer_external_id: z.string().min(1).nullable().default(null),
});
export type OptimizationWarning = z.infer<typeof OptimizationWarningSchema>;

export const MatchedBasketLineSchema = z.object({
  requested_item_id: z.string().min(1),
  raw_text: z.string().min(1),
  canonical_product_slug: z.string().min(1),
  canonical_product_name: z.string().min(1),
  retailer_slug: RetailerSlugSchema,
  store_branch_id: z.string().min(1).nullable().default(null),
  offer_external_id: z.string().min(1),
  matched_title: z.string().min(1),
  match_type: z.enum([
    "exact",
    "store_brand_equivalent",
    "category_best_value",
  ]),
  requested_quantity: z.number().positive().finite(),
  requested_unit: MeasurementUnitSchema,
  packs_to_buy: z.number().positive().finite(),
  fulfilled_quantity: z.number().positive().finite(),
  fulfilled_unit: MeasurementUnitSchema,
  unit_price_ron: PositiveMoneySchema,
  normalized_unit_price_ron: PositiveMoneySchema,
  normalized_unit: NormalizedUnitSchema,
  line_total_ron: PositiveMoneySchema,
  regular_line_total_ron: PositiveMoneySchema,
  line_savings_ron: NonNegativeMoneySchema,
  loyalty_required: z.boolean(),
  loyalty_program: z.string().min(1).nullable().default(null),
  promo_type: PromoTypeSchema,
  store_scope: StoreScopeSchema,
  source_type: SourceTypeSchema,
  fetched_at: IsoDatetimeSchema,
  valid_to: IsoDatetimeSchema,
  confidence_score: z.number().min(0).max(1),
});
export type MatchedBasketLine = z.infer<typeof MatchedBasketLineSchema>;

export const SingleStoreOptionSchema = z.object({
  retailer_slug: RetailerSlugSchema,
  retailer_name: z.string().min(1),
  store_branch_id: z.string().min(1).nullable().default(null),
  store_branch_name: z.string().min(1).nullable().default(null),
  total_ron: NonNegativeMoneySchema,
  regular_total_ron: NonNegativeMoneySchema,
  promo_savings_ron: NonNegativeMoneySchema,
  matched_items_count: z.number().int().min(0),
  missing_item_ids: z.array(z.string().min(1)),
  coverage_ratio: z.number().min(0).max(1),
  lines: z.array(MatchedBasketLineSchema),
  latest_fetched_at: IsoDatetimeSchema.nullable().default(null),
  oldest_fetched_at: IsoDatetimeSchema.nullable().default(null),
});
export type SingleStoreOption = z.infer<typeof SingleStoreOptionSchema>;

export const SplitRetailerBucketSchema = z.object({
  retailer_slug: RetailerSlugSchema,
  retailer_name: z.string().min(1),
  subtotal_ron: NonNegativeMoneySchema,
  item_count: z.number().int().min(1),
  lines: z.array(MatchedBasketLineSchema),
});
export type SplitRetailerBucket = z.infer<typeof SplitRetailerBucketSchema>;

export const SplitBasketOptionSchema = z.object({
  total_ron: NonNegativeMoneySchema,
  regular_total_ron: NonNegativeMoneySchema,
  promo_savings_ron: NonNegativeMoneySchema,
  retailer_count: z.number().int().min(0),
  retailers_used: z.array(RetailerSlugSchema),
  matched_items_count: z.number().int().min(0),
  missing_item_ids: z.array(z.string().min(1)),
  coverage_ratio: z.number().min(0).max(1),
  by_retailer: z.array(SplitRetailerBucketSchema),
  latest_fetched_at: IsoDatetimeSchema.nullable().default(null),
  oldest_fetched_at: IsoDatetimeSchema.nullable().default(null),
});
export type SplitBasketOption = z.infer<typeof SplitBasketOptionSchema>;

export const ItemStoreComparisonSchema = z.object({
  requested_item_id: z.string().min(1),
  raw_text: z.string().min(1),
  normalized_query: z.string().min(1),
  requested_quantity: z.number().positive().finite(),
  requested_unit: MeasurementUnitSchema,
  cheapest_by_retailer: z.array(MatchedBasketLineSchema),
  cheapest_retailer_slug: RetailerSlugSchema.nullable(),
  comparable_store_count: z.number().int().min(0),
  has_cross_store_equivalent: z.boolean(),
});
export type ItemStoreComparison = z.infer<typeof ItemStoreComparisonSchema>;

export const TripRecommendationSchema = z.object({
  recommended_mode: z.enum(["single", "two", "three"]),
  retailer_slugs: z.array(RetailerSlugSchema),
  retailer_names: z.array(z.string().min(1)),
  total_ron: NonNegativeMoneySchema,
  savings_vs_single_ron: NonNegativeMoneySchema,
  min_savings_per_extra_stop_ron: NonNegativeMoneySchema,
  effective_threshold_per_extra_stop_ron: NonNegativeMoneySchema,
  total_distance_km: z.number().min(0).finite().nullable().default(null),
  same_retail_park: z.boolean().default(false),
  retail_park_label: z.string().min(1).nullable().default(null),
  reason: z.string().min(1),
});
export type TripRecommendation = z.infer<typeof TripRecommendationSchema>;

export const BasketOptimizationResultSchema = z.object({
  location: LocationScopeSchema,
  currency: z.literal("RON"),
  data_source_mode: z.enum(["fixture", "hybrid", "live"]),
  requested_items: z.array(ParsedListItemSchema),
  single_store_rankings: z.array(SingleStoreOptionSchema),
  best_single_store: SingleStoreOptionSchema.nullable(),
  best_two_store_basket: SplitBasketOptionSchema.nullable().default(null),
  best_three_store_basket: SplitBasketOptionSchema.nullable().default(null),
  best_split_basket: SplitBasketOptionSchema.nullable(),
  item_store_comparisons: z.array(ItemStoreComparisonSchema).default([]),
  trip_recommendation: TripRecommendationSchema.nullable().optional(),
  savings_delta_ron: NonNegativeMoneySchema,
  savings_percent: z.number().min(0).max(100),
  unmatched_item_ids: z.array(z.string().min(1)),
  warnings: z.array(OptimizationWarningSchema),
  computed_at: IsoDatetimeSchema,
});
export type BasketOptimizationResult = z.infer<
  typeof BasketOptimizationResultSchema
>;
