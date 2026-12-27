import { z } from "zod";
import { StoreScopeSchema } from "./location";

export const SourceTypeSchema = z.enum([
  "fixture",
  "official_feed",
  "flyer_ocr",
  "web_catalog",
  "receipt_verified",
]);
export type SourceType = z.infer<typeof SourceTypeSchema>;

export const PromoTypeSchema = z.enum([
  "none",
  "flyer_discount",
  "loyalty_card",
  "multi_buy",
  "clearance",
  "weekend_special",
]);
export type PromoType = z.infer<typeof PromoTypeSchema>;

export const VerificationStatusSchema = z.enum([
  "fixture_seed",
  "unverified",
  "flyer_matched",
  "store_verified",
  "disputed",
]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

const IsoDatetimeSchema = z.string().datetime({ offset: true });

const SourceUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.startsWith("https://") ||
      value.startsWith("http://") ||
      value.startsWith("fixture://"),
    {
      message: "source_url must start with https://, http://, or fixture://",
    }
  );

export const OfferProvenanceSchema = z
  .object({
    city: z.string().min(1),
    county: z.string().min(1),
    county_code: z.string().min(2),
    store_scope: StoreScopeSchema,
    source_type: SourceTypeSchema,
    source_url: SourceUrlSchema,
    fetched_at: IsoDatetimeSchema,
    valid_from: IsoDatetimeSchema,
    valid_to: IsoDatetimeSchema,
    last_verified_at: IsoDatetimeSchema.nullable().default(null),
    verification_status: VerificationStatusSchema,
    promo_type: PromoTypeSchema,
    confidence_score: z.number().min(0).max(1),
  })
  .superRefine((data, ctx) => {
    if (Date.parse(data.valid_to) < Date.parse(data.valid_from)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["valid_to"],
        message: "valid_to must be greater than or equal to valid_from",
      });
    }
  });

export type OfferProvenance = z.infer<typeof OfferProvenanceSchema>;
