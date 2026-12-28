import { describe, expect, it } from "vitest";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import {
  LidlFixtureAdapter,
  normalizeOfferUnitPrice,
  runRetailerAdapter,
  type AdapterFetchContext,
  type RawAdapterPayload,
} from "@/adapters";

describe("LidlFixtureAdapter — Ploiești (RO-PH)", () => {
  const ploiestiContext: AdapterFetchContext = {
    location: DEFAULT_LOCATION_SCOPE,
    sourceMode: "fixture",
    now: new Date("2026-12-28T10:00:00+02:00"),
  };

  it("executes fetchRaw -> parseOffers -> normalizeUnitPrice for Ploiești Lidl fixtures", async () => {
    const adapter = new LidlFixtureAdapter();
    const result = await runRetailerAdapter(adapter, ploiestiContext);

    expect(result.retailerSlug).toBe("lidl");
    expect(result.regionSlug).toBe("ro-ph-ploiesti");
    expect(result.sourceType).toBe("fixture");
    expect(result.offers).toHaveLength(11);

    for (const offer of result.offers) {
      expect(offer.retailer_slug).toBe("lidl");
      expect(offer.currency).toBe("RON");
      expect(offer.provenance.city).toBe("Ploiești");
      expect(offer.provenance.county_code).toBe("RO-PH");
      expect(offer.normalized_unit_price_ron).not.toBeNull();
      expect(offer.normalized_unit).not.toBeNull();
    }

    const lays = result.offers.find(
      (o) => o.external_id === "lidl-ph-lays-paprika-140g"
    );
    expect(lays?.normalized_unit).toBe("kg");
    expect(lays?.normalized_unit_price_ron).toBe(46.3571);

    const milk = result.offers.find(
      (o) => o.external_id === "lidl-ph-pilos-lapte-35-1l"
    );
    expect(milk?.loyalty_required).toBe(true);
    expect(milk?.loyalty_program).toBe("Lidl Plus");
    expect(milk?.normalized_unit_price_ron).toBe(4.89);
  });

  it("normalizes unit prices deterministically across mass, volume, count, and variable-weight units", () => {
    expect(
      normalizeOfferUnitPrice({
        effective_price_ron: 6.49,
        pack_size_value: 140,
        pack_size_unit: "g",
        pricing_mode: "fixed_pack",
      })
    ).toEqual({
      normalized_unit_price_ron: 46.3571,
      normalized_unit: "kg",
    });

    expect(
      normalizeOfferUnitPrice({
        effective_price_ron: 5.5,
        pack_size_value: 500,
        pack_size_unit: "ml",
        pricing_mode: "fixed_pack",
      })
    ).toEqual({
      normalized_unit_price_ron: 11,
      normalized_unit: "l",
    });

    expect(
      normalizeOfferUnitPrice({
        effective_price_ron: 11.99,
        pack_size_value: 10,
        pack_size_unit: "buc",
        pricing_mode: "fixed_pack",
      })
    ).toEqual({
      normalized_unit_price_ron: 1.199,
      normalized_unit: "buc",
    });

    expect(
      normalizeOfferUnitPrice({
        effective_price_ron: 18,
        pack_size_value: 6,
        pack_size_unit: "pack",
        pricing_mode: "fixed_pack",
      })
    ).toEqual({
      normalized_unit_price_ron: 3,
      normalized_unit: "buc",
    });

    expect(() =>
      normalizeOfferUnitPrice({
        effective_price_ron: 24.99,
        pack_size_value: 1,
        pack_size_unit: "l",
        pricing_mode: "per_kg_variable",
      })
    ).toThrow(/Variable-weight offer requires mass unit/);
  });

  it("refuses to serve fixture data in live mode or for unsupported regions", async () => {
    const adapter = new LidlFixtureAdapter();

    await expect(
      adapter.fetchRaw({
        ...ploiestiContext,
        sourceMode: "live",
      })
    ).rejects.toThrow(/cannot run in "live" mode/);

    await expect(
      adapter.fetchRaw({
        ...ploiestiContext,
        location: {
          country_code: "RO",
          county_code: "RO-B",
          county: "București",
          city: "București",
          region_slug: "ro-b-bucuresti",
          currency: "RON",
        },
      })
    ).rejects.toThrow(/does not support region "ro-b-bucuresti"/);
  });

  it("filters branch-bound offers while keeping Ploiești city-flyer offers", async () => {
    const adapter = new LidlFixtureAdapter();

    const valueCentreResult = await runRetailerAdapter(adapter, {
      ...ploiestiContext,
      storeBranchIds: ["branch-lidl-ploiesti-value-centre"],
    });
    expect(
      valueCentreResult.offers.some(
        (o) => o.external_id === "lidl-ph-oua-m-10buc"
      )
    ).toBe(true);
    expect(valueCentreResult.offers).toHaveLength(11);

    const otherBranchResult = await runRetailerAdapter(adapter, {
      ...ploiestiContext,
      storeBranchIds: ["branch-lidl-other-branch"],
    });
    expect(
      otherBranchResult.offers.some(
        (o) => o.external_id === "lidl-ph-oua-m-10buc"
      )
    ).toBe(false);
    expect(otherBranchResult.offers).toHaveLength(10);
  });

  it("rejects malformed or cross-retailer/cross-region records in parseOffers", () => {
    const adapter = new LidlFixtureAdapter();

    const wrongRetailerPayload: RawAdapterPayload = {
      retailerSlug: "lidl",
      regionSlug: "ro-ph-ploiesti",
      sourceType: "fixture",
      sourceUrl: "fixture://ro-ph-ploiesti/offers/lidl.json",
      fetchedAt: "2026-12-28T10:00:00+02:00",
      payload: [
        {
          external_id: "kaufland-leak",
          retailer_slug: "kaufland",
          store_branch_id: null,
          raw_title: "Lapte 1L",
          pricing_mode: "fixed_pack",
          pack_size_value: 1,
          pack_size_unit: "l",
          currency: "RON",
          regular_price_ron: 6.49,
          promo_price_ron: 5.49,
          effective_price_ron: 5.49,
          provenance: {
            city: "Ploiești",
            county: "Prahova",
            county_code: "RO-PH",
            store_scope: "ploiesti_city_flyer",
            source_type: "fixture",
            source_url: "fixture://ro-ph-ploiesti/offers/lidl.json#leak",
            fetched_at: "2026-12-28T08:00:00+02:00",
            valid_from: "2026-12-26T00:00:00+02:00",
            valid_to: "2027-01-01T23:59:59+02:00",
            verification_status: "fixture_seed",
            promo_type: "flyer_discount",
            confidence_score: 0.9,
          },
        },
      ],
    };

    expect(() =>
      adapter.parseOffers(wrongRetailerPayload, ploiestiContext)
    ).toThrow(/expected "lidl"/);
  });
});
