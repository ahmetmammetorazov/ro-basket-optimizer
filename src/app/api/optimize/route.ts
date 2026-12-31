import { NextResponse } from "next/server";
import { z } from "zod";
import { DEFAULT_LOCATION_SCOPE, getDataSourceMode } from "@/config/location";
import {
  loadPloiestiCanonicalProducts,
  loadPloiestiStores,
} from "@/db/fixtures";
import { ParsedListItemSchema, type ParsedListItem, type RawOffer } from "@/domain";
import { resolvePloiestiOffersForMode } from "@/services/ingestion";
import { isOfferEligible, optimizeBasket } from "@/services/optimizer";
import { parseGroceryList } from "@/services/parser";
import {
  Bm25CatalogIndex,
  buildCatalogIdf,
  rerankSearchResultsWithGemini,
  searchEquivalentsPerRetailer,
  type ItemSearchResult,
} from "@/services/search";

const OptimizeRequestSchema = z
  .object({
    rawInput: z.string().optional(),
    items: z.array(ParsedListItemSchema).optional(),
    includeLoyaltyPromos: z.boolean().default(true),
    ignoreBrands: z.boolean().default(true),
    requireExplicitQuantity: z.boolean().default(true),
    useAiSearch: z.boolean().default(true),
    minSavingsPerExtraStopRon: z.number().min(0).max(200).default(3),
    selectedOfferIds: z.record(z.string(), z.string()).optional(),
    asOf: z.string().datetime({ offset: true }).optional(),
  })
  .refine(
    (data) =>
      Boolean(data.rawInput && data.rawInput.trim().length > 0) ||
      (data.items !== undefined && data.items.length > 0),
    {
      message: "Provide either a non-empty rawInput string or parsed items.",
    }
  );

function suggestQuantityExamples(item: ParsedListItem): string[] {
  const q = item.normalized_query;
  if (item.canonical_category === "meat" || /pui|vita|porc|carne|chicken|beef|pork|peste|fish|cartofi|legume|fructe/i.test(q)) {
    return [`1 kg ${q}`, `500 g ${q}`, `2 kg ${q}`];
  }
  if (/lapte|milk|ulei|oil|apa|water|suc|juice|bere|beer|vin|sampon|gel|detergent|balsam/i.test(q)) {
    return [`1 L ${q}`, `2 L ${q}`, `500 ml ${q}`];
  }
  if (/oua|egg|paine|bread|hartie|role/i.test(q)) {
    return [`10 buc ${q}`, `1 buc ${q}`, `1 pack ${q}`];
  }
  return [`1 kg ${q}`, `500 g ${q}`, `1 L ${q}`, `1 buc ${q}`];
}

let cachedSearchIndexes: {
  signature: string;
  idfMap: Map<string, number>;
  bm25Index: Bm25CatalogIndex;
} | null = null;

function getOrBuildSearchIndexes(eligibleOffers: RawOffer[]): {
  idfMap: Map<string, number>;
  bm25Index: Bm25CatalogIndex;
} {
  const first = eligibleOffers[0];
  const last = eligibleOffers[eligibleOffers.length - 1];
  const signature = `${eligibleOffers.length}|${first?.external_id ?? ""}|${first?.provenance.fetched_at ?? ""}|${last?.external_id ?? ""}|${last?.provenance.fetched_at ?? ""}`;
  if (cachedSearchIndexes && cachedSearchIndexes.signature === signature) {
    return cachedSearchIndexes;
  }
  const idfMap = buildCatalogIdf(eligibleOffers);
  const bm25Index = new Bm25CatalogIndex(eligibleOffers);
  cachedSearchIndexes = { signature, idfMap, bm25Index };
  return cachedSearchIndexes;
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  const parsedRequest = OptimizeRequestSchema.safeParse(body);
  if (!parsedRequest.success) {
    return NextResponse.json(
      {
        error: "Invalid optimization request.",
        issues: parsedRequest.error.issues,
      },
      { status: 400 }
    );
  }

  const {
    rawInput,
    items,
    includeLoyaltyPromos,
    ignoreBrands,
    requireExplicitQuantity,
    useAiSearch,
    minSavingsPerExtraStopRon,
    selectedOfferIds,
    asOf,
  } = parsedRequest.data;
  const parsedItems =
    items && items.length > 0 ? items : parseGroceryList(rawInput ?? "");

  if (parsedItems.length === 0) {
    return NextResponse.json(
      { error: "Could not extract any grocery items from your list." },
      { status: 400 }
    );
  }

  if (requireExplicitQuantity) {
    const missingQuantityItems = parsedItems
      .filter((item) => !item.quantity_explicit && !item.is_ambiguous)
      .map((item) => ({
        id: item.id,
        raw_text: item.raw_text,
        normalized_query: item.normalized_query,
        suggested_examples: suggestQuantityExamples(item),
      }));

    if (missingQuantityItems.length > 0) {
      const names = missingQuantityItems
        .map((m) => `"${m.raw_text}"`)
        .join(", ");
      return NextResponse.json(
        {
          code: "MISSING_QUANTITY",
          error: `Please include a quantity or measurement for every product (missing on: ${names}). Example: "1 kg piept de pui, 2 L lapte, 10 buc oua".`,
          missingQuantityItems,
          parsedItems,
        },
        { status: 400 }
      );
    }
  }

  const now = asOf ? new Date(asOf) : new Date();
  const stores = loadPloiestiStores();
  const canonicalProducts = loadPloiestiCanonicalProducts();
  const resolved = resolvePloiestiOffersForMode(getDataSourceMode());

  const eligibleOffers = resolved.offers.filter((offer) =>
    isOfferEligible(offer, DEFAULT_LOCATION_SCOPE, now)
  );
  const { idfMap, bm25Index } = getOrBuildSearchIndexes(eligibleOffers);

  let searchMap = new Map<string, ItemSearchResult>();
  for (const item of parsedItems) {
    searchMap.set(
      item.id,
      searchEquivalentsPerRetailer(item, eligibleOffers, {
        canonicalProducts,
        idfMap,
        bm25Index,
        maxResults: 20,
        perRetailerLimit: 6,
        ignoreBrands,
      })
    );
  }

  if (useAiSearch && process.env.GEMINI_API_KEY?.trim()) {
    searchMap = await rerankSearchResultsWithGemini(parsedItems, searchMap);
  }

  const searchRankedOffersByItemId = new Map<string, RawOffer[]>();
  const searchMatchesByItemId: Record<
    string,
    {
      isAmbiguousMatch: boolean;
      ambiguityHint: string | null;
      aiReranked: boolean;
      selectedOfferId: string | null;
      candidates: Array<{
        external_id: string;
        retailer_slug: string;
        title: string;
        brand: string | null;
        pack_size_label: string;
        price_ron: number;
        regular_price_ron: number;
        unit_price_label: string | null;
        loyalty_program: string | null;
        source_type: string;
        relevance_score: number;
        match_reason: string;
      }>;
    }
  > = {};

  for (const [itemId, match] of searchMap.entries()) {
    searchRankedOffersByItemId.set(
      itemId,
      match.candidates.map((c) => c.offer)
    );
    searchMatchesByItemId[itemId] = {
      isAmbiguousMatch: match.isAmbiguousMatch,
      ambiguityHint: match.ambiguityHint,
      aiReranked: match.aiReranked,
      selectedOfferId: selectedOfferIds?.[itemId] ?? null,
      candidates: match.candidates.map((c) => ({
        external_id: c.offer.external_id,
        retailer_slug: c.offer.retailer_slug,
        title: c.offer.raw_title,
        brand: c.offer.raw_brand,
        pack_size_label: c.pack_size_label,
        price_ron: c.offer.effective_price_ron,
        regular_price_ron: c.offer.regular_price_ron,
        unit_price_label: c.unit_price_label,
        loyalty_program: c.offer.loyalty_required
          ? c.offer.loyalty_program
          : null,
        source_type: c.offer.provenance.source_type,
        relevance_score: c.relevance_score,
        match_reason: c.match_reason,
      })),
    };
  }

  const result = optimizeBasket({
    items: parsedItems,
    offers: resolved.offers,
    canonicalProducts,
    stores,
    location: DEFAULT_LOCATION_SCOPE,
    dataSourceMode: resolved.dataSourceMode,
    includeLoyaltyPromos,
    ignoreBrands,
    minSavingsPerExtraStopRon,
    selectedOfferIds,
    searchRankedOffersByItemId,
    now,
  });

  return NextResponse.json({
    parsedItems,
    result,
    stores,
    catalogMeta: {
      dataSourceMode: resolved.dataSourceMode,
      liveOfferCount: resolved.liveOfferCount,
      fixtureOfferCount: resolved.fixtureOfferCount,
    },
    searchMatchesByItemId,
  });
}
