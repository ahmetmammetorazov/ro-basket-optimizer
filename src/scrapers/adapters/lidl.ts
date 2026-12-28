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
  LoyaltyTier,
  RawOfferCandidateInput,
  RawScrapedBatch,
  RetailerScraperAdapter,
  ScraperRunContext,
} from "../types";
import { PdfFallbackAdapter } from "./pdfFallback";
import { extractOffersFromVectorPdf } from "./pdfTextExtractor";
import {
  discoverActiveSchwarzFlyers,
  downloadCachedFlyerPdf,
} from "./schwarzFlyers";

export const LIDL_OFFERS_URL = "https://www.lidl.ro/c/alimente-bauturi/s10068374";
export const LIDL_SEARCH_API_URL = "https://www.lidl.ro/q/api/search";

/**
 * Core Lidl Romania everyday + weekly grocery routes discovered on lidl.ro.
 */
export const LIDL_GROCERY_URLS: ReadonlyArray<{
  category: string;
  url: string;
}> = [
  {
    category: "Oferte săptămânale",
    url: "https://www.lidl.ro/",
  },
  {
    category: "Carne proaspătă",
    url: "https://www.lidl.ro/h/carne-proaspata/h10095752",
  },
  {
    category: "Pește și fructe de mare",
    url: "https://www.lidl.ro/h/peste-si-fructe-de-mare/h10071050",
  },
  {
    category: "Lactate, brânzeturi și ouă",
    url: "https://www.lidl.ro/h/lactate-branzeturi-si-oua/h10095761",
  },
  {
    category: "Fructe și legume",
    url: "https://www.lidl.ro/h/fructe-si-legume/h10071012",
  },
  {
    category: "Brutărie",
    url: "https://www.lidl.ro/h/brutarie/h10096086",
  },
  {
    category: "Băcănie",
    url: "https://www.lidl.ro/h/bacanie/h10096095",
  },
  {
    category: "Uleiuri, condimente și sosuri",
    url: "https://www.lidl.ro/h/uleiuri-condimente-si-sosuri/h10096110",
  },
  {
    category: "Alimente congelate",
    url: "https://www.lidl.ro/h/alimente-congelate-alimente-congelate/h10071049",
  },
  {
    category: "Alimente gata preparate",
    url: "https://www.lidl.ro/h/alimente-gata-preparate/h10071020",
  },
  {
    category: "Dulciuri și gustări",
    url: "https://www.lidl.ro/h/dulciuri-si-gustari/h10096205",
  },
  {
    category: "Băuturi",
    url: "https://www.lidl.ro/h/bauturi/h10071022",
  },
  {
    category: "Cafea, ceai și cacao",
    url: "https://www.lidl.ro/h/cafea-ceai-si-cacao/h10071683",
  },
  {
    category: "Alimente & băuturi",
    url: "https://www.lidl.ro/c/alimente-bauturi/s10068374",
  },
  {
    category: "Sănătate, îngrijire & nutriție",
    url: "https://www.lidl.ro/c/sanatate-si-nutritie/s10022342",
  },
  {
    category: "Bucătărie & gospodărie",
    url: "https://www.lidl.ro/c/bucatarie-gospodarie/s10068166",
  },
  {
    category: "Lidl Plus",
    url: "https://www.lidl.ro/c/lidl-plus/s10019652",
  },
  {
    category: "Prețurile la zi",
    url: "https://www.lidl.ro/c/preturile-la-zi/s10019622",
  },
];

export interface LidlAdapterOptions {
  offersUrl?: string;
  groceryUrls?: ReadonlyArray<{ category: string; url: string }>;
  groceryOnly?: boolean;
  fetchImpl?: typeof fetch;
  enablePlaywrightFallback?: boolean;
  /** Also ingest active official Lidl RO Schwarz vector PDF brochures locally (default: true). */
  includeSchwarzFlyers?: boolean;
  maxSchwarzFlyers?: number;
  pdfFallback?: PdfFallbackAdapter;
}

export interface LidlPageSnapshot {
  html: string;
  pageUrl: string;
  categoryHint?: string | null;
}

export interface LidlRawPayload {
  html: string;
  interceptedJsonPayloads: unknown[];
  pageUrl: string;
  additionalPages?: LidlPageSnapshot[];
  flyerOffers?: RawOfferCandidateInput[];
}

function extractOffersFromLidlJson(
  payloads: unknown[],
  pageUrl: string,
  storeLocation: string,
  scrapedAt: string,
  groceryOnly: boolean,
  fallbackCategory?: string | null
): RawOfferCandidateInput[] {
  const candidates: RawOfferCandidateInput[] = [];
  const seen = new Set<string>();

  function walk(node: unknown) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const obj = node as Record<string, unknown>;
    const priceObj =
      obj.price && typeof obj.price === "object"
        ? (obj.price as Record<string, unknown>)
        : null;
    const lidlPlusObj =
      Array.isArray(obj.lidlPlus) && obj.lidlPlus.length > 0
        ? (obj.lidlPlus[0] as Record<string, unknown>)
        : null;
    const lidlPlusPrice =
      lidlPlusObj?.price && typeof lidlPlusObj.price === "object"
        ? (lidlPlusObj.price as Record<string, unknown>)
        : null;

    const rawFullTitle =
      typeof obj.fullTitle === "string"
        ? obj.fullTitle
        : typeof obj.title === "string"
          ? obj.title
          : null;
    const fullTitle = rawFullTitle
      ? rawFullTitle.replace(/^[\s\-–•]+/, "").trim()
      : null;

    const activePriceRaw =
      lidlPlusPrice?.price ??
      priceObj?.price ??
      (typeof obj.price === "number" || typeof obj.price === "string"
        ? obj.price
        : null);

    if (fullTitle && activePriceRaw !== undefined && activePriceRaw !== null) {
      const category =
        (typeof obj.category === "string" ? obj.category : null) ??
        fallbackCategory ??
        null;

      const activeNum = parseRomanianNumber(
        typeof activePriceRaw === "number" || typeof activePriceRaw === "string"
          ? activePriceRaw
          : null
      );

      if (
        activeNum !== null &&
        activeNum > 0 &&
        (!groceryOnly || !isLikelyNonGrocery(fullTitle, category))
      ) {
        const externalId =
          typeof obj.productId === "number" || typeof obj.productId === "string"
            ? String(obj.productId)
            : typeof obj.erpNumber === "string"
              ? obj.erpNumber
              : null;

        const key = `${externalId ?? fullTitle}|${activeNum}`;
        if (!seen.has(key)) {
          seen.add(key);

          const isLidlPlus = Boolean(lidlPlusPrice?.price);
          const rawRegularCandidate = isLidlPlus
            ? (priceObj?.price ?? lidlPlusPrice?.oldPrice ?? priceObj?.oldPrice)
            : (priceObj?.oldPrice ?? priceObj?.strikethroughPrice ?? null);
          const parsedRegularNum = parseRomanianNumber(
            typeof rawRegularCandidate === "number" ||
              typeof rawRegularCandidate === "string"
              ? rawRegularCandidate
              : null
          );
          const regularRaw =
            parsedRegularNum !== null && parsedRegularNum > activeNum
              ? parsedRegularNum
              : null;

          const packagingObj =
            priceObj?.packaging && typeof priceObj.packaging === "object"
              ? (priceObj.packaging as Record<string, unknown>)
              : null;
          const packSizeRaw =
            typeof packagingObj?.text === "string"
              ? packagingObj.text
              : typeof obj.packaging === "string"
                ? obj.packaging
                : "";

          const basePriceText =
            typeof priceObj?.basePrice === "object" &&
            priceObj.basePrice !== null
              ? String(
                  (priceObj.basePrice as Record<string, unknown>).text ?? ""
                )
              : typeof priceObj?.basePrice === "string"
                ? priceObj.basePrice
                : null;

          const brandObj =
            obj.brand && typeof obj.brand === "object"
              ? (obj.brand as Record<string, unknown>)
              : null;
          const brand =
            typeof brandObj?.name === "string"
              ? brandObj.name
              : typeof obj.brand === "string"
                ? obj.brand
                : null;

          const canonicalUrl =
            typeof obj.canonicalUrl === "string"
              ? new URL(obj.canonicalUrl, "https://www.lidl.ro").toString()
              : pageUrl;

          const imageUrl =
            typeof obj.image === "string"
              ? obj.image
              : Array.isArray(obj.imageList) && typeof obj.imageList[0] === "string"
                ? obj.imageList[0]
                : null;

          const availabilityObj =
            obj.stockAvailability && typeof obj.stockAvailability === "object"
              ? (obj.stockAvailability as Record<string, unknown>)
              : null;
          const badgeList = Array.isArray(availabilityObj?.badgeInfo)
            ? JSON.stringify(availabilityObj.badgeInfo)
            : "";

          const loyaltyTier: LoyaltyTier = isLidlPlus
            ? "lidl_plus"
            : /lidl\s*plus/i.test(JSON.stringify(obj.ribbons ?? ""))
              ? "lidl_plus"
              : "standard";

          const validityText =
            typeof obj.availabilityText === "string"
              ? obj.availabilityText
              : typeof obj.dateRange === "string"
                ? obj.dateRange
                : badgeList || null;

          candidates.push({
            retailer: "lidl",
            store_location: storeLocation,
            source_type: "web_api",
            external_id: externalId,
            product_name: fullTitle,
            brand,
            category,
            pack_size_raw: packSizeRaw,
            active_price_ron: activeNum,
            regular_price_ron:
              typeof regularRaw === "number" || typeof regularRaw === "string"
                ? regularRaw
                : null,
            unit_price_text: basePriceText || null,
            loyalty_tier: loyaltyTier,
            raw_validity_text: validityText,
            image_url: imageUrl,
            source_url: canonicalUrl,
            scraped_at: scrapedAt,
          });
        }
      }
    }

    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") {
        walk(value);
      }
    }
  }

  for (const payload of payloads) {
    walk(payload);
  }

  return candidates;
}

function parseSingleLidlHtml(
  html: string,
  pageUrl: string,
  options: {
    storeLocation: string;
    scrapedAt: string;
    categoryHint?: string | null;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly: boolean;
  }
): RawOfferCandidateInput[] {
  const $ = cheerio.load(html);
  const embeddedGridJson: unknown[] = [];

  $("[data-grid-data]").each((_i, el) => {
    const rawAttr = $(el).attr("data-grid-data");
    if (!rawAttr) return;
    try {
      embeddedGridJson.push(JSON.parse(rawAttr));
    } catch {
      // ignore malformed attribute
    }
  });

  if (embeddedGridJson.length > 0) {
    const fromGridData = extractOffersFromLidlJson(
      embeddedGridJson,
      pageUrl,
      options.storeLocation,
      options.scrapedAt,
      options.groceryOnly,
      options.categoryHint
    );
    if (fromGridData.length > 0) {
      return fromGridData;
    }
  }

  const candidates: RawOfferCandidateInput[] = [];
  const cardSelector = [
    ".odsc-tile",
    ".product-grid-box",
    "article[data-test='product-tile']",
    "[data-testid='product-grid-box']",
  ].join(", ");

  $(cardSelector).each((_i, el) => {
    const card = $(el);
    const title = card
      .find(
        ".product-grid-box__title, .odsc-tile__title, [data-testid='product-title'], h2, h3"
      )
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    if (!title) return;
    if (options.groceryOnly && isLikelyNonGrocery(title, options.categoryHint)) {
      return;
    }

    const activePriceText = card
      .find(
        ".m-price__price, .odsc-price__price, [data-testid='product-price']"
      )
      .first()
      .text()
      .trim();
    if (!activePriceText) return;

    const oldPriceText = card
      .find(".m-price__rrp, .odsc-price__old-price, .strikethrough")
      .first()
      .text()
      .trim();
    const packText = card
      .find(".m-price__label, .product-grid-box__desc, .odsc-tile__subtitle")
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    const basePriceText = card
      .find(".m-price__base, .odsc-price__base-price")
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    const hasLidlPlus = /lidl\s*plus/i.test(card.text());

    const img = card.find("img").first();
    const imageUrl = img.attr("src") || img.attr("data-src") || null;

    candidates.push({
      retailer: "lidl",
      store_location: options.storeLocation,
      source_type: "web_dom",
      external_id: card.attr("data-product-id") ?? null,
      product_name: title,
      brand: card.find(".product-grid-box__brand").first().text().trim() || null,
      category: options.categoryHint ?? null,
      pack_size_raw: packText,
      active_price_ron: activePriceText,
      regular_price_ron: oldPriceText || null,
      unit_price_text: basePriceText || null,
      loyalty_tier: hasLidlPlus ? "lidl_plus" : "standard",
      loyalty_text: hasLidlPlus ? "Lidl Plus" : null,
      valid_from: options.catalogValidFrom ?? null,
      valid_to: options.catalogValidTo ?? null,
      image_url: imageUrl,
      source_url: pageUrl,
      scraped_at: options.scrapedAt,
    });
  });

  return candidates;
}

/**
 * Pure parser for Lidl Romania intercepted XHR JSON payloads (preferred) and
 * multi-route DOM offer grids (`[data-grid-data]`, `.odsc-tile`, `.product-grid-box`).
 */
export function parseLidlPayload(
  payload: LidlRawPayload,
  options: {
    storeLocation: string;
    scrapedAt: string;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly?: boolean;
  }
): RawOfferCandidateInput[] {
  const groceryOnly = options.groceryOnly ?? true;
  const deduped: RawOfferCandidateInput[] = [];
  const seen = new Set<string>();
  const seenNamePrice = new Set<string>();

  const pushUnique = (items: RawOfferCandidateInput[]) => {
    for (const item of items) {
      const normName = item.product_name
        .toLowerCase()
        .replace(/[^a-z0-9ăâîșț]+/gi, " ")
        .trim();
      const priceKey = String(item.active_price_ron ?? "");
      const namePriceSig = `${normName}|${priceKey}`;
      const sig = item.external_id
        ? `${item.external_id}|${priceKey}`
        : namePriceSig;
      if (!seen.has(sig) && !seenNamePrice.has(namePriceSig)) {
        seen.add(sig);
        seenNamePrice.add(namePriceSig);
        deduped.push(item);
      }
    }
  };

  if (payload.interceptedJsonPayloads.length > 0) {
    pushUnique(
      extractOffersFromLidlJson(
        payload.interceptedJsonPayloads,
        payload.pageUrl,
        options.storeLocation,
        options.scrapedAt,
        groceryOnly
      )
    );
  }

  const snapshots: LidlPageSnapshot[] = [
    ...(payload.html ? [{ html: payload.html, pageUrl: payload.pageUrl }] : []),
    ...(payload.additionalPages ?? []),
  ];

  for (const snap of snapshots) {
    pushUnique(
      parseSingleLidlHtml(snap.html, snap.pageUrl, {
        storeLocation: options.storeLocation,
        scrapedAt: options.scrapedAt,
        categoryHint: snap.categoryHint,
        catalogValidFrom: options.catalogValidFrom,
        catalogValidTo: options.catalogValidTo,
        groceryOnly,
      })
    );
  }

  if (payload.flyerOffers && payload.flyerOffers.length > 0) {
    pushUnique(payload.flyerOffers);
  }

  return deduped;
}

/**
 * Hybrid Lidl adapter:
 * - Web-first across Lidl's core grocery & everyday food routes (Meat, Dairy/Eggs,
 *   Produce, Food & Drinks, Lidl Plus, Prețurile la zi) via Playwright XHR/DOM
 * - Automatically delegates to chunked Gemini PDF OCR when --pdf=<path> is supplied
 */
export class LidlHybridAdapter implements RetailerScraperAdapter {
  readonly retailer = "lidl" as const;

  private readonly targets: ReadonlyArray<{ category: string | null; url: string }>;
  private readonly groceryOnly: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly enablePlaywrightFallback: boolean;
  private readonly includeSchwarzFlyers: boolean;
  private readonly maxSchwarzFlyers: number;
  private readonly pdfFallback: PdfFallbackAdapter;
  private readonly rateLimiter = new PoliteRateLimiter(600, 400);

  constructor(options: LidlAdapterOptions = {}) {
    if (options.offersUrl) {
      this.targets = [{ category: null, url: options.offersUrl }];
    } else if (options.groceryUrls && options.groceryUrls.length > 0) {
      this.targets = options.groceryUrls;
    } else {
      this.targets = LIDL_GROCERY_URLS;
    }

    this.groceryOnly = options.groceryOnly ?? true;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.enablePlaywrightFallback = options.enablePlaywrightFallback ?? true;
    this.includeSchwarzFlyers = options.includeSchwarzFlyers ?? true;
    this.maxSchwarzFlyers = options.maxSchwarzFlyers ?? 3;
    this.pdfFallback =
      options.pdfFallback ?? new PdfFallbackAdapter({ retailer: "lidl" });
  }

  private async fetchLidlSchwarzFlyerOffers(
    context: ScraperRunContext,
    now: Date,
    warnings: string[]
  ): Promise<RawOfferCandidateInput[]> {
    const collected: RawOfferCandidateInput[] = [];
    const flyers = await discoverActiveSchwarzFlyers("lidl", {
      now,
      maxFlyers: this.maxSchwarzFlyers,
      fetchImpl: this.fetchImpl,
      warnings,
    });

    for (const flyer of flyers) {
      try {
        const pdfBytes = await downloadCachedFlyerPdf(flyer.pdfUrl, "lidl", {
          fetchImpl: this.fetchImpl,
        });
        const extracted = await extractOffersFromVectorPdf(pdfBytes, {
          retailer: "lidl",
          storeLocation: context.storeLocation,
          sourceUrl: flyer.pdfUrl,
          scrapedAt: now.toISOString(),
          now,
          catalogValidFrom: flyer.validFrom ?? context.catalogValidFrom,
          catalogValidTo: flyer.validTo ?? context.catalogValidTo,
          groceryOnly: this.groceryOnly,
        });
        collected.push(...extracted.candidates);
      } catch (err) {
        warnings.push(
          `Lidl Schwarz flyer "${flyer.identifier}" extraction failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return collected;
  }

  private async fetchAllFromLidlSearchApi(
    warnings: string[]
  ): Promise<unknown[]> {
    const payloads: unknown[] = [];
    const pageSize = 100;
    let offset = 0;
    let totalExpected = Infinity;

    for (let pageIndex = 0; pageIndex < 10 && offset < totalExpected; pageIndex += 1) {
      const apiUrl = `${LIDL_SEARCH_API_URL}?assortment=RO&locale=ro_RO&version=2.1.0&fetchsize=${pageSize}&offset=${offset}&q=*`;
      await this.rateLimiter.waitForSlot(apiUrl);

      try {
        const res = await fetchWithBackoff(
          apiUrl,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              Referer: "https://www.lidl.ro/",
            },
          },
          { fetchImpl: this.fetchImpl, maxRetries: 2 }
        );
        if (!res.ok) {
          warnings.push(
            `Lidl Search API returned HTTP ${res.status} at offset=${offset}; retrying via Playwright browser context.`
          );
          break;
        }
        const json = (await res.json()) as {
          numFound?: number;
          items?: unknown[];
        };
        const items = Array.isArray(json.items) ? json.items : [];
        if (items.length === 0) break;

        payloads.push(json);
        totalExpected =
          typeof json.numFound === "number" ? json.numFound : offset + items.length;
        offset += items.length;
      } catch (err) {
        warnings.push(
          `Lidl Search API error at offset=${offset}: ${err instanceof Error ? err.message : String(err)}`
        );
        break;
      }
    }

    return payloads;
  }

  async fetchRaw(context: ScraperRunContext): Promise<RawScrapedBatch> {
    if (context.pdfPath) {
      return this.pdfFallback.fetchRaw(context);
    }

    const now = context.now ?? new Date();
    const warnings: string[] = [];

    // Stage 1: Fast official Lidl RO Search JSON API
    const interceptedJsonPayloads: unknown[] =
      await this.fetchAllFromLidlSearchApi(warnings);
    const additionalPages: LidlPageSnapshot[] = [];
    let anyBlocked = false;

    // Stage 2: If direct Search API failed (e.g. transient HTTP 401), run the exact
    // same Search API from inside a genuine Playwright browser session on lidl.ro.
    if (interceptedJsonPayloads.length === 0 && this.enablePlaywrightFallback) {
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

        const homeRes = await page.goto("https://www.lidl.ro/", {
          waitUntil: "domcontentloaded",
          timeout: 25_000,
        });
        await politeDelay(800, 1300);

        const homeHtml = await page.content();
        const botGate = detectBotProtectionHtml(homeHtml);

        if (botGate || (homeRes && homeRes.status() === 403)) {
          anyBlocked = true;
          warnings.push(
            `Lidl Playwright session blocked (${botGate ?? `HTTP ${homeRes?.status()}`}). Not bypassing anti-bot gate.`
          );
        } else {
          // Query Lidl Search API using the live browser session cookies
          let offset = 0;
          let totalExpected = Infinity;
          for (let pageIdx = 0; pageIdx < 10 && offset < totalExpected; pageIdx += 1) {
            const apiUrl = `${LIDL_SEARCH_API_URL}?assortment=RO&locale=ro_RO&version=2.1.0&fetchsize=100&offset=${offset}&q=*`;
            const result = await page.evaluate(async (url) => {
              try {
                const r = await fetch(url, {
                  headers: { Accept: "application/json" },
                  credentials: "include",
                });
                if (!r.ok) return { ok: false, status: r.status, data: null };
                return { ok: true, status: r.status, data: await r.json() };
              } catch {
                return { ok: false, status: 0, data: null };
              }
            }, apiUrl);

            if (!result.ok || !result.data) {
              warnings.push(
                `Lidl in-browser Search API returned HTTP ${result.status} at offset=${offset}.`
              );
              break;
            }

            const data = result.data as { numFound?: number; items?: unknown[] };
            const items = Array.isArray(data.items) ? data.items : [];
            if (items.length === 0) break;
            interceptedJsonPayloads.push(data);
            totalExpected =
              typeof data.numFound === "number"
                ? data.numFound
                : offset + items.length;
            offset += items.length;
          }

          // If in-browser Search API still yielded nothing, fall back to core grocery DOM routes
          if (interceptedJsonPayloads.length === 0) {
            additionalPages.push({
              html: homeHtml,
              pageUrl: page.url(),
              categoryHint: "Oferte săptămânale",
            });
            for (const target of this.targets.slice(1, 8)) {
              try {
                await this.rateLimiter.waitForSlot(target.url);
                await page.goto(target.url, {
                  waitUntil: "domcontentloaded",
                  timeout: 20_000,
                });
                await politeDelay(600, 900);
                additionalPages.push({
                  html: await page.content(),
                  pageUrl: page.url(),
                  categoryHint: target.category,
                });
              } catch {
                // non-fatal
              }
            }
          }
        }
      } finally {
        await browser.close();
      }
    }

    // Stage 3: Enrich with official active Lidl RO Schwarz vector PDF brochures
    // (100% local deterministic extraction — zero Gemini API quota, exact brochure prices)
    let flyerOffers: RawOfferCandidateInput[] = [];
    if (this.includeSchwarzFlyers) {
      flyerOffers = await this.fetchLidlSchwarzFlyerOffers(
        context,
        now,
        warnings
      );
    }

    const firstPage = additionalPages[0];
    return {
      retailer: "lidl",
      storeLocation: context.storeLocation,
      sourceType:
        interceptedJsonPayloads.length > 0
          ? "web_api"
          : additionalPages.length > 0
            ? "web_dom"
            : "pdf_ocr_fallback",
      sourceUrl:
        interceptedJsonPayloads.length > 0
          ? `${LIDL_SEARCH_API_URL}?assortment=RO&locale=ro_RO&q=*`
          : firstPage?.pageUrl ?? LIDL_OFFERS_URL,
      scrapedAt: now.toISOString(),
      payload: {
        html: firstPage?.html ?? "",
        interceptedJsonPayloads,
        pageUrl: firstPage?.pageUrl ?? LIDL_OFFERS_URL,
        additionalPages: additionalPages.slice(1),
        flyerOffers,
      } satisfies LidlRawPayload,
      warnings,
      blockedByBotProtection:
        anyBlocked &&
        interceptedJsonPayloads.length === 0 &&
        additionalPages.length === 0 &&
        flyerOffers.length === 0,
    };
  }

  async parse(
    raw: RawScrapedBatch,
    context: ScraperRunContext
  ): Promise<RawOfferCandidateInput[]> {
    if (context.pdfPath && raw.sourceType === "pdf_ocr_fallback") {
      return this.pdfFallback.parse(raw, context);
    }

    if (raw.blockedByBotProtection) {
      return [];
    }

    const payload = raw.payload as LidlRawPayload;
    return parseLidlPayload(payload, {
      storeLocation: raw.storeLocation,
      scrapedAt: raw.scrapedAt,
      catalogValidFrom: raw.catalogValidFrom ?? context.catalogValidFrom,
      catalogValidTo: raw.catalogValidTo ?? context.catalogValidTo,
      groceryOnly: this.groceryOnly,
    });
  }
}
