import { describe, expect, it } from "vitest";
import {
  applyClarificationChip,
  normalizeForMatching,
  parseGroceryList,
  splitGroceryInput,
} from "@/services/parser";

describe("Natural-language grocery list parser", () => {
  it("parses the core Ploiești MVP example query accurately with ambiguity chips", () => {
    const input =
      "2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, dairy products";
    const items = parseGroceryList(input);

    expect(items).toHaveLength(5);

    expect(items[0]).toMatchObject({
      raw_text: "2 L of milk",
      normalized_query: "milk",
      quantity: 2,
      unit: "l",
      canonical_category: "dairy",
      cut_or_variant: "milk",
      brand_preference: null,
      allow_store_brand_equivalent: true,
      is_ambiguous: false,
    });

    expect(items[1]).toMatchObject({
      raw_text: "2 kg of beef",
      normalized_query: "beef",
      quantity: 2,
      unit: "kg",
      canonical_category: "meat",
      cut_or_variant: "beef_thigh",
      is_ambiguous: false,
    });

    expect(items[2]).toMatchObject({
      raw_text: "1 kg of chicken",
      normalized_query: "chicken",
      quantity: 1,
      unit: "kg",
      canonical_category: "meat",
      cut_or_variant: "chicken_breast",
      is_ambiguous: false,
    });

    expect(items[3]).toMatchObject({
      raw_text: "Lay's paprika chips",
      quantity: 1,
      unit: "buc",
      canonical_category: "snacks",
      brand_preference: "Lay's",
      cut_or_variant: "paprika_chips",
      allow_store_brand_equivalent: false,
      is_ambiguous: false,
    });

    expect(items[4]).toMatchObject({
      raw_text: "dairy products",
      canonical_category: "dairy",
      is_ambiguous: true,
    });
    expect(items[4]!.ambiguity_reason).toBeTruthy();
    expect(items[4]!.clarification_chips.length).toBeGreaterThanOrEqual(4);
    expect(
      items[4]!.clarification_chips.some(
        (c) => c.canonical_product_slug === "iaurt-natural-400g"
      )
    ).toBe(true);
  });

  it("handles Romanian diacritics, decimal commas, and specific brands/cuts", () => {
    const input =
      "1,5 kg carne de vită, 2 l lapte Zuzu, 500g carne tocată vită, 1 kg pulpe pui, produse lactate";
    const items = parseGroceryList(input);

    expect(items).toHaveLength(5);

    expect(items[0]).toMatchObject({
      quantity: 1.5,
      unit: "kg",
      canonical_category: "meat",
      cut_or_variant: "beef_thigh",
    });

    expect(items[1]).toMatchObject({
      quantity: 2,
      unit: "l",
      canonical_category: "dairy",
      brand_preference: "Zuzu",
      allow_store_brand_equivalent: false,
    });

    expect(items[2]).toMatchObject({
      quantity: 500,
      unit: "g",
      canonical_category: "meat",
      cut_or_variant: "ground_beef",
    });

    expect(items[3]).toMatchObject({
      quantity: 1,
      unit: "kg",
      canonical_category: "meat",
      cut_or_variant: "chicken_drumsticks",
    });

    expect(items[4]).toMatchObject({
      is_ambiguous: true,
      canonical_category: "dairy",
    });
  });

  it("supports multi-line bulleted lists, multi-pack syntax, and trailing units", () => {
    const input = [
      "- 2L milk",
      "• 10 eggs",
      "3 x bread",
      "2 x 140g Lay's paprika",
      "unt 200g",
    ].join("\n");

    const items = parseGroceryList(input);
    expect(items).toHaveLength(5);

    expect(items[0]).toMatchObject({ quantity: 2, unit: "l", cut_or_variant: "milk" });
    expect(items[1]).toMatchObject({ quantity: 10, unit: "buc", cut_or_variant: "eggs" });
    expect(items[2]).toMatchObject({ quantity: 3, unit: "buc", cut_or_variant: "bread" });
    expect(items[3]).toMatchObject({
      quantity: 280,
      unit: "g",
      brand_preference: "Lay's",
      cut_or_variant: "paprika_chips",
    });
    expect(items[4]).toMatchObject({
      quantity: 200,
      unit: "g",
      cut_or_variant: "butter",
    });
  });

  it("replaces an ambiguous item cleanly via applyClarificationChip", () => {
    const parsed = parseGroceryList("2 L milk, dairy products");
    const dairyItem = parsed[1]!;
    expect(dairyItem.is_ambiguous).toBe(true);

    const yogurtChip = dairyItem.clarification_chips.find(
      (c) => c.canonical_product_slug === "iaurt-natural-400g"
    )!;
    const resolved = applyClarificationChip(parsed, dairyItem.id, yogurtChip);

    expect(resolved).toHaveLength(2);
    expect(resolved[1]).toMatchObject({
      id: dairyItem.id,
      quantity: 400,
      unit: "g",
      canonical_category: "dairy",
      cut_or_variant: "yogurt",
      is_ambiguous: false,
      clarification_chips: [],
    });
  });

  it("handles legacy cedilla diacritics, empty input, and unknown items safely", () => {
    expect(normalizeForMatching("Ploieşti, smântână, ouă, pâine")).toBe(
      "ploiesti, smantana, oua, paine"
    );
    expect(splitGroceryInput("   \n ; , ")).toEqual([]);
    expect(parseGroceryList("")).toEqual([]);

    const unknown = parseGroceryList("2 buc avocado bio");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({
      quantity: 2,
      unit: "buc",
      canonical_category: null,
      is_ambiguous: false,
    });
    expect(unknown[0]!.confidence_score).toBeLessThan(0.7);
  });
});
