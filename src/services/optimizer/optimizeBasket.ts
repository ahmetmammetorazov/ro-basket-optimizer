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
  roundRon,
  sumRon,
} from "./pricing";

export interface OptimizeBasketInput {
  items: ParsedListItem[];
  offers: RawOffer[];
  canonicalProducts: CanonicalProduct[];
  stores?: StoreBranch[];
  location?: LocationScope;
  dataSourceMode?: DataSourceMode;
  now?: Date;
  includeLoyaltyPromos?: boolean;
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

  // Compute sorted candidate offers per requested item
  const candidatesByItemId = new Map<string, MatchedBasketLine[]>();
  const unmatchedItemIds: string[] = [];

  for (const item of input.items) {
    const candidates = findCandidateLinesForItem(
      item,
      eligibleOffers,
      productBySlug,
      input.canonicalProducts,
      { includeLoyaltyPromos }
    );
    candidatesByItemId.set(item.id, candidates);
    if (candidates.length === 0) {
      unmatchedItemIds.push(item.id);
    }
  }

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

  // 2. Evaluate Best Split Basket
  const splitLines: MatchedBasketLine[] = [];
  const splitMissingIds: string[] = [];

  for (const item of input.items) {
    const candidates = candidatesByItemId.get(item.id) ?? [];
    if (candidates.length > 0) {
      const sorted = [...candidates].sort(compareMatchedLines);
      splitLines.push(sorted[0]!);
    } else {
      splitMissingIds.push(item.id);
    }
  }

  let bestSplitBasket: SplitBasketOption | null = null;
  if (splitLines.length > 0) {
    const linesByRetailer = new Map<RetailerSlug, MatchedBasketLine[]>();
    for (const line of splitLines) {
      const existing = linesByRetailer.get(line.retailer_slug) ?? [];
      existing.push(line);
      linesByRetailer.set(line.retailer_slug, existing);
    }

    const byRetailer: SplitRetailerBucket[] = Array.from(
      linesByRetailer.entries()
    )
      .map(([retailerSlug, lines]) => ({
        retailer_slug: retailerSlug,
        retailer_name: RETAILER_METADATA[retailerSlug].name,
        subtotal_ron: sumRon(lines.map((l) => l.line_total_ron)),
        item_count: lines.length,
        lines,
      }))
      .sort((a, b) => b.subtotal_ron - a.subtotal_ron);

    const totalRon = sumRon(splitLines.map((l) => l.line_total_ron));
    const regularTotalRon = sumRon(
      splitLines.map((l) => l.regular_line_total_ron)
    );
    const promoSavingsRon = Math.max(0, roundRon(regularTotalRon - totalRon));
    const bounds = getFetchedAtBounds(splitLines);

    bestSplitBasket = {
      total_ron: totalRon,
      regular_total_ron: regularTotalRon,
      promo_savings_ron: promoSavingsRon,
      retailer_count: byRetailer.length,
      retailers_used: byRetailer.map((b) => b.retailer_slug),
      matched_items_count: splitLines.length,
      missing_item_ids: splitMissingIds,
      coverage_ratio:
        totalRequested > 0
          ? Number((splitLines.length / totalRequested).toFixed(4))
          : 0,
      by_retailer: byRetailer,
      latest_fetched_at: bounds.latest,
      oldest_fetched_at: bounds.oldest,
    };
  }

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

  return BasketOptimizationResultSchema.parse({
    location,
    currency: "RON",
    data_source_mode: dataSourceMode,
    requested_items: input.items,
    single_store_rankings: singleStoreRankings,
    best_single_store: bestSingleStore,
    best_split_basket: bestSplitBasket,
    savings_delta_ron: savingsDeltaRon,
    savings_percent: savingsPercent,
    unmatched_item_ids: unmatchedItemIds,
    warnings,
    computed_at: now.toISOString(),
  });
}
