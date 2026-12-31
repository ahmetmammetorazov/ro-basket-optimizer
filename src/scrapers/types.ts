import { z } from "zod";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";

export const ScraperRetailerSchema = z.enum(["kaufland", "lidl", "carrefour"]);
export type ScraperRetailer = z.infer<typeof ScraperRetailerSchema>;

export const ScraperSourceTypeSchema = z.enum([
  "web_api",
  "web_dom",
  "pdf_ocr_fallback",
]);
export type ScraperSourceType = z.infer<typeof ScraperSourceTypeSchema>;

export const UnitBasisSchema = z.enum([
  "piece",
  "kg",
  "100g",
  "l",
  "100ml",
  "set",
]);
export type UnitBasis = z.infer<typeof UnitBasisSchema>;

export const LoyaltyTierSchema = z.enum([
  "standard",
  "lidl_plus",
  "kaufland_card",
  "carrefour_app",
  "coupon",
  "bundle",
]);
export type LoyaltyTier = z.infer<typeof LoyaltyTierSchema>;

export const AvailabilityStatusSchema = z.enum([
  "available",
  "limited_stock",
  "unavailable_logistics",
]);
export type AvailabilityStatus = z.infer<typeof AvailabilityStatusSchema>;

export const IsoDateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be ISO YYYY-MM-DD");

const NullableUrlSchema = z
  .string()
  .url()
  .nullable()
  .default(null);

export const NormalizedOfferSchema = z
  .object({
    retailer: ScraperRetailerSchema,
    store_location: z.string().min(1).default(DEFAULT_LOCATION_SCOPE.city),
    source_type: ScraperSourceTypeSchema,
    external_id: z.string().min(1).nullable().default(null),
    product_name: z.string().min(1),
    brand: z.string().min(1).nullable().default(null),
    category: z.string().min(1).nullable().default(null),
    pack_size_raw: z.string().default(""),
    unit_basis: UnitBasisSchema,
    active_price_ron: z.number().positive().finite(),
    regular_price_ron: z.number().positive().finite().nullable().default(null),
    discount_pct: z.number().min(0).max(100).nullable().default(null),
    unit_price_ron: z.number().positive().finite().nullable().default(null),
    unit_price_text: z.string().nullable().default(null),
    loyalty_tier: LoyaltyTierSchema.default("standard"),
    sgr_deposit_applies: z.boolean().default(false),
    sgr_deposit_ron: z.number().nonnegative().finite().nullable().default(null),
    valid_from: IsoDateOnlySchema.nullable().default(null),
    valid_to: IsoDateOnlySchema.nullable().default(null),
    availability_status: AvailabilityStatusSchema.default("available"),
    image_url: NullableUrlSchema,
    source_url: z.string().min(1),
    scraped_at: z.string().datetime({ offset: true }),
  })
  .superRefine((offer, ctx) => {
    if (
      offer.regular_price_ron !== null &&
      Math.round(offer.active_price_ron * 100) >
        Math.round(offer.regular_price_ron * 100)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["active_price_ron"],
        message: "active_price_ron cannot exceed regular_price_ron",
      });
    }

    if (
      offer.valid_from !== null &&
      offer.valid_to !== null &&
      offer.valid_to < offer.valid_from
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["valid_to"],
        message: "valid_to cannot precede valid_from",
      });
    }

    if (offer.sgr_deposit_applies && offer.sgr_deposit_ron === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sgr_deposit_ron"],
        message: "sgr_deposit_ron must be set when sgr_deposit_applies is true",
      });
    }
  });

export type NormalizedOffer = z.infer<typeof NormalizedOfferSchema>;

/**
 * Raw pre-validation candidate produced by an adapter's parse() step before
 * running through normalizer + validator (allows catching bad prices/units
 * gracefully into quarantine logs instead of crashing the pipeline).
 */
export interface RawOfferCandidateInput {
  retailer: ScraperRetailer;
  store_location?: string;
  source_type: ScraperSourceType;
  external_id?: string | null;
  product_name: string;
  brand?: string | null;
  category?: string | null;
  pack_size_raw?: string | null;
  unit_basis?: UnitBasis;
  active_price_ron: number | string | null;
  regular_price_ron?: number | string | null;
  discount_pct?: number | string | null;
  unit_price_ron?: number | string | null;
  unit_price_text?: string | null;
  loyalty_tier?: LoyaltyTier;
  loyalty_text?: string | null;
  sgr_deposit_applies?: boolean;
  sgr_deposit_ron?: number | null;
  valid_from?: string | null;
  valid_to?: string | null;
  raw_validity_text?: string | null;
  availability_status?: AvailabilityStatus;
  image_url?: string | null;
  source_url: string;
  scraped_at?: string;
}

export type ScraperSyncMode = "full" | "delta";

export interface ScraperRunContext {
  storeLocation: string;
  syncMode?: ScraperSyncMode;
  pdfPath?: string;
  searchQueries?: string[];
  now?: Date;
  headless?: boolean;
  catalogValidFrom?: string;
  catalogValidTo?: string;
  chunkSizePages?: number;
}

export interface RawScrapedBatch {
  retailer: ScraperRetailer;
  storeLocation: string;
  sourceType: ScraperSourceType;
  sourceUrl: string;
  scrapedAt: string;
  payload: unknown;
  warnings: string[];
  blockedByBotProtection?: boolean;
  catalogValidFrom?: string | null;
  catalogValidTo?: string | null;
}

export interface RetailerScraperAdapter {
  readonly retailer: ScraperRetailer;
  fetchRaw(context: ScraperRunContext): Promise<RawScrapedBatch>;
  parse(
    raw: RawScrapedBatch,
    context: ScraperRunContext
  ): Promise<RawOfferCandidateInput[]> | RawOfferCandidateInput[];
}
