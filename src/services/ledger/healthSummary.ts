import { z } from "zod";
import {
  DEFAULT_LOCATION_SCOPE,
  RETAILER_METADATA,
  SUPPORTED_RETAILERS,
  getDataSourceMode,
  type DataSourceMode,
  type SupportedRetailerSlug,
} from "@/config/location";
import type { RawOffer } from "@/domain";
import { loadLivePloiestiOffersSync } from "@/services/ingestion/catalogStore";
import {
  computeDecayedConfidence,
  loadRetailerHealthSnapshotSync,
  type RetailerHealthSnapshot,
} from "./priceLedger";

export const RetailerFreshnessStatusSchema = z.enum([
  "fresh",
  "aging",
  "stale",
  "empty",
]);
export type RetailerFreshnessStatus = z.infer<
  typeof RetailerFreshnessStatusSchema
>;

export const RetailerSyncStatusSchema = z.enum([
  "healthy",
  "held_last_known_good",
  "degraded",
  "never_synced",
]);
export type RetailerSyncStatus = z.infer<typeof RetailerSyncStatusSchema>;

export const RetailerHealthReportSchema = z.object({
  retailer_slug: z.enum(SUPPORTED_RETAILERS),
  retailer_name: z.string().min(1),
  active_offer_count: z.number().int().min(0),
  classified_concept_count: z.number().int().min(0),
  freshness_status: RetailerFreshnessStatusSchema,
  sync_status: RetailerSyncStatusSchema,
  latest_fetched_at: z.string().datetime({ offset: true }).nullable(),
  oldest_fetched_at: z.string().datetime({ offset: true }).nullable(),
  newest_age_hours: z.number().min(0).nullable(),
  oldest_age_hours: z.number().min(0).nullable(),
  average_effective_confidence: z.number().min(0).max(1).nullable(),
  last_attempt_at: z.string().datetime({ offset: true }).nullable(),
  last_success_at: z.string().datetime({ offset: true }).nullable(),
  last_warning: z.string().nullable(),
});
export type RetailerHealthReport = z.infer<typeof RetailerHealthReportSchema>;

export const CatalogHealthReportSchema = z.object({
  region_slug: z.string().min(1),
  city: z.string().min(1),
  county_code: z.string().min(2),
  data_source_mode: z.enum(["fixture", "hybrid", "live"]),
  overall_status: z.enum(["healthy", "degraded", "empty"]),
  total_live_offers: z.number().int().min(0),
  total_unique_concepts: z.number().int().min(0),
  comparable_concepts_count: z.number().int().min(0),
  all_three_chains_concepts_count: z.number().int().min(0),
  generated_at: z.string().datetime({ offset: true }),
  retailers: z.array(RetailerHealthReportSchema),
});
export type CatalogHealthReport = z.infer<typeof CatalogHealthReportSchema>;

export interface BuildCatalogHealthOptions {
  workspaceRoot?: string;
  now?: Date;
  dataSourceMode?: DataSourceMode;
  offers?: RawOffer[];
  healthSnapshot?: RetailerHealthSnapshot | null;
}

function deriveFreshnessStatus(
  activeCount: number,
  newestAgeHours: number | null
): RetailerFreshnessStatus {
  if (activeCount === 0 || newestAgeHours === null) {
    return "empty";
  }
  if (newestAgeHours <= 24) {
    return "fresh";
  }
  if (newestAgeHours <= 72) {
    return "aging";
  }
  return "stale";
}

export function buildCatalogHealthReport(
  options: BuildCatalogHealthOptions = {}
): CatalogHealthReport {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const dataSourceMode = options.dataSourceMode ?? getDataSourceMode();

  const liveOffers =
    options.offers ?? loadLivePloiestiOffersSync(workspaceRoot);
  const healthSnapshot =
    options.healthSnapshot !== undefined
      ? options.healthSnapshot
      : loadRetailerHealthSnapshotSync(workspaceRoot);

  const offersByRetailer = new Map<SupportedRetailerSlug, RawOffer[]>();
  for (const slug of SUPPORTED_RETAILERS) {
    offersByRetailer.set(slug, []);
  }
  for (const offer of liveOffers) {
    const bucket = offersByRetailer.get(offer.retailer_slug);
    if (bucket) {
      bucket.push(offer);
    }
  }

  // Track concept coverage across chains
  const retailersPerConcept = new Map<string, Set<SupportedRetailerSlug>>();
  for (const offer of liveOffers) {
    if (!offer.concept_id) continue;
    const set = retailersPerConcept.get(offer.concept_id) ?? new Set();
    set.add(offer.retailer_slug);
    retailersPerConcept.set(offer.concept_id, set);
  }

  let comparableConceptsCount = 0;
  let allThreeChainsConceptsCount = 0;
  for (const chainSet of retailersPerConcept.values()) {
    if (chainSet.size >= 2) comparableConceptsCount += 1;
    if (chainSet.size >= SUPPORTED_RETAILERS.length) {
      allThreeChainsConceptsCount += 1;
    }
  }

  const retailers: RetailerHealthReport[] = SUPPORTED_RETAILERS.map((slug) => {
    const chainOffers = offersByRetailer.get(slug) ?? [];
    const snapshotEntry = healthSnapshot?.retailers[slug] ?? null;

    const concepts = new Set<string>();
    let latestMs: number | null = null;
    let oldestMs: number | null = null;
    let latestIso: string | null = null;
    let oldestIso: string | null = null;
    let confidenceSum = 0;

    for (const offer of chainOffers) {
      if (offer.concept_id) {
        concepts.add(offer.concept_id);
      }
      const fetchedMs = Date.parse(offer.provenance.fetched_at);
      if (!Number.isNaN(fetchedMs)) {
        if (latestMs === null || fetchedMs > latestMs) {
          latestMs = fetchedMs;
          latestIso = offer.provenance.fetched_at;
        }
        if (oldestMs === null || fetchedMs < oldestMs) {
          oldestMs = fetchedMs;
          oldestIso = offer.provenance.fetched_at;
        }
      }
      const decayed = computeDecayedConfidence(offer, now);
      confidenceSum += decayed.effectiveConfidence;
    }

    const newestAgeHours =
      latestMs !== null
        ? Math.round(Math.max(0, (nowMs - latestMs) / (3600 * 1000)) * 10) / 10
        : null;
    const oldestAgeHours =
      oldestMs !== null
        ? Math.round(Math.max(0, (nowMs - oldestMs) / (3600 * 1000)) * 10) / 10
        : null;

    const freshnessStatus = deriveFreshnessStatus(
      chainOffers.length,
      newestAgeHours
    );

    const syncStatus: RetailerSyncStatus = snapshotEntry
      ? snapshotEntry.status
      : chainOffers.length > 0
        ? "healthy"
        : "never_synced";

    const averageConfidence =
      chainOffers.length > 0
        ? Number((confidenceSum / chainOffers.length).toFixed(3))
        : null;

    return {
      retailer_slug: slug,
      retailer_name: RETAILER_METADATA[slug].name,
      active_offer_count: chainOffers.length,
      classified_concept_count: concepts.size,
      freshness_status: freshnessStatus,
      sync_status: syncStatus,
      latest_fetched_at: latestIso,
      oldest_fetched_at: oldestIso,
      newest_age_hours: newestAgeHours,
      oldest_age_hours: oldestAgeHours,
      average_effective_confidence: averageConfidence,
      last_attempt_at: snapshotEntry?.last_attempt_at ?? latestIso,
      last_success_at: snapshotEntry?.last_success_at ?? latestIso,
      last_warning: snapshotEntry?.last_warning ?? null,
    };
  });

  const totalLiveOffers = liveOffers.length;
  let overallStatus: "healthy" | "degraded" | "empty";
  if (totalLiveOffers === 0) {
    overallStatus = "empty";
  } else if (
    retailers.some(
      (r) =>
        r.freshness_status === "empty" ||
        r.freshness_status === "stale" ||
        r.sync_status === "degraded" ||
        r.sync_status === "held_last_known_good"
    )
  ) {
    overallStatus = "degraded";
  } else {
    overallStatus = "healthy";
  }

  return CatalogHealthReportSchema.parse({
    region_slug: DEFAULT_LOCATION_SCOPE.region_slug,
    city: DEFAULT_LOCATION_SCOPE.city,
    county_code: DEFAULT_LOCATION_SCOPE.county_code,
    data_source_mode: dataSourceMode,
    overall_status: overallStatus,
    total_live_offers: totalLiveOffers,
    total_unique_concepts: retailersPerConcept.size,
    comparable_concepts_count: comparableConceptsCount,
    all_three_chains_concepts_count: allThreeChainsConceptsCount,
    generated_at: now.toISOString(),
    retailers,
  });
}
