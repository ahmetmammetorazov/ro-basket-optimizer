import crypto from "node:crypto";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import { normalizeForMatching } from "@/services/parser";
import type {
  LoyaltyTier,
  NormalizedOffer,
  RawOfferCandidateInput,
  ScraperRetailer,
  UnitBasis,
} from "./types";

export const DEFAULT_SGR_DEPOSIT_RON = 0.5;

export interface ParsedPackSize {
  raw: string;
  multiplier: number;
  itemSize: number | null;
  totalBaseQuantity: number | null;
  baseUnit: "kg" | "l" | "piece" | null;
  unitBasis: UnitBasis;
}

export interface ParsedUnitPriceText {
  priceRon: number;
  comparableUnit: "kg" | "l" | "piece";
  normalizedPriceRon: number;
}

export interface NormalizedCandidateWithMeta {
  candidate: Record<string, unknown>;
  parsedPack: ParsedPackSize;
  computedUnitPriceRon: number | null;
  computedUnitBasis: "kg" | "l" | "piece" | null;
  scrapedUnitPrice: ParsedUnitPriceText | null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Parses Romanian and international price strings:
 * "13,89" -> 13.89, "1.234,50 lei" -> 1234.5, "4.99 RON" -> 4.99
 */
export function parseRomanianNumber(
  raw: string | number | null | undefined
): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (!raw || typeof raw !== "string") {
    return null;
  }

  const cleaned = raw
    .replace(/\u00a0/g, " ")
    .replace(/(?:ron|lei|%|\/kg|\/l|\/buc)/gi, "")
    .trim();

  // Match Romanian format like 1.234,56 or 13,89 or 13.89
  const match = cleaned.match(/-?\d{1,3}(?:\.\d{3})*,\d+|-?\d+[.,]\d+|-?\d+/);
  if (!match) {
    return null;
  }

  let token = match[0];
  if (token.includes(",") && token.includes(".")) {
    // Dots are thousands separators, comma is decimal separator
    token = token.replace(/\./g, "").replace(",", ".");
  } else if (token.includes(",")) {
    token = token.replace(",", ".");
  }

  const parsed = Number.parseFloat(token);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Parses Romanian pack sizes including complex bundles:
 * - "2 x 2 L" -> 4 L
 * - "(5+1) x 0,5 L" -> 3 L
 * - "500 g" -> 0.5 kg
 * - "per 100 g" -> 0.1 kg (unitBasis: "100g")
 * - "10 buc" -> 10 pieces (unitBasis: "piece")
 */
export function parsePackSize(rawInput: string | null | undefined): ParsedPackSize {
  const raw = (rawInput ?? "").replace(/\u00a0/g, " ").trim();
  if (!raw) {
    return {
      raw: "",
      multiplier: 1,
      itemSize: null,
      totalBaseQuantity: null,
      baseUnit: null,
      unitBasis: "piece",
    };
  }

  // Strip egg caliber gram ranges like "(53-63G)" and nutrition claims like "0 g zahar" / "0g"
  const lower = normalizeForMatching(raw)
    .replace(/\(\s*\d{2}\s*[-–]\s*\d{2}\s*g\s*\)/gi, " ")
    .replace(/\b0(?:[.,]0+)?\s*(?:kg|g|gr|l|lt|ml|buc)\b/gi, " ");

  // 1. Bundle multiplier with addition: "(5+1) x 0,5 l" or "5+1 * 500 ml"
  const bonusMulti = lower.match(
    /\(?\s*(\d+)\s*\+\s*(\d+)\s*\)?\s*[x×*]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|l|lt|ml|buc|pcs)\b/i
  );
  if (bonusMulti) {
    const multiplier =
      Number.parseInt(bonusMulti[1]!, 10) + Number.parseInt(bonusMulti[2]!, 10);
    const itemSize = parseRomanianNumber(bonusMulti[3]!) ?? 1;
    return buildPackFromUnit(raw, multiplier, itemSize, bonusMulti[4]!, false);
  }

  // 2. Standard multipack: "2 x 2 L", "6x330ml", "6*0,33 l", "4 x 125 g"
  const simpleMulti = lower.match(
    /(\d+)\s*[x×*]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|l|lt|ml|buc|pcs)\b/i
  );
  if (simpleMulti) {
    const multiplier = Number.parseInt(simpleMulti[1]!, 10);
    const itemSize = parseRomanianNumber(simpleMulti[2]!) ?? 1;
    return buildPackFromUnit(raw, multiplier, itemSize, simpleMulti[3]!, false);
  }

  // 2b. Romanian egg / tray count shorthand: "Oua L*10", "Oua M*20", "Oua X10", "Caserola 15 Oua", "30 Oua", "Cofraj 30Buc"
  const isEggText = /\b(oua|egg|eggs|cofraj|caserola)\b/i.test(lower);
  if (isEggText) {
    const eggCountExplicit = lower.match(
      /(\d{1,3})\s*(?:bucati|buc|oua|eggs?)\b/i
    );
    if (eggCountExplicit) {
      const count = Number.parseInt(eggCountExplicit[1]!, 10);
      if (count >= 2 && count <= 120) {
        return buildPackFromUnit(raw, 1, count, "buc", false);
      }
    }
    const eggStarOrX = lower.match(
      /(?:\b(?:oua|m|l|xl|s|m\/l)\s*[x×*]|\s[x×*])\s*(\d{1,2})\b/i
    );
    if (eggStarOrX) {
      const count = Number.parseInt(eggStarOrX[1]!, 10);
      if (count >= 2 && count <= 60) {
        return buildPackFromUnit(raw, 1, count, "buc", false);
      }
    }
  }

  // 3. Explicit per-100g / per-100ml pricing basis ("per 100 g", "/ 100 g", "100g")
  const per100 = lower.match(/(?:per|\/)\s*100\s*(g|gr|ml)\b/i);
  if (per100) {
    const unitToken = per100[1]!.toLowerCase();
    if (unitToken === "ml") {
      return {
        raw,
        multiplier: 1,
        itemSize: 100,
        totalBaseQuantity: 0.1,
        baseUnit: "l",
        unitBasis: "100ml",
      };
    }
    return {
      raw,
      multiplier: 1,
      itemSize: 100,
      totalBaseQuantity: 0.1,
      baseUnit: "kg",
      unitBasis: "100g",
    };
  }

  // 4. Bare per-kg / per-L pricing ("per kg", "/kg", "1 kg")
  if (/(?:^|\s)(?:per|\/)\s*kg\b/i.test(lower) || lower === "kg") {
    return {
      raw,
      multiplier: 1,
      itemSize: 1,
      totalBaseQuantity: 1,
      baseUnit: "kg",
      unitBasis: "kg",
    };
  }
  if (/(?:^|\s)(?:per|\/)\s*l\b/i.test(lower) || lower === "l") {
    return {
      raw,
      multiplier: 1,
      itemSize: 1,
      totalBaseQuantity: 1,
      baseUnit: "l",
      unitBasis: "l",
    };
  }

  // 5. Standard single size: "500 g", "1,5 l", "330 ml", "10 buc", "30Buc", "10Buc", "set 3 buc"
  const isSet = /\bset\b/i.test(lower);
  const single = lower.match(
    /(\d+(?:[.,]\d+)?)\s*(kg|kilograme?|g|gr|grame?|l|lt|litri?|ml|bucati|buc|pcs|pack|pachet|role|rola|capsule|tablete|set)\b/i
  );
  if (single) {
    const size = parseRomanianNumber(single[1]!) ?? 1;
    return buildPackFromUnit(raw, 1, size, single[2]!, isSet);
  }

  if (isSet) {
    return {
      raw,
      multiplier: 1,
      itemSize: 1,
      totalBaseQuantity: 1,
      baseUnit: "piece",
      unitBasis: "set",
    };
  }

  return {
    raw,
    multiplier: 1,
    itemSize: 1,
    totalBaseQuantity: 1,
    baseUnit: "piece",
    unitBasis: "piece",
  };
}

function buildPackFromUnit(
  raw: string,
  multiplier: number,
  itemSize: number,
  unitTokenRaw: string,
  isSet: boolean
): ParsedPackSize {
  if (
    !Number.isFinite(multiplier) ||
    !Number.isFinite(itemSize) ||
    multiplier <= 0 ||
    itemSize <= 0
  ) {
    return {
      raw,
      multiplier: 1,
      itemSize: 1,
      totalBaseQuantity: 1,
      baseUnit: "piece",
      unitBasis: "piece",
    };
  }

  const unitToken = unitTokenRaw.toLowerCase();

  if (unitToken === "kg" || unitToken.startsWith("kilo")) {
    return {
      raw,
      multiplier,
      itemSize,
      totalBaseQuantity: Number((multiplier * itemSize).toFixed(6)),
      baseUnit: "kg",
      unitBasis: "kg",
    };
  }

  if (unitToken === "g" || unitToken === "gr" || unitToken.startsWith("gram")) {
    const totalGrams = multiplier * itemSize;
    return {
      raw,
      multiplier,
      itemSize,
      totalBaseQuantity: Number((totalGrams / 1000).toFixed(6)),
      baseUnit: "kg",
      unitBasis: multiplier === 1 && itemSize === 100 ? "100g" : "kg",
    };
  }

  if (unitToken === "l" || unitToken === "lt" || unitToken.startsWith("litr")) {
    return {
      raw,
      multiplier,
      itemSize,
      totalBaseQuantity: Number((multiplier * itemSize).toFixed(6)),
      baseUnit: "l",
      unitBasis: "l",
    };
  }

  if (unitToken === "ml") {
    const totalMl = multiplier * itemSize;
    return {
      raw,
      multiplier,
      itemSize,
      totalBaseQuantity: Number((totalMl / 1000).toFixed(6)),
      baseUnit: "l",
      unitBasis: multiplier === 1 && itemSize === 100 ? "100ml" : "l",
    };
  }

  return {
    raw,
    multiplier,
    itemSize,
    totalBaseQuantity: Number((multiplier * itemSize).toFixed(6)),
    baseUnit: "piece",
    unitBasis: isSet || unitToken === "set" ? "set" : "piece",
  };
}

/**
 * Computes normalized comparison price in RON/kg or RON/L (or RON/piece when
 * mass/volume is unavailable).
 */
export function computeComparisonUnitPrice(
  activePriceRon: number,
  parsedPack: ParsedPackSize
): { priceRon: number; unit: "kg" | "l" | "piece"; text: string } | null {
  if (
    !Number.isFinite(activePriceRon) ||
    activePriceRon <= 0 ||
    !parsedPack.totalBaseQuantity ||
    parsedPack.totalBaseQuantity <= 0 ||
    !parsedPack.baseUnit
  ) {
    return null;
  }

  const priceRon = round2(activePriceRon / parsedPack.totalBaseQuantity);
  const label =
    parsedPack.baseUnit === "kg"
      ? "kg"
      : parsedPack.baseUnit === "l"
        ? "L"
        : "buc";

  return {
    priceRon,
    unit: parsedPack.baseUnit,
    text: `${priceRon.toFixed(2)} RON/${label}`,
  };
}

/**
 * Extracts a scraped unit price string (e.g. "27,78 lei / kg", "2,50 RON / 100 g")
 * normalized to RON/kg, RON/L, or RON/piece for cross-checking against computed unit prices.
 */
export function parseScrapedUnitPriceText(
  text: string | null | undefined,
  explicitNumeric?: number | null
): ParsedUnitPriceText | null {
  if (!text) return null;

  const lower = normalizeForMatching(text);

  // Format A: "1 kg = 39,96 lei" / "100 g = 4,50 lei" / "1 l = 6,60 lei" (Lidl brochure style)
  const eqMatch = lower.match(
    /(?:^|\s)(100|1)\s*(kg|g|l|ml|buc)\s*=\s*(\d+(?:[.,]\d+)?)/i
  );
  if (eqMatch) {
    const qty = Number.parseInt(eqMatch[1]!, 10);
    const unit = eqMatch[2]!.toLowerCase();
    const eqPrice = parseRomanianNumber(eqMatch[3]!);
    if (eqPrice !== null && eqPrice > 0) {
      if (unit === "kg") {
        return {
          priceRon: eqPrice,
          comparableUnit: "kg",
          normalizedPriceRon: round2(eqPrice),
        };
      }
      if (unit === "g" && qty === 100) {
        return {
          priceRon: eqPrice,
          comparableUnit: "kg",
          normalizedPriceRon: round2(eqPrice * 10),
        };
      }
      if (unit === "l") {
        return {
          priceRon: eqPrice,
          comparableUnit: "l",
          normalizedPriceRon: round2(eqPrice),
        };
      }
      if (unit === "ml" && qty === 100) {
        return {
          priceRon: eqPrice,
          comparableUnit: "l",
          normalizedPriceRon: round2(eqPrice * 10),
        };
      }
      if (unit === "buc") {
        return {
          priceRon: eqPrice,
          comparableUnit: "piece",
          normalizedPriceRon: round2(eqPrice),
        };
      }
    }
  }

  // Format B: "27,78 lei / kg", "2,50 RON / 100 g"
  const priceMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(?:lei|ron)?\s*(?:\/|per)/i);
  const priceRon =
    (priceMatch ? parseRomanianNumber(priceMatch[1]!) : null) ??
    explicitNumeric ??
    parseRomanianNumber(lower);

  if (priceRon === null || priceRon <= 0) {
    return null;
  }

  if (/(?:\/|per)\s*100\s*g\b/i.test(lower)) {
    return {
      priceRon,
      comparableUnit: "kg",
      normalizedPriceRon: round2(priceRon * 10),
    };
  }
  if (/(?:\/|per)\s*100\s*ml\b/i.test(lower)) {
    return {
      priceRon,
      comparableUnit: "l",
      normalizedPriceRon: round2(priceRon * 10),
    };
  }
  if (/(?:\/|per)\s*(?:1\s*)?kg\b/i.test(lower)) {
    return {
      priceRon,
      comparableUnit: "kg",
      normalizedPriceRon: round2(priceRon),
    };
  }
  if (/(?:\/|per)\s*(?:1\s*)?l\b/i.test(lower)) {
    return {
      priceRon,
      comparableUnit: "l",
      normalizedPriceRon: round2(priceRon),
    };
  }
  if (/(?:\/|per)\s*(?:1\s*)?(?:buc|piece|pc)\b/i.test(lower)) {
    return {
      priceRon,
      comparableUnit: "piece",
      normalizedPriceRon: round2(priceRon),
    };
  }

  return null;
}

const SGR_BEVERAGE_PATTERN =
  /\b(apa|water|cola|pepsi|fanta|sprite|suc|juice|bere|beer|vin|wine|cidru|cider|energizant|energy drink|schweppes|mirinda|7up|ice tea|fuze|lipton|borsec|dorna|bucovina|aquatique|ursus|timisoreana|heineken|stella|peroni|ciuc|tuborg|doza|pet)\b/i;

const SGR_NON_ELIGIBLE_PATTERN =
  /\b(lapte|milk|iaurt|yogurt|kefir|sana|ayran|smantana|ulei|oil|otet|vinegar|detergent|balsam|sampon|gel de dus)\b/i;

/**
 * Detects whether Romanian SGR (Sistemul de Garanție-Returnare, 0.50 RON)
 * applies to a beverage offer.
 */
export function detectSgrDeposit(
  productName: string,
  packSizeRaw: string,
  category: string | null | undefined,
  explicitApplies?: boolean,
  explicitRon?: number | null
): { applies: boolean; ron: number | null } {
  if (explicitApplies === true) {
    return {
      applies: true,
      ron: explicitRon ?? DEFAULT_SGR_DEPOSIT_RON,
    };
  }
  if (explicitApplies === false) {
    return { applies: false, ron: null };
  }

  const combined = normalizeForMatching(
    [productName, packSizeRaw, category ?? ""].join(" ")
  );

  if (/\bsgr\b|garantie[-\s]*returnare|\+\s*0[.,]50\s*(?:lei|ron)/i.test(combined)) {
    return { applies: true, ron: explicitRon ?? DEFAULT_SGR_DEPOSIT_RON };
  }

  if (SGR_NON_ELIGIBLE_PATTERN.test(combined)) {
    return { applies: false, ron: null };
  }

  const parsedPack = parsePackSize(packSizeRaw || productName);
  const singleContainerLiters =
    parsedPack.baseUnit === "l" && parsedPack.totalBaseQuantity
      ? parsedPack.totalBaseQuantity / Math.max(1, parsedPack.multiplier)
      : null;

  if (
    SGR_BEVERAGE_PATTERN.test(combined) &&
    singleContainerLiters !== null &&
    singleContainerLiters >= 0.1 &&
    singleContainerLiters <= 3.0
  ) {
    return { applies: true, ron: DEFAULT_SGR_DEPOSIT_RON };
  }

  return { applies: false, ron: null };
}

export function inferLoyaltyTier(
  retailer: ScraperRetailer,
  explicitTier?: LoyaltyTier,
  loyaltyText?: string | null
): LoyaltyTier {
  if (explicitTier && explicitTier !== "standard") {
    return explicitTier;
  }

  const norm = normalizeForMatching(loyaltyText ?? "");
  if (!norm) {
    return explicitTier ?? "standard";
  }

  if (/lidl\s*plus/.test(norm)) return "lidl_plus";
  if (/kaufland\s*card|k\s*card/.test(norm)) return "kaufland_card";
  if (/act\s*for\s*good|carrefour\s*app|aplicatia\s*carrefour/.test(norm)) {
    return "carrefour_app";
  }
  if (/cupon|coupon/.test(norm)) return "coupon";
  if (/\d+\s*\+\s*\d+|min(?:im)?\.?\s*\d+\s*buc|la\s*\d+\s*buc|pachet/.test(norm)) {
    return "bundle";
  }

  if (retailer === "lidl" && /aplicati/.test(norm)) return "lidl_plus";
  if (retailer === "kaufland" && /card/.test(norm)) return "kaufland_card";
  if (retailer === "carrefour" && /aplicati|card/.test(norm)) {
    return "carrefour_app";
  }

  return explicitTier ?? "standard";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Resolves Romanian catalog validity ranges including year-boundary rollovers:
 * e.g. "27.12 - 03.01" with referenceDate=2026-12-28 -> { validFrom: "2026-12-27", validTo: "2027-01-03" }
 * e.g. "27.12 - 03.01" with referenceDate=2027-01-02 -> { validFrom: "2026-12-27", validTo: "2027-01-03" }
 */
export function resolveRomanianDateRange(
  rawText: string | null | undefined,
  referenceDate: Date = new Date(),
  defaultValidFrom?: string | null,
  defaultValidTo?: string | null
): { validFrom: string | null; validTo: string | null } {
  const refYear = referenceDate.getUTCFullYear();
  const refMonth = referenceDate.getUTCMonth() + 1;

  if (rawText && rawText.trim().length > 0) {
    // 1. ISO dates directly present (YYYY-MM-DD ... YYYY-MM-DD)
    const isoMatches = rawText.match(/\d{4}-\d{2}-\d{2}/g);
    if (isoMatches && isoMatches.length >= 2) {
      return { validFrom: isoMatches[0]!, validTo: isoMatches[1]! };
    }

    // 2. Romanian DD.MM(.YYYY) - DD.MM(.YYYY) or DD/MM - DD/MM
    const roMatches = Array.from(
      rawText.matchAll(/(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?/g)
    );

    if (roMatches.length >= 2) {
      const m1 = roMatches[0]!;
      const m2 = roMatches[1]!;

      const d1 = Number.parseInt(m1[1]!, 10);
      const mo1 = Number.parseInt(m1[2]!, 10);
      let y1 = m1[3]
        ? Number.parseInt(m1[3].length === 2 ? `20${m1[3]}` : m1[3], 10)
        : refYear;

      const d2 = Number.parseInt(m2[1]!, 10);
      const mo2 = Number.parseInt(m2[2]!, 10);
      let y2 = m2[3]
        ? Number.parseInt(m2[3].length === 2 ? `20${m2[3]}` : m2[3], 10)
        : y1;

      // Year-boundary handling when years are omitted:
      // Case A: reference is Jan and start month is Dec -> start was previous year
      if (!m1[3] && refMonth === 1 && mo1 >= 11) {
        y1 = refYear - 1;
        y2 = m2[3] ? y2 : mo2 < mo1 ? refYear : y1;
      } else if (!m2[3] && (mo2 < mo1 || (mo2 === mo1 && d2 < d1))) {
        // Case B: range crosses Dec -> Jan (e.g. 27.12 -> 03.01)
        y2 = y1 + 1;
      }

      const validFrom = toIsoDate(y1, mo1, d1);
      const validTo = toIsoDate(y2, mo2, d2);
      if (validFrom && validTo) {
        return { validFrom, validTo };
      }
    }
  }

  return {
    validFrom: defaultValidFrom ?? null,
    validTo: defaultValidTo ?? null,
  };
}

export function buildNormalizedProductKey(
  input: Pick<NormalizedOffer, "product_name" | "brand" | "pack_size_raw">
): string {
  const parts = [input.brand ?? "", input.product_name, input.pack_size_raw]
    .map((s) => normalizeForMatching(s))
    .filter((s) => s.length > 0);

  return parts
    .join(" ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 240);
}

/**
 * Deterministic SHA-256 deduplication key matching:
 * (retailer, normalized_product_key, active_price_ron, valid_from, valid_to)
 */
export function computeOfferDedupeKey(
  offer: Pick<
    NormalizedOffer,
    | "retailer"
    | "product_name"
    | "brand"
    | "pack_size_raw"
    | "active_price_ron"
    | "valid_from"
    | "valid_to"
  >
): { normalizedProductKey: string; dedupeKey: string } {
  const normalizedProductKey = buildNormalizedProductKey(offer);
  const rawKey = [
    offer.retailer,
    normalizedProductKey,
    offer.active_price_ron.toFixed(2),
    offer.valid_from ?? "",
    offer.valid_to ?? "",
  ].join("|");

  const dedupeKey = crypto.createHash("sha256").update(rawKey).digest("hex");
  return { normalizedProductKey, dedupeKey };
}

/**
 * Normalizes a raw adapter offer candidate into canonical fields while keeping
 * computed vs. scraped unit-price metadata for the downstream validator.
 */
export function normalizeOfferCandidate(
  input: RawOfferCandidateInput,
  options: {
    now?: Date;
    defaultStoreLocation?: string;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
  } = {}
): NormalizedCandidateWithMeta {
  const now = options.now ?? new Date();
  const activePrice = parseRomanianNumber(input.active_price_ron);
  const regularPrice = parseRomanianNumber(input.regular_price_ron);

  let packSource = (input.pack_size_raw ?? "").trim();
  const isGenericPack =
    !packSource || /^(?:1\s*)?(?:buc|bucata|piece|pc|unit)$/i.test(packSource);
  let parsedPack = parsePackSize(packSource || input.product_name);
  if (isGenericPack && input.product_name) {
    const fromTitle = parsePackSize(input.product_name);
    const titleIsRicher =
      fromTitle.baseUnit === "kg" ||
      fromTitle.baseUnit === "l" ||
      (fromTitle.baseUnit === "piece" &&
        (fromTitle.totalBaseQuantity ?? 1) > 1);
    if (titleIsRicher) {
      parsedPack = fromTitle;
      packSource =
        fromTitle.baseUnit === "piece"
          ? `${fromTitle.totalBaseQuantity} buc`
          : fromTitle.baseUnit === "kg"
            ? `${fromTitle.totalBaseQuantity} kg`
            : `${fromTitle.totalBaseQuantity} l`;
    }
  }
  const unitBasis: UnitBasis = input.unit_basis ?? parsedPack.unitBasis;

  const computedUnit =
    activePrice !== null && activePrice > 0
      ? computeComparisonUnitPrice(activePrice, parsedPack)
      : null;

  const scrapedUnitNum = parseRomanianNumber(input.unit_price_ron);
  const scrapedUnitPrice = parseScrapedUnitPriceText(
    input.unit_price_text,
    scrapedUnitNum
  );

  let discountPct = parseRomanianNumber(input.discount_pct);
  if (
    discountPct === null &&
    activePrice !== null &&
    regularPrice !== null &&
    regularPrice > 0 &&
    activePrice <= regularPrice
  ) {
    discountPct = round2(((regularPrice - activePrice) / regularPrice) * 100);
  } else if (discountPct !== null) {
    discountPct = Math.abs(round2(discountPct));
  }

  const loyaltyTier = inferLoyaltyTier(
    input.retailer,
    input.loyalty_tier,
    [input.loyalty_text ?? "", input.product_name].join(" ")
  );

  const sgr = detectSgrDeposit(
    input.product_name,
    packSource,
    input.category,
    input.sgr_deposit_applies,
    input.sgr_deposit_ron
  );

  const resolvedDates = resolveRomanianDateRange(
    input.raw_validity_text,
    now,
    input.valid_from ?? options.catalogValidFrom ?? null,
    input.valid_to ?? options.catalogValidTo ?? null
  );

  const validFrom = input.valid_from ?? resolvedDates.validFrom;
  const validTo = input.valid_to ?? resolvedDates.validTo;

  const finalUnitPriceRon =
    computedUnit?.priceRon ?? scrapedUnitPrice?.normalizedPriceRon ?? scrapedUnitNum;
  const finalUnitPriceText =
    input.unit_price_text?.trim() || computedUnit?.text || null;

  const normalizedImageUrl =
    input.image_url && /^https?:\/\//i.test(input.image_url.trim())
      ? input.image_url.trim()
      : null;

  return {
    candidate: {
      retailer: input.retailer,
      store_location:
        input.store_location?.trim() ||
        options.defaultStoreLocation ||
        DEFAULT_LOCATION_SCOPE.city,
      source_type: input.source_type,
      external_id: input.external_id?.trim() || null,
      product_name: input.product_name.replace(/\s+/g, " ").trim(),
      brand: input.brand?.trim() || null,
      category: input.category?.trim() || null,
      pack_size_raw: packSource,
      unit_basis: unitBasis,
      active_price_ron: activePrice,
      regular_price_ron: regularPrice,
      discount_pct: discountPct,
      unit_price_ron: finalUnitPriceRon,
      unit_price_text: finalUnitPriceText,
      loyalty_tier: loyaltyTier,
      sgr_deposit_applies: sgr.applies,
      sgr_deposit_ron: sgr.ron,
      valid_from: validFrom,
      valid_to: validTo,
      availability_status: input.availability_status ?? "available",
      image_url: normalizedImageUrl,
      source_url: input.source_url,
      scraped_at: input.scraped_at ?? now.toISOString(),
    },
    parsedPack,
    computedUnitPriceRon: computedUnit?.priceRon ?? null,
    computedUnitBasis: computedUnit?.unit ?? null,
    scrapedUnitPrice,
  };
}
