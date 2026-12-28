import type { RawOffer, RetailerSlug } from "@/domain";
import { CarrefourFixtureAdapter } from "./carrefour/carrefourFixtureAdapter";
import { KauflandFixtureAdapter } from "./kaufland/kauflandFixtureAdapter";
import { LidlFixtureAdapter } from "./lidl/lidlFixtureAdapter";
import { ProfiFixtureAdapter } from "./profi/profiFixtureAdapter";
import {
  runRetailerAdapter,
  type AdapterFetchContext,
  type AdapterRunResult,
  type RetailerAdapter,
} from "./types";

export function getPloiestiFixtureAdapters(): Record<
  RetailerSlug,
  RetailerAdapter
> {
  return {
    lidl: new LidlFixtureAdapter(),
    kaufland: new KauflandFixtureAdapter(),
    carrefour: new CarrefourFixtureAdapter(),
    profi: new ProfiFixtureAdapter(),
  };
}

export interface AggregatedAdapterRun {
  runs: AdapterRunResult[];
  offers: RawOffer[];
}

/**
 * Runs all 4 Ploiești retailer adapters concurrently and aggregates validated,
 * unit-normalized RawOffer records ready for persistence or basket optimization.
 */
export async function fetchAllPloiestiOffersViaAdapters(
  context: AdapterFetchContext
): Promise<AggregatedAdapterRun> {
  const adapters = Object.values(getPloiestiFixtureAdapters());
  const runs = await Promise.all(
    adapters.map((adapter) => runRetailerAdapter(adapter, context))
  );

  return {
    runs,
    offers: runs.flatMap((run) => run.offers),
  };
}
