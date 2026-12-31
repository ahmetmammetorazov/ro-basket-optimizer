import * as cheerio from "cheerio";
import { isLikelyNonGrocery } from "../groceryFilter";
import {
  DEFAULT_BROWSER_USER_AGENT,
  PoliteRateLimiter,
  detectBotProtectionHtml,
  politeDelay,
} from "../http";
import { parseRomanianNumber, resolveRomanianDateRange } from "../normalizer";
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
import {
  fetchWoltVenueCatalogDetailed,
  KAUFLAND_PLOIESTI_VALUE_CENTRE_WOLT_SLUG,
} from "./woltCatalog";
import { loadSyncCacheSync, saveSyncCache } from "../smartCache";

export const KAUFLAND_OFFERS_URL =
  "https://www.kaufland.ro/oferte/prezentare-generala-oferte.html?kloffer-week=current";
export const KAUFLAND_NEXT_WEEK_URL =
  "https://www.kaufland.ro/oferte/prezentare-generala-oferte.html?kloffer-week=next";
export const KAUFLAND_XTRA_URL =
  "https://www.kaufland.ro/kaufland-card-xtra/cupoane-xtra.html?klxtra-category=products";
export const KAUFLAND_FALLBACK_URL = "https://www.kaufland.ro/oferte.html";

export interface KauflandAdapterOptions {
  offersUrl?: string;
  /** Optional Kaufland RO store ID for cookie pinning (Ploiești Value Centre / local store). */
  storeCookieId?: string;
  /** Whether to filter out non-food categories/items (default: true). */
  groceryOnly?: boolean;
  /** Maximum food category tabs to click in addition to the default offers view (default: 16). */
  maxCategoryTabs?: number;
  /** Also ingest active official Kaufland RO Schwarz vector PDF brochures locally (default: true). */
  includeSchwarzFlyers?: boolean;
  maxSchwarzFlyers?: number;
  /** Also ingest the full everyday Kaufland Ploiești shelf catalog via Wolt public assortment API (default: true). */
  includeWoltCatalog?: boolean;
  woltVenueSlug?: string;
  fetchImpl?: typeof fetch;
  pdfFallback?: PdfFallbackAdapter;
}

export interface KauflandPageSnapshot {
  html: string;
  pageUrl: string;
  tabLabel?: string | null;
}

export interface KauflandRawPayload {
  html: string;
  embeddedJsonPayloads: unknown[];
  pageUrl: string;
  additionalPages?: KauflandPageSnapshot[];
  flyerOffers?: RawOfferCandidateInput[];
  woltOffers?: RawOfferCandidateInput[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanSectionCategory(heading: string | null): string | null {
  if (!heading) return null;
  const cleaned = heading
    .replace(/\d{1,2}\.\d{1,2}(?:\.\d{2,4})?\s*[-–]\s*\d{1,2}\.\d{1,2}(?:\.\d{2,4})?/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

function extractOffersFromEmbeddedJson(
  payloads: unknown[],
  sourceUrl: string,
  storeLocation: string,
  scrapedAt: string,
  groceryOnly: boolean
): RawOfferCandidateInput[] {
  const results: RawOfferCandidateInput[] = [];
  const seen = new Set<string>();

  function walk(node: unknown) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const obj = node as Record<string, unknown>;
    const title =
      typeof obj.title === "string"
        ? obj.title
        : typeof obj.productName === "string"
          ? obj.productName
          : typeof obj.subtitle === "string" && typeof obj.name === "string"
            ? `${obj.name} ${obj.subtitle}`
            : null;

    const rawPrice =
      obj.price ?? obj.kCardPrice ?? obj.loyaltyPrice ?? obj.formattedPrice;

    if (title && rawPrice !== undefined && rawPrice !== null) {
      const parsedPrice = parseRomanianNumber(
        typeof rawPrice === "number" || typeof rawPrice === "string"
          ? rawPrice
          : null
      );
      const category = typeof obj.category === "string" ? obj.category : null;

      if (
        parsedPrice !== null &&
        parsedPrice > 0 &&
        (!groceryOnly || !isLikelyNonGrocery(title, category))
      ) {
        const externalId =
          typeof obj.klNr === "string"
            ? obj.klNr
            : typeof obj.id === "string" || typeof obj.id === "number"
              ? String(obj.id)
              : null;

        const dedupeSig = `${externalId ?? title}|${parsedPrice}`;
        if (!seen.has(dedupeSig)) {
          seen.add(dedupeSig);
          const brand =
            typeof obj.brand === "string"
              ? obj.brand
              : typeof obj.subtitle === "string" && obj.subtitle !== title
                ? obj.subtitle
                : null;
          const packSize =
            typeof obj.unit === "string"
              ? obj.unit
              : typeof obj.quantity === "string"
                ? obj.quantity
                : typeof obj.packSize === "string"
                  ? obj.packSize
                  : "";
          const oldPrice =
            typeof obj.oldPrice === "number" || typeof obj.oldPrice === "string"
              ? obj.oldPrice
              : typeof obj.formattedOldPrice === "string"
                ? obj.formattedOldPrice
                : null;
          const basePriceText =
            typeof obj.basePrice === "string"
              ? obj.basePrice
              : typeof obj.unitPriceText === "string"
                ? obj.unitPriceText
                : null;
          const isKCard =
            Boolean(obj.kCardPrice) ||
            Boolean(obj.loyaltyPrice) ||
            Boolean(obj.isKauflandCard) ||
            /kaufland\s*card/i.test(String(obj.loyaltyBadge ?? ""));

          const loyaltyTier: LoyaltyTier = isKCard
            ? "kaufland_card"
            : "standard";

          results.push({
            retailer: "kaufland",
            store_location: storeLocation,
            source_type: "web_api",
            external_id: externalId,
            product_name: title,
            brand,
            category,
            pack_size_raw: packSize,
            active_price_ron: parsedPrice,
            regular_price_ron: oldPrice,
            discount_pct:
              typeof obj.discount === "number" ||
              typeof obj.discount === "string"
                ? obj.discount
                : null,
            unit_price_text: basePriceText,
            loyalty_tier: loyaltyTier,
            valid_from:
              typeof obj.dateFrom === "string"
                ? obj.dateFrom.slice(0, 10)
                : null,
            valid_to:
              typeof obj.dateTo === "string" ? obj.dateTo.slice(0, 10) : null,
            raw_validity_text:
              typeof obj.validity === "string" ? obj.validity : null,
            image_url:
              typeof obj.detailImage === "string"
                ? obj.detailImage
                : typeof obj.listImage === "string"
                  ? obj.listImage
                  : typeof obj.imageUrl === "string"
                    ? obj.imageUrl
                    : null,
            source_url: sourceUrl,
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

  return results;
}

function parseSingleKauflandHtml(
  html: string,
  pageUrl: string,
  options: {
    storeLocation: string;
    scrapedAt: string;
    now: Date;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    fallbackCategory?: string | null;
    groceryOnly: boolean;
  }
): RawOfferCandidateInput[] {
  const $ = cheerio.load(html);

  const pageValidityText =
    $('[data-testid="offer-validity"], .a-headline-validity, .m-offer-date')
      .first()
      .text()
      .trim() ||
    $("h2, h3")
      .toArray()
      .map((el) => $(el).text().replace(/\s+/g, " ").trim())
      .find((t) => /\d{1,2}\.\d{1,2}(?:\.\d{2,4})?\s*[-–]\s*\d{1,2}\.\d{1,2}/.test(t)) ||
    null;

  const pageDates = resolveRomanianDateRange(
    pageValidityText,
    options.now,
    options.catalogValidFrom,
    options.catalogValidTo
  );

  const candidates: RawOfferCandidateInput[] = [];
  const cardSelector = [
    ".m-offer-tile",
    ".k-product-tile",
    "[data-offer-id]",
    "[data-testid='offer-tile']",
  ].join(", ");

  $(cardSelector).each((_idx, el) => {
    const card = $(el);
    const title = card
      .find(
        ".m-offer-tile__title, .k-product-tile__title, [data-testid='product-title'], h3, h4"
      )
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    const subtitle = card
      .find(".m-offer-tile__subtitle, .k-product-tile__subtitle")
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();

    const isKProductTile = card.hasClass("k-product-tile");
    const fullTitle =
      subtitle && !title.toLowerCase().includes(subtitle.toLowerCase())
        ? isKProductTile
          ? `${title} ${subtitle}`.trim()
          : `${subtitle} ${title}`.trim()
        : title;
    if (!fullTitle) return;

    // Walk up to nearest section container to grab section heading + section-specific validity dates
    let sectionHeading: string | null = null;
    let cursor = card.parent();
    for (let depth = 0; depth < 7 && cursor.length > 0; depth += 1) {
      const heading = cursor
        .children("h2, h3, .k-headline, header")
        .first()
        .text()
        .replace(/\s+/g, " ")
        .trim();
      if (heading && heading.length > 2 && heading.length < 110) {
        sectionHeading = heading;
        break;
      }
      const prevHeading = cursor
        .prevAll("h2, h3")
        .first()
        .text()
        .replace(/\s+/g, " ")
        .trim();
      if (prevHeading && prevHeading.length > 2 && prevHeading.length < 110) {
        sectionHeading = prevHeading;
        break;
      }
      cursor = cursor.parent();
    }

    const sectionCategory =
      cleanSectionCategory(sectionHeading) ??
      card.closest("[data-category]").attr("data-category") ??
      options.fallbackCategory ??
      null;

    if (
      options.groceryOnly &&
      isLikelyNonGrocery(fullTitle, sectionCategory)
    ) {
      return;
    }

    const resolvedBrand = isKProductTile ? title || null : subtitle || null;

    const kCardPriceText = card
      .find(
        ".a-pricetag--kcard .a-pricetag__price, [data-testid='kcard-price'], .k-price-tag--loyalty"
      )
      .first()
      .text()
      .trim();
    const standardPriceText = card
      .find(
        ".a-pricetag__price, .k-price-tag__price, [data-testid='active-price']"
      )
      .filter(
        (_i, priceEl) =>
          $(priceEl).closest(".a-pricetag--kcard, .k-price-tag--loyalty")
            .length === 0
      )
      .first()
      .text()
      .trim();
    const oldPriceText = card
      .find(
        ".a-pricetag__old-price, .k-price-tag__old-price, [data-testid='old-price']"
      )
      .first()
      .text()
      .trim();
    const discountText = card
      .find(".a-pricetag__discount, .k-price-tag__discount")
      .first()
      .text()
      .trim();
    const quantityText = card
      .find(
        ".m-offer-tile__quantity, .k-product-tile__unit-price-quantity, [data-testid='pack-size']"
      )
      .first()
      .text()
      .trim();
    const basePriceText = card
      .find(
        ".m-offer-tile__basic-price, .k-product-tile__base-price, [data-testid='unit-price']"
      )
      .first()
      .text()
      .trim();

    const cardValidityText =
      card
        .find(".m-offer-tile__date, [data-testid='offer-date']")
        .first()
        .text()
        .trim() ||
      (sectionHeading && /\d{1,2}\.\d{1,2}/.test(sectionHeading)
        ? sectionHeading
        : null) ||
      pageValidityText;

    const resolvedSectionDates = resolveRomanianDateRange(
      cardValidityText,
      options.now,
      pageDates.validFrom,
      pageDates.validTo
    );

    const activeRaw = kCardPriceText || standardPriceText;
    if (!activeRaw) return;

    const img = card.find("img").first();
    const imageUrl = img.attr("src") || img.attr("data-src") || null;
    const externalId =
      card.attr("data-offer-id") || card.attr("data-kl-nr") || null;

    const hasKCard =
      Boolean(kCardPriceText) ||
      /kaufland\s*card/i.test(card.text()) ||
      /kaufland\s*card/i.test(sectionHeading ?? "");

    const regularCandidate =
      kCardPriceText && standardPriceText && standardPriceText !== kCardPriceText
        ? standardPriceText
        : oldPriceText || null;

    candidates.push({
      retailer: "kaufland",
      store_location: options.storeLocation,
      source_type: "web_dom",
      external_id: externalId,
      product_name: fullTitle,
      brand: resolvedBrand,
      category: sectionCategory,
      pack_size_raw: quantityText || subtitle,
      active_price_ron: activeRaw,
      regular_price_ron: regularCandidate,
      discount_pct: discountText || null,
      unit_price_text: basePriceText || null,
      loyalty_tier: hasKCard ? "kaufland_card" : "standard",
      loyalty_text: hasKCard ? "Kaufland Card" : null,
      valid_from: resolvedSectionDates.validFrom,
      valid_to: resolvedSectionDates.validTo,
      raw_validity_text: cardValidityText,
      image_url: imageUrl,
      source_url: pageUrl,
      scraped_at: options.scrapedAt,
    });
  });

  if (candidates.length === 0) {
    $('script[type="application/ld+json"]').each((_i, el) => {
      try {
        const parsed = JSON.parse($(el).text());
        const rec = asRecord(parsed);
        if (rec) {
          candidates.push(
            ...extractOffersFromEmbeddedJson(
              [rec],
              pageUrl,
              options.storeLocation,
              options.scrapedAt,
              options.groceryOnly
            )
          );
        }
      } catch {
        // ignore malformed script tag
      }
    });
  }

  return candidates;
}

/**
 * Pure parser for Kaufland Romania offer pages (embedded JSON first, multi-tab
 * DOM offer cards + section-level validity dates second).
 */
export function parseKauflandPayload(
  payload: KauflandRawPayload,
  options: {
    storeLocation: string;
    scrapedAt: string;
    now?: Date;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly?: boolean;
  }
): RawOfferCandidateInput[] {
  const groceryOnly = options.groceryOnly ?? true;
  const now = options.now ?? new Date();

  const fromJson = extractOffersFromEmbeddedJson(
    payload.embeddedJsonPayloads,
    payload.pageUrl,
    options.storeLocation,
    options.scrapedAt,
    groceryOnly
  );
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
      const namePriceSig = `${normName}|${priceKey}|${item.loyalty_tier ?? ""}`;
      const sig = item.external_id
        ? `${item.external_id}|${priceKey}|${item.loyalty_tier ?? ""}`
        : namePriceSig;
      if (!seen.has(sig) && !seenNamePrice.has(namePriceSig)) {
        seen.add(sig);
        seenNamePrice.add(namePriceSig);
        deduped.push(item);
      }
    }
  };

  if (fromJson.length > 0) {
    pushUnique(fromJson);
  } else {
    const allSnapshots: KauflandPageSnapshot[] = [
      ...(payload.html
        ? [{ html: payload.html, pageUrl: payload.pageUrl, tabLabel: null }]
        : []),
      ...(payload.additionalPages ?? []),
    ];

    for (const snap of allSnapshots) {
      pushUnique(
        parseSingleKauflandHtml(snap.html, snap.pageUrl, {
          storeLocation: options.storeLocation,
          scrapedAt: options.scrapedAt,
          now,
          catalogValidFrom: options.catalogValidFrom,
          catalogValidTo: options.catalogValidTo,
          fallbackCategory: snap.tabLabel,
          groceryOnly,
        })
      );
    }
  }

  if (payload.flyerOffers && payload.flyerOffers.length > 0) {
    pushUnique(payload.flyerOffers);
  }

  if (payload.woltOffers && payload.woltOffers.length > 0) {
    pushUnique(payload.woltOffers);
  }

  return deduped;
}

export class KauflandWebAdapter implements RetailerScraperAdapter {
  readonly retailer = "kaufland" as const;

  private readonly offersUrl: string;
  private readonly storeCookieId?: string;
  private readonly groceryOnly: boolean;
  private readonly maxCategoryTabs: number;
  private readonly includeSchwarzFlyers: boolean;
  private readonly maxSchwarzFlyers: number;
  private readonly includeWoltCatalog: boolean;
  private readonly woltVenueSlug: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pdfFallback: PdfFallbackAdapter;
  private readonly rateLimiter = new PoliteRateLimiter(1200, 800);

  constructor(options: KauflandAdapterOptions = {}) {
    this.offersUrl = options.offersUrl ?? KAUFLAND_OFFERS_URL;
    this.storeCookieId =
      options.storeCookieId ?? process.env.KAUFLAND_STORE_ID?.trim();
    this.groceryOnly = options.groceryOnly ?? true;
    this.maxCategoryTabs = options.maxCategoryTabs ?? 16;
    this.includeSchwarzFlyers = options.includeSchwarzFlyers ?? true;
    this.maxSchwarzFlyers = options.maxSchwarzFlyers ?? 4;
    this.includeWoltCatalog = options.includeWoltCatalog ?? true;
    this.woltVenueSlug =
      options.woltVenueSlug ??
      process.env.KAUFLAND_WOLT_VENUE_SLUG?.trim() ??
      KAUFLAND_PLOIESTI_VALUE_CENTRE_WOLT_SLUG;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pdfFallback =
      options.pdfFallback ?? new PdfFallbackAdapter({ retailer: "kaufland" });
  }

  private async fetchKauflandSchwarzFlyerOffers(
    context: ScraperRunContext,
    now: Date,
    warnings: string[]
  ): Promise<RawOfferCandidateInput[]> {
    const collected: RawOfferCandidateInput[] = [];
    const flyers = await discoverActiveSchwarzFlyers("kaufland", {
      now,
      maxFlyers: this.maxSchwarzFlyers,
      fetchImpl: this.fetchImpl,
      warnings,
    });

    for (const flyer of flyers) {
      try {
        const pdfBytes = await downloadCachedFlyerPdf(
          flyer.pdfUrl,
          "kaufland",
          { fetchImpl: this.fetchImpl }
        );
        const extracted = await extractOffersFromVectorPdf(pdfBytes, {
          retailer: "kaufland",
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
          `Kaufland Schwarz flyer "${flyer.identifier}" extraction failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return collected;
  }

  async fetchRaw(context: ScraperRunContext): Promise<RawScrapedBatch> {
    if (context.pdfPath) {
      return this.pdfFallback.fetchRaw(context);
    }

    const now = context.now ?? new Date();
    const warnings: string[] = [];
    const embeddedJsonPayloads: unknown[] = [];
    const additionalPages: KauflandPageSnapshot[] = [];

    await this.rateLimiter.waitForSlot(this.offersUrl);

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

      if (this.storeCookieId) {
        await browserContext.addCookies([
          {
            name: "x-aem-variant",
            value: this.storeCookieId,
            domain: ".kaufland.ro",
            path: "/",
          },
          {
            name: "k-store-id",
            value: this.storeCookieId,
            domain: ".kaufland.ro",
            path: "/",
          },
        ]);
      } else {
        warnings.push(
          `No KAUFLAND_STORE_ID cookie configured; fetched general Kaufland RO weekly food offers (requested location: ${context.storeLocation}).`
        );
      }

      const page = await browserContext.newPage();

      page.on("response", async (res) => {
        const url = res.url();
        const ct = res.headers()["content-type"] ?? "";
        if (
          res.ok() &&
          ct.includes("application/json") &&
          /offer|tile|catalog|product|oferte/i.test(url)
        ) {
          try {
            const json = await res.json();
            embeddedJsonPayloads.push(json);
          } catch {
            // ignore non-JSON body
          }
        }
      });

      let targetUrl = this.offersUrl;
      let response = await page.goto(targetUrl, {
        waitUntil: "domcontentloaded",
        timeout: 30_000,
      });

      if (!response || response.status() === 404) {
        targetUrl = KAUFLAND_FALLBACK_URL;
        await politeDelay(700, 1400);
        response = await page.goto(targetUrl, {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      }

      await politeDelay(1200, 2000);
      const html = await page.content();
      const botGate = detectBotProtectionHtml(html);

      if (botGate || (response && response.status() === 403)) {
        warnings.push(
          `Kaufland web request blocked (${botGate ?? `HTTP ${response?.status()}`}). Not bypassing anti-bot gate — use --retailer=kaufland --pdf=<path> for PDF OCR fallback.`
        );
        return {
          retailer: "kaufland",
          storeLocation: context.storeLocation,
          sourceType: "web_dom",
          sourceUrl: targetUrl,
          scrapedAt: now.toISOString(),
          payload: {
            html: "",
            embeddedJsonPayloads: [],
            pageUrl: targetUrl,
          } satisfies KauflandRawPayload,
          warnings,
          blockedByBotProtection: true,
        };
      }

      // Dismiss cookie consent overlay if present so category tabs are clickable
      try {
        const acceptBtn = page
          .locator(
            "#onetrust-accept-btn-handler, button:has-text('Acceptă toate'), button:has-text('Accept all')"
          )
          .first();
        if (await acceptBtn.isVisible({ timeout: 2000 })) {
          await acceptBtn.click({ timeout: 2000 });
          await politeDelay(400, 700);
        }
      } catch {
        // Consent banner not shown
      }

      // Snapshot all visible food category button labels in one fast evaluate call
      const candidateLabels: string[] = await page.evaluate(() => {
        const seen = new Set<string>();
        const labels: string[] = [];
        for (const btn of Array.from(
          document.querySelectorAll("button.k-navigation-bubble")
        )) {
          const text = (btn.textContent ?? "").replace(/\s+/g, " ").trim();
          if (text && !seen.has(text)) {
            seen.add(text);
            labels.push(text);
          }
        }
        return labels;
      });

      let tabsVisited = 0;
      for (const label of candidateLabels) {
        if (tabsVisited >= this.maxCategoryTabs) break;
        // Skip date selector bubbles ("Astăzi", "Ma29.12.", "Mi30.12.", etc.)
        if (
          /^(?:ast[aă]zi|luni|mar[tț]i|miercuri|joi|vineri|s[aâ]mb[aă]t[aă]|duminic[aă]|lu|ma|mi|jo|vi|sa|du)\s*\d{0,2}\.?\d{0,2}\.?$/i.test(
            label
          )
        ) {
          continue;
        }
        if (this.groceryOnly && isLikelyNonGrocery("", label)) {
          continue;
        }
        if (/oferte actuale|top|toate/i.test(label)) {
          continue;
        }

        try {
          const btn = page
            .locator("button.k-navigation-bubble")
            .filter({ hasText: label })
            .first();
          await btn.click({ timeout: 3000 });
          await politeDelay(650, 1100);
          additionalPages.push({
            html: await page.content(),
            pageUrl: page.url(),
            tabLabel: label,
          });
          tabsVisited += 1;
        } catch {
          // Skip non-clickable or off-screen bubbles gracefully
        }
      }

      // Also capture Kaufland next week's offers & Kaufland Card XTRA products in the same session
      const extraKauflandUrls = [
        { url: KAUFLAND_NEXT_WEEK_URL, tabLabel: "Oferte săptămâna viitoare" },
        { url: KAUFLAND_XTRA_URL, tabLabel: "Kaufland Card XTRA" },
      ];
      for (const extra of extraKauflandUrls) {
        try {
          await this.rateLimiter.waitForSlot(extra.url);
          const extraRes = await page.goto(extra.url, {
            waitUntil: "domcontentloaded",
            timeout: 25_000,
          });
          await politeDelay(900, 1400);
          const extraHtml = await page.content();
          if (extraRes?.ok() && !detectBotProtectionHtml(extraHtml)) {
            additionalPages.push({
              html: extraHtml,
              pageUrl: page.url(),
              tabLabel: extra.tabLabel,
            });
          }
        } catch {
          // Non-fatal if next-week or XTRA page is unavailable
        }
      }

      const windowState = await page.evaluate(() => {
        const w = window as unknown as Record<string, unknown>;
        return w.__INITIAL_STATE__ ?? w.__NUXT__ ?? w.__NEXT_DATA__ ?? null;
      });
      if (windowState) {
        embeddedJsonPayloads.push(windowState);
      }

      // Enrich web offers with official active Kaufland RO Schwarz vector PDF brochures
      let flyerOffers: RawOfferCandidateInput[] = [];
      if (this.includeSchwarzFlyers) {
        flyerOffers = await this.fetchKauflandSchwarzFlyerOffers(
          context,
          now,
          warnings
        );
      }

      // Enrich with full paginated everyday Kaufland Ploiești Value Centre shelf catalog via Wolt
      let woltOffers: RawOfferCandidateInput[] = [];
      if (this.includeWoltCatalog) {
        const syncMode = context.syncMode ?? "full";
        const syncCache = loadSyncCacheSync();
        const woltRes = await fetchWoltVenueCatalogDetailed({
          venueSlug: this.woltVenueSlug,
          retailer: "kaufland",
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
            `Smart delta cache skipped ${woltRes.skippedCachedCategories} fresh Kaufland aisles (refreshed ${woltRes.fetchedCategories} volatile/expired aisles, ${woltRes.pagesFetched} pages).`
          );
        }
      }

      return {
        retailer: "kaufland",
        storeLocation: context.storeLocation,
        sourceType:
          embeddedJsonPayloads.length > 0 || woltOffers.length > 0
            ? "web_api"
            : "web_dom",
        sourceUrl: page.url(),
        scrapedAt: now.toISOString(),
        payload: {
          html,
          embeddedJsonPayloads,
          pageUrl: page.url(),
          additionalPages,
          flyerOffers,
          woltOffers,
        } satisfies KauflandRawPayload,
        warnings,
        blockedByBotProtection: false,
      };
    } finally {
      await browser.close();
    }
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

    const payload = raw.payload as KauflandRawPayload;
    return parseKauflandPayload(payload, {
      storeLocation: raw.storeLocation,
      scrapedAt: raw.scrapedAt,
      now: context.now,
      catalogValidFrom: raw.catalogValidFrom ?? context.catalogValidFrom,
      catalogValidTo: raw.catalogValidTo ?? context.catalogValidTo,
      groceryOnly: this.groceryOnly,
    });
  }
}
