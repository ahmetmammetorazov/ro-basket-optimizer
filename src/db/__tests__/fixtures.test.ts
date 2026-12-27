import { describe, expect, it } from "vitest";
import { SUPPORTED_RETAILERS } from "@/config/location";
import { loadPloiestiFixtureBundle } from "@/db/fixtures";

describe("Ploiești (RO-PH) fixture dataset", () => {
  const { stores, canonicalProducts, offers } = loadPloiestiFixtureBundle();

  it("contains 30–50 realistic RON offers across all 4 chains", () => {
    expect(offers.length).toBeGreaterThanOrEqual(30);
    expect(offers.length).toBeLessThanOrEqual(50);

    for (const retailer of SUPPORTED_RETAILERS) {
      const retailerOffers = offers.filter((o) => o.retailer_slug === retailer);
      expect(retailerOffers.length).toBeGreaterThanOrEqual(8);
    }
  });

  it("scopes every store branch and offer strictly to Ploiești, Prahova (RO-PH)", () => {
    expect(stores.length).toBe(5);

    const storeIds = new Set(stores.map((s) => s.id));
    expect(storeIds.has("branch-lidl-ploiesti-value-centre")).toBe(true);
    expect(storeIds.has("branch-carrefour-ploiesti-value-centre")).toBe(true);
    expect(storeIds.has("branch-kaufland-ploiesti-value-centre")).toBe(true);
    expect(storeIds.has("branch-profi-ploiesti-bucuresti-24-7")).toBe(true);
    expect(storeIds.has("branch-profi-ploiesti-bucuresti-2")).toBe(true);

    for (const store of stores) {
      expect(store.city).toBe("Ploiești");
      expect(store.county).toBe("Prahova");
      expect(store.county_code).toBe("RO-PH");
    }

    for (const offer of offers) {
      expect(offer.currency).toBe("RON");
      expect(offer.provenance.city).toBe("Ploiești");
      expect(offer.provenance.county).toBe("Prahova");
      expect(offer.provenance.county_code).toBe("RO-PH");
      expect(offer.provenance.source_type).toBe("fixture");
      expect(offer.provenance.verification_status).toBe("fixture_seed");
    }
  });

  it("maintains strict referential integrity for external IDs, canonical slugs, and store branches", () => {
    const externalIds = new Set<string>();
    const canonicalSlugs = new Set(canonicalProducts.map((p) => p.slug));
    const branchById = new Map(stores.map((s) => [s.id, s]));

    for (const offer of offers) {
      expect(externalIds.has(offer.external_id)).toBe(false);
      externalIds.add(offer.external_id);

      expect(offer.canonical_product_slug).not.toBeNull();
      expect(canonicalSlugs.has(offer.canonical_product_slug!)).toBe(true);

      if (offer.store_branch_id !== null) {
        const branch = branchById.get(offer.store_branch_id);
        expect(branch).toBeDefined();
        expect(branch?.retailer_slug).toBe(offer.retailer_slug);
      }
    }
  });

  it("covers exact brand matches, store-brand equivalents, variable-weight meats, and promo/scope edge cases", () => {
    // Exact brand match across all 4 chains (including 130g vs 140g pack variation)
    const laysOffers = offers.filter(
      (o) => o.canonical_product_slug === "lays-paprika-140g"
    );
    expect(new Set(laysOffers.map((o) => o.retailer_slug)).size).toBe(4);
    expect(new Set(laysOffers.map((o) => o.pack_size_value)).size).toBeGreaterThanOrEqual(2);

    // Store-brand milk equivalents across all 4 chains
    const milkOffers = offers.filter(
      (o) => o.canonical_product_slug === "lapte-3-5-1l"
    );
    expect(new Set(milkOffers.map((o) => o.retailer_slug)).size).toBe(4);

    // Variable-weight meat cuts
    const variableWeightOffers = offers.filter(
      (o) => o.pricing_mode === "per_kg_variable"
    );
    expect(variableWeightOffers.length).toBeGreaterThanOrEqual(8);

    // Promo diversity: loyalty_card, flyer_discount, multi_buy, weekend_special
    const promoTypes = new Set(offers.map((o) => o.provenance.promo_type));
    expect(promoTypes.has("loyalty_card")).toBe(true);
    expect(promoTypes.has("flyer_discount")).toBe(true);
    expect(promoTypes.has("multi_buy")).toBe(true);
    expect(promoTypes.has("weekend_special")).toBe(true);

    // Scope diversity: branch_verified, ploiesti_city_flyer, chain_flyer_unverified_local
    const scopes = new Set(offers.map((o) => o.provenance.store_scope));
    expect(scopes.has("branch_verified")).toBe(true);
    expect(scopes.has("ploiesti_city_flyer")).toBe(true);
    expect(scopes.has("chain_flyer_unverified_local")).toBe(true);

    // Partial assortment edge case: Profi omits bulk beef thigh
    const profiBeefThigh = offers.find(
      (o) =>
        o.retailer_slug === "profi" &&
        o.canonical_product_slug === "carne-vita-pulpa-kg"
    );
    expect(profiBeefThigh).toBeUndefined();
  });

  it("has accurate normalized unit prices matching pack size and effective RON price", () => {
    for (const offer of offers) {
      expect(offer.normalized_unit_price_ron).not.toBeNull();
      expect(offer.normalized_unit).not.toBeNull();

      let baseQuantity = offer.pack_size_value;
      if (offer.pack_size_unit === "g" || offer.pack_size_unit === "ml") {
        baseQuantity = offer.pack_size_value / 1000;
      }

      const expectedUnitPrice = offer.effective_price_ron / baseQuantity;
      expect(offer.normalized_unit_price_ron!).toBeCloseTo(expectedUnitPrice, 3);
    }
  });
});
