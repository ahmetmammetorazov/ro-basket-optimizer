import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import { RawOfferSchema, type RawOffer } from "@/domain";
import type {
  AdapterFetchContext,
  NormalizedUnitPriceResult,
  RawAdapterPayload,
  RetailerAdapter,
} from "../types";
import { normalizeOfferUnitPrice } from "../unitPrice";

export interface LidlFixtureAdapterOptions {
  fixtureFilePath?: string;
}

export class LidlFixtureAdapter implements RetailerAdapter {
  readonly retailerSlug = "lidl" as const;
  readonly supportedRegions = [DEFAULT_LOCATION_SCOPE.region_slug] as const;

  private readonly fixtureFilePath: string;

  constructor(options: LidlFixtureAdapterOptions = {}) {
    this.fixtureFilePath =
      options.fixtureFilePath ??
      path.resolve(
        process.cwd(),
        "fixtures",
        DEFAULT_LOCATION_SCOPE.region_slug,
        "offers",
        "lidl.json"
      );
  }

  async fetchRaw(context: AdapterFetchContext): Promise<RawAdapterPayload> {
    if (context.sourceMode === "live") {
      throw new Error(
        'LidlFixtureAdapter cannot run in "live" mode. Configure a live Lidl data source or switch DATA_SOURCE_MODE to "fixture"/"hybrid".'
      );
    }

    if (
      !(this.supportedRegions as readonly string[]).includes(
        context.location.region_slug
      )
    ) {
      throw new Error(
        `LidlFixtureAdapter does not support region "${context.location.region_slug}". Supported regions: ${this.supportedRegions.join(", ")}.`
      );
    }

    const rawText = await fs.readFile(this.fixtureFilePath, "utf8");
    const parsedJson: unknown = JSON.parse(rawText);

    return {
      retailerSlug: this.retailerSlug,
      regionSlug: context.location.region_slug,
      sourceType: "fixture",
      sourceUrl: `fixture://${context.location.region_slug}/offers/lidl.json`,
      fetchedAt: (context.now ?? new Date()).toISOString(),
      payload: parsedJson,
    };
  }

  parseOffers(
    raw: RawAdapterPayload,
    context: AdapterFetchContext
  ): RawOffer[] {
    if (raw.retailerSlug !== this.retailerSlug) {
      throw new Error(
        `LidlFixtureAdapter received payload for retailer "${raw.retailerSlug}"`
      );
    }

    if (!Array.isArray(raw.payload)) {
      throw new Error(
        "LidlFixtureAdapter expected raw.payload to be an array of offer records"
      );
    }

    const allowedBranchIds =
      context.storeBranchIds && context.storeBranchIds.length > 0
        ? new Set(context.storeBranchIds)
        : null;

    const offers: RawOffer[] = [];

    for (let index = 0; index < raw.payload.length; index += 1) {
      const entry = raw.payload[index];
      const validated = RawOfferSchema.safeParse(entry);

      if (!validated.success) {
        throw new Error(
          `Invalid Lidl offer record at index ${index}: ${validated.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; ")}`
        );
      }

      const offer = validated.data;

      if (offer.retailer_slug !== this.retailerSlug) {
        throw new Error(
          `Offer "${offer.external_id}" has retailer_slug="${offer.retailer_slug}", expected "lidl"`
        );
      }

      if (
        offer.provenance.county_code !== context.location.county_code ||
        offer.provenance.city !== context.location.city
      ) {
        throw new Error(
          `Offer "${offer.external_id}" is scoped to ${offer.provenance.city} (${offer.provenance.county_code}), expected ${context.location.city} (${context.location.county_code})`
        );
      }

      if (
        allowedBranchIds !== null &&
        offer.store_branch_id !== null &&
        !allowedBranchIds.has(offer.store_branch_id)
      ) {
        continue;
      }

      const normalized = this.normalizeUnitPrice(offer);
      offers.push({
        ...offer,
        normalized_unit_price_ron: normalized.normalized_unit_price_ron,
        normalized_unit: normalized.normalized_unit,
      });
    }

    return offers;
  }

  normalizeUnitPrice(offer: RawOffer): NormalizedUnitPriceResult {
    return normalizeOfferUnitPrice(offer);
  }
}
