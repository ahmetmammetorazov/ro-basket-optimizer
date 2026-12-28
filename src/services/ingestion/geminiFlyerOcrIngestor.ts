import { z } from "zod";
import {
  FlyerOcrBatchSchema,
  FlyerOcrCandidateSchema,
  type FlyerOcrBatch,
  type FlyerOcrIngestor,
  type FlyerOcrSourceInput,
} from "@/adapters";
import { RETAILER_METADATA } from "@/config/location";
import type { StoreScope } from "@/domain";
import { sha256Hex } from "./flyerDownloader";

const GeminiExtractionPayloadSchema = z.object({
  page_count: z.number().int().min(1).default(1),
  detected_valid_from: z.string().datetime({ offset: true }).nullable().optional(),
  detected_valid_to: z.string().datetime({ offset: true }).nullable().optional(),
  candidates: z.array(FlyerOcrCandidateSchema),
});

export interface GeminiFlyerOcrIngestorOptions {
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  storeScope?: StoreScope;
  storeBranchIds?: string[];
  validFrom?: string;
  validTo?: string;
  defaultValidityDays?: number;
  now?: Date;
}

function buildRomanianFlyerPrompt(
  retailerName: string,
  loyaltyProgram: string,
  city: string
): string {
  return [
    `You are an ultra-accurate Romanian grocery flyer price extractor for ${retailerName} in ${city}, Prahova County (currency: RON / LEI).`,
    "Extract ALL food & grocery offers visible in this flyer document as strict JSON.",
    "ACCURACY RULES (CRITICAL):",
    "- Never guess blurry or unreadable digits. If unsure about price or pack size, set ocr_confidence <= 0.65.",
    "- regular_price_ron must be the normal/crossed-out shelf price (or the single displayed price if no old price is shown).",
    "- promo_price_ron must be the discounted price (<= regular_price_ron), or null if no discount is shown.",
    `- If a price requires a loyalty card/app (${loyaltyProgram}), set loyalty_required=true, loyalty_program="${loyaltyProgram}", and promo_type="loyalty_card".`,
    '- If a price requires buying multiple units (e.g., "la min. 2 buc", "2+1"), set min_quantity accordingly, bundle_rule to the exact Romanian text, and promo_type="multi_buy".',
    '- For loose butcher meat, produce, or items priced per kg ("/kg", "per kg"), set pricing_mode="per_kg_variable", pack_size_value=1, pack_size_unit="kg".',
    '- For fixed packages (e.g. "140g", "1L", "400g", "10 buc"), set pricing_mode="fixed_pack" and exact pack_size_value + pack_size_unit ("kg"|"g"|"l"|"ml"|"buc"|"pack").',
    "- Return ONLY valid JSON matching this exact shape (no markdown fences):",
    JSON.stringify({
      page_count: 1,
      detected_valid_from: "2026-12-28T00:00:00+02:00",
      detected_valid_to: "2027-01-03T23:59:59+02:00",
      candidates: [
        {
          candidate_id: "p1-t1",
          raw_title: "Pilos Lapte de consum 3,5% 1L",
          raw_brand: "Pilos",
          category_hint: "dairy",
          canonical_product_slug: null,
          raw_price_text: "4,89 LEI (cu Lidl Plus) / 6,19 LEI",
          pricing_mode: "fixed_pack",
          pack_size_value: 1,
          pack_size_unit: "l",
          regular_price_ron: 6.19,
          promo_price_ron: 4.89,
          loyalty_required: true,
          loyalty_program: loyaltyProgram,
          min_quantity: 1,
          bundle_rule: null,
          promo_type: "loyalty_card",
          ocr_confidence: 0.95,
          bbox: { page: 1, x: 0, y: 0, width: 100, height: 100 },
          extraction_notes: null,
        },
      ],
    }),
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

export class GeminiFlyerOcrIngestor implements FlyerOcrIngestor {
  readonly extractorVersion: string;

  private readonly apiKey: string;
  private readonly model: string;
  private readonly fetchImpl: typeof fetch;
  private readonly storeScope: StoreScope;
  private readonly storeBranchIds: string[];
  private readonly validFrom?: string;
  private readonly validTo?: string;
  private readonly defaultValidityDays: number;
  private readonly now: Date;

  constructor(options: GeminiFlyerOcrIngestorOptions = {}) {
    const key = options.apiKey ?? process.env.GEMINI_API_KEY?.trim() ?? "";
    if (!key) {
      throw new Error(
        "GEMINI_API_KEY is required to extract real prices from Romanian flyers. Set GEMINI_API_KEY in .env."
      );
    }

    this.apiKey = key;
    this.model =
      options.model ?? process.env.GEMINI_OCR_MODEL?.trim() ?? "gemini-2.5-flash";
    this.extractorVersion = `gemini-ocr:${this.model}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.storeScope = options.storeScope ?? "ploiesti_city_flyer";
    this.storeBranchIds = options.storeBranchIds ?? [];
    this.validFrom = options.validFrom;
    this.validTo = options.validTo;
    this.defaultValidityDays = options.defaultValidityDays ?? 7;
    this.now = options.now ?? new Date();
  }

  async extractFromDocument(input: FlyerOcrSourceInput): Promise<FlyerOcrBatch> {
    const meta = RETAILER_METADATA[input.retailerSlug];
    const prompt = buildRomanianFlyerPrompt(
      meta.name,
      meta.loyaltyProgram,
      input.location.city
    );
    const documentSha = sha256Hex(input.documentBytes);
    const base64Data = Buffer.from(input.documentBytes).toString("base64");

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const response = await this.fetchImpl(endpoint, {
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
                  mime_type: input.mimeType,
                  data: base64Data,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
      signal: AbortSignal.timeout(90_000),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `Gemini OCR API error (${response.status}): ${errorText.slice(0, 300)}`
      );
    }

    const body = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const rawText =
      body.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? "")
        .join("") ?? "";

    if (!rawText.trim()) {
      throw new Error("Gemini OCR API returned an empty extraction payload.");
    }

    const parsedJson: unknown = JSON.parse(stripJsonCodeFences(rawText));
    const extracted = GeminiExtractionPayloadSchema.parse(parsedJson);

    const fetchedAtIso = this.now.toISOString();
    const validFromIso =
      this.validFrom ?? extracted.detected_valid_from ?? fetchedAtIso;
    const validToIso =
      this.validTo ??
      extracted.detected_valid_to ??
      new Date(
        Date.parse(validFromIso) + this.defaultValidityDays * 86_400_000
      ).toISOString();

    return FlyerOcrBatchSchema.parse({
      extractor_version: this.extractorVersion,
      document: {
        flyer_id: `${input.retailerSlug}-${input.location.county_code.toLowerCase()}-${documentSha.slice(0, 10)}`,
        retailer_slug: input.retailerSlug,
        location: input.location,
        store_branch_ids: this.storeBranchIds,
        store_scope: this.storeScope,
        source_url: input.sourceUrl,
        fetched_at: fetchedAtIso,
        valid_from: validFromIso,
        valid_to: validToIso,
        page_count: extracted.page_count,
        document_sha256: documentSha,
      },
      candidates: extracted.candidates,
    });
  }
}
