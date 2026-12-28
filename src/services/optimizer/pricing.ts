import { normalizeOfferUnitPrice } from "@/adapters";
import type {
  CanonicalProduct,
  LocationScope,
  MatchedBasketLine,
  MeasurementUnit,
  ParsedListItem,
  RawOffer,
  StoreScope,
} from "@/domain";
import { normalizeForMatching } from "@/services/parser";

const VARIANT_TO_CANONICAL_SLUGS: Record<string, string[]> = {
  milk: ["lapte-3-5-1l", "zuzu-lapte-3-5-1l"],
  beef_thigh: ["carne-vita-pulpa-kg"],
  ground_beef: ["carne-vita-tocata-500g"],
  chicken_breast: ["piept-pui-dezosat-kg"],
  chicken_drumsticks: ["pulpe-pui-inferioare-kg"],
  paprika_chips: ["lays-paprika-140g"],
  yogurt: ["iaurt-natural-400g"],
  butter: ["unt-82-200g"],
  telemea_cheese: ["telemea-vaca-300g"],
  sour_cream: ["smantana-20-400g"],
  eggs: ["oua-m-10buc"],
  bread: ["paine-feliata-500g"],
  sunflower_oil: ["ulei-floarea-soarelui-1l"],
  sugar: ["zahar-alb-1kg"],
  potatoes: ["cartofi-albi-kg"],
};

const KNOWN_STORE_BRANDS = new Set([
  "pilos",
  "k-classic",
  "k-purland",
  "carrefour classic",
  "proxi",
  "piata lidl",
  "camara noastra",
  "vreau din romania",
  "drag de romania",
  "filiera calitatii",
  "profi",
]);

const SCOPE_RANK: Record<StoreScope, number> = {
  branch_verified: 3,
  ploiesti_city_flyer: 2,
  chain_flyer_unverified_local: 1,
};

export function roundRon(value: number): number {
  return Math.round(value * 100) / 100;
}

export function sumRon(values: number[]): number {
  const totalBani = values.reduce((acc, v) => acc + Math.round(v * 100), 0);
  return totalBani / 100;
}

export function isOfferEligible(
  offer: RawOffer,
  location: LocationScope,
  now: Date
): boolean {
  if (offer.in_stock_status === "out_of_stock") {
    return false;
  }

  if (
    offer.provenance.county_code !== location.county_code ||
    offer.provenance.city !== location.city
  ) {
    return false;
  }

  const nowMs = now.getTime();
  const validFromMs = Date.parse(offer.provenance.valid_from);
  const validToMs = Date.parse(offer.provenance.valid_to);

  if (Number.isNaN(validFromMs) || Number.isNaN(validToMs)) {
    return false;
  }

  return nowMs >= validFromMs && nowMs <= validToMs;
}

function isStoreBrandOffer(
  offer: RawOffer,
  product: CanonicalProduct
): boolean {
  if (product.is_store_brand) {
    return true;
  }
  if (!offer.raw_brand) {
    return false;
  }
  return KNOWN_STORE_BRANDS.has(normalizeForMatching(offer.raw_brand));
}

function matchesBrandPreference(
  brandPreference: string,
  offer: RawOffer,
  product: CanonicalProduct
): boolean {
  const target = normalizeForMatching(brandPreference);
  const candidates = [offer.raw_brand, product.brand, offer.raw_title].filter(
    (v): v is string => Boolean(v)
  );
  return candidates.some((c) => normalizeForMatching(c).includes(target));
}

export function findMatchingCanonicalSlugs(
  item: ParsedListItem,
  canonicalProducts: CanonicalProduct[]
): Set<string> {
  if (item.is_ambiguous) {
    return new Set();
  }

  const slugs = new Set<string>();

  if (item.cut_or_variant && VARIANT_TO_CANONICAL_SLUGS[item.cut_or_variant]) {
    for (const slug of VARIANT_TO_CANONICAL_SLUGS[item.cut_or_variant]!) {
      slugs.add(slug);
    }
  }

  if (slugs.size === 0) {
    const queryNorm = normalizeForMatching(item.normalized_query);
    for (const product of canonicalProducts) {
      const aliasMatch = product.aliases.some(
        (alias) => normalizeForMatching(alias) === queryNorm
      );
      const nameMatch =
        normalizeForMatching(product.name_ro).includes(queryNorm) ||
        normalizeForMatching(product.name_en).includes(queryNorm);
      if (aliasMatch || nameMatch) {
        slugs.add(product.slug);
      }
    }
  }

  return slugs;
}

interface FulfillmentPlan {
  packsToBuy: number;
  fulfilledQuantity: number;
  fulfilledUnit: MeasurementUnit;
}

function toGrams(value: number, unit: MeasurementUnit): number | null {
  if (unit === "kg") return value * 1000;
  if (unit === "g") return value;
  return null;
}

function toMilliliters(value: number, unit: MeasurementUnit): number | null {
  if (unit === "l") return value * 1000;
  if (unit === "ml") return value;
  return null;
}

function computeFulfillment(
  item: ParsedListItem,
  offer: RawOffer
): FulfillmentPlan {
  if (offer.pricing_mode === "per_kg_variable") {
    const reqGrams = toGrams(item.quantity, item.unit);
    const offerGrams = toGrams(offer.pack_size_value, offer.pack_size_unit);
    if (reqGrams !== null && offerGrams !== null) {
      const packs = Number((reqGrams / offerGrams).toFixed(4));
      return {
        packsToBuy: packs,
        fulfilledQuantity: item.quantity,
        fulfilledUnit: item.unit,
      };
    }

    return {
      packsToBuy: item.quantity,
      fulfilledQuantity: Number(
        (item.quantity * offer.pack_size_value).toFixed(4)
      ),
      fulfilledUnit: offer.pack_size_unit,
    };
  }

  // Fixed-pack items
  if (item.unit === "buc" || item.unit === "pack") {
    if (offer.pack_size_unit === "buc" && offer.pack_size_value > 1) {
      const packsToBuy = Math.max(
        1,
        Math.ceil(item.quantity / offer.pack_size_value)
      );
      return {
        packsToBuy,
        fulfilledQuantity: packsToBuy * offer.pack_size_value,
        fulfilledUnit: "buc",
      };
    }

    const packsToBuy = Math.max(1, Math.ceil(item.quantity));
    return {
      packsToBuy,
      fulfilledQuantity: Number(
        (packsToBuy * offer.pack_size_value).toFixed(4)
      ),
      fulfilledUnit: offer.pack_size_unit,
    };
  }

  const reqGrams = toGrams(item.quantity, item.unit);
  const packGrams = toGrams(offer.pack_size_value, offer.pack_size_unit);
  if (reqGrams !== null && packGrams !== null) {
    const packsToBuy = Math.max(1, Math.ceil(reqGrams / packGrams));
    return {
      packsToBuy,
      fulfilledQuantity: Number(
        (packsToBuy * offer.pack_size_value).toFixed(4)
      ),
      fulfilledUnit: offer.pack_size_unit,
    };
  }

  const reqMl = toMilliliters(item.quantity, item.unit);
  const packMl = toMilliliters(offer.pack_size_value, offer.pack_size_unit);
  if (reqMl !== null && packMl !== null) {
    const packsToBuy = Math.max(1, Math.ceil(reqMl / packMl));
    return {
      packsToBuy,
      fulfilledQuantity: Number(
        (packsToBuy * offer.pack_size_value).toFixed(4)
      ),
      fulfilledUnit: offer.pack_size_unit,
    };
  }

  const packsToBuy = Math.max(1, Math.ceil(item.quantity));
  return {
    packsToBuy,
    fulfilledQuantity: Number((packsToBuy * offer.pack_size_value).toFixed(4)),
    fulfilledUnit: offer.pack_size_unit,
  };
}

export interface PriceOfferOptions {
  includeLoyaltyPromos: boolean;
}

export function priceOfferForItem(
  item: ParsedListItem,
  offer: RawOffer,
  product: CanonicalProduct,
  options: PriceOfferOptions
): MatchedBasketLine {
  const fulfillment = computeFulfillment(item, offer);

  const hasPromo = offer.promo_price_ron !== null;
  const meetsMinQty = fulfillment.packsToBuy >= offer.min_quantity;
  const meetsLoyalty = !offer.loyalty_required || options.includeLoyaltyPromos;
  const promoApplies = hasPromo && meetsMinQty && meetsLoyalty;

  const appliedUnitPriceRon = promoApplies
    ? offer.promo_price_ron!
    : offer.regular_price_ron;

  const normalized = normalizeOfferUnitPrice({
    effective_price_ron: appliedUnitPriceRon,
    pack_size_value: offer.pack_size_value,
    pack_size_unit: offer.pack_size_unit,
    pricing_mode: offer.pricing_mode,
  });

  const lineTotalRon = roundRon(fulfillment.packsToBuy * appliedUnitPriceRon);
  const regularLineTotalRon = roundRon(
    fulfillment.packsToBuy * offer.regular_price_ron
  );
  const lineSavingsRon = Math.max(
    0,
    roundRon(regularLineTotalRon - lineTotalRon)
  );

  const storeBrand = isStoreBrandOffer(offer, product);
  let matchType: MatchedBasketLine["match_type"] = "exact";
  if (item.brand_preference !== null) {
    matchType = "exact";
  } else if (storeBrand) {
    matchType = "store_brand_equivalent";
  } else {
    matchType = "category_best_value";
  }

  return {
    requested_item_id: item.id,
    raw_text: item.raw_text,
    canonical_product_slug: product.slug,
    canonical_product_name: product.name_ro,
    retailer_slug: offer.retailer_slug,
    store_branch_id: offer.store_branch_id,
    offer_external_id: offer.external_id,
    matched_title: offer.raw_title,
    match_type: matchType,
    requested_quantity: item.quantity,
    requested_unit: item.unit,
    packs_to_buy: fulfillment.packsToBuy,
    fulfilled_quantity: fulfillment.fulfilledQuantity,
    fulfilled_unit: fulfillment.fulfilledUnit,
    unit_price_ron: appliedUnitPriceRon,
    normalized_unit_price_ron: normalized.normalized_unit_price_ron,
    normalized_unit: normalized.normalized_unit,
    line_total_ron: lineTotalRon,
    regular_line_total_ron: regularLineTotalRon,
    line_savings_ron: lineSavingsRon,
    loyalty_required: promoApplies ? offer.loyalty_required : false,
    loyalty_program: promoApplies ? offer.loyalty_program : null,
    promo_type: promoApplies ? offer.provenance.promo_type : "none",
    store_scope: offer.provenance.store_scope,
    source_type: offer.provenance.source_type,
    fetched_at: offer.provenance.fetched_at,
    valid_to: offer.provenance.valid_to,
    confidence_score: offer.provenance.confidence_score,
  };
}

export function compareMatchedLines(
  a: MatchedBasketLine,
  b: MatchedBasketLine
): number {
  if (a.line_total_ron !== b.line_total_ron) {
    return a.line_total_ron - b.line_total_ron;
  }
  if (a.normalized_unit_price_ron !== b.normalized_unit_price_ron) {
    return a.normalized_unit_price_ron - b.normalized_unit_price_ron;
  }
  if (a.confidence_score !== b.confidence_score) {
    return b.confidence_score - a.confidence_score;
  }
  const scopeDelta = SCOPE_RANK[b.store_scope] - SCOPE_RANK[a.store_scope];
  if (scopeDelta !== 0) {
    return scopeDelta;
  }
  if (a.loyalty_required !== b.loyalty_required) {
    return a.loyalty_required ? 1 : -1;
  }
  return a.retailer_slug.localeCompare(b.retailer_slug);
}

export function findCandidateLinesForItem(
  item: ParsedListItem,
  eligibleOffers: RawOffer[],
  productBySlug: Map<string, CanonicalProduct>,
  canonicalProducts: CanonicalProduct[],
  options: PriceOfferOptions
): MatchedBasketLine[] {
  const matchingSlugs = findMatchingCanonicalSlugs(item, canonicalProducts);
  if (matchingSlugs.size === 0) {
    return [];
  }

  const lines: MatchedBasketLine[] = [];

  for (const offer of eligibleOffers) {
    if (
      !offer.canonical_product_slug ||
      !matchingSlugs.has(offer.canonical_product_slug)
    ) {
      continue;
    }

    const product = productBySlug.get(offer.canonical_product_slug);
    if (!product) {
      continue;
    }

    if (item.brand_preference !== null) {
      if (!matchesBrandPreference(item.brand_preference, offer, product)) {
        continue;
      }
    } else if (
      !item.allow_store_brand_equivalent &&
      isStoreBrandOffer(offer, product)
    ) {
      continue;
    }

    lines.push(priceOfferForItem(item, offer, product, options));
  }

  return lines.sort(compareMatchedLines);
}
