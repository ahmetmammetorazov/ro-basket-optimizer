import type { CanonicalProduct, RawOffer } from "@/domain";
import { normalizeForMatching, parseGroceryList } from "@/services/parser";

const VARIANT_DEFAULT_SLUG: Record<string, string> = {
  milk: "lapte-3-5-1l",
  beef_thigh: "carne-vita-pulpa-kg",
  ground_beef: "carne-vita-tocata-500g",
  chicken_breast: "piept-pui-dezosat-kg",
  chicken_drumsticks: "pulpe-pui-inferioare-kg",
  paprika_chips: "lays-paprika-140g",
  yogurt: "iaurt-natural-400g",
  butter: "unt-82-200g",
  telemea_cheese: "telemea-vaca-300g",
  sour_cream: "smantana-20-400g",
  eggs: "oua-m-10buc",
  bread: "paine-feliata-500g",
  sunflower_oil: "ulei-floarea-soarelui-1l",
  sugar: "zahar-alb-1kg",
  potatoes: "cartofi-albi-kg",
};

/**
 * Guards against Romanian compound/ingredient phrases where a staple noun
 * appears only as a secondary ingredient (e.g., "tăiței cu ouă" is pasta, NOT eggs;
 * "ciocolată cu lapte" is chocolate, NOT milk; "biscuiți cu unt" is biscuits, NOT butter).
 */
const FALSE_POSITIVE_GUARD_BY_SLUG: Record<string, RegExp> = {
  "oua-m-10buc":
    /\b(cu\s+(?:\d+%?\s+)?ou[aă]?|de\s+ou[aă]?|lichior|crema|taitei|paste|fidea|macaroane|spaghete|cozonac|prajitura|biscuiti|piscoturi|vopsea|ciocolata|surpriz[ae]|kinder|gumi|jeleu|jucarie|zuru)\b/i,
  "lapte-3-5-1l":
    /\b(cu lapte|din lapte|branza|burrata|cascaval|telemea|mozzarella|feta|iaurt|smantana|kefir|sana|ayran|unt\b|ciocolata|biscuiti|napolitane|bomboane|prajitura|cafea|cappuccino|crema|sos|praf|condensat|vegetal|soia|ovaz|migdale|cocos|patiserie|corp|demachiant|solara)\b/i,
  "zuzu-lapte-3-5-1l":
    /\b(iaurt|smantana|unt|kefir|sana|ayran|crema|branza)\b/i,
  "unt-82-200g":
    /\b(cu unt|biscuiti|croissant|foitaj|saratele|prajitura|corn|unt de arahide|unt arahide|unt corp|crema|untura)\b/i,
  "piept-pui-dezosat-kg":
    /\b(cu pui|aroma de pui|gust de pui|aripi|aripioare|pulpe|pulpa|ciocanele|pipote|pipota|inimi|ficat|ficatei|crenvursti|salam|sunca|parizer|carnati|sticks|nuggets|snitel|rulada|supa|pate|conserva|asortat|mazare|orez|noodles|taitei|hrana|pisici|caini|condiment)\b/i,
  "carne-vita-pulpa-kg":
    /\b(cu vita|aroma de vita|gust de vita|supa|pate|conserva|burta|tocata|tocat|crenvursti|salam|caini|pisici|hrana)\b/i,
  "cartofi-albi-kg":
    /\b(cu cartofi|fulgi de cartofi|paine|chifla|chips|chipsuri|piure instant|supa|salata|gnocchi)\b/i,
  "zahar-alb-1kg":
    /\b(fara zahar|cu zahar|vanilat|pudra|brun|cubic|bomboane|ciocolata|sirop)\b/i,
  "ulei-floarea-soarelui-1l":
    /\b(in ulei|cu ulei|masline|olive|cocos|samburi|dovleac|corp|par|motor|esential)\b/i,
};

function isBlockedFalsePositive(slug: string, combinedText: string): boolean {
  const guard = FALSE_POSITIVE_GUARD_BY_SLUG[slug];
  return guard ? guard.test(combinedText) : false;
}

/**
 * Resolves a canonical_product_slug for a real OCR-extracted or web-scraped RawOffer
 * so it can be compared apples-to-apples across Lidl, Kaufland, Carrefour, and Profi.
 */
export function resolveCanonicalProductSlug(
  offer: RawOffer,
  canonicalProducts: CanonicalProduct[]
): string | null {
  const validSlugs = new Set(canonicalProducts.map((p) => p.slug));
  const combinedText = normalizeForMatching(
    [offer.raw_brand ?? "", offer.raw_title].join(" ")
  );

  if (
    offer.canonical_product_slug &&
    validSlugs.has(offer.canonical_product_slug) &&
    !isBlockedFalsePositive(offer.canonical_product_slug, combinedText)
  ) {
    return offer.canonical_product_slug;
  }

  // 1. Brand-specific canonical matches first (e.g., Zuzu Milk, Lay's Paprika)
  if (
    combinedText.includes("zuzu") &&
    combinedText.includes("lapte") &&
    !isBlockedFalsePositive("zuzu-lapte-3-5-1l", combinedText)
  ) {
    return validSlugs.has("zuzu-lapte-3-5-1l") ? "zuzu-lapte-3-5-1l" : null;
  }
  if (
    (combinedText.includes("lay's") || combinedText.includes("lays")) &&
    combinedText.includes("paprika")
  ) {
    return validSlugs.has("lays-paprika-140g") ? "lays-paprika-140g" : null;
  }

  // 2. Reuse Step 4 parser intent rules on the OCR/scraped product title
  const parsed = parseGroceryList(offer.raw_title)[0];
  if (parsed?.cut_or_variant && VARIANT_DEFAULT_SLUG[parsed.cut_or_variant]) {
    const candidateSlug = VARIANT_DEFAULT_SLUG[parsed.cut_or_variant]!;
    if (
      validSlugs.has(candidateSlug) &&
      !isBlockedFalsePositive(candidateSlug, combinedText)
    ) {
      return candidateSlug;
    }
  }

  // 3. Fallback alias match against CanonicalProduct aliases
  for (const product of canonicalProducts) {
    if (isBlockedFalsePositive(product.slug, combinedText)) {
      continue;
    }
    if (
      product.brand &&
      !combinedText.includes(normalizeForMatching(product.brand))
    ) {
      continue;
    }
    const matched = product.aliases.some((alias) =>
      combinedText.includes(normalizeForMatching(alias))
    );
    if (matched) {
      return product.slug;
    }
  }

  return null;
}

export function enrichOfferWithCanonicalSlug(
  offer: RawOffer,
  canonicalProducts: CanonicalProduct[]
): RawOffer {
  const slug = resolveCanonicalProductSlug(offer, canonicalProducts);
  return {
    ...offer,
    canonical_product_slug: slug,
  };
}
