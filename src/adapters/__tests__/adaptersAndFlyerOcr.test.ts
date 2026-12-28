import { describe, expect, it } from "vitest";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import {
  CarrefourFixtureAdapter,
  KauflandFixtureAdapter,
  ProfiFixtureAdapter,
  fetchAllPloiestiOffersViaAdapters,
  ingestFlyerOcrBatch,
  runRetailerAdapter,
  type AdapterFetchContext,
} from "@/adapters";

describe("Kaufland, Carrefour & Profi adapters — Ploiești (RO-PH)", () => {
  const context: AdapterFetchContext = {
    location: DEFAULT_LOCATION_SCOPE,
    sourceMode: "fixture",
    now: new Date("2026-12-28T10:00:00+02:00"),
  };

  it("runs KauflandFixtureAdapter, CarrefourFixtureAdapter, and ProfiFixtureAdapter cleanly", async () => {
    const [kaufland, carrefour, profi] = await Promise.all([
      runRetailerAdapter(new KauflandFixtureAdapter(), context),
      runRetailerAdapter(new CarrefourFixtureAdapter(), context),
      runRetailerAdapter(new ProfiFixtureAdapter(), context),
    ]);

    expect(kaufland.retailerSlug).toBe("kaufland");
    expect(kaufland.offers).toHaveLength(11);
    expect(carrefour.retailerSlug).toBe("carrefour");
    expect(carrefour.offers).toHaveLength(11);
    expect(profi.retailerSlug).toBe("profi");
    expect(profi.offers).toHaveLength(10);

    for (const run of [kaufland, carrefour, profi]) {
      expect(run.sourceType).toBe("fixture");
      expect(run.regionSlug).toBe("ro-ph-ploiesti");
      for (const offer of run.offers) {
        expect(offer.provenance.city).toBe("Ploiești");
        expect(offer.provenance.county_code).toBe("RO-PH");
        expect(offer.normalized_unit_price_ron).not.toBeNull();
      }
    }
  });

  it("aggregates all 43 Ploiești offers across all 4 chains via the adapter registry", async () => {
    const aggregated = await fetchAllPloiestiOffersViaAdapters(context);
    expect(aggregated.runs).toHaveLength(4);
    expect(aggregated.offers).toHaveLength(43);

    const retailers = new Set(aggregated.offers.map((o) => o.retailer_slug));
    expect(retailers).toEqual(new Set(["lidl", "kaufland", "carrefour", "profi"]));
  });

  it("blocks live mode and non-Ploiești regions across all new fixture adapters", async () => {
    const adapters = [
      new KauflandFixtureAdapter(),
      new CarrefourFixtureAdapter(),
      new ProfiFixtureAdapter(),
    ];

    for (const adapter of adapters) {
      await expect(
        adapter.fetchRaw({ ...context, sourceMode: "live" })
      ).rejects.toThrow(/cannot run in "live" mode/);

      await expect(
        adapter.fetchRaw({
          ...context,
          location: {
            country_code: "RO",
            county_code: "RO-BV",
            county: "Brașov",
            city: "Brașov",
            region_slug: "ro-bv-brasov",
            currency: "RON",
          },
        })
      ).rejects.toThrow(/does not support region "ro-bv-brasov"/);
    }
  });
});

describe("Flyer / OCR ingestion contract — Quarantine-first accuracy", () => {
  const sampleSha =
    "a".repeat(64);

  it("accepts high-confidence valid Ploiești OCR tiles and quarantines risky ones", () => {
    const outcome = ingestFlyerOcrBatch({
      extractor_version: "ocr-v0.1",
      document: {
        flyer_id: "kaufland-ph-w52-2026",
        retailer_slug: "kaufland",
        location: DEFAULT_LOCATION_SCOPE,
        store_branch_ids: ["branch-kaufland-ploiesti-value-centre"],
        store_scope: "ploiesti_city_flyer",
        source_url: "https://example.invalid/flyers/kaufland-ploiesti-w52.pdf",
        fetched_at: "2026-12-28T08:00:00+02:00",
        valid_from: "2026-12-26T00:00:00+02:00",
        valid_to: "2027-01-01T23:59:59+02:00",
        page_count: 16,
        document_sha256: sampleSha,
      },
      candidates: [
        // 1. Valid high-confidence tile -> accepted
        {
          candidate_id: "p2-t1",
          raw_title: "Lay's Paprika 140g",
          raw_brand: "Lay's",
          category_hint: "snacks",
          canonical_product_slug: "lays-paprika-140g",
          raw_price_text: "5,79 LEI (cu Kaufland Card) / 8,19 LEI",
          pricing_mode: "fixed_pack",
          pack_size_value: 140,
          pack_size_unit: "g",
          regular_price_ron: 8.19,
          promo_price_ron: 5.79,
          loyalty_required: true,
          loyalty_program: "Kaufland Card",
          min_quantity: 1,
          bundle_rule: null,
          promo_type: "loyalty_card",
          ocr_confidence: 0.94,
          bbox: { page: 2, x: 40, y: 120, width: 220, height: 180 },
          extraction_notes: null,
        },
        // 2. Low OCR confidence -> quarantined
        {
          candidate_id: "p4-t3",
          raw_title: "Lapte UHT 1L (blurry)",
          raw_price_text: "4,?? LEI",
          pack_size_value: 1,
          pack_size_unit: "l",
          regular_price_ron: 6.29,
          promo_price_ron: 4.99,
          ocr_confidence: 0.62,
          bbox: { page: 4, x: 10, y: 50, width: 180, height: 150 },
        },
        // 3. Inverted promo price (promo > regular) -> quarantined by RawOffer invariant
        {
          candidate_id: "p5-t2",
          raw_title: "Piept pui 1kg",
          raw_price_text: "29,99 / 25,99",
          pricing_mode: "per_kg_variable",
          pack_size_value: 1,
          pack_size_unit: "kg",
          regular_price_ron: 25.99,
          promo_price_ron: 29.99,
          ocr_confidence: 0.92,
          bbox: { page: 5, x: 20, y: 60, width: 200, height: 160 },
        },
        // 4. Missing pack size -> quarantined
        {
          candidate_id: "p7-t1",
          raw_title: "Iaurt natural",
          raw_price_text: "3,19 LEI",
          pack_size_value: null,
          pack_size_unit: null,
          regular_price_ron: 3.59,
          promo_price_ron: 3.19,
          ocr_confidence: 0.91,
          bbox: { page: 7, x: 15, y: 80, width: 150, height: 140 },
        },
      ],
    });

    expect(outcome.accepted).toHaveLength(1);
    expect(outcome.accepted[0]).toMatchObject({
      external_id: "kaufland-ph-w52-2026-p2-t1",
      retailer_slug: "kaufland",
      effective_price_ron: 5.79,
      normalized_unit: "kg",
      normalized_unit_price_ron: 41.3571,
      loyalty_required: true,
      loyalty_program: "Kaufland Card",
    });
    expect(outcome.accepted[0]?.provenance.source_type).toBe("flyer_ocr");
    expect(outcome.accepted[0]?.provenance.verification_status).toBe(
      "flyer_matched"
    );
    expect(outcome.accepted[0]?.provenance.source_url).toContain(
      "#page=2&tile=p2-t1"
    );

    expect(outcome.quarantined).toHaveLength(3);
    expect(outcome.quarantined.map((q) => q.candidate_id)).toEqual([
      "p4-t3",
      "p5-t2",
      "p7-t1",
    ]);
  });
});
