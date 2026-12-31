import { DEFAULT_LOCATION_SCOPE } from "../src/config/location";
import { prisma } from "../src/db/client";
import { loadFlyerSourceManifest } from "../src/services/ingestion/flyerDownloader";
import {
  PdfFallbackAdapter,
  normalizeAndValidateOffers,
  syncNormalizedOffersToLocalCatalog,
  upsertNormalizedOffersToPrisma,
  writeDryRunReport,
  type RawOfferCandidateInput,
  type RetailerScraperAdapter,
  type ScraperRetailer,
  type ScraperRunContext,
} from "../src/scrapers";

function loadEnvIfPresent() {
  try {
    process.loadEnvFile?.();
  } catch {
    // Optional .env
  }
}

export interface ParsedCliArgs {
  retailers: ScraperRetailer[];
  dryRun: boolean;
  pdfPath?: string;
  includeFlyerPdf: boolean;
  searchQueries?: string[];
  storeLocation: string;
  validFrom?: string;
  validTo?: string;
  syncLocalCatalog: boolean;
  forceReplace: boolean;
}

export function parseScrapeCliArgs(argv: string[]): ParsedCliArgs {
  let retailerArg = "all";
  let dryRun = false;
  let pdfPath: string | undefined;
  let includeFlyerPdf = false;
  let searchQueries: string[] | undefined;
  let storeLocation: string = DEFAULT_LOCATION_SCOPE.city;
  let validFrom: string | undefined;
  let validTo: string | undefined;
  let syncLocalCatalog = false;
  let forceReplace = false;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--sync-local-catalog") {
      syncLocalCatalog = true;
    } else if (arg === "--force-replace") {
      forceReplace = true;
    } else if (arg === "--include-flyer-pdf") {
      includeFlyerPdf = true;
    } else if (arg.startsWith("--retailer=")) {
      retailerArg = arg.slice("--retailer=".length).trim().toLowerCase();
    } else if (arg.startsWith("--pdf=")) {
      pdfPath = arg.slice("--pdf=".length).trim();
    } else if (arg.startsWith("--query=")) {
      const raw = arg.slice("--query=".length).trim();
      const parts = raw
        .split(",")
        .map((q) => q.trim())
        .filter((q) => q.length > 0);
      if (parts.length > 0) {
        searchQueries = parts;
      }
    } else if (arg.startsWith("--location=")) {
      storeLocation = arg.slice("--location=".length).trim() || storeLocation;
    } else if (arg.startsWith("--valid-from=")) {
      validFrom = arg.slice("--valid-from=".length).trim();
    } else if (arg.startsWith("--valid-to=")) {
      validTo = arg.slice("--valid-to=".length).trim();
    }
  }

  let retailers: ScraperRetailer[];
  if (retailerArg === "all") {
    retailers = ["kaufland", "carrefour", "lidl"];
  } else if (
    retailerArg === "kaufland" ||
    retailerArg === "lidl" ||
    retailerArg === "carrefour"
  ) {
    retailers = [retailerArg];
  } else {
    throw new Error(
      `Invalid --retailer="${retailerArg}". Expected kaufland | lidl | carrefour | all.`
    );
  }

  return {
    retailers,
    dryRun,
    pdfPath,
    includeFlyerPdf,
    searchQueries,
    storeLocation,
    validFrom,
    validTo,
    syncLocalCatalog,
    forceReplace,
  };
}

async function resolveAdapterRegistry(): Promise<
  Partial<Record<ScraperRetailer, RetailerScraperAdapter>>
> {
  // Adapters are wired progressively in Stages 2–5
  const mod = (await import("../src/scrapers")) as Record<string, unknown>;
  const getRegistry = mod.getWebScraperAdapters as
    | (() => Partial<Record<ScraperRetailer, RetailerScraperAdapter>>)
    | undefined;
  return getRegistry ? getRegistry() : {};
}

async function main() {
  loadEnvIfPresent();
  const args = parseScrapeCliArgs(process.argv.slice(2));
  const registry = await resolveAdapterRegistry();

  console.log(
    `=== Web-First Scraper Pipeline | Location: ${args.storeLocation} | Mode: ${args.dryRun ? "DRY-RUN" : "UPSERT"} ===`
  );

  for (const retailer of args.retailers) {
    const adapter = registry[retailer];
    if (!adapter) {
      console.log(
        `  [${retailer}] Adapter not yet registered in this stage — skipping.`
      );
      continue;
    }

    const context: ScraperRunContext = {
      storeLocation: args.storeLocation,
      pdfPath: args.pdfPath,
      searchQueries: args.searchQueries,
      now: new Date(),
      headless: true,
      catalogValidFrom: args.validFrom,
      catalogValidTo: args.validTo,
    };

    console.log(`\n[${retailer}] Fetching offers (${args.pdfPath ? `PDF: ${args.pdfPath}` : "web"})...`);
    const raw = await adapter.fetchRaw(context);

    if (raw.blockedByBotProtection) {
      console.warn(
        `  [${retailer}] Blocked by anti-bot/CAPTCHA gate: ${raw.warnings.join(" | ")}`
      );
    }

    const candidates: RawOfferCandidateInput[] = [
      ...(await adapter.parse(raw, context)),
    ];

    // Optional automatic weekly PDF brochure enrichment for chains with limited web SKUs (Lidl / Kaufland)
    if (args.includeFlyerPdf && !args.pdfPath) {
      try {
        const manifest = await loadFlyerSourceManifest();
        const source = manifest.sources.find(
          (s) => s.retailer_slug === retailer && s.enabled && s.download_url
        );
        if (source?.download_url) {
          console.log(
            `  [${retailer}] Enriching with chunked weekly PDF brochure (${source.download_url})...`
          );
          const pdfAdapter = new PdfFallbackAdapter({
            retailer,
            chunkSizePages: 5,
            concurrency: 3,
            groceryOnly: true,
          });
          const pdfContext: ScraperRunContext = {
            ...context,
            pdfPath: source.download_url,
          };
          const pdfRaw = await pdfAdapter.fetchRaw(pdfContext);
          const pdfCandidates = await pdfAdapter.parse(pdfRaw, pdfContext);
          raw.warnings.push(...pdfRaw.warnings);
          candidates.push(...pdfCandidates);
          console.log(
            `  [${retailer}] PDF enrichment extracted ${pdfCandidates.length} additional grocery & personal care offers.`
          );
        }
      } catch (err) {
        const msg = `PDF enrichment skipped for ${retailer}: ${err instanceof Error ? err.message : String(err)}`;
        raw.warnings.push(msg);
        console.warn(`  [${retailer}] ${msg}`);
      }
    }

    const validation = normalizeAndValidateOffers(candidates, {
      now: context.now,
      defaultStoreLocation: args.storeLocation,
      catalogValidFrom: raw.catalogValidFrom ?? args.validFrom ?? null,
      catalogValidTo: raw.catalogValidTo ?? args.validTo ?? null,
    });

    console.log(
      `  [${retailer}] Seen: ${validation.totalSeen} | Valid: ${validation.validCount} | Quarantined: ${validation.quarantinedCount} | Warnings: ${validation.warningCount}`
    );

    if (args.dryRun) {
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
      console.log(`  [${retailer}] Dry-run report written -> ${reportPath}`);
    } else {
      const dbSummary = await upsertNormalizedOffersToPrisma(
        retailer,
        validation.valid,
        {
          storeLocation: args.storeLocation,
          sourceType: raw.sourceType,
        }
      );
      console.log(
        `  [${retailer}] Prisma upsert complete: ${dbSummary.upserted} upserted (${dbSummary.deduplicatedInBatch} batch duplicates skipped).`
      );
    }

    if (args.syncLocalCatalog && validation.valid.length > 0) {
      const local = await syncNormalizedOffersToLocalCatalog(
        validation.valid,
        process.cwd(),
        { forceReplace: args.forceReplace, now: context.now }
      );
      if (local.heldRetailers.length > 0) {
        for (const held of local.heldRetailers) {
          console.warn(`  [${retailer}] ANOMALY GUARD: ${held.reason}`);
        }
      } else {
        console.log(
          `  [${retailer}] Local live catalog updated (${local.written} synced, ${local.totalLiveOffers} total, +${local.ledgerAppended} price-ledger entries).`
        );
      }
    }
  }
}

const isMainModule =
  process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/scrape-offers.ts") ??
  false;

if (isMainModule) {
  main()
    .catch((err) => {
      console.error("Scrape pipeline failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      if (!process.argv.includes("--dry-run")) {
        await prisma.$disconnect();
      }
    });
}
