import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import {
  PdfFallbackAdapter,
  extractOffersFromPdfPageLayout,
  inferCatalogDatesFromSource,
  isLikelyNonGrocery,
  normalizeAndValidateOffers,
  parseCarrefourBringoHtml,
  parseCarrefourHtml,
  parseKauflandPayload,
  parseLidlPayload,
  parseScrapedUnitPriceText,
  splitPdfIntoChunks,
} from "@/scrapers";
import { parseScrapeCliArgs } from "../../../scripts/scrape-offers";

async function createMultiPagePdf(pageCount: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage([400, 600]);
  }
  return doc.save();
}

describe("Web-First Retailer Adapters — Kaufland, Carrefour, Lidl", () => {
  const now = new Date("2026-12-28T14:00:00+02:00");
  const scrapedAt = now.toISOString();

  it("parses Kaufland embedded JSON and DOM cards including Kaufland Card pricing", () => {
    const html = `
      <html>
        <body>
          <div class="m-offer-date">28.12 - 03.01</div>
          <div class="m-offer-tile" data-offer-id="KL-991">
            <div class="m-offer-tile__subtitle">Zuzu</div>
            <div class="m-offer-tile__title">Lapte de consum 3,5%</div>
            <div class="m-offer-tile__quantity">1 L</div>
            <div class="a-pricetag--kcard"><span class="a-pricetag__price">6,49</span></div>
            <span class="a-pricetag__price">7,99</span>
            <div class="m-offer-tile__basic-price">6,49 lei / L</div>
          </div>
        </body>
      </html>
    `;

    const rawCandidates = parseKauflandPayload(
      {
        html,
        embeddedJsonPayloads: [],
        pageUrl: "https://www.kaufland.ro/oferte/oferte-saptamanale.html",
      },
      { storeLocation: "Ploiești", scrapedAt, now }
    );

    const validated = normalizeAndValidateOffers(rawCandidates, { now });
    expect(validated.validCount).toBe(1);
    expect(validated.valid[0]).toMatchObject({
      retailer: "kaufland",
      store_location: "Ploiești",
      source_type: "web_dom",
      external_id: "KL-991",
      active_price_ron: 6.49,
      regular_price_ron: 7.99,
      loyalty_tier: "kaufland_card",
      valid_from: "2026-12-28",
      valid_to: "2027-01-03",
    });
  });

  it("parses Carrefour HTML product cards with promo, regular price, and Act for Good tier", () => {
    const html = `
      <html>
        <body>
          <article class="product-item" data-product-id="CRF-441" data-category="snacks">
            <a class="product-item-link" href="/p/lays-paprika-140g">Lay's Chipsuri Paprika 140g</a>
            <span class="product-brand">Lay's</span>
            <span class="product-packaging">140 g</span>
            <span class="special-price"><span class="price">6,29 lei</span></span>
            <span class="old-price"><span class="price">8,29 lei</span></span>
            <span class="price-per-unit">44,93 lei / kg</span>
            <span class="act-for-good">Act for Good</span>
          </article>
        </body>
      </html>
    `;

    const rawCandidates = parseCarrefourHtml(html, {
      pageUrl: "https://carrefour.ro/promotii-crf/oferte-speciale",
      storeLocation: "Ploiești",
      scrapedAt,
      catalogValidFrom: "2026-12-26",
      catalogValidTo: "2027-01-01",
    });

    const validated = normalizeAndValidateOffers(rawCandidates, { now });
    expect(validated.validCount).toBe(1);
    expect(validated.valid[0]).toMatchObject({
      retailer: "carrefour",
      source_type: "web_dom",
      external_id: "CRF-441",
      brand: "Lay's",
      active_price_ron: 6.29,
      regular_price_ron: 8.29,
      loyalty_tier: "carrefour_app",
      unit_price_ron: 44.93,
    });
  });

  it("parses Lidl intercepted XHR JSON payloads with Lidl Plus pricing and SGR deposit detection", () => {
    const apiPayload = {
      items: [
        {
          productId: 55102,
          fullTitle: "Pepsi Băutură răcoritoare PET",
          brand: { name: "Pepsi" },
          category: "băuturi",
          canonicalUrl: "/p/pepsi-2x2l/p55102",
          price: {
            price: 17.98,
            oldPrice: 21.98,
            packaging: { text: "2 x 2 L" },
            basePrice: { text: "4,50 lei / L" },
          },
          lidlPlus: [
            {
              price: {
                price: 15.96,
              },
            },
          ],
          dateRange: "27.12 - 03.01",
        },
      ],
    };

    const rawCandidates = parseLidlPayload(
      {
        html: "",
        interceptedJsonPayloads: [apiPayload],
        pageUrl: "https://www.lidl.ro/oferte",
      },
      { storeLocation: "Ploiești", scrapedAt }
    );

    const validated = normalizeAndValidateOffers(rawCandidates, { now });
    expect(validated.validCount).toBe(1);
    expect(validated.valid[0]).toMatchObject({
      retailer: "lidl",
      source_type: "web_api",
      external_id: "55102",
      active_price_ron: 15.96,
      regular_price_ron: 17.98,
      unit_price_ron: 3.99,
      loyalty_tier: "lidl_plus",
      sgr_deposit_applies: true,
      sgr_deposit_ron: 0.5,
      valid_from: "2026-12-27",
      valid_to: "2027-01-03",
    });
  });
});

describe("PdfFallbackAdapter — 4–6 page chunking & year-boundary catalog dates", () => {
  it("chunks an 11-page PDF into 3 slices (5 + 5 + 1) and propagates cover-page dates across chunks", async () => {
    const pdfBytes = await createMultiPagePdf(11);
    const { totalPages, chunks } = await splitPdfIntoChunks(
      pdfBytes,
      "application/pdf",
      5
    );

    expect(totalPages).toBe(11);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toMatchObject({ startPage: 1, endPage: 5 });
    expect(chunks[1]).toMatchObject({ startPage: 6, endPage: 10 });
    expect(chunks[2]).toMatchObject({ startPage: 11, endPage: 11 });

    // Infer year-boundary catalog dates from Schwarz PDF filenames
    expect(
      inferCatalogDatesFromSource(
        "https://assets.leaflets.schwarz/Catalogul-saptamanal-din-27-12-pana-in-03-01-00.pdf",
        new Date("2026-12-28T10:00:00Z")
      )
    ).toEqual({ validFrom: "2026-12-27", validTo: "2027-01-03" });

    expect(
      inferCatalogDatesFromSource(
        "https://assets.leaflets.schwarz/Kaufland-28-12-2026-03-01-2027-00.pdf",
        new Date("2026-12-28T10:00:00Z")
      )
    ).toEqual({ validFrom: "2026-12-28", validTo: "2027-01-03" });

    // End-to-end chunked Gemini mock: 3 chunks called, cover dates propagated to chunk 3
    let geminiCalls = 0;
    const adapter = new PdfFallbackAdapter({
      retailer: "lidl",
      apiKey: "test-key",
      chunkSizePages: 5,
      fetchImpl: async (url) => {
        const urlStr = String(url);
        if (urlStr.endsWith(".pdf")) {
          return new Response(Buffer.from(pdfBytes), {
            status: 200,
            headers: { "content-type": "application/pdf" },
          });
        }
        geminiCalls += 1;
        const payload =
          geminiCalls === 1
            ? {
                catalog_validity_text: "27.12 - 03.01",
                offers: [
                  {
                    product_name: "Pilos Unt 82%",
                    brand: "Pilos",
                    pack_size_raw: "200 g",
                    active_price_ron: 8.99,
                    regular_price_ron: 11.49,
                    loyalty_tier: "lidl_plus",
                  },
                ],
              }
            : geminiCalls === 3
              ? {
                  offers: [
                    {
                      product_name: "Ursus Bere doză",
                      brand: "Ursus",
                      pack_size_raw: "(5+1) x 0,5 L",
                      active_price_ron: 19.99,
                      regular_price_ron: 24.99,
                      loyalty_tier: "bundle",
                    },
                  ],
                }
              : { offers: [] };

        return new Response(
          JSON.stringify({
            candidates: [
              { content: { parts: [{ text: JSON.stringify(payload) }] } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    });

    const ctx = {
      storeLocation: "Ploiești",
      pdfPath: "https://example.invalid/catalog-fara-data.pdf",
      now: new Date("2026-12-28T12:00:00+02:00"),
    };
    const raw = await adapter.fetchRaw(ctx);
    const candidates = await adapter.parse(raw, ctx);
    const validated = normalizeAndValidateOffers(candidates, { now: ctx.now });

    expect(geminiCalls).toBe(3);
    expect(validated.validCount).toBe(2);
    // Cover-page 27.12-03.01 propagated to chunk 3 offer!
    expect(validated.valid[1]?.valid_from).toBe("2026-12-27");
    expect(validated.valid[1]?.valid_to).toBe("2027-01-03");
    expect(validated.valid[1]?.sgr_deposit_applies).toBe(true);
    expect(validated.valid[1]?.sgr_deposit_ron).toBe(0.5);
  });

  it("filters out hardware/electronics/pet food while keeping everyday groceries and personal care", () => {
    expect(isLikelyNonGrocery("PARKSIDE Bormașină 20V", "Atelier")).toBe(true);
    expect(isLikelyNonGrocery("Hrana umeda pentru pisici 185g", "Pet")).toBe(
      true
    );
    expect(
      isLikelyNonGrocery("Șampon Head & Shoulders 400ml", "Cosmetice & îngrijire")
    ).toBe(false);
    expect(isLikelyNonGrocery("Zuzu Lapte 3,5% 1L", "Lactate")).toBe(false);
    expect(isLikelyNonGrocery("Piept de pui dezosat", "Carne proaspătă")).toBe(
      false
    );
  });

  it("parses Carrefour Bringo Hipermarket cards with exact per-kg variable weight and regular-vs-promo prices", () => {
    const now = new Date("2026-12-28T14:00:00+02:00");
    const scrapedAt = now.toISOString();
    const html = `
      <div class="box-product">
        <a onclick="ecommerce_item({&quot;price&quot;:3641,&quot;item_name&quot;:&quot;Piept de Pui Dezosat Fragedo, per kg&quot;,&quot;item_list_name&quot;:&quot;Pui&quot;,&quot;item_id&quot;:799435,&quot;item_brand&quot;:&quot;FRAGEDO&quot;,&quot;initial_price&quot;:3641,&quot;discount_rate&quot;:&quot;0%&quot;}, 'select_item')" href="/ro/stores/carrefour_hipermarket/pui-7/products/piept/62172" class="bringo-product-name">Piept de Pui Dezosat Fragedo, per kg</a>
        <img src="https://storage.googleapis.com/bringoimg/pui.jpg" class="image-product" />
        <div class="bringo-product-price">33,10&nbsp;RON / Kg ~ 36,41 RON / casoleta</div>
      </div>
      <div class="box-product">
        <a onclick="ecommerce_item({&quot;price&quot;:719,&quot;item_name&quot;:&quot;Lapte Consum 3.7%Grasime 1L Olympus&quot;,&quot;item_list_name&quot;:&quot;Lapte proaspat&quot;,&quot;item_id&quot;:786619,&quot;item_brand&quot;:&quot;OLYMPUS&quot;,&quot;initial_price&quot;:1099,&quot;discount_rate&quot;:&quot;35%&quot;}, 'select_item')" href="/ro/stores/carrefour_hipermarket/lapte/41675" class="bringo-product-name">Lapte Consum 3.7%Grasime 1L Olympus</a>
        <div class="discount-percentage">-35%</div>
        <div class="bringo-product-price">7,19&nbsp;RON</div>
      </div>
    `;

    const rawCandidates = parseCarrefourBringoHtml(html, {
      pageUrl: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/macelarie-si-peste-41",
      storeLocation: "Ploiești",
      scrapedAt,
    });

    const validated = normalizeAndValidateOffers(rawCandidates, { now });
    expect(validated.validCount).toBe(2);
    // Must use exact per-kg price (33.10 RON/kg), NOT the ~1.1kg tray estimate (36.41)
    expect(validated.valid[0]).toMatchObject({
      retailer: "carrefour",
      brand: "FRAGEDO",
      pack_size_raw: "per kg",
      active_price_ron: 33.1,
      unit_price_ron: 33.1,
    });
    expect(validated.valid[1]).toMatchObject({
      retailer: "carrefour",
      brand: "OLYMPUS",
      active_price_ron: 7.19,
      regular_price_ron: 10.99,
      discount_pct: 35,
      unit_price_ron: 7.19,
    });
  });

  it("extracts accurate offers from Schwarz vector PDF page layouts (Lidl + Kaufland)", () => {
    const now = new Date("2026-12-28T14:00:00+02:00");
    const scrapedAt = now.toISOString();
    const lidlCandidates = extractOffersFromPdfPageLayout(
      {
        pageNumber: 1,
        width: 468,
        height: 794,
        spans: [
          { str: "de duminică, 27.12 până joi, 31.12", x: 90, y: 31, w: 280, h: 18 },
          { str: "PEPSI", x: 15, y: 321, w: 25, h: 10 },
          { str: "Băutură răcoritoare", x: 14, y: 333, w: 73, h: 10 },
          { str: "2 x 2 L", x: 14, y: 345, w: 19, h: 8 },
          { str: "1 L = 3,48 lei", x: 14, y: 355, w: 36, h: 8 },
          { str: "13,89*", x: 67, y: 355, w: 84, h: 50 },
          { str: "+50 bani/buc.", x: 118, y: 318, w: 18, h: 3.7 },
          { str: "BURG SCHÖNECK", x: 165, y: 501, w: 71, h: 10 },
          { str: "Vin spumant", x: 165, y: 513, w: 50, h: 10 },
          { str: "0,75 L", x: 165, y: 525, w: 17, h: 8 },
          { str: "1 L = 15,99 lei", x: 165, y: 535, w: 39, h: 8 },
          { str: "11,99", x: 254, y: 535, w: 93, h: 60 },
          { str: "16,99", x: 351, y: 505, w: 28, h: 12 },
          { str: "-29%", x: 257, y: 488, w: 52, h: 24 },
          { str: "Cu Lidl Plus", x: 257, y: 468, w: 39, h: 7.2 },
        ],
      },
      {
        retailer: "lidl",
        storeLocation: "Ploiești",
        sourceUrl: "https://assets.leaflets.schwarz/lidl-weekly.pdf",
        scrapedAt,
        now,
      }
    );

    const validatedLidl = normalizeAndValidateOffers(lidlCandidates, { now });
    expect(validatedLidl.validCount).toBe(2);
    expect(validatedLidl.valid.find((v) => v.brand === "PEPSI")).toMatchObject({
      active_price_ron: 13.89,
      pack_size_raw: "2 x 2 L",
      unit_price_ron: 3.47,
      sgr_deposit_applies: true,
      valid_from: "2026-12-27",
      valid_to: "2026-12-31",
    });
    expect(
      validatedLidl.valid.find((v) => v.brand === "BURG SCHÖNECK")
    ).toMatchObject({
      active_price_ron: 11.99,
      regular_price_ron: 16.99,
      loyalty_tier: "lidl_plus",
    });

    // Verify Lidl "1 kg = X lei" unit price parser
    expect(parseScrapedUnitPriceText("1 kg = 39,96 lei")).toMatchObject({
      comparableUnit: "kg",
      normalizedPriceRon: 39.96,
    });

    // Verify Kaufland Card horizontal section banner tagging
    const kauflandCandidates = extractOffersFromPdfPageLayout(
      {
        pageNumber: 20,
        width: 524,
        height: 842,
        spans: [
          { str: "30.12.2026-05.01.2027", x: 318, y: 33, w: 175, h: 17 },
          { str: "ALDIS", x: 419, y: 65, w: 27, h: 9 },
          { str: "Cârnăciori picanți", x: 419, y: 77, w: 60, h: 10 },
          { str: "500 g", x: 419, y: 90, w: 21, h: 8 },
          { str: "14,99", x: 420, y: 170, w: 59, h: 23.4 },
          { str: "18,99", x: 435, y: 150, w: 28, h: 11.7 },
          { str: "-21%", x: 418, y: 131, w: 62, h: 25.7 },
          { str: "Reducerea se aplică prin scanarea", x: 123, y: 596, w: 192, h: 12.7 },
          { str: "Kaufland Card", x: 71, y: 614, w: 81, h: 12.7 },
          { str: "Cotlet de porc", x: 256, y: 680, w: 67, h: 10 },
          { str: "kg", x: 256, y: 694, w: 9, h: 8 },
          { str: "24,99", x: 269, y: 771, w: 53, h: 20.1 },
          { str: "33,59", x: 283, y: 754, w: 25, h: 10.1 },
        ],
      },
      {
        retailer: "kaufland",
        storeLocation: "Ploiești",
        sourceUrl: "https://assets.leaflets.schwarz/kaufland-weekly.pdf",
        scrapedAt,
        now,
      }
    );

    const validatedKl = normalizeAndValidateOffers(kauflandCandidates, { now });
    expect(validatedKl.validCount).toBe(2);
    expect(validatedKl.valid.find((v) => v.brand === "ALDIS")).toMatchObject({
      active_price_ron: 14.99,
      regular_price_ron: 18.99,
      loyalty_tier: "standard",
      valid_from: "2026-12-30",
      valid_to: "2027-01-05",
    });
    expect(
      validatedKl.valid.find((v) => v.product_name.includes("Cotlet de porc"))
    ).toMatchObject({
      active_price_ron: 24.99,
      regular_price_ron: 33.59,
      loyalty_tier: "kaufland_card",
    });
  });

  it("parses CLI flags cleanly", () => {
    expect(
      parseScrapeCliArgs([
        "--retailer=lidl",
        "--dry-run",
        "--pdf=data/flyers/sample.pdf",
        "--location=Ploiești",
      ])
    ).toEqual({
      retailers: ["lidl"],
      dryRun: true,
      pdfPath: "data/flyers/sample.pdf",
      includeFlyerPdf: false,
      searchQueries: undefined,
      storeLocation: "Ploiești",
      validFrom: undefined,
      validTo: undefined,
      syncLocalCatalog: false,
      forceReplace: false,
    });
  });
});
