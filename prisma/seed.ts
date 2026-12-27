import { Prisma } from "@prisma/client";
import {
  DEFAULT_LOCATION_SCOPE,
  RETAILER_METADATA,
  SUPPORTED_RETAILERS,
} from "../src/config/location";
import { prisma } from "../src/db/client";
import { loadPloiestiFixtureBundle } from "../src/db/fixtures";

async function seed() {
  const { stores, canonicalProducts, offers } = loadPloiestiFixtureBundle();

  // 1. Upsert Ploiești, Prahova (RO-PH) region
  const region = await prisma.region.upsert({
    where: { slug: DEFAULT_LOCATION_SCOPE.region_slug },
    update: {
      countryCode: DEFAULT_LOCATION_SCOPE.country_code,
      countyCode: DEFAULT_LOCATION_SCOPE.county_code,
      countyName: DEFAULT_LOCATION_SCOPE.county,
      cityName: DEFAULT_LOCATION_SCOPE.city,
      currency: DEFAULT_LOCATION_SCOPE.currency,
    },
    create: {
      slug: DEFAULT_LOCATION_SCOPE.region_slug,
      countryCode: DEFAULT_LOCATION_SCOPE.country_code,
      countyCode: DEFAULT_LOCATION_SCOPE.county_code,
      countyName: DEFAULT_LOCATION_SCOPE.county,
      cityName: DEFAULT_LOCATION_SCOPE.city,
      currency: DEFAULT_LOCATION_SCOPE.currency,
    },
  });

  // 2. Upsert supported retailers
  const retailerIdBySlug = new Map<string, string>();
  for (const slug of SUPPORTED_RETAILERS) {
    const meta = RETAILER_METADATA[slug];
    const retailer = await prisma.retailer.upsert({
      where: { slug },
      update: {
        name: meta.name,
        loyaltyProgramName: meta.loyaltyProgram,
      },
      create: {
        slug,
        name: meta.name,
        loyaltyProgramName: meta.loyaltyProgram,
      },
    });
    retailerIdBySlug.set(slug, retailer.id);
  }

  // 3. Upsert Ploiești store branches (preserving fixture IDs for deterministic lookups)
  const branchIdByFixtureId = new Map<string, string>();
  for (const branch of stores) {
    const retailerId = retailerIdBySlug.get(branch.retailer_slug);
    if (!retailerId) {
      throw new Error(`Missing retailer for slug ${branch.retailer_slug}`);
    }

    const savedBranch = await prisma.storeBranch.upsert({
      where: {
        retailerId_regionId_name: {
          retailerId,
          regionId: region.id,
          name: branch.name,
        },
      },
      update: {
        address: branch.address,
        externalBranchCode: branch.external_branch_code,
        latitude:
          branch.latitude !== null ? new Prisma.Decimal(branch.latitude) : null,
        longitude:
          branch.longitude !== null
            ? new Prisma.Decimal(branch.longitude)
            : null,
        isActive: branch.is_active,
      },
      create: {
        id: branch.id,
        retailerId,
        regionId: region.id,
        name: branch.name,
        address: branch.address,
        externalBranchCode: branch.external_branch_code,
        latitude:
          branch.latitude !== null ? new Prisma.Decimal(branch.latitude) : null,
        longitude:
          branch.longitude !== null
            ? new Prisma.Decimal(branch.longitude)
            : null,
        isActive: branch.is_active,
      },
    });

    branchIdByFixtureId.set(branch.id, savedBranch.id);
  }

  // 4. Upsert canonical products
  const productIdBySlug = new Map<string, string>();
  for (const product of canonicalProducts) {
    const savedProduct = await prisma.canonicalProduct.upsert({
      where: { slug: product.slug },
      update: {
        nameRo: product.name_ro,
        nameEn: product.name_en,
        brand: product.brand,
        isStoreBrand: product.is_store_brand,
        storeBrandRetailer: product.store_brand_retailer,
        category: product.category,
        subcategory: product.subcategory,
        baseUnit: product.base_unit,
        standardPackSize: new Prisma.Decimal(product.standard_pack_size),
        standardPackUnit: product.standard_pack_unit,
        attributesJson: product.attributes,
        aliases: product.aliases,
      },
      create: {
        id: product.id,
        slug: product.slug,
        nameRo: product.name_ro,
        nameEn: product.name_en,
        brand: product.brand,
        isStoreBrand: product.is_store_brand,
        storeBrandRetailer: product.store_brand_retailer,
        category: product.category,
        subcategory: product.subcategory,
        baseUnit: product.base_unit,
        standardPackSize: new Prisma.Decimal(product.standard_pack_size),
        standardPackUnit: product.standard_pack_unit,
        attributesJson: product.attributes,
        aliases: product.aliases,
      },
    });

    productIdBySlug.set(product.slug, savedProduct.id);
  }

  // 5. Refresh fixture offers per retailer inside tracked IngestionRuns
  for (const slug of SUPPORTED_RETAILERS) {
    const retailerId = retailerIdBySlug.get(slug)!;
    const retailerOffers = offers.filter((o) => o.retailer_slug === slug);

    const run = await prisma.ingestionRun.create({
      data: {
        retailerId,
        regionId: region.id,
        sourceType: "fixture",
        status: "running",
        offersSeen: retailerOffers.length,
      },
    });

    await prisma.$transaction(async (tx) => {
      await tx.offer.deleteMany({
        where: {
          regionId: region.id,
          retailerId,
          sourceType: "fixture",
        },
      });

      await tx.offer.createMany({
        data: retailerOffers.map((offer) => ({
          retailerId,
          regionId: region.id,
          storeBranchId: offer.store_branch_id
            ? (branchIdByFixtureId.get(offer.store_branch_id) ?? null)
            : null,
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
          offersUpserted: retailerOffers.length,
          finishedAt: new Date(),
        },
      });
    });
  }

  console.log(
    `Seeded Ploiești (RO-PH): ${stores.length} branches, ${canonicalProducts.length} canonical products, ${offers.length} fixture offers.`
  );
}

seed()
  .catch((error) => {
    console.error("Seed failed:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
