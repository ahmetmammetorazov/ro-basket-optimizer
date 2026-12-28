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
import { computeOfferDedupeKey, parsePackSize } from "./normalizer";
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

  if (parsed.baseUnit === "kg" && parsed.totalBaseQuantity) {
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
        packSizeValue: Math.round(parsed.totalBaseQuantity * 1000),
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

  if (parsed.baseUnit === "l" && parsed.totalBaseQuantity) {
    if (parsed.totalBaseQuantity < 1) {
      return {
        pricingMode: "fixed_pack",
        packSizeValue: Math.round(parsed.totalBaseQuantity * 1000),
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

  const rawOffer = RawOfferSchema.parse({
    external_id: offer.external_id ?? `${offer.retailer}-${dedupeKey.slice(0, 16)}`,
    retailer_slug: offer.retailer,
    store_branch_id: null,
    raw_title: offer.product_name,
    raw_brand: offer.brand,
    category_hint: offer.category,
    canonical_product_slug: null,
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

/**
 * Syncs validated NormalizedOffers into the local JSON catalog store used by
 * the Next.js workbench when running without a live Postgres DB.
 */
export async function syncNormalizedOffersToLocalCatalog(
  offers: NormalizedOffer[],
  workspaceRoot: string = process.cwd()
): Promise<{ written: number; totalLiveOffers: number }> {
  const canonicalProducts = loadPloiestiCanonicalProducts();
  const paths = getCatalogStorePaths(workspaceRoot);
  await fsp.mkdir(paths.catalogDir, { recursive: true });

  const syncedRetailers = new Set(offers.map((o) => o.retailer));
  const existing = loadLivePloiestiOffersSync(workspaceRoot);
  // Replace stale offers for retailers included in this fresh batch while preserving other retailers
  const byId = new Map(
    existing
      .filter((o) => !syncedRetailers.has(o.retailer_slug as ScraperRetailer))
      .map((o) => [o.external_id, o])
  );

  for (const offer of offers) {
    const bridged = normalizedOfferToRawOffer(offer, canonicalProducts);
    byId.set(bridged.external_id, bridged);
  }

  const merged = Array.from(byId.values());
  await fsp.writeFile(
    paths.liveOffersPath,
    JSON.stringify(merged, null, 2),
    "utf8"
  );

  return { written: offers.length, totalLiveOffers: merged.length };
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
