import { describe, expect, it } from "vitest";
import {
  computeOfferDedupeKey,
  detectBotProtectionHtml,
  detectSgrDeposit,
  normalizeAndValidateOffers,
  parsePackSize,
  parseRomanianNumber,
  resolveRomanianDateRange,
} from "@/scrapers";

describe("Scrapers Normalizer — Romanian numbers, pack sizes, SGR & year-boundary dates", () => {
  it("parses Romanian decimal numbers and currency suffixes", () => {
    expect(parseRomanianNumber("13,89")).toBe(13.89);
    expect(parseRomanianNumber("1.234,50 lei")).toBe(1234.5);
    expect(parseRomanianNumber("4,99 RON")).toBe(4.99);
    expect(parseRomanianNumber("25.49")).toBe(25.49);
    expect(parseRomanianNumber("invalid")).toBeNull();
  });

  it("parses simple and bundle pack sizes accurately", () => {
    expect(parsePackSize("2 x 2 L")).toMatchObject({
      multiplier: 2,
      totalBaseQuantity: 4,
      baseUnit: "l",
      unitBasis: "l",
    });

    expect(parsePackSize("(5+1) x 0,5 L")).toMatchObject({
      multiplier: 6,
      totalBaseQuantity: 3,
      baseUnit: "l",
      unitBasis: "l",
    });

    expect(parsePackSize("500 g")).toMatchObject({
      multiplier: 1,
      totalBaseQuantity: 0.5,
      baseUnit: "kg",
      unitBasis: "kg",
    });

    expect(parsePackSize("per 100 g")).toMatchObject({
      totalBaseQuantity: 0.1,
      baseUnit: "kg",
      unitBasis: "100g",
    });

    expect(parsePackSize("10 buc")).toMatchObject({
      totalBaseQuantity: 10,
      baseUnit: "piece",
      unitBasis: "piece",
    });

    // Romanian egg tray & asterisk multipack formats
    expect(parsePackSize("Oua Proaspete M Cofraj 30Buc Rosii/Albe")).toMatchObject({
      totalBaseQuantity: 30,
      baseUnit: "piece",
      unitBasis: "piece",
    });
    expect(parsePackSize("Oua L*10 Regalina")).toMatchObject({
      totalBaseQuantity: 10,
      baseUnit: "piece",
      unitBasis: "piece",
    });
    expect(parsePackSize("Caserola 15 Oua L Free Range Toneli")).toMatchObject({
      totalBaseQuantity: 15,
      baseUnit: "piece",
      unitBasis: "piece",
    });
    expect(
      parsePackSize("Oua Proaspete M(53-63G) Din Ograda 10 Bucati")
    ).toMatchObject({
      totalBaseQuantity: 10,
      baseUnit: "piece",
      unitBasis: "piece",
    });
    expect(
      parsePackSize("Pepsi Băut răcorit carbo vintage 6*0,33 l")
    ).toMatchObject({
      multiplier: 6,
      totalBaseQuantity: 1.98,
      baseUnit: "l",
      unitBasis: "l",
    });
  });

  it("resolves year-boundary Romanian date ranges (27.12 - 03.01) accurately", () => {
    // Late December reference date
    expect(
      resolveRomanianDateRange(
        "Valabil 27.12 - 03.01",
        new Date("2026-12-28T10:00:00Z")
      )
    ).toEqual({
      validFrom: "2026-12-27",
      validTo: "2027-01-03",
    });

    // Early January reference date still resolves start to Dec of previous year
    expect(
      resolveRomanianDateRange(
        "27.12–03.01",
        new Date("2027-01-02T10:00:00Z")
      )
    ).toEqual({
      validFrom: "2026-12-27",
      validTo: "2027-01-03",
    });

    // Explicit years preserved
    expect(
      resolveRomanianDateRange(
        "28.12.2026 - 03.01.2027",
        new Date("2026-12-28T10:00:00Z")
      )
    ).toEqual({
      validFrom: "2026-12-28",
      validTo: "2027-01-03",
    });
  });

  it("detects Romanian SGR 0.50 RON deposit on eligible beverages and excludes dairy/oil", () => {
    expect(detectSgrDeposit("Coca-Cola PET", "2 x 2 L", "bauturi")).toEqual({
      applies: true,
      ron: 0.5,
    });
    expect(detectSgrDeposit("Ursus Bere doza", "(5+1) x 0,5 L", "bere")).toEqual({
      applies: true,
      ron: 0.5,
    });
    expect(detectSgrDeposit("Zuzu Lapte 3,5%", "1 L", "lactate")).toEqual({
      applies: false,
      ron: null,
    });
  });

  it("detects anti-bot / CAPTCHA HTML honestly", () => {
    expect(
      detectBotProtectionHtml("<title>Just a moment...</title><script src='challenges.cloudflare.com'></script>")
    ).toMatch(/Cloudflare/);
    expect(
      detectBotProtectionHtml("<html><body><div class='offer-card'>Lapte 4,99</div></body></html>")
    ).toBeNull();
  });
});

describe("Scrapers Validator — Quarantine rules & deterministic dedupe keys", () => {
  it("normalizes valid offers and quarantines non-positive, inverted, or >20% unit-price-mismatched offers", () => {
    const report = normalizeAndValidateOffers(
      [
        // 1. Valid Kaufland Card offer (2 x 2 L Coca-Cola = 4 L @ 15,96 RON => 3.99 RON/L)
        {
          retailer: "kaufland",
          source_type: "web_dom",
          product_name: "Coca-Cola Băutură răcoritoare",
          brand: "Coca-Cola",
          category: "băuturi",
          pack_size_raw: "2 x 2 L",
          active_price_ron: "15,96",
          regular_price_ron: "19,99",
          unit_price_text: "3,99 lei / L",
          loyalty_text: "Cu Kaufland Card",
          raw_validity_text: "28.12 - 03.01",
          source_url: "https://www.kaufland.ro/oferte.html",
        },
        // 2. Quarantined: active_price_ron <= 0
        {
          retailer: "lidl",
          source_type: "web_api",
          product_name: "Produs cu preț zero",
          pack_size_raw: "500 g",
          active_price_ron: 0,
          source_url: "https://www.lidl.ro/oferte",
        },
        // 3. Quarantined: active > regular
        {
          retailer: "carrefour",
          source_type: "web_dom",
          product_name: "Unt 82% inversat",
          pack_size_raw: "200 g",
          active_price_ron: "12,99",
          regular_price_ron: "9,99",
          source_url: "https://carrefour.ro/promotii-crf/oferte-speciale",
        },
        // 4. Quarantined: >20% unit price mismatch (500g @ 10 RON = 20 RON/kg, scraped says 35 RON/kg => 43% off)
        {
          retailer: "kaufland",
          source_type: "web_dom",
          product_name: "Cașcaval 500g",
          pack_size_raw: "500 g",
          active_price_ron: "10,00",
          unit_price_text: "35,00 lei / kg",
          source_url: "https://www.kaufland.ro/oferte.html",
        },
      ],
      { now: new Date("2026-12-28T12:00:00+02:00") }
    );

    expect(report.totalSeen).toBe(4);
    expect(report.validCount).toBe(1);
    expect(report.quarantinedCount).toBe(3);

    const validOffer = report.valid[0]!;
    expect(validOffer.retailer).toBe("kaufland");
    expect(validOffer.active_price_ron).toBe(15.96);
    expect(validOffer.unit_price_ron).toBe(3.99);
    expect(validOffer.loyalty_tier).toBe("kaufland_card");
    expect(validOffer.sgr_deposit_applies).toBe(true);
    expect(validOffer.sgr_deposit_ron).toBe(0.5);
    expect(validOffer.valid_from).toBe("2026-12-28");
    expect(validOffer.valid_to).toBe("2027-01-03");

    const warningCodes = new Set(report.warnings.map((w) => w.code));
    expect(warningCodes.has("non_positive_active_price")).toBe(true);
    expect(warningCodes.has("active_exceeds_regular_price")).toBe(true);
    expect(warningCodes.has("unit_price_mismatch_gt_20pct")).toBe(true);

    // Deterministic dedupe key
    const k1 = computeOfferDedupeKey(validOffer);
    const k2 = computeOfferDedupeKey({ ...validOffer });
    expect(k1.dedupeKey).toBe(k2.dedupeKey);
    expect(k1.dedupeKey).toHaveLength(64);
  });
});
