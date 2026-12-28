import type { CanonicalProduct, ParsedListItem, RawOffer } from "@/domain";
import { resolveCanonicalProductSlug } from "@/services/ingestion/canonicalMatcher";
import { normalizeForMatching } from "@/services/parser";

const SEARCH_STOP_WORDS = new Set([
  "de",
  "cu",
  "din",
  "la",
  "si",
  "in",
  "pe",
  "pentru",
  "un",
  "una",
  "o",
  "of",
  "and",
  "with",
  "the",
  "for",
  "proaspat",
  "proaspata",
  "proaspete",
  "fresh",
]);

/**
 * Bilingual Romanian/English grocery & personal care synonym groups so
 * natural user queries expand accurately without losing intent.
 */
const SYNONYM_GROUPS: readonly string[][] = [
  ["ketchup", "kechup", "checiup"],
  ["picant", "iute", "spicy", "hot"],
  ["tomate", "rosii", "bulion"],
  ["mexican", "mexico"],
  ["sampon", "shampoo"],
  ["dus", "shower"],
  ["dinti", "toothpaste", "dentara"],
  ["sapun", "soap"],
  ["deodorant", "antiperspirant"],
  ["detergent", "capsule", "lichid"],
  ["hartie", "toilet"],
  ["igienica", "toilet"],
  ["piept", "breast"],
  ["pui", "chicken"],
  ["vita", "beef"],
  ["porc", "pork"],
  ["lapte", "milk"],
  ["oua", "eggs", "egg"],
  ["unt", "butter"],
  ["iaurt", "yogurt", "yoghurt"],
  ["branza", "telemea", "cheese"],
  ["smantana", "cream"],
  ["ulei", "oil"],
  ["zahar", "sugar"],
  ["paine", "bread"],
  ["cafea", "coffee"],
  ["ceai", "tea"],
  ["orez", "rice"],
  ["paste", "spaghete", "penne", "fusilli", "pasta"],
  ["cartofi", "potatoes", "potato"],
  ["chips", "chipsuri", "snacks"],
  ["apa", "water"],
  ["bere", "beer"],
  ["suc", "juice"],
];

const SYNONYM_MAP = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const existing = new Set(SYNONYM_MAP.get(term) ?? []);
    for (const peer of group) {
      if (peer !== term) existing.add(peer);
    }
    SYNONYM_MAP.set(term, Array.from(existing));
  }
}

export interface SearchCandidateOption {
  offer: RawOffer;
  relevance_score: number;
  match_reason: string;
  pack_size_label: string;
  unit_price_label: string | null;
}

export interface ItemSearchResult {
  itemId: string;
  rawQuery: string;
  isAmbiguousMatch: boolean;
  ambiguityHint: string | null;
  aiReranked: boolean;
  candidates: SearchCandidateOption[];
}

export function tokenizeSearchText(text: string): string[] {
  return normalizeForMatching(text)
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !SEARCH_STOP_WORDS.has(tok));
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;

  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array<number>(b.length + 1).fill(0);

  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) {
      prev[j] = curr[j]!;
    }
  }
  return prev[b.length]!;
}

function tokenMatchesHaystack(
  queryToken: string,
  haystackTokens: string[]
): "exact" | "synonym" | "fuzzy" | null {
  // 1. Exact or strong prefix match
  for (const ht of haystackTokens) {
    if (ht === queryToken) return "exact";
    if (
      queryToken.length >= 4 &&
      ht.length >= 4 &&
      (ht.startsWith(queryToken) || queryToken.startsWith(ht))
    ) {
      return "exact";
    }
  }

  // 2. Synonym match
  const synonyms = SYNONYM_MAP.get(queryToken) ?? [];
  for (const syn of synonyms) {
    for (const ht of haystackTokens) {
      if (
        ht === syn ||
        (syn.length >= 4 &&
          ht.length >= 4 &&
          (ht.startsWith(syn) || syn.startsWith(ht)))
      ) {
        return "synonym";
      }
    }
  }

  // 3. Fuzzy typo tolerance (1 edit on tokens >= 5 chars)
  if (queryToken.length >= 5) {
    for (const ht of haystackTokens) {
      if (ht.length >= 5 && levenshteinDistance(queryToken, ht) <= 1) {
        return "fuzzy";
      }
    }
  }

  return null;
}

export function buildCatalogIdf(offers: RawOffer[]): Map<string, number> {
  const df = new Map<string, number>();
  const totalDocs = Math.max(1, offers.length);

  for (const offer of offers) {
    const uniqueTokens = new Set(
      tokenizeSearchText(
        [offer.raw_brand ?? "", offer.raw_title, offer.category_hint ?? ""].join(
          " "
        )
      )
    );
    for (const tok of uniqueTokens) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
  }

  const idf = new Map<string, number>();
  for (const [tok, count] of df.entries()) {
    idf.set(tok, Math.log((totalDocs + 1) / (count + 1)) + 1);
  }
  return idf;
}

export function hasSemanticConflict(queryNorm: string, offerNorm: string): boolean {
  // Prevent "pasta de dinti" <-> "pasta de tomate" <-> "paste fainoase" cross-matches
  if (queryNorm.includes("dinti") && /tomate|rosii|fainoase|spaghete|penne|tofu|vegetala/.test(offerNorm)) {
    return true;
  }
  if (
    (queryNorm.includes("tomate") || queryNorm.includes("rosii")) &&
    /dinti|colgate|oral-b|sensodyne|periu/.test(offerNorm)
  ) {
    return true;
  }
  // Prevent "oua" matching egg noodles, biscuits with eggs, egg liqueur, or surprise eggs
  if (
    /\boua?\b|\beggs?\b/.test(queryNorm) &&
    !/taitei|paste|fidea|piscoturi|ciocolata|surpriz|lichior/.test(queryNorm) &&
    /\b(cu\s+(?:\d+%?\s+)?ou[aă]?|de\s+ou[aă]?|lichior|crema|taitei|paste|fidea|piscoturi|biscuiti|surpriz[ae]|kinder|vopsea|gumi|zuru)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  // Prevent "lapte" / "milk" matching cheese, yogurt, butter, milk chocolate, or pastry cream
  if (
    /\blapte\b|\bmilk\b/.test(queryNorm) &&
    !/ciocolata|biscuiti|patiserie|corp|demachiant|branza|burrata|cascaval|telemea|iaurt|sana|kefir|smantana/.test(
      queryNorm
    ) &&
    /\b(cu\s+lapte|din\s+lapte|branza|burrata|cascaval|telemea|mozzarella|feta|iaurt|sana|kefir|ayran|smantana|unt\b|ciocolata|biscuiti|napolitane|bomboane|patiserie|corp|demachiant|solara)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  // Prevent fresh chicken breast/meat matching processed sausages, ham, pate, nuggets, or other poultry parts (drumsticks, wings, gizzards)
  if (
    /\b(piept\s+(?:de\s+)?pui|chicken\s+(?:breast|meat)|carne\s+(?:de\s+)?pui|pui|chicken)\b/.test(
      queryNorm
    ) &&
    !/crenvursti|salam|sunca|parizer|pate|rulada|snitel|nuggets|burger|carnati|supa|conserva/.test(
      queryNorm
    ) &&
    /\b(crenvursti|salam|sunca|parizer|pate|rulada|snitel|nuggets|burger|carnati|sticks|supa|conserva|paste|taitei)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  if (
    /\b(piept|breast)\b/.test(queryNorm) &&
    !/pulpe|ciocanele|drumstick|aripi|wing|pipot|inim|ficat|grill|intreg/.test(queryNorm) &&
    (/\b(pulpe|pulpa|ciocanele|aripi|aripioare|pipote|pipota|inimi|ficat|ficatei|spinari|tacam|grill|intreg|rotisat)\b/.test(
      offerNorm
    ) ||
      !/\b(piept|breast|file\s+de\s+pui|file\s+pui)\b/.test(offerNorm))
  ) {
    return true;
  }
  if (
    /\b(chicken\s+meat|chicken)\b/.test(queryNorm) &&
    !/pulpe|ciocanele|drumstick|aripi|wing|pipot|inim|ficat/.test(queryNorm) &&
    /\b(pulpe|pulpa|ciocanele|aripi|aripioare|pipote|pipota|inimi|ficat|ficatei|spinari|tacam)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  // Prevent fresh beef/pork meat matching tripe, ground meat, or deli meats unless explicitly requested
  if (
    /\b(beef|carne\s+(?:de\s+)?vita|pulpa\s+(?:de\s+)?vita)\b/.test(
      queryNorm
    ) &&
    !/burta|tocat|ground|minced|crenvursti|salam|pate|conserva/.test(queryNorm) &&
    /\b(burta|tocata|tocat|crenvursti|salam|parizer|pate|conserva)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  // Prevent "unt" / "butter" matching peanut butter, body butter, lard, or butter pastries
  if (
    /\b(unt|butter)\b/.test(queryNorm) &&
    !/arahide|corp|croissant|foitaj|saratele|biscuiti|prajitura/.test(queryNorm) &&
    /\b(arahide|corp|cu\s+unt|croissant|foitaj|saratele|biscuiti|prajitura|untura)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  // Prevent "cartofi" / "potatoes" matching potato bread, potato flakes, chips, or frozen wedges
  if (
    /\b(cartofi|potato|potatoes)\b/.test(queryNorm) &&
    !/paine|chifla|fulgi|chips|wedges|prajiti|congelat/.test(queryNorm) &&
    /\b(paine|chifla|fulgi\s+de\s+cartofi|chips|chipsuri|gnocchi|wedges|prajiti)\b/.test(
      offerNorm
    )
  ) {
    return true;
  }
  return false;
}

function formatPackSizeLabel(offer: RawOffer): string {
  return `${offer.pack_size_value} ${offer.pack_size_unit}`;
}

function formatUnitPriceLabel(offer: RawOffer): string | null {
  if (offer.normalized_unit_price_ron === null || !offer.normalized_unit) {
    return null;
  }
  return `${offer.normalized_unit_price_ron.toFixed(2)} RON/${offer.normalized_unit}`;
}

function toComparableBaseGramsOrMl(
  value: number,
  unit: string
): { dim: "mass" | "vol" | "count"; amount: number } | null {
  if (unit === "kg") return { dim: "mass", amount: value * 1000 };
  if (unit === "g") return { dim: "mass", amount: value };
  if (unit === "l") return { dim: "vol", amount: value * 1000 };
  if (unit === "ml") return { dim: "vol", amount: value };
  if (unit === "buc" || unit === "pack") return { dim: "count", amount: value };
  return null;
}

export interface SearchCandidatesOptions {
  canonicalProducts?: CanonicalProduct[];
  idfMap?: Map<string, number>;
  maxResults?: number;
  /** When true, searches across all brands to find the cheapest equivalent product. */
  ignoreBrands?: boolean;
}

/**
 * Smart hybrid search combining IDF-weighted tokens, Romanian/English synonyms,
 * fuzzy typo tolerance, brand protection, canonical alignment, pack-size affinity,
 * and automatic ambiguity detection so users can pick the exact product they want.
 */
export function searchCandidatesForItem(
  item: ParsedListItem,
  eligibleOffers: RawOffer[],
  options: SearchCandidatesOptions = {}
): ItemSearchResult {
  if (item.is_ambiguous) {
    return {
      itemId: item.id,
      rawQuery: item.raw_text,
      isAmbiguousMatch: true,
      ambiguityHint: item.ambiguity_reason,
      aiReranked: false,
      candidates: [],
    };
  }

  const maxResults = options.maxResults ?? 8;
  const idfMap = options.idfMap ?? buildCatalogIdf(eligibleOffers);
  const canonicalProducts = options.canonicalProducts ?? [];

  const queryNorm = normalizeForMatching(item.normalized_query);
  const queryTokens = tokenizeSearchText(item.normalized_query);

  if (queryTokens.length === 0) {
    return {
      itemId: item.id,
      rawQuery: item.raw_text,
      isAmbiguousMatch: false,
      ambiguityHint: null,
      aiReranked: false,
      candidates: [],
    };
  }

  const defaultIdf = Math.log(eligibleOffers.length + 2) + 1;
  const totalQueryWeight = queryTokens.reduce(
    (sum, tok) => sum + (idfMap.get(tok) ?? defaultIdf),
    0
  );

  const requestedDim = toComparableBaseGramsOrMl(item.quantity, item.unit);
  const explicitSizeRequested = item.unit !== "buc" || item.quantity > 1;

  const scored: SearchCandidateOption[] = [];

  for (const offer of eligibleOffers) {
    const offerText = [offer.raw_brand ?? "", offer.raw_title].join(" ");
    const offerNorm = normalizeForMatching(offerText);

    if (hasSemanticConflict(queryNorm, offerNorm)) {
      continue;
    }

    // Do not cross-match liquid queries (L/ml) with solid mass items (kg/g) or vice versa
    const reqIsMass = item.unit === "kg" || item.unit === "g";
    const reqIsVol = item.unit === "l" || item.unit === "ml";
    const offIsMass = offer.pack_size_unit === "kg" || offer.pack_size_unit === "g";
    const offIsVol = offer.pack_size_unit === "l" || offer.pack_size_unit === "ml";
    if ((reqIsMass && offIsVol) || (reqIsVol && offIsMass)) {
      continue;
    }

    // Strict brand enforcement ONLY when ignoreBrands is false and user named a brand
    if (!options.ignoreBrands && item.brand_preference !== null) {
      const brandNorm = normalizeForMatching(item.brand_preference);
      if (!offerNorm.includes(brandNorm)) {
        continue;
      }
    }

    const offerTokens = tokenizeSearchText(
      [offerText, offer.category_hint ?? ""].join(" ")
    );
    const titleTokens = tokenizeSearchText(offerText);

    let matchedWeight = 0;
    let exactMatches = 0;
    let synonymMatches = 0;
    let fuzzyMatches = 0;
    let titleDirectHits = 0;

    for (const qTok of queryTokens) {
      const weight = idfMap.get(qTok) ?? defaultIdf;
      const inTitle = tokenMatchesHaystack(qTok, titleTokens);
      const inAny = inTitle ?? tokenMatchesHaystack(qTok, offerTokens);

      if (inAny === "exact") {
        matchedWeight += weight;
        exactMatches += 1;
        if (inTitle) titleDirectHits += 1;
      } else if (inAny === "synonym") {
        matchedWeight += weight * 0.88;
        synonymMatches += 1;
        if (inTitle) titleDirectHits += 1;
      } else if (inAny === "fuzzy") {
        matchedWeight += weight * 0.78;
        fuzzyMatches += 1;
        if (inTitle) titleDirectHits += 1;
      }
    }

    const matchedTokenCount = exactMatches + synonymMatches + fuzzyMatches;
    const tokenRatio = matchedTokenCount / queryTokens.length;
    const weightedCoverage =
      totalQueryWeight > 0 ? matchedWeight / totalQueryWeight : 0;

    // Require meaningful title overlap so category-only matches don't pollute results
    if (titleDirectHits === 0) continue;
    if (queryTokens.length === 1 && matchedTokenCount < 1) continue;
    if (queryTokens.length === 2 && tokenRatio < 0.99 && weightedCoverage < 0.7) {
      continue;
    }
    if (queryTokens.length >= 3 && tokenRatio < 0.5 && weightedCoverage < 0.55) {
      continue;
    }

    let score = weightedCoverage * 62;
    const reasons: string[] = [];

    // Full phrase bonus
    if (offerNorm.includes(queryNorm)) {
      score += 22;
      reasons.push("Exact phrase match");
    } else if (tokenRatio === 1) {
      score += 14;
      reasons.push("All terms matched");
    }

    // Brand preference bonus
    if (item.brand_preference !== null) {
      score += 12;
      reasons.push(`Brand: ${item.brand_preference}`);
    }

    // Canonical staple alignment check
    if (canonicalProducts.length > 0 && item.cut_or_variant) {
      const resolvedSlug =
        offer.canonical_product_slug ??
        resolveCanonicalProductSlug(offer, canonicalProducts);
      if (resolvedSlug) {
        score += 10;
        reasons.push("Core staple match");
      }
    }

    // Pack-size proximity bonus when user typed a specific weight/volume
    if (explicitSizeRequested && requestedDim) {
      const offerDim = toComparableBaseGramsOrMl(
        offer.pack_size_value,
        offer.pack_size_unit
      );
      if (offerDim && offerDim.dim === requestedDim.dim) {
        const diffRatio =
          Math.abs(offerDim.amount - requestedDim.amount) /
          Math.max(1, requestedDim.amount);
        if (diffRatio <= 0.15) {
          score += 10;
          reasons.push("Exact pack size");
        } else if (diffRatio <= 0.4) {
          score += 4;
        }
      }
    }

    // Slight penalty for single-word queries matching inside a long composite title
    if (queryTokens.length === 1 && titleTokens.length > 5) {
      score -= 6;
    }

    if (synonymMatches > 0 && reasons.length === 0) {
      reasons.push("Synonym match");
    }
    if (fuzzyMatches > 0) {
      reasons.push("Typo-tolerant match");
    }

    const clampedScore = Math.max(1, Math.min(100, Math.round(score)));
    if (clampedScore < 35) continue;

    scored.push({
      offer,
      relevance_score: clampedScore,
      match_reason:
        reasons.length > 0 ? reasons.join(" · ") : "Keyword relevance match",
      pack_size_label: formatPackSizeLabel(offer),
      unit_price_label: formatUnitPriceLabel(offer),
    });
  }

  // Sort primarily by relevance score (descending), then by lowest unit/effective price
  scored.sort((a, b) => {
    if (Math.abs(b.relevance_score - a.relevance_score) >= 3) {
      return b.relevance_score - a.relevance_score;
    }
    const unitA = a.offer.normalized_unit_price_ron ?? a.offer.effective_price_ron;
    const unitB = b.offer.normalized_unit_price_ron ?? b.offer.effective_price_ron;
    if (unitA !== unitB) return unitA - unitB;
    return a.offer.effective_price_ron - b.offer.effective_price_ron;
  });

  const topCandidates = scored.slice(0, maxResults);

  // Detect ambiguity: >= 2 distinct product titles/sizes with competitive relevance scores
  let isAmbiguousMatch = false;
  let ambiguityHint: string | null = null;

  if (topCandidates.length >= 2) {
    const topScore = topCandidates[0]!.relevance_score;
    const closeContenders = topCandidates.filter(
      (c) => topScore - c.relevance_score <= 22
    );
    const distinctVariants = new Set(
      closeContenders.map((c) =>
        normalizeForMatching(`${c.offer.raw_title}|${c.pack_size_label}`)
      )
    );

    if (distinctVariants.size >= 2) {
      isAmbiguousMatch = true;
      const previewList = closeContenders
        .slice(0, 3)
        .map((c) => `${c.offer.raw_title} (${c.offer.effective_price_ron.toFixed(2)} RON)`)
        .join(" / ");
      ambiguityHint = `Multiple matching products found (${distinctVariants.size} variants) — pick the exact one you want: ${previewList}`;
    }
  }

  return {
    itemId: item.id,
    rawQuery: item.raw_text,
    isAmbiguousMatch,
    ambiguityHint,
    aiReranked: false,
    candidates: topCandidates,
  };
}

/**
 * Searches matching equivalent products independently inside EACH retailer so
 * a high-SKU retailer (e.g. Carrefour) can never crowd out equivalents in Lidl,
 * Kaufland, or Profi.
 */
export function searchEquivalentsPerRetailer(
  item: ParsedListItem,
  eligibleOffers: RawOffer[],
  options: SearchCandidatesOptions & { perRetailerLimit?: number } = {}
): ItemSearchResult {
  if (item.is_ambiguous) {
    return searchCandidatesForItem(item, eligibleOffers, options);
  }

  const perRetailerLimit = options.perRetailerLimit ?? 6;
  const maxResults = options.maxResults ?? 20;
  const idfMap = options.idfMap ?? buildCatalogIdf(eligibleOffers);

  const byRetailer = new Map<string, RawOffer[]>();
  for (const offer of eligibleOffers) {
    const list = byRetailer.get(offer.retailer_slug) ?? [];
    list.push(offer);
    byRetailer.set(offer.retailer_slug, list);
  }

  const pooled: SearchCandidateOption[] = [];
  for (const retailerOffers of byRetailer.values()) {
    const sub = searchCandidatesForItem(item, retailerOffers, {
      ...options,
      idfMap,
      maxResults: perRetailerLimit,
    });
    pooled.push(...sub.candidates);
  }

  // Keep best equivalents from every retailer, sorted by relevance then lowest unit price
  pooled.sort((a, b) => {
    if (Math.abs(b.relevance_score - a.relevance_score) >= 5) {
      return b.relevance_score - a.relevance_score;
    }
    const unitA = a.offer.normalized_unit_price_ron ?? a.offer.effective_price_ron;
    const unitB = b.offer.normalized_unit_price_ron ?? b.offer.effective_price_ron;
    if (unitA !== unitB) return unitA - unitB;
    return a.offer.effective_price_ron - b.offer.effective_price_ron;
  });

  const topCandidates = pooled.slice(0, maxResults);

  let isAmbiguousMatch = false;
  let ambiguityHint: string | null = null;
  if (topCandidates.length >= 2) {
    const topScore = topCandidates[0]!.relevance_score;
    const close = topCandidates.filter((c) => topScore - c.relevance_score <= 18);
    const distinctVariants = new Set(
      close.map((c) =>
        normalizeForMatching(`${c.offer.raw_title}|${c.pack_size_label}`)
      )
    );
    if (distinctVariants.size >= 2) {
      isAmbiguousMatch = true;
      ambiguityHint = `Comparing ${distinctVariants.size} equivalent products across stores (cheapest per shop selected automatically).`;
    }
  }

  return {
    itemId: item.id,
    rawQuery: item.raw_text,
    isAmbiguousMatch,
    ambiguityHint,
    aiReranked: false,
    candidates: topCandidates,
  };
}
