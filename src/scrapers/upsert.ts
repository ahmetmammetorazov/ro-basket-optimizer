import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Prisma } from "@prisma/client";
import {
  DEFAULT_LOCATION_SCOPE,
  RETAILER_METADATA,
} from "@/config/location";
import { prisma } from "@/db/client";
import { loadPloiestiCanonicalProducts } from "@/db/fixtures";
import {
  RawOfferSchema,
  type CanonicalProduct,
  type MeasurementUnit,
  type NormalizedUnit,
  type PromoType,
  type RawOffer,
  type SourceType,
} from "@/domain";
import {
  enrichOfferWithCanonicalSlug,
  getCatalogStorePaths,
  loadLivePloiestiOffersSync,
} from "@/services/ingestion";
import {
  appendPriceObservations,
  evaluateRetailerSyncGuard,
  loadRetailerHealthSnapshotSync,
  saveRetailerHealthEntries,
  type RetailerHealthEntry,
  type RetailerSyncGuardDecision,
} from "@/services/ledger";
import { classifyOfferToConcept } from "@/services/taxonomy";
import { computeOfferDedupeKey, parsePackSize } from "./normalizer";
import {
  diffAndUpdateItemCache,
  loadSyncCacheSync,
  saveSyncCache,
  type ItemDeltaSummary,
} from "./smartCache";
import type {
  LoyaltyTier,
  NormalizedOffer,
  ScraperRetailer,
  ScraperSourceType,
  UnitBasis,
} from "./types";
import type { ValidationReport } from "./validator";

function mapLoyaltyTierToProgram(
  tier: LoyaltyTier,
  retailer: ScraperRetailer
): { required: boolean; program: string | null; promoType: PromoType } {
  switch (tier) {
    case "lidl_plus":
      return {
        required: true,
        program: RETAILER_METADATA.lidl.loyaltyProgram,
        promoType: "loyalty_card",
      };
    case "kaufland_card":
      return {
        required: true,
        program: RETAILER_METADATA.kaufland.loyaltyProgram,
        promoType: "loyalty_card",
      };
    case "carrefour_app":
      return {
        required: true,
        program: RETAILER_METADATA.carrefour.loyaltyProgram,
        promoType: "loyalty_card",
      };
    case "coupon":
      return {
        required: true,
        program: `${RETAILER_METADATA[retailer].name} Coupon`,
        promoType: "loyalty_card",
      };
    case "bundle":
      return {
        required: false,
        program: null,
        promoType: "multi_buy",
      };
    case "standard":
      return {
        required: false,
        program: null,
        promoType: "flyer_discount",
      };
  }
}

function mapSourceTypeToDomain(sourceType: ScraperSourceType): SourceType {
  switch (sourceType) {
    case "web_api":
    case "web_dom":
      return "web_catalog";
    case "pdf_ocr_fallback":
      return "flyer_ocr";
  }
}

function mapUnitBasisToPrismaEnum(
  basis: UnitBasis
): "piece" | "kg" | "g100" | "l" | "ml100" | "set" {
  if (basis === "100g") return "g100";
  if (basis === "100ml") return "ml100";
  return basis;
}

function mapPackForDomainOffer(offer: NormalizedOffer): {
  pricingMode: "fixed_pack" | "per_kg_variable";
  packSizeValue: number;
  packSizeUnit: MeasurementUnit;
  normalizedUnit: NormalizedUnit;
} {
  const parsed = parsePackSize(offer.pack_size_raw || offer.product_name);
  const isVariableWeight =
    /(?:^|\s)(?:per|\/)\s*kg\b/i.test(offer.pack_size_raw) ||
    /(?:^|\s)(?:per|\/)\s*100\s*g\b/i.test(offer.pack_size_raw);

  if (parsed.baseUnit === "kg" && parsed.totalBaseQuantity && parsed.totalBaseQuantity > 0.0005) {
    if (isVariableWeight) {
      return {
        pricingMode: "per_kg_variable",
        packSizeValue: parsed.totalBaseQuantity,
        packSizeUnit: "kg",
        normalizedUnit: "kg",
      };
    }
    if (parsed.totalBaseQuantity < 1) {
      return {
        pricingMode: "fixed_pack",
        packSizeValue: Math.max(1, Math.round(parsed.totalBaseQuantity * 1000)),
        packSizeUnit: "g",
        normalizedUnit: "kg",
      };
    }
    return {
      pricingMode: "fixed_pack",
      packSizeValue: parsed.totalBaseQuantity,
      packSizeUnit: "kg",
      normalizedUnit: "kg",
    };
  }

  if (parsed.baseUnit === "l" && parsed.totalBaseQuantity && parsed.totalBaseQuantity > 0.0005) {
    if (parsed.totalBaseQuantity < 1) {
      return {
        pricingMode: "fixed_pack",
        packSizeValue: Math.max(1, Math.round(parsed.totalBaseQuantity * 1000)),
        packSizeUnit: "ml",
        normalizedUnit: "l",
      };
    }
    return {
      pricingMode: "fixed_pack",
      packSizeValue: parsed.totalBaseQuantity,
      packSizeUnit: "l",
      normalizedUnit: "l",
    };
  }

  return {
    pricingMode: "fixed_pack",
    packSizeValue: Math.max(1, parsed.totalBaseQuantity ?? 1),
    packSizeUnit: "buc",
    normalizedUnit: "buc",
  };
}

/**
 * Bridges a canonical NormalizedOffer into the domain RawOffer contract used by
 * the existing basket optimizer and Next.js workbench.
 */
export function normalizedOfferToRawOffer(
  offer: NormalizedOffer,
  canonicalProducts: CanonicalProduct[] = []
): RawOffer {
  const { dedupeKey } = computeOfferDedupeKey(offer);
  const loyalty = mapLoyaltyTierToProgram(offer.loyalty_tier, offer.retailer);
  const pack = mapPackForDomainOffer(offer);

  const regularPriceRon = offer.regular_price_ron ?? offer.active_price_ron;
  const hasDiscount =
    offer.regular_price_ron !== null &&
    Math.round(offer.active_price_ron * 100) <
      Math.round(offer.regular_price_ron * 100);
  const promoPriceRon =
    hasDiscount || loyalty.required ? offer.active_price_ron : null;
  const promoType: PromoType =
    promoPriceRon !== null ? loyalty.promoType : "none";

  const scrapedDate = new Date(offer.scraped_at);
  const validFromIso = offer.valid_from
    ? `${offer.valid_from}T00:00:00+02:00`
    : `${offer.scraped_at.slice(0, 10)}T00:00:00+02:00`;
  const validToIso = offer.valid_to
    ? `${offer.valid_to}T23:59:59+02:00`
    : new Date(scrapedDate.getTime() + 7 * 86_400_000).toISOString();

  const normalizedUnitPrice =
    offer.unit_price_ron ??
    Number(
      (
        offer.active_price_ron /
        (pack.packSizeUnit === "g" || pack.packSizeUnit === "ml"
          ? pack.packSizeValue / 1000
          : pack.packSizeValue)
      ).toFixed(4)
    );

  const conceptClassification = classifyOfferToConcept({
    raw_title: offer.product_name,
    raw_brand: offer.brand,
    category_hint: offer.category,
    pack_size_unit: pack.packSizeUnit,
    normalized_unit: pack.normalizedUnit,
  });

  const rawOffer = RawOfferSchema.parse({
    external_id: offer.external_id ?? `${offer.retailer}-${dedupeKey.slice(0, 16)}`,
    retailer_slug: offer.retailer,
    store_branch_id: null,
    raw_title: offer.product_name,
    raw_brand: offer.brand,
    category_hint: offer.category,
    canonical_product_slug: null,
    concept_id: conceptClassification?.concept_id ?? null,
    processing_state: conceptClassification?.processing_state ?? null,
    pricing_mode: pack.pricingMode,
    pack_size_value: pack.packSizeValue,
    pack_size_unit: pack.packSizeUnit,
    currency: "RON",
    regular_price_ron: regularPriceRon,
    promo_price_ron: promoPriceRon,
    effective_price_ron: offer.active_price_ron,
    normalized_unit_price_ron: normalizedUnitPrice,
    normalized_unit: pack.normalizedUnit,
    loyalty_required: loyalty.required,
    loyalty_program: loyalty.program,
    min_quantity: 1,
    bundle_rule: offer.loyalty_tier === "bundle" ? offer.pack_size_raw || "Bundle" : null,
    in_stock_status:
      offer.availability_status === "available"
        ? "in_stock"
        : offer.availability_status === "limited_stock"
          ? "low_stock"
          : "out_of_stock",
    provenance: {
      city: offer.store_location,
      county: DEFAULT_LOCATION_SCOPE.county,
      county_code: DEFAULT_LOCATION_SCOPE.county_code,
      store_scope: "ploiesti_city_flyer",
      source_type: mapSourceTypeToDomain(offer.source_type),
      source_url: offer.source_url,
      fetched_at: offer.scraped_at,
      valid_from: validFromIso,
      valid_to: validToIso,
      last_verified_at: null,
      verification_status:
        offer.source_type === "pdf_ocr_fallback" ? "flyer_matched" : "unverified",
      promo_type: promoType,
      confidence_score: offer.source_type === "pdf_ocr_fallback" ? 0.9 : 0.96,
    },
  });

  return canonicalProducts.length > 0
    ? enrichOfferWithCanonicalSlug(rawOffer, canonicalProducts)
    : rawOffer;
}

export interface UpsertSummary {
  retailer: ScraperRetailer;
  seen: number;
  upserted: number;
  deduplicatedInBatch: number;
}

/**
 * Idempotent Prisma upsert keyed on `dedupeKey` = SHA-256 of
 * (retailer, normalized_product_key, active_price_ron, valid_from, valid_to).
 * Repeated scheduled runs update timestamps/metadata without duplicating rows.
 */
export async function upsertNormalizedOffersToPrisma(
  retailer: ScraperRetailer,
  offers: NormalizedOffer[],
  options: {
    storeLocation?: string;
    sourceType?: ScraperSourceType;
  } = {}
): Promise<UpsertSummary> {
  if (offers.length === 0) {
    return { retailer, seen: 0, upserted: 0, deduplicatedInBatch: 0 };
  }

  const cityName = options.storeLocation ?? DEFAULT_LOCATION_SCOPE.city;
  const sourceType = options.sourceType ?? offers[0]!.source_type;

  // Deduplicate within the incoming batch first
  const uniqueByDedupe = new Map<
    string,
    { offer: NormalizedOffer; normalizedProductKey: string; dedupeKey: string }
  >();
  for (const offer of offers) {
    const keys = computeOfferDedupeKey(offer);
    uniqueByDedupe.set(keys.dedupeKey, { offer, ...keys });
  }

  const region = await prisma.region.upsert({
    where: { slug: DEFAULT_LOCATION_SCOPE.region_slug },
    update: {},
    create: {
      slug: DEFAULT_LOCATION_SCOPE.region_slug,
      countryCode: DEFAULT_LOCATION_SCOPE.country_code,
      countyCode: DEFAULT_LOCATION_SCOPE.county_code,
      countyName: DEFAULT_LOCATION_SCOPE.county,
      cityName,
      currency: DEFAULT_LOCATION_SCOPE.currency,
    },
  });

  const meta = RETAILER_METADATA[retailer];
  const retailerRow = await prisma.retailer.upsert({
    where: { slug: retailer },
    update: {},
    create: {
      slug: retailer,
      name: meta.name,
      loyaltyProgramName: meta.loyaltyProgram,
    },
  });

  const canonicalRows = await prisma.canonicalProduct.findMany({
    select: { id: true, slug: true },
  });
  const canonicalIdBySlug = new Map(canonicalRows.map((c) => [c.slug, c.id]));
  const canonicalProducts = loadPloiestiCanonicalProducts();

  const run = await prisma.ingestionRun.create({
    data: {
      retailerId: retailerRow.id,
      regionId: region.id,
      sourceType,
      status: "running",
      offersSeen: offers.length,
    },
  });

  let upserted = 0;

  try {
    for (const { offer, normalizedProductKey, dedupeKey } of uniqueByDedupe.values()) {
      const bridged = normalizedOfferToRawOffer(offer, canonicalProducts);
      const canonicalProductId = bridged.canonical_product_slug
        ? (canonicalIdBySlug.get(bridged.canonical_product_slug) ?? null)
        : null;

      await prisma.offer.upsert({
        where: { dedupeKey },
        update: {
          ingestionRunId: run.id,
          conceptId: bridged.concept_id ?? null,
          processingState: bridged.processing_state ?? null,
          rawTitle: offer.product_name,
          rawBrand: offer.brand,
          packSizeRaw: offer.pack_size_raw || null,
          unitBasis: mapUnitBasisToPrismaEnum(offer.unit_basis),
          regularPriceRon: new Prisma.Decimal(bridged.regular_price_ron),
          promoPriceRon:
            bridged.promo_price_ron !== null
              ? new Prisma.Decimal(bridged.promo_price_ron)
              : null,
          effectivePriceRon: new Prisma.Decimal(offer.active_price_ron),
          discountPct:
            offer.discount_pct !== null
              ? new Prisma.Decimal(offer.discount_pct)
              : null,
          normalizedUnitPriceRon:
            bridged.normalized_unit_price_ron !== null
              ? new Prisma.Decimal(bridged.normalized_unit_price_ron)
              : null,
          normalizedUnit: bridged.normalized_unit,
          unitPriceText: offer.unit_price_text,
          loyaltyTier: offer.loyalty_tier,
          loyaltyRequired: bridged.loyalty_required,
          loyaltyProgram: bridged.loyalty_program,
          sgrDepositApplies: offer.sgr_deposit_applies,
          sgrDepositRon:
            offer.sgr_deposit_ron !== null
              ? new Prisma.Decimal(offer.sgr_deposit_ron)
              : null,
          availabilityStatus: offer.availability_status,
          inStockStatus: bridged.in_stock_status,
          imageUrl: offer.image_url,
          sourceType: offer.source_type,
          sourceUrl: offer.source_url,
          fetchedAt: new Date(offer.scraped_at),
          canonicalProductId,
          isActive: true,
        },
        create: {
          retailerId: retailerRow.id,
          regionId: region.id,
          canonicalProductId,
          ingestionRunId: run.id,
          externalProductId: bridged.external_id,
          normalizedProductKey,
          dedupeKey,
          conceptId: bridged.concept_id ?? null,
          processingState: bridged.processing_state ?? null,
          rawTitle: offer.product_name,
          rawBrand: offer.brand,
          pricingMode: bridged.pricing_mode,
          packSizeRaw: offer.pack_size_raw || null,
          packSizeValue: new Prisma.Decimal(bridged.pack_size_value),
          packSizeUnit: bridged.pack_size_unit,
          unitBasis: mapUnitBasisToPrismaEnum(offer.unit_basis),
          currency: "RON",
          regularPriceRon: new Prisma.Decimal(bridged.regular_price_ron),
          promoPriceRon:
            bridged.promo_price_ron !== null
              ? new Prisma.Decimal(bridged.promo_price_ron)
              : null,
          effectivePriceRon: new Prisma.Decimal(offer.active_price_ron),
          discountPct:
            offer.discount_pct !== null
              ? new Prisma.Decimal(offer.discount_pct)
              : null,
          normalizedUnitPriceRon:
            bridged.normalized_unit_price_ron !== null
              ? new Prisma.Decimal(bridged.normalized_unit_price_ron)
              : null,
          normalizedUnit: bridged.normalized_unit,
          unitPriceText: offer.unit_price_text,
          promoType: bridged.provenance.promo_type,
          loyaltyTier: offer.loyalty_tier,
          loyaltyRequired: bridged.loyalty_required,
          loyaltyProgram: bridged.loyalty_program,
          minQuantity: bridged.min_quantity,
          bundleRule: bridged.bundle_rule,
          sgrDepositApplies: offer.sgr_deposit_applies,
          sgrDepositRon:
            offer.sgr_deposit_ron !== null
              ? new Prisma.Decimal(offer.sgr_deposit_ron)
              : null,
          inStockStatus: bridged.in_stock_status,
          availabilityStatus: offer.availability_status,
          imageUrl: offer.image_url,
          storeScope: "ploiesti_city_flyer",
          sourceType: offer.source_type,
          sourceUrl: offer.source_url,
          fetchedAt: new Date(offer.scraped_at),
          validFrom: offer.valid_from
            ? new Date(`${offer.valid_from}T00:00:00+02:00`)
            : null,
          validTo: offer.valid_to
            ? new Date(`${offer.valid_to}T23:59:59+02:00`)
            : null,
          verificationStatus: bridged.provenance.verification_status,
          confidenceScore: new Prisma.Decimal(bridged.provenance.confidence_score),
          isActive: true,
        },
      });
      await prisma.priceObservation.create({
        data: {
          retailerId: retailerRow.id,
          regionId: region.id,
          ingestionRunId: run.id,
          externalProductId: bridged.external_id,
          conceptId: bridged.concept_id ?? null,
          rawTitle: offer.product_name,
          regularPriceRon: new Prisma.Decimal(bridged.regular_price_ron),
          promoPriceRon:
            bridged.promo_price_ron !== null
              ? new Prisma.Decimal(bridged.promo_price_ron)
              : null,
          effectivePriceRon: new Prisma.Decimal(offer.active_price_ron),
          normalizedUnitPriceRon:
            bridged.normalized_unit_price_ron !== null
              ? new Prisma.Decimal(bridged.normalized_unit_price_ron)
              : null,
          normalizedUnit: bridged.normalized_unit,
          loyaltyTier: offer.loyalty_tier,
          sourceType: offer.source_type,
          confidenceScore: new Prisma.Decimal(bridged.provenance.confidence_score),
          observedAt: new Date(offer.scraped_at),
        },
      });
      upserted += 1;
    }

    await prisma.ingestionRun.update({
      where: { id: run.id },
      data: {
        status: "succeeded",
        offersUpserted: upserted,
        finishedAt: new Date(),
      },
    });
  } catch (error) {
    await prisma.ingestionRun.update({
      where: { id: run.id },
      data: {
        status: "failed",
        offersUpserted: upserted,
        errorSummary: error instanceof Error ? error.message : String(error),
        finishedAt: new Date(),
      },
    });
    throw error;
  }

  return {
    retailer,
    seen: offers.length,
    upserted,
    deduplicatedInBatch: offers.length - uniqueByDedupe.size,
  };
}

export interface LocalCatalogSyncOptions {
  forceReplace?: boolean;
  maxDropRatio?: number;
  /**
   * - `"replace"` (default, used in full syncs): replaces a retailer's catalog slice
   *   atomically after passing the Last-Known-Good anomaly guard.
   * - `"delta_merge"` (used in fast daily `--mode=delta` syncs): overlays freshly
   *   scraped promo & volatile-aisle offers onto the cached everyday baseline without
   *   wiping out unchanged shelf SKUs.
   */
  mergeMode?: "replace" | "delta_merge";
  now?: Date;
}

export interface LocalCatalogSyncResult {
  written: number;
  totalLiveOffers: number;
  ledgerAppended: number;
  heldRetailers: RetailerSyncGuardDecision[];
  deltaSummary: Pick<
    ItemDeltaSummary,
    "newItems" | "changedItems" | "unchangedItems"
  >;
}

/**
 * Syncs validated NormalizedOffers into the local JSON catalog store with:
 * 1. Last-Known-Good Anomaly Guard (blocks >35% sudden retailer SKU drops in replace mode)
 * 2. Smart Delta Merge (`delta_merge` preserves cached everyday SKUs while updating promos/changes)
 * 3. Item-level Checksum Diffing (`sync-cache.json`)
 * 4. Append-only Price Ledger (`price-ledger.jsonl`) recording new/changed prices
 * 5. Retailer Health Snapshot (`retailer-health.json`)
 */
export async function syncNormalizedOffersToLocalCatalog(
  offers: NormalizedOffer[],
  workspaceRoot: string = process.cwd(),
  options: LocalCatalogSyncOptions = {}
): Promise<LocalCatalogSyncResult> {
  const now = options.now ?? new Date();
  const mergeMode = options.mergeMode ?? "replace";
  const canonicalProducts = loadPloiestiCanonicalProducts();
  const paths = getCatalogStorePaths(workspaceRoot);
  await fsp.mkdir(paths.catalogDir, { recursive: true });

  const existing = loadLivePloiestiOffersSync(workspaceRoot);
  const existingHealth = loadRetailerHealthSnapshotSync(workspaceRoot);
  const syncCache = loadSyncCacheSync(workspaceRoot);

  // Group incoming offers by retailer
  const incomingByRetailer = new Map<ScraperRetailer, NormalizedOffer[]>();
  for (const offer of offers) {
    const list = incomingByRetailer.get(offer.retailer) ?? [];
    list.push(offer);
    incomingByRetailer.set(offer.retailer, list);
  }

  // Count previous active offers per retailer
  const existingCountByRetailer = new Map<string, number>();
  for (const o of existing) {
    existingCountByRetailer.set(
      o.retailer_slug,
      (existingCountByRetailer.get(o.retailer_slug) ?? 0) + 1
    );
  }

  const allowedRetailers = new Set<ScraperRetailer>();
  const heldRetailers: RetailerSyncGuardDecision[] = [];
  const healthUpdates: RetailerHealthEntry[] = [];

  for (const [retailer, retailerOffers] of incomingByRetailer.entries()) {
    const previousCount = existingCountByRetailer.get(retailer) ?? 0;
    const prevSuccessAt =
      existingHealth?.retailers[retailer]?.last_success_at ?? null;

    if (mergeMode === "delta_merge" && previousCount > 0) {
      if (retailerOffers.length > 0) {
        allowedRetailers.add(retailer);
      } else {
        healthUpdates.push({
          retailer_slug: retailer,
          status: "held_last_known_good",
          active_offer_count: previousCount,
          last_incoming_count: 0,
          previous_offer_count: previousCount,
          last_attempt_at: now.toISOString(),
          last_success_at: prevSuccessAt,
          last_warning: `Delta sync returned 0 offers for ${retailer}; preserving cached baseline (${previousCount} SKUs).`,
        });
      }
      continue;
    }

    const decision = evaluateRetailerSyncGuard({
      retailer,
      previousCount,
      incomingCount: retailerOffers.length,
      maxDropRatio: options.maxDropRatio,
      forceReplace: options.forceReplace,
    });

    if (decision.allowed) {
      allowedRetailers.add(retailer);
      healthUpdates.push({
        retailer_slug: retailer,
        status: "healthy",
        active_offer_count: retailerOffers.length,
        last_incoming_count: retailerOffers.length,
        previous_offer_count: previousCount,
        last_attempt_at: now.toISOString(),
        last_success_at: now.toISOString(),
        last_warning: null,
      });
    } else {
      heldRetailers.push(decision);
      healthUpdates.push({
        retailer_slug: retailer,
        status: decision.heldLastKnownGood ? "held_last_known_good" : "degraded",
        active_offer_count: previousCount,
        last_incoming_count: retailerOffers.length,
        previous_offer_count: previousCount,
        last_attempt_at: now.toISOString(),
        last_success_at: prevSuccessAt,
        last_warning: decision.reason,
      });
    }
  }

  // In replace mode: keep untouched/held retailers and replace allowed retailers.
  // In delta_merge mode: keep all existing non-stale offers (<= 14 days expired) and overlay incoming updates.
  const staleCutoffMs = now.getTime() - 14 * 24 * 3_600_000;
  const byId = new Map<string, RawOffer>();
  for (const existingOffer of existing) {
    const slug = existingOffer.retailer_slug as ScraperRetailer;
    if (mergeMode === "replace" && allowedRetailers.has(slug)) {
      continue;
    }
    if (mergeMode === "delta_merge" && allowedRetailers.has(slug)) {
      const validToMs = Date.parse(existingOffer.provenance.valid_to);
      if (Number.isFinite(validToMs) && validToMs < staleCutoffMs) {
        continue;
      }
    }
    byId.set(existingOffer.external_id, existingOffer);
  }

  const acceptedNormalized: NormalizedOffer[] = [];
  const newlyBridgedAccepted: RawOffer[] = [];
  for (const offer of offers) {
    if (!allowedRetailers.has(offer.retailer)) continue;
    try {
      const bridged = normalizedOfferToRawOffer(offer, canonicalProducts);
      byId.set(bridged.external_id, bridged);
      newlyBridgedAccepted.push(bridged);
      acceptedNormalized.push(offer);
    } catch {
      // Isolate single malformed item without breaking the batch
    }
  }

  const merged = Array.from(byId.values());

  // Compute post-merge health counts for delta_merge retailers
  if (mergeMode === "delta_merge") {
    for (const retailer of allowedRetailers) {
      const finalCount = merged.filter((o) => o.retailer_slug === retailer).length;
      const incomingCount = incomingByRetailer.get(retailer)?.length ?? 0;
      const previousCount = existingCountByRetailer.get(retailer) ?? 0;
      healthUpdates.push({
        retailer_slug: retailer,
        status: "healthy",
        active_offer_count: finalCount,
        last_incoming_count: incomingCount,
        previous_offer_count: previousCount,
        last_attempt_at: now.toISOString(),
        last_success_at: now.toISOString(),
        last_warning: null,
      });
    }
  }

  const delta = diffAndUpdateItemCache(syncCache, acceptedNormalized, now);
  if (acceptedNormalized.length > 0) {
    await saveSyncCache(syncCache, workspaceRoot, now);
  }

  if (allowedRetailers.size > 0 || !fs.existsSync(paths.liveOffersPath)) {
    await fsp.writeFile(
      paths.liveOffersPath,
      JSON.stringify(merged, null, 2),
      "utf8"
    );
  }

  // Record append-only price observations for accepted offers & update retailer health snapshot
  const ledgerResult = await appendPriceObservations(newlyBridgedAccepted, {
    workspaceRoot,
    observedAt: now,
  });

  if (healthUpdates.length > 0) {
    await saveRetailerHealthEntries(healthUpdates, workspaceRoot, now);
  }

  return {
    written: newlyBridgedAccepted.length,
    totalLiveOffers: merged.length,
    ledgerAppended: ledgerResult.appended,
    heldRetailers,
    deltaSummary: {
      newItems: delta.newItems,
      changedItems: delta.changedItems,
      unchangedItems: delta.unchangedItems,
    },
  };
}

export interface DryRunReportPayload {
  retailer: ScraperRetailer;
  storeLocation: string;
  sourceType: ScraperSourceType;
  sourceUrl: string;
  scrapedAt: string;
  blockedByBotProtection: boolean;
  adapterWarnings: string[];
  validation: ValidationReport;
}

/**
 * Writes dry-run JSON offers + structured validation report to disk without
 * touching PostgreSQL.
 */
export async function writeDryRunReport(
  report: DryRunReportPayload,
  workspaceRoot: string = process.cwd()
): Promise<string> {
  const outDir = path.resolve(workspaceRoot, "data", "scrape-reports");
  await fsp.mkdir(outDir, { recursive: true });

  const timestamp = report.scrapedAt.replace(/[:.]/g, "-");
  const fileName = `${report.retailer}-${timestamp}.dry-run.json`;
  const filePath = path.join(outDir, fileName);

  await fsp.writeFile(filePath, JSON.stringify(report, null, 2), "utf8");
  return filePath;
}
