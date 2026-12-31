import * as cheerio from "cheerio";
import { isLikelyNonGrocery } from "../groceryFilter";
import {
  DEFAULT_BROWSER_USER_AGENT,
  PoliteRateLimiter,
  detectBotProtectionHtml,
  fetchWithBackoff,
  politeDelay,
} from "../http";
import { parseRomanianNumber } from "../normalizer";
import type {
  AvailabilityStatus,
  RawOfferCandidateInput,
  RawScrapedBatch,
  RetailerScraperAdapter,
  ScraperRunContext,
} from "../types";
import { PdfFallbackAdapter } from "./pdfFallback";
import {
  CARREFOUR_PLOIESTI_VALUE_CENTRE_WOLT_SLUG,
  fetchWoltVenueCatalogDetailed,
} from "./woltCatalog";
import { loadSyncCacheSync, saveSyncCache } from "../smartCache";

export const CARREFOUR_OFFERS_URL =
  "https://carrefour.ro/promotii-crf/oferte-speciale";

/**
 * Official Carrefour Hipermarket storefront categories (via Carrefour's Bringo
 * catalog, mirroring in-store Carrefour Hipermarket shelf & promo prices).
 */
export const CARREFOUR_BRINGO_CATEGORY_URLS: ReadonlyArray<{
  category: string;
  url: string;
  loyaltyTier?: "carrefour_app" | "standard";
}> = [
  {
    category: "Oferte catalog Carrefour",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/oferte-catalog-6?limit=100",
  },
  {
    category: "Act for Good",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/act-for-good-5?limit=80",
    loyaltyTier: "carrefour_app",
  },
  {
    category: "Marcă proprie Carrefour",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/marca-proprie-carrefour-18?limit=100",
  },
  {
    category: "Măcelărie și pește",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/macelarie-si-peste-41?limit=100",
  },
  {
    category: "Lactate, brânzeturi și ouă",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/lactate-branzeturi-oua-3?limit=100",
  },
  {
    category: "Legume și fructe",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/legume-si-fructe-31?limit=100",
  },
  {
    category: "Mezeluri",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/mezeluri-110?limit=80",
  },
  {
    category: "Produse congelate",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/produse-congelate-82?limit=80",
  },
  {
    category: "Băcănie",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/bacanie-169?limit=100",
  },
  {
    category: "Sucuri carbogazoase",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/sucuri-carbogazoase-51?limit=100",
  },
  {
    category: "Sucuri necarbogazoase",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/sucuri-necarbogazoase-50?limit=80",
  },
  {
    category: "Apă minerală și plată",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/apa-98?limit=100",
  },
  {
    category: "Bere",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/bere-285?limit=80",
  },
  {
    category: "Dulciuri și snacks",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/dulciuri-si-snacks-49?limit=80",
  },
  {
    category: "Brutărie și patiserie",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/brutarie-patiserie-si-cofetarie-3?limit=60",
  },
  {
    category: "Bio, vegetale și dietetice",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/bio-vegetale-si-dietetice-4?limit=60",
  },
  {
    category: "Curățenie și întreținere",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/curatenie-si-intretinere-41?limit=80",
  },
  {
    category: "Cosmetice & îngrijire personală",
    url: "https://www.bringo.ro/ro/stores/carrefour_hipermarket/cosmetice-52?limit=80",
  },
];

/**
 * Core everyday household grocery & personal care categories on carrefour.ro
 * (captures both regular everyday shelf prices and active promotional discounts).
 */
export const CARREFOUR_GROCERY_CATEGORY_URLS: ReadonlyArray<{
  category: string;
  url: string;
  pages?: number;
}> = [
  {
    category: "Lapte & derivate",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/lapte-si-derivate-lapte-uht",
    pages: 2,
  },
  {
    category: "Ulei",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/ulei",
    pages: 2,
  },
  {
    category: "Zahăr & ingrediente",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/zahar-si-ingrediente-prajituri",
    pages: 2,
  },
  {
    category: "Paste făinoase",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/paste-fainoase",
    pages: 2,
  },
  {
    category: "Orez & legume uscate",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/orez-si-legume-uscate",
    pages: 2,
  },
  {
    category: "Sosuri & ketchup",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/sosuri",
    pages: 2,
  },
  {
    category: "Conserve",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/conserve",
    pages: 2,
  },
  {
    category: "Cereale",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/cereale-si-musli",
    pages: 1,
  },
  {
    category: "Biscuiți & snacks",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/biscuiti-si-napolitane",
    pages: 2,
  },
  {
    category: "Ciocolată & dulciuri",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/ciocolata",
    pages: 1,
  },
  {
    category: "Cafea măcinată",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/cafea/cafea-macinata",
    pages: 1,
  },
  {
    category: "Ceai",
    url: "https://carrefour.ro/bacanie-carrefour/alimente/ceai",
    pages: 1,
  },
  {
    category: "Cosmetice & îngrijire personală",
    url: "https://carrefour.ro/cosmetice-si-ingrijire-personala",
    pages: 3,
  },
  {
    category: "Detergent rufe",
    url: "https://carrefour.ro/casa-gradina-si-petshop/produse-curatenie-pentru-casa/intretinere-rufe/detergent-pentru-rufe",
    pages: 2,
  },
  {
    category: "Balsam rufe",
    url: "https://carrefour.ro/casa-gradina-si-petshop/produse-curatenie-pentru-casa/intretinere-rufe/balsam-pentru-rufe",
    pages: 1,
  },
  {
    category: "Ketchup Tomi",
    url: "https://carrefour.ro/catalogsearch/result/?q=tomi+ketchup",
    pages: 1,
  },
  {
    category: "Pastă de tomate",
    url: "https://carrefour.ro/catalogsearch/result/?q=pasta+de+tomate",
    pages: 1,
  },
  {
    category: "Amestec mexican",
    url: "https://carrefour.ro/catalogsearch/result/?q=amestec+mexican",
    pages: 1,
  },
  {
    category: "Chipsuri Lay's",
    url: "https://carrefour.ro/catalogsearch/result/?q=lays+paprika",
    pages: 1,
  },
  {
    category: "Șampon & îngrijire păr",
    url: "https://carrefour.ro/catalogsearch/result/?q=sampon",
    pages: 1,
  },
  {
    category: "Gel de duș",
    url: "https://carrefour.ro/catalogsearch/result/?q=gel+de+dus",
    pages: 1,
  },
  {
    category: "Pastă de dinți",
    url: "https://carrefour.ro/catalogsearch/result/?q=pasta+de+dinti",
    pages: 1,
  },
  {
    category: "Hârtie igienică",
    url: "https://carrefour.ro/catalogsearch/result/?q=hartie+igienica",
    pages: 1,
  },
  {
    category: "Piept de pui",
    url: "https://carrefour.ro/catalogsearch/result/?q=piept+de+pui",
    pages: 1,
  },
  {
    category: "Ouă proaspete",
    url: "https://carrefour.ro/catalogsearch/result/?q=oua+proaspete",
    pages: 1,
  },
  {
    category: "Iaurt & lactate",
    url: "https://carrefour.ro/catalogsearch/result/?q=iaurt",
    pages: 1,
  },
  {
    category: "Cașcaval & brânzeturi",
    url: "https://carrefour.ro/catalogsearch/result/?q=cascaval",
    pages: 1,
  },
  {
    category: "Unt",
    url: "https://carrefour.ro/catalogsearch/result/?q=unt+82",
    pages: 1,
  },
  {
    category: "Apă minerală",
    url: "https://carrefour.ro/catalogsearch/result/?q=apa+plata",
    pages: 1,
  },
];

export interface CarrefourAdapterOptions {
  /** Override to scrape a single custom URL instead of the everyday grocery categories. */
  offersUrl?: string;
  categoryUrls?: ReadonlyArray<{ category: string; url: string; pages?: number }>;
  fetchImpl?: typeof fetch;
  enablePlaywrightFallback?: boolean;
  /** Also scrape Carrefour's official Bringo Hipermarket storefront (default: true). */
  includeBringoHypermarket?: boolean;
  /** Also ingest full paginated Carrefour Ploiești Value Centre (Democrației) catalog via Wolt (default: true). */
  includeWoltCatalog?: boolean;
  woltVenueSlug?: string;
  groceryOnly?: boolean;
  pdfFallback?: PdfFallbackAdapter;
}

export interface CarrefourPagePayload {
  html: string;
  pageUrl: string;
  categoryHint?: string | null;
  loyaltyTierHint?: "carrefour_app" | "standard";
  transport: "http_cheerio" | "playwright_fallback" | "bringo_hypermarket";
}

export interface CarrefourRawPayload {
  pages: CarrefourPagePayload[];
  woltOffers?: RawOfferCandidateInput[];
}

function resolveRealProductImage(
  $: cheerio.CheerioAPI,
  card: cheerio.Cheerio<any>
): string | null {
  const img = card.find("img.product-image-photo, img").first();
  const candidates = [
    img.attr("data-src"),
    img.attr("data-original"),
    img.attr("src"),
  ];

  // Fallback to <noscript><img src="..."></noscript> used by Carrefour lazy loader
  const noscriptHtml = card.find("noscript").first().html();
  if (noscriptHtml) {
    const noscriptMatch = noscriptHtml.match(
      /src=["'](https?:\/\/[^"']+)["']/i
    );
    if (noscriptMatch?.[1]) {
      candidates.unshift(noscriptMatch[1]);
    }
  }

  for (const url of candidates) {
    if (
      url &&
      /^https?:\/\//i.test(url) &&
      !/ajaxloader|placeholder|loading\.gif/i.test(url)
    ) {
      return url;
    }
  }
  return null;
}

function extractLdJsonProducts(
  $: cheerio.CheerioAPI,
  sourceUrl: string,
  storeLocation: string,
  scrapedAt: string,
  groceryOnly: boolean
): RawOfferCandidateInput[] {
  const candidates: RawOfferCandidateInput[] = [];

  $('script[type="application/ld+json"]').each((_i, el) => {
    try {
      const parsed = JSON.parse($(el).text()) as Record<string, unknown>;
      const items: unknown[] = [];

      if (
        parsed["@type"] === "ItemList" &&
        Array.isArray(parsed.itemListElement)
      ) {
        for (const entry of parsed.itemListElement) {
          const rec = entry as Record<string, unknown>;
          items.push(rec.item ?? rec);
        }
      } else if (parsed["@type"] === "Product") {
        items.push(parsed);
      }

      for (const rawItem of items) {
        const prod = rawItem as Record<string, unknown>;
        const name = typeof prod.name === "string" ? prod.name.trim() : "";
        const offerObj = (
          Array.isArray(prod.offers) ? prod.offers[0] : prod.offers
        ) as Record<string, unknown> | undefined;
        const price = offerObj?.price ?? offerObj?.lowPrice;
        const category =
          typeof prod.category === "string" ? prod.category : null;

        if (!name || price === undefined || price === null) continue;
        if (groceryOnly && isLikelyNonGrocery(name, category)) continue;

        const numPrice = parseRomanianNumber(
          typeof price === "number" || typeof price === "string" ? price : null
        );
        if (numPrice === null || numPrice <= 0) continue;

        const brandObj = prod.brand as
          | Record<string, unknown>
          | string
          | undefined;
        const brand =
          typeof brandObj === "string"
            ? brandObj
            : typeof brandObj?.name === "string"
              ? brandObj.name
              : null;

        const availabilityStr = String(offerObj?.availability ?? "");
        const availability: AvailabilityStatus = /OutOfStock/i.test(
          availabilityStr
        )
          ? "unavailable_logistics"
          : /LimitedAvailability/i.test(availabilityStr)
            ? "limited_stock"
            : "available";

        candidates.push({
          retailer: "carrefour",
          store_location: storeLocation,
          source_type: "web_api",
          external_id:
            typeof prod.sku === "string" || typeof prod.sku === "number"
              ? String(prod.sku)
              : null,
          product_name: name,
          brand,
          category,
          pack_size_raw: "",
          active_price_ron: numPrice,
          regular_price_ron:
            typeof offerObj?.highPrice === "number" ||
            typeof offerObj?.highPrice === "string"
              ? offerObj.highPrice
              : null,
          loyalty_tier: "standard",
          availability_status: availability,
          image_url:
            typeof prod.image === "string"
              ? prod.image
              : Array.isArray(prod.image) && typeof prod.image[0] === "string"
                ? prod.image[0]
                : null,
          source_url: typeof prod.url === "string" ? prod.url : sourceUrl,
          scraped_at: scrapedAt,
        });
      }
    } catch {
      // ignore invalid JSON-LD
    }
  });

  return candidates;
}

/**
 * Pure HTML/JSON parser for Carrefour Hipermarket cards on bringo.ro
 * (Carrefour's official online hypermarket storefront mirroring in-store prices).
 */
export function parseCarrefourBringoHtml(
  html: string,
  options: {
    pageUrl: string;
    storeLocation: string;
    scrapedAt: string;
    categoryHint?: string | null;
    loyaltyTierHint?: "carrefour_app" | "standard";
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly?: boolean;
  }
): RawOfferCandidateInput[] {
  const groceryOnly = options.groceryOnly ?? true;
  const $ = cheerio.load(html);
  const candidates: RawOfferCandidateInput[] = [];
  const seen = new Set<string>();

  $(".box-product").each((_i, el) => {
    const card = $(el);
    const onclickAttr =
      card.find("a[onclick*='ecommerce_item']").first().attr("onclick") ?? "";
    let ecomJson: Record<string, unknown> | null = null;
    const jsonMatch = onclickAttr.match(/ecommerce_item\((\{[\s\S]*?\})\s*,/);
    if (jsonMatch?.[1]) {
      try {
        ecomJson = JSON.parse(jsonMatch[1]) as Record<string, unknown>;
      } catch {
        ecomJson = null;
      }
    }

    const title =
      (typeof ecomJson?.item_name === "string"
        ? ecomJson.item_name.trim()
        : "") ||
      card
        .find(".bringo-product-name")
        .first()
        .text()
        .replace(/\s+/g, " ")
        .trim();
    if (!title) return;

    const category =
      (typeof ecomJson?.item_list_name === "string" &&
      ecomJson.item_list_name.trim()
        ? ecomJson.item_list_name.trim()
        : null) ??
      options.categoryHint ??
      null;

    if (groceryOnly && isLikelyNonGrocery(title, category)) {
      return;
    }

    const rawBrand =
      typeof ecomJson?.item_brand === "string"
        ? ecomJson.item_brand.trim()
        : "";
    const brand = rawBrand && !/^n\/?a$/i.test(rawBrand) ? rawBrand : null;

    const priceBoxText = card
      .find(".bringo-product-price")
      .first()
      .text()
      .replace(/\u00a0/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    // Critical accuracy guard for variable-weight meat/produce:
    // Bringo prints e.g. "33,10 RON / Kg ~ 36,41 RON / casoleta" while ecommerce_item.price is the ~1.1kg tray estimate.
    // Always use the exact per-Kg price when displayed!
    const perKgMatch = priceBoxText.match(
      /(\d+(?:[.,]\d{2}))\s*(?:RON|lei)\s*\/\s*kg/i
    );

    const ecomPriceBani =
      typeof ecomJson?.price === "number" ? ecomJson.price : null;
    const ecomInitialBani =
      typeof ecomJson?.initial_price === "number"
        ? ecomJson.initial_price
        : null;

    let activePriceRon: number | null = null;
    let regularPriceRon: number | null = null;
    let packSizeRaw = "";

    if (perKgMatch?.[1]) {
      activePriceRon = parseRomanianNumber(perKgMatch[1]);
      packSizeRaw = "per kg";
      // Only attach regular price if it scales consistently with the per-kg price
      if (
        activePriceRon !== null &&
        ecomPriceBani &&
        ecomInitialBani &&
        ecomInitialBani > ecomPriceBani
      ) {
        const ratio = ecomInitialBani / ecomPriceBani;
        regularPriceRon = Math.round(activePriceRon * ratio * 100) / 100;
      }
    } else {
      activePriceRon =
        ecomPriceBani !== null && ecomPriceBani > 0
          ? Math.round(ecomPriceBani) / 100
          : parseRomanianNumber(priceBoxText);
      if (
        ecomInitialBani !== null &&
        ecomPriceBani !== null &&
        ecomInitialBani > ecomPriceBani
      ) {
        regularPriceRon = Math.round(ecomInitialBani) / 100;
      }
      const titlePackMatch = title.match(
        /(?:\(?\d+\s*\+\s*\d+\)?\s*[x×]\s*|\d+\s*[x×]\s*)?\d+(?:[.,]\d+)?\s*(?:kg|g|gr|l|lt|ml|buc\.?|bucati|bucăți|role|capsule|plicuri|spălări|spalari)\b|(?:per|\/)\s*kg\b/i
      );
      packSizeRaw = titlePackMatch?.[0]?.trim() || "";
    }

    if (activePriceRon === null || activePriceRon <= 0) return;

    const discountText =
      card.find(".discount-percentage").first().text().trim() ||
      (typeof ecomJson?.discount_rate === "string" &&
      ecomJson.discount_rate !== "0%"
        ? ecomJson.discount_rate
        : null);

    const externalId =
      typeof ecomJson?.item_id === "number" ||
      typeof ecomJson?.item_id === "string"
        ? `crf-bringo-${ecomJson.item_id}`
        : null;

    const dedupeSig = externalId ?? `${title}|${activePriceRon}`;
    if (seen.has(dedupeSig)) return;
    seen.add(dedupeSig);

    const href = card
      .find("a.bringo-product-name[href], a[href*='/products/']")
      .first()
      .attr("href");
    const productUrl = href
      ? new URL(href, "https://www.bringo.ro").toString()
      : options.pageUrl;
    const imageUrl =
      card.find("img.image-product, img").first().attr("src") ?? null;

    candidates.push({
      retailer: "carrefour",
      store_location: options.storeLocation,
      source_type: "web_api",
      external_id: externalId,
      product_name: title,
      brand,
      category,
      pack_size_raw: packSizeRaw,
      active_price_ron: activePriceRon,
      regular_price_ron: regularPriceRon,
      discount_pct: discountText,
      loyalty_tier: options.loyaltyTierHint ?? "standard",
      valid_from: options.catalogValidFrom ?? null,
      valid_to: options.catalogValidTo ?? null,
      availability_status: "available",
      image_url: imageUrl,
      source_url: productUrl,
      scraped_at: options.scrapedAt,
    });
  });

  return candidates;
}

/**
 * Pure HTML/JSON parser for Carrefour Romania grocery & special-offer pages.
 */
export function parseCarrefourHtml(
  html: string,
  options: {
    pageUrl: string;
    storeLocation: string;
    scrapedAt: string;
    categoryHint?: string | null;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly?: boolean;
  }
): RawOfferCandidateInput[] {
  const groceryOnly = options.groceryOnly ?? true;
  const $ = cheerio.load(html);
  const candidates: RawOfferCandidateInput[] = [];

  const cardSelector = [
    "li.product[data-type='catalog-product']",
    ".productItem",
    ".product-item",
    ".product-card",
    "[data-testid='product-card']",
    "article.product",
  ].join(", ");

  const seenCardIds = new Set<string>();

  $(cardSelector).each((_i, el) => {
    const card = $(el);
    if (
      card.hasClass("productItem") &&
      card.closest("li.product[data-type='catalog-product']").length > 0
    ) {
      return;
    }

    let eventJson: Record<string, unknown> | null = null;
    const rawEventAttrs = card
      .find("[data-event-attributes]")
      .first()
      .attr("data-event-attributes");
    if (rawEventAttrs) {
      try {
        eventJson = JSON.parse(rawEventAttrs) as Record<string, unknown>;
      } catch {
        eventJson = null;
      }
    }

    const eventItem = Array.isArray(eventJson?.items)
      ? (eventJson.items[0] as Record<string, unknown> | undefined)
      : undefined;

    const title =
      (typeof eventJson?.name === "string" ? eventJson.name.trim() : "") ||
      card
        .find(
          ".productItem-name, .product-item-link, .product-card__title, [data-testid='product-title'], h2, h3"
        )
        .first()
        .text()
        .replace(/\s+/g, " ")
        .trim() ||
      card.find("img.product-image-photo").first().attr("alt")?.trim() ||
      "";

    if (!title) return;

    const categoryText =
      (typeof eventItem?.item_category === "string"
        ? eventItem.item_category
        : null) ??
      options.categoryHint ??
      card.attr("data-category") ??
      null;

    if (groceryOnly && isLikelyNonGrocery(title, categoryText)) {
      return;
    }

    const dataPriceAmount = card
      .find(
        "[data-price-type='finalPrice'][data-price-amount], .price-final[data-price-amount]"
      )
      .first()
      .attr("data-price-amount");
    const dataOldPriceAmount = card
      .find(
        "[data-price-type='oldPrice'][data-price-amount], .price-old[data-price-amount]"
      )
      .first()
      .attr("data-price-amount");

    const splitPriceEl = card
      .find(
        ".price-final, .productItem-price .price, .special-price .price, .price-final_price .price, .product-card__price-current, [data-price-type='finalPrice'] .price"
      )
      .first();
    const rawSplitPrice = splitPriceEl.text().replace(/\s+/g, " ").trim();
    const normalizedSplitPrice = rawSplitPrice.replace(
      /(\d+)\s+(\d{2})\s*(?:lei|ron)?/i,
      "$1,$2"
    );

    const activePriceRaw: number | string =
      (typeof eventJson?.price === "number" ? eventJson.price : null) ??
      dataPriceAmount ??
      normalizedSplitPrice;

    const rawOldPriceText = card
      .find(
        ".price-old, .old-price .price, .product-card__price-old, [data-price-type='oldPrice'] .price"
      )
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim()
      .replace(/(\d+)\s+(\d{2})\s*(?:lei|ron)?/i, "$1,$2");
    const regularPriceRaw = dataOldPriceAmount || rawOldPriceText || null;

    if (!activePriceRaw) return;

    const unitPriceText = card
      .find(
        ".price-per-unit, .productItem-unitPrice, .product-card__unit-price, [data-testid='unit-price']"
      )
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    const rawPackSizeText = card
      .find(
        ".product-packaging, .product-card__weight, [data-testid='pack-size']"
      )
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    const titlePackMatch = title.match(
      /(?:\(?\d+\s*\+\s*\d+\)?\s*[x×]\s*|\d+\s*[x×]\s*)?\d+(?:[.,]\d+)?\s*(?:kg|g|gr|l|lt|ml|buc\.?|role|capsule|plicuri|spălări)\b/i
    );
    const packSizeText = rawPackSizeText || titlePackMatch?.[0]?.trim() || "";
    const brandText =
      card
        .find(".product-brand, .product-card__brand")
        .first()
        .text()
        .trim() ||
      (typeof eventItem?.item_brand === "string" ? eventItem.item_brand : "");
    const loyaltyText = card
      .find(".act-for-good, .loyalty-badge, .promo-badge")
      .first()
      .text()
      .trim();

    const href = card
      .find(
        "a.productItem-image[href], a.product-item-link[href], a[href*='/produse/']"
      )
      .first()
      .attr("href");
    const productUrl =
      href && href.startsWith("http")
        ? href
        : href
          ? new URL(href, options.pageUrl).toString()
          : options.pageUrl;

    const imageUrl = resolveRealProductImage($, card);

    const externalId =
      (typeof eventJson?.id === "string" || typeof eventJson?.id === "number"
        ? String(eventJson.id)
        : null) ||
      card.attr("data-product-id") ||
      card.attr("data-sku") ||
      card.find("[data-product-id]").first().attr("data-product-id") ||
      null;

    const dedupeSig = externalId ?? title;
    if (seenCardIds.has(dedupeSig)) return;
    seenCardIds.add(dedupeSig);

    const outOfStock = /indisponibil|stoc epuizat/i.test(card.text());

    candidates.push({
      retailer: "carrefour",
      store_location: options.storeLocation,
      source_type: eventJson ? "web_api" : "web_dom",
      external_id: externalId,
      product_name: title,
      brand: brandText || null,
      category: categoryText,
      pack_size_raw: packSizeText,
      active_price_ron: activePriceRaw,
      regular_price_ron: regularPriceRaw,
      unit_price_text: unitPriceText || null,
      loyalty_text: loyaltyText || null,
      valid_from: options.catalogValidFrom ?? null,
      valid_to: options.catalogValidTo ?? null,
      availability_status: outOfStock ? "unavailable_logistics" : "available",
      image_url: imageUrl,
      source_url: productUrl,
      scraped_at: options.scrapedAt,
    });
  });

  if (candidates.length > 0) {
    return candidates;
  }

  return extractLdJsonProducts(
    $,
    options.pageUrl,
    options.storeLocation,
    options.scrapedAt,
    groceryOnly
  );
}

export class CarrefourWebAdapter implements RetailerScraperAdapter {
  readonly retailer = "carrefour" as const;

  private readonly targets: ReadonlyArray<{
    category: string | null;
    url: string;
    pages?: number;
  }>;
  private readonly fetchImpl: typeof fetch;
  private readonly enablePlaywrightFallback: boolean;
  private readonly includeBringoHypermarket: boolean;
  private readonly includeWoltCatalog: boolean;
  private readonly woltVenueSlug: string;
  private readonly groceryOnly: boolean;
  private readonly pdfFallback: PdfFallbackAdapter;
  private readonly rateLimiter = new PoliteRateLimiter(450, 300);

  constructor(options: CarrefourAdapterOptions = {}) {
    if (options.offersUrl) {
      this.targets = [{ category: null, url: options.offersUrl }];
    } else if (options.categoryUrls && options.categoryUrls.length > 0) {
      this.targets = options.categoryUrls;
    } else {
      this.targets = CARREFOUR_GROCERY_CATEGORY_URLS;
    }

    this.fetchImpl = options.fetchImpl ?? fetch;
    this.enablePlaywrightFallback = options.enablePlaywrightFallback ?? true;
    this.includeBringoHypermarket =
      options.includeBringoHypermarket ?? !options.offersUrl;
    this.includeWoltCatalog =
      options.includeWoltCatalog ?? !options.offersUrl;
    this.woltVenueSlug =
      options.woltVenueSlug ??
      process.env.CARREFOUR_WOLT_VENUE_SLUG?.trim() ??
      CARREFOUR_PLOIESTI_VALUE_CENTRE_WOLT_SLUG;
    this.groceryOnly = options.groceryOnly ?? true;
    this.pdfFallback =
      options.pdfFallback ?? new PdfFallbackAdapter({ retailer: "carrefour" });
  }

  async fetchRaw(context: ScraperRunContext): Promise<RawScrapedBatch> {
    if (context.pdfPath) {
      return this.pdfFallback.fetchRaw(context);
    }

    const now = context.now ?? new Date();
    const syncMode = context.syncMode ?? "full";
    const warnings: string[] = [];
    const pages: CarrefourPagePayload[] = [];
    let woltOffers: RawOfferCandidateInput[] = [];
    let anyBlocked = false;

    // Stage 0: Full paginated Carrefour Ploiești Value Centre (1 Piața 1 Decembrie 1918) via Wolt
    if (this.includeWoltCatalog) {
      const syncCache = loadSyncCacheSync();
      const woltRes = await fetchWoltVenueCatalogDetailed({
        venueSlug: this.woltVenueSlug,
        retailer: "carrefour",
        storeLocation: context.storeLocation,
        scrapedAt: now.toISOString(),
        now,
        syncMode,
        syncCache,
        groceryOnly: this.groceryOnly,
        fetchImpl: this.fetchImpl,
        warnings,
      });
      woltOffers = woltRes.offers;
      if (woltRes.fetchedCategories > 0) {
        await saveSyncCache(syncCache, process.cwd(), now);
      }
      if (woltRes.skippedCachedCategories > 0) {
        warnings.push(
          `Smart delta cache skipped ${woltRes.skippedCachedCategories} fresh Carrefour aisles (refreshed ${woltRes.fetchedCategories} volatile/expired aisles, ${woltRes.pagesFetched} pages).`
        );
      }
    }

    // Stage 1: Official Carrefour Hipermarket storefront via Bringo (captures Act for Good & catalog promos;
    // in delta mode only fetches fast-changing promo & private-label sections)
    if (this.includeBringoHypermarket) {
      const bringoTargets =
        syncMode === "delta"
          ? CARREFOUR_BRINGO_CATEGORY_URLS.filter((t) =>
              /oferte|act for good|marcă proprie/i.test(t.category)
            )
          : CARREFOUR_BRINGO_CATEGORY_URLS;

      for (const target of bringoTargets) {
        await this.rateLimiter.waitForSlot(target.url);
        try {
          const response = await fetchWithBackoff(
            target.url,
            {
              method: "GET",
              headers: {
                Accept:
                  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              },
            },
            {
              fetchImpl: this.fetchImpl,
              maxRetries: 2,
              baseDelayMs: 700,
              maxDelayMs: 3000,
              timeoutMs: 18_000,
            }
          );

          const html = await response.text();
          const botGate = detectBotProtectionHtml(html);

          if (response.ok && !botGate) {
            pages.push({
              html,
              pageUrl: target.url,
              categoryHint: target.category,
              loyaltyTierHint: target.loyaltyTier,
              transport: "bringo_hypermarket",
            });
          } else {
            warnings.push(
              `Carrefour Hipermarket category "${target.category}" skipped (${botGate ?? `HTTP ${response.status}`}).`
            );
          }
        } catch (err) {
          warnings.push(
            `Carrefour Hipermarket fetch error on ${target.url}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    // Stage 2: Enrich from carrefour.ro (skip when Wolt + Bringo already delivered rich catalog in delta mode)
    const shouldProbeCarrefourRo =
      syncMode === "full" && woltOffers.length < 2000;
    const targetsToFetch: Array<{ category: string | null; url: string }> = [];
    if (shouldProbeCarrefourRo || !this.includeWoltCatalog) {
      for (const target of this.targets) {
        const pageCount = Math.max(1, target.pages ?? 1);
        for (let p = 1; p <= pageCount; p += 1) {
          const pagedUrl =
            p === 1
              ? target.url
              : `${target.url}${target.url.includes("?") ? "&" : "?"}p=${p}`;
          targetsToFetch.push({ category: target.category, url: pagedUrl });
        }
      }
      if (context.searchQueries && context.searchQueries.length > 0) {
        for (const query of context.searchQueries) {
          targetsToFetch.push({
            category: `Căutare: ${query}`,
            url: `https://carrefour.ro/catalogsearch/result/?q=${encodeURIComponent(query)}`,
          });
        }
      }
    }

    let consecutive502s = 0;
    for (const target of targetsToFetch) {
      if (consecutive502s >= 4 && pages.length >= 6) {
        warnings.push(
          "carrefour.ro is returning HTTP 502 (maintenance window); using Carrefour Hipermarket storefront catalog."
        );
        break;
      }

      await this.rateLimiter.waitForSlot(target.url);

      try {
        const response = await fetchWithBackoff(
          target.url,
          {
            method: "GET",
            headers: {
              Accept:
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
              Referer: "https://carrefour.ro/",
            },
          },
          {
            fetchImpl: this.fetchImpl,
            maxRetries: 1,
            baseDelayMs: 600,
            maxDelayMs: 2000,
            timeoutMs: 15_000,
          }
        );

        const html = await response.text();
        const botGate = detectBotProtectionHtml(html);

        if (response.ok && !botGate) {
          consecutive502s = 0;
          pages.push({
            html,
            pageUrl: target.url,
            categoryHint: target.category,
            transport: "http_cheerio",
          });
        } else {
          if (response.status >= 500) {
            consecutive502s += 1;
          }
          if (botGate || response.status === 403) {
            anyBlocked = true;
          }
          warnings.push(
            `Carrefour category "${target.category ?? target.url}" skipped (${botGate ?? `HTTP ${response.status}`}).`
          );
        }
      } catch (err) {
        warnings.push(
          `Carrefour fetch error on ${target.url}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // Only invoke Playwright fallback if ALL static HTTP/API sources yielded zero usable data
    if (pages.length === 0 && woltOffers.length === 0 && this.enablePlaywrightFallback) {
      const primaryUrl = this.targets[0]?.url ?? CARREFOUR_OFFERS_URL;
      const { chromium } = await import("playwright");
      const browser = await chromium.launch({
        headless: context.headless ?? true,
      });

      try {
        const browserContext = await browser.newContext({
          userAgent: DEFAULT_BROWSER_USER_AGENT,
          locale: "ro-RO",
          timezoneId: "Europe/Bucharest",
          viewport: { width: 1366, height: 900 },
        });
        const page = await browserContext.newPage();
        const navRes = await page.goto(primaryUrl, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
        await politeDelay(1200, 2000);
        const renderedHtml = await page.content();
        const botGate = detectBotProtectionHtml(renderedHtml);

        if (botGate || (navRes && navRes.status() === 403)) {
          anyBlocked = true;
          warnings.push(
            `Carrefour Playwright fallback blocked (${botGate ?? `HTTP ${navRes?.status()}`}). Not bypassing anti-bot gate — use --retailer=carrefour --pdf=<path>.`
          );
        } else {
          pages.push({
            html: renderedHtml,
            pageUrl: page.url(),
            categoryHint: this.targets[0]?.category ?? null,
            transport: "playwright_fallback",
          });
          anyBlocked = false;
        }
      } finally {
        await browser.close();
      }
    }

    return {
      retailer: "carrefour",
      storeLocation: context.storeLocation,
      sourceType: "web_api",
      sourceUrl:
        pages[0]?.pageUrl ??
        (woltOffers.length > 0
          ? `https://wolt.com/ro/rou/ploiesti/venue/${this.woltVenueSlug}`
          : this.targets[0]?.url ?? CARREFOUR_OFFERS_URL),
      scrapedAt: now.toISOString(),
      payload: { pages, woltOffers } satisfies CarrefourRawPayload,
      warnings,
      blockedByBotProtection:
        anyBlocked && pages.length === 0 && woltOffers.length === 0,
    };
  }

  async parse(
    raw: RawScrapedBatch,
    context: ScraperRunContext
  ): Promise<RawOfferCandidateInput[]> {
    if (raw.sourceType === "pdf_ocr_fallback") {
      return this.pdfFallback.parse(raw, context);
    }

    if (raw.blockedByBotProtection) {
      return [];
    }

    const payload = raw.payload as CarrefourRawPayload;
    const all: RawOfferCandidateInput[] = [];
    const seen = new Set<string>();
    const seenNamePrice = new Set<string>();

    for (const page of payload.pages) {
      const items =
        page.transport === "bringo_hypermarket"
          ? parseCarrefourBringoHtml(page.html, {
              pageUrl: page.pageUrl,
              storeLocation: raw.storeLocation,
              scrapedAt: raw.scrapedAt,
              categoryHint: page.categoryHint,
              loyaltyTierHint: page.loyaltyTierHint,
              catalogValidFrom: raw.catalogValidFrom ?? context.catalogValidFrom,
              catalogValidTo: raw.catalogValidTo ?? context.catalogValidTo,
              groceryOnly: this.groceryOnly,
            })
          : parseCarrefourHtml(page.html, {
              pageUrl: page.pageUrl,
              storeLocation: raw.storeLocation,
              scrapedAt: raw.scrapedAt,
              categoryHint: page.categoryHint,
              catalogValidFrom: raw.catalogValidFrom ?? context.catalogValidFrom,
              catalogValidTo: raw.catalogValidTo ?? context.catalogValidTo,
              groceryOnly: this.groceryOnly,
            });

      for (const item of items) {
        const normName = item.product_name
          .toLowerCase()
          .replace(/[^a-z0-9ăâîșț]+/gi, " ")
          .trim();
        const namePriceSig = `${normName}|${item.active_price_ron}`;
        const sig = item.external_id ?? namePriceSig;
        if (!seen.has(sig) && !seenNamePrice.has(namePriceSig)) {
          seen.add(sig);
          seenNamePrice.add(namePriceSig);
          all.push(item);
        }
      }
    }

    for (const item of payload.woltOffers ?? []) {
      const normName = item.product_name
        .toLowerCase()
        .replace(/[^a-z0-9ăâîșț]+/gi, " ")
        .trim();
      const namePriceSig = `${normName}|${item.active_price_ron}`;
      const sig = item.external_id ?? namePriceSig;
      if (!seen.has(sig) && !seenNamePrice.has(namePriceSig)) {
        seen.add(sig);
        seenNamePrice.add(namePriceSig);
        all.push(item);
      }
    }

    return all;
  }
}
