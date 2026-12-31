import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  outputFileTracingIncludes: {
    "/*": [
      "./fixtures/ro-ph-ploiesti/**/*",
      "./data/catalog/ro-ph-ploiesti/live-offers.json",
      "./data/catalog/ro-ph-ploiesti/retailer-health.json",
    ],
  },
  outputFileTracingExcludes: {
    "/*": [
      "./node_modules/playwright/**/*",
      "./node_modules/playwright-core/**/*",
      "./node_modules/pdfjs-dist/**/*",
      "./data/flyer-cache/**/*",
      "./data/flyers/**/*",
      "./data/scrape-reports/**/*",
      "./data/catalog/ro-ph-ploiesti/price-ledger.jsonl",
      "./data/catalog/ro-ph-ploiesti/sync-cache.json",
    ],
  },
};

export default nextConfig;
