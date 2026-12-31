import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_LOCATION_SCOPE } from "../src/config/location";
import { prisma } from "../src/db/client";
import {
  getWebScraperAdapters,
  normalizeAndValidateOffers,
  syncNormalizedOffersToLocalCatalog,
  upsertNormalizedOffersToPrisma,
  writeDryRunReport,
  type ScraperRetailer,
  type ScraperRunContext,
  type ScraperSyncMode,
} from "../src/scrapers";
import { loadLivePloiestiOffersSync } from "../src/services/ingestion/catalogStore";
import {
  buildCatalogHealthReport,
  loadRetailerHealthSnapshotSync,
  saveRetailerHealthEntries,
} from "../src/services/ledger";

function loadEnvIfPresent() {
  try {
    process.loadEnvFile?.();
  } catch {
    // Optional .env
  }
}

export interface ScheduledSyncArgs {
  retailers: ScraperRetailer[];
  syncMode: ScraperSyncMode;
  maxRetries: number;
  syncDb: boolean;
  forceReplace: boolean;
  storeLocation: string;
}

export function parseScheduledSyncArgs(argv: string[]): ScheduledSyncArgs {
  let retailerArg = "all";
  let syncMode: ScraperSyncMode = "delta";
  let maxRetries = 2;
  let syncDb = false;
  let forceReplace = false;
  let storeLocation: string = DEFAULT_LOCATION_SCOPE.city;

  for (const arg of argv) {
    if (arg === "--sync-db") {
      syncDb = true;
    } else if (arg === "--force-replace") {
      forceReplace = true;
    } else if (arg.startsWith("--mode=")) {
      const m = arg.slice("--mode=".length).trim().toLowerCase();
      if (m === "full" || m === "delta") {
        syncMode = m;
      } else {
        throw new Error(`Invalid --mode="${m}". Expected delta | full.`);
      }
    } else if (arg.startsWith("--retailer=")) {
      retailerArg = arg.slice("--retailer=".length).trim().toLowerCase();
    } else if (arg.startsWith("--max-retries=")) {
      const parsed = Number.parseInt(arg.slice("--max-retries=".length), 10);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 5) {
        maxRetries = parsed;
      }
    } else if (arg.startsWith("--location=")) {
      storeLocation = arg.slice("--location=".length).trim() || storeLocation;
    }
  }

  let retailers: ScraperRetailer[];
  if (retailerArg === "all") {
    retailers = ["kaufland", "carrefour", "lidl"];
  } else if (
    retailerArg === "kaufland" ||
    retailerArg === "carrefour" ||
    retailerArg === "lidl"
  ) {
    retailers = [retailerArg];
  } else {
    throw new Error(
      `Invalid --retailer="${retailerArg}". Expected kaufland | carrefour | lidl | all.`
    );
  }

  return {
    retailers,
    syncMode,
    maxRetries,
    syncDb,
    forceReplace,
    storeLocation,
  };
}

interface RetailerSyncOutcome {
  retailer: ScraperRetailer;
  syncMode: ScraperSyncMode;
  status: "succeeded" | "held_last_known_good" | "failed";
  attempts: number;
  durationMs: number;
  seen: number;
  valid: number;
  quarantined: number;
  newItems: number;
  changedItems: number;
  unchangedItems: number;
  ledgerAppended: number;
  dbUpserted: number;
  reportPath: string | null;
  warning: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runSingleRetailerSync(
  retailer: ScraperRetailer,
  args: ScheduledSyncArgs
): Promise<RetailerSyncOutcome> {
  const startedAt = Date.now();
  const registry = getWebScraperAdapters();
  const adapter = registry[retailer];

  if (!adapter) {
    return {
      retailer,
      syncMode: args.syncMode,
      status: "failed",
      attempts: 0,
      durationMs: 0,
      seen: 0,
      valid: 0,
      quarantined: 0,
      newItems: 0,
      changedItems: 0,
      unchangedItems: 0,
      ledgerAppended: 0,
      dbUpserted: 0,
      reportPath: null,
      warning: `No web adapter registered for ${retailer}.`,
    };
  }

  // If this retailer has no baseline offers yet, automatically bootstrap with a full sync
  const existingBaselineCount = loadLivePloiestiOffersSync(process.cwd()).filter(
    (o) => o.retailer_slug === retailer
  ).length;
  const effectiveMode: ScraperSyncMode =
    existingBaselineCount === 0 ? "full" : args.syncMode;

  let lastError: string | null = null;
  for (let attempt = 1; attempt <= args.maxRetries + 1; attempt += 1) {
    try {
      const now = new Date();
      const context: ScraperRunContext = {
        storeLocation: args.storeLocation,
        syncMode: effectiveMode,
        now,
        headless: true,
      };

      console.log(
        `\n[${retailer}] Attempt ${attempt}/${args.maxRetries + 1} (${args.storeLocation} | mode=${effectiveMode})...`
      );
      const raw = await adapter.fetchRaw(context);
      const candidates = await adapter.parse(raw, context);
      const validation = normalizeAndValidateOffers(candidates, {
        now,
        defaultStoreLocation: args.storeLocation,
        catalogValidFrom: raw.catalogValidFrom ?? null,
        catalogValidTo: raw.catalogValidTo ?? null,
      });

      const reportPath = await writeDryRunReport({
        retailer,
        storeLocation: args.storeLocation,
        sourceType: raw.sourceType,
        sourceUrl: raw.sourceUrl,
        scrapedAt: raw.scrapedAt,
        blockedByBotProtection: Boolean(raw.blockedByBotProtection),
        adapterWarnings: raw.warnings,
        validation,
      });

      if (validation.valid.length === 0) {
        lastError =
          raw.warnings.join(" | ") ||
          `Adapter returned 0 valid offers for ${retailer}.`;
        console.warn(`  [${retailer}] ${lastError}`);
        if (attempt <= args.maxRetries) {
          const delayMs = 1500 * Math.pow(2, attempt - 1);
          await sleep(delayMs);
          continue;
        }
        break;
      }

      const local = await syncNormalizedOffersToLocalCatalog(
        validation.valid,
        process.cwd(),
        {
          forceReplace: args.forceReplace,
          mergeMode: effectiveMode === "delta" ? "delta_merge" : "replace",
          now,
        }
      );

      let dbUpserted = 0;
      if (args.syncDb && process.env.DATABASE_URL?.trim()) {
        const dbSummary = await upsertNormalizedOffersToPrisma(
          retailer,
          validation.valid,
          {
            storeLocation: args.storeLocation,
            sourceType: raw.sourceType,
          }
        );
        dbUpserted = dbSummary.upserted;
      }

      const held = local.heldRetailers.find((h) => h.retailer === retailer);
      const status = held ? "held_last_known_good" : "succeeded";
      const warning = held?.reason ?? null;
      const cacheNotice = raw.warnings.find((w) =>
        w.startsWith("Smart delta cache")
      );
      if (cacheNotice) {
        console.log(`  [${retailer}] ${cacheNotice}`);
      }

      console.log(
        `  [${retailer}] ${status.toUpperCase()} (${effectiveMode}) | Valid: ${validation.validCount} | New: ${local.deltaSummary.newItems} | Changed: ${local.deltaSummary.changedItems} | Unchanged: ${local.deltaSummary.unchangedItems} | Ledger +${local.ledgerAppended}${dbUpserted > 0 ? ` | DB +${dbUpserted}` : ""}`
      );

      return {
        retailer,
        syncMode: effectiveMode,
        status,
        attempts: attempt,
        durationMs: Date.now() - startedAt,
        seen: validation.totalSeen,
        valid: validation.validCount,
        quarantined: validation.quarantinedCount,
        newItems: local.deltaSummary.newItems,
        changedItems: local.deltaSummary.changedItems,
        unchangedItems: local.deltaSummary.unchangedItems,
        ledgerAppended: local.ledgerAppended,
        dbUpserted,
        reportPath,
        warning,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(
        `  [${retailer}] Attempt ${attempt} error: ${lastError}`
      );
      if (attempt <= args.maxRetries) {
        const delayMs = 1500 * Math.pow(2, attempt - 1);
        await sleep(delayMs);
      }
    }
  }

  // Record outage / last-known-good preservation in retailer-health.json
  const now = new Date();
  const existingOffers = loadLivePloiestiOffersSync(process.cwd()).filter(
    (o) => o.retailer_slug === retailer
  );
  const prevHealth = loadRetailerHealthSnapshotSync(process.cwd())?.retailers[
    retailer
  ];

  await saveRetailerHealthEntries(
    [
      {
        retailer_slug: retailer,
        status: existingOffers.length > 0 ? "held_last_known_good" : "degraded",
        active_offer_count: existingOffers.length,
        last_incoming_count: 0,
        previous_offer_count: existingOffers.length,
        last_attempt_at: now.toISOString(),
        last_success_at: prevHealth?.last_success_at ?? null,
        last_warning:
          lastError ?? `Scheduled sync failed for ${retailer} after retries.`,
      },
    ],
    process.cwd(),
    now
  );

  return {
    retailer,
    syncMode: effectiveMode,
    status: existingOffers.length > 0 ? "held_last_known_good" : "failed",
    attempts: args.maxRetries + 1,
    durationMs: Date.now() - startedAt,
    seen: 0,
    valid: 0,
    quarantined: 0,
    newItems: 0,
    changedItems: 0,
    unchangedItems: 0,
    ledgerAppended: 0,
    dbUpserted: 0,
    reportPath: null,
    warning: lastError ?? `Scheduled sync failed for ${retailer}.`,
  };
}

async function main() {
  loadEnvIfPresent();
  const args = parseScheduledSyncArgs(process.argv.slice(2));
  const startedAt = new Date();

  console.log(
    `=== Scheduled Ploiești Value Centre Sync | Mode: ${args.syncMode.toUpperCase()} | Retailers: ${args.retailers.join(", ")} | Sync DB: ${args.syncDb ? "yes" : "no"} ===`
  );

  const outcomes: RetailerSyncOutcome[] = [];
  for (const retailer of args.retailers) {
    outcomes.push(await runSingleRetailerSync(retailer, args));
  }

  const finishedAt = new Date();
  const health = buildCatalogHealthReport({ now: finishedAt });

  const reportsDir = path.resolve(process.cwd(), "data", "scrape-reports");
  await fs.mkdir(reportsDir, { recursive: true });
  const latestPath = path.join(reportsDir, "scheduled-sync-latest.json");

  const summary = {
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: finishedAt.getTime() - startedAt.getTime(),
    outcomes,
    catalog_health: health,
  };

  await fs.writeFile(latestPath, JSON.stringify(summary, null, 2), "utf8");
  console.log(`\nScheduled sync summary written -> ${latestPath}`);
  console.log(
    `Overall catalog health: ${health.overall_status.toUpperCase()} (${health.total_live_offers} live SKUs, ${health.comparable_concepts_count} cross-store staple concepts)`
  );

  const succeededOrHeld = outcomes.filter((o) => o.status !== "failed").length;
  if (succeededOrHeld === 0) {
    process.exitCode = 1;
  }
}

const isMainModule =
  process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/scheduled-sync.ts") ??
  false;

if (isMainModule) {
  main()
    .catch((err) => {
      console.error("Scheduled sync runner failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      if (process.argv.includes("--sync-db")) {
        await prisma.$disconnect();
      }
    });
}
