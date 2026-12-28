import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/optimize/route";
import { applyClarificationChip, parseGroceryList } from "@/services/parser";

describe("POST /api/optimize — Ploiești vertical slice API", () => {
  it("rejects products missing an explicit quantity/measurement with 400 MISSING_QUANTITY", async () => {
    const request = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rawInput: "piept de pui, 2 L lapte",
        useAiSearch: false,
        asOf: "2026-12-27T12:00:00+02:00",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(400);

    const data = await response.json();
    expect(data.code).toBe("MISSING_QUANTITY");
    expect(data.missingQuantityItems).toHaveLength(1);
    expect(data.missingQuantityItems[0].raw_text).toBe("piept de pui");
    expect(data.missingQuantityItems[0].suggested_examples.length).toBeGreaterThan(0);
  });

  it("parses rawInput with mandatory quantities, flags ambiguous dairy products, and optimizes 1/2/3-store trips", async () => {
    const request = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rawInput:
          "2 L of milk, 2 kg of beef, 1 kg of chicken meat, 1 pack Lay's paprika chips, dairy products",
        useAiSearch: false,
        asOf: "2026-12-27T12:00:00+02:00",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.parsedItems).toHaveLength(5);
    expect(data.parsedItems[4].is_ambiguous).toBe(true);
    expect(data.result.location.county_code).toBe("RO-PH");
    expect(data.result.best_single_store.retailer_slug).toBe("kaufland");
    expect(data.result.best_two_store_basket).not.toBeNull();
    expect(data.result.best_three_store_basket).not.toBeNull();
    expect(data.result.item_store_comparisons).toHaveLength(5);
    // Chicken meat (item-3) must have cross-store equivalents across multiple shops
    const chickenComparison = data.result.item_store_comparisons[2];
    expect(chickenComparison.has_cross_store_equivalent).toBe(true);
    expect(chickenComparison.comparable_store_count).toBeGreaterThanOrEqual(2);
    expect(data.result.unmatched_item_ids).toEqual(["item-5"]);
    expect(data.stores).toHaveLength(5);
  });

  it("re-optimizes cleanly after resolving an ambiguity chip and ignores brand when comparing cheapest equivalents", async () => {
    const initial = parseGroceryList(
      "2 L of Zuzu milk, 2 kg of beef, 1 kg of chicken, 1 pack Lay's paprika chips, dairy products"
    );
    const dairyItem = initial[4]!;
    const yogurtChip = dairyItem.clarification_chips.find(
      (c) => c.canonical_product_slug === "iaurt-natural-400g"
    )!;
    const refined = applyClarificationChip(initial, dairyItem.id, yogurtChip);

    const request = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: refined,
        includeLoyaltyPromos: true,
        ignoreBrands: true,
        useAiSearch: false,
        asOf: "2026-12-27T12:00:00+02:00",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.result.unmatched_item_ids).toEqual([]);
    // Because ignoreBrands=true, "2 L of Zuzu milk" still compares cheapest equivalent milk across stores (e.g. Pilos 4.89 RON/L at Lidl)
    const milkComparison = data.result.item_store_comparisons[0];
    expect(milkComparison.comparable_store_count).toBeGreaterThanOrEqual(3);
    expect(milkComparison.cheapest_retailer_slug).toBe("lidl");
    expect(data.result.best_single_store.total_ron).toBe(133.33);
    expect(data.result.best_two_store_basket.total_ron).toBe(131.43);
    expect(data.result.best_split_basket.total_ron).toBe(131.43);
    expect(data.result.savings_delta_ron).toBe(1.9);
  });

  it("pins an exact user-selected offer via selectedOfferIds", async () => {
    const request = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rawInput: "2 L of milk",
        useAiSearch: false,
        selectedOfferIds: { "item-1": "carrefour-ph-classic-lapte-35-1l" },
        asOf: "2026-12-27T12:00:00+02:00",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(
      data.result.best_split_basket.by_retailer[0].lines[0].offer_external_id
    ).toBe("carrefour-ph-classic-lapte-35-1l");
    expect(data.result.best_split_basket.total_ron).toBe(10.58);
  });

  it("returns 400 on empty input or invalid JSON", async () => {
    const emptyRequest = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawInput: "   " }),
    });
    const emptyRes = await POST(emptyRequest);
    expect(emptyRes.status).toBe(400);

    const badJsonRequest = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    const badRes = await POST(badJsonRequest);
    expect(badRes.status).toBe(400);
  });
});
