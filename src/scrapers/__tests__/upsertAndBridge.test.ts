import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadPloiestiCanonicalProducts } from "@/db/fixtures";
import {
  normalizeAndValidateOffers,
  normalizedOfferToRawOffer,
  syncNormalizedOffersToLocalCatalog,
  writeDryRunReport,
} from "@/scrapers";
import { loadLivePloiestiOffersSync } from "@/services/ingestion";

describe("Scrapers Upsert Bridge & Dry-Run Report", () => {
  it("bridges NormalizedOffer into domain RawOffer with canonical product matching and writes dry-run report", async () => {
    const report = normalizeAndValidateOffers(
      [
        {
          retailer: "lidl",
          source_type: "web_api",
          external_id: "lidl-web-101",
          product_name: "Pilos Lapte de consum 3,5%",
          brand: "Pilos",
          category: "lactate",
          pack_size_raw: "1 L",
          active_price_ron: "4,89",
          regular_price_ron: "6,19",
          loyalty_tier: "lidl_plus",
          valid_from: "2026-12-27",
          valid_to: "2027-01-03",
          source_url: "https://www.lidl.ro/oferte",
        },
      ],
      { now: new Date("2026-12-28T10:00:00+02:00") }
    );

    expect(report.valid).toHaveLength(1);
    const canonicalProducts = loadPloiestiCanonicalProducts();
    const rawOffer = normalizedOfferToRawOffer(
      report.valid[0]!,
      canonicalProducts
    );

    expect(rawOffer.retailer_slug).toBe("lidl");
    expect(rawOffer.canonical_product_slug).toBe("lapte-3-5-1l");
    expect(rawOffer.effective_price_ron).toBe(4.89);
    expect(rawOffer.loyalty_required).toBe(true);
    expect(rawOffer.loyalty_program).toBe("Lidl Plus");
    expect(rawOffer.provenance.source_type).toBe("web_catalog");

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "scraper-upsert-"));
    try {
      const reportPath = await writeDryRunReport(
        {
          retailer: "lidl",
          storeLocation: "Ploiești",
          sourceType: "web_api",
          sourceUrl: "https://www.lidl.ro/oferte",
          scrapedAt: "2026-12-28T10:00:00+02:00",
          blockedByBotProtection: false,
          adapterWarnings: [],
          validation: report,
        },
        tmpRoot
      );

      const savedReport = JSON.parse(await fs.readFile(reportPath, "utf8"));
      expect(savedReport.validation.validCount).toBe(1);

      const localSync = await syncNormalizedOffersToLocalCatalog(
        report.valid,
        tmpRoot
      );
      expect(localSync.written).toBe(1);
      expect(loadLivePloiestiOffersSync(tmpRoot)).toHaveLength(1);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
