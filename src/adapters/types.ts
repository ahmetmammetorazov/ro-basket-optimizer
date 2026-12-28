import type { DataSourceMode } from "@/config/location";
import {
  RawOfferSchema,
  type LocationScope,
  type NormalizedUnit,
  type RawOffer,
  type RetailerSlug,
  type SourceType,
} from "@/domain";

export interface AdapterFetchContext {
  location: LocationScope;
  sourceMode: DataSourceMode;
  storeBranchIds?: string[];
  now?: Date;
}

export interface RawAdapterPayload {
  retailerSlug: RetailerSlug;
  regionSlug: string;
  sourceType: SourceType;
  sourceUrl: string;
  fetchedAt: string;
  payload: unknown;
}

export interface NormalizedUnitPriceResult {
  normalized_unit_price_ron: number;
  normalized_unit: NormalizedUnit;
}

export interface RetailerAdapter {
  readonly retailerSlug: RetailerSlug;
  readonly supportedRegions: readonly string[];

  /**
   * Fetches the raw retailer payload for a given location scope (fixture file,
   * flyer/OCR output, or future official feed).
   */
  fetchRaw(context: AdapterFetchContext): Promise<RawAdapterPayload>;

  /**
   * Parses and validates raw retailer records into canonical RawOffer contracts
   * scoped to the requested location and optional store branches.
   */
  parseOffers(raw: RawAdapterPayload, context: AdapterFetchContext): RawOffer[];

  /**
   * Computes a deterministic normalized unit price (RON/kg, RON/l, or RON/buc)
   * from an offer's effective RON price and pack size.
   */
  normalizeUnitPrice(offer: RawOffer): NormalizedUnitPriceResult;
}

export interface AdapterRunResult {
  retailerSlug: RetailerSlug;
  regionSlug: string;
  sourceType: SourceType;
  fetchedAt: string;
  offers: RawOffer[];
}

/**
 * Executes the standard 3-stage RetailerAdapter pipeline (fetchRaw -> parseOffers ->
 * normalizeUnitPrice) and validates every output offer against RawOfferSchema.
 */
export async function runRetailerAdapter(
  adapter: RetailerAdapter,
  context: AdapterFetchContext
): Promise<AdapterRunResult> {
  const raw = await adapter.fetchRaw(context);
  const parsed = adapter.parseOffers(raw, context);

  const normalizedOffers = parsed.map((offer) => {
    const unitPrice = adapter.normalizeUnitPrice(offer);
    return RawOfferSchema.parse({
      ...offer,
      normalized_unit_price_ron: unitPrice.normalized_unit_price_ron,
      normalized_unit: unitPrice.normalized_unit,
    });
  });

  return {
    retailerSlug: adapter.retailerSlug,
    regionSlug: context.location.region_slug,
    sourceType: raw.sourceType,
    fetchedAt: raw.fetchedAt,
    offers: normalizedOffers,
  };
}
