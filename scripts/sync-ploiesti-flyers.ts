import { Prisma } from "@prisma/client";
import { ingestFlyerOcrBatch } from "../src/adapters";
import { DEFAULT_LOCATION_SCOPE } from "../src/config/location";
import { prisma } from "../src/db/client";
import { loadPloiestiCanonicalProducts } from "../src/db/fixtures";
import type { RawOffer, RetailerSlug } from "../src/domain";
import {
  GeminiFlyerOcrIngestor,
  collectPloiestiFlyers,
  enrichOfferWithCanonicalSlug,
  loadProcessedFlyerHashes,
  saveLiveCatalogBatch,
} from "../src/services/ingestion";

function loadEnvIfPresent() {
  try {
    process.loadEnvFile?.();
  } catch {
    // .env is optional when variables are provided by the shell
  }
}

async function persistAcceptedOffersToPrisma(
  retailerSlug: RetailerSlug,
  offers: RawOffer[]
) {
  if (offers.length === 0) return;

  const region = await prisma.region.findUnique({
    where: { slug: DEFAULT_LOCATION_SCOPE.region_slug },
  });
  const retailer = await prisma.retailer.findUnique({
    where: { slug: retailerSlug },
  });

  if (!region || !retailer) {
    throw new Error(
      `Region (${DEFAULT_LOCATION_SCOPE.region_slug}) or retailer (${retailerSlug}) not seeded in Postgres. Run "npm.cmd run db:seed" first.`
    );
  }

  const canonicalProducts = await prisma.canonicalProduct.findMany({
    select: { id: true, slug: true },
  });
  const productIdBySlug = new Map(canonicalProducts.map((p) => [p.slug, p.id]));

  const run = await prisma.ingestionRun.create({
    data: {
      retailerId: retailer.id,
      regionId: region.id,
      sourceType: "flyer_ocr",
      status: "running",
      offersSeen: offers.length,
    },
  });

  await prisma.$transaction(async (tx) => {
    const externalIds = offers.map((o) => o.external_id);
    await tx.offer.deleteMany({
      where: {
        regionId: region.id,
        retailerId: retailer.id,
        externalProductId: { in: externalIds },
      },
    });

    await tx.offer.createMany({
      data: offers.map((offer) => ({
        retailerId: retailer.id,
        regionId: region.id,
        storeBranchId: offer.store_branch_id,
        canonicalProductId: offer.canonical_product_slug
          ? (productIdBySlug.get(offer.canonical_product_slug) ?? null)
          : null,
        ingestionRunId: run.id,
        externalProductId: offer.external_id,
        rawTitle: offer.raw_title,
        rawBrand: offer.raw_brand,
        pricingMode: offer.pricing_mode,
        packSizeValue: new Prisma.Decimal(offer.pack_size_value),
        packSizeUnit: offer.pack_size_unit,
        currency: offer.currency,
        regularPriceRon: new Prisma.Decimal(offer.regular_price_ron),
        promoPriceRon:
          offer.promo_price_ron !== null
            ? new Prisma.Decimal(offer.promo_price_ron)
            : null,
        effectivePriceRon: new Prisma.Decimal(offer.effective_price_ron),
        normalizedUnitPriceRon:
          offer.normalized_unit_price_ron !== null
            ? new Prisma.Decimal(offer.normalized_unit_price_ron)
            : null,
        normalizedUnit: offer.normalized_unit,
        promoType: offer.provenance.promo_type,
        loyaltyRequired: offer.loyalty_required,
        loyaltyProgram: offer.loyalty_program,
        minQuantity: offer.min_quantity,
        bundleRule: offer.bundle_rule,
        inStockStatus: offer.in_stock_status,
        storeScope: offer.provenance.store_scope,
        sourceType: offer.provenance.source_type,
        sourceUrl: offer.provenance.source_url,
        fetchedAt: new Date(offer.provenance.fetched_at),
        validFrom: new Date(offer.provenance.valid_from),
        validTo: new Date(offer.provenance.valid_to),
        lastVerifiedAt: offer.provenance.last_verified_at
          ? new Date(offer.provenance.last_verified_at)
          : null,
        verificationStatus: offer.provenance.verification_status,
        confidenceScore: new Prisma.Decimal(offer.provenance.confidence_score),
        isActive: true,
      })),
    });

    await tx.ingestionRun.update({
      where: { id: run.id },
      data: {
        status: "succeeded",
        offersUpserted: offers.length,
        finishedAt: new Date(),
      },
    });
  });
}

async function main() {
  loadEnvIfPresent();
  const persistDb = process.argv.includes("--persist-db");
  const dryRun = process.argv.includes("--dry-run");

  console.log("=== Ploiești (RO-PH) Automatic Flyer Sync ===");

  const processedHashes = await loadProcessedFlyerHashes();
  const { documents, skipped } = await collectPloiestiFlyers({
    alreadyProcessedHashes: processedHashes,
  });

  if (skipped.length > 0) {
    console.log(`\nSkipped / Notices (${skipped.length}):`);
    for (const notice of skipped) {
      console.log(
        `  - [${notice.retailerSlug}] (${notice.status}) ${notice.reason}`
      );
    }
  }

  if (documents.length === 0) {
    console.log(
      "\nNo new Ploiești flyer PDFs/images found. Add direct PDF URLs to data/flyer-sources.ro-ph-ploiesti.json or drop downloaded flyers into data/flyers/ro-ph-ploiesti/<chain>/ and re-run."
    );
    return;
  }

  if (dryRun) {
    console.log(
      `\n[DRY RUN] Found ${documents.length} new flyer document(s) ready for Gemini OCR:`
    );
    for (const doc of documents) {
      console.log(
        `  - [${doc.retailerSlug}] ${doc.fileName} (${doc.mimeType}, ${(doc.bytes.length / 1024).toFixed(1)} KB, sha256=${doc.sha256.slice(0, 12)})`
      );
    }
    return;
  }

  const canonicalProducts = loadPloiestiCanonicalProducts();
  let totalAccepted = 0;
  let totalQuarantined = 0;

  for (const doc of documents) {
    console.log(
      `\nExtracting [${doc.retailerSlug}] ${doc.fileName} (${doc.mimeType}) via Gemini OCR...`
    );

    const ingestor = new GeminiFlyerOcrIngestor({
      storeScope: doc.storeScope,
      storeBranchIds: doc.storeBranchIds,
      validFrom: doc.validFrom,
      validTo: doc.validTo,
      defaultValidityDays: doc.defaultValidityDays,
    });

    const ocrBatch = await ingestor.extractFromDocument({
      retailerSlug: doc.retailerSlug,
      location: DEFAULT_LOCATION_SCOPE,
      sourceUrl: doc.sourceUrl,
      documentBytes: doc.bytes,
      mimeType: doc.mimeType,
    });

    const outcome = ingestFlyerOcrBatch(ocrBatch);
    const enrichedAccepted = outcome.accepted.map((offer) =>
      enrichOfferWithCanonicalSlug(offer, canonicalProducts)
    );

    const saved = await saveLiveCatalogBatch({
      flyerId: outcome.flyer_id,
      retailerSlug: doc.retailerSlug,
      documentSha256: doc.sha256,
      sourceUrl: doc.sourceUrl,
      accepted: enrichedAccepted,
      quarantined: outcome.quarantined,
    });

    if (persistDb) {
      await persistAcceptedOffersToPrisma(doc.retailerSlug, enrichedAccepted);
    }

    totalAccepted += enrichedAccepted.length;
    totalQuarantined += outcome.quarantined.length;

    const matchedCanonical = enrichedAccepted.filter(
      (o) => o.canonical_product_slug !== null
    ).length;

    console.log(
      `  -> Accepted: ${enrichedAccepted.length} (${matchedCanonical} matched canonical products) | Quarantined: ${outcome.quarantined.length} | Catalog total: ${saved.totalLiveOffers}`
    );
  }

  console.log(
    `\nSync complete: ${totalAccepted} accepted live flyer offers, ${totalQuarantined} quarantined for review.`
  );
  if (totalQuarantined > 0) {
    console.log(
      "Review quarantined tiles in data/catalog/ro-ph-ploiesti/quarantine.json."
    );
  }
}

main()
  .catch((error) => {
    console.error("Flyer sync failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (process.argv.includes("--persist-db")) {
      await prisma.$disconnect();
    }
  });
