import { describe, expect, it } from "vitest";
import { loadPloiestiFixtureBundle } from "@/db/fixtures";
import { optimizeBasket } from "@/services/optimizer";
import { parseGroceryList } from "@/services/parser";

describe("Basket optimizer service — Ploiești (RO-PH)", () => {
  const { stores, canonicalProducts, offers } = loadPloiestiFixtureBundle();
  const baseNow = new Date("2026-12-27T12:00:00+02:00");

  it("computes Best Single Store vs Best Split Basket and exact RON savings delta", () => {
    const items = parseGroceryList(
      "2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, 400 g natural yogurt"
    );

    const result = optimizeBasket({
      items,
      offers,
      canonicalProducts,
      stores,
      now: baseNow,
    });

    expect(result.location.county_code).toBe("RO-PH");
    expect(result.unmatched_item_ids).toEqual([]);

    // Best single store: Kaufland (5/5 matched)
    // 2*5.19 + 2*43.99 + 25.99 + 5.79 + 3.19 = 133.33 RON
    expect(result.best_single_store?.retailer_slug).toBe("kaufland");
    expect(result.best_single_store?.matched_items_count).toBe(5);
    expect(result.best_single_store?.total_ron).toBe(133.33);

    // Profi lacks bulk beef thigh (only 4/5 matched), so it ranks last despite lower 4-item subtotal
    const profiOption = result.single_store_rankings.find(
      (r) => r.retailer_slug === "profi"
    );
    expect(profiOption?.matched_items_count).toBe(4);
    expect(result.single_store_rankings[3]?.retailer_slug).toBe("profi");

    // Best split basket: Lidl (milk 9.78 + chicken 24.99 + yogurt 2.89) + Kaufland (beef 87.98 + Lay's 5.79) = 131.43 RON
    expect(result.best_split_basket?.matched_items_count).toBe(5);
    expect(result.best_split_basket?.total_ron).toBe(131.43);
    expect(result.best_split_basket?.retailer_count).toBe(2);

    // Exact savings delta: 133.33 - 131.43 = 1.90 RON
    expect(result.savings_delta_ron).toBe(1.9);
    expect(result.savings_percent).toBe(1.43);
  });

  it("enforces Carrefour multi-buy min_quantity=2 so single-pack checkout price stays accurate", () => {
    const singleBag = parseGroceryList("Lay's paprika chips");
    const singleResult = optimizeBasket({
      items: singleBag,
      offers,
      canonicalProducts,
      stores,
      now: baseNow,
    });

    const carrefourSingle = singleResult.single_store_rankings.find(
      (r) => r.retailer_slug === "carrefour"
    )!;
    // Buying 1 pack must charge regular 8.29 RON (NOT the 6.29 multi-buy promo!)
    expect(carrefourSingle.lines[0]?.unit_price_ron).toBe(8.29);
    expect(carrefourSingle.lines[0]?.line_total_ron).toBe(8.29);
    expect(carrefourSingle.lines[0]?.promo_type).toBe("none");

    const twoBags = parseGroceryList("2 x Lay's paprika chips");
    const twoBagsResult = optimizeBasket({
      items: twoBags,
      offers,
      canonicalProducts,
      stores,
      now: baseNow,
    });

    const carrefourDouble = twoBagsResult.single_store_rankings.find(
      (r) => r.retailer_slug === "carrefour"
    )!;
    // Buying 2 packs unlocks 6.29 RON each => 12.58 RON
    expect(carrefourDouble.lines[0]?.unit_price_ron).toBe(6.29);
    expect(carrefourDouble.lines[0]?.line_total_ron).toBe(12.58);
    expect(carrefourDouble.lines[0]?.promo_type).toBe("multi_buy");
  });

  it("respects includeLoyaltyPromos=false by reverting loyalty-gated offers to regular shelf price", () => {
    const items = parseGroceryList("2 L of milk, Lay's paprika chips");

    const withLoyalty = optimizeBasket({
      items,
      offers,
      canonicalProducts,
      stores,
      now: baseNow,
      includeLoyaltyPromos: true,
    });
    expect(withLoyalty.best_split_basket?.total_ron).toBe(15.57); // Lidl milk 9.78 (Lidl Plus) + Kaufland Lay's 5.79 (Kaufland Card)
    expect(
      withLoyalty.warnings.some((w) => w.code === "loyalty_required")
    ).toBe(true);

    const withoutLoyalty = optimizeBasket({
      items,
      offers,
      canonicalProducts,
      stores,
      now: baseNow,
      includeLoyaltyPromos: false,
    });
    // Without loyalty cards: Kaufland milk 2*5.19=10.38 (flyer, no card) + Profi Lay's 6.19 (130g flyer, no card) = 16.57 RON
    expect(withoutLoyalty.best_split_basket?.total_ron).toBe(16.57);
    expect(
      withoutLoyalty.warnings.some((w) => w.code === "loyalty_required")
    ).toBe(false);
  });

  it("protects explicit brand preferences like Zuzu milk against private-label substitution", () => {
    const items = parseGroceryList("2 L Zuzu milk");
    const result = optimizeBasket({
      items,
      offers,
      canonicalProducts,
      stores,
      now: baseNow,
    });

    // Lidl does not carry Zuzu in fixtures; Kaufland has Zuzu at 6.49 RON/L (Kaufland Card)
    expect(result.best_split_basket?.total_ron).toBe(12.98);
    expect(result.best_split_basket?.by_retailer[0]?.retailer_slug).toBe(
      "kaufland"
    );
    const lidlOption = result.single_store_rankings.find(
      (r) => r.retailer_slug === "lidl"
    );
    expect(lidlOption?.matched_items_count).toBe(0);
  });

  it("emits stale_offer, expiring_soon, low_confidence, unverified_branch_scope, and partial_match warnings", () => {
    // At 2026-12-28T12:00+02:00:
    // - Lidl potatoes fetched 2026-12-21 (>72h stale, confidence 0.68, chain_flyer_unverified_local)
    // - Lidl chicken breast weekend special valid_to 2026-12-28T23:59:59+02:00 (<24h expiring_soon)
    // - "dairy products" is ambiguous (partial_match)
    const items = parseGroceryList(
      "1 kg potatoes, 1 kg chicken, dairy products"
    );

    const result = optimizeBasket({
      items,
      offers,
      canonicalProducts,
      stores,
      now: new Date("2026-12-28T12:00:00+02:00"),
    });

    const codes = new Set(result.warnings.map((w) => w.code));
    expect(codes.has("fixture_data_notice")).toBe(true);
    expect(codes.has("stale_offer")).toBe(true);
    expect(codes.has("low_confidence")).toBe(true);
    expect(codes.has("unverified_branch_scope")).toBe(true);
    expect(codes.has("expiring_soon")).toBe(true);
    expect(codes.has("partial_match")).toBe(true);
    expect(result.unmatched_item_ids).toEqual(["item-3"]);
  });

  it("matches everyday Romanian scraped products outside canonical seed slugs via free-text token fallback", () => {
    const extraScrapedOffers = [
      ...offers,
      {
        external_id: "crf-tomi-ketchup-500g",
        retailer_slug: "carrefour" as const,
        store_branch_id: null,
        raw_title: "Ketchup picant Tomi 500 g",
        raw_brand: "Tomi",
        category_hint: "Sosuri & ketchup",
        canonical_product_slug: null,
        pricing_mode: "fixed_pack" as const,
        pack_size_value: 500,
        pack_size_unit: "g" as const,
        currency: "RON" as const,
        regular_price_ron: 9.99,
        promo_price_ron: null,
        effective_price_ron: 9.99,
        normalized_unit_price_ron: 19.98,
        normalized_unit: "kg" as const,
        loyalty_required: false,
        loyalty_program: null,
        min_quantity: 1,
        bundle_rule: null,
        in_stock_status: "in_stock" as const,
        provenance: {
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          store_scope: "ploiesti_city_flyer" as const,
          source_type: "web_catalog" as const,
          source_url: "https://carrefour.ro/produse/ketchup-picant-tomi-500g",
          fetched_at: "2026-12-27T09:00:00+02:00",
          valid_from: "2026-12-26T00:00:00+02:00",
          valid_to: "2027-01-03T23:59:59+02:00",
          last_verified_at: null,
          verification_status: "unverified" as const,
          promo_type: "none" as const,
          confidence_score: 0.96,
        },
      },
      {
        external_id: "crf-pasta-tomate-800g",
        retailer_slug: "carrefour" as const,
        store_branch_id: null,
        raw_title: "Pasta de tomate Sultan 800g",
        raw_brand: "Sultan",
        category_hint: "Conserve",
        canonical_product_slug: null,
        pricing_mode: "fixed_pack" as const,
        pack_size_value: 800,
        pack_size_unit: "g" as const,
        currency: "RON" as const,
        regular_price_ron: 16.39,
        promo_price_ron: null,
        effective_price_ron: 16.39,
        normalized_unit_price_ron: 20.4875,
        normalized_unit: "kg" as const,
        loyalty_required: false,
        loyalty_program: null,
        min_quantity: 1,
        bundle_rule: null,
        in_stock_status: "in_stock" as const,
        provenance: {
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          store_scope: "ploiesti_city_flyer" as const,
          source_type: "web_catalog" as const,
          source_url: "https://carrefour.ro/produse/pasta-tomate-sultan-800g",
          fetched_at: "2026-12-27T09:00:00+02:00",
          valid_from: "2026-12-26T00:00:00+02:00",
          valid_to: "2027-01-03T23:59:59+02:00",
          last_verified_at: null,
          verification_status: "unverified" as const,
          promo_type: "none" as const,
          confidence_score: 0.96,
        },
      },
      {
        external_id: "crf-amestec-mexican-340g",
        retailer_slug: "carrefour" as const,
        store_branch_id: null,
        raw_title: "Daucy amestec mexican 150 g",
        raw_brand: "D'aucy",
        category_hint: "Conserve",
        canonical_product_slug: null,
        pricing_mode: "fixed_pack" as const,
        pack_size_value: 150,
        pack_size_unit: "g" as const,
        currency: "RON" as const,
        regular_price_ron: 6.09,
        promo_price_ron: null,
        effective_price_ron: 6.09,
        normalized_unit_price_ron: 40.6,
        normalized_unit: "kg" as const,
        loyalty_required: false,
        loyalty_program: null,
        min_quantity: 1,
        bundle_rule: null,
        in_stock_status: "in_stock" as const,
        provenance: {
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          store_scope: "ploiesti_city_flyer" as const,
          source_type: "web_catalog" as const,
          source_url: "https://carrefour.ro/produse/daucy-amestec-mexican-150g",
          fetched_at: "2026-12-27T09:00:00+02:00",
          valid_from: "2026-12-26T00:00:00+02:00",
          valid_to: "2027-01-03T23:59:59+02:00",
          last_verified_at: null,
          verification_status: "unverified" as const,
          promo_type: "none" as const,
          confidence_score: 0.96,
        },
      },
    ];

    const items = parseGroceryList(
      "Piept de pui, amestec mexican proaspat congelat, pasta de tomate, oua, tomi ketchup picant"
    );

    const result = optimizeBasket({
      items,
      offers: extraScrapedOffers,
      canonicalProducts,
      stores,
      now: baseNow,
    });

    expect(result.unmatched_item_ids).toEqual([]);
    expect(result.best_split_basket?.matched_items_count).toBe(5);
  });

  it("excludes expired offers automatically based on current timestamp", () => {
    const items = parseGroceryList("1 kg chicken");
    // After 2027-01-02 all fixture flyer windows are expired
    const result = optimizeBasket({
      items,
      offers,
      canonicalProducts,
      stores,
      now: new Date("2027-01-05T12:00:00+02:00"),
    });

    expect(result.best_single_store).toBeNull();
    expect(result.best_split_basket).toBeNull();
    expect(result.unmatched_item_ids).toEqual(["item-1"]);
  });
});
