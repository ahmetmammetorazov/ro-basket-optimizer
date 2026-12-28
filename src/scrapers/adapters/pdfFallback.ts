import fsp from "node:fs/promises";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { z } from "zod";
import { RETAILER_METADATA } from "@/config/location";
import {
  detectDocumentMimeType,
  type SupportedFlyerMimeType,
} from "@/services/ingestion/flyerDownloader";
import { isLikelyNonGrocery } from "../groceryFilter";
import { fetchWithBackoff, politeDelay } from "../http";
import { resolveRomanianDateRange } from "../normalizer";
import { extractOffersFromVectorPdf } from "./pdfTextExtractor";
import {
  AvailabilityStatusSchema,
  LoyaltyTierSchema,
  UnitBasisSchema,
  type RawOfferCandidateInput,
  type RawScrapedBatch,
  type RetailerScraperAdapter,
  type ScraperRetailer,
  type ScraperRunContext,
} from "../types";

export interface PdfChunk {
  chunkIndex: number;
  startPage: number;
  endPage: number;
  totalPages: number;
  mimeType: SupportedFlyerMimeType;
  bytes: Uint8Array;
}

export interface PdfFallbackRawPayload {
  sourceLabel: string;
  totalPages: number;
  chunks: PdfChunk[];
  mimeType?: SupportedFlyerMimeType;
  rawPdfBytes?: Uint8Array;
}

const GeminiChunkOfferSchema = z.object({
  external_id: z.string().nullable().optional(),
  product_name: z.string().min(1),
  brand: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  pack_size_raw: z.string().nullable().optional(),
  unit_basis: UnitBasisSchema.optional(),
  active_price_ron: z.union([z.number(), z.string()]).nullable(),
  regular_price_ron: z.union([z.number(), z.string()]).nullable().optional(),
  discount_pct: z.union([z.number(), z.string()]).nullable().optional(),
  unit_price_ron: z.union([z.number(), z.string()]).nullable().optional(),
  unit_price_text: z.string().nullable().optional(),
  loyalty_tier: LoyaltyTierSchema.optional(),
  loyalty_text: z.string().nullable().optional(),
  sgr_deposit_applies: z.boolean().optional(),
  sgr_deposit_ron: z.number().nullable().optional(),
  valid_from: z.string().nullable().optional(),
  valid_to: z.string().nullable().optional(),
  raw_validity_text: z.string().nullable().optional(),
  availability_status: AvailabilityStatusSchema.optional(),
});

const GeminiChunkResponseSchema = z.object({
  catalog_validity_text: z.string().nullable().optional(),
  catalog_valid_from: z.string().nullable().optional(),
  catalog_valid_to: z.string().nullable().optional(),
  offers: z.array(GeminiChunkOfferSchema).default([]),
});

/**
 * Splits a multi-page PDF into 4-to-6-page chunks using pdf-lib so Gemini OCR
 * maintains high price/unit accuracy without overflowing context or payload limits.
 */
export async function splitPdfIntoChunks(
  bytes: Uint8Array,
  mimeType: SupportedFlyerMimeType,
  chunkSizePages: number = 5
): Promise<{ totalPages: number; chunks: PdfChunk[] }> {
  if (mimeType !== "application/pdf") {
    return {
      totalPages: 1,
      chunks: [
        {
          chunkIndex: 0,
          startPage: 1,
          endPage: 1,
          totalPages: 1,
          mimeType,
          bytes,
        },
      ],
    };
  }

  const clampedChunkSize = Math.max(1, Math.min(10, Math.round(chunkSizePages)));
  const sourceDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const totalPages = sourceDoc.getPageCount();

  if (totalPages <= clampedChunkSize) {
    return {
      totalPages,
      chunks: [
        {
          chunkIndex: 0,
          startPage: 1,
          endPage: totalPages,
          totalPages,
          mimeType: "application/pdf",
          bytes,
        },
      ],
    };
  }

  const chunks: PdfChunk[] = [];
  let chunkIndex = 0;

  for (let start = 0; start < totalPages; start += clampedChunkSize) {
    const end = Math.min(totalPages, start + clampedChunkSize);
    const chunkDoc = await PDFDocument.create();
    const pageIndices: number[] = [];
    for (let i = start; i < end; i += 1) {
      pageIndices.push(i);
    }
    const copied = await chunkDoc.copyPages(sourceDoc, pageIndices);
    for (const page of copied) {
      chunkDoc.addPage(page);
    }
    const chunkBytes = await chunkDoc.save();
    chunks.push({
      chunkIndex,
      startPage: start + 1,
      endPage: end,
      totalPages,
      mimeType: "application/pdf",
      bytes: chunkBytes,
    });
    chunkIndex += 1;
  }

  return { totalPages, chunks };
}

/**
 * Infers catalog-level validity dates from filenames/URLs such as:
 * - "Catalogul-saptamanal-din-27-12-pana-in-03-01-00.pdf" -> 2026-12-27 .. 2027-01-03
 * - "Kaufland-28-12-2026-03-01-2027-00.pdf" -> 2026-12-28 .. 2027-01-03
 */
export function inferCatalogDatesFromSource(
  sourcePathOrUrl: string,
  referenceDate: Date = new Date()
): { validFrom: string | null; validTo: string | null } {
  const baseName = path
    .basename(sourcePathOrUrl.split("?")[0] ?? sourcePathOrUrl)
    .replace(/\.[^.]+$/, "")
    // Strip Schwarz/retailer revision suffix like "-00" or "-01" at the end
    .replace(/-\d{2}$/, "");

  // Normalize hyphenated DD-MM(-YYYY) into DD.MM(.YYYY) for resolveRomanianDateRange
  const normalized = baseName
    .replace(/(\d{1,2})-(\d{1,2})-(\d{4})/g, "$1.$2.$3")
    .replace(/(\d{1,2})-(\d{1,2})(?=$|-|_| |\.)/g, "$1.$2");

  return resolveRomanianDateRange(normalized, referenceDate);
}

const GEMINI_RESPONSE_JSON_SCHEMA = {
  type: "OBJECT",
  properties: {
    catalog_validity_text: { type: "STRING", nullable: true },
    catalog_valid_from: { type: "STRING", nullable: true },
    catalog_valid_to: { type: "STRING", nullable: true },
    offers: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          external_id: { type: "STRING", nullable: true },
          product_name: { type: "STRING" },
          brand: { type: "STRING", nullable: true },
          category: { type: "STRING", nullable: true },
          pack_size_raw: { type: "STRING", nullable: true },
          unit_basis: {
            type: "STRING",
            enum: ["piece", "kg", "100g", "l", "100ml", "set"],
          },
          active_price_ron: { type: "NUMBER" },
          regular_price_ron: { type: "NUMBER", nullable: true },
          discount_pct: { type: "NUMBER", nullable: true },
          unit_price_ron: { type: "NUMBER", nullable: true },
          unit_price_text: { type: "STRING", nullable: true },
          loyalty_tier: {
            type: "STRING",
            enum: [
              "standard",
              "lidl_plus",
              "kaufland_card",
              "carrefour_app",
              "coupon",
              "bundle",
            ],
          },
          loyalty_text: { type: "STRING", nullable: true },
          sgr_deposit_applies: { type: "BOOLEAN" },
          sgr_deposit_ron: { type: "NUMBER", nullable: true },
          valid_from: { type: "STRING", nullable: true },
          valid_to: { type: "STRING", nullable: true },
          raw_validity_text: { type: "STRING", nullable: true },
          availability_status: {
            type: "STRING",
            enum: ["available", "limited_stock", "unavailable_logistics"],
          },
        },
        required: ["product_name", "active_price_ron"],
      },
    },
  },
  required: ["offers"],
};

function buildChunkExtractionPrompt(params: {
  retailer: ScraperRetailer;
  storeLocation: string;
  chunk: PdfChunk;
  defaultValidFrom: string | null;
  defaultValidTo: string | null;
}): string {
  const meta = RETAILER_METADATA[params.retailer];
  const defaultRangeNote =
    params.defaultValidFrom && params.defaultValidTo
      ? `Catalog-level default validity window: ${params.defaultValidFrom} to ${params.defaultValidTo}. Use these dates unless an individual offer shows a narrower date window (e.g. weekend special).`
      : "Extract the catalog validity range if shown on the cover/header (watch year-boundary ranges like 27.12 - 03.01 carefully).";

  return [
    `Extract all grocery & supermarket offers from pages ${params.chunk.startPage}–${params.chunk.endPage} (of ${params.chunk.totalPages}) of this ${meta.name} Romania flyer (${params.storeLocation}, RON).`,
    defaultRangeNote,
    "Rules:",
    "- Use decimal dots for numeric RON fields (convert Romanian commas like 13,89 -> 13.89).",
    "- Keep pack_size_raw faithful to the flyer (e.g. '2 x 2 L', '(5+1) x 0,5 L', '500 g', 'per 100 g', '1 kg').",
    `- Detect loyalty tier accurately: standard | lidl_plus | kaufland_card | carrefour_app | coupon | bundle (${meta.loyaltyProgram}).`,
    "- Set sgr_deposit_applies=true and sgr_deposit_ron=0.5 when Romanian SGR beverage deposit applies.",
    "- Set valid_from and valid_to in ISO YYYY-MM-DD format when known, and raw_validity_text verbatim if printed on the tile.",
    "- Ignore non-food hardware/clothing/furniture pages if no grocery offers appear on a page.",
  ].join("\n");
}

function stripJsonCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  if (trimmed.startsWith("```")) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
  }
  return trimmed;
}

export interface PdfFallbackAdapterOptions {
  retailer: ScraperRetailer;
  apiKey?: string;
  model?: string;
  chunkSizePages?: number;
  maxChunks?: number;
  concurrency?: number;
  groceryOnly?: boolean;
  fetchImpl?: typeof fetch;
  delayBetweenChunksMs?: [number, number];
}

/**
 * Isolated PDF OCR fallback adapter using 4-to-6-page pdf-lib chunking,
 * strict Gemini JSON schema output, and catalog-level validity date propagation.
 */
export class PdfFallbackAdapter implements RetailerScraperAdapter {
  readonly retailer: ScraperRetailer;

  private readonly apiKey?: string;
  private readonly model: string;
  private readonly chunkSizePages: number;
  private readonly maxChunks?: number;
  private readonly concurrency: number;
  private readonly groceryOnly: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly delayBetweenChunksMs?: [number, number];

  constructor(options: PdfFallbackAdapterOptions) {
    this.retailer = options.retailer;
    this.apiKey = options.apiKey;
    this.model =
      options.model ?? process.env.GEMINI_OCR_MODEL?.trim() ?? "gemini-2.5-flash";
    this.chunkSizePages = options.chunkSizePages ?? 5;
    this.maxChunks = options.maxChunks;
    this.concurrency = Math.max(1, Math.min(4, options.concurrency ?? 3));
    this.groceryOnly = options.groceryOnly ?? true;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.delayBetweenChunksMs = options.delayBetweenChunksMs;
  }

  async fetchRaw(context: ScraperRunContext): Promise<RawScrapedBatch> {
    const now = context.now ?? new Date();
    const pdfSource = context.pdfPath?.trim();
    if (!pdfSource) {
      throw new Error(
        `PdfFallbackAdapter (${this.retailer}) requires context.pdfPath (--pdf=<path-or-url>).`
      );
    }

    let bytes: Uint8Array;
    let sourceUrl: string;

    if (/^https?:\/\//i.test(pdfSource)) {
      const response = await fetchWithBackoff(
        pdfSource,
        { method: "GET" },
        { fetchImpl: this.fetchImpl }
      );
      if (!response.ok) {
        throw new Error(
          `Failed to download PDF from ${pdfSource}: HTTP ${response.status}`
        );
      }
      bytes = new Uint8Array(await response.arrayBuffer());
      sourceUrl = pdfSource;
    } else {
      const resolved = path.resolve(pdfSource);
      bytes = new Uint8Array(await fsp.readFile(resolved));
      sourceUrl = `file://${resolved.replace(/\\/g, "/")}`;
    }

    const mimeType = detectDocumentMimeType(bytes);
    if (!mimeType) {
      throw new Error(
        `Source "${pdfSource}" is not a valid PDF or image (magic-byte check failed).`
      );
    }

    // Automatically use smaller 4-page chunks for large (>25 MB) PDFs so every inline base64 payload stays well under Gemini's limit
    const autoChunkSize =
      context.chunkSizePages ??
      (bytes.length > 25 * 1024 * 1024
        ? Math.min(this.chunkSizePages, 4)
        : this.chunkSizePages);
    const { totalPages, chunks: allChunks } = await splitPdfIntoChunks(
      bytes,
      mimeType,
      autoChunkSize
    );
    const chunks =
      this.maxChunks && this.maxChunks > 0
        ? allChunks.slice(0, this.maxChunks)
        : allChunks;

    const inferredDates = inferCatalogDatesFromSource(pdfSource, now);
    const catalogValidFrom =
      context.catalogValidFrom ?? inferredDates.validFrom;
    const catalogValidTo = context.catalogValidTo ?? inferredDates.validTo;

    return {
      retailer: this.retailer,
      storeLocation: context.storeLocation,
      sourceType: "pdf_ocr_fallback",
      sourceUrl,
      scrapedAt: now.toISOString(),
      payload: {
        sourceLabel: path.basename(pdfSource.split("?")[0] ?? pdfSource),
        totalPages,
        chunks,
        mimeType,
        rawPdfBytes: mimeType === "application/pdf" ? bytes : undefined,
      } satisfies PdfFallbackRawPayload,
      warnings:
        chunks.length > 1
          ? [
              `Chunked ${totalPages}-page PDF into ${chunks.length} slices (${autoChunkSize} pages/chunk) for Gemini OCR.`,
            ]
          : [],
      catalogValidFrom,
      catalogValidTo,
    };
  }

  async parse(
    raw: RawScrapedBatch,
    context: ScraperRunContext
  ): Promise<RawOfferCandidateInput[]> {
    const payload = raw.payload as PdfFallbackRawPayload;
    const now = context.now ?? new Date();

    let propagatedValidFrom =
      raw.catalogValidFrom ?? context.catalogValidFrom ?? null;
    let propagatedValidTo =
      raw.catalogValidTo ?? context.catalogValidTo ?? null;

    // Fast deterministic local vector-PDF extraction first (zero API quota, 100% accurate on Schwarz brochures)
    if (payload.mimeType === "application/pdf" && payload.rawPdfBytes) {
      try {
        const vectorResult = await extractOffersFromVectorPdf(
          payload.rawPdfBytes,
          {
            retailer: this.retailer,
            storeLocation: raw.storeLocation,
            sourceUrl: raw.sourceUrl,
            scrapedAt: raw.scrapedAt,
            now,
            catalogValidFrom: propagatedValidFrom,
            catalogValidTo: propagatedValidTo,
            groceryOnly: this.groceryOnly,
          }
        );
        if (vectorResult.candidates.length > 0) {
          return vectorResult.candidates;
        }
      } catch (err) {
        raw.warnings.push(
          `Vector PDF text extraction failed (${err instanceof Error ? err.message : String(err)}); falling back to Gemini OCR.`
        );
      }
    }

    const apiKey = this.apiKey ?? process.env.GEMINI_API_KEY?.trim() ?? "";
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY is required for PdfFallbackAdapter when PDF has no embedded vector text. Set GEMINI_API_KEY in .env."
      );
    }

    const allCandidates: RawOfferCandidateInput[] = [];
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    let abortRemainingDueToQuota = false;

    const processChunk = async (
      chunk: PdfChunk
    ): Promise<RawOfferCandidateInput[]> => {
      if (abortRemainingDueToQuota) {
        return [];
      }

      const prompt = buildChunkExtractionPrompt({
        retailer: this.retailer,
        storeLocation: raw.storeLocation,
        chunk,
        defaultValidFrom: propagatedValidFrom,
        defaultValidTo: propagatedValidTo,
      });

      const response = await fetchWithBackoff(
        endpoint,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { text: prompt },
                  {
                    inline_data: {
                      mime_type: chunk.mimeType,
                      data: Buffer.from(chunk.bytes).toString("base64"),
                    },
                  },
                ],
              },
            ],
            generationConfig: {
              temperature: 0.1,
              responseMimeType: "application/json",
              responseSchema: GEMINI_RESPONSE_JSON_SCHEMA,
            },
          }),
        },
        {
          fetchImpl: this.fetchImpl,
          timeoutMs: 90_000,
          maxRetries: 1,
        }
      );

      if (!response.ok) {
        const errBody = await response.text().catch(() => "");
        if (response.status === 429 || response.status === 401 || response.status === 403) {
          abortRemainingDueToQuota = true;
          raw.warnings.push(
            `Gemini OCR aborted at chunk ${chunk.chunkIndex + 1} (HTTP ${response.status} — check GEMINI_API_KEY quota/billing): ${errBody.slice(0, 180)}`
          );
        } else {
          raw.warnings.push(
            `Chunk ${chunk.chunkIndex + 1} (pp. ${chunk.startPage}-${chunk.endPage}) failed with HTTP ${response.status}: ${errBody.slice(0, 180)}`
          );
        }
        return [];
      }

      const body = (await response.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
      };
      const rawText =
        body.candidates?.[0]?.content?.parts
          ?.map((p) => p.text ?? "")
          .join("") ?? "";

      if (!rawText.trim()) {
        raw.warnings.push(
          `Chunk ${chunk.chunkIndex + 1} (pp. ${chunk.startPage}-${chunk.endPage}) returned empty JSON.`
        );
        return [];
      }

      const parsedChunk = GeminiChunkResponseSchema.parse(
        JSON.parse(stripJsonCodeFences(rawText))
      );

      if (!propagatedValidFrom || !propagatedValidTo) {
        const resolved = resolveRomanianDateRange(
          parsedChunk.catalog_validity_text,
          now,
          parsedChunk.catalog_valid_from ?? propagatedValidFrom,
          parsedChunk.catalog_valid_to ?? propagatedValidTo
        );
        propagatedValidFrom = propagatedValidFrom ?? resolved.validFrom;
        propagatedValidTo = propagatedValidTo ?? resolved.validTo;
        raw.catalogValidFrom = propagatedValidFrom;
        raw.catalogValidTo = propagatedValidTo;
      }

      const chunkItems: RawOfferCandidateInput[] = [];
      for (const item of parsedChunk.offers) {
        if (
          this.groceryOnly &&
          isLikelyNonGrocery(item.product_name, item.category)
        ) {
          continue;
        }
        chunkItems.push({
          retailer: this.retailer,
          store_location: raw.storeLocation,
          source_type: "pdf_ocr_fallback",
          external_id: item.external_id ?? null,
          product_name: item.product_name,
          brand: item.brand ?? null,
          category: item.category ?? null,
          pack_size_raw: item.pack_size_raw ?? "",
          unit_basis: item.unit_basis,
          active_price_ron: item.active_price_ron,
          regular_price_ron: item.regular_price_ron ?? null,
          discount_pct: item.discount_pct ?? null,
          unit_price_ron: item.unit_price_ron ?? null,
          unit_price_text: item.unit_price_text ?? null,
          loyalty_tier: item.loyalty_tier,
          loyalty_text: item.loyalty_text ?? null,
          sgr_deposit_applies: item.sgr_deposit_applies,
          sgr_deposit_ron: item.sgr_deposit_ron ?? null,
          valid_from: item.valid_from ?? propagatedValidFrom,
          valid_to: item.valid_to ?? propagatedValidTo,
          raw_validity_text: item.raw_validity_text ?? null,
          availability_status: item.availability_status ?? "available",
          image_url: null,
          source_url: `${raw.sourceUrl}#pages=${chunk.startPage}-${chunk.endPage}`,
          scraped_at: raw.scrapedAt,
        });
      }
      return chunkItems;
    };

    // Process chunk 0 first so cover-page validity dates propagate to all subsequent chunks
    if (payload.chunks.length > 0) {
      allCandidates.push(...(await processChunk(payload.chunks[0]!)));
    }

    const remaining = payload.chunks.slice(1);
    for (let i = 0; i < remaining.length; i += this.concurrency) {
      if (this.delayBetweenChunksMs) {
        await politeDelay(
          this.delayBetweenChunksMs[0],
          this.delayBetweenChunksMs[1]
        );
      }
      const batch = remaining.slice(i, i + this.concurrency);
      const batchResults = await Promise.all(
        batch.map((chunk) => processChunk(chunk))
      );
      for (const list of batchResults) {
        allCandidates.push(...list);
      }
    }

    return allCandidates;
  }
}
