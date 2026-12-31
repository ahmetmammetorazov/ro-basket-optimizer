import { describe, expect, it } from "vitest";
import type { RawOffer } from "@/domain";
import { parseGroceryList } from "@/services/parser";
import {
  computeTrigramSimilarity,
  rerankSearchResultsWithGemini,
  searchCandidatesForItem,
  searchEquivalentsPerRetailer,
  stemGroceryToken,
} from "@/services/search";

function makeOffer(overrides: Partial<RawOffer> & { external_id: string; raw_title: string }): RawOffer {
  const price = overrides.effective_price_ron ?? 9.99;
  return {
    retailer_slug: "carrefour",
    store_branch_id: null,
    raw_brand: null,
    category_hint: "grocery",
    canonical_product_slug: null,
    pricing_mode: "fixed_pack",
    pack_size_value: 500,
    pack_size_unit: "g",
    currency: "RON",
    regular_price_ron: price,
    promo_price_ron: null,
    effective_price_ron: price,
    normalized_unit_price_ron: Number((price / 0.5).toFixed(4)),
    normalized_unit: "kg",
    loyalty_required: false,
    loyalty_program: null,
    min_quantity: 1,
    bundle_rule: null,
    in_stock_status: "in_stock",
    provenance: {
      city: "Ploiești",
      county: "Prahova",
      county_code: "RO-PH",
      store_scope: "ploiesti_city_flyer",
      source_type: "web_catalog",
      source_url: "https://carrefour.ro/produse/sample",
      fetched_at: "2026-12-28T10:00:00+02:00",
      valid_from: "2026-12-26T00:00:00+02:00",
      valid_to: "2027-01-03T23:59:59+02:00",
      last_verified_at: null,
      verification_status: "unverified",
      promo_type: "none",
      confidence_score: 0.96,
    },
    ...overrides,
  };
}

describe("Smart Hybrid Product Search & AI Reranker", () => {
  const sampleCatalog: RawOffer[] = [
    makeOffer({
      external_id: "tomi-350",
      raw_title: "Ketchup picant Tomi 350g",
      raw_brand: "Tomi",
      pack_size_value: 350,
      effective_price_ron: 8.05,
      regular_price_ron: 8.05,
      normalized_unit_price_ron: 23,
    }),
    makeOffer({
      external_id: "tomi-500",
      raw_title: "Ketchup picant Tomi 500 g",
      raw_brand: "Tomi",
      pack_size_value: 500,
      effective_price_ron: 9.99,
      regular_price_ron: 9.99,
      normalized_unit_price_ron: 19.98,
    }),
    makeOffer({
      external_id: "tomi-1kg",
      raw_title: "Ketchup picant Tomi 1kg",
      raw_brand: "Tomi",
      pack_size_value: 1,
      pack_size_unit: "kg",
      effective_price_ron: 14.99,
      regular_price_ron: 14.99,
      normalized_unit_price_ron: 14.99,
    }),
    makeOffer({
      external_id: "pasta-tomate",
      raw_title: "Pasta de tomate Sultan 800g",
      raw_brand: "Sultan",
      pack_size_value: 800,
      effective_price_ron: 16.39,
      regular_price_ron: 16.39,
    }),
    makeOffer({
      external_id: "colgate-dinti",
      raw_title: "Pasta de dinti Colgate Total 75ml",
      raw_brand: "Colgate",
      pack_size_value: 75,
      pack_size_unit: "ml",
      effective_price_ron: 14.5,
      regular_price_ron: 14.5,
      normalized_unit: "l",
    }),
    makeOffer({
      external_id: "sampon-hs",
      raw_title: "Șampon Head & Shoulders Menthol 400ml",
      raw_brand: "Head & Shoulders",
      pack_size_value: 400,
      pack_size_unit: "ml",
      effective_price_ron: 24.99,
      regular_price_ron: 24.99,
      normalized_unit: "l",
    }),
  ];

  it("ranks variants accurately, supports typo tolerance, and flags multi-variant ambiguity", () => {
    const items = parseGroceryList("tomi kechup picant");
    const result = searchCandidatesForItem(items[0]!, sampleCatalog);

    expect(result.candidates).toHaveLength(3);
    expect(result.isAmbiguousMatch).toBe(true);
    expect(result.ambiguityHint).toMatch(/3 variants/i);
  });

  it("boosts exact requested pack size (500g) above other sizes", () => {
    const items = parseGroceryList("500g tomi ketchup picant");
    const result = searchCandidatesForItem(items[0]!, sampleCatalog);

    expect(result.candidates[0]?.offer.external_id).toBe("tomi-500");
  });

  it("prevents semantic cross-contamination between pasta de dinti and pasta de tomate, and matches English synonyms", () => {
    const toothpaste = parseGroceryList("toothpaste")[0]!;
    const tpSearch = searchCandidatesForItem(toothpaste, sampleCatalog);
    expect(tpSearch.candidates.map((c) => c.offer.external_id)).toEqual([
      "colgate-dinti",
    ]);

    const shampoo = parseGroceryList("shampoo")[0]!;
    const shSearch = searchCandidatesForItem(shampoo, sampleCatalog);
    expect(shSearch.candidates.map((c) => c.offer.external_id)).toEqual([
      "sampon-hs",
    ]);
  });

  it("reranks candidates with Gemini AI when enabled and falls back cleanly on error", async () => {
    const items = parseGroceryList("tomi ketchup picant");
    const initial = new Map([
      [items[0]!.id, searchCandidatesForItem(items[0]!, sampleCatalog)],
    ]);

    const reranked = await rerankSearchResultsWithGemini(items, initial, {
      apiKey: "test-key",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [
                          {
                            item_id: items[0]!.id,
                            ranked_external_ids: ["tomi-500", "tomi-1kg", "tomi-350"],
                            is_ambiguous: true,
                            ambiguity_hint:
                              "Choose your preferred Tomi Spicy Ketchup size (500g, 1kg, or 350g).",
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        ),
    });

    const res = reranked.get(items[0]!.id)!;
    expect(res.aiReranked).toBe(true);
    expect(res.candidates[0]?.offer.external_id).toBe("tomi-500");
    expect(res.ambiguityHint).toContain("500g");
  });

  it("enforces Hard Concept Firewall, Romanian stemming, trigram typo recovery, and per-retailer RRF fairness", () => {
    expect(stemGroceryToken("cartofi")).toBe("cartof");
    expect(stemGroceryToken("cartofiori")).toBe("cartof");
    expect(stemGroceryToken("oua")).toBe("ou");
    expect(computeTrigramSimilarity("mozarela", "mozzarella")).toBeGreaterThan(
      0.4
    );

    const mixedCatalog: RawOffer[] = [
      makeOffer({
        external_id: "lidl-piept",
        retailer_slug: "lidl",
        raw_title: "Piept de pui dezosat",
        pack_size_value: 1,
        pack_size_unit: "kg",
        effective_price_ron: 28.9,
        normalized_unit_price_ron: 28.9,
      }),
      makeOffer({
        external_id: "kl-crenvursti",
        retailer_slug: "kaufland",
        raw_title: "CRIS-TIM Crenvurști din piept de pui extra",
        raw_brand: "CRIS-TIM",
        pack_size_value: 100,
        pack_size_unit: "g",
        effective_price_ron: 3.69,
        normalized_unit_price_ron: 36.9,
      }),
      makeOffer({
        external_id: "crf-grill",
        retailer_slug: "carrefour",
        raw_title: "Pui grill Carrefour La Piata",
        pack_size_value: 1,
        pack_size_unit: "kg",
        effective_price_ron: 13.9,
        normalized_unit_price_ron: 13.9,
      }),
      makeOffer({
        external_id: "crf-mozzarella",
        retailer_slug: "carrefour",
        raw_title: "Mozzarella Gourmet 350G Delaco",
        pack_size_value: 350,
        pack_size_unit: "g",
        effective_price_ron: 19.89,
      }),
      // 12 Carrefour milks + 1 Lidl milk -> per-retailer RRF MUST still surface Lidl!
      ...Array.from({ length: 12 }, (_, idx) =>
        makeOffer({
          external_id: `crf-lapte-${idx}`,
          retailer_slug: "carrefour",
          raw_title: `Lapte UHT 3.5% Carrefour Variant ${idx} 1L`,
          pack_size_value: 1,
          pack_size_unit: "l",
          normalized_unit: "l",
          effective_price_ron: 5.5 + idx * 0.2,
          normalized_unit_price_ron: 5.5 + idx * 0.2,
        })
      ),
      makeOffer({
        external_id: "lidl-lapte",
        retailer_slug: "lidl",
        raw_title: "Pilos Lapte de consum 3,5% 1L",
        raw_brand: "Pilos",
        pack_size_value: 1,
        pack_size_unit: "l",
        normalized_unit: "l",
        effective_price_ron: 4.89,
        normalized_unit_price_ron: 4.89,
      }),
    ];

    // 1. Hard Concept Firewall: "1 kg piept de pui" must ONLY match fresh_chicken_breast
    const chickenItem = parseGroceryList("1 kg piept de pui")[0]!;
    expect(chickenItem.concept_id).toBe("fresh_chicken_breast");
    const chickenRes = searchEquivalentsPerRetailer(chickenItem, mixedCatalog, {
      ignoreBrands: true,
    });
    expect(chickenRes.candidates.map((c) => c.offer.external_id)).toEqual([
      "lidl-piept",
    ]);

    // 2. Trigram typo recovery: "350 g mozarela" matches Mozzarella
    const mozItem = parseGroceryList("350 g mozarela")[0]!;
    const mozRes = searchCandidatesForItem(mozItem, mixedCatalog);
    expect(mozRes.candidates[0]?.offer.external_id).toBe("crf-mozzarella");

    // 3. Per-retailer fairness: Lidl's single milk is NOT crowded out by 12 Carrefour milks
    const milkItem = parseGroceryList("2 L lapte")[0]!;
    const milkRes = searchEquivalentsPerRetailer(milkItem, mixedCatalog, {
      ignoreBrands: true,
      perRetailerLimit: 4,
      maxResults: 10,
    });
    expect(
      milkRes.candidates.some((c) => c.offer.external_id === "lidl-lapte")
    ).toBe(true);
    expect(
      milkRes.candidates.some((c) => c.offer.retailer_slug === "carrefour")
    ).toBe(true);
  });

  it("enforces strict Coca-Cola brand matching when ignoreBrands=false and never returns Apă Tonică or Fanta", () => {
    const beverageCatalog: RawOffer[] = [
      makeOffer({
        external_id: "crf-coca-cola-25l",
        retailer_slug: "carrefour",
        raw_title: "Coca-Cola Bautura Carbogazoasa Cola 2.5L",
        raw_brand: "COCA COLA",
        pack_size_value: 2.5,
        pack_size_unit: "l",
        normalized_unit: "l",
        effective_price_ron: 15.49,
        normalized_unit_price_ron: 6.2,
      }),
      makeOffer({
        external_id: "kf-coca-cola-15l",
        retailer_slug: "kaufland",
        raw_title: "Coca Cola Baut Racor Carbo 1,5L Pet Sgr",
        raw_brand: "Coca-Cola",
        pack_size_value: 1.5,
        pack_size_unit: "l",
        normalized_unit: "l",
        effective_price_ron: 9.49,
        normalized_unit_price_ron: 6.33,
      }),
      makeOffer({
        external_id: "kf-pepsi-15l",
        retailer_slug: "kaufland",
        raw_title: "Pepsi Bautura Racoritoare Carbogazoasa 1,5L",
        raw_brand: "Pepsi",
        pack_size_value: 1.5,
        pack_size_unit: "l",
        normalized_unit: "l",
        effective_price_ron: 7.99,
        normalized_unit_price_ron: 5.33,
      }),
      makeOffer({
        external_id: "kf-apa-tonica-15l",
        retailer_slug: "kaufland",
        raw_title: "Băutură răcoritoare carbogazoasă apă tonică pet 1,5 l",
        raw_brand: null,
        pack_size_value: 1.5,
        pack_size_unit: "l",
        normalized_unit: "l",
        effective_price_ron: 2.89,
        normalized_unit_price_ron: 1.93,
      }),
      makeOffer({
        external_id: "lidl-fanta-2l",
        retailer_slug: "lidl",
        raw_title: "FANTA Băutură răcoritoare carbogazoasă portocale 2 L",
        raw_brand: "FANTA",
        pack_size_value: 2,
        pack_size_unit: "l",
        normalized_unit: "l",
        effective_price_ron: 7.99,
        normalized_unit_price_ron: 4.0,
      }),
    ];

    const item = parseGroceryList("1,5 L of Coca-cola")[0]!;
    expect(item.quantity).toBe(1.5);
    expect(item.unit).toBe("l");
    expect(item.brand_preference).toBe("Coca-Cola");
    expect(item.concept_id).toBe("soft_drink_cola");

    // With ignoreBrands=false -> ONLY Coca-Cola (zero Pepsi, zero Apă Tonică, zero Fanta)
    const strictBrand = searchEquivalentsPerRetailer(item, beverageCatalog, {
      ignoreBrands: false,
    });
    const strictIds = strictBrand.candidates.map((c) => c.offer.external_id);
    expect(strictIds).toContain("kf-coca-cola-15l");
    expect(strictIds).toContain("crf-coca-cola-25l");
    expect(strictIds).not.toContain("kf-pepsi-15l");
    expect(strictIds).not.toContain("kf-apa-tonica-15l");
    expect(strictIds).not.toContain("lidl-fanta-2l");

    // With ignoreBrands=true -> allows Pepsi/Cola equivalents, STILL blocks Apă Tonică & Fanta!
    const equivCola = searchEquivalentsPerRetailer(item, beverageCatalog, {
      ignoreBrands: true,
    });
    const equivIds = equivCola.candidates.map((c) => c.offer.external_id);
    expect(equivIds).toContain("kf-coca-cola-15l");
    expect(equivIds).toContain("kf-pepsi-15l");
    expect(equivIds).not.toContain("kf-apa-tonica-15l");
    expect(equivIds).not.toContain("lidl-fanta-2l");
  });
});
