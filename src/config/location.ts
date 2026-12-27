export const SUPPORTED_RETAILERS = [
  "lidl",
  "kaufland",
  "carrefour",
  "profi",
] as const;

export type SupportedRetailerSlug = (typeof SUPPORTED_RETAILERS)[number];

export const RETAILER_METADATA: Record<
  SupportedRetailerSlug,
  {
    name: string;
    loyaltyProgram: string;
  }
> = {
  lidl: {
    name: "Lidl",
    loyaltyProgram: "Lidl Plus",
  },
  kaufland: {
    name: "Kaufland",
    loyaltyProgram: "Kaufland Card",
  },
  carrefour: {
    name: "Carrefour",
    loyaltyProgram: "Carrefour Act for Good",
  },
  profi: {
    name: "Profi",
    loyaltyProgram: "Profi App",
  },
};

export const DEFAULT_LOCATION_SCOPE = {
  country_code: "RO",
  county_code: "RO-PH",
  county: "Prahova",
  city: "Ploiești",
  region_slug: "ro-ph-ploiesti",
  currency: "RON",
} as const;

export type DataSourceMode = "fixture" | "hybrid" | "live";

export function getDataSourceMode(): DataSourceMode {
  const raw = process.env.DATA_SOURCE_MODE?.trim().toLowerCase();
  if (raw === "hybrid" || raw === "live") {
    return raw;
  }
  return "fixture";
}
