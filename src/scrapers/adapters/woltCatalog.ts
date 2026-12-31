import { isLikelyNonGrocery } from "../groceryFilter";
import { fetchWithBackoff, politeDelay } from "../http";
import {
  isCategoryCacheFresh,
  isVolatileCategory,
  makeCategoryCacheKey,
  type SyncCacheSnapshot,
} from "../smartCache";
import type {
  RawOfferCandidateInput,
  ScraperRetailer,
  ScraperSyncMode,
} from "../types";

export const KAUFLAND_PLOIESTI_VALUE_CENTRE_WOLT_SLUG =
  "kaufland-ploiesti-sud-67fcf3497ec55f4e5199fb1f";

export const CARREFOUR_PLOIESTI_VALUE_CENTRE_WOLT_SLUG =
  "carrefour-hypermarket-ploiesti-democratiei-9179-67ee8dde26be843d2832a705";

const WOLT_ASSORTMENT_BASE =
  "https://consumer-api.wolt.com/consumer-api/consumer-assortment/v1/venues/slug";

const WOLT_SKIP_CATEGORY_SLUGS =
  /(?:tutun|tobacco|promotie-non-food|non-food|produse-non-alimentare|petshop|pet-shop|animale|jucarii|papetarie|carti-si-papetarie|textile|auto|gradina|casa-si-gradina|casa-si-bricolaj|electro|bricolaj|flori|plante|craciun|sezon|bagaj|articole-pentru-bucatarie)/i;

const WOLT_SKIP_CATEGORY_NAMES =
  /(?:tutun|țigări|tigari|non-food|non-alimentare|pet\s*shop|petshop|animale|jucării|jucarii|papetărie|papetarie|textile|auto|grădină|gradina|bricolaj|flori|plante|crăciun|craciun|cadouri|bagaj|articole pentru bucatarie)/i;

interface WoltCategoryNode {
  slug?: string;
  name?: string;
  subcategories?: WoltCategoryNode[];
  item_ids?: string[];
}

interface WoltUnitPrice {
  base?: number;
  price?: number | null;
  original_price?: number | null;
  unit?: string | null;
}

interface WoltAssortmentItem {
  id?: string;
  name?: string;
  checksum?: string | null;
  description?: string | null;
  price?: number | null;
  original_price?: number | null;
  unit_info?: string | null;
  unit_price?: WoltUnitPrice | null;
  deposit?: { price?: number | null } | null;
  disabled_info?: unknown;
  purchasable_balance?: number | null;
  images?: Array<{ url?: string }>;
  sell_by_weight_config?: {
    unit?: string;
    min_weight?: number;
  } | null;
}

export interface FetchWoltCatalogOptions {
  venueSlug: string;
  retailer: ScraperRetailer;
  storeLocation: string;
  scrapedAt: string;
  now?: Date;
  syncMode?: ScraperSyncMode;
  syncCache?: SyncCacheSnapshot;
  groceryOnly?: boolean;
  maxSubcategories?: number;
  /** Maximum pages per subcategory via Wolt's `next_page_token` (50 items/page; default 15 = up to 750 items/aisle). */
  maxPagesPerSubcategory?: number;
  concurrency?: number;
  fetchImpl?: typeof fetch;
  warnings?: string[];
}

export interface FetchWoltCatalogResult {
  offers: RawOfferCandidateInput[];
  fetchedCategories: number;
  skippedCachedCategories: number;
  pagesFetched: number;
}

function mapWoltUnitLabel(unit: string | null | undefined): string | null {
  if (!unit) return null;
  const lower = unit.toLowerCase();
  if (lower.includes("kilo")) return "kg";
  if (lower.includes("lit")) return "L";
  if (lower.includes("gram")) return "g";
  if (lower.includes("piece") || lower.includes("unit")) return "buc";
  return null;
}

function inferBrandPrefix(name: string): string | null {
  const trimmed = name.trim();
  if (/^klc\b/i.test(trimmed)) return "K-Classic";
  if (/^vdr\b/i.test(trimmed)) return "Vreau din România";
  if (/^coca[\s-]*cola\b/i.test(trimmed)) return "Coca-Cola";
  if (/^pepsi\b/i.test(trimmed)) return "Pepsi";
  if (/^fanta\b/i.test(trimmed)) return "Fanta";
  if (/^sprite\b/i.test(trimmed)) return "Sprite";
  if (/^schweppes\b/i.test(trimmed)) return "Schweppes";
  if (/^zuzu\b|^oug\s+zuzu\b/i.test(trimmed)) return "Zuzu";
  if (/^napolact\b/i.test(trimmed)) return "Napolact";
  if (/^olympus\b/i.test(trimmed)) return "Olympus";
  if (/^albalact\b/i.test(trimmed)) return "Albalact";
  if (/^danone\b/i.test(trimmed)) return "Danone";
  if (/^hochland\b/i.test(trimmed)) return "Hochland";
  if (/^president\b/i.test(trimmed)) return "President";
  if (/^lurpak\b/i.test(trimmed)) return "Lurpak";
  if (/^agricola\b/i.test(trimmed)) return "Agricola";
  if (/^fragedo\b/i.test(trimmed)) return "Fragedo";
  if (/^cocorico\b/i.test(trimmed)) return "Cocorico";
  if (/^toneli\b/i.test(trimmed)) return "Toneli";
  if (/^regalina\b/i.test(trimmed)) return "Regalina";
  if (/^aviputna\b/i.test(trimmed)) return "Aviputna";
  if (/^barilla\b/i.test(trimmed)) return "Barilla";
  if (/^baneasa\b/i.test(trimmed)) return "Băneasa";
  if (/^milka\b/i.test(trimmed)) return "Milka";
  if (/^lay'?s\b/i.test(trimmed)) return "Lay's";
  if (/^jacobs\b/i.test(trimmed)) return "Jacobs";
  if (/^lavazza\b/i.test(trimmed)) return "Lavazza";
  if (/^ariel\b/i.test(trimmed)) return "Ariel";
  if (/^persil\b/i.test(trimmed)) return "Persil";
  if (/^lenor\b/i.test(trimmed)) return "Lenor";
  if (/^fairy\b/i.test(trimmed)) return "Fairy";
  if (/^finish\b/i.test(trimmed)) return "Finish";
  if (/^zewa\b/i.test(trimmed)) return "Zewa";
  if (/^nivea\b/i.test(trimmed)) return "Nivea";
  if (/^dove\b/i.test(trimmed)) return "Dove";
  if (/^colgate\b/i.test(trimmed)) return "Colgate";
  if (/carrefour\s+classic/i.test(trimmed)) return "Carrefour Classic";
  if (/\bsimpl\b/i.test(trimmed)) return "Simpl";
  return null;
}

const WOLT_PRIORITY_TOP_PATTERNS: readonly RegExp[] = [
  /kaufland-card|oferte|marca-proprie/i,
  /lactate-branzeturi/i,
  /macelarie-si-peste/i,
  /bauturi-non-alcoolice|bauturi-si-tutun/i,
  /legume-si-fructe/i,
  /brutarie/i,
  /bacanie/i,
  /mezeluri/i,
  /produse-congelate/i,
  /curatenie/i,
  /ingrijire-personala|cosmetice/i,
  /dulciuri|snacks/i,
];

function getWoltCategoryPriority(slug: string): number {
  const idx = WOLT_PRIORITY_TOP_PATTERNS.findIndex((re) => re.test(slug));
  return idx === -1 ? 99 : idx;
}

/**
 * Fetches the full paginated everyday in-store supermarket catalog from Wolt's
 * public consumer assortment API for a specific Ploiești Value Centre store.
 *
 * Supports two smart sync modes:
 * - `"full"`: paginates all grocery & personal care aisles via `page_token`
 *   (up to ~10,000+ SKUs per hypermarket) and updates `syncCache`.
 * - `"delta"`: skips slow-moving aisles cached within 72h and refreshes only
 *   volatile/promo aisles (>18h) or expired categories, dramatically cutting
 *   daily scraping time & bandwidth.
 */
export async function fetchWoltVenueCatalogDetailed(
  options: FetchWoltCatalogOptions
): Promise<FetchWoltCatalogResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();
  const syncMode = options.syncMode ?? "full";
  const groceryOnly = options.groceryOnly ?? true;
  const maxSubcategories = options.maxSubcategories ?? 260;
  const maxPagesPerSubcategory = options.maxPagesPerSubcategory ?? 15;
  const concurrency = Math.max(1, Math.min(3, options.concurrency ?? 2));
  const warnings = options.warnings ?? [];

  const rootUrl = `${WOLT_ASSORTMENT_BASE}/${encodeURIComponent(options.venueSlug)}/assortment`;
  let rootJson: { categories?: WoltCategoryNode[] };

  try {
    const res = await fetchWithBackoff(
      rootUrl,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Accept-Language": "ro",
        },
      },
      { fetchImpl, maxRetries: 2, baseDelayMs: 1000 }
    );
    if (!res.ok) {
      warnings.push(
        `Wolt assortment root returned HTTP ${res.status} for ${options.venueSlug}.`
      );
      return {
        offers: [],
        fetchedCategories: 0,
        skippedCachedCategories: 0,
        pagesFetched: 0,
      };
    }
    rootJson = (await res.json()) as { categories?: WoltCategoryNode[] };
  } catch (err) {
    warnings.push(
      `Wolt assortment root failed for ${options.venueSlug}: ${err instanceof Error ? err.message : String(err)}`
    );
    return {
      offers: [],
      fetchedCategories: 0,
      skippedCachedCategories: 0,
      pagesFetched: 0,
    };
  }

  // Collect leaf grocery & personal care subcategories (staples & beverages first)
  const targets: Array<{ slug: string; categoryLabel: string }> = [];
  const seenSlugs = new Set<string>();
  const sortedTopCategories = [...(rootJson.categories ?? [])].sort(
    (a, b) =>
      getWoltCategoryPriority(a.slug ?? "") -
      getWoltCategoryPriority(b.slug ?? "")
  );

  for (const top of sortedTopCategories) {
    const topSlug = top.slug ?? "";
    const topName = top.name ?? "";
    if (!topSlug) continue;
    // Allow "bauturi-si-tutun" top container (we filter out the "tutun" leaf subcat below)
    const isDrinksAndTobaccoContainer =
      /bauturi-si-tutun/i.test(topSlug) || /bauturi si tutun/i.test(topName);
    if (
      groceryOnly &&
      !isDrinksAndTobaccoContainer &&
      (WOLT_SKIP_CATEGORY_SLUGS.test(topSlug) ||
        WOLT_SKIP_CATEGORY_NAMES.test(topName))
    ) {
      continue;
    }

    const subs = Array.isArray(top.subcategories) ? top.subcategories : [];
    if (subs.length === 0) {
      if (!seenSlugs.has(topSlug)) {
        seenSlugs.add(topSlug);
        targets.push({ slug: topSlug, categoryLabel: topName || topSlug });
      }
      continue;
    }

    for (const sub of subs) {
      const subSlug = sub.slug ?? "";
      const subName = sub.name ?? "";
      if (!subSlug || seenSlugs.has(subSlug)) continue;
      if (
        groceryOnly &&
        (WOLT_SKIP_CATEGORY_SLUGS.test(subSlug) ||
          WOLT_SKIP_CATEGORY_NAMES.test(subName))
      ) {
        continue;
      }
      seenSlugs.add(subSlug);
      targets.push({
        slug: subSlug,
        categoryLabel: subName ? `${topName} · ${subName}` : topName,
      });
      if (targets.length >= maxSubcategories) break;
    }
    if (targets.length >= maxSubcategories) break;
  }

  // Smart Delta Filtering: skip fresh cached categories in `delta` mode
  const toFetch: Array<{ slug: string; categoryLabel: string }> = [];
  let skippedCachedCategories = 0;

  for (const target of targets) {
    if (
      syncMode === "delta" &&
      options.syncCache &&
      isCategoryCacheFresh({
        cache: options.syncCache,
        retailer: options.retailer,
        categorySlug: target.slug,
        categoryName: target.categoryLabel,
        now,
      })
    ) {
      skippedCachedCategories += 1;
      continue;
    }
    toFetch.push(target);
  }

  const collected: RawOfferCandidateInput[] = [];
  const seenItemIds = new Set<string>();
  const venueWebUrl = `https://wolt.com/ro/rou/ploiesti/venue/${options.venueSlug}`;
  let fetchedCategories = 0;
  let pagesFetched = 0;

  let cursor = 0;
  async function worker() {
    while (cursor < toFetch.length) {
      const idx = cursor;
      cursor += 1;
      const target = toFetch[idx]!;
      const baseCatUrl = `${WOLT_ASSORTMENT_BASE}/${encodeURIComponent(options.venueSlug)}/assortment/categories/slug/${encodeURIComponent(target.slug)}?language=ro`;

      let pageToken: string | null = null;
      let categoryItemCount = 0;
      let categorySucceeded = false;

      for (let page = 0; page < maxPagesPerSubcategory; page += 1) {
        const pageUrl = pageToken
          ? `${baseCatUrl}&page_token=${encodeURIComponent(pageToken)}`
          : baseCatUrl;

        try {
          const res = await fetchWithBackoff(
            pageUrl,
            {
              method: "GET",
              headers: {
                Accept: "application/json",
                "Accept-Language": "ro",
              },
            },
            { fetchImpl, maxRetries: 2, baseDelayMs: 1200 }
          );
          if (!res.ok) {
            if (res.status === 429) {
              await politeDelay(2500, 3800);
            }
            break;
          }

          pagesFetched += 1;
          categorySucceeded = true;

          const catJson = (await res.json()) as {
            items?: WoltAssortmentItem[];
            metadata?: { next_page_token?: string | null };
          };
          const items = Array.isArray(catJson.items) ? catJson.items : [];

          let newOnThisPage = 0;
          for (const item of items) {
            if (!item || !item.id || !item.name) continue;
            if (seenItemIds.has(item.id)) continue;
            if (item.disabled_info) continue;
            if (
              typeof item.purchasable_balance === "number" &&
              item.purchasable_balance <= 0
            ) {
              continue;
            }

            const rawPriceBani = item.price;
            if (typeof rawPriceBani !== "number" || rawPriceBani <= 0) continue;

            const cleanTitle = item.name.replace(/\s+/g, " ").trim();
            if (
              groceryOnly &&
              isLikelyNonGrocery(cleanTitle, target.categoryLabel)
            ) {
              continue;
            }

            seenItemIds.add(item.id);
            newOnThisPage += 1;
            categoryItemCount += 1;

            let activePriceRon = Number((rawPriceBani / 100).toFixed(2));
            let regularPriceRon =
              typeof item.original_price === "number" &&
              item.original_price > rawPriceBani
                ? Number((item.original_price / 100).toFixed(2))
                : null;

            const unitLabel = mapWoltUnitLabel(item.unit_price?.unit);
            const unitPriceRon =
              typeof item.unit_price?.price === "number" &&
              item.unit_price.price > 0
                ? Number((item.unit_price.price / 100).toFixed(2))
                : null;
            const unitPriceText =
              unitPriceRon !== null && unitLabel
                ? `${unitPriceRon.toFixed(2)} RON / ${unitLabel}`
                : null;

            let packSizeRaw = (item.unit_info ?? "").trim();

            if (
              item.sell_by_weight_config &&
              unitLabel === "kg" &&
              unitPriceRon !== null &&
              !packSizeRaw
            ) {
              activePriceRon = unitPriceRon;
              if (
                typeof item.unit_price?.original_price === "number" &&
                item.unit_price.original_price > (item.unit_price.price ?? 0)
              ) {
                regularPriceRon = Number(
                  (item.unit_price.original_price / 100).toFixed(2)
                );
              }
              packSizeRaw = "1 kg";
            }

            const depositRon =
              typeof item.deposit?.price === "number" && item.deposit.price > 0
                ? Number((item.deposit.price / 100).toFixed(2))
                : null;
            const sgrApplies =
              depositRon !== null || /\bsgr\b/i.test(cleanTitle);

            collected.push({
              retailer: options.retailer,
              store_location: options.storeLocation,
              source_type: "web_api",
              external_id: `${options.retailer}-wolt-${item.id}`,
              product_name: cleanTitle,
              brand: inferBrandPrefix(cleanTitle),
              category: target.categoryLabel,
              pack_size_raw: packSizeRaw,
              active_price_ron: activePriceRon,
              regular_price_ron: regularPriceRon,
              unit_price_ron: unitPriceRon,
              unit_price_text: unitPriceText,
              loyalty_tier: "standard",
              sgr_deposit_applies: sgrApplies ? true : undefined,
              sgr_deposit_ron: depositRon,
              availability_status: "available",
              image_url: item.images?.[0]?.url ?? null,
              source_url: `${venueWebUrl}#item=${item.id}`,
              scraped_at: options.scrapedAt,
            });
          }

          const nextToken = catJson.metadata?.next_page_token ?? null;
          if (!nextToken || nextToken === pageToken || newOnThisPage === 0) {
            break;
          }
          pageToken = nextToken;
          await politeDelay(180, 320);
        } catch {
          break;
        }
      }

      if (categorySucceeded) {
        fetchedCategories += 1;
        if (options.syncCache) {
          const cacheKey = makeCategoryCacheKey(options.retailer, target.slug);
          options.syncCache.categories[cacheKey] = {
            retailer: options.retailer,
            category_slug: target.slug,
            category_name: target.categoryLabel,
            is_volatile: isVolatileCategory(target.slug, target.categoryLabel),
            last_fetched_at: now.toISOString(),
            item_count: categoryItemCount,
          };
        }
      }

      await politeDelay(180, 320);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return {
    offers: collected,
    fetchedCategories,
    skippedCachedCategories,
    pagesFetched,
  };
}

/**
 * Convenience wrapper returning just the candidate offers array.
 */
export async function fetchWoltVenueCatalog(
  options: FetchWoltCatalogOptions
): Promise<RawOfferCandidateInput[]> {
  const result = await fetchWoltVenueCatalogDetailed(options);
  return result.offers;
}
