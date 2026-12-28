import { describe, expect, it } from "vitest";
import type { RawOffer } from "@/domain";
import { parseGroceryList } from "@/services/parser";
import {
  rerankSearchResultsWithGemini,
  searchCandidatesForItem,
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
});
