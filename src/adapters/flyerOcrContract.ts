import { z } from "zod";
import {
  LocationScopeSchema,
  MeasurementUnitSchema,
  PricingModeSchema,
  PromoTypeSchema,
  RawOfferSchema,
  RetailerSlugSchema,
  StoreScopeSchema,
  type LocationScope,
  type RawOffer,
  type RetailerSlug,
} from "@/domain";
import { normalizeOfferUnitPrice } from "./unitPrice";

const IsoDatetimeSchema = z.string().datetime({ offset: true });

export const OcrBoundingBoxSchema = z.object({
  page: z.number().int().min(1),
  x: z.number().min(0),
  y: z.number().min(0),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type OcrBoundingBox = z.infer<typeof OcrBoundingBoxSchema>;

export const FlyerDocumentMetadataSchema = z
  .object({
    flyer_id: z.string().min(1),
    retailer_slug: RetailerSlugSchema,
    location: LocationScopeSchema,
    store_branch_ids: z.array(z.string().min(1)).default([]),
    store_scope: StoreScopeSchema,
    source_url: z
      .string()
      .min(1)
      .refine(
        (v) =>
          v.startsWith("https://") ||
          v.startsWith("http://") ||
          v.startsWith("fixture://"),
        { message: "source_url must start with https://, http://, or fixture://" }
      ),
    fetched_at: IsoDatetimeSchema,
    valid_from: IsoDatetimeSchema,
    valid_to: IsoDatetimeSchema,
    page_count: z.number().int().min(1),
    document_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/i, "document_sha256 must be a 64-char hex SHA-256"),
  })
  .superRefine((doc, ctx) => {
    if (Date.parse(doc.valid_to) < Date.parse(doc.valid_from)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["valid_to"],
        message: "valid_to must be greater than or equal to valid_from",
      });
    }
  });
export type FlyerDocumentMetadata = z.infer<typeof FlyerDocumentMetadataSchema>;

export const FlyerOcrCandidateSchema = z.object({
  candidate_id: z.string().min(1),
  raw_title: z.string().min(1),
  raw_brand: z.string().min(1).nullable().default(null),
  category_hint: z.string().min(1).nullable().default(null),
  canonical_product_slug: z.string().min(1).nullable().default(null),
  raw_price_text: z.string().min(1),
  pricing_mode: PricingModeSchema.default("fixed_pack"),
  pack_size_value: z.number().positive().finite().nullable().default(null),
  pack_size_unit: MeasurementUnitSchema.nullable().default(null),
  regular_price_ron: z.number().positive().finite().nullable().default(null),
  promo_price_ron: z.number().positive().finite().nullable().default(null),
  loyalty_required: z.boolean().default(false),
  loyalty_program: z.string().min(1).nullable().default(null),
  min_quantity: z.number().int().min(1).default(1),
  bundle_rule: z.string().min(1).nullable().default(null),
  promo_type: PromoTypeSchema.default("flyer_discount"),
  ocr_confidence: z.number().min(0).max(1),
  bbox: OcrBoundingBoxSchema,
  extraction_notes: z.string().nullable().default(null),
});
export type FlyerOcrCandidate = z.infer<typeof FlyerOcrCandidateSchema>;

export const FlyerOcrBatchSchema = z.object({
  document: FlyerDocumentMetadataSchema,
  extractor_version: z.string().min(1),
  candidates: z.array(FlyerOcrCandidateSchema),
});
export type FlyerOcrBatch = z.infer<typeof FlyerOcrBatchSchema>;

export interface QuarantinedOcrCandidate {
  candidate_id: string;
  raw_title: string;
  reason: string;
  ocr_confidence: number;
  bbox: OcrBoundingBox;
}

export interface FlyerIngestionOutcome {
  flyer_id: string;
  retailer_slug: RetailerSlug;
  accepted: RawOffer[];
  quarantined: QuarantinedOcrCandidate[];
}

export interface FlyerIngestionOptions {
  /** Minimum OCR confidence required to auto-accept an offer without review (default: 0.85). */
  minConfidence?: number;
}

/**
 * Converts a validated FlyerOcrBatch into normalized RawOffer records while
 * quarantining low-confidence, incomplete, or invariant-violating OCR tiles
 * so inaccurate prices never silently enter the live catalog.
 */
export function ingestFlyerOcrBatch(
  batchInput: unknown,
  options: FlyerIngestionOptions = {}
): FlyerIngestionOutcome {
  const batch = FlyerOcrBatchSchema.parse(batchInput);
  const minConfidence = options.minConfidence ?? 0.85;
  const { document } = batch;

  const accepted: RawOffer[] = [];
  const quarantined: QuarantinedOcrCandidate[] = [];

  for (const candidate of batch.candidates) {
    if (candidate.ocr_confidence < minConfidence) {
      quarantined.push({
        candidate_id: candidate.candidate_id,
        raw_title: candidate.raw_title,
        reason: `OCR confidence ${candidate.ocr_confidence.toFixed(2)} is below threshold ${minConfidence.toFixed(2)}`,
        ocr_confidence: candidate.ocr_confidence,
        bbox: candidate.bbox,
      });
      continue;
    }

    if (
      candidate.regular_price_ron === null ||
      candidate.pack_size_value === null ||
      candidate.pack_size_unit === null
    ) {
      quarantined.push({
        candidate_id: candidate.candidate_id,
        raw_title: candidate.raw_title,
        reason:
          "Missing required regular_price_ron, pack_size_value, or pack_size_unit from OCR extraction",
        ocr_confidence: candidate.ocr_confidence,
        bbox: candidate.bbox,
      });
      continue;
    }

    const effectivePriceRon =
      candidate.promo_price_ron ?? candidate.regular_price_ron;

    let normalized;
    try {
      normalized = normalizeOfferUnitPrice({
        effective_price_ron: effectivePriceRon,
        pack_size_value: candidate.pack_size_value,
        pack_size_unit: candidate.pack_size_unit,
        pricing_mode: candidate.pricing_mode,
      });
    } catch (err) {
      quarantined.push({
        candidate_id: candidate.candidate_id,
        raw_title: candidate.raw_title,
        reason:
          err instanceof Error ? err.message : "Unit-price normalization failed",
        ocr_confidence: candidate.ocr_confidence,
        bbox: candidate.bbox,
      });
      continue;
    }

    const singleBranchId =
      document.store_scope === "branch_verified" &&
      document.store_branch_ids.length === 1
        ? document.store_branch_ids[0]!
        : null;

    const validatedOffer = RawOfferSchema.safeParse({
      external_id: `${document.flyer_id}-${candidate.candidate_id}`,
      retailer_slug: document.retailer_slug,
      store_branch_id: singleBranchId,
      raw_title: candidate.raw_title,
      raw_brand: candidate.raw_brand,
      category_hint: candidate.category_hint,
      canonical_product_slug: candidate.canonical_product_slug,
      pricing_mode: candidate.pricing_mode,
      pack_size_value: candidate.pack_size_value,
      pack_size_unit: candidate.pack_size_unit,
      currency: "RON",
      regular_price_ron: candidate.regular_price_ron,
      promo_price_ron: candidate.promo_price_ron,
      effective_price_ron: effectivePriceRon,
      normalized_unit_price_ron: normalized.normalized_unit_price_ron,
      normalized_unit: normalized.normalized_unit,
      loyalty_required: candidate.loyalty_required,
      loyalty_program: candidate.loyalty_program,
      min_quantity: candidate.min_quantity,
      bundle_rule: candidate.bundle_rule,
      in_stock_status: "unknown",
      provenance: {
        city: document.location.city,
        county: document.location.county,
        county_code: document.location.county_code,
        store_scope: document.store_scope,
        source_type: "flyer_ocr",
        source_url: `${document.source_url}#page=${candidate.bbox.page}&tile=${candidate.candidate_id}`,
        fetched_at: document.fetched_at,
        valid_from: document.valid_from,
        valid_to: document.valid_to,
        last_verified_at: null,
        verification_status: "flyer_matched",
        promo_type: candidate.promo_type,
        confidence_score: candidate.ocr_confidence,
      },
    });

    if (!validatedOffer.success) {
      quarantined.push({
        candidate_id: candidate.candidate_id,
        raw_title: candidate.raw_title,
        reason: validatedOffer.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; "),
        ocr_confidence: candidate.ocr_confidence,
        bbox: candidate.bbox,
      });
      continue;
    }

    accepted.push(validatedOffer.data);
  }

  return {
    flyer_id: document.flyer_id,
    retailer_slug: document.retailer_slug,
    accepted,
    quarantined,
  };
}

export interface FlyerOcrSourceInput {
  retailerSlug: RetailerSlug;
  location: LocationScope;
  sourceUrl: string;
  documentBytes: Uint8Array;
  mimeType: "application/pdf" | "image/png" | "image/jpeg" | "image/webp";
}

/**
 * Plug-in interface for real PDF/image OCR extractors (e.g. vision model or
 * Document AI worker) that emit FlyerOcrBatch payloads without coupling to
 * the downstream catalog or basket optimizer.
 */
export interface FlyerOcrIngestor {
  readonly extractorVersion: string;
  extractFromDocument(input: FlyerOcrSourceInput): Promise<FlyerOcrBatch>;
}
