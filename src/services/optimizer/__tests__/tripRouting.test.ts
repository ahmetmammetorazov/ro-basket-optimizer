import { describe, expect, it } from "vitest";
import {
  loadPloiestiCanonicalProducts,
  loadAllPloiestiOffers,
  loadPloiestiStores,
} from "@/db/fixtures";
import type { SingleStoreOption, SplitBasketOption, StoreBranch } from "@/domain";
import { parseGroceryList } from "@/services/parser";
import {
  analyzeTripStops,
  haversineDistanceKm,
  optimizeBasket,
  recommendBestTrip,
} from "../index";

function makeSingleOption(
  retailer_slug: SingleStoreOption["retailer_slug"],
  total_ron: number,
  matched_items_count = 3
): SingleStoreOption {
  return {
    retailer_slug,
    retailer_name:
      retailer_slug.charAt(0).toUpperCase() + retailer_slug.slice(1),
    store_branch_id: null,
    store_branch_name: null,
    total_ron,
    regular_total_ron: total_ron,
    promo_savings_ron: 0,
    matched_items_count,
    missing_item_ids: [],
    coverage_ratio: 1,
    lines: [],
    latest_fetched_at: null,
    oldest_fetched_at: null,
  };
}

function makeSplitOption(
  retailers: Array<SingleStoreOption["retailer_slug"]>,
  total_ron: number,
  matched_items_count = 3
): SplitBasketOption {
  return {
    total_ron,
    regular_total_ron: total_ron,
    promo_savings_ron: 0,
    retailer_count: retailers.length,
    retailers_used: retailers,
    matched_items_count,
    missing_item_ids: [],
    coverage_ratio: 1,
    by_retailer: retailers.map((slug) => ({
      retailer_slug: slug,
      retailer_name: slug.charAt(0).toUpperCase() + slug.slice(1),
      subtotal_ron: Number((total_ron / retailers.length).toFixed(2)),
      item_count: 1,
      lines: [],
    })),
    latest_fetched_at: null,
    oldest_fetched_at: null,
  };
}

describe("Geography-aware multi-stop trip routing", () => {
  const ploiestiStores = loadPloiestiStores();
  // Synthetic cross-town coordinates fixture to verify non-retail-park distance thresholds
  const crossTownStores: StoreBranch[] = ploiestiStores.map((store) =>
    store.retailer_slug === "carrefour"
      ? {
          ...store,
          name: "Carrefour Ploiești — Remote Branch",
          address: "Șoseaua Vestului, Ploiești, Prahova",
          latitude: 44.948,
          longitude: 25.995,
        }
      : store
  );

  it("computes accurate Haversine distance and detects Ploiești Value Centre walking cluster", () => {
    expect(ploiestiStores).toHaveLength(3);
    const valueCentre = analyzeTripStops(
      ["lidl", "kaufland", "carrefour"],
      ploiestiStores
    );
    expect(valueCentre.sameRetailPark).toBe(true);
    expect(valueCentre.retailParkLabel).toBe("Ploiești Value Centre");
    expect(valueCentre.totalDistanceKm).not.toBeNull();
    expect(valueCentre.totalDistanceKm!).toBeLessThan(0.35);

    // Cross-town branch (> 2 km away) is NOT inside the walking retail park
    const crossTown = analyzeTripStops(["lidl", "carrefour"], crossTownStores);
    expect(crossTown.sameRetailPark).toBe(false);
    expect(crossTown.totalDistanceKm).not.toBeNull();
    expect(crossTown.totalDistanceKm!).toBeGreaterThan(2.0);

    // Zero distance for identical points
    expect(haversineDistanceKm(44.9296, 26.0309, 44.9296, 26.0309)).toBe(0);
  });

  it("rejects a 3rd store stop that saves only 0.09 RON while accepting a 2-store Value Centre walk saving 2.52 RON", () => {
    const rec = recommendBestTrip({
      bestSingleStore: makeSingleOption("lidl", 60.0),
      bestTwoStoreBasket: makeSplitOption(["lidl", "kaufland"], 57.48),
      bestThreeStoreBasket: makeSplitOption(
        ["lidl", "kaufland", "carrefour"],
        57.39
      ),
      stores: ploiestiStores,
      minSavingsPerExtraStopRon: 3,
    });

    expect(rec).not.toBeNull();
    expect(rec!.recommended_mode).toBe("two");
    expect(rec!.retailer_slugs).toEqual(["lidl", "kaufland"]);
    expect(rec!.same_retail_park).toBe(true);
    expect(rec!.retail_park_label).toBe("Ploiești Value Centre");
    expect(rec!.effective_threshold_per_extra_stop_ron).toBe(1);
    expect(rec!.savings_vs_single_ron).toBe(2.52);
  });

  it("applies full user threshold for cross-town stops outside a walking retail park", () => {
    // Only 2.50 RON saved across town: below 3 RON threshold -> stay at 1 store
    const staySingle = recommendBestTrip({
      bestSingleStore: makeSingleOption("lidl", 60.0),
      bestTwoStoreBasket: makeSplitOption(["lidl", "carrefour"], 57.5),
      bestThreeStoreBasket: null,
      stores: crossTownStores,
      minSavingsPerExtraStopRon: 3,
    });
    expect(staySingle!.recommended_mode).toBe("single");
    expect(staySingle!.reason).toContain("below your extra-stop threshold");

    // 12 RON saved across town: beats 3 RON threshold -> recommend 2 stores
    const goTwo = recommendBestTrip({
      bestSingleStore: makeSingleOption("lidl", 60.0),
      bestTwoStoreBasket: makeSplitOption(["lidl", "carrefour"], 48.0),
      bestThreeStoreBasket: null,
      stores: crossTownStores,
      minSavingsPerExtraStopRon: 3,
    });
    expect(goTwo!.recommended_mode).toBe("two");
    expect(goTwo!.same_retail_park).toBe(false);
    expect(goTwo!.effective_threshold_per_extra_stop_ron).toBe(3);
    expect(goTwo!.savings_vs_single_ron).toBe(12);
  });

  it("always prioritizes higher item coverage over the extra-stop savings threshold", () => {
    const rec = recommendBestTrip({
      bestSingleStore: makeSingleOption("lidl", 40.0, 2),
      bestTwoStoreBasket: makeSplitOption(["lidl", "carrefour"], 55.0, 3),
      bestThreeStoreBasket: null,
      stores: crossTownStores,
      minSavingsPerExtraStopRon: 20,
    });

    expect(rec!.recommended_mode).toBe("two");
    expect(rec!.reason).toContain("covers 3 items");
  });

  it("gracefully handles stores without coordinates by using the full user threshold", () => {
    const noCoordStores: StoreBranch[] = ploiestiStores.map((s) => ({
      ...s,
      latitude: null,
      longitude: null,
    }));

    const analysis = analyzeTripStops(["lidl", "kaufland"], noCoordStores);
    expect(analysis.totalDistanceKm).toBeNull();
    expect(analysis.sameRetailPark).toBe(false);

    const rec = recommendBestTrip({
      bestSingleStore: makeSingleOption("lidl", 50.0),
      bestTwoStoreBasket: makeSplitOption(["lidl", "kaufland"], 48.0),
      bestThreeStoreBasket: null,
      stores: noCoordStores,
      minSavingsPerExtraStopRon: 3,
    });
    expect(rec!.recommended_mode).toBe("single");
  });

  it("populates trip_recommendation end-to-end inside optimizeBasket", () => {
    const items = parseGroceryList(
      "2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, 400 g natural yogurt"
    );
    const result = optimizeBasket({
      items,
      offers: loadAllPloiestiOffers(),
      canonicalProducts: loadPloiestiCanonicalProducts(),
      stores: ploiestiStores,
      now: new Date("2026-12-27T12:00:00+02:00"),
      ignoreBrands: false,
      minSavingsPerExtraStopRon: 3,
    });

    expect(result.trip_recommendation).not.toBeNull();
    expect(result.trip_recommendation!.recommended_mode).toBe("two");
    expect(result.trip_recommendation!.same_retail_park).toBe(true);
    expect(result.trip_recommendation!.retail_park_label).toBe(
      "Ploiești Value Centre"
    );
    expect(result.trip_recommendation!.savings_vs_single_ron).toBe(1.9);
    expect(result.trip_recommendation!.min_savings_per_extra_stop_ron).toBe(3);
    expect(
      result.trip_recommendation!.effective_threshold_per_extra_stop_ron
    ).toBe(1);
  });
});
