"use client";

import { useState } from "react";
import type { CatalogHealthReport, RetailerHealthReport } from "@/services/ledger";
import { formatInt, RETAILER_THEME } from "./retailerBranding";

interface RetailerHealthStripProps {
  initialHealth: CatalogHealthReport;
}

function formatAgeLabel(ageHours: number | null): string {
  if (ageHours === null) return "Never synced";
  if (ageHours < 1) return "Just now";
  if (ageHours < 24) return `${Math.round(ageHours)}h ago`;
  const days = Math.floor(ageHours / 24);
  const remHours = Math.round(ageHours % 24);
  return remHours > 0 ? `${days}d ${remHours}h ago` : `${days}d ago`;
}

function getStatusBadge(retailer: RetailerHealthReport): {
  dot: string;
  pill: string;
  label: string;
} {
  if (retailer.sync_status === "held_last_known_good") {
    return {
      dot: "bg-amber-500",
      pill: "bg-amber-50 text-amber-900 ring-1 ring-amber-200",
      label: "Held Last-Known-Good",
    };
  }
  if (retailer.sync_status === "degraded") {
    return {
      dot: "bg-rose-500",
      pill: "bg-rose-50 text-rose-900 ring-1 ring-rose-200",
      label: "Degraded",
    };
  }
  switch (retailer.freshness_status) {
    case "fresh":
      return {
        dot: "bg-emerald-500",
        pill: "bg-emerald-50 text-emerald-800 ring-1 ring-emerald-200",
        label: "Fresh",
      };
    case "aging":
      return {
        dot: "bg-amber-500",
        pill: "bg-amber-50 text-amber-800 ring-1 ring-amber-200",
        label: "Aging",
      };
    case "stale":
      return {
        dot: "bg-rose-500",
        pill: "bg-rose-50 text-rose-800 ring-1 ring-rose-200",
        label: "Stale",
      };
    case "empty":
      return {
        dot: "bg-slate-400",
        pill: "bg-slate-100 text-slate-600 ring-1 ring-slate-200",
        label: "No Live Feed",
      };
  }
}

export function RetailerHealthStrip({
  initialHealth,
}: RetailerHealthStripProps) {
  const [health, setHealth] = useState<CatalogHealthReport>(initialHealth);
  const [expanded, setExpanded] = useState(
    initialHealth.overall_status !== "healthy"
  );
  const [refreshing, setRefreshing] = useState(false);

  async function handleRefresh() {
    setRefreshing(true);
    try {
      const res = await fetch("/api/health", { cache: "no-store" });
      if (res.ok) {
        const next = (await res.json()) as CatalogHealthReport;
        setHealth(next);
      }
    } finally {
      setRefreshing(false);
    }
  }

  const isHealthy = health.overall_status === "healthy";
  const isDegraded = health.overall_status === "degraded";

  return (
    <section className="rounded-2xl border border-slate-200/80 bg-white px-4 py-3 shadow-xs transition">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="relative flex h-2.5 w-2.5">
            {isHealthy && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            )}
            <span
              className={`relative inline-flex h-2.5 w-2.5 rounded-full ${
                isHealthy
                  ? "bg-emerald-500"
                  : isDegraded
                    ? "bg-amber-500"
                    : "bg-slate-400"
              }`}
            />
          </span>

          <span className="text-xs font-semibold text-slate-800">
            {isHealthy
              ? "Live Ploiești Value Centre Catalog"
              : isDegraded
                ? "Catalog Health Attention Needed"
                : "No Live Catalog Synced"}
          </span>

          {health.total_live_offers > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-semibold text-slate-800 tabular-nums">
                {formatInt(health.total_live_offers)} SKUs
              </span>
              <span className="hidden text-slate-300 sm:inline">·</span>
              <span className="hidden text-slate-500 sm:inline">
                {health.comparable_concepts_count} cross-store staples
              </span>
              <span className="hidden text-slate-300 md:inline">·</span>
              <div className="hidden items-center gap-2 md:flex">
                {health.retailers.map((r) => {
                  const theme = RETAILER_THEME[r.retailer_slug];
                  return (
                    <span
                      key={r.retailer_slug}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 tabular-nums"
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${theme.dotColor}`}
                      />
                      {r.retailer_name}: {formatInt(r.active_offer_count)}
                    </span>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-100 disabled:opacity-50"
          >
            <svg
              className={`h-3.5 w-3.5 ${refreshing ? "animate-spin text-emerald-600" : "text-slate-500"}`}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
            {refreshing ? "Checking" : "Refresh"}
          </button>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="rounded-lg px-2 py-1 text-xs font-semibold text-emerald-700 transition hover:bg-emerald-50"
          >
            {expanded ? "Hide" : "Details"}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-3 grid gap-3 border-t border-slate-100 pt-3 sm:grid-cols-3">
          {health.retailers.map((retailer) => {
            const theme = RETAILER_THEME[retailer.retailer_slug];
            const badge = getStatusBadge(retailer);
            return (
              <div
                key={retailer.retailer_slug}
                className="relative overflow-hidden rounded-xl border border-slate-200/80 bg-slate-50/60 p-3.5"
              >
                <div
                  className={`absolute inset-y-0 left-0 w-1 ${theme.barColor}`}
                />
                <div className="pl-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-slate-900">
                      {retailer.retailer_name}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.pill}`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${badge.dot}`}
                      />
                      {badge.label}
                    </span>
                  </div>

                  <div className="mt-2 flex items-baseline justify-between">
                    <span className="text-lg font-extrabold tracking-tight text-slate-900 tabular-nums">
                      {formatInt(retailer.active_offer_count)}
                      <span className="ml-1 text-xs font-medium text-slate-500">
                        SKUs
                      </span>
                    </span>
                    <span className="text-xs font-medium text-slate-500">
                      {retailer.classified_concept_count} staples
                    </span>
                  </div>

                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-500">
                    <span>Synced {formatAgeLabel(retailer.newest_age_hours)}</span>
                    {retailer.average_effective_confidence !== null && (
                      <span className="font-mono text-[11px] text-slate-600">
                        {Math.round(retailer.average_effective_confidence * 100)}
                        % trust
                      </span>
                    )}
                  </div>

                  {retailer.last_warning && (
                    <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-900 ring-1 ring-amber-200">
                      {retailer.last_warning}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
