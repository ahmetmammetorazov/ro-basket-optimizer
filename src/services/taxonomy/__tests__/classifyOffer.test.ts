import { describe, expect, it } from "vitest";
import {
  PRODUCT_CONCEPTS,
  classifyOfferToConcept,
  classifyQueryToConcept,
} from "@/services/taxonomy";

describe("Ingestion-time Product Equivalence Graph — Concept Classifier", () => {
  it("exposes a well-formed taxonomy with unique concept IDs", () => {
    const ids = PRODUCT_CONCEPTS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PRODUCT_CONCEPTS.length).toBeGreaterThanOrEqual(45);
  });

  it("isolates fresh chicken breast from deli sausages, whole chicken, and drumsticks/wings", () => {
    expect(
      classifyOfferToConcept({
        raw_title: "Piept de pui, dezosat",
        raw_brand: null,
        category_hint: "Carne proaspătă",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "fresh_chicken_breast",
      processing_state: "fresh_raw",
      unit_dimension: "mass",
    });

    expect(
      classifyOfferToConcept({
        raw_title: "Muschiulet Piept Pui Carrefour La Piata 500G",
        raw_brand: "Carrefour",
        category_hint: "Pui",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "fresh_chicken_breast",
      processing_state: "fresh_raw",
    });

    // Processed sausages made from chicken breast MUST classify as cooked_deli, NOT fresh_chicken_breast!
    expect(
      classifyOfferToConcept({
        raw_title: "Crenvurști din piept de pui extra",
        raw_brand: "CRIS-TIM",
        category_hint: "Mezeluri",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "deli_sausages_frankfurters",
      processing_state: "cooked_deli",
    });

    // Whole chicken MUST classify as whole_chicken, NOT fresh_chicken_breast!
    expect(
      classifyOfferToConcept({
        raw_title: "Pui Grill fără antibiotice",
        raw_brand: "LA PROVINCIA",
        category_hint: "Carne",
        pack_size_unit: "kg",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "whole_chicken",
      processing_state: "fresh_raw",
    });

    // Chicken wings & drumsticks classify into their own cuts
    expect(
      classifyOfferToConcept({
        raw_title: "Aripi de pui",
        raw_brand: "GUSTAVI",
        category_hint: "Carne",
        pack_size_unit: "kg",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "fresh_chicken_wings" });

    expect(
      classifyOfferToConcept({
        raw_title: "Pulpe de pui superioare și inferioare",
        raw_brand: null,
        category_hint: "Carne",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "fresh_chicken_drumsticks" });
  });

  it("isolates cow milk (volume) from lactose-free milk, cheese made from cow milk, and milk chocolate", () => {
    expect(
      classifyOfferToConcept({
        raw_title: "Lapte Consum 3.7%Grasime 1L Olympus",
        raw_brand: "OLYMPUS",
        category_hint: "Lapte proaspat",
        pack_size_unit: "l",
        normalized_unit: "l",
      })
    ).toMatchObject({
      concept_id: "milk_cow",
      processing_state: "dairy_liquid",
      unit_dimension: "volume",
    });

    expect(
      classifyOfferToConcept({
        raw_title: "Lapte UHT fără lactoză 3,5 % grăsime",
        raw_brand: "K-Classic",
        category_hint: "Lactate",
        pack_size_unit: "l",
        normalized_unit: "l",
      })
    ).toMatchObject({
      concept_id: "milk_lactose_free",
      processing_state: "dairy_liquid",
      unit_dimension: "volume",
    });

    // Cheese made from cow milk (mass) MUST classify as dairy_solid cheese, NOT milk_cow!
    expect(
      classifyOfferToConcept({
        raw_title: "Brânză Trapist lapte de vacă",
        raw_brand: "LACTO TOLLE",
        category_hint: "Brânzeturi",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "cheese_cascaval",
      processing_state: "dairy_solid",
      unit_dimension: "mass",
    });

    expect(
      classifyOfferToConcept({
        raw_title: "Burrata din lapte de bivoliță, cu trufe",
        raw_brand: "DELUXE",
        category_hint: "Brânzeturi",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "cheese_mozzarella",
      processing_state: "dairy_solid",
    });

    // Milk chocolate MUST NOT classify as milk_cow!
    expect(
      classifyOfferToConcept({
        raw_title: "Ciocolată cu lapte Milka 100g",
        raw_brand: "Milka",
        category_hint: "Dulciuri",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({
      concept_id: "chocolate_bar",
      processing_state: "pantry",
    });
  });

  it("isolates fresh eggs, fresh potatoes, butter, and personal care from Romanian compound false positives", () => {
    expect(
      classifyOfferToConcept({
        raw_title: "Ouă free range caserolă M cod 1 10 bucăţi",
        raw_brand: null,
        category_hint: "Ouă",
        pack_size_unit: "buc",
        normalized_unit: "buc",
      })
    ).toMatchObject({ concept_id: "eggs_fresh", processing_state: "fresh_raw" });

    // Egg liqueur MUST NOT classify as eggs_fresh!
    expect(
      classifyOfferToConcept({
        raw_title: "Cremă de lichior de ouă, cu vanilie",
        raw_brand: "DELUXE",
        category_hint: "Băuturi",
        pack_size_unit: "ml",
        normalized_unit: "l",
      })
    ).toBeNull();

    // Egg noodles classify as dry pasta, NOT eggs_fresh!
    expect(
      classifyOfferToConcept({
        raw_title: "Tăiței cu ouă Băneasa 200 g",
        raw_brand: "Băneasa",
        category_hint: "Paste",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "pasta_dry", processing_state: "dried" });

    // Fresh potatoes vs frozen wedges vs potato bread
    expect(
      classifyOfferToConcept({
        raw_title: "Cartofi pentru copt sau piure",
        raw_brand: null,
        category_hint: "Legume",
        pack_size_unit: "kg",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "potatoes_fresh", processing_state: "fresh_raw" });

    expect(
      classifyOfferToConcept({
        raw_title: "Cartofi Wedges picanți 750 g",
        raw_brand: "HARVEST BASKET",
        category_hint: "Congelate",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "frozen_potatoes_fries", processing_state: "frozen" });

    expect(
      classifyOfferToConcept({
        raw_title: "Pâine cu fulgi de cartofi",
        raw_brand: null,
        category_hint: "Brutărie",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "bread_loaf", processing_state: "bakery" });

    // Butter vs duck lard vs peanut butter
    expect(
      classifyOfferToConcept({
        raw_title: "Albalact Unt De Masa Categoria B 65% Grasime 200 G",
        raw_brand: "Albalact",
        category_hint: "Lactate",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "butter", processing_state: "dairy_solid" });

    expect(
      classifyOfferToConcept({
        raw_title: "Untură de rață 500g",
        raw_brand: "AUTHENTIC MEAT",
        category_hint: "Carne",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toBeNull();

    // Toothpaste vs tomato paste
    expect(
      classifyOfferToConcept({
        raw_title: "LACALUT Pastă de dinți white&repair 75 ml",
        raw_brand: "LACALUT",
        category_hint: "Igienă",
        pack_size_unit: "ml",
        normalized_unit: "l",
      })
    ).toMatchObject({ concept_id: "toothpaste", processing_state: "personal_care" });

    expect(
      classifyOfferToConcept({
        raw_title: "Pasta de tomate Sultan 800g",
        raw_brand: "Sultan",
        category_hint: "Conserve",
        pack_size_unit: "g",
        normalized_unit: "kg",
      })
    ).toMatchObject({ concept_id: "tomato_paste", processing_state: "canned" });
  });

  it("maps bilingual RO & EN user shopping queries to identical concepts", () => {
    expect(classifyQueryToConcept("chicken breast", "kg")?.concept_id).toBe(
      "fresh_chicken_breast"
    );
    expect(classifyQueryToConcept("piept de pui", "kg")?.concept_id).toBe(
      "fresh_chicken_breast"
    );
    expect(classifyQueryToConcept("milk", "l")?.concept_id).toBe("milk_cow");
    expect(classifyQueryToConcept("lapte", "l")?.concept_id).toBe("milk_cow");
    expect(classifyQueryToConcept("eggs", "buc")?.concept_id).toBe("eggs_fresh");
    expect(classifyQueryToConcept("oua", "buc")?.concept_id).toBe("eggs_fresh");
    expect(classifyQueryToConcept("amestec mexican", "g")?.concept_id).toBe(
      "frozen_vegetable_mix"
    );
    expect(classifyQueryToConcept("shampoo", "ml")?.concept_id).toBe("shampoo");
  });
});
