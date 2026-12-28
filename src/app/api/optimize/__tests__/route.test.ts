import { describe, expect, it } from "vitest";
import { POST } from "@/app/api/optimize/route";
import { applyClarificationChip, parseGroceryList } from "@/services/parser";

describe("POST /api/optimize — Ploiești vertical slice API", () => {
  it("parses rawInput, flags ambiguous dairy products, and optimizes matched items", async () => {
    const request = new Request("http://localhost:3000/api/optimize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rawInput:
          "2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, dairy products",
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
    expect(data.result.unmatched_item_ids).toEqual(["item-5"]);
    expect(data.stores).toHaveLength(5);
  });

  it("re-optimizes cleanly after resolving an ambiguity chip and toggling loyalty promos", async () => {
    const initial = parseGroceryList(
      "2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, dairy products"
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
        asOf: "2026-12-27T12:00:00+02:00",
      }),
    });

    const response = await POST(request);
    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.result.unmatched_item_ids).toEqual([]);
    expect(data.result.best_single_store.total_ron).toBe(133.33);
    expect(data.result.best_split_basket.total_ron).toBe(131.43);
    expect(data.result.savings_delta_ron).toBe(1.9);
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
