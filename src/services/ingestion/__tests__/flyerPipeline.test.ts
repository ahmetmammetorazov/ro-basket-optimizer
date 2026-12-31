import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ingestFlyerOcrBatch } from "@/adapters";
import { DEFAULT_LOCATION_SCOPE } from "@/config/location";
import { loadPloiestiCanonicalProducts } from "@/db/fixtures";
import {
  GeminiFlyerOcrIngestor,
  collectPloiestiFlyers,
  detectDocumentMimeType,
  downloadFlyerFromUrl,
  enrichOfferWithCanonicalSlug,
  loadLivePloiestiOffersSync,
  loadProcessedFlyerHashes,
  resolvePloiestiOffersForMode,
  saveLiveCatalogBatch,
  sha256Hex,
} from "@/services/ingestion";

const SAMPLE_PDF_BYTES = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a,
]); // "%PDF-1.4\n"

const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00,
]);

const SAMPLE_HTML_BYTES = new TextEncoder().encode(
  "<!doctype html><html><body>Cloudflare check</body></html>"
);

describe("Automatic flyer downloader & magic-byte validation", () => {
  it("detects valid PDF/PNG/JPEG/WebP magic bytes and rejects HTML viewer/bot pages", () => {
    expect(detectDocumentMimeType(SAMPLE_PDF_BYTES)).toBe("application/pdf");
    expect(detectDocumentMimeType(SAMPLE_PNG_BYTES)).toBe("image/png");
    expect(
      detectDocumentMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))
    ).toBe("image/jpeg");
    expect(detectDocumentMimeType(SAMPLE_HTML_BYTES)).toBeNull();
  });

  it("handles 200 PDF, 200 HTML viewer, and 403 blocked responses honestly", async () => {
    const okPdf = await downloadFlyerFromUrl(
      "https://example.invalid/lidl-ploiesti.pdf",
      async () =>
        new Response(SAMPLE_PDF_BYTES, {
          status: 200,
          headers: { "content-type": "application/pdf" },
        })
    );
    expect(okPdf.status).toBe("downloaded");
    if (okPdf.status === "downloaded") {
      expect(okPdf.mimeType).toBe("application/pdf");
      expect(okPdf.sha256).toBe(sha256Hex(SAMPLE_PDF_BYTES));
    }

    const htmlViewer = await downloadFlyerFromUrl(
      "https://example.invalid/interactive-viewer",
      async () =>
        new Response(SAMPLE_HTML_BYTES, {
          status: 200,
          headers: { "content-type": "text/html" },
        })
    );
    expect(htmlViewer.status).toBe("manual_download_required");

    const blocked = await downloadFlyerFromUrl(
      "https://example.invalid/forbidden.pdf",
      async () => new Response("Forbidden", { status: 403 })
    );
    expect(blocked.status).toBe("blocked_or_unavailable");
  });

  it("scans drop folders and deduplicates already-processed SHA-256 flyers", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "flyers-test-"));
    try {
      const lidlDrop = path.join(
        tmpRoot,
        "data",
        "flyers",
        "ro-ph-ploiesti",
        "lidl"
      );
      await fs.mkdir(lidlDrop, { recursive: true });
      await fs.writeFile(path.join(lidlDrop, "week52.pdf"), SAMPLE_PDF_BYTES);
      await fs.writeFile(path.join(lidlDrop, "broken.pdf"), SAMPLE_HTML_BYTES);

      const manifestPath = path.join(tmpRoot, "manifest.json");
      await fs.writeFile(
        manifestPath,
        JSON.stringify({
          region_slug: "ro-ph-ploiesti",
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          sources: [
            {
              id: "lidl-weekly",
              retailer_slug: "lidl",
              enabled: true,
              download_url: null,
              drop_folder: "data/flyers/ro-ph-ploiesti/lidl",
              store_scope: "ploiesti_city_flyer",
              store_branch_ids: ["branch-lidl-ploiesti-value-centre"],
              default_validity_days: 7,
            },
          ],
        }),
        "utf8"
      );

      const firstPass = await collectPloiestiFlyers({
        manifestPath,
        workspaceRoot: tmpRoot,
      });
      expect(firstPass.documents).toHaveLength(1);
      expect(firstPass.documents[0]?.fileName).toBe("week52.pdf");
      expect(
        firstPass.skipped.some((s) => s.status === "unsupported_file")
      ).toBe(true);

      const secondPass = await collectPloiestiFlyers({
        manifestPath,
        workspaceRoot: tmpRoot,
        alreadyProcessedHashes: new Set([firstPass.documents[0]!.sha256]),
      });
      expect(secondPass.documents).toHaveLength(0);
      expect(
        secondPass.skipped.some((s) => s.status === "already_processed")
      ).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("GeminiFlyerOcrIngestor + Canonical Matcher + Live/Hybrid Catalog Store", () => {
  it("extracts Romanian flyer offers via mocked Gemini API, quarantines blurry tiles, matches canonical slugs, and persists live catalog", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-test-"));
    try {
      const mockedGeminiResponse = {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    page_count: 8,
                    detected_valid_from: "2026-12-28T00:00:00+02:00",
                    detected_valid_to: "2027-01-03T23:59:59+02:00",
                    candidates: [
                      {
                        candidate_id: "p1-t1",
                        raw_title: "Zuzu Lapte de consum 3,5% 1L",
                        raw_brand: "Zuzu",
                        category_hint: "dairy",
                        canonical_product_slug: null,
                        raw_price_text: "6,29 LEI cu Kaufland Card / 7,99 LEI",
                        pricing_mode: "fixed_pack",
                        pack_size_value: 1,
                        pack_size_unit: "l",
                        regular_price_ron: 7.99,
                        promo_price_ron: 6.29,
                        loyalty_required: true,
                        loyalty_program: "Kaufland Card",
                        min_quantity: 1,
                        bundle_rule: null,
                        promo_type: "loyalty_card",
                        ocr_confidence: 0.96,
                        bbox: { page: 1, x: 10, y: 20, width: 180, height: 200 },
                        extraction_notes: null,
                      },
                      {
                        candidate_id: "p2-t4",
                        raw_title: "Piept de pui dezosat proaspăt",
                        raw_brand: null,
                        category_hint: "meat",
                        canonical_product_slug: null,
                        raw_price_text: "23,99 LEI / kg",
                        pricing_mode: "per_kg_variable",
                        pack_size_value: 1,
                        pack_size_unit: "kg",
                        regular_price_ron: 28.99,
                        promo_price_ron: 23.99,
                        loyalty_required: false,
                        loyalty_program: null,
                        min_quantity: 1,
                        bundle_rule: null,
                        promo_type: "flyer_discount",
                        ocr_confidence: 0.93,
                        bbox: { page: 2, x: 30, y: 40, width: 200, height: 210 },
                        extraction_notes: null,
                      },
                      {
                        candidate_id: "p3-t9",
                        raw_title: "Produs neclar 500g",
                        raw_brand: null,
                        category_hint: null,
                        canonical_product_slug: null,
                        raw_price_text: "?,99 LEI",
                        pricing_mode: "fixed_pack",
                        pack_size_value: 500,
                        pack_size_unit: "g",
                        regular_price_ron: 9.99,
                        promo_price_ron: null,
                        loyalty_required: false,
                        loyalty_program: null,
                        min_quantity: 1,
                        bundle_rule: null,
                        promo_type: "none",
                        ocr_confidence: 0.52,
                        bbox: { page: 3, x: 0, y: 0, width: 100, height: 100 },
                        extraction_notes: "Blurry digits",
                      },
                    ],
                  }),
                },
              ],
            },
          },
        ],
      };

      const ingestor = new GeminiFlyerOcrIngestor({
        apiKey: "test-key-not-real",
        model: "gemini-2.5-flash",
        now: new Date("2026-12-28T12:00:00+02:00"),
        fetchImpl: async () =>
          new Response(JSON.stringify(mockedGeminiResponse), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      });

      const batch = await ingestor.extractFromDocument({
        retailerSlug: "kaufland",
        location: DEFAULT_LOCATION_SCOPE,
        sourceUrl: "https://example.invalid/kaufland-ploiesti.pdf",
        documentBytes: SAMPLE_PDF_BYTES,
        mimeType: "application/pdf",
      });

      const outcome = ingestFlyerOcrBatch(batch);
      expect(outcome.accepted).toHaveLength(2);
      expect(outcome.quarantined).toHaveLength(1);
      expect(outcome.quarantined[0]?.candidate_id).toBe("p3-t9");

      const canonicalProducts = loadPloiestiCanonicalProducts();
      const enriched = outcome.accepted.map((o) =>
        enrichOfferWithCanonicalSlug(o, canonicalProducts)
      );
      expect(enriched[0]?.canonical_product_slug).toBe("zuzu-lapte-3-5-1l");
      expect(enriched[1]?.canonical_product_slug).toBe("piept-pui-dezosat-kg");

      // Guard against Romanian ingredient-phrase false positives ("tăiței cu ouă" != eggs)
      const eggNoodles = enrichOfferWithCanonicalSlug(
        {
          ...enriched[0]!,
          external_id: "crf-taitei-cu-oua",
          raw_title: "Baneasa Taitei Extra Lati Cu Oua 200G",
          raw_brand: "Baneasa",
          canonical_product_slug: null,
        },
        canonicalProducts
      );
      expect(eggNoodles.canonical_product_slug).toBeNull();

      // Live mode before saving has 0 offers (zero silent fixture fallback!)
      const liveBefore = resolvePloiestiOffersForMode("live", tmpRoot);
      expect(liveBefore.offers).toHaveLength(0);
      expect(liveBefore.fixtureOfferCount).toBe(0);

      await saveLiveCatalogBatch({
        flyerId: outcome.flyer_id,
        retailerSlug: "kaufland",
        documentSha256: batch.document.document_sha256,
        sourceUrl: batch.document.source_url,
        accepted: enriched,
        quarantined: outcome.quarantined,
        workspaceRoot: tmpRoot,
      });

      const liveAfter = resolvePloiestiOffersForMode("live", tmpRoot);
      expect(liveAfter.liveOfferCount).toBe(2);
      expect(liveAfter.fixtureOfferCount).toBe(0);
      expect(loadLivePloiestiOffersSync(tmpRoot)).toHaveLength(2);

      const hybridAfter = resolvePloiestiOffersForMode("hybrid", tmpRoot);
      expect(hybridAfter.liveOfferCount).toBe(2);
      // Fixture count drops by 2 because Kaufland Zuzu milk & chicken breast are superseded by real flyer OCR offers
      expect(hybridAfter.fixtureOfferCount).toBe(31);

      const hashes = await loadProcessedFlyerHashes(tmpRoot);
      expect(hashes.has(batch.document.document_sha256)).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
