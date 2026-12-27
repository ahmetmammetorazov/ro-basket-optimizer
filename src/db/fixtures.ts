import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  DEFAULT_LOCATION_SCOPE,
  SUPPORTED_RETAILERS,
  type SupportedRetailerSlug,
} from "@/config/location";
import {
  CanonicalProductSchema,
  RawOfferSchema,
  StoreBranchSchema,
  type CanonicalProduct,
  type RawOffer,
  type StoreBranch,
} from "@/domain";

const FIXTURES_ROOT = path.resolve(
  process.cwd(),
  "fixtures",
  DEFAULT_LOCATION_SCOPE.region_slug
);

function readJsonFile(filePath: string): unknown {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as unknown;
}

export function loadPloiestiStores(): StoreBranch[] {
  const filePath = path.join(FIXTURES_ROOT, "stores.json");
  return z.array(StoreBranchSchema).parse(readJsonFile(filePath));
}

export function loadPloiestiCanonicalProducts(): CanonicalProduct[] {
  const filePath = path.join(FIXTURES_ROOT, "canonical-products.json");
  return z.array(CanonicalProductSchema).parse(readJsonFile(filePath));
}

export function loadPloiestiRetailerOffers(
  retailerSlug: SupportedRetailerSlug
): RawOffer[] {
  const filePath = path.join(FIXTURES_ROOT, "offers", `${retailerSlug}.json`);
  const parsed = z.array(RawOfferSchema).parse(readJsonFile(filePath));

  for (const offer of parsed) {
    if (offer.retailer_slug !== retailerSlug) {
      throw new Error(
        `Fixture mismatch in ${retailerSlug}.json: offer ${offer.external_id} has retailer_slug=${offer.retailer_slug}`
      );
    }
  }

  return parsed;
}

export function loadAllPloiestiOffers(): RawOffer[] {
  return SUPPORTED_RETAILERS.flatMap((retailer) =>
    loadPloiestiRetailerOffers(retailer)
  );
}

export interface PloiestiFixtureBundle {
  stores: StoreBranch[];
  canonicalProducts: CanonicalProduct[];
  offers: RawOffer[];
}

export function loadPloiestiFixtureBundle(): PloiestiFixtureBundle {
  return {
    stores: loadPloiestiStores(),
    canonicalProducts: loadPloiestiCanonicalProducts(),
    offers: loadAllPloiestiOffers(),
  };
}
