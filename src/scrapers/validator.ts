import {
  normalizeOfferCandidate,
  type NormalizedCandidateWithMeta,
} from "./normalizer";
import {
  NormalizedOfferSchema,
  type NormalizedOffer,
  type RawOfferCandidateInput,
} from "./types";

export interface ValidationWarning {
  code:
    | "non_positive_active_price"
    | "active_exceeds_regular_price"
    | "unit_price_mismatch_gt_20pct"
    | "inverted_validity_dates"
    | "schema_validation_failed"
    | "missing_validity_dates"
    | "limited_or_unavailable_stock";
  severity: "warning" | "quarantine";
  retailer: string;
  product_name: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface QuarantinedOfferRecord {
  retailer: string;
  product_name: string;
  source_url: string;
  reasons: string[];
  raw_candidate: Record<string, unknown>;
}

export interface ValidationReport {
  totalSeen: number;
  validCount: number;
  quarantinedCount: number;
  warningCount: number;
  valid: NormalizedOffer[];
  quarantined: QuarantinedOfferRecord[];
  warnings: ValidationWarning[];
}

export interface ValidateOffersOptions {
  now?: Date;
  defaultStoreLocation?: string;
  catalogValidFrom?: string | null;
  catalogValidTo?: string | null;
  /** Maximum allowed relative mismatch between computed and scraped unit price (default: 0.20 = 20%). */
  maxUnitPriceMismatchRatio?: number;
}

function checkUnitPriceMismatch(
  meta: NormalizedCandidateWithMeta,
  maxMismatchRatio: number
): { mismatched: boolean; ratio: number; computed: number; scraped: number } | null {
  if (
    meta.computedUnitPriceRon === null ||
    meta.computedUnitBasis === null ||
    meta.scrapedUnitPrice === null
  ) {
    return null;
  }

  // Only compare when both refer to the same physical dimension (kg vs kg, l vs l)
  if (meta.computedUnitBasis !== meta.scrapedUnitPrice.comparableUnit) {
    return null;
  }

  // Skip piece-based checks unless pack size explicitly had > 1 pieces
  if (
    meta.computedUnitBasis === "piece" &&
    meta.parsedPack.totalBaseQuantity === 1
  ) {
    return null;
  }

  const scraped = meta.scrapedUnitPrice.normalizedPriceRon;
  const computed = meta.computedUnitPriceRon;
  if (scraped <= 0) return null;

  const ratio = Math.abs(computed - scraped) / scraped;
  return {
    mismatched: ratio > maxMismatchRatio,
    ratio: Math.round(ratio * 1000) / 1000,
    computed,
    scraped,
  };
}

/**
 * Normalizes and validates raw offer candidates. Suspicious records are
 * quarantined with structured warnings rather than crashing the pipeline.
 */
export function normalizeAndValidateOffers(
  inputs: RawOfferCandidateInput[],
  options: ValidateOffersOptions = {}
): ValidationReport {
  const maxMismatchRatio = options.maxUnitPriceMismatchRatio ?? 0.2;

  const valid: NormalizedOffer[] = [];
  const quarantined: QuarantinedOfferRecord[] = [];
  const warnings: ValidationWarning[] = [];

  for (const rawInput of inputs) {
    const meta = normalizeOfferCandidate(rawInput, {
      now: options.now,
      defaultStoreLocation: options.defaultStoreLocation,
      catalogValidFrom: options.catalogValidFrom,
      catalogValidTo: options.catalogValidTo,
    });

    const candidate = meta.candidate;
    const retailer = String(candidate.retailer ?? rawInput.retailer);
    const productName = String(candidate.product_name ?? rawInput.product_name);
    const sourceUrl = String(candidate.source_url ?? rawInput.source_url);

    const quarantineReasons: string[] = [];

    const activePrice = candidate.active_price_ron as number | null;
    const regularPrice = candidate.regular_price_ron as number | null;

    // Rule 1: active_price_ron must be > 0
    if (activePrice === null || !Number.isFinite(activePrice) || activePrice <= 0) {
      const msg = `Invalid active_price_ron (${String(rawInput.active_price_ron)}): must be > 0.`;
      quarantineReasons.push(msg);
      warnings.push({
        code: "non_positive_active_price",
        severity: "quarantine",
        retailer,
        product_name: productName,
        message: msg,
      });
    }

    // Rule 2: active_price_ron cannot exceed regular_price_ron
    if (
      activePrice !== null &&
      regularPrice !== null &&
      Math.round(activePrice * 100) > Math.round(regularPrice * 100)
    ) {
      const msg = `active_price_ron (${activePrice.toFixed(2)}) exceeds regular_price_ron (${regularPrice.toFixed(2)}).`;
      quarantineReasons.push(msg);
      warnings.push({
        code: "active_exceeds_regular_price",
        severity: "quarantine",
        retailer,
        product_name: productName,
        message: msg,
        details: { activePrice, regularPrice },
      });
    }

    // Rule 3: valid_to must not precede valid_from
    const validFrom = candidate.valid_from as string | null;
    const validTo = candidate.valid_to as string | null;
    if (validFrom && validTo && validTo < validFrom) {
      const msg = `valid_to (${validTo}) precedes valid_from (${validFrom}).`;
      quarantineReasons.push(msg);
      warnings.push({
        code: "inverted_validity_dates",
        severity: "quarantine",
        retailer,
        product_name: productName,
        message: msg,
      });
    }

    // Rule 4: >20% mismatch between computed and scraped unit price
    const mismatch = checkUnitPriceMismatch(meta, maxMismatchRatio);
    if (mismatch?.mismatched) {
      const pct = Math.round(mismatch.ratio * 100);
      const msg = `Unit price mismatch (${pct}% > ${Math.round(maxMismatchRatio * 100)}%): computed ${mismatch.computed.toFixed(2)} vs scraped ${mismatch.scraped.toFixed(2)} RON/${meta.computedUnitBasis}.`;
      quarantineReasons.push(msg);
      warnings.push({
        code: "unit_price_mismatch_gt_20pct",
        severity: "quarantine",
        retailer,
        product_name: productName,
        message: msg,
        details: {
          computed_unit_price_ron: mismatch.computed,
          scraped_unit_price_ron: mismatch.scraped,
          mismatch_pct: pct,
          pack_size_raw: candidate.pack_size_raw,
          unit_price_text: candidate.unit_price_text,
        },
      });
    }

    if (quarantineReasons.length > 0) {
      quarantined.push({
        retailer,
        product_name: productName,
        source_url: sourceUrl,
        reasons: quarantineReasons,
        raw_candidate: candidate,
      });
      continue;
    }

    const parsed = NormalizedOfferSchema.safeParse(candidate);
    if (!parsed.success) {
      const issuesText = parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ");
      warnings.push({
        code: "schema_validation_failed",
        severity: "quarantine",
        retailer,
        product_name: productName,
        message: issuesText,
      });
      quarantined.push({
        retailer,
        product_name: productName,
        source_url: sourceUrl,
        reasons: [issuesText],
        raw_candidate: candidate,
      });
      continue;
    }

    const validatedOffer = parsed.data;

    // Non-blocking informational warnings
    if (!validatedOffer.valid_from || !validatedOffer.valid_to) {
      warnings.push({
        code: "missing_validity_dates",
        severity: "warning",
        retailer,
        product_name: validatedOffer.product_name,
        message: "Offer is missing valid_from or valid_to dates.",
      });
    }

    if (validatedOffer.availability_status !== "available") {
      warnings.push({
        code: "limited_or_unavailable_stock",
        severity: "warning",
        retailer,
        product_name: validatedOffer.product_name,
        message: `Offer marked "${validatedOffer.availability_status}".`,
      });
    }

    valid.push(validatedOffer);
  }

  return {
    totalSeen: inputs.length,
    validCount: valid.length,
    quarantinedCount: quarantined.length,
    warningCount: warnings.length,
    valid,
    quarantined,
    warnings,
  };
}
