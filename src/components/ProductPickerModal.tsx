"use client";

import { useMemo, useState } from "react";
import type { RetailerSlug } from "@/domain";
import { formatRon, RETAILER_THEME } from "./retailerBranding";

export interface PickerCandidateOption {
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

interface ProductPickerModalProps {
  itemLabel: string;
  aiReranked: boolean;
  ambiguityHint: string | null;
  pinnedOfferId: string | null;
  candidates: PickerCandidateOption[];
  onSelect: (externalId: string | null) => void;
  onClose: () => void;
}

export function ProductPickerModal({
  itemLabel,
  aiReranked,
  ambiguityHint,
  pinnedOfferId,
  candidates,
  onSelect,
  onClose,
}: ProductPickerModalProps) {
  const [storeFilter, setStoreFilter] = useState<"all" | RetailerSlug>("all");
  const [filterQuery, setFilterQuery] = useState("");

  const availableStores = useMemo(() => {
    const set = new Set<RetailerSlug>();
    for (const c of candidates) {
      if (
        c.retailer_slug === "lidl" ||
        c.retailer_slug === "kaufland" ||
        c.retailer_slug === "carrefour"
      ) {
        set.add(c.retailer_slug);
      }
    }
    return Array.from(set);
  }, [candidates]);

  const filtered = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    return candidates.filter((c) => {
      if (storeFilter !== "all" && c.retailer_slug !== storeFilter) return false;
      if (
        q &&
        !`${c.title} ${c.brand ?? ""} ${c.pack_size_label}`
          .toLowerCase()
          .includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [candidates, storeFilter, filterQuery]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/45 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl border border-slate-200 bg-white shadow-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-bold text-slate-900">
                Choose exact product for &ldquo;{itemLabel}&rdquo;
              </h3>
              {aiReranked && (
                <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700 ring-1 ring-indigo-200">
                  AI Ranked
                </span>
              )}
            </div>
            {ambiguityHint && (
              <p className="mt-0.5 text-xs text-slate-500">{ambiguityHint}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close product picker"
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
          >
            <svg
              className="h-5 w-5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Filter bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-5 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setStoreFilter("all")}
              className={`rounded-full px-3 py-1 text-xs font-semibold transition ${
                storeFilter === "all"
                  ? "bg-slate-900 text-white"
                  : "bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100"
              }`}
            >
              All ({candidates.length})
            </button>
            {availableStores.map((slug) => {
              const theme = RETAILER_THEME[slug];
              const count = candidates.filter(
                (c) => c.retailer_slug === slug
              ).length;
              return (
                <button
                  key={slug}
                  type="button"
                  onClick={() => setStoreFilter(slug)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold transition ${
                    storeFilter === slug
                      ? `${theme.accentBg} ${theme.accentText}`
                      : "bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      storeFilter === slug ? "bg-white" : theme.dotColor
                    }`}
                  />
                  {theme.name} ({count})
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="Filter variants..."
              className="w-44 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-800 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-100"
            />
            {pinnedOfferId && (
              <button
                type="button"
                onClick={() => onSelect(null)}
                className="rounded-lg bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-800 ring-1 ring-amber-200 transition hover:bg-amber-100"
              >
                Auto-cheapest
              </button>
            )}
          </div>
        </div>

        {/* Options list */}
        <div className="grid gap-2.5 overflow-y-auto p-5 sm:grid-cols-2">
          {filtered.map((cand) => {
            const isSelected = pinnedOfferId === cand.external_id;
            const slug =
              cand.retailer_slug === "lidl" ||
              cand.retailer_slug === "kaufland" ||
              cand.retailer_slug === "carrefour"
                ? cand.retailer_slug
                : "carrefour";
            const theme = RETAILER_THEME[slug];

            return (
              <button
                key={cand.external_id}
                type="button"
                onClick={() => onSelect(cand.external_id)}
                className={`group relative flex flex-col justify-between rounded-xl border p-3.5 text-left transition ${
                  isSelected
                    ? "border-emerald-500 bg-emerald-50/70 ring-2 ring-emerald-200"
                    : "border-slate-200 bg-white hover:border-emerald-400 hover:shadow-sm"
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
                    <span className="font-mono text-[11px] font-semibold text-slate-500">
                      {cand.relevance_score}% match
                    </span>
                  </div>

                  <p className="mt-2 line-clamp-2 text-sm font-semibold text-slate-900 group-hover:text-emerald-950">
                    {cand.title}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    {cand.pack_size_label}
                    {cand.unit_price_label ? ` · ${cand.unit_price_label}` : ""}
                  </p>
                </div>

                <div className="mt-3 flex items-end justify-between border-t border-slate-100 pt-2.5">
                  <div>
                    <span className="font-mono text-base font-extrabold text-slate-900 tabular-nums">
                      {formatRon(cand.price_ron)}
                    </span>
                    {cand.regular_price_ron > cand.price_ron + 0.01 && (
                      <span className="ml-1.5 font-mono text-xs text-slate-400 line-through">
                        {formatRon(cand.regular_price_ron)}
                      </span>
                    )}
                  </div>
                  <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
                    {isSelected
                      ? "Selected"
                      : cand.loyalty_program ?? "Pin variant"}
                  </span>
                </div>
              </button>
            );
          })}
          {filtered.length === 0 && (
            <p className="col-span-full py-8 text-center text-sm text-slate-500">
              No variants match your filter.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
