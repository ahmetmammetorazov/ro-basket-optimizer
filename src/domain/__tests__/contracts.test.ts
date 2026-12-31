import { describe, expect, it } from "vitest";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import {
  BasketOptimizationResultSchema,
  CanonicalProductSchema,
  ParsedListItemSchema,
  RawOfferSchema,
} from "@/domain";

describe("Domain contracts — Ploiești (RO-PH)", () => {
  const validProvenance = {
    city: "Ploiești",
    county: "Prahova",
    county_code: "RO-PH",
    store_scope: "ploiesti_city_flyer" as const,
    source_type: "fixture" as const,
    source_url: "fixture://ro-ph-ploiesti/offers/lidl.json#pilos-lapte-1l",
    fetched_at: "2026-12-27T08:00:00+02:00",
    valid_from: "2026-12-26T00:00:00+02:00",
    valid_to: "2027-01-01T23:59:59+02:00",
    last_verified_at: null,
    verification_status: "fixture_seed" as const,
    promo_type: "flyer_discount" as const,
    confidence_score: 0.95,
  };

  it("accepts a valid Ploiești RawOffer with flyer promo", () => {
    const parsed = RawOfferSchema.parse({
      external_id: "lidl-ph-pilos-milk-35-1l",
      retailer_slug: "lidl",
      store_branch_id: null,
      raw_title: "Pilos Lapte de consum 3,5% grăsime 1L",
      raw_brand: "Pilos",
      category_hint: "dairy",
      canonical_product_slug: "lapte-3-5-1l",
      pricing_mode: "fixed_pack",
      pack_size_value: 1,
      pack_size_unit: "l",
      currency: "RON",
      regular_price_ron: 6.49,
      promo_price_ron: 4.99,
      effective_price_ron: 4.99,
      normalized_unit_price_ron: 4.99,
      normalized_unit: "l",
      loyalty_required: false,
      loyalty_program: null,
      min_quantity: 1,
      bundle_rule: null,
      in_stock_status: "in_stock",
      provenance: validProvenance,
    });

    expect(parsed.effective_price_ron).toBe(4.99);
    expect(parsed.provenance.city).toBe("Ploiești");
  });

  it("rejects RawOffer when promo_price_ron exceeds regular_price_ron", () => {
    const result = RawOfferSchema.safeParse({
      external_id: "bad-promo",
      retailer_slug: "kaufland",
      raw_title: "Lapte Zuzu 1L",
      pricing_mode: "fixed_pack",
      pack_size_value: 1,
      pack_size_unit: "l",
      currency: "RON",
      regular_price_ron: 6.99,
      promo_price_ron: 7.49,
      effective_price_ron: 7.49,
      provenance: validProvenance,
    });

    expect(result.success).toBe(false);
  });

  it("rejects RawOffer when loyalty_required is true without loyalty_program", () => {
    const result = RawOfferSchema.safeParse({
      external_id: "missing-loyalty-program",
      retailer_slug: "lidl",
      raw_title: "Lay's Paprika 140g",
      pricing_mode: "fixed_pack",
      pack_size_value: 140,
      pack_size_unit: "g",
      currency: "RON",
      regular_price_ron: 7.99,
      promo_price_ron: 5.99,
      effective_price_ron: 5.99,
      loyalty_required: true,
      loyalty_program: null,
      provenance: {
        ...validProvenance,
        promo_type: "loyalty_card",
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects RawOffer when valid_to precedes valid_from", () => {
    const result = RawOfferSchema.safeParse({
      external_id: "inverted-window",
      retailer_slug: "carrefour",
      raw_title: "Piept de pui 1kg",
      pricing_mode: "per_kg_variable",
      pack_size_value: 1,
      pack_size_unit: "kg",
      currency: "RON",
      regular_price_ron: 27.99,
      promo_price_ron: null,
      effective_price_ron: 27.99,
      provenance: {
        ...validProvenance,
        promo_type: "none",
        valid_from: "2027-01-05T00:00:00+02:00",
        valid_to: "2027-01-01T00:00:00+02:00",
      },
    });

    expect(result.success).toBe(false);
  });

  it("rejects branch_verified RawOffer without store_branch_id", () => {
    const result = RawOfferSchema.safeParse({
      external_id: "missing-branch-id",
      retailer_slug: "carrefour",
      store_branch_id: null,
      raw_title: "Pulpe pui 1kg",
      pricing_mode: "per_kg_variable",
      pack_size_value: 1,
      pack_size_unit: "kg",
      currency: "RON",
      regular_price_ron: 16.99,
      promo_price_ron: null,
      effective_price_ron: 16.99,
      provenance: {
        ...validProvenance,
        store_scope: "branch_verified",
        promo_type: "none",
      },
    });

    expect(result.success).toBe(false);
  });

  it("validates CanonicalProduct store-brand requirement", () => {
    const valid = CanonicalProductSchema.safeParse({
      id: "prod-pilos-milk-1l",
      slug: "pilos-lapte-3-5-1l",
      name_ro: "Pilos Lapte 3,5% 1L",
      name_en: "Pilos Whole Milk 3.5% 1L",
      brand: "Pilos",
      is_store_brand: true,
      store_brand_retailer: "lidl",
      category: "dairy",
      subcategory: "milk",
      base_unit: "l",
      standard_pack_size: 1,
      standard_pack_unit: "l",
      attributes: { fat_percent: 3.5 },
      aliases: ["lapte 3.5%", "pilos lapte"],
    });
    expect(valid.success).toBe(true);

    const invalid = CanonicalProductSchema.safeParse({
      id: "prod-bad-store-brand",
      slug: "bad-store-brand",
      name_ro: "Produs marcă proprie",
      name_en: "Store brand item",
      is_store_brand: true,
      store_brand_retailer: null,
      category: "dairy",
      base_unit: "l",
      standard_pack_size: 1,
      standard_pack_unit: "l",
    });
    expect(invalid.success).toBe(false);
  });

  it("enforces clarification chips for ambiguous ParsedListItem", () => {
    const ambiguousValid = ParsedListItemSchema.safeParse({
      id: "item-5",
      raw_text: "dairy products",
      normalized_query: "dairy products",
      quantity: 1,
      unit: "buc",
      canonical_category: "dairy",
      is_ambiguous: true,
      ambiguity_reason: 'Broad category "dairy products" could mean milk, yogurt, cheese, or butter.',
      clarification_chips: [
        {
          label: "1L Milk (3.5%)",
          suggested_query: "1 L milk",
          canonical_category: "dairy",
          canonical_product_slug: "lapte-3-5-1l",
        },
        {
          label: "Yogurt (400g)",
          suggested_query: "400 g yogurt",
          canonical_category: "dairy",
          canonical_product_slug: "iaurt-natural-400g",
        },
      ],
      confidence_score: 0.45,
    });
    expect(ambiguousValid.success).toBe(true);

    const ambiguousWithoutChips = ParsedListItemSchema.safeParse({
      id: "item-bad",
      raw_text: "dairy products",
      normalized_query: "dairy products",
      quantity: 1,
      unit: "buc",
      is_ambiguous: true,
      ambiguity_reason: "Too broad",
      clarification_chips: [],
      confidence_score: 0.4,
    });
    expect(ambiguousWithoutChips.success).toBe(false);
  });

  it("validates a minimal BasketOptimizationResult scoped to Ploiești", () => {
    const result = BasketOptimizationResultSchema.parse({
      location: DEFAULT_LOCATION_SCOPE,
      currency: "RON",
      data_source_mode: "fixture",
      requested_items: [],
      single_store_rankings: [],
      best_single_store: null,
      best_split_basket: null,
      savings_delta_ron: 0,
      savings_percent: 0,
      unmatched_item_ids: [],
      warnings: [
        {
          code: "fixture_data_notice",
          severity: "info",
          message:
            "Fixture dataset for Ploiești (RO-PH); verify in-store shelf prices before checkout.",
          item_id: null,
          retailer_slug: null,
          offer_external_id: null,
        },
      ],
      computed_at: "2026-12-27T18:00:00+02:00",
    });

    expect(result.location.county_code).toBe("RO-PH");
    expect(result.currency).toBe("RON");
  });
});
