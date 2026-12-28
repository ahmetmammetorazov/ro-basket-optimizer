"use client";

import { useState } from "react";
import type {
  BasketOptimizationResult,
  ClarificationChip,
  MatchedBasketLine,
  ParsedListItem,
  StoreBranch,
} from "@/domain";
import { applyClarificationChip } from "@/services/parser";

const EXAMPLE_LIST =
  "2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, dairy products";

interface OptimizeApiResponse {
  parsedItems: ParsedListItem[];
  result: BasketOptimizationResult;
  stores: StoreBranch[];
}

interface BasketOptimizerWorkbenchProps {
  initialStores: StoreBranch[];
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
}: BasketOptimizerWorkbenchProps) {
  const [rawInput, setRawInput] = useState(EXAMPLE_LIST);
  const [includeLoyaltyPromos, setIncludeLoyaltyPromos] = useState(true);
  const [parsedItems, setParsedItems] = useState<ParsedListItem[]>([]);
  const [result, setResult] = useState<BasketOptimizationResult | null>(null);
  const [activeView, setActiveView] = useState<"split" | "single">("split");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function runOptimization(payload: {
    rawInput?: string;
    items?: ParsedListItem[];
    includeLoyalty?: boolean;
  }) {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch("/api/optimize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawInput: payload.rawInput,
          items: payload.items,
          includeLoyaltyPromos: payload.includeLoyalty ?? includeLoyaltyPromos,
        }),
      });

      const data = (await response.json()) as
        | OptimizeApiResponse
        | { error?: string };

      if (!response.ok || !("result" in data)) {
        throw new Error(
          "error" in data && data.error
            ? data.error
            : "Failed to optimize basket."
        );
      }

      setParsedItems(data.parsedItems);
      setResult(data.result);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unexpected error optimizing list."
      );
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    void runOptimization({ rawInput });
  }

  function handleSelectClarification(itemId: string, chip: ClarificationChip) {
    const updated = applyClarificationChip(parsedItems, itemId, chip);
    setParsedItems(updated);
    void runOptimization({ items: updated });
  }

  function handleRemoveItem(itemId: string) {
    const remaining = parsedItems.filter((item) => item.id !== itemId);
    setParsedItems(remaining);
    if (remaining.length === 0) {
      setResult(null);
      return;
    }
    void runOptimization({ items: remaining });
  }

  function handleLoyaltyToggle(checked: boolean) {
    setIncludeLoyaltyPromos(checked);
    if (parsedItems.length > 0) {
      void runOptimization({ items: parsedItems, includeLoyalty: checked });
    }
  }

  const activeLines: MatchedBasketLine[] =
    activeView === "split"
      ? (result?.best_split_basket?.by_retailer.flatMap((b) => b.lines) ?? [])
      : (result?.best_single_store?.lines ?? []);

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
            <span className="inline-flex items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-medium text-amber-900">
              Fixture Data Mode (MVP Testing — Verify Shelf Prices In-Store)
            </span>
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Grocery Basket Optimizer
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Compare your full shopping list across Lidl, Kaufland, Carrefour,
            and Profi in Ploiești — single-store convenience vs. lowest split
            basket.
          </p>
        </div>
      </header>

      {/* Configured Ploiești Store Scope */}
      <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
          Scoped Ploiești Branches ({initialStores.length})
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

      {/* Shopping List Input */}
      <section className="mb-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="grocery-list-input"
              className="text-sm font-semibold text-slate-800"
            >
              Your shopping list (English or Romanian)
            </label>
            <button
              type="button"
              onClick={() => setRawInput(EXAMPLE_LIST)}
              className="text-xs font-medium text-emerald-700 hover:text-emerald-800 hover:underline"
            >
              Reset to example list
            </button>
          </div>

          <textarea
            id="grocery-list-input"
            rows={3}
            value={rawInput}
            onChange={(e) => setRawInput(e.target.value)}
            placeholder="e.g. 2 L of milk, 2 kg of beef, 1 kg of chicken, Lay's paprika chips, dairy products"
            className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-emerald-600 focus:outline-none focus:ring-2 focus:ring-emerald-100"
          />

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-slate-700">
              <input
                type="checkbox"
                checked={includeLoyaltyPromos}
                onChange={(e) => handleLoyaltyToggle(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
              />
              <span>
                Include loyalty-card discounts (Lidl Plus, Kaufland Card, Act
                for Good, Profi App)
              </span>
            </label>

            <button
              type="submit"
              disabled={loading || !rawInput.trim()}
              className="inline-flex items-center justify-center rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              {loading ? "Comparing..." : "Compare Basket"}
            </button>
          </div>
        </form>

        {error && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800">
            {error}
          </div>
        )}
      </section>

      {/* Parsed Items & Ambiguity Clarification Chips */}
      {parsedItems.length > 0 && (
        <section className="mb-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
          <h2 className="mb-3 text-sm font-semibold text-slate-800">
            Parsed Basket Items ({parsedItems.length})
          </h2>

          <div className="flex flex-wrap gap-2">
            {parsedItems.map((item) => (
              <div
                key={item.id}
                className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${
                  item.is_ambiguous
                    ? "border-amber-300 bg-amber-50 text-amber-900"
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
                {item.is_ambiguous && (
                  <span className="rounded bg-amber-200 px-1.5 py-0.5 text-[10px] font-semibold text-amber-950">
                    Needs clarification
                  </span>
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
            ))}
          </div>

          {/* Ambiguity Clarification Panels */}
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
        </section>
      )}

      {/* Optimization Results */}
      {result && (
        <div className="space-y-6">
          {/* Best Single Store vs Best Split Basket Cards */}
          <section className="grid gap-4 md:grid-cols-2">
            {/* Single Store Card */}
            <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Best Single Store (1 Trip)
                  </p>
                  <h3 className="mt-1 text-xl font-bold text-slate-900">
                    {result.best_single_store
                      ? result.best_single_store.retailer_name
                      : "No full match"}
                  </h3>
                  {result.best_single_store?.store_branch_name && (
                    <p className="text-xs text-slate-600">
                      {result.best_single_store.store_branch_name}
                    </p>
                  )}
                </div>
                <div className="text-right">
                  <p className="text-2xl font-bold text-slate-900">
                    {result.best_single_store
                      ? formatRon(result.best_single_store.total_ron)
                      : "—"}
                  </p>
                  {result.best_single_store &&
                    result.best_single_store.promo_savings_ron > 0 && (
                      <p className="text-xs font-medium text-emerald-700">
                        Includes{" "}
                        {formatRon(result.best_single_store.promo_savings_ron)}{" "}
                        in promos
                      </p>
                    )}
                </div>
              </div>

              {result.best_single_store && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-600">
                  <span>
                    Matched {result.best_single_store.matched_items_count}/
                    {result.requested_items.length} items
                  </span>
                  <span>
                    Last updated:{" "}
                    {formatTimestamp(
                      result.best_single_store.oldest_fetched_at
                    )}
                  </span>
                </div>
              )}
            </div>

            {/* Split Basket Card */}
            <div className="rounded-xl border-2 border-emerald-500 bg-white p-5 shadow-xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-emerald-700">
                    Best Split Basket (Lowest Total)
                  </p>
                  <h3 className="mt-1 text-xl font-bold text-slate-900">
                    {result.best_split_basket
                      ? `${result.best_split_basket.retailer_count} ${
                          result.best_split_basket.retailer_count === 1
                            ? "Store"
                            : "Stores"
                        }: ${result.best_split_basket.by_retailer
                          .map((b) => b.retailer_name)
                          .join(" + ")}`
                      : "No matches"}
                  </h3>
                  {result.savings_delta_ron > 0 ? (
                    <p className="mt-0.5 text-xs font-semibold text-emerald-700">
                      Save {formatRon(result.savings_delta_ron)} (
                      {result.savings_percent.toFixed(1)}%) vs. best single
                      store
                    </p>
                  ) : (
                    <p className="mt-0.5 text-xs text-slate-600">
                      Same total as best single store — 1 trip is already
                      optimal
                    </p>
                  )}
                </div>
                <div className="text-right">
                  <p className="text-2xl font-bold text-emerald-700">
                    {result.best_split_basket
                      ? formatRon(result.best_split_basket.total_ron)
                      : "—"}
                  </p>
                  {result.best_split_basket &&
                    result.best_split_basket.promo_savings_ron > 0 && (
                      <p className="text-xs font-medium text-emerald-700">
                        Includes{" "}
                        {formatRon(result.best_split_basket.promo_savings_ron)}{" "}
                        in promos
                      </p>
                    )}
                </div>
              </div>

              {result.best_split_basket && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-xs text-slate-600">
                  <span>
                    Matched {result.best_split_basket.matched_items_count}/
                    {result.requested_items.length} items
                  </span>
                  <span>
                    Last updated:{" "}
                    {formatTimestamp(
                      result.best_split_basket.oldest_fetched_at
                    )}
                  </span>
                </div>
              )}
            </div>
          </section>

          {/* All 4 Chains Ranking Strip */}
          <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
            <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-500">
              All Ploiești Chains — Single-Store Totals
            </h2>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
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
                  onClick={() => setActiveView("split")}
                  className={`rounded-md px-3 py-1.5 transition ${
                    activeView === "split"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Best Split Basket
                </button>
                <button
                  type="button"
                  onClick={() => setActiveView("single")}
                  className={`rounded-md px-3 py-1.5 transition ${
                    activeView === "single"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  Best Single Store (
                  {result.best_single_store?.retailer_name ?? "—"})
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
                      <th className="px-4 py-3">Matched Offer & Store</th>
                      <th className="px-4 py-3">Qty</th>
                      <th className="px-4 py-3">Line Total</th>
                      <th className="px-4 py-3">Unit Price</th>
                      <th className="px-4 py-3">Conditions & Scope</th>
                      <th className="px-4 py-3">Last Updated / Valid To</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 bg-white">
                    {activeLines.map((line) => (
                      <tr
                        key={`${line.requested_item_id}-${line.offer_external_id}`}
                        className="hover:bg-slate-50/70"
                      >
                        <td className="px-4 py-3 font-medium text-slate-900">
                          {line.raw_text}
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
                                  : "Category best"}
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
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Provenance, Staleness, Confidence & Loyalty Warnings */}
          {result.warnings.length > 0 && (
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
              <h2 className="mb-3 text-sm font-semibold text-slate-800">
                Price Accuracy & Freshness Notices ({result.warnings.length})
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
