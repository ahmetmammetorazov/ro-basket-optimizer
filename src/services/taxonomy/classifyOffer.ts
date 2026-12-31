import type {
  MeasurementUnit,
  NormalizedUnit,
  ProcessingState,
  RawOffer,
  UnitDimension,
} from "@/domain";
import { normalizeForMatching } from "@/services/parser/text";
import {
  PRODUCT_CONCEPT_BY_ID,
  SORTED_PRODUCT_CONCEPTS,
  type ProductConceptDefinition,
  type TaxonomyDepartment,
} from "./concepts";

export interface OfferClassificationResult {
  concept_id: string;
  processing_state: ProcessingState;
  unit_dimension: UnitDimension;
  department: TaxonomyDepartment;
  confidence: number;
}

export interface QueryClassificationResult {
  concept_id: string;
  processing_state: ProcessingState;
  allowed_dimensions: readonly UnitDimension[];
  department: TaxonomyDepartment;
  confidence: number;
}

export function getUnitDimension(
  unit: MeasurementUnit | NormalizedUnit | null | undefined
): UnitDimension | null {
  if (!unit) return null;
  if (unit === "kg" || unit === "g") return "mass";
  if (unit === "l" || unit === "ml") return "volume";
  if (unit === "buc" || unit === "pack") return "count";
  return null;
}

function inferDimensionFromTitleOrOffer(
  offer: Pick<RawOffer, "raw_title" | "pack_size_unit" | "normalized_unit">
): UnitDimension | null {
  // Prefer explicit mass/volume on the offer first
  const unitDim = getUnitDimension(offer.normalized_unit ?? offer.pack_size_unit);
  if (unitDim === "mass" || unitDim === "volume") {
    return unitDim;
  }

  // Fallback to inspecting raw title when pack_size_unit defaulted to "buc"
  const norm = normalizeForMatching(offer.raw_title);
  if (/\b\d+(?:[.,]\d+)?\s*(?:kg|g|gr)\b|(?:per|\/)\s*(?:100\s*g|kg)\b/i.test(norm)) {
    return "mass";
  }
  if (/\b\d+(?:[.,]\d+)?\s*(?:l|lt|ml)\b|(?:per|\/)\s*(?:100\s*ml|l)\b/i.test(norm)) {
    return "volume";
  }

  return unitDim;
}

function isDimensionCompatibleForOffer(
  concept: ProductConceptDefinition,
  offerDim: UnitDimension | null
): boolean {
  if (!offerDim) return true;
  if (concept.allowed_dimensions.includes(offerDim)) return true;

  // Allow unspecified "count" (buc) fallback ONLY when the offer had no explicit
  // mass/volume contradicting the concept (e.g. a brochure item whose pack size wasn't parsed),
  // EXCEPT never allow a solid mass item to match a liquid-only concept or vice versa.
  if (offerDim === "count") {
    return true;
  }

  return false;
}

/**
 * Deterministic ingestion-time classifier that maps a scraped/OCR/fixture offer
 * to its canonical Product Equivalence Graph node (`concept_id` + `processing_state`).
 */
export function classifyOfferToConcept(
  offer: Pick<
    RawOffer,
    "raw_title" | "raw_brand" | "category_hint" | "pack_size_unit" | "normalized_unit"
  >
): OfferClassificationResult | null {
  const combined = normalizeForMatching(
    [offer.raw_brand ?? "", offer.raw_title].join(" ")
  );
  if (!combined) return null;

  const offerDim = inferDimensionFromTitleOrOffer(offer);

  for (const concept of SORTED_PRODUCT_CONCEPTS) {
    if (!isDimensionCompatibleForOffer(concept, offerDim)) {
      continue;
    }

    if (
      concept.exclude_patterns &&
      concept.exclude_patterns.some((rx) => rx.test(combined))
    ) {
      continue;
    }

    const matched = concept.include_patterns.some((rx) => rx.test(combined));
    if (!matched) {
      continue;
    }

    const exactDimMatch =
      offerDim !== null && concept.allowed_dimensions.includes(offerDim);

    return {
      concept_id: concept.id,
      processing_state: concept.processing_state,
      unit_dimension: exactDimMatch
        ? offerDim
        : concept.allowed_dimensions[0]!,
      department: concept.department,
      confidence: exactDimMatch ? 0.96 : 0.85,
    };
  }

  return null;
}

/**
 * Classifies a normalized user shopping-list query (RO or EN) into its canonical
 * Product Equivalence Graph concept so search can enforce hard concept & state gates.
 */
export function classifyQueryToConcept(
  query: string,
  requestedUnit?: MeasurementUnit
): QueryClassificationResult | null {
  const norm = normalizeForMatching(query);
  if (!norm) return null;

  const reqDim = getUnitDimension(requestedUnit);

  // 1. Exact alias hit first (highest precision)
  for (const concept of SORTED_PRODUCT_CONCEPTS) {
    if (
      reqDim &&
      reqDim !== "count" &&
      !concept.allowed_dimensions.includes(reqDim)
    ) {
      continue;
    }
    const exactAlias = concept.query_aliases.some(
      (alias) => normalizeForMatching(alias) === norm
    );
    if (exactAlias) {
      return {
        concept_id: concept.id,
        processing_state: concept.processing_state,
        allowed_dimensions: concept.allowed_dimensions,
        department: concept.department,
        confidence: 0.98,
      };
    }
  }

  // 2. Pattern match against concept include/exclude rules
  for (const concept of SORTED_PRODUCT_CONCEPTS) {
    if (
      reqDim &&
      reqDim !== "count" &&
      !concept.allowed_dimensions.includes(reqDim)
    ) {
      continue;
    }
    if (
      concept.exclude_patterns &&
      concept.exclude_patterns.some((rx) => rx.test(norm))
    ) {
      continue;
    }
    if (concept.include_patterns.some((rx) => rx.test(norm))) {
      return {
        concept_id: concept.id,
        processing_state: concept.processing_state,
        allowed_dimensions: concept.allowed_dimensions,
        department: concept.department,
        confidence: 0.92,
      };
    }
  }

  return null;
}

export function getConceptDefinition(
  conceptId: string | null | undefined
): ProductConceptDefinition | null {
  if (!conceptId) return null;
  return PRODUCT_CONCEPT_BY_ID.get(conceptId) ?? null;
}
