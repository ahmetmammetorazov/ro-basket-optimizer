"use client";

import { useEffect, useMemo, useState } from "react";
import type { DataSourceMode } from "@/config/location";
import type {
  BasketOptimizationResult,
  ClarificationChip,
  MatchedBasketLine,
  MeasurementUnit,
  ParsedListItem,
  RetailerSlug,
  StoreBranch,
} from "@/domain";
import type { CatalogHealthReport } from "@/services/ledger";
import { applyClarificationChip } from "@/services/parser";
import {
  ProductPickerModal,
  type PickerCandidateOption,
} from "./ProductPickerModal";
import {
  formatInt,
  formatRon,
  formatRoTimestamp,
  RETAILER_THEME,
} from "./retailerBranding";
import { RetailerHealthStrip } from "./RetailerHealthStrip";

const STORAGE_KEY = "cos-optimizer-ploiesti-list-v2";

const PRESET_LISTS: ReadonlyArray<{
  id: string;
  label: string;
  list: string;
}> = [
  {
    id: "weekly",
    label: "Weekly Family",
    list: "1 kg piept de pui, 2 L lapte, 30 buc oua, 1,5 L Coca-Cola, 200 g unt, 1 kg cartofi",
  },
  {
    id: "protein",
    label: "High Protein",
    list: "1 kg piept de pui, 30 buc oua, 500 g iaurt grecesc, 300 g telemea, 2 L lapte",
  },
  {
    id: "essentials",
    label: "Quick Essentials",
    list: "2 L lapte, 10 buc oua, 1 L ulei, 1 kg zahar, 200 g unt",
  },
];

const QUICK_STAPLES: ReadonlyArray<{ label: string; entry: string }> = [
  { label: "1 kg Piept de pui", entry: "1 kg piept de pui" },
  { label: "2 L Lapte", entry: "2 L lapte" },
  { label: "30 buc Ouă", entry: "30 buc oua" },
  { label: "1,5 L Coca-Cola", entry: "1,5 L Coca-Cola" },
  { label: "200 g Unt", entry: "200 g unt" },
  { label: "1 kg Cartofi", entry: "1 kg cartofi" },
  { label: "1 L Ulei", entry: "1 L ulei" },
  { label: "500 g Paste", entry: "500 g paste" },
  { label: "400 g Iaurt", entry: "400 g iaurt" },
];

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

interface ItemSearchMatchDto {
  isAmbiguousMatch: boolean;
  ambiguityHint: string | null;
  aiReranked: boolean;
  selectedOfferId: string | null;
  candidates: PickerCandidateOption[];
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

function splitRawEntries(raw: string): string[] {
  return raw
    .split(/\r?\n|;|(?<!\d),|,(?!\d)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function formatScopeBadge(scope: MatchedBasketLine["store_scope"]): string {
  switch (scope) {
    case "branch_verified":
      return "Branch verified";
    case "ploiesti_city_flyer":
      return "Ploiești Value Centre";
    case "chain_flyer_unverified_local":
      return "Chain flyer";
  }
}

export function BasketOptimizerWorkbench({
  initialStores,
  initialCatalogMeta,
  initialHealth,
}: BasketOptimizerWorkbenchProps) {
  const [rawInput, setRawInput] = useState(PRESET_LISTS[0]!.list);
  const [inputMode, setInputMode] = useState<"builder" | "bulk">("builder");
  const [quickQty, setQuickQty] = useState("1");
  const [quickUnit, setQuickUnit] = useState<MeasurementUnit>("kg");
  const [quickName, setQuickName] = useState("");

  const [includeLoyaltyPromos, setIncludeLoyaltyPromos] = useState(true);
  const [ignoreBrands, setIgnoreBrands] = useState(true);
  const [useAiSearch, setUseAiSearch] = useState(false);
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
  const [activePickerItemId, setActivePickerItemId] = useState<string | null>(
    null
  );
  const [missingQuantityItems, setMissingQuantityItems] = useState<
    MissingQuantityItemDto[]
  >([]);

  const [activeView, setActiveView] = useState<"single" | "two" | "three">(
    "two"
  );
  const [activeResultTab, setActiveResultTab] = useState<
    "plan" | "matrix" | "notices"
  >("plan");
  const [checkedLineKeys, setCheckedLineKeys] = useState<
    Record<string, boolean>
  >({});
  const [copiedNotice, setCopiedNotice] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Restore saved shopping list client-side only (hydration-safe)
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved && saved.trim().length > 0) {
        setRawInput(saved);
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  useEffect(() => {
    try {
      if (rawInput.trim().length > 0) {
        window.localStorage.setItem(STORAGE_KEY, rawInput);
      }
    } catch {
      // Ignore storage errors
    }
  }, [rawInput]);

  const draftEntries = useMemo(() => splitRawEntries(rawInput), [rawInput]);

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
      if (payload.rawInput !== undefined) {
        setCheckedLineKeys({});
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unexpected error optimizing list."
      );
    } finally {
      setLoading(false);
    }
  }

  function handleAddQuickItem(event: React.FormEvent) {
    event.preventDefault();
    const cleanedName = quickName.trim();
    const cleanedQty = quickQty.trim().replace(",", ".");
    if (!cleanedName || !cleanedQty) return;
    const entry = `${cleanedQty} ${quickUnit} ${cleanedName}`;
    const nextRaw = rawInput.trim() ? `${rawInput.trim()}, ${entry}` : entry;
    setRawInput(nextRaw);
    setQuickName("");
  }

  function handleAppendStaple(entry: string) {
    const nextRaw = rawInput.trim() ? `${rawInput.trim()}, ${entry}` : entry;
    setRawInput(nextRaw);
  }

  function handleRemoveDraftEntry(indexToRemove: number) {
    const nextEntries = draftEntries.filter((_, i) => i !== indexToRemove);
    setRawInput(nextEntries.join(", "));
  }

  function handleLoadPreset(list: string) {
    setRawInput(list);
    setSelectedOfferIds({});
    void runOptimization({ rawInput: list, pinnedOffers: {} });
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

  function handleSubmit() {
    if (!rawInput.trim()) return;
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
    } else {
      delete nextPinned[itemId];
    }
    setActivePickerItemId(null);
    setSelectedOfferIds(nextPinned);
    void runOptimization({ items: parsedItems, pinnedOffers: nextPinned });
  }

  function handleRemoveParsedItem(itemId: string) {
    const remaining = parsedItems.filter((item) => item.id !== itemId);
    const nextPinned = { ...selectedOfferIds };
    delete nextPinned[itemId];
    setSelectedOfferIds(nextPinned);
    setParsedItems(remaining);
    setRawInput(remaining.map((r) => r.raw_text).join(", "));
    if (remaining.length === 0) {
      setResult(null);
      setSearchMatchesByItemId({});
      return;
    }
    void runOptimization({ items: remaining, pinnedOffers: nextPinned });
  }

  function handleIgnoreBrandsChange(nextIgnore: boolean) {
    setIgnoreBrands(nextIgnore);
    if (parsedItems.length > 0 && result) {
      void runOptimization({
        items: parsedItems,
        ignoreBrandsFlag: nextIgnore,
      });
    }
  }

  function handleLoyaltyToggle(checked: boolean) {
    setIncludeLoyaltyPromos(checked);
    if (parsedItems.length > 0 && result) {
      void runOptimization({ items: parsedItems, includeLoyalty: checked });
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

  // Group active trip lines by retailer stop for the Store-by-Store Shopping Plan
  const activeStoreBuckets = useMemo((): Array<{
    retailer_slug: RetailerSlug;
    retailer_name: string;
    subtotal_ron: number;
    lines: MatchedBasketLine[];
  }> => {
    if (!result) return [];
    if (activeView === "single") {
      if (!result.best_single_store) return [];
      return [
        {
          retailer_slug: result.best_single_store.retailer_slug,
          retailer_name: result.best_single_store.retailer_name,
          subtotal_ron: result.best_single_store.total_ron,
          lines: result.best_single_store.lines,
        },
      ];
    }
    const split =
      activeView === "two"
        ? (result.best_two_store_basket ?? result.best_split_basket)
        : (result.best_three_store_basket ?? result.best_split_basket);
    if (!split) return [];
    return split.by_retailer.map((b) => ({
      retailer_slug: b.retailer_slug,
      retailer_name: b.retailer_name,
      subtotal_ron: b.subtotal_ron,
      lines: b.lines,
    }));
  }, [result, activeView]);

  const activeTotalRon = useMemo(() => {
    if (!result) return 0;
    if (activeView === "single") return result.best_single_store?.total_ron ?? 0;
    if (activeView === "two")
      return (
        result.best_two_store_basket?.total_ron ??
        result.best_split_basket?.total_ron ??
        0
      );
    return (
      result.best_three_store_basket?.total_ron ??
      result.best_split_basket?.total_ron ??
      0
    );
  }, [result, activeView]);

  const totalActiveLines = useMemo(
    () => activeStoreBuckets.reduce((sum, b) => sum + b.lines.length, 0),
    [activeStoreBuckets]
  );

  const checkedCount = useMemo(
    () =>
      activeStoreBuckets.reduce(
        (sum, b) =>
          sum +
          b.lines.filter(
            (l) =>
              checkedLineKeys[`${l.requested_item_id}-${l.offer_external_id}`]
          ).length,
        0
      ),
    [activeStoreBuckets, checkedLineKeys]
  );

  async function handleCopyShoppingPlan() {
    if (activeStoreBuckets.length === 0) return;
    const lines: string[] = [
      `🛒 Ploiești Value Centre Shopping Plan — Total: ${formatRon(activeTotalRon)}`,
      "",
    ];
    activeStoreBuckets.forEach((bucket, idx) => {
      lines.push(
        `Stop ${idx + 1}: ${bucket.retailer_name} (${formatRon(bucket.subtotal_ron)})`
      );
      for (const line of bucket.lines) {
        const loyalty =
          line.loyalty_required && line.loyalty_program
            ? ` [${line.loyalty_program}]`
            : "";
        lines.push(
          `  ☐ ${line.matched_title} — ${line.packs_to_buy} × ${formatRon(line.unit_price_ron)} = ${formatRon(line.line_total_ron)}${loyalty}`
        );
      }
      lines.push("");
    });
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopiedNotice(true);
      setTimeout(() => setCopiedNotice(false), 2200);
    } catch {
      // Clipboard unavailable
    }
  }

  const activePickerItem = activePickerItemId
    ? parsedItems.find((i) => i.id === activePickerItemId) ?? null
    : null;
  const activePickerMatch = activePickerItemId
    ? searchMatchesByItemId[activePickerItemId] ?? null
    : null;

  const totalSkusDisplay =
    catalogMeta.liveOfferCount > 0
      ? catalogMeta.liveOfferCount
      : initialHealth.total_live_offers;

  return (
    <div className="min-h-screen pb-16">
      {/* Sticky Top Navigation Bar */}
      <nav className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-sm">
              <svg
                className="h-5 w-5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="9" cy="21" r="1" />
                <circle cx="20" cy="21" r="1" />
                <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" />
              </svg>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base font-extrabold tracking-tight text-slate-900">
                  Coș Optimizer
                </span>
                <span className="hidden rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 ring-1 ring-emerald-200 sm:inline-flex">
                  Ploiești Value Centre · RON
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                Carrefour · Kaufland · Lidl
                {totalSkusDisplay > 0
                  ? ` · ${formatInt(totalSkusDisplay)} live products`
                  : ""}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {result && activeStoreBuckets.length > 0 && (
              <button
                type="button"
                onClick={handleCopyShoppingPlan}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-2xs transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-900"
              >
                {copiedNotice ? (
                  <>
                    <svg
                      className="h-3.5 w-3.5 text-emerald-600"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                    >
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                    Copied!
                  </>
                ) : (
                  <>
                    <svg
                      className="h-3.5 w-3.5 text-slate-500"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                    >
                      <rect x="9" y="9" width="13" height="13" rx="2" />
                      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                    </svg>
                    Copy Plan
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </nav>

      <div className="mx-auto max-w-6xl space-y-6 px-4 pt-6 sm:px-6 lg:px-8">
        {/* Live Retailer Health & Catalog Freshness Bar */}
        <RetailerHealthStrip initialHealth={initialHealth} />

        {/* Empty Live Catalog Warning */}
        {catalogMeta.dataSourceMode === "live" &&
          catalogMeta.liveOfferCount === 0 && (
            <section className="rounded-2xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-950">
              <p className="font-semibold">
                No live Ploiești Value Centre products synced yet.
              </p>
              <p className="mt-1 text-xs text-blue-900">
                Run{" "}
                <code className="rounded bg-white px-1.5 py-0.5 font-mono">
                  npm.cmd run scrape:full
                </code>{" "}
                to pull live grocery &amp; personal care catalogs.
              </p>
            </section>
          )}

        {/* Shopping List Builder Card */}
        <section className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-sm">
          {/* Builder Header & Mode Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
            <div>
              <h1 className="text-lg font-extrabold tracking-tight text-slate-900 sm:text-xl">
                Build your shopping list
              </h1>
              <p className="mt-0.5 text-xs text-slate-500">
                Add quantity &amp; item to compare exact checkout totals across{" "}
                {initialStores.map((s) => RETAILER_THEME[s.retailer_slug].name).join(", ")}{" "}
                at Ploiești Value Centre.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-xl bg-slate-100 p-1 text-xs font-semibold">
                <button
                  type="button"
                  onClick={() => setInputMode("builder")}
                  className={`rounded-lg px-3 py-1.5 transition ${
                    inputMode === "builder"
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Quick Builder
                </button>
                <button
                  type="button"
                  onClick={() => setInputMode("bulk")}
                  className={`rounded-lg px-3 py-1.5 transition ${
                    inputMode === "bulk"
                      ? "bg-white text-slate-900 shadow-xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Paste / Bulk Edit
                </button>
              </div>
            </div>
          </div>

          <div className="space-y-5 p-5">
            {/* Preset Baskets */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Presets:
              </span>
              {PRESET_LISTS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleLoadPreset(preset.list)}
                  className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-semibold text-slate-700 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-900"
                >
                  {preset.label}
                </button>
              ))}
              {draftEntries.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setRawInput("");
                    setParsedItems([]);
                    setResult(null);
                    setError(null);
                  }}
                  className="ml-auto text-xs font-medium text-slate-400 transition hover:text-rose-600"
                >
                  Clear list
                </button>
              )}
            </div>

            {inputMode === "builder" ? (
              <div className="space-y-4">
                {/* Structured Quick-Add Input Row */}
                <form
                  onSubmit={handleAddQuickItem}
                  className="grid grid-cols-12 gap-2"
                >
                  <input
                    type="text"
                    inputMode="decimal"
                    value={quickQty}
                    onChange={(e) => setQuickQty(e.target.value)}
                    aria-label="Quantity"
                    placeholder="Qty"
                    className="col-span-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2.5 text-center font-mono text-sm font-semibold text-slate-900 focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-100 sm:col-span-2"
                  />
                  <select
                    value={quickUnit}
                    onChange={(e) =>
                      setQuickUnit(e.target.value as MeasurementUnit)
                    }
                    aria-label="Measurement unit"
                    className="col-span-3 rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-2.5 text-sm font-semibold text-slate-800 focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-100 sm:col-span-2"
                  >
                    <option value="kg">kg</option>
                    <option value="g">g</option>
                    <option value="l">L</option>
                    <option value="ml">ml</option>
                    <option value="buc">buc</option>
                    <option value="pack">pack</option>
                  </select>
                  <input
                    type="text"
                    value={quickName}
                    onChange={(e) => setQuickName(e.target.value)}
                    placeholder="Add product (e.g. piept de pui, Coca-Cola, oua...)"
                    className="col-span-6 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-100 sm:col-span-6"
                  />
                  <button
                    type="submit"
                    disabled={!quickName.trim()}
                    className="col-span-12 rounded-xl bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 sm:col-span-2"
                  >
                    + Add
                  </button>
                </form>

                {/* Active Draft Chips */}
                {draftEntries.length > 0 ? (
                  <div className="flex flex-wrap gap-2 rounded-xl border border-slate-100 bg-slate-50/70 p-3">
                    {draftEntries.map((entry, idx) => (
                      <span
                        key={`${entry}-${idx}`}
                        className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white py-1 pl-3 pr-2 text-xs font-semibold text-slate-800 shadow-2xs"
                      >
                        <span>{entry}</span>
                        <button
                          type="button"
                          onClick={() => handleRemoveDraftEntry(idx)}
                          aria-label={`Remove ${entry}`}
                          className="flex h-4 w-4 items-center justify-center rounded-full text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-slate-200 p-4 text-center text-xs text-slate-400">
                    Your list is empty — add an item above or click a popular
                    staple below.
                  </div>
                )}

                {/* 1-Click Popular Staples */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-[11px] font-semibold text-slate-400">
                    Quick add:
                  </span>
                  {QUICK_STAPLES.map((staple) => (
                    <button
                      key={staple.entry}
                      type="button"
                      onClick={() => handleAppendStaple(staple.entry)}
                      className="rounded-lg border border-slate-200/80 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-900"
                    >
                      + {staple.label}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div>
                <textarea
                  id="grocery-list-input"
                  rows={3}
                  value={rawInput}
                  onChange={(e) => setRawInput(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      handleSubmit();
                    }
                  }}
                  placeholder="e.g. 1 kg piept de pui, 2 L lapte, 30 buc oua, 1,5 L Coca-Cola, 200 g unt"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-4 py-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-emerald-100"
                />
                <p className="mt-1.5 text-[11px] text-slate-400">
                  Separate items with commas or new lines. Include a quantity on
                  each item (Ctrl+Enter to compare).
                </p>
              </div>
            )}

            {/* Strategy Controls & Primary CTA */}
            <div className="flex flex-col gap-4 border-t border-slate-100 pt-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-wrap items-center gap-2.5">
                {/* Brand Matching Segmented Switch */}
                <div className="inline-flex rounded-xl bg-slate-100 p-1 text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => handleIgnoreBrandsChange(true)}
                    className={`rounded-lg px-2.5 py-1.5 transition ${
                      ignoreBrands
                        ? "bg-white text-emerald-800 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Cheapest (Any Brand)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleIgnoreBrandsChange(false)}
                    className={`rounded-lg px-2.5 py-1.5 transition ${
                      !ignoreBrands
                        ? "bg-white text-slate-900 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Exact Brand Only
                  </button>
                </div>

                {/* Loyalty Toggle Pill */}
                <button
                  type="button"
                  onClick={() => handleLoyaltyToggle(!includeLoyaltyPromos)}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                    includeLoyaltyPromos
                      ? "border-indigo-200 bg-indigo-50 text-indigo-800"
                      : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      includeLoyaltyPromos ? "bg-indigo-500" : "bg-slate-300"
                    }`}
                  />
                  Loyalty Cards
                </button>

                {/* AI Rerank Toggle Pill */}
                <button
                  type="button"
                  onClick={() => handleAiSearchToggle(!useAiSearch)}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition ${
                    useAiSearch
                      ? "border-violet-200 bg-violet-50 text-violet-800"
                      : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      useAiSearch ? "bg-violet-500" : "bg-slate-300"
                    }`}
                  />
                  AI Rerank
                </button>

                {/* Min Extra-Stop Savings Selector */}
                <div className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1 text-xs">
                  <span className="text-slate-500">Extra stop min:</span>
                  <select
                    aria-label="Minimum savings per extra store stop"
                    value={minSavingsPerExtraStop}
                    onChange={(e) =>
                      handleMinSavingsChange(Number(e.target.value))
                    }
                    className="bg-transparent font-mono text-xs font-bold text-slate-800 focus:outline-none"
                  >
                    <option value={0}>0 RON</option>
                    <option value={3}>3 RON</option>
                    <option value={5}>5 RON</option>
                    <option value={10}>10 RON</option>
                  </select>
                </div>
              </div>

              <button
                type="button"
                onClick={handleSubmit}
                disabled={loading || !rawInput.trim()}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 px-6 py-3 text-sm font-bold text-white shadow-sm transition hover:from-emerald-700 hover:to-teal-700 active:scale-[0.99] disabled:cursor-not-allowed disabled:from-slate-300 disabled:to-slate-300"
              >
                {loading ? (
                  <>
                    <svg
                      className="h-4 w-4 animate-spin"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                    >
                      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                    </svg>
                    Comparing Stores...
                  </>
                ) : (
                  <>
                    Find Cheapest Basket
                    <span aria-hidden="true">→</span>
                  </>
                )}
              </button>
            </div>

            {/* Error & Missing Quantity Quick-Fix */}
            {error && (
              <div className="rounded-xl border border-rose-200 bg-rose-50/90 p-4 text-sm text-rose-900">
                <p className="font-semibold">{error}</p>
                {missingQuantityItems.length > 0 && (
                  <div className="mt-3 space-y-2 border-t border-rose-200/70 pt-3">
                    <p className="text-xs font-semibold text-rose-950">
                      Click a quantity to fix instantly:
                    </p>
                    {missingQuantityItems.map((missing) => (
                      <div
                        key={missing.id}
                        className="flex flex-wrap items-center gap-2 text-xs"
                      >
                        <span className="font-semibold text-rose-950">
                          &ldquo;{missing.raw_text}&rdquo; →
                        </span>
                        {missing.suggested_examples.map((suggestion) => (
                          <button
                            key={suggestion}
                            type="button"
                            onClick={() =>
                              handleQuickFixQuantity(
                                missing.raw_text,
                                suggestion
                              )
                            }
                            className="rounded-lg border border-rose-300 bg-white px-2.5 py-1 text-xs font-semibold text-rose-900 shadow-2xs transition hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-900"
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

            {/* Broad Category Clarification Chips (e.g. "dairy products") */}
            {parsedItems
              .filter((item) => item.is_ambiguous)
              .map((ambiguousItem) => (
                <div
                  key={`clarify-${ambiguousItem.id}`}
                  className="rounded-xl border border-amber-200 bg-amber-50/80 p-4"
                >
                  <p className="text-xs font-bold text-amber-950">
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
                        className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-950 shadow-2xs transition hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-900"
                      >
                        + {chip.label}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
          </div>
        </section>

        {/* Skeleton Loading State */}
        {loading && !result && (
          <div className="space-y-4 animate-pulse">
            <div className="h-32 rounded-2xl bg-slate-200/80" />
            <div className="grid gap-4 md:grid-cols-3">
              <div className="h-28 rounded-2xl bg-slate-200/70" />
              <div className="h-28 rounded-2xl bg-slate-200/70" />
              <div className="h-28 rounded-2xl bg-slate-200/70" />
            </div>
            <div className="h-64 rounded-2xl bg-slate-200/60" />
          </div>
        )}

        {/* Optimization Results */}
        {result && (
          <div className="space-y-6">
            {/* Hero Geography-Aware Trip Recommendation Card */}
            {result.trip_recommendation && (
              <section className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-slate-900 via-emerald-950 to-teal-950 p-6 text-white shadow-lg">
                <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-emerald-500/15 blur-3xl" />
                <div className="relative flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-emerald-300 ring-1 ring-emerald-400/30">
                        Recommended Route
                      </span>
                      {result.trip_recommendation.same_retail_park &&
                        result.trip_recommendation.retail_park_label && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-3 py-1 text-[11px] font-semibold text-white/90">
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
                    </div>

                    {/* Visual Store Route Pills */}
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      {result.trip_recommendation.retailer_slugs.map(
                        (slug, idx) => {
                          const theme = RETAILER_THEME[slug];
                          return (
                            <div
                              key={`${slug}-${idx}`}
                              className="flex items-center gap-2"
                            >
                              <span
                                className={`inline-flex items-center gap-2 rounded-xl px-3.5 py-1.5 text-sm font-extrabold shadow-xs ${theme.accentBg} ${theme.accentText}`}
                              >
                                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-white/20 text-[10px]">
                                  {idx + 1}
                                </span>
                                {theme.name}
                              </span>
                              {idx <
                                result.trip_recommendation!.retailer_slugs
                                  .length -
                                  1 && (
                                <span className="text-emerald-400 font-bold">
                                  →
                                </span>
                              )}
                            </div>
                          );
                        }
                      )}
                    </div>

                    <p className="max-w-2xl text-sm leading-relaxed text-slate-300">
                      {result.trip_recommendation.reason}
                    </p>
                  </div>

                  {/* Hero Total & Savings Callout */}
                  <div className="flex items-end gap-4 rounded-2xl bg-white/8 px-5 py-4 ring-1 ring-white/12 md:flex-col md:items-end md:gap-1">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Estimated Basket Total
                      </p>
                      <p className="font-mono text-3xl font-extrabold tracking-tight text-white tabular-nums">
                        {formatRon(result.trip_recommendation.total_ron)}
                      </p>
                    </div>
                    {result.trip_recommendation.savings_vs_single_ron > 0 && (
                      <span className="inline-flex items-center rounded-full bg-emerald-500/20 px-2.5 py-1 font-mono text-xs font-bold text-emerald-300 ring-1 ring-emerald-400/30">
                        Save{" "}
                        {formatRon(
                          result.trip_recommendation.savings_vs_single_ron
                        )}{" "}
                        vs 1 store
                      </span>
                    )}
                  </div>
                </div>
              </section>
            )}

            {/* 1-Store vs 2-Store vs 3-Store Strategy Cards */}
            <section className="grid gap-4 md:grid-cols-3">
              {(
                [
                  {
                    mode: "single" as const,
                    eyebrow: "1 Store · Single Trip",
                    storesLabel: result.best_single_store
                      ? result.best_single_store.retailer_name
                      : "No match",
                    slugs: result.best_single_store
                      ? [result.best_single_store.retailer_slug]
                      : [],
                    totalRon: result.best_single_store?.total_ron ?? null,
                    matched: result.best_single_store?.matched_items_count ?? 0,
                    promoSavings:
                      result.best_single_store?.promo_savings_ron ?? 0,
                    deltaVsSingle: 0,
                  },
                  {
                    mode: "two" as const,
                    eyebrow: "2 Stores · Value Centre Walk",
                    storesLabel: result.best_two_store_basket
                      ? result.best_two_store_basket.by_retailer
                          .map((b) => b.retailer_name)
                          .join(" → ")
                      : "No match",
                    slugs:
                      result.best_two_store_basket?.by_retailer.map(
                        (b) => b.retailer_slug
                      ) ?? [],
                    totalRon: result.best_two_store_basket?.total_ron ?? null,
                    matched:
                      result.best_two_store_basket?.matched_items_count ?? 0,
                    promoSavings:
                      result.best_two_store_basket?.promo_savings_ron ?? 0,
                    deltaVsSingle:
                      result.best_single_store &&
                      result.best_two_store_basket &&
                      result.best_two_store_basket.matched_items_count ===
                        result.best_single_store.matched_items_count
                        ? Math.max(
                            0,
                            result.best_single_store.total_ron -
                              result.best_two_store_basket.total_ron
                          )
                        : 0,
                  },
                  {
                    mode: "three" as const,
                    eyebrow: "3 Stores · All Value Centre",
                    storesLabel: result.best_three_store_basket
                      ? result.best_three_store_basket.by_retailer
                          .map((b) => b.retailer_name)
                          .join(" → ")
                      : "No match",
                    slugs:
                      result.best_three_store_basket?.by_retailer.map(
                        (b) => b.retailer_slug
                      ) ?? [],
                    totalRon: result.best_three_store_basket?.total_ron ?? null,
                    matched:
                      result.best_three_store_basket?.matched_items_count ?? 0,
                    promoSavings:
                      result.best_three_store_basket?.promo_savings_ron ?? 0,
                    deltaVsSingle:
                      result.best_single_store &&
                      result.best_three_store_basket &&
                      result.best_three_store_basket.matched_items_count ===
                        result.best_single_store.matched_items_count
                        ? Math.max(
                            0,
                            result.best_single_store.total_ron -
                              result.best_three_store_basket.total_ron
                          )
                        : 0,
                  },
                ] as const
              ).map((card) => {
                const isSelected = activeView === card.mode;
                const isRecommended =
                  result.trip_recommendation?.recommended_mode === card.mode;

                return (
                  <button
                    key={card.mode}
                    type="button"
                    onClick={() => setActiveView(card.mode)}
                    className={`relative flex flex-col justify-between overflow-hidden rounded-2xl border-2 bg-white p-5 text-left transition ${
                      isSelected
                        ? "border-emerald-500 shadow-md ring-4 ring-emerald-500/10"
                        : "border-slate-200/90 shadow-xs hover:border-slate-300 hover:shadow-sm"
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                          {card.eyebrow}
                        </span>
                        {isRecommended && (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-800">
                            Best Value
                          </span>
                        )}
                      </div>

                      <div className="mt-2 flex items-baseline justify-between gap-2">
                        <h3 className="text-base font-extrabold text-slate-900">
                          {card.storesLabel}
                        </h3>
                        <span className="font-mono text-xl font-extrabold text-slate-900 tabular-nums">
                          {card.totalRon !== null
                            ? formatRon(card.totalRon)
                            : "—"}
                        </span>
                      </div>
                    </div>

                    <div className="mt-4 space-y-2 border-t border-slate-100 pt-3">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-medium text-slate-500">
                          {card.matched}/{result.requested_items.length} items
                          found
                        </span>
                        {card.deltaVsSingle > 0.005 ? (
                          <span className="font-mono font-bold text-emerald-700">
                            -{formatRon(card.deltaVsSingle)} vs 1 store
                          </span>
                        ) : card.promoSavings > 0.005 ? (
                          <span className="font-mono font-semibold text-emerald-700">
                            -{formatRon(card.promoSavings)} promos
                          </span>
                        ) : (
                          <span className="text-slate-400">Baseline</span>
                        )}
                      </div>
                      {/* Store color strip */}
                      {card.slugs.length > 0 && (
                        <div className="flex h-1.5 overflow-hidden rounded-full bg-slate-100">
                          {card.slugs.map((slug) => (
                            <div
                              key={slug}
                              className={`flex-1 ${RETAILER_THEME[slug].barColor}`}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </section>

            {/* Single-Store Chain Ranking Mini Strip */}
            <section className="grid gap-3 sm:grid-cols-3">
              {result.single_store_rankings.map((store, idx) => {
                const theme = RETAILER_THEME[store.retailer_slug];
                return (
                  <div
                    key={store.retailer_slug}
                    className={`flex items-center justify-between rounded-xl border px-4 py-3 ${
                      idx === 0 && store.matched_items_count > 0
                        ? "border-emerald-200 bg-emerald-50/50"
                        : "border-slate-200/80 bg-white"
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <span
                        className={`h-3 w-3 rounded-full ${theme.dotColor}`}
                      />
                      <div>
                        <p className="text-sm font-bold text-slate-900">
                          {store.retailer_name}
                          {idx === 0 && store.matched_items_count > 0 && (
                            <span className="ml-2 rounded bg-emerald-600 px-1.5 py-0.5 text-[9px] font-bold uppercase text-white">
                              #1 Single
                            </span>
                          )}
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {store.matched_items_count}/
                          {result.requested_items.length} matched
                          {store.missing_item_ids.length > 0
                            ? ` · ${store.missing_item_ids.length} missing`
                            : ""}
                        </p>
                      </div>
                    </div>
                    <span className="font-mono text-base font-extrabold text-slate-900 tabular-nums">
                      {store.matched_items_count > 0
                        ? formatRon(store.total_ron)
                        : "—"}
                    </span>
                  </div>
                );
              })}
            </section>

            {/* Tabbed Results Workspace */}
            <section className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-sm">
              {/* Tab Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/60 px-5 py-3">
                <div className="inline-flex rounded-xl bg-slate-200/70 p-1 text-xs font-bold">
                  <button
                    type="button"
                    onClick={() => setActiveResultTab("plan")}
                    className={`rounded-lg px-3.5 py-1.5 transition ${
                      activeResultTab === "plan"
                        ? "bg-white text-slate-900 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Shopping Plan ({totalActiveLines})
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveResultTab("matrix")}
                    className={`rounded-lg px-3.5 py-1.5 transition ${
                      activeResultTab === "matrix"
                        ? "bg-white text-slate-900 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    3-Store Price Matrix
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveResultTab("notices")}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 transition ${
                      activeResultTab === "notices"
                        ? "bg-white text-slate-900 shadow-xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    Accuracy &amp; Notices
                    {result.warnings.length > 0 && (
                      <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                        {result.warnings.length}
                      </span>
                    )}
                  </button>
                </div>

                {activeResultTab === "plan" && totalActiveLines > 0 && (
                  <div className="flex items-center gap-3 text-xs text-slate-500">
                    <span className="font-semibold text-slate-700 tabular-nums">
                      {checkedCount}/{totalActiveLines} in cart
                    </span>
                    <div className="h-2 w-20 overflow-hidden rounded-full bg-slate-200">
                      <div
                        className="h-full rounded-full bg-emerald-500 transition-all"
                        style={{
                          width: `${Math.round(
                            (checkedCount / totalActiveLines) * 100
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* TAB 1: Store-by-Store Shopping Plan with Aisle Checkboxes */}
              {activeResultTab === "plan" && (
                <div className="divide-y divide-slate-100">
                  {activeStoreBuckets.length === 0 ? (
                    <div className="p-10 text-center text-sm text-slate-500">
                      No matched items to display yet. Clarify ambiguous items
                      or try another search.
                    </div>
                  ) : (
                    activeStoreBuckets.map((bucket, stopIndex) => {
                      const theme = RETAILER_THEME[bucket.retailer_slug];
                      return (
                        <div key={bucket.retailer_slug} className="p-5">
                          {/* Store Stop Header */}
                          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2.5">
                              <span
                                className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-extrabold ${theme.accentBg} ${theme.accentText}`}
                              >
                                Stop {stopIndex + 1} · {bucket.retailer_name}
                              </span>
                              <span className="text-xs text-slate-500">
                                {bucket.lines.length}{" "}
                                {bucket.lines.length === 1 ? "item" : "items"} ·
                                Ploiești Value Centre
                              </span>
                            </div>
                            <span className="font-mono text-base font-extrabold text-slate-900 tabular-nums">
                              {formatRon(bucket.subtotal_ron)}
                            </span>
                          </div>

                          {/* Checklist Rows */}
                          <div className="space-y-2">
                            {bucket.lines.map((line) => {
                              const lineKey = `${line.requested_item_id}-${line.offer_external_id}`;
                              const isChecked = Boolean(
                                checkedLineKeys[lineKey]
                              );
                              const altCount =
                                searchMatchesByItemId[line.requested_item_id]
                                  ?.candidates.length ?? 0;
                              const isPinned = Boolean(
                                selectedOfferIds[line.requested_item_id]
                              );

                              return (
                                <div
                                  key={lineKey}
                                  className={`flex flex-col gap-3 rounded-xl border p-3.5 transition sm:flex-row sm:items-center sm:justify-between ${
                                    isChecked
                                      ? "border-emerald-200 bg-emerald-50/40 opacity-70"
                                      : "border-slate-200/80 bg-white hover:border-slate-300"
                                  }`}
                                >
                                  <div className="flex items-start gap-3">
                                    <button
                                      type="button"
                                      role="checkbox"
                                      aria-checked={isChecked}
                                      onClick={() =>
                                        setCheckedLineKeys((prev) => ({
                                          ...prev,
                                          [lineKey]: !prev[lineKey],
                                        }))
                                      }
                                      className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition ${
                                        isChecked
                                          ? "border-emerald-600 bg-emerald-600 text-white"
                                          : "border-slate-300 bg-white hover:border-emerald-500"
                                      }`}
                                    >
                                      {isChecked && (
                                        <svg
                                          className="h-3.5 w-3.5"
                                          viewBox="0 0 24 24"
                                          fill="none"
                                          stroke="currentColor"
                                          strokeWidth="3"
                                        >
                                          <path d="M20 6L9 17l-5-5" />
                                        </svg>
                                      )}
                                    </button>

                                    <div className="min-w-0">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-700">
                                          {line.raw_text}
                                        </span>
                                        {isPinned && (
                                          <span className="rounded-md bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                                            Pinned
                                          </span>
                                        )}
                                        {line.loyalty_required &&
                                          line.loyalty_program && (
                                            <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700 ring-1 ring-indigo-200">
                                              {line.loyalty_program}
                                            </span>
                                          )}
                                      </div>

                                      <p
                                        className={`mt-1 text-sm font-bold text-slate-900 ${
                                          isChecked ? "line-through" : ""
                                        }`}
                                      >
                                        {line.matched_title}
                                      </p>

                                      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-500">
                                        <span className="font-mono">
                                          {line.packs_to_buy} ×{" "}
                                          {formatRon(line.unit_price_ron)} (
                                          {line.fulfilled_quantity}{" "}
                                          {line.fulfilled_unit})
                                        </span>
                                        <span className="text-slate-300">·</span>
                                        <span className="font-mono">
                                          {line.normalized_unit_price_ron.toFixed(
                                            2
                                          )}{" "}
                                          RON/{line.normalized_unit}
                                        </span>
                                        <span className="text-slate-300">·</span>
                                        <span>
                                          {formatScopeBadge(line.store_scope)} (
                                          {formatRoTimestamp(line.fetched_at)})
                                        </span>
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center justify-between gap-3 pl-8 sm:justify-end sm:pl-0">
                                    <div className="text-left sm:text-right">
                                      <p className="font-mono text-base font-extrabold text-slate-900 tabular-nums">
                                        {formatRon(line.line_total_ron)}
                                      </p>
                                      {line.line_savings_ron > 0.005 && (
                                        <p className="font-mono text-[11px] text-slate-400">
                                          <span className="line-through">
                                            {formatRon(
                                              line.regular_line_total_ron
                                            )}
                                          </span>{" "}
                                          <span className="font-bold text-emerald-700">
                                            -{formatRon(line.line_savings_ron)}
                                          </span>
                                        </p>
                                      )}
                                    </div>

                                    <div className="flex items-center gap-1.5">
                                      {altCount >= 2 && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setActivePickerItemId(
                                              line.requested_item_id
                                            )
                                          }
                                          className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-800"
                                        >
                                          Swap ({altCount})
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleRemoveParsedItem(
                                            line.requested_item_id
                                          )
                                        }
                                        aria-label={`Remove ${line.raw_text}`}
                                        className="rounded-lg p-1.5 text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"
                                      >
                                        ×
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}

              {/* TAB 2: 3-Store Side-by-Side Price Comparison Matrix */}
              {activeResultTab === "matrix" && (
                <div className="divide-y divide-slate-100">
                  {result.item_store_comparisons.map((comp) => {
                    const cheapestTotal =
                      comp.cheapest_by_retailer[0]?.line_total_ron ?? 0;
                    const maxTotal = Math.max(
                      cheapestTotal,
                      ...comp.cheapest_by_retailer.map((l) => l.line_total_ron)
                    );
                    const altCount =
                      searchMatchesByItemId[comp.requested_item_id]?.candidates
                        .length ?? 0;

                    return (
                      <div key={comp.requested_item_id} className="p-5">
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="rounded-lg bg-slate-900 px-2.5 py-1 font-mono text-xs font-bold text-white">
                              {comp.requested_quantity} {comp.requested_unit}
                            </span>
                            <h3 className="text-sm font-extrabold text-slate-900">
                              {comp.normalized_query}
                            </h3>
                          </div>

                          <div className="flex items-center gap-2">
                            {comp.has_cross_store_equivalent ? (
                              <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800 ring-1 ring-emerald-200">
                                Found in {comp.comparable_store_count}/3 stores
                              </span>
                            ) : comp.comparable_store_count === 1 ? (
                              <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-200">
                                Only 1 store carries a match
                              </span>
                            ) : (
                              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-500">
                                No active match
                              </span>
                            )}
                            {altCount >= 2 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setActivePickerItemId(comp.requested_item_id)
                                }
                                className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
                              >
                                Compare all ({altCount})
                              </button>
                            )}
                          </div>
                        </div>

                        {comp.cheapest_by_retailer.length > 0 && (
                          <div className="grid gap-3 sm:grid-cols-3">
                            {comp.cheapest_by_retailer.map((line, idx) => {
                              const theme = RETAILER_THEME[line.retailer_slug];
                              const delta = Math.max(
                                0,
                                line.line_total_ron - cheapestTotal
                              );
                              const barPct =
                                maxTotal > 0
                                  ? Math.max(
                                      18,
                                      Math.round(
                                        (line.line_total_ron / maxTotal) * 100
                                      )
                                    )
                                  : 100;

                              return (
                                <div
                                  key={`${comp.requested_item_id}-${line.retailer_slug}`}
                                  className={`flex flex-col justify-between rounded-xl border p-3.5 ${
                                    idx === 0
                                      ? "border-emerald-400 bg-emerald-50/50 ring-1 ring-emerald-200"
                                      : "border-slate-200 bg-slate-50/40"
                                  }`}
                                >
                                  <div>
                                    <div className="flex items-center justify-between gap-2">
                                      <span
                                        className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${theme.softBg} ${theme.softText}`}
                                      >
                                        <span
                                          className={`h-1.5 w-1.5 rounded-full ${theme.dotColor}`}
                                        />
                                        {theme.name}
                                      </span>
                                      {idx === 0 ? (
                                        <span className="rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                                          Cheapest
                                        </span>
                                      ) : (
                                        delta > 0.005 && (
                                          <span className="font-mono text-[11px] font-bold text-rose-600">
                                            +{formatRon(delta)}
                                          </span>
                                        )
                                      )}
                                    </div>

                                    <p className="mt-2 line-clamp-2 text-xs font-bold text-slate-900">
                                      {line.matched_title}
                                    </p>
                                  </div>

                                  <div className="mt-3 space-y-2">
                                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80">
                                      <div
                                        className={`h-full rounded-full ${
                                          idx === 0
                                            ? "bg-emerald-500"
                                            : theme.barColor
                                        }`}
                                        style={{ width: `${barPct}%` }}
                                      />
                                    </div>

                                    <div className="flex items-baseline justify-between gap-1">
                                      <span className="font-mono text-base font-extrabold text-slate-900 tabular-nums">
                                        {formatRon(line.line_total_ron)}
                                      </span>
                                      <span className="font-mono text-[11px] text-slate-500">
                                        {line.normalized_unit_price_ron.toFixed(
                                          2
                                        )}{" "}
                                        RON/{line.normalized_unit}
                                      </span>
                                    </div>

                                    <p className="text-[11px] text-slate-500">
                                      {line.packs_to_buy} ×{" "}
                                      {formatRon(line.unit_price_ron)} (
                                      {line.fulfilled_quantity}{" "}
                                      {line.fulfilled_unit})
                                      {line.loyalty_required &&
                                      line.loyalty_program
                                        ? ` · ${line.loyalty_program}`
                                        : ""}
                                    </p>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* TAB 3: Price Accuracy & Freshness Notices */}
              {activeResultTab === "notices" && (
                <div className="p-5">
                  {result.warnings.length === 0 ? (
                    <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 text-sm font-medium text-emerald-900">
                      All matched offers are fresh, high-confidence, and have no
                      active price warnings.
                    </div>
                  ) : (
                    <ul className="space-y-2.5 text-xs">
                      {result.warnings.map((warning, idx) => (
                        <li
                          key={`${warning.code}-${warning.item_id ?? "all"}-${idx}`}
                          className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 ${
                            warning.severity === "critical"
                              ? "border-rose-200 bg-rose-50 text-rose-900"
                              : warning.severity === "warning"
                                ? "border-amber-200 bg-amber-50 text-amber-950"
                                : "border-slate-200 bg-slate-50 text-slate-700"
                          }`}
                        >
                          <span className="shrink-0 rounded bg-white/80 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ring-1 ring-black/5">
                            {warning.code.replaceAll("_", " ")}
                          </span>
                          <span className="leading-relaxed">
                            {warning.message}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Interactive Product Variant Picker Modal */}
      {activePickerItem && activePickerMatch && (
        <ProductPickerModal
          itemLabel={activePickerItem.raw_text}
          aiReranked={activePickerMatch.aiReranked}
          ambiguityHint={activePickerMatch.ambiguityHint}
          pinnedOfferId={selectedOfferIds[activePickerItem.id] ?? null}
          candidates={activePickerMatch.candidates}
          onSelect={(externalId) =>
            handlePinCandidateOffer(activePickerItem.id, externalId)
          }
          onClose={() => setActivePickerItemId(null)}
        />
      )}
    </div>
  );
}
