import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import type { NormalizedOffer, ScraperRetailer } from "./types";

export const DEFAULT_VOLATILE_CATEGORY_TTL_HOURS = 18;
export const DEFAULT_STABLE_CATEGORY_TTL_HOURS = 72;

export const CachedCategoryStateSchema = z.object({
  retailer: z.enum(["kaufland", "lidl", "carrefour"]),
  category_slug: z.string().min(1),
  category_name: z.string().min(1),
  is_volatile: z.boolean(),
  last_fetched_at: z.string().datetime({ offset: true }),
  item_count: z.number().int().min(0),
});
export type CachedCategoryState = z.infer<typeof CachedCategoryStateSchema>;

export const CachedItemFingerprintSchema = z.object({
  retailer: z.enum(["kaufland", "lidl", "carrefour"]),
  external_id: z.string().min(1),
  checksum: z.string().min(1),
  active_price_ron: z.number().positive(),
  regular_price_ron: z.number().positive().nullable(),
  last_seen_at: z.string().datetime({ offset: true }),
  last_changed_at: z.string().datetime({ offset: true }),
});
export type CachedItemFingerprint = z.infer<typeof CachedItemFingerprintSchema>;

export const SyncCacheSnapshotSchema = z.object({
  version: z.literal(1).default(1),
  region_slug: z.string().min(1),
  updated_at: z.string().datetime({ offset: true }),
  categories: z.record(z.string(), CachedCategoryStateSchema).default({}),
  items: z.record(z.string(), CachedItemFingerprintSchema).default({}),
});
export type SyncCacheSnapshot = z.infer<typeof SyncCacheSnapshotSchema>;

const VOLATILE_CATEGORY_PATTERN =
  /(?:oferte|promot|reduceri|xtra|act-for-good|tendinte|craciun|legume|fructe|macelarie|carne|peste|brutarie|lactate|oua|mezeluri|marca-proprie|cumperi-mai-mult)/i;

/**
 * Classifies whether a supermarket aisle changes prices frequently (promos,
 * fresh produce, meat, dairy, eggs) vs. slow-moving ambient/personal care aisles.
 */
export function isVolatileCategory(
  categorySlug: string,
  categoryName?: string | null
): boolean {
  return VOLATILE_CATEGORY_PATTERN.test(
    `${categorySlug} ${categoryName ?? ""}`
  );
}

export function getSyncCachePath(
  workspaceRoot: string = process.cwd()
): string {
  return path.resolve(
    workspaceRoot,
    "data",
    "catalog",
    DEFAULT_LOCATION_SCOPE.region_slug,
    "sync-cache.json"
  );
}

export function createEmptySyncCache(now: Date = new Date()): SyncCacheSnapshot {
  return {
    version: 1,
    region_slug: DEFAULT_LOCATION_SCOPE.region_slug,
    updated_at: now.toISOString(),
    categories: {},
    items: {},
  };
}

export function loadSyncCacheSync(
  workspaceRoot: string = process.cwd()
): SyncCacheSnapshot {
  const cachePath = getSyncCachePath(workspaceRoot);
  if (!fs.existsSync(cachePath)) {
    return createEmptySyncCache();
  }
  try {
    const raw = fs.readFileSync(cachePath, "utf8");
    return SyncCacheSnapshotSchema.parse(JSON.parse(raw));
  } catch {
    return createEmptySyncCache();
  }
}

export async function saveSyncCache(
  cache: SyncCacheSnapshot,
  workspaceRoot: string = process.cwd(),
  now: Date = new Date()
): Promise<string> {
  const cachePath = getSyncCachePath(workspaceRoot);
  await fsp.mkdir(path.dirname(cachePath), { recursive: true });
  const payload: SyncCacheSnapshot = {
    ...cache,
    version: 1,
    region_slug: DEFAULT_LOCATION_SCOPE.region_slug,
    updated_at: now.toISOString(),
  };
  await fsp.writeFile(cachePath, JSON.stringify(payload, null, 2), "utf8");
  return cachePath;
}

export function makeCategoryCacheKey(
  retailer: ScraperRetailer,
  categorySlug: string
): string {
  return `${retailer}:${categorySlug}`;
}

export function makeItemCacheKey(
  retailer: ScraperRetailer,
  externalId: string
): string {
  return `${retailer}:${externalId}`;
}

/**
 * Determines whether a cached category is still fresh enough to skip during
 * a `--mode=delta` run. Volatile/promo aisles refresh every 18h; stable aisles
 * (pantry, cosmetics, household) refresh every 72h.
 */
export function isCategoryCacheFresh(params: {
  cache: SyncCacheSnapshot;
  retailer: ScraperRetailer;
  categorySlug: string;
  categoryName?: string | null;
  now?: Date;
  volatileTtlHours?: number;
  stableTtlHours?: number;
}): boolean {
  const key = makeCategoryCacheKey(params.retailer, params.categorySlug);
  const entry = params.cache.categories[key];
  if (!entry || entry.item_count === 0) {
    return false;
  }

  const nowMs = (params.now ?? new Date()).getTime();
  const fetchedMs = Date.parse(entry.last_fetched_at);
  if (!Number.isFinite(fetchedMs)) {
    return false;
  }

  const volatile =
    entry.is_volatile ||
    isVolatileCategory(params.categorySlug, params.categoryName);
  const ttlHours = volatile
    ? (params.volatileTtlHours ?? DEFAULT_VOLATILE_CATEGORY_TTL_HOURS)
    : (params.stableTtlHours ?? DEFAULT_STABLE_CATEGORY_TTL_HOURS);

  const ageHours = (nowMs - fetchedMs) / 3_600_000;
  return ageHours >= 0 && ageHours < ttlHours;
}

/**
 * Computes a deterministic fingerprint over the crucial pricing & pack fields
 * of a normalized offer so unchanged SKUs can be detected cleanly across runs.
 */
export function computeOfferChecksum(
  offer: Pick<
    NormalizedOffer,
    | "product_name"
    | "active_price_ron"
    | "regular_price_ron"
    | "pack_size_raw"
    | "loyalty_tier"
    | "availability_status"
    | "valid_to"
  >
): string {
  const payload = [
    offer.product_name.trim().toLowerCase(),
    offer.active_price_ron.toFixed(2),
    offer.regular_price_ron !== null ? offer.regular_price_ron.toFixed(2) : "",
    offer.pack_size_raw.trim().toLowerCase(),
    offer.loyalty_tier,
    offer.availability_status,
    offer.valid_to ?? "",
  ].join("|");
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 24);
}

export interface ItemDeltaSummary {
  totalIncoming: number;
  newItems: number;
  changedItems: number;
  unchangedItems: number;
  changedOrNewOffers: NormalizedOffer[];
}

/**
 * Diffs an incoming validated retailer batch against `sync-cache.json` and
 * updates the in-memory cache fingerprints in place.
 */
export function diffAndUpdateItemCache(
  cache: SyncCacheSnapshot,
  offers: NormalizedOffer[],
  now: Date = new Date()
): ItemDeltaSummary {
  const nowIso = now.toISOString();
  let newItems = 0;
  let changedItems = 0;
  let unchangedItems = 0;
  const changedOrNewOffers: NormalizedOffer[] = [];

  for (const offer of offers) {
    const extId = offer.external_id ?? offer.product_name;
    const key = makeItemCacheKey(offer.retailer, extId);
    const checksum = computeOfferChecksum(offer);
    const prev = cache.items[key];

    if (!prev) {
      newItems += 1;
      changedOrNewOffers.push(offer);
      cache.items[key] = {
        retailer: offer.retailer,
        external_id: extId,
        checksum,
        active_price_ron: offer.active_price_ron,
        regular_price_ron: offer.regular_price_ron,
        last_seen_at: nowIso,
        last_changed_at: nowIso,
      };
    } else if (prev.checksum !== checksum) {
      changedItems += 1;
      changedOrNewOffers.push(offer);
      cache.items[key] = {
        retailer: offer.retailer,
        external_id: extId,
        checksum,
        active_price_ron: offer.active_price_ron,
        regular_price_ron: offer.regular_price_ron,
        last_seen_at: nowIso,
        last_changed_at: nowIso,
      };
    } else {
      unchangedItems += 1;
      cache.items[key] = {
        ...prev,
        last_seen_at: nowIso,
      };
    }
  }

  return {
    totalIncoming: offers.length,
    newItems,
    changedItems,
    unchangedItems,
    changedOrNewOffers,
  };
}
