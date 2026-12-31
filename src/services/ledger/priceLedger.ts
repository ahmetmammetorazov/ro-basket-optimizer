import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import type { RawOffer, RetailerSlug, SourceType } from "@/domain";

export const DEFAULT_MAX_DROP_RATIO = 0.35;

export const PriceObservationRecordSchema = z.object({
  retailer_slug: z.enum(["lidl", "kaufland", "carrefour"]),
  region_slug: z.string().min(1),
  store_branch_id: z.string().nullable().default(null),
  external_id: z.string().min(1),
  concept_id: z.string().nullable().default(null),
  raw_title: z.string().min(1),
  regular_price_ron: z.number().positive(),
  promo_price_ron: z.number().positive().nullable().default(null),
  effective_price_ron: z.number().positive(),
  normalized_unit_price_ron: z.number().positive().nullable().default(null),
  normalized_unit: z.enum(["kg", "l", "buc"]).nullable().default(null),
  loyalty_required: z.boolean().default(false),
  source_type: z.string().min(1),
  confidence_score: z.number().min(0).max(1),
  observed_at: z.string().datetime({ offset: true }),
});
export type PriceObservationRecord = z.infer<
  typeof PriceObservationRecordSchema
>;

export const RetailerHealthEntrySchema = z.object({
  retailer_slug: z.enum(["lidl", "kaufland", "carrefour"]),
  status: z.enum(["healthy", "held_last_known_good", "degraded"]),
  active_offer_count: z.number().int().min(0),
  last_incoming_count: z.number().int().min(0),
  previous_offer_count: z.number().int().min(0),
  last_attempt_at: z.string().datetime({ offset: true }),
  last_success_at: z.string().datetime({ offset: true }).nullable(),
  last_warning: z.string().nullable().default(null),
});
export type RetailerHealthEntry = z.infer<typeof RetailerHealthEntrySchema>;

export const RetailerHealthSnapshotSchema = z.object({
  region_slug: z.string().min(1),
  updated_at: z.string().datetime({ offset: true }),
  retailers: z.record(z.string(), RetailerHealthEntrySchema),
});
export type RetailerHealthSnapshot = z.infer<
  typeof RetailerHealthSnapshotSchema
>;

export interface LedgerPaths {
  catalogDir: string;
  priceLedgerPath: string;
  retailerHealthPath: string;
}

export function getLedgerPaths(
  workspaceRoot: string = process.cwd()
): LedgerPaths {
  const catalogDir = path.resolve(
    workspaceRoot,
    "data",
    "catalog",
    DEFAULT_LOCATION_SCOPE.region_slug
  );
  return {
    catalogDir,
    priceLedgerPath: path.join(catalogDir, "price-ledger.jsonl"),
    retailerHealthPath: path.join(catalogDir, "retailer-health.json"),
  };
}

export interface RetailerSyncGuardDecision {
  retailer: RetailerSlug;
  allowed: boolean;
  heldLastKnownGood: boolean;
  previousCount: number;
  incomingCount: number;
  dropRatio: number;
  reason: string | null;
}

/**
 * Last-Known-Good Anomaly Guard: prevents a partial/outage scrape (e.g. Carrefour
 * HTTP 502 maintenance or Lidl 401 hiccup) from overwriting a healthy catalog snapshot.
 */
export function evaluateRetailerSyncGuard(params: {
  retailer: RetailerSlug;
  previousCount: number;
  incomingCount: number;
  maxDropRatio?: number;
  forceReplace?: boolean;
}): RetailerSyncGuardDecision {
  const maxDropRatio = params.maxDropRatio ?? DEFAULT_MAX_DROP_RATIO;

  if (params.incomingCount === 0) {
    return {
      retailer: params.retailer,
      allowed: false,
      heldLastKnownGood: params.previousCount > 0,
      previousCount: params.previousCount,
      incomingCount: 0,
      dropRatio: params.previousCount > 0 ? 1 : 0,
      reason:
        params.previousCount > 0
          ? `Incoming batch for ${params.retailer} has 0 offers (previous healthy snapshot had ${params.previousCount}); holding last-known-good catalog.`
          : `Incoming batch for ${params.retailer} has 0 offers.`,
    };
  }

  // Bootstrap case: no previous baseline yet -> always accept
  if (params.previousCount === 0) {
    return {
      retailer: params.retailer,
      allowed: true,
      heldLastKnownGood: false,
      previousCount: 0,
      incomingCount: params.incomingCount,
      dropRatio: 0,
      reason: null,
    };
  }

  const dropRatio =
    params.incomingCount < params.previousCount
      ? (params.previousCount - params.incomingCount) / params.previousCount
      : 0;

  // Guard triggers only when previous snapshot was meaningful (>= 10 offers) and drop exceeds threshold
  if (
    !params.forceReplace &&
    params.previousCount >= 10 &&
    dropRatio > maxDropRatio
  ) {
    const pct = Math.round(dropRatio * 100);
    return {
      retailer: params.retailer,
      allowed: false,
      heldLastKnownGood: true,
      previousCount: params.previousCount,
      incomingCount: params.incomingCount,
      dropRatio: Number(dropRatio.toFixed(4)),
      reason: `${params.retailer} valid offer count dropped by ${pct}% (${params.previousCount} -> ${params.incomingCount}, threshold >${Math.round(maxDropRatio * 100)}%). Held last-known-good snapshot; pass --force-replace to override intentionally.`,
    };
  }

  return {
    retailer: params.retailer,
    allowed: true,
    heldLastKnownGood: false,
    previousCount: params.previousCount,
    incomingCount: params.incomingCount,
    dropRatio: Number(dropRatio.toFixed(4)),
    reason: null,
  };
}

const SOURCE_BASE_CONFIDENCE: Record<SourceType, number> = {
  receipt_verified: 0.99,
  official_feed: 0.98,
  web_catalog: 0.96,
  flyer_ocr: 0.92,
  fixture: 0.7,
};

/**
 * Computes an honest freshness-decayed confidence score based on provenance
 * source tier, observation age, and flyer expiry window.
 */
export function computeDecayedConfidence(
  offer: Pick<RawOffer, "provenance">,
  now: Date = new Date()
): {
  effectiveConfidence: number;
  ageHours: number;
  isExpired: boolean;
  freshnessTier: "fresh" | "aging" | "stale" | "expired";
} {
  const base = Math.min(
    offer.provenance.confidence_score,
    SOURCE_BASE_CONFIDENCE[offer.provenance.source_type] ?? 0.85
  );

  const nowMs = now.getTime();
  const observedMs = Date.parse(
    offer.provenance.last_verified_at ?? offer.provenance.fetched_at
  );
  const validToMs = Date.parse(offer.provenance.valid_to);

  const ageHours = Number.isFinite(observedMs)
    ? Math.max(0, (nowMs - observedMs) / 3_600_000)
    : 0;
  const isExpired = Number.isFinite(validToMs) && nowMs > validToMs;

  let decayFactor = 1.0;
  let freshnessTier: "fresh" | "aging" | "stale" | "expired" = "fresh";

  if (isExpired) {
    decayFactor = 0.5;
    freshnessTier = "expired";
  } else if (ageHours <= 24) {
    decayFactor = 1.0;
    freshnessTier = "fresh";
  } else if (ageHours <= 72) {
    decayFactor = 0.95;
    freshnessTier = "aging";
  } else if (ageHours <= 168) {
    decayFactor = 0.85;
    freshnessTier = "stale";
  } else {
    decayFactor = 0.7;
    freshnessTier = "stale";
  }

  const effectiveConfidence = Math.max(
    0.35,
    Math.min(0.99, Number((base * decayFactor).toFixed(3)))
  );

  return {
    effectiveConfidence,
    ageHours: Math.round(ageHours * 10) / 10,
    isExpired,
    freshnessTier,
  };
}

export function loadRetailerHealthSnapshotSync(
  workspaceRoot: string = process.cwd()
): RetailerHealthSnapshot | null {
  const { retailerHealthPath } = getLedgerPaths(workspaceRoot);
  if (!fs.existsSync(retailerHealthPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(retailerHealthPath, "utf8");
    return RetailerHealthSnapshotSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function saveRetailerHealthEntries(
  entries: RetailerHealthEntry[],
  workspaceRoot: string = process.cwd(),
  now: Date = new Date()
): Promise<RetailerHealthSnapshot> {
  const paths = getLedgerPaths(workspaceRoot);
  await fsp.mkdir(paths.catalogDir, { recursive: true });

  const existing = loadRetailerHealthSnapshotSync(workspaceRoot);
  const retailers: Record<string, RetailerHealthEntry> = {
    ...(existing?.retailers ?? {}),
  };

  for (const entry of entries) {
    retailers[entry.retailer_slug] = RetailerHealthEntrySchema.parse(entry);
  }

  const snapshot: RetailerHealthSnapshot = {
    region_slug: DEFAULT_LOCATION_SCOPE.region_slug,
    updated_at: now.toISOString(),
    retailers,
  };

  await fsp.writeFile(
    paths.retailerHealthPath,
    JSON.stringify(snapshot, null, 2),
    "utf8"
  );

  return snapshot;
}

/**
 * Loads the latest observed price per external_id from `price-ledger.jsonl`
 * so repeated scrapes with identical prices do not bloat the append-only log.
 */
async function loadLatestPriceSignatureByExternalId(
  ledgerPath: string
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const content = await fsp.readFile(ledgerPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as Partial<PriceObservationRecord>;
        if (
          rec.retailer_slug &&
          rec.external_id &&
          typeof rec.effective_price_ron === "number" &&
          typeof rec.regular_price_ron === "number"
        ) {
          map.set(
            `${rec.retailer_slug}:${rec.external_id}`,
            `${rec.effective_price_ron.toFixed(2)}|${rec.regular_price_ron.toFixed(2)}|${rec.promo_price_ron?.toFixed(2) ?? ""}`
          );
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    // Ledger does not exist yet
  }
  return map;
}

/**
 * Appends immutable price-change observations to `price-ledger.jsonl`.
 * Records every newly seen product AND every subsequent price change, while
 * skipping unchanged observations to keep the ledger compact.
 */
export async function appendPriceObservations(
  offers: RawOffer[],
  options: {
    workspaceRoot?: string;
    observedAt?: Date;
  } = {}
): Promise<{ appended: number; unchangedSkipped: number }> {
  if (offers.length === 0) {
    return { appended: 0, unchangedSkipped: 0 };
  }

  const paths = getLedgerPaths(options.workspaceRoot);
  await fsp.mkdir(paths.catalogDir, { recursive: true });

  const latestByKey = await loadLatestPriceSignatureByExternalId(
    paths.priceLedgerPath
  );
  const observedAtIso = (options.observedAt ?? new Date()).toISOString();

  const linesToAppend: string[] = [];
  let unchangedSkipped = 0;

  for (const offer of offers) {
    const key = `${offer.retailer_slug}:${offer.external_id}`;
    const sig = `${offer.effective_price_ron.toFixed(2)}|${offer.regular_price_ron.toFixed(2)}|${offer.promo_price_ron?.toFixed(2) ?? ""}`;

    if (latestByKey.get(key) === sig) {
      unchangedSkipped += 1;
      continue;
    }

    const record = PriceObservationRecordSchema.parse({
      retailer_slug: offer.retailer_slug,
      region_slug: DEFAULT_LOCATION_SCOPE.region_slug,
      store_branch_id: offer.store_branch_id,
      external_id: offer.external_id,
      concept_id: offer.concept_id ?? null,
      raw_title: offer.raw_title,
      regular_price_ron: offer.regular_price_ron,
      promo_price_ron: offer.promo_price_ron,
      effective_price_ron: offer.effective_price_ron,
      normalized_unit_price_ron: offer.normalized_unit_price_ron,
      normalized_unit: offer.normalized_unit,
      loyalty_required: offer.loyalty_required,
      source_type: offer.provenance.source_type,
      confidence_score: offer.provenance.confidence_score,
      observed_at: observedAtIso,
    });

    latestByKey.set(key, sig);
    linesToAppend.push(JSON.stringify(record));
  }

  if (linesToAppend.length > 0) {
    await fsp.appendFile(
      paths.priceLedgerPath,
      `${linesToAppend.join("\n")}\n`,
      "utf8"
    );
  }

  return {
    appended: linesToAppend.length,
    unchangedSkipped,
  };
}

/**
 * Reads price history entries for a given concept_id or external_id from the local ledger.
 */
export async function readPriceHistory(
  filter: { conceptId?: string; externalId?: string; retailerSlug?: RetailerSlug },
  workspaceRoot: string = process.cwd()
): Promise<PriceObservationRecord[]> {
  const { priceLedgerPath } = getLedgerPaths(workspaceRoot);
  try {
    const content = await fsp.readFile(priceLedgerPath, "utf8");
    const results: PriceObservationRecord[] = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = PriceObservationRecordSchema.parse(JSON.parse(trimmed));
        if (filter.conceptId && parsed.concept_id !== filter.conceptId) continue;
        if (filter.externalId && parsed.external_id !== filter.externalId) continue;
        if (filter.retailerSlug && parsed.retailer_slug !== filter.retailerSlug) continue;
        results.push(parsed);
      } catch {
        // ignore invalid line
      }
    }
    return results;
  } catch {
    return [];
  }
}
