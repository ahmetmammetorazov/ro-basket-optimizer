import { CarrefourWebAdapter } from "./adapters/carrefour";
import { KauflandWebAdapter } from "./adapters/kaufland";
import { LidlHybridAdapter } from "./adapters/lidl";
import type { RetailerScraperAdapter, ScraperRetailer } from "./types";

export * from "./types";
export * from "./http";
export * from "./groceryFilter";
export * from "./normalizer";
export * from "./validator";
export * from "./smartCache";
export * from "./upsert";
export * from "./adapters/woltCatalog";
export * from "./adapters/pdfFallback";
export * from "./adapters/pdfTextExtractor";
export * from "./adapters/schwarzFlyers";
export * from "./adapters/kaufland";
export * from "./adapters/carrefour";
export * from "./adapters/lidl";

export function getWebScraperAdapters(): Record<
  ScraperRetailer,
  RetailerScraperAdapter
> {
  return {
    kaufland: new KauflandWebAdapter(),
    carrefour: new CarrefourWebAdapter(),
    lidl: new LidlHybridAdapter(),
  };
}
