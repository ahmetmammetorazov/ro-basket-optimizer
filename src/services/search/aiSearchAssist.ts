import { z } from "zod";
import type { ParsedListItem } from "@/domain";
import type { ItemSearchResult } from "./productSearch";

const GeminiRerankItemSchema = z.object({
  item_id: z.string().min(1),
  ranked_external_ids: z.array(z.string().min(1)),
  is_ambiguous: z.boolean(),
  ambiguity_hint: z.string().nullable().optional(),
});

const GeminiRerankResponseSchema = z.object({
  items: z.array(GeminiRerankItemSchema),
});

export interface AiRerankOptions {
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function stripFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("```")) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();
  }
  return trimmed;
}

/**
 * Optional Gemini AI reranker & semantic disambiguator.
 * Sends a single compact batched call for items with multiple candidates to:
 * 1. Drop semantically irrelevant matches (false positives)
 * 2. Order genuinely relevant products by true shopper intent
 * 3. Flag ambiguous queries and provide a concise picker prompt
 *
 * Gracefully falls back to the deterministic hybrid search results on any
 * missing API key, timeout, or network error.
 */
export async function rerankSearchResultsWithGemini(
  items: ParsedListItem[],
  initialResults: Map<string, ItemSearchResult>,
  options: AiRerankOptions = {}
): Promise<Map<string, ItemSearchResult>> {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY?.trim() ?? "";
  if (!apiKey) {
    return initialResults;
  }

  const eligibleForAi = items
    .map((item) => ({ item, search: initialResults.get(item.id) }))
    .filter(
      (entry): entry is { item: ParsedListItem; search: ItemSearchResult } =>
        Boolean(entry.search && entry.search.candidates.length >= 2)
    );

  if (eligibleForAi.length === 0) {
    return initialResults;
  }

  const compactInput = eligibleForAi.map(({ item, search }) => ({
    item_id: item.id,
    user_query: item.raw_text,
    candidates: search.candidates.slice(0, 8).map((c) => ({
      external_id: c.offer.external_id,
      retailer: c.offer.retailer_slug,
      title: c.offer.raw_title,
      brand: c.offer.raw_brand,
      pack_size: c.pack_size_label,
      price_ron: c.offer.effective_price_ron,
    })),
  }));

  const prompt = [
    "You are a Romanian grocery & personal care shopping search reranker.",
    "For each item_id, inspect the user_query and candidate products:",
    "1. Exclude any candidate that is clearly NOT what the shopper asked for (e.g., pasta with eggs != fresh eggs, toothpaste != tomato paste, pet food != chicken breast).",
    "2. Order the remaining relevant external_ids from best match to least exact match.",
    "3. Set is_ambiguous=true if multiple distinct brands, flavors, or pack sizes genuinely match so the shopper should choose (e.g., 350g vs 500g vs 1kg ketchup, or multiple shampoo brands).",
    "4. Provide a short 1-sentence ambiguity_hint if is_ambiguous=true (otherwise null).",
    "Return ONLY valid JSON: { \"items\": [{ \"item_id\": \"...\", \"ranked_external_ids\": [...], \"is_ambiguous\": true|false, \"ambiguity_hint\": \"...\"|null }] }",
    "",
    JSON.stringify(compactInput),
  ].join("\n");

  const model =
    options.model ?? process.env.GEMINI_OCR_MODEL?.trim() ?? "gemini-2.5-flash";
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.0,
          responseMimeType: "application/json",
        },
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 9_000),
    });

    if (!response.ok) {
      return initialResults;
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
      return initialResults;
    }

    const parsed = GeminiRerankResponseSchema.safeParse(
      JSON.parse(stripFences(rawText))
    );
    if (!parsed.success) {
      return initialResults;
    }

    const updated = new Map(initialResults);
    for (const aiItem of parsed.data.items) {
      const existing = updated.get(aiItem.item_id);
      if (!existing) continue;

      const byId = new Map(
        existing.candidates.map((c) => [c.offer.external_id, c])
      );
      const reranked = aiItem.ranked_external_ids
        .map((id, rankIdx) => {
          const match = byId.get(id);
          if (!match) return null;
          return {
            ...match,
            relevance_score: Math.max(
              match.relevance_score,
              Math.max(50, 99 - rankIdx * 5)
            ),
            match_reason: `AI ranked #${rankIdx + 1} · ${match.match_reason}`,
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

      updated.set(aiItem.item_id, {
        ...existing,
        candidates: reranked,
        isAmbiguousMatch:
          reranked.length >= 2 ? aiItem.is_ambiguous : false,
        ambiguityHint:
          reranked.length >= 2
            ? (aiItem.ambiguity_hint ?? existing.ambiguityHint)
            : null,
        aiReranked: true,
      });
    }

    return updated;
  } catch {
    return initialResults;
  }
}
