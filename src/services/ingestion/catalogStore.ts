import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { QuarantinedOcrCandidate } from "@/adapters";
import {
  DEFAULT_LOCATION_SCOPE,
  type DataSourceMode,
} from "@/config/location";
import { loadAllPloiestiOffers } from "@/db/fixtures";
import {
  RawOfferSchema,
  type RawOffer,
  type RetailerSlug,
} from "@/domain";
import { classifyOfferToConcept } from "@/services/taxonomy";

const ProcessedFlyerEntrySchema = z.object({
  flyer_id: z.string().min(1),
  retailer_slug: z.string().min(1),
  source_url: z.string().min(1),
  processed_at: z.string().datetime({ offset: true }),
  accepted_count: z.number().int().min(0),
  quarantined_count: z.number().int().min(0),
});

const ProcessedFlyersMapSchema = z.record(
  z.string(),
  ProcessedFlyerEntrySchema
);
export type ProcessedFlyersMap = z.infer<typeof ProcessedFlyersMapSchema>;

export interface QuarantinedRecord extends QuarantinedOcrCandidate {
  flyer_id: string;
  retailer_slug: RetailerSlug;
  quarantined_at: string;
}

export interface CatalogStorePaths {
  catalogDir: string;
  liveOffersPath: string;
  quarantinePath: string;
  processedFlyersPath: string;
}

export function getCatalogStorePaths(
  workspaceRoot: string = process.cwd()
): CatalogStorePaths {
  const catalogDir = path.resolve(
    workspaceRoot,
    "data",
    "catalog",
    DEFAULT_LOCATION_SCOPE.region_slug
  );
  return {
    catalogDir,
    liveOffersPath: path.join(catalogDir, "live-offers.json"),
    quarantinePath: path.join(catalogDir, "quarantine.json"),
    processedFlyersPath: path.join(catalogDir, "processed-flyers.json"),
  };
}

interface CachedLiveCatalogEntry {
  mtimeMs: number;
  size: number;
  offers: RawOffer[];
}

const liveCatalogCache = new Map<string, CachedLiveCatalogEntry>();

export function loadLivePloiestiOffersSync(
  workspaceRoot: string = process.cwd()
): RawOffer[] {
  const { liveOffersPath } = getCatalogStorePaths(workspaceRoot);
  if (!fs.existsSync(liveOffersPath)) {
    liveCatalogCache.delete(liveOffersPath);
    return [];
  }

  const stat = fs.statSync(liveOffersPath);
  const cached = liveCatalogCache.get(liveOffersPath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return cached.offers;
  }

  const raw = fs.readFileSync(liveOffersPath, "utf8");
  const parsed = z.array(RawOfferSchema).parse(JSON.parse(raw));
  const classified = parsed.map((offer) => {
    if (offer.concept_id) return offer;
    const match = classifyOfferToConcept(offer);
    if (!match) return offer;
    return {
      ...offer,
      concept_id: match.concept_id,
      processing_state: match.processing_state,
    };
  });

  liveCatalogCache.set(liveOffersPath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    offers: classified,
  });

  return classified;
}

export async function loadProcessedFlyerHashes(
  workspaceRoot: string = process.cwd()
): Promise<Set<string>> {
  const { processedFlyersPath } = getCatalogStorePaths(workspaceRoot);
  try {
    const raw = await fsp.readFile(processedFlyersPath, "utf8");
    const parsed = ProcessedFlyersMapSchema.parse(JSON.parse(raw));
    return new Set(Object.keys(parsed));
  } catch {
    return new Set();
  }
}

export async function saveLiveCatalogBatch(params: {
  flyerId: string;
  retailerSlug: RetailerSlug;
  documentSha256: string;
  sourceUrl: string;
  accepted: RawOffer[];
  quarantined: QuarantinedOcrCandidate[];
  now?: Date;
  workspaceRoot?: string;
}): Promise<{
  totalLiveOffers: number;
  totalQuarantined: number;
}> {
  const paths = getCatalogStorePaths(params.workspaceRoot);
  await fsp.mkdir(paths.catalogDir, { recursive: true });
  const nowIso = (params.now ?? new Date()).toISOString();

  // 1. Merge live offers by external_id (upsert semantics)
  const existingOffers = loadLivePloiestiOffersSync(params.workspaceRoot);
  const offersById = new Map(
    existingOffers.map((offer) => [offer.external_id, offer])
  );
  for (const offer of params.accepted) {
    offersById.set(offer.external_id, RawOfferSchema.parse(offer));
  }
  const mergedOffers = Array.from(offersById.values());
  await fsp.writeFile(
    paths.liveOffersPath,
    JSON.stringify(mergedOffers, null, 2),
    "utf8"
  );

  // 2. Append quarantined items (deduplicated by flyer_id + candidate_id)
  let existingQuarantine: QuarantinedRecord[] = [];
  try {
    const rawQ = await fsp.readFile(paths.quarantinePath, "utf8");
    existingQuarantine = JSON.parse(rawQ) as QuarantinedRecord[];
  } catch {
    existingQuarantine = [];
  }
  const quarantineByKey = new Map(
    existingQuarantine.map((item) => [
      `${item.flyer_id}:${item.candidate_id}`,
      item,
    ])
  );
  for (const q of params.quarantined) {
    quarantineByKey.set(`${params.flyerId}:${q.candidate_id}`, {
      ...q,
      flyer_id: params.flyerId,
      retailer_slug: params.retailerSlug,
      quarantined_at: nowIso,
    });
  }
  const mergedQuarantine = Array.from(quarantineByKey.values());
  await fsp.writeFile(
    paths.quarantinePath,
    JSON.stringify(mergedQuarantine, null, 2),
    "utf8"
  );

  // 3. Record processed SHA-256 hash
  let processedMap: ProcessedFlyersMap = {};
  try {
    const rawP = await fsp.readFile(paths.processedFlyersPath, "utf8");
    processedMap = ProcessedFlyersMapSchema.parse(JSON.parse(rawP));
  } catch {
    processedMap = {};
  }
  processedMap[params.documentSha256] = {
    flyer_id: params.flyerId,
    retailer_slug: params.retailerSlug,
    source_url: params.sourceUrl,
    processed_at: nowIso,
    accepted_count: params.accepted.length,
    quarantined_count: params.quarantined.length,
  };
  await fsp.writeFile(
    paths.processedFlyersPath,
    JSON.stringify(processedMap, null, 2),
    "utf8"
  );

  return {
    totalLiveOffers: mergedOffers.length,
    totalQuarantined: mergedQuarantine.length,
  };
}

export interface ResolvedCatalogOffers {
  offers: RawOffer[];
  liveOfferCount: number;
  fixtureOfferCount: number;
  dataSourceMode: DataSourceMode;
}

/**
 * Loads Ploiești offers respecting DATA_SOURCE_MODE honestly:
 * - "fixture": fixture offers only
 * - "live": real ingested flyer offers ONLY (never silently falls back to fixtures)
 * - "hybrid": real ingested flyer offers first, supplemented by fixtures for uncovered (retailer, canonical_slug) pairs
 */
export function resolvePloiestiOffersForMode(
  mode: DataSourceMode,
  workspaceRoot: string = process.cwd()
): ResolvedCatalogOffers {
  if (mode === "fixture") {
    const fixtures = loadAllPloiestiOffers();
    return {
      offers: fixtures,
      liveOfferCount: 0,
      fixtureOfferCount: fixtures.length,
      dataSourceMode: "fixture",
    };
  }

  const liveOffers = loadLivePloiestiOffersSync(workspaceRoot);

  if (mode === "live") {
    return {
      offers: liveOffers,
      liveOfferCount: liveOffers.length,
      fixtureOfferCount: 0,
      dataSourceMode: "live",
    };
  }

  // Hybrid mode: prefer live offers over fixture offers for the same retailer+product
  const coveredKeys = new Set(
    liveOffers
      .filter((o) => o.canonical_product_slug !== null)
      .map((o) => `${o.retailer_slug}:${o.canonical_product_slug}`)
  );

  const fixtureFallback = loadAllPloiestiOffers().filter(
    (o) =>
      !o.canonical_product_slug ||
      !coveredKeys.has(`${o.retailer_slug}:${o.canonical_product_slug}`)
  );

  return {
    offers: [...liveOffers, ...fixtureFallback],
    liveOfferCount: liveOffers.length,
    fixtureOfferCount: fixtureFallback.length,
    dataSourceMode: "hybrid",
  };
}
