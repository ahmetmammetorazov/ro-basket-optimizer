import {
  DEFAULT_LOCATION_SCOPE,
  RETAILER_METADATA,
  SUPPORTED_RETAILERS,
  type DataSourceMode,
} from "@/config/location";
import {
  BasketOptimizationResultSchema,
  type BasketOptimizationResult,
  type CanonicalProduct,
  type ItemStoreComparison,
  type LocationScope,
  type MatchedBasketLine,
  type OptimizationWarning,
  type ParsedListItem,
  type RawOffer,
  type RetailerSlug,
  type SingleStoreOption,
  type SplitBasketOption,
  type SplitRetailerBucket,
  type StoreBranch,
} from "@/domain";
import {
  compareMatchedLines,
  findCandidateLinesForItem,
  isOfferEligible,
  priceOfferForItem,
  roundRon,
  sumRon,
} from "./pricing";
import { recommendBestTrip } from "./tripRouting";

export interface OptimizeBasketInput {
  items: ParsedListItem[];
  offers: RawOffer[];
  canonicalProducts: CanonicalProduct[];
  stores?: StoreBranch[];
  location?: LocationScope;
  dataSourceMode?: DataSourceMode;
  now?: Date;
  includeLoyaltyPromos?: boolean;
  /** When true, compares all brands in each store and picks the cheapest equivalent for the requested quantity. */
  ignoreBrands?: boolean;
  /** Optional user-pinned offers (`itemId -> offer.external_id`) chosen via disambiguation picker. */
  selectedOfferIds?: Record<string, string>;
  /** Optional pre-ranked offers from Smart/AI search (`itemId -> RawOffer[]`). */
  searchRankedOffersByItemId?: Map<string, RawOffer[]>;
  /** Minimum extra RON saved required to justify adding an extra store stop (capped at 1 RON inside walking retail parks). */
  minSavingsPerExtraStopRon?: number;
  staleAfterHours?: number;
  expiringSoonHours?: number;
  lowConfidenceThreshold?: number;
}

function getFetchedAtBounds(lines: MatchedBasketLine[]): {
  oldest: string | null;
  latest: string | null;
} {
  if (lines.length === 0) {
    return { oldest: null, latest: null };
  }

  let oldestLine = lines[0]!;
  let latestLine = lines[0]!;

  for (const line of lines.slice(1)) {
    if (Date.parse(line.fetched_at) < Date.parse(oldestLine.fetched_at)) {
      oldestLine = line;
    }
    if (Date.parse(line.fetched_at) > Date.parse(latestLine.fetched_at)) {
      latestLine = line;
    }
  }

  return {
    oldest: oldestLine.fetched_at,
    latest: latestLine.fetched_at,
  };
}

function addWarningUnique(
  warnings: OptimizationWarning[],
  seenKeys: Set<string>,
  warning: OptimizationWarning
) {
  const key = [
    warning.code,
    warning.item_id ?? "",
    warning.retailer_slug ?? "",
    warning.offer_external_id ?? "",
  ].join("|");

  if (!seenKeys.has(key)) {
    seenKeys.add(key);
    warnings.push(warning);
  }
}

export function optimizeBasket(
  input: OptimizeBasketInput
): BasketOptimizationResult {
  const location = input.location ?? DEFAULT_LOCATION_SCOPE;
  const dataSourceMode = input.dataSourceMode ?? "fixture";
  const now = input.now ?? new Date();
  const includeLoyaltyPromos = input.includeLoyaltyPromos ?? true;
  const ignoreBrands = input.ignoreBrands ?? false;
  const staleAfterMs = (input.staleAfterHours ?? 72) * 3600 * 1000;
  const expiringSoonMs = (input.expiringSoonHours ?? 24) * 3600 * 1000;
  const lowConfidenceThreshold = input.lowConfidenceThreshold ?? 0.8;

  const productBySlug = new Map(
    input.canonicalProducts.map((product) => [product.slug, product])
  );
  const branchById = new Map(
    (input.stores ?? []).map((store) => [store.id, store])
  );
  const primaryBranchByRetailer = new Map<RetailerSlug, StoreBranch>();
  for (const store of input.stores ?? []) {
    if (store.is_active && !primaryBranchByRetailer.has(store.retailer_slug)) {
      primaryBranchByRetailer.set(store.retailer_slug, store);
    }
  }

  const eligibleOffers = input.offers.filter((offer) =>
    isOfferEligible(offer, location, now)
  );

  // Compute candidate offers per requested item (respecting user-pinned selections & smart/AI search rankings)
  const candidatesByItemId = new Map<string, MatchedBasketLine[]>();
  const unmatchedItemIds: string[] = [];
  const offerByExternalId = new Map(
    eligibleOffers.map((offer) => [offer.external_id, offer])
  );

  for (const item of input.items) {
    const pinnedOfferId = input.selectedOfferIds?.[item.id];
    if (pinnedOfferId) {
      const pinnedOffer = offerByExternalId.get(pinnedOfferId);
      if (pinnedOffer) {
        const product =
          (pinnedOffer.canonical_product_slug
            ? productBySlug.get(pinnedOffer.canonical_product_slug)
            : undefined) ?? {
            id: `adhoc-${pinnedOffer.external_id}`,
            slug:
              pinnedOffer.canonical_product_slug ??
              `adhoc-${pinnedOffer.external_id}`,
            name_ro: pinnedOffer.raw_title,
            name_en: pinnedOffer.raw_title,
            brand: pinnedOffer.raw_brand,
            is_store_brand: false,
            store_brand_retailer: null,
            category: pinnedOffer.category_hint ?? "grocery",
            subcategory: null,
            base_unit:
              pinnedOffer.normalized_unit ??
              (pinnedOffer.pack_size_unit === "kg" ||
              pinnedOffer.pack_size_unit === "g"
                ? "kg"
                : pinnedOffer.pack_size_unit === "l" ||
                    pinnedOffer.pack_size_unit === "ml"
                  ? "l"
                  : "buc"),
            standard_pack_size: pinnedOffer.pack_size_value,
            standard_pack_unit: pinnedOffer.pack_size_unit,
            attributes: {},
            aliases: [],
          };

        candidatesByItemId.set(item.id, [
          priceOfferForItem(item, pinnedOffer, product, {
            includeLoyaltyPromos,
          }),
        ]);
        continue;
      }
    }

    const candidates = findCandidateLinesForItem(
      item,
      eligibleOffers,
      productBySlug,
      input.canonicalProducts,
      { includeLoyaltyPromos, ignoreBrands }
    );

    const seenCandidateOfferIds = new Set(
      candidates.map((c) => c.offer_external_id)
    );
    const searchRanked = input.searchRankedOffersByItemId?.get(item.id);
    if (searchRanked && searchRanked.length > 0) {
      for (const offer of searchRanked) {
        if (seenCandidateOfferIds.has(offer.external_id)) continue;
        seenCandidateOfferIds.add(offer.external_id);
        const product =
          (offer.canonical_product_slug
            ? productBySlug.get(offer.canonical_product_slug)
            : undefined) ?? {
            id: `adhoc-${offer.external_id}`,
            slug: offer.canonical_product_slug ?? `adhoc-${offer.external_id}`,
            name_ro: offer.raw_title,
            name_en: offer.raw_title,
            brand: offer.raw_brand,
            is_store_brand: false,
            store_brand_retailer: null,
            category: offer.category_hint ?? "grocery",
            subcategory: null,
            base_unit:
              offer.normalized_unit ??
              (offer.pack_size_unit === "kg" || offer.pack_size_unit === "g"
                ? "kg"
                : offer.pack_size_unit === "l" || offer.pack_size_unit === "ml"
                  ? "l"
                  : "buc"),
            standard_pack_size: offer.pack_size_value,
            standard_pack_unit: offer.pack_size_unit,
            attributes: {},
            aliases: [],
          };
        candidates.push(
          priceOfferForItem(item, offer, product, {
            includeLoyaltyPromos,
            ignoreBrands,
          })
        );
      }
    }

    // Always sort by cheapest total RON for the requested quantity, then unit price
    candidates.sort(compareMatchedLines);

    candidatesByItemId.set(item.id, candidates);
    if (candidates.length === 0) {
      unmatchedItemIds.push(item.id);
    }
  }

  // Build per-item cross-store cheapest comparison (1 cheapest equivalent per retailer)
  const itemStoreComparisons: ItemStoreComparison[] = input.items.map(
    (item) => {
      const allForItem = candidatesByItemId.get(item.id) ?? [];
      const cheapestPerRetailer: MatchedBasketLine[] = [];
      const seenRetailers = new Set<RetailerSlug>();
      for (const line of allForItem) {
        if (!seenRetailers.has(line.retailer_slug)) {
          seenRetailers.add(line.retailer_slug);
          cheapestPerRetailer.push(line);
        }
      }
      cheapestPerRetailer.sort(compareMatchedLines);
      return {
        requested_item_id: item.id,
        raw_text: item.raw_text,
        normalized_query: item.normalized_query,
        requested_quantity: item.quantity,
        requested_unit: item.unit,
        cheapest_by_retailer: cheapestPerRetailer,
        cheapest_retailer_slug: cheapestPerRetailer[0]?.retailer_slug ?? null,
        comparable_store_count: cheapestPerRetailer.length,
        has_cross_store_equivalent: cheapestPerRetailer.length >= 2,
      };
    }
  );

  const totalRequested = input.items.length;

  // 1. Evaluate Single-Store Options for all supported retailers
  const singleStoreRankings: SingleStoreOption[] = SUPPORTED_RETAILERS.map(
    (retailerSlug) => {
      const lines: MatchedBasketLine[] = [];
      const missingItemIds: string[] = [];

      for (const item of input.items) {
        const retailerCandidates = (candidatesByItemId.get(item.id) ?? []).filter(
          (c) => c.retailer_slug === retailerSlug
        );
        if (retailerCandidates.length > 0) {
          lines.push(retailerCandidates[0]!);
        } else {
          missingItemIds.push(item.id);
        }
      }

      const totalRon = sumRon(lines.map((l) => l.line_total_ron));
      const regularTotalRon = sumRon(
        lines.map((l) => l.regular_line_total_ron)
      );
      const promoSavingsRon = Math.max(
        0,
        roundRon(regularTotalRon - totalRon)
      );
      const bounds = getFetchedAtBounds(lines);

      const branchIdFromLine =
        lines.find((l) => l.store_branch_id !== null)?.store_branch_id ?? null;
      const resolvedBranch =
        (branchIdFromLine ? branchById.get(branchIdFromLine) : undefined) ??
        primaryBranchByRetailer.get(retailerSlug) ??
        null;

      return {
        retailer_slug: retailerSlug,
        retailer_name: RETAILER_METADATA[retailerSlug].name,
        store_branch_id: resolvedBranch?.id ?? branchIdFromLine,
        store_branch_name: resolvedBranch?.name ?? null,
        total_ron: totalRon,
        regular_total_ron: regularTotalRon,
        promo_savings_ron: promoSavingsRon,
        matched_items_count: lines.length,
        missing_item_ids: missingItemIds,
        coverage_ratio:
          totalRequested > 0
            ? Number((lines.length / totalRequested).toFixed(4))
            : 0,
        lines,
        latest_fetched_at: bounds.latest,
        oldest_fetched_at: bounds.oldest,
      };
    }
  ).sort((a, b) => {
    if (a.matched_items_count !== b.matched_items_count) {
      return b.matched_items_count - a.matched_items_count;
    }
    if (a.total_ron !== b.total_ron) {
      return a.total_ron - b.total_ron;
    }
    return a.retailer_slug.localeCompare(b.retailer_slug);
  });

  const bestSingleStore =
    singleStoreRankings.length > 0 &&
    singleStoreRankings[0]!.matched_items_count > 0
      ? singleStoreRankings[0]!
      : null;

  // 2. Evaluate Best Split Basket (all stores) AND exact 2-store & 3-store multi-stop trip plans
  const buildSplitOptionFromLines = (
    lines: MatchedBasketLine[],
    missingIds: string[]
  ): SplitBasketOption | null => {
    if (lines.length === 0) return null;

    const linesByRetailer = new Map<RetailerSlug, MatchedBasketLine[]>();
    for (const line of lines) {
      const existing = linesByRetailer.get(line.retailer_slug) ?? [];
      existing.push(line);
      linesByRetailer.set(line.retailer_slug, existing);
    }

    const byRetailer: SplitRetailerBucket[] = Array.from(
      linesByRetailer.entries()
    )
      .map(([retailerSlug, bucketLines]) => ({
        retailer_slug: retailerSlug,
        retailer_name: RETAILER_METADATA[retailerSlug].name,
        subtotal_ron: sumRon(bucketLines.map((l) => l.line_total_ron)),
        item_count: bucketLines.length,
        lines: bucketLines,
      }))
      .sort((a, b) => b.subtotal_ron - a.subtotal_ron);

    const totalRon = sumRon(lines.map((l) => l.line_total_ron));
    const regularTotalRon = sumRon(
      lines.map((l) => l.regular_line_total_ron)
    );
    const promoSavingsRon = Math.max(0, roundRon(regularTotalRon - totalRon));
    const bounds = getFetchedAtBounds(lines);

    return {
      total_ron: totalRon,
      regular_total_ron: regularTotalRon,
      promo_savings_ron: promoSavingsRon,
      retailer_count: byRetailer.length,
      retailers_used: byRetailer.map((b) => b.retailer_slug),
      matched_items_count: lines.length,
      missing_item_ids: missingIds,
      coverage_ratio:
        totalRequested > 0
          ? Number((lines.length / totalRequested).toFixed(4))
          : 0,
      by_retailer: byRetailer,
      latest_fetched_at: bounds.latest,
      oldest_fetched_at: bounds.oldest,
    };
  };

  const evaluateStoreSubset = (
    allowedRetailers: Set<RetailerSlug>
  ): SplitBasketOption | null => {
    const subsetLines: MatchedBasketLine[] = [];
    const subsetMissing: string[] = [];

    for (const item of input.items) {
      const subsetCandidates = (candidatesByItemId.get(item.id) ?? []).filter(
        (c) => allowedRetailers.has(c.retailer_slug)
      );
      if (subsetCandidates.length > 0) {
        subsetLines.push(subsetCandidates[0]!);
      } else {
        subsetMissing.push(item.id);
      }
    }

    return buildSplitOptionFromLines(subsetLines, subsetMissing);
  };

  const findBestBasketForMaxStores = (
    maxStores: number
  ): SplitBasketOption | null => {
    const activeRetailers = SUPPORTED_RETAILERS.filter((slug) =>
      input.items.some((item) =>
        (candidatesByItemId.get(item.id) ?? []).some(
          (c) => c.retailer_slug === slug
        )
      )
    );
    if (activeRetailers.length === 0) return null;

    const k = Math.min(maxStores, activeRetailers.length);
    const subsets: RetailerSlug[][] = [];
    const buildSubsets = (start: number, current: RetailerSlug[]) => {
      if (current.length === k) {
        subsets.push([...current]);
        return;
      }
      for (let i = start; i < activeRetailers.length; i += 1) {
        current.push(activeRetailers[i]!);
        buildSubsets(i + 1, current);
        current.pop();
      }
    };
    buildSubsets(0, []);

    let best: SplitBasketOption | null = null;
    for (const subset of subsets) {
      const candidate = evaluateStoreSubset(new Set(subset));
      if (!candidate) continue;
      if (!best) {
        best = candidate;
        continue;
      }
      if (candidate.matched_items_count !== best.matched_items_count) {
        if (candidate.matched_items_count > best.matched_items_count) {
          best = candidate;
        }
        continue;
      }
      if (candidate.total_ron !== best.total_ron) {
        if (candidate.total_ron < best.total_ron) {
          best = candidate;
        }
        continue;
      }
      if (candidate.retailer_count < best.retailer_count) {
        best = candidate;
      }
    }

    return best;
  };

  const splitLines: MatchedBasketLine[] = [];
  const splitMissingIds: string[] = [];

  for (const item of input.items) {
    const candidates = candidatesByItemId.get(item.id) ?? [];
    if (candidates.length > 0) {
      // candidates are already sorted cheapest-first via compareMatchedLines
      splitLines.push(candidates[0]!);
    } else {
      splitMissingIds.push(item.id);
    }
  }

  const bestSplitBasket = buildSplitOptionFromLines(splitLines, splitMissingIds);
  const bestTwoStoreBasket = findBestBasketForMaxStores(2);
  const bestThreeStoreBasket = findBestBasketForMaxStores(3);

  // 3. Apples-to-apples savings delta between Best Single Store and Best Split Basket
  let savingsDeltaRon = 0;
  let savingsPercent = 0;

  if (bestSingleStore && bestSplitBasket) {
    const splitByItemId = new Map(
      splitLines.map((line) => [line.requested_item_id, line])
    );

    const comparableSingleTotal = sumRon(
      bestSingleStore.lines.map((l) => l.line_total_ron)
    );
    const comparableSplitTotal = sumRon(
      bestSingleStore.lines.map(
        (l) => splitByItemId.get(l.requested_item_id)?.line_total_ron ?? l.line_total_ron
      )
    );

    savingsDeltaRon = Math.max(
      0,
      roundRon(comparableSingleTotal - comparableSplitTotal)
    );
    savingsPercent =
      comparableSingleTotal > 0
        ? roundRon((savingsDeltaRon / comparableSingleTotal) * 100)
        : 0;
  }

  // 4. Generate honest provenance, freshness, loyalty & coverage warnings
  const warnings: OptimizationWarning[] = [];
  const seenWarningKeys = new Set<string>();

  if (dataSourceMode === "fixture") {
    addWarningUnique(warnings, seenWarningKeys, {
      code: "fixture_data_notice",
      severity: "info",
      message: `Showing fixture offers scoped to ${location.city} (${location.county_code}). Verify shelf prices in-store before checkout.`,
      item_id: null,
      retailer_slug: null,
      offer_external_id: null,
    });
  }

  for (const item of input.items) {
    if (item.is_ambiguous) {
      addWarningUnique(warnings, seenWarningKeys, {
        code: "partial_match",
        severity: "warning",
        message: `"${item.raw_text}" is too broad to price accurately. Pick a clarification chip to include it in the comparison.`,
        item_id: item.id,
        retailer_slug: null,
        offer_external_id: null,
      });
    } else if (unmatchedItemIds.includes(item.id)) {
      addWarningUnique(warnings, seenWarningKeys, {
        code: "partial_match",
        severity: "warning",
        message: `No active Ploiești offer matched "${item.raw_text}".`,
        item_id: item.id,
        retailer_slug: null,
        offer_external_id: null,
      });
    }
  }

  const linesToAudit: MatchedBasketLine[] = [
    ...splitLines,
    ...(bestSingleStore?.lines ?? []),
  ];

  const nowMs = now.getTime();
  for (const line of linesToAudit) {
    const fetchedAtMs = Date.parse(line.fetched_at);
    const validToMs = Date.parse(line.valid_to);

    if (nowMs - fetchedAtMs > staleAfterMs) {
      const ageHours = Math.round((nowMs - fetchedAtMs) / (3600 * 1000));
      addWarningUnique(warnings, seenWarningKeys, {
        code: "stale_offer",
        severity: "warning",
        message: `${RETAILER_METADATA[line.retailer_slug].name} price for "${line.matched_title}" was last fetched ${ageHours}h ago and may have changed in-store.`,
        item_id: line.requested_item_id,
        retailer_slug: line.retailer_slug,
        offer_external_id: line.offer_external_id,
      });
    }

    const msUntilExpiry = validToMs - nowMs;
    if (msUntilExpiry >= 0 && msUntilExpiry <= expiringSoonMs) {
      const hoursLeft = Math.max(1, Math.round(msUntilExpiry / (3600 * 1000)));
      addWarningUnique(warnings, seenWarningKeys, {
        code: "expiring_soon",
        severity: "info",
        message: `${RETAILER_METADATA[line.retailer_slug].name} promo for "${line.matched_title}" expires in ~${hoursLeft}h.`,
        item_id: line.requested_item_id,
        retailer_slug: line.retailer_slug,
        offer_external_id: line.offer_external_id,
      });
    }

    if (line.confidence_score < lowConfidenceThreshold) {
      addWarningUnique(warnings, seenWarningKeys, {
        code: "low_confidence",
        severity: "warning",
        message: `Lower confidence (${Math.round(line.confidence_score * 100)}%) on ${RETAILER_METADATA[line.retailer_slug].name} offer "${line.matched_title}".`,
        item_id: line.requested_item_id,
        retailer_slug: line.retailer_slug,
        offer_external_id: line.offer_external_id,
      });
    }

    if (line.loyalty_required && line.loyalty_program) {
      addWarningUnique(warnings, seenWarningKeys, {
        code: "loyalty_required",
        severity: "info",
        message: `${line.loyalty_program} is required at checkout for "${line.matched_title}" (${line.unit_price_ron.toFixed(2)} RON).`,
        item_id: line.requested_item_id,
        retailer_slug: line.retailer_slug,
        offer_external_id: line.offer_external_id,
      });
    }

    if (line.store_scope === "chain_flyer_unverified_local") {
      addWarningUnique(warnings, seenWarningKeys, {
        code: "unverified_branch_scope",
        severity: "warning",
        message: `${RETAILER_METADATA[line.retailer_slug].name} offer "${line.matched_title}" comes from a chain flyer not yet verified at a specific Ploiești branch.`,
        item_id: line.requested_item_id,
        retailer_slug: line.retailer_slug,
        offer_external_id: line.offer_external_id,
      });
    }
  }

  for (const comparison of itemStoreComparisons) {
    if (comparison.comparable_store_count === 1) {
      const soleStore = comparison.cheapest_by_retailer[0]!;
      addWarningUnique(warnings, seenWarningKeys, {
        code: "partial_match",
        severity: "info",
        message: `Only ${RETAILER_METADATA[soleStore.retailer_slug].name} currently has a matching equivalent for "${comparison.raw_text}" — no cross-store equivalent found in other shops yet.`,
        item_id: comparison.requested_item_id,
        retailer_slug: soleStore.retailer_slug,
        offer_external_id: soleStore.offer_external_id,
      });
    }
  }

  const tripRecommendation = recommendBestTrip({
    bestSingleStore,
    bestTwoStoreBasket,
    bestThreeStoreBasket,
    stores: input.stores,
    minSavingsPerExtraStopRon: input.minSavingsPerExtraStopRon,
  });

  return BasketOptimizationResultSchema.parse({
    location,
    currency: "RON",
    data_source_mode: dataSourceMode,
    requested_items: input.items,
    single_store_rankings: singleStoreRankings,
    best_single_store: bestSingleStore,
    best_two_store_basket: bestTwoStoreBasket,
    best_three_store_basket: bestThreeStoreBasket,
    best_split_basket: bestSplitBasket,
    trip_recommendation: tripRecommendation,
    item_store_comparisons: itemStoreComparisons,
    savings_delta_ron: savingsDeltaRon,
    savings_percent: savingsPercent,
    unmatched_item_ids: unmatchedItemIds,
    warnings,
    computed_at: now.toISOString(),
  });
}
