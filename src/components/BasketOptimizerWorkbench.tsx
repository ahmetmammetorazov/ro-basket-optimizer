"use client";

import { useState } from "react";
import type { DataSourceMode } from "@/config/location";
import type {
  BasketOptimizationResult,
  ClarificationChip,
  MatchedBasketLine,
  ParsedListItem,
  StoreBranch,
} from "@/domain";
import type { CatalogHealthReport } from "@/services/ledger";
import { applyClarificationChip } from "@/services/parser";
import { RetailerHealthStrip } from "./RetailerHealthStrip";

const EXAMPLE_LIST =
  "1 kg piept de pui, 2 L lapte, 10 buc oua, 1 kg cartofi, 200 g unt";

interface MissingQuantityItemDto {
  id: string;
  raw_text: string;
  normalized_query: string;
  suggested_examples: string[];
}

interface CatalogMeta {
  dataSourceMode: DataSourceMode;
  liveOfferCount: number;
  fixtureOfferCount: number;
}

interface SearchCandidateOptionDto {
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
}

interface ItemSearchMatchDto {
  isAmbiguousMatch: boolean;
  ambiguityHint: string | null;
  aiReranked: boolean;
  selectedOfferId: string | null;
  candidates: SearchCandidateOptionDto[];
}

interface OptimizeApiResponse {
  parsedItems: ParsedListItem[];
  result: BasketOptimizationResult;
  stores: StoreBranch[];
  catalogMeta: CatalogMeta;
  searchMatchesByItemId: Record<string, ItemSearchMatchDto>;
}

interface BasketOptimizerWorkbenchProps {
  initialStores: StoreBranch[];
  initialCatalogMeta: CatalogMeta;
  initialHealth: CatalogHealthReport;
}

function formatRon(value: number): string {
  return `${value.toFixed(2)} RON`;
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat("ro-RO", {
    timeZone: "Europe/Bucharest",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatScopeLabel(scope: MatchedBasketLine["store_scope"]): string {
  switch (scope) {
    case "branch_verified":
      return "Branch verified";
    case "ploiesti_city_flyer":
      return "Ploiești flyer";
    case "chain_flyer_unverified_local":
      return "Chain flyer (unverified local)";
  }
}

export function BasketOptimizerWorkbench({
  initialStores,
  initialCatalogMeta,
  initialHealth,
}: BasketOptimizerWorkbenchProps) {
  const [rawInput, setRawInput] = useState(EXAMPLE_LIST);
  const [includeLoyaltyPromos, setIncludeLoyaltyPromos] = useState(true);
  const [ignoreBrands, setIgnoreBrands] = useState(true);
  const [useAiSearch, setUseAiSearch] = useState(true);
  const [minSavingsPerExtraStop, setMinSavingsPerExtraStop] = useState(3);
  const [parsedItems, setParsedItems] = useState<ParsedListItem[]>([]);
  const [result, setResult] = useState<BasketOptimizationResult | null>(null);
  const [catalogMeta, setCatalogMeta] =
    useState<CatalogMeta>(initialCatalogMeta);
  const [searchMatchesByItemId, setSearchMatchesByItemId] = useState<
    Record<string, ItemSearchMatchDto>
  >({});
  const [selectedOfferIds, setSelectedOfferIds] = useState<
    Record<string, string>
  >({});
  const [openPickerItemIds, setOpenPickerItemIds] = useState<
    Record<string, boolean>
  >({});
  const [missingQuantityItems, setMissingQuantityItems] = useState<
    MissingQuantityItemDto[]
  >([]);
  const [activeView, setActiveView] = useState<"single" | "two" | "three">(
    "two"
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runOptimization(payload: {
    rawInput?: string;
    items?: ParsedListItem[];
    includeLoyalty?: boolean;
    ignoreBrandsFlag?: boolean;
    aiSearch?: boolean;
    minSavingsThreshold?: number;
    pinnedOffers?: Record<string, string>;
  }) {
    setLoading(true);
    setError(null);
    setMissingQuantityItems([]);
    try {
      const response = await fetch("/api/optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawInput: payload.rawInput,
          items: payload.items,
          includeLoyaltyPromos: payload.includeLoyalty ?? includeLoyaltyPromos,
          ignoreBrands: payload.ignoreBrandsFlag ?? ignoreBrands,
          requireExplicitQuantity: true,
          useAiSearch: payload.aiSearch ?? useAiSearch,
          minSavingsPerExtraStopRon:
            payload.minSavingsThreshold ?? minSavingsPerExtraStop,
          selectedOfferIds: payload.pinnedOffers ?? selectedOfferIds,
        }),
      });

      const data = (await response.json()) as
        | OptimizeApiResponse
        | {
            code?: string;
            error?: string;
            missingQuantityItems?: MissingQuantityItemDto[];
            parsedItems?: ParsedListItem[];
          };

      if (!response.ok || !("result" in data)) {
        if ("code" in data && data.code === "MISSING_QUANTITY") {
          setMissingQuantityItems(data.missingQuantityItems ?? []);
          if (data.parsedItems) {
            setParsedItems(data.parsedItems);
          }
          setResult(null);
        }
        throw new Error(
          "error" in data && data.error
            ? data.error
            : "Failed to optimize basket."
        );
      }

      setParsedItems(data.parsedItems);
      setResult(data.result);
      setCatalogMeta(data.catalogMeta);
      setSearchMatchesByItemId(data.searchMatchesByItemId ?? {});

      if (data.result.trip_recommendation) {
        setActiveView(data.result.trip_recommendation.recommended_mode);
      }

      // Keep pickers closed by default since cheapest equivalent per store is auto-selected
      if (payload.rawInput !== undefined) {
        setOpenPickerItemIds({});
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unexpected error optimizing list."
      );
    } finally {
      setLoading(false);
    }
  }

  function handleQuickFixQuantity(
    missingRawText: string,
    suggestedReplacement: string
  ) {
    const escaped = missingRawText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const updatedRaw = rawInput.replace(
      new RegExp(`(^|[,;\\n]\\s*)${escaped}(?=\\s*(?:[,;\\n]|$))`, "i"),
      `$1${suggestedReplacement}`
    );
    setRawInput(updatedRaw);
    setSelectedOfferIds({});
    void runOptimization({ rawInput: updatedRaw, pinnedOffers: {} });
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setSelectedOfferIds({});
    void runOptimization({ rawInput, pinnedOffers: {} });
  }

  function handleSelectClarification(itemId: string, chip: ClarificationChip) {
    const updated = applyClarificationChip(parsedItems, itemId, chip);
    const nextPinned = { ...selectedOfferIds };
    delete nextPinned[itemId];
    setSelectedOfferIds(nextPinned);
    setParsedItems(updated);
    void runOptimization({ items: updated, pinnedOffers: nextPinned });
  }

  function handlePinCandidateOffer(itemId: string, externalId: string | null) {
    const nextPinned = { ...selectedOfferIds };
    if (externalId) {
      nextPinned[itemId] = externalId;
      setOpenPickerItemIds((prev) => ({ ...prev, [itemId]: false }));
    } else {
      delete nextPinned[itemId];
    }
    setSelectedOfferIds(nextPinned);
    void runOptimization({ items: parsedItems, pinnedOffers: nextPinned });
  }

  function handleRemoveItem(itemId: string) {
    const remaining = parsedItems.filter((item) => item.id !== itemId);
    const nextPinned = { ...selectedOfferIds };
    delete nextPinned[itemId];
    setSelectedOfferIds(nextPinned);
    setParsedItems(remaining);
    if (remaining.length === 0) {
      setResult(null);
      setSearchMatchesByItemId({});
      return;
    }
    void runOptimization({ items: remaining, pinnedOffers: nextPinned });
  }

  function handleLoyaltyToggle(checked: boolean) {
    setIncludeLoyaltyPromos(checked);
    if (parsedItems.length > 0) {
      void runOptimization({ items: parsedItems, includeLoyalty: checked });
    }
  }

  function handleIgnoreBrandsToggle(checked: boolean) {
    setIgnoreBrands(checked);
    if (parsedItems.length > 0 && result) {
      void runOptimization({ items: parsedItems, ignoreBrandsFlag: checked });
    }
  }

  function handleAiSearchToggle(checked: boolean) {
    setUseAiSearch(checked);
    if (parsedItems.length > 0 && result) {
      void runOptimization({ items: parsedItems, aiSearch: checked });
    }
  }

  function handleMinSavingsChange(value: number) {
    setMinSavingsPerExtraStop(value);
    if (parsedItems.length > 0 && result) {
      void runOptimization({ items: parsedItems, minSavingsThreshold: value });
    }
  }

  const activeLines: MatchedBasketLine[] =
    activeView === "single"
      ? (result?.best_single_store?.lines ?? [])
      : activeView === "two"
        ? (result?.best_two_store_basket?.by_retailer.flatMap((b) => b.lines) ??
          result?.best_split_basket?.by_retailer.flatMap((b) => b.lines) ??
          [])
        : (result?.best_three_store_basket?.by_retailer.flatMap(
            (b) => b.lines
          ) ??
          result?.best_split_basket?.by_retailer.flatMap((b) => b.lines) ??
          []);

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 lg:px-8">
      {/* Header & Location Badge */}
      <header className="mb-6 flex flex-col gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-100 px-3 py-1 text-xs font-semibold text-emerald-900">
              <span className="h-2 w-2 rounded-full bg-emerald-600" />
              Ploiești, Prahova (RO-PH) · RON
            </span>
            {catalogMeta.dataSourceMode === "live" ? (
              <span className="inline-flex items-center rounded-full bg-blue-100 px-3 py-1 text-xs font-semibold text-blue-900">
                Live Web + Flyer Catalog ({catalogMeta.liveOfferCount} real
                Ploiești products)
              </span>
            ) : catalogMeta.dataSourceMode === "hybrid" ? (
              <span className="inline-flex items-center rounded-full bg-indigo-100 px-3 py-1 text-xs font-semibold text-indigo-900">
                Hybrid Mode ({catalogMeta.liveOfferCount} live +{" "}
                {catalogMeta.fixtureOfferCount} baseline offers)
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-900">
                Fixture Data Mode (MVP Testing — Verify Shelf Prices In-Store)
              </span>
            )}
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Grocery & Personal Care Basket Optimizer
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Smart search & disambiguation across Lidl, Kaufland, and Carrefour
            at Ploiești Value Centre — pick exact variants and compare
            single-store vs. split baskets.
          </p>
        </div>
      </header>

      {/* Live Mode Empty Catalog Notice */}
      {catalogMeta.dataSourceMode === "live" &&
        catalogMeta.liveOfferCount === 0 && (
          <section className="mb-6 rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">
            <p className="font-semibold">
              No live Ploiești products synced yet.
            </p>
            <p className="mt-1 text-xs text-blue-900">
              Run{" "}
              <code className="font-mono">
                npm.cmd run scrape -- --retailer=all --dry-run
                --sync-local-catalog
              </code>{" "}
              to pull live grocery &amp; personal care products from Kaufland,
              Carrefour, and Lidl.
            </p>
          </section>
        )}

      {/* Configured Ploiești Store Scope */}
      <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
          Scoped Ploiești Value Centre Branches ({initialStores.length})
        </p>
        <div className="flex flex-wrap gap-2">
          {initialStores.map((store) => (
            <span
              key={store.id}
              className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700"
              title={store.address}
            >
              {store.name}
            </span>
          ))}
        </div>
      </section>

      {/* Catalog Freshness & Retailer Health Dashboard */}
      <RetailerHealthStrip initialHealth={initialHealth} />

      {/* Shopping List Input */}
      <section className="mb-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <label
                htmlFor="grocery-list-input"
                className="text-sm font-semibold text-slate-800"
              >
                Your shopping list — quantity/measurement required on every
                product
              </label>
              <p className="text-xs text-slate-500">
                Always include an amount (e.g.{" "}
                <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px]">
                  1 kg chicken breast
                </code>
                ,{" "}
                <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px]">
                  2 L lapte
                </code>
                ,{" "}
                <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[11px]">
                  10 buc oua
                </code>
                ). The optimizer compares the cheapest equivalent in each shop
                for that exact amount.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setRawInput(EXAMPLE_LIST)}
              className="text-xs font-medium text-emerald-700 hover:text-emerald-800 hover:underline"
            >
              Load example list
            </button>
          </div>

          <textarea
            id="grocery-list-input"
            rows={3}
            value={rawInput}
            onChange={(e) => setRawInput(e.target.value)}
            placeholder="e.g. 1 kg piept de pui, 2 L lapte, 10 buc oua, 1 kg cartofi, 200 g unt"
            className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-100"
          />

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={ignoreBrands}
                  onChange={(e) => handleIgnoreBrandsToggle(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                />
                <span>
                  Find cheapest equivalent per shop by amount (ignore brand
                  names)
                </span>
              </label>

              <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={includeLoyaltyPromos}
                  onChange={(e) => handleLoyaltyToggle(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                />
                <span>
                  Include loyalty-card discounts (Lidl Plus, Kaufland Card,
                  Carrefour Act for Good)
                </span>
              </label>

              <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={useAiSearch}
                  onChange={(e) => handleAiSearchToggle(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span>
                  AI-Assisted Smart Search (Gemini semantic reranking)
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-2 text-sm text-slate-700">
                <label
                  htmlFor="min-savings-stop-select"
                  className="text-xs font-medium text-slate-600"
                >
                  Min savings to add another store:
                </label>
                <select
                  id="min-savings-stop-select"
                  value={minSavingsPerExtraStop}
                  onChange={(e) =>
                    handleMinSavingsChange(Number(e.target.value))
                  }
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-100"
                >
                  <option value={0}>0 RON (Always cheapest total)</option>
                  <option value={3}>3 RON / extra stop (Recommended)</option>
                  <option value={5}>5 RON / extra stop</option>
                  <option value={10}>10 RON / extra stop</option>
                </select>
                <span className="text-[11px] text-slate-500">
                  (Ploiești Value Centre walking stops capped at 1 RON)
                </span>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading || !rawInput.trim()}
              className="inline-flex items-center justify-center rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              {loading ? "Comparing Stores..." : "Find Cheapest Basket"}
            </button>
          </div>
        </form>

        {error && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800">
            <p className="font-medium">{error}</p>
            {missingQuantityItems.length > 0 && (
              <div className="mt-3 space-y-2 border-t border-red-200 pt-2.5">
                <p className="text-xs font-semibold text-red-900">
                  Quick-add a quantity to fix:
                </p>
                {missingQuantityItems.map((missing) => (
                  <div
                    key={missing.id}
                    className="flex flex-wrap items-center gap-2 text-xs"
                  >
                    <span className="font-semibold text-red-950">
                      &ldquo;{missing.raw_text}&rdquo; →
                    </span>
                    {missing.suggested_examples.map((suggestion) => (
                      <button
                        key={suggestion}
                        type="button"
                        onClick={() =>
                          handleQuickFixQuantity(missing.raw_text, suggestion)
                        }
                        className="rounded-md border border-red-300 bg-white px-2.5 py-1 text-xs font-semibold text-red-900 transition hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-900"
                      >
                        + {suggestion}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Parsed Items, Category Clarification & Interactive Product Disambiguation */}
      {parsedItems.length > 0 && (
        <section className="mb-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">
            Parsed Basket Items ({parsedItems.length})
          </h2>

          <div className="flex flex-wrap gap-2">
            {parsedItems.map((item) => {
              const searchMatch = searchMatchesByItemId[item.id];
              const isPinned = Boolean(selectedOfferIds[item.id]);
              const optionCount = searchMatch?.candidates.length ?? 0;
              const needsChoice =
                !item.is_ambiguous &&
                Boolean(searchMatch?.isAmbiguousMatch) &&
                !isPinned;

              return (
                <div
                  key={item.id}
                  className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${
                    item.is_ambiguous || needsChoice
                      ? "border-amber-300 bg-amber-50 text-amber-900"
                      : isPinned
                        ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                        : "border-slate-200 bg-slate-100 text-slate-800"
                  }`}
                >
                  <span>
                    {item.quantity} {item.unit} · {item.normalized_query}
                  </span>
                  {item.brand_preference && (
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      {item.brand_preference}
                    </span>
                  )}
                  {isPinned && (
                    <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      Pinned
                    </span>
                  )}
                  {optionCount >= 2 && (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenPickerItemIds((prev) => ({
                          ...prev,
                          [item.id]: !prev[item.id],
                        }))
                      }
                      className="rounded bg-white px-2 py-0.5 text-[10px] font-semibold text-indigo-700 ring-1 ring-indigo-200 hover:bg-indigo-50"
                    >
                      {openPickerItemIds[item.id]
                        ? "Hide options"
                        : `Choose (${optionCount})`}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleRemoveItem(item.id)}
                    aria-label={`Remove ${item.raw_text}`}
                    className="ml-0.5 text-slate-500 hover:text-slate-900"
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>

          {/* Broad Category Clarification Chips (e.g. "dairy products") */}
          {parsedItems
            .filter((item) => item.is_ambiguous)
            .map((ambiguousItem) => (
              <div
                key={`clarify-${ambiguousItem.id}`}
                className="mt-4 rounded-lg border border-amber-200 bg-amber-50/70 p-3.5"
              >
                <p className="text-xs font-semibold text-amber-950">
                  Clarify &ldquo;{ambiguousItem.raw_text}&rdquo;:
                </p>
                {ambiguousItem.ambiguity_reason && (
                  <p className="mt-0.5 text-xs text-amber-900">
                    {ambiguousItem.ambiguity_reason}
                  </p>
                )}
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {ambiguousItem.clarification_chips.map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      onClick={() =>
                        handleSelectClarification(ambiguousItem.id, chip)
                      }
                      className="rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 shadow-2xs transition hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-900"
                    >
                      + {chip.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}

          {/* Interactive Product Disambiguation Pickers */}
          {parsedItems
            .filter(
              (item) =>
                !item.is_ambiguous &&
                openPickerItemIds[item.id] &&
                (searchMatchesByItemId[item.id]?.candidates.length ?? 0) >= 2
            )
            .map((item) => {
              const match = searchMatchesByItemId[item.id]!;
              const pinnedId = selectedOfferIds[item.id] ?? null;

              return (
                <div
                  key={`picker-${item.id}`}
                  className="mt-4 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-xs font-semibold text-slate-900">
                          Select exact product for &ldquo;{item.raw_text}&rdquo;
                        </p>
                        {match.aiReranked && (
                          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-semibold text-indigo-800">
                            AI Ranked
                          </span>
                        )}
                      </div>
                      {match.ambiguityHint && (
                        <p className="mt-0.5 text-xs text-slate-600">
                          {match.ambiguityHint}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {pinnedId && (
                        <button
                          type="button"
                          onClick={() => handlePinCandidateOffer(item.id, null)}
                          className="text-xs font-medium text-slate-600 hover:text-slate-900 hover:underline"
                        >
                          Reset to auto
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setOpenPickerItemIds((prev) => ({
                            ...prev,
                            [item.id]: false,
                          }))
                        }
                        className="text-xs font-medium text-indigo-700 hover:underline"
                      >
                        Close
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {match.candidates.map((cand) => {
                      const isSelected = pinnedId === cand.external_id;
                      return (
                        <button
                          key={cand.external_id}
                          type="button"
                          onClick={() =>
                            handlePinCandidateOffer(item.id, cand.external_id)
                          }
                          className={`flex flex-col justify-between rounded-lg border p-3 text-left transition ${
                            isSelected
                              ? "border-emerald-500 bg-emerald-50 ring-1 ring-emerald-400"
                              : "border-slate-200 bg-white hover:border-indigo-400 hover:bg-indigo-50/30"
                          }`}
                        >
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-white">
                                {cand.retailer_slug}
                              </span>
                              <span className="text-[11px] font-semibold text-indigo-700">
                                {cand.relevance_score}% match
                              </span>
                            </div>
                            <p className="mt-1.5 text-xs font-semibold text-slate-900">
                              {cand.title}
                            </p>
                            <p className="mt-0.5 text-[11px] text-slate-500">
                              {cand.pack_size_label}
                              {cand.unit_price_label
                                ? ` · ${cand.unit_price_label}`
                                : ""}
                            </p>
                          </div>

                          <div className="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2">
                            <span className="text-sm font-bold text-slate-900">
                              {formatRon(cand.price_ron)}
                            </span>
                            <span className="text-[10px] text-slate-500">
                              {cand.loyalty_program ?? cand.match_reason}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
        </section>
      )}

      {/* Optimization Results */}
      {result && (
        <div className="space-y-6">
          {/* Geography-Aware Trip Recommendation Banner */}
          {result.trip_recommendation && (
            <section className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-5 py-4 shadow-xs">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-emerald-600 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-white">
                      Recommended Trip
                    </span>
                    {result.trip_recommendation.same_retail_park &&
                      result.trip_recommendation.retail_park_label && (
                        <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-semibold text-emerald-900 ring-1 ring-emerald-200">
                          {result.trip_recommendation.retail_park_label}
                          {result.trip_recommendation.total_distance_km !==
                            null &&
                          result.trip_recommendation.retailer_slugs.length > 1
                            ? ` · ~${Math.round(
                                result.trip_recommendation.total_distance_km *
                                  1000
                              )} m walk`
                            : ""}
                        </span>
                      )}
                    {!result.trip_recommendation.same_retail_park &&
                      result.trip_recommendation.total_distance_km !== null &&
                      result.trip_recommendation.retailer_slugs.length > 1 && (
                        <span className="rounded-full bg-white px-2.5 py-0.5 text-[11px] font-semibold text-slate-700 ring-1 ring-slate-200">
                          ~{result.trip_recommendation.total_distance_km.toFixed(1)}{" "}
                          km between stops
                        </span>
                      )}
                  </div>
                  <p className="text-sm font-semibold text-emerald-950">
                    {result.trip_recommendation.retailer_names.join(" → ")} —{" "}
                    {formatRon(result.trip_recommendation.total_ron)}
                  </p>
                  <p className="text-xs text-emerald-900">
                    {result.trip_recommendation.reason}
                  </p>
                </div>
                {result.trip_recommendation.savings_vs_single_ron > 0 && (
                  <div className="rounded-lg bg-white px-3 py-2 text-right ring-1 ring-emerald-200">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700">
                      Net Savings vs 1 Store
                    </p>
                    <p className="text-base font-bold text-emerald-800">
                      -{formatRon(result.trip_recommendation.savings_vs_single_ron)}
                    </p>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* 1-Store vs 2-Store vs 3-Store Trip Comparison Cards */}
          <section className="grid gap-4 md:grid-cols-3">
            {/* 1 Store Trip */}
            <button
              type="button"
              onClick={() => setActiveView("single")}
              className={`rounded-xl border-2 bg-white p-5 text-left shadow-xs transition ${
                activeView === "single"
                  ? "border-emerald-500 ring-2 ring-emerald-100"
                  : "border-slate-200 hover:border-slate-300"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                      1 Store (Single Trip)
                    </p>
                    {result.trip_recommendation?.recommended_mode ===
                      "single" && (
                      <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
                        Recommended
                      </span>
                    )}
                  </div>
                  <h3 className="mt-1 text-lg font-bold text-slate-900">
                    {result.best_single_store
                      ? result.best_single_store.retailer_name
                      : "No match"}
                  </h3>
                </div>
                <div className="text-right">
                  <p className="text-xl font-bold text-slate-900">
                    {result.best_single_store
                      ? formatRon(result.best_single_store.total_ron)
                      : "—"}
                  </p>
                </div>
              </div>
              {result.best_single_store && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-1 border-t border-slate-100 pt-2.5 text-xs text-slate-600">
                  <span>
                    {result.best_single_store.matched_items_count}/
                    {result.requested_items.length} items matched
                  </span>
                  {result.best_single_store.promo_savings_ron > 0 && (
                    <span className="font-medium text-emerald-700">
                      -{formatRon(result.best_single_store.promo_savings_ron)}{" "}
                      promos
                    </span>
                  )}
                </div>
              )}
            </button>

            {/* 2 Stores One After Another */}
            <button
              type="button"
              onClick={() => setActiveView("two")}
              className={`rounded-xl border-2 bg-white p-5 text-left shadow-xs transition ${
                activeView === "two"
                  ? "border-emerald-500 ring-2 ring-emerald-100"
                  : "border-slate-200 hover:border-slate-300"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">
                      2 Stores (One After Another)
                    </p>
                    {result.trip_recommendation?.recommended_mode === "two" && (
                      <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
                        Recommended
                      </span>
                    )}
                  </div>
                  <h3 className="mt-1 text-lg font-bold text-slate-900">
                    {result.best_two_store_basket
                      ? result.best_two_store_basket.by_retailer
                          .map((b) => b.retailer_name)
                          .join(" → ")
                      : "No match"}
                  </h3>
                </div>
                <div className="text-right">
                  <p className="text-xl font-bold text-emerald-700">
                    {result.best_two_store_basket
                      ? formatRon(result.best_two_store_basket.total_ron)
                      : "—"}
                  </p>
                </div>
              </div>
              {result.best_two_store_basket && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-1 border-t border-slate-100 pt-2.5 text-xs text-slate-600">
                  <span>
                    {result.best_two_store_basket.matched_items_count}/
                    {result.requested_items.length} items matched
                  </span>
                  {result.best_single_store &&
                    result.best_two_store_basket.matched_items_count ===
                      result.best_single_store.matched_items_count &&
                    result.best_single_store.total_ron -
                      result.best_two_store_basket.total_ron >
                      0.005 && (
                      <span className="font-semibold text-emerald-700">
                        Save{" "}
                        {formatRon(
                          result.best_single_store.total_ron -
                            result.best_two_store_basket.total_ron
                        )}{" "}
                        vs 1 store
                      </span>
                    )}
                </div>
              )}
            </button>

            {/* 3 Stores One After Another */}
            <button
              type="button"
              onClick={() => setActiveView("three")}
              className={`rounded-xl border-2 bg-white p-5 text-left shadow-xs transition ${
                activeView === "three"
                  ? "border-emerald-500 ring-2 ring-emerald-100"
                  : "border-slate-200 hover:border-slate-300"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="text-xs font-semibold uppercase tracking-wide text-indigo-700">
                      3 Stores (One After Another)
                    </p>
                    {result.trip_recommendation?.recommended_mode ===
                      "three" && (
                      <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
                        Recommended
                      </span>
                    )}
                  </div>
                  <h3 className="mt-1 text-lg font-bold text-slate-900">
                    {result.best_three_store_basket
                      ? result.best_three_store_basket.by_retailer
                          .map((b) => b.retailer_name)
                          .join(" → ")
                      : "No match"}
                  </h3>
                </div>
                <div className="text-right">
                  <p className="text-xl font-bold text-indigo-700">
                    {result.best_three_store_basket
                      ? formatRon(result.best_three_store_basket.total_ron)
                      : "—"}
                  </p>
                </div>
              </div>
              {result.best_three_store_basket && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-1 border-t border-slate-100 pt-2.5 text-xs text-slate-600">
                  <span>
                    {result.best_three_store_basket.matched_items_count}/
                    {result.requested_items.length} items matched
                  </span>
                  {result.best_single_store &&
                    result.best_three_store_basket.matched_items_count ===
                      result.best_single_store.matched_items_count &&
                    result.best_single_store.total_ron -
                      result.best_three_store_basket.total_ron >
                      0.005 && (
                      <span className="font-semibold text-indigo-700">
                        Save{" "}
                        {formatRon(
                          result.best_single_store.total_ron -
                            result.best_three_store_basket.total_ron
                        )}{" "}
                        vs 1 store
                      </span>
                    )}
                </div>
              )}
            </button>
          </section>

          {/* Per-Product Cheapest Equivalent Across Every Store */}
          {result.item_store_comparisons.length > 0 && (
            <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
              <div className="border-b border-slate-200 px-5 py-3.5">
                <h2 className="text-sm font-semibold text-slate-800">
                  Cheapest Equivalent in Each Store (by Requested Amount)
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Compares the lowest-priced equivalent product for your exact
                  quantity across every Ploiești chain, regardless of brand.
                </p>
              </div>
              <div className="divide-y divide-slate-100">
                {result.item_store_comparisons.map((comp) => (
                  <div key={comp.requested_item_id} className="p-4 sm:px-5">
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="rounded-md bg-slate-900 px-2 py-0.5 text-xs font-bold text-white">
                          {comp.requested_quantity} {comp.requested_unit}
                        </span>
                        <span className="text-sm font-semibold text-slate-900">
                          {comp.normalized_query}
                        </span>
                      </div>
                      {comp.has_cross_store_equivalent ? (
                        <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800 ring-1 ring-emerald-200">
                          Comparable across {comp.comparable_store_count} stores
                        </span>
                      ) : comp.comparable_store_count === 1 ? (
                        <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-900 ring-1 ring-amber-200">
                          Only 1 store carries a match (no cross-store
                          equivalent yet)
                        </span>
                      ) : (
                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
                          No active match found
                        </span>
                      )}
                    </div>

                    {comp.cheapest_by_retailer.length > 0 && (
                      <div className="grid gap-2.5 sm:grid-cols-3">
                        {comp.cheapest_by_retailer.map((line, idx) => (
                          <div
                            key={`${comp.requested_item_id}-${line.retailer_slug}`}
                            className={`rounded-lg border p-3 ${
                              idx === 0
                                ? "border-emerald-400 bg-emerald-50/50"
                                : "border-slate-200 bg-slate-50/40"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-1">
                              <span className="text-xs font-bold uppercase text-slate-800">
                                {line.retailer_slug}
                              </span>
                              {idx === 0 && (
                                <span className="rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
                                  Cheapest
                                </span>
                              )}
                            </div>
                            <p className="mt-1 line-clamp-2 text-xs font-medium text-slate-800">
                              {line.matched_title}
                            </p>
                            <div className="mt-2 flex items-baseline justify-between gap-1">
                              <span className="text-base font-bold text-slate-900">
                                {formatRon(line.line_total_ron)}
                              </span>
                              <span className="text-[11px] text-slate-500">
                                {line.normalized_unit_price_ron.toFixed(2)} RON/
                                {line.normalized_unit}
                              </span>
                            </div>
                            <p className="mt-0.5 text-[10px] text-slate-500">
                              {line.packs_to_buy} ×{" "}
                              {formatRon(line.unit_price_ron)} (
                              {line.fulfilled_quantity} {line.fulfilled_unit})
                              {line.loyalty_required && line.loyalty_program
                                ? ` · ${line.loyalty_program}`
                                : ""}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* All 3 Value Centre Chains Ranking Strip */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
              All Ploiești Value Centre Chains — Single-Store Totals
            </h2>
            <div className="grid gap-3 sm:grid-cols-3">
              {result.single_store_rankings.map((store, idx) => (
                <div
                  key={store.retailer_slug}
                  className={`rounded-lg border p-3 ${
                    idx === 0 && store.matched_items_count > 0
                      ? "border-emerald-300 bg-emerald-50/40"
                      : "border-slate-200 bg-slate-50/50"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-900">
                      {store.retailer_name}
                    </span>
                    <span className="text-xs text-slate-500">
                      {store.matched_items_count}/{result.requested_items.length}
                    </span>
                  </div>
                  <p className="mt-1 text-lg font-bold text-slate-900">
                    {store.matched_items_count > 0
                      ? formatRon(store.total_ron)
                      : "—"}
                  </p>
                  {store.missing_item_ids.length > 0 && (
                    <p className="mt-0.5 text-[11px] text-amber-800">
                      Missing {store.missing_item_ids.length} item(s)
                    </p>
                  )}
                </div>
              ))}
            </div>
          </section>

          {/* Comparison Table */}
          <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
              <h2 className="text-sm font-semibold text-slate-800">
                Line-by-Line Price Breakdown
              </h2>
              <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setActiveView("single")}
                  className={`rounded-md px-3 py-1.5 transition ${
                    activeView === "single"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  1 Store ({result.best_single_store?.retailer_name ?? "—"})
                </button>
                <button
                  type="button"
                  onClick={() => setActiveView("two")}
                  className={`rounded-md px-3 py-1.5 transition ${
                    activeView === "two"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  2 Stores
                </button>
                <button
                  type="button"
                  onClick={() => setActiveView("three")}
                  className={`rounded-md px-3 py-1.5 transition ${
                    activeView === "three"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  3 Stores
                </button>
              </div>
            </div>

            {activeLines.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500">
                No matched items to display yet. Clarify ambiguous items above
                or try another grocery query.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                  <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-4 py-3">Requested</th>
                      <th className="px-4 py-3">Matched Offer &amp; Store</th>
                      <th className="px-4 py-3">Qty</th>
                      <th className="px-4 py-3">Line Total</th>
                      <th className="px-4 py-3">Unit Price</th>
                      <th className="px-4 py-3">Conditions &amp; Scope</th>
                      <th className="px-4 py-3">Last Updated / Valid To</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {activeLines.map((line) => {
                      const altCount =
                        searchMatchesByItemId[line.requested_item_id]
                          ?.candidates.length ?? 0;

                      return (
                        <tr
                          key={`${line.requested_item_id}-${line.offer_external_id}`}
                          className="hover:bg-slate-50/70"
                        >
                          <td className="px-4 py-3 font-medium text-slate-900">
                            <div>{line.raw_text}</div>
                            {altCount >= 2 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenPickerItemIds((prev) => ({
                                    ...prev,
                                    [line.requested_item_id]: true,
                                  }))
                                }
                                className="mt-1 text-[11px] font-semibold text-indigo-700 hover:underline"
                              >
                                Change product ({altCount} options)
                              </button>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-medium text-slate-900">
                              {line.matched_title}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                              <span className="font-semibold uppercase text-slate-700">
                                {line.retailer_slug}
                              </span>
                              <span>·</span>
                              <span>
                                {line.match_type === "store_brand_equivalent"
                                  ? "Store-brand equiv."
                                  : line.match_type === "exact"
                                    ? "Exact brand"
                                    : "Best match"}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-700">
                            <div>
                              {line.fulfilled_quantity} {line.fulfilled_unit}
                            </div>
                            <div className="text-slate-500">
                              ({line.packs_to_buy} ×{" "}
                              {formatRon(line.unit_price_ron)})
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <div className="font-semibold text-slate-900">
                              {formatRon(line.line_total_ron)}
                            </div>
                            {line.line_savings_ron > 0 && (
                              <div className="text-xs text-slate-500">
                                <span className="line-through">
                                  {formatRon(line.regular_line_total_ron)}
                                </span>{" "}
                                <span className="font-medium text-emerald-700">
                                  (-{formatRon(line.line_savings_ron)})
                                </span>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-700">
                            {line.normalized_unit_price_ron.toFixed(2)} RON/
                            {line.normalized_unit}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap gap-1">
                              {line.loyalty_required && line.loyalty_program && (
                                <span className="rounded bg-indigo-100 px-2 py-0.5 text-[11px] font-semibold text-indigo-900">
                                  {line.loyalty_program}
                                </span>
                              )}
                              {line.promo_type === "multi_buy" && (
                                <span className="rounded bg-purple-100 px-2 py-0.5 text-[11px] font-semibold text-purple-900">
                                  Multi-buy
                                </span>
                              )}
                              {line.promo_type === "weekend_special" && (
                                <span className="rounded bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-900">
                                  Weekend special
                                </span>
                              )}
                              <span
                                className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                                  line.source_type === "flyer_ocr" ||
                                  line.source_type === "web_catalog" ||
                                  line.source_type === "receipt_verified" ||
                                  line.source_type === "official_feed"
                                    ? "bg-blue-100 text-blue-900"
                                    : "bg-slate-100 text-slate-600"
                                }`}
                              >
                                {line.source_type === "flyer_ocr"
                                  ? "Flyer OCR"
                                  : line.source_type === "web_catalog"
                                    ? "Live Web"
                                    : line.source_type === "receipt_verified"
                                      ? "Receipt verified"
                                      : line.source_type === "fixture"
                                        ? "Fixture"
                                        : line.source_type}
                              </span>
                              <span
                                className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                                  line.store_scope === "branch_verified"
                                    ? "bg-emerald-100 text-emerald-900"
                                    : line.store_scope === "ploiesti_city_flyer"
                                      ? "bg-slate-100 text-slate-700"
                                      : "bg-amber-100 text-amber-900"
                                }`}
                              >
                                {formatScopeLabel(line.store_scope)}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-600">
                            <div>Upd: {formatTimestamp(line.fetched_at)}</div>
                            <div className="text-slate-500">
                              Exp: {formatTimestamp(line.valid_to)}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Provenance, Staleness, Confidence & Loyalty Warnings */}
          {result.warnings.length > 0 && (
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
              <h2 className="mb-3 text-sm font-semibold text-slate-800">
                Price Accuracy &amp; Freshness Notices ({result.warnings.length})
              </h2>
              <ul className="space-y-2 text-xs">
                {result.warnings.map((warning, idx) => (
                  <li
                    key={`${warning.code}-${warning.item_id ?? "all"}-${idx}`}
                    className={`rounded-lg border px-3 py-2 ${
                      warning.severity === "critical"
                        ? "border-red-200 bg-red-50 text-red-900"
                        : warning.severity === "warning"
                          ? "border-amber-200 bg-amber-50 text-amber-950"
                          : "border-slate-200 bg-slate-50 text-slate-700"
                    }`}
                  >
                    <span className="mr-2 font-semibold uppercase">
                      [{warning.code.replaceAll("_", " ")}]
                    </span>
                    {warning.message}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
