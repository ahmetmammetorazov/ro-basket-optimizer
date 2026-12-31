import { RETAILER_METADATA } from "@/config/location";
import type {
  RetailerSlug,
  SingleStoreOption,
  SplitBasketOption,
  StoreBranch,
  TripRecommendation,
} from "@/domain";
import { roundRon } from "./pricing";

export const DEFAULT_MIN_SAVINGS_PER_EXTRA_STOP_RON = 3;
export const WALKING_CLUSTER_RADIUS_KM = 0.35;

/**
 * Great-circle distance in kilometers between two latitude/longitude points.
 */
export function haversineDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export interface StopClusterAnalysis {
  totalDistanceKm: number | null;
  sameRetailPark: boolean;
  retailParkLabel: string | null;
}

function resolvePrimaryBranch(
  retailerSlug: RetailerSlug,
  stores: StoreBranch[]
): StoreBranch | null {
  return (
    stores.find((s) => s.is_active && s.retailer_slug === retailerSlug) ??
    stores.find((s) => s.retailer_slug === retailerSlug) ??
    null
  );
}

/**
 * Analyzes inter-store walking/driving distance for an ordered sequence of
 * retailers and detects when all stops sit inside a single walking-distance
 * retail park (e.g., Ploiești Value Centre: Lidl + Kaufland + Carrefour < 200 m).
 */
export function analyzeTripStops(
  retailerSlugs: RetailerSlug[],
  stores: StoreBranch[]
): StopClusterAnalysis {
  if (retailerSlugs.length <= 1) {
    const only = retailerSlugs[0]
      ? resolvePrimaryBranch(retailerSlugs[0], stores)
      : null;
    const isValueCentre = only
      ? /value\s+centre/i.test(`${only.name} ${only.address}`)
      : false;
    return {
      totalDistanceKm: 0,
      sameRetailPark: true,
      retailParkLabel: isValueCentre ? "Ploiești Value Centre" : null,
    };
  }

  const branches = retailerSlugs
    .map((slug) => resolvePrimaryBranch(slug, stores))
    .filter((b): b is StoreBranch => b !== null);

  if (
    branches.length !== retailerSlugs.length ||
    branches.some((b) => b.latitude === null || b.longitude === null)
  ) {
    return {
      totalDistanceKm: null,
      sameRetailPark: false,
      retailParkLabel: null,
    };
  }

  let totalDistance = 0;
  let maxPairDistance = 0;
  for (let i = 0; i < branches.length; i += 1) {
    if (i > 0) {
      totalDistance += haversineDistanceKm(
        branches[i - 1]!.latitude!,
        branches[i - 1]!.longitude!,
        branches[i]!.latitude!,
        branches[i]!.longitude!
      );
    }
    for (let j = i + 1; j < branches.length; j += 1) {
      const pairDist = haversineDistanceKm(
        branches[i]!.latitude!,
        branches[i]!.longitude!,
        branches[j]!.latitude!,
        branches[j]!.longitude!
      );
      if (pairDist > maxPairDistance) {
        maxPairDistance = pairDist;
      }
    }
  }

  const sameRetailPark = maxPairDistance <= WALKING_CLUSTER_RADIUS_KM;
  const allValueCentre =
    sameRetailPark &&
    branches.every((b) => /value\s+centre/i.test(`${b.name} ${b.address}`));

  return {
    totalDistanceKm: Number(totalDistance.toFixed(2)),
    sameRetailPark,
    retailParkLabel: allValueCentre
      ? "Ploiești Value Centre"
      : sameRetailPark
        ? "Same walking cluster"
        : null,
  };
}

/**
 * Recommends the most practical trip (1 Store vs 2 Stores vs 3 Stores):
 * - Higher item coverage ALWAYS wins first (if 2 stores find missing items).
 * - When item coverage is equal, adding an extra store must save at least
 *   `minSavingsPerExtraStopRon` (reduced automatically to max 1.00 RON per stop
 *   when all stops are walking-distance inside the same retail park!).
 */
export function recommendBestTrip(params: {
  bestSingleStore: SingleStoreOption | null;
  bestTwoStoreBasket: SplitBasketOption | null;
  bestThreeStoreBasket: SplitBasketOption | null;
  stores?: StoreBranch[];
  minSavingsPerExtraStopRon?: number;
}): TripRecommendation | null {
  const {
    bestSingleStore,
    bestTwoStoreBasket,
    bestThreeStoreBasket,
    stores = [],
  } = params;
  const userThreshold = Math.max(
    0,
    params.minSavingsPerExtraStopRon ?? DEFAULT_MIN_SAVINGS_PER_EXTRA_STOP_RON
  );

  if (!bestSingleStore) {
    return null;
  }

  type CandidateTrip = {
    mode: "single" | "two" | "three";
    retailerSlugs: RetailerSlug[];
    matchedCount: number;
    totalRon: number;
    analysis: StopClusterAnalysis;
  };

  const singleTrip: CandidateTrip = {
    mode: "single",
    retailerSlugs: [bestSingleStore.retailer_slug],
    matchedCount: bestSingleStore.matched_items_count,
    totalRon: bestSingleStore.total_ron,
    analysis: analyzeTripStops([bestSingleStore.retailer_slug], stores),
  };

  const candidates: CandidateTrip[] = [singleTrip];

  if (bestTwoStoreBasket && bestTwoStoreBasket.retailer_count >= 2) {
    const slugs = bestTwoStoreBasket.by_retailer.map((b) => b.retailer_slug);
    candidates.push({
      mode: "two",
      retailerSlugs: slugs,
      matchedCount: bestTwoStoreBasket.matched_items_count,
      totalRon: bestTwoStoreBasket.total_ron,
      analysis: analyzeTripStops(slugs, stores),
    });
  }

  if (bestThreeStoreBasket && bestThreeStoreBasket.retailer_count >= 3) {
    const slugs = bestThreeStoreBasket.by_retailer.map((b) => b.retailer_slug);
    candidates.push({
      mode: "three",
      retailerSlugs: slugs,
      matchedCount: bestThreeStoreBasket.matched_items_count,
      totalRon: bestThreeStoreBasket.total_ron,
      analysis: analyzeTripStops(slugs, stores),
    });
  }

  // Evaluate progressively: start from single store, upgrade to 2 or 3 stores only if
  // coverage improves OR marginal savings per extra stop meets the effective threshold.
  let chosen = singleTrip;
  let chosenEffectiveThreshold = userThreshold;

  for (const next of candidates.slice(1)) {
    const extraStops = Math.max(
      1,
      next.retailerSlugs.length - chosen.retailerSlugs.length
    );
    const effectiveThresholdPerStop = next.analysis.sameRetailPark
      ? Math.min(userThreshold, 1.0)
      : userThreshold;

    if (next.matchedCount > chosen.matchedCount) {
      chosen = next;
      chosenEffectiveThreshold = effectiveThresholdPerStop;
      continue;
    }

    if (next.matchedCount === chosen.matchedCount) {
      const marginalSavings = roundRon(chosen.totalRon - next.totalRon);
      const requiredSavings = roundRon(effectiveThresholdPerStop * extraStops);
      if (marginalSavings > 0 && marginalSavings >= requiredSavings) {
        chosen = next;
        chosenEffectiveThreshold = effectiveThresholdPerStop;
      }
    }
  }

  const savingsVsSingle =
    chosen.matchedCount === singleTrip.matchedCount
      ? Math.max(0, roundRon(singleTrip.totalRon - chosen.totalRon))
      : 0;
  const retailerNames = chosen.retailerSlugs.map(
    (slug) => RETAILER_METADATA[slug].name
  );

  let reason: string;
  if (chosen.mode === "single") {
    const bestMulti = candidates
      .slice(1)
      .sort((a, b) => a.totalRon - b.totalRon)[0];
    const maxExtraSavings =
      bestMulti && bestMulti.matchedCount === singleTrip.matchedCount
        ? Math.max(0, roundRon(singleTrip.totalRon - bestMulti.totalRon))
        : 0;
    reason =
      maxExtraSavings > 0
        ? `1 trip to ${retailerNames[0]} is most practical — adding another store only saves ${maxExtraSavings.toFixed(2)} RON (below your extra-stop threshold).`
        : `1 trip to ${retailerNames[0]} already achieves the lowest basket total.`;
  } else if (chosen.matchedCount > singleTrip.matchedCount) {
    reason = `Visiting ${retailerNames.join(" → ")} covers ${chosen.matchedCount} items (vs ${singleTrip.matchedCount} at any single store)${
      chosen.analysis.sameRetailPark && chosen.analysis.retailParkLabel
        ? ` inside ${chosen.analysis.retailParkLabel} (~${Math.round((chosen.analysis.totalDistanceKm ?? 0) * 1000)} m walk).`
        : "."
    }`;
  } else if (chosen.analysis.sameRetailPark) {
    const meters = Math.round((chosen.analysis.totalDistanceKm ?? 0) * 1000);
    reason = `${retailerNames.join(" → ")} saves ${savingsVsSingle.toFixed(2)} RON vs 1 store with only a ~${meters} m walk inside ${chosen.analysis.retailParkLabel ?? "the same retail park"}.`;
  } else {
    const kmLabel =
      chosen.analysis.totalDistanceKm !== null
        ? ` (~${chosen.analysis.totalDistanceKm.toFixed(1)} km between stops)`
        : "";
    reason = `${retailerNames.join(" → ")} saves ${savingsVsSingle.toFixed(2)} RON vs 1 store${kmLabel}, beating your ${userThreshold.toFixed(2)} RON/stop threshold.`;
  }

  return {
    recommended_mode: chosen.mode,
    retailer_slugs: chosen.retailerSlugs,
    retailer_names: retailerNames,
    total_ron: chosen.totalRon,
    savings_vs_single_ron: savingsVsSingle,
    min_savings_per_extra_stop_ron: userThreshold,
    effective_threshold_per_extra_stop_ron: chosenEffectiveThreshold,
    total_distance_km: chosen.analysis.totalDistanceKm,
    same_retail_park: chosen.analysis.sameRetailPark,
    retail_park_label: chosen.analysis.retailParkLabel,
    reason,
  };
}
