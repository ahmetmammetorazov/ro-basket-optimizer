import {
  ParsedListItemSchema,
  type ClarificationChip,
  type MeasurementUnit,
  type ParsedListItem,
} from "@/domain";
import { classifyQueryToConcept } from "@/services/taxonomy";
import {
  AMBIGUOUS_CATEGORY_RULES,
  BRAND_LEXICON,
  PRODUCT_INTENT_RULES,
  UNIT_ALIASES,
} from "./lexicon";
import {
  normalizeForMatching,
  parseLocaleNumber,
  splitGroceryInput,
} from "./text";

interface ExtractedQuantity {
  quantity: number;
  unit: MeasurementUnit;
  remainder: string;
  explicit: boolean;
}

const UNIT_PATTERN = Object.keys(UNIT_ALIASES)
  .sort((a, b) => b.length - a.length)
  .join("|");

const MULTI_PACK_REGEX = new RegExp(
  `^(\\d+(?:[.,]\\d+)?)\\s*[x×]\\s*(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_PATTERN})\\b\\s*(?:(?:of|de)\\s+)?(.*)$`,
  "i"
);

const LEADING_QTY_UNIT_REGEX = new RegExp(
  `^(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_PATTERN})\\b\\s*(?:(?:of|de)\\s+)?(.*)$`,
  "i"
);

const LEADING_MULTIPLIER_REGEX =
  /^(\d+(?:[.,]\d+)?)\s*[x×]\s+(?:(?:of|de)\s+)?(.*)$/i;

const LEADING_BARE_COUNT_REGEX = /^(\d+(?:[.,]\d+)?)\s+(?!%)(.+)$/;

const TRAILING_QTY_UNIT_REGEX = new RegExp(
  `^(.*?)\\s+(\\d+(?:[.,]\\d+)?)\\s*(${UNIT_PATTERN})\\b\\s*$`,
  "i"
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  const escaped = escapeRegExp(needle);
  const regex = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s)`, "i");
  return regex.test(haystack);
}

function extractQuantityAndUnit(normalized: string): ExtractedQuantity {
  const multiPack = MULTI_PACK_REGEX.exec(normalized);
  if (multiPack) {
    const count = parseLocaleNumber(multiPack[1]!);
    const size = parseLocaleNumber(multiPack[2]!);
    const unitKey = multiPack[3]!.toLowerCase();
    const unit = UNIT_ALIASES[unitKey] ?? "buc";
    const remainder = (multiPack[4] ?? "").trim();
    if (count > 0 && size > 0 && remainder.length > 0) {
      return {
        quantity: Number((count * size).toFixed(4)),
        unit,
        remainder,
        explicit: true,
      };
    }
  }

  const leadingQtyUnit = LEADING_QTY_UNIT_REGEX.exec(normalized);
  if (leadingQtyUnit) {
    const quantity = parseLocaleNumber(leadingQtyUnit[1]!);
    const unitKey = leadingQtyUnit[2]!.toLowerCase();
    const unit = UNIT_ALIASES[unitKey] ?? "buc";
    const remainder = (leadingQtyUnit[3] ?? "").trim();
    if (quantity > 0 && remainder.length > 0) {
      return {
        quantity,
        unit,
        remainder,
        explicit: true,
      };
    }
  }

  const leadingMultiplier = LEADING_MULTIPLIER_REGEX.exec(normalized);
  if (leadingMultiplier) {
    const quantity = parseLocaleNumber(leadingMultiplier[1]!);
    const remainder = (leadingMultiplier[2] ?? "").trim();
    if (quantity > 0 && remainder.length > 0) {
      return {
        quantity,
        unit: "buc",
        remainder,
        explicit: true,
      };
    }
  }

  const leadingCount = LEADING_BARE_COUNT_REGEX.exec(normalized);
  if (leadingCount) {
    const quantity = parseLocaleNumber(leadingCount[1]!);
    const remainder = (leadingCount[2] ?? "").trim();
    if (quantity > 0 && remainder.length > 0) {
      return {
        quantity,
        unit: "buc",
        remainder,
        explicit: true,
      };
    }
  }

  const trailingQtyUnit = TRAILING_QTY_UNIT_REGEX.exec(normalized);
  if (trailingQtyUnit) {
    const remainder = (trailingQtyUnit[1] ?? "").trim();
    const quantity = parseLocaleNumber(trailingQtyUnit[2]!);
    const unitKey = trailingQtyUnit[3]!.toLowerCase();
    const unit = UNIT_ALIASES[unitKey] ?? "buc";
    if (quantity > 0 && remainder.length > 0) {
      return {
        quantity,
        unit,
        remainder,
        explicit: true,
      };
    }
  }

  return {
    quantity: 1,
    unit: "buc",
    remainder: normalized,
    explicit: false,
  };
}

function normalizePunctuationForBrand(value: string): string {
  return value
    .replace(/[-–—_/]+/g, " ")
    .replace(/['’`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function detectBrand(normalizedPhrase: string): string | null {
  const punctFree = normalizePunctuationForBrand(normalizedPhrase);
  for (const entry of BRAND_LEXICON) {
    for (const alias of entry.aliases) {
      if (
        containsWholePhrase(normalizedPhrase, alias) ||
        containsWholePhrase(punctFree, normalizePunctuationForBrand(alias))
      ) {
        return entry.canonicalName;
      }
    }
  }
  return null;
}

function detectAmbiguity(normalizedQuery: string, brand: string | null) {
  if (brand !== null) {
    return null;
  }
  for (const rule of AMBIGUOUS_CATEGORY_RULES) {
    if (rule.exactTriggers.includes(normalizedQuery)) {
      return rule;
    }
  }
  return null;
}

function detectProductIntent(normalizedQuery: string) {
  for (const rule of PRODUCT_INTENT_RULES) {
    for (const keyword of rule.keywords) {
      if (containsWholePhrase(normalizedQuery, keyword)) {
        return rule;
      }
    }
  }
  return null;
}

function parseSingleSegment(rawText: string, index: number): ParsedListItem {
  const normalized = normalizeForMatching(rawText);
  const extracted = extractQuantityAndUnit(normalized);
  const cleanQuery = extracted.remainder
    .replace(/^(?:of|de)\s+/i, "")
    .trim();
  const normalizedQuery = cleanQuery.length > 0 ? cleanQuery : normalized;

  const brandPreference = detectBrand(normalizedQuery);
  const ambiguity = detectAmbiguity(normalizedQuery, brandPreference);

  if (ambiguity) {
    return ParsedListItemSchema.parse({
      id: `item-${index + 1}`,
      raw_text: rawText,
      normalized_query: normalizedQuery,
      quantity: extracted.quantity,
      unit: extracted.unit,
      quantity_explicit: extracted.explicit,
      canonical_category: ambiguity.category,
      brand_preference: null,
      cut_or_variant: null,
      allow_store_brand_equivalent: true,
      is_ambiguous: true,
      ambiguity_reason: ambiguity.reason,
      clarification_chips: ambiguity.chips,
      confidence_score: 0.45,
    });
  }

  const intent = detectProductIntent(normalizedQuery);
  const conceptMatch = classifyQueryToConcept(normalizedQuery, extracted.unit);
  const allowStoreBrandEquivalent = brandPreference === null;

  let confidence = 0.55;
  if (intent && brandPreference && extracted.explicit) {
    confidence = 0.96;
  } else if (intent && (brandPreference || extracted.explicit)) {
    confidence = 0.92;
  } else if (intent) {
    confidence = 0.85;
  } else if (brandPreference) {
    confidence = 0.72;
  }

  return ParsedListItemSchema.parse({
    id: `item-${index + 1}`,
    raw_text: rawText,
    normalized_query: normalizedQuery,
    quantity: extracted.quantity,
    unit: extracted.unit,
    quantity_explicit: extracted.explicit,
    canonical_category: intent?.category ?? conceptMatch?.department ?? null,
    concept_id: conceptMatch?.concept_id ?? null,
    processing_state: conceptMatch?.processing_state ?? null,
    brand_preference: brandPreference,
    cut_or_variant: intent?.cutOrVariant ?? null,
    allow_store_brand_equivalent: allowStoreBrandEquivalent,
    is_ambiguous: false,
    ambiguity_reason: null,
    clarification_chips: [],
    confidence_score: confidence,
  });
}

/**
 * Parses a natural-language grocery list (English, Romanian, or mixed) into
 * structured ParsedListItem records with ambiguity detection & clarification chips.
 */
export function parseGroceryList(input: string): ParsedListItem[] {
  const segments = splitGroceryInput(input);
  return segments.map((segment, index) => parseSingleSegment(segment, index));
}

/**
 * Replaces an ambiguous parsed item with a concrete item derived from a user-selected
 * clarification chip while preserving item ordering and stable ID.
 */
export function applyClarificationChip(
  items: ParsedListItem[],
  itemId: string,
  chip: ClarificationChip
): ParsedListItem[] {
  return items.map((item, index) => {
    if (item.id !== itemId) {
      return item;
    }

    const reparsed = parseSingleSegment(chip.suggested_query, index);
    return ParsedListItemSchema.parse({
      ...reparsed,
      id: item.id,
      canonical_category:
        chip.canonical_category ?? reparsed.canonical_category,
      is_ambiguous: false,
      ambiguity_reason: null,
      clarification_chips: [],
      confidence_score: Math.max(reparsed.confidence_score, 0.94),
    });
  });
}
