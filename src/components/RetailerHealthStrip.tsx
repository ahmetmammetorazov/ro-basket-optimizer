"use client";

import { useState } from "react";
import type { CatalogHealthReport, RetailerHealthReport } from "@/services/ledger";

interface RetailerHealthStripProps {
  initialHealth: CatalogHealthReport;
}

function formatAgeLabel(ageHours: number | null): string {
  if (ageHours === null) return "Never synced";
  if (ageHours < 1) return "< 1h ago";
  if (ageHours < 24) return `${Math.round(ageHours)}h ago`;
  const days = Math.floor(ageHours / 24);
  const remHours = Math.round(ageHours % 24);
  return remHours > 0 ? `${days}d ${remHours}h ago` : `${days}d ago`;
}

function getBadgeClasses(retailer: RetailerHealthReport): {
  dot: string;
  pill: string;
  label: string;
} {
  if (retailer.sync_status === "held_last_known_good") {
    return {
      dot: "bg-amber-500",
      pill: "bg-amber-100 text-amber-900",
      label: "Held Last-Known-Good",
    };
  }
  if (retailer.sync_status === "degraded") {
    return {
      dot: "bg-red-500",
      pill: "bg-red-100 text-red-900",
      label: "Degraded",
    };
  }
  switch (retailer.freshness_status) {
    case "fresh":
      return {
        dot: "bg-emerald-500",
        pill: "bg-emerald-100 text-emerald-900",
        label: "Fresh",
      };
    case "aging":
      return {
        dot: "bg-amber-500",
        pill: "bg-amber-100 text-amber-900",
        label: "Aging",
      };
    case "stale":
      return {
        dot: "bg-red-500",
        pill: "bg-red-100 text-red-900",
        label: "Stale",
      };
    case "empty":
      return {
        dot: "bg-slate-400",
        pill: "bg-slate-100 text-slate-700",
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

  const overallBadge =
    health.overall_status === "healthy"
      ? {
          dot: "bg-emerald-500",
          text: "text-emerald-800",
          label: "All 3 chains healthy",
        }
      : health.overall_status === "degraded"
        ? {
            dot: "bg-amber-500",
            text: "text-amber-800",
            label: "Attention needed on 1+ chain",
          }
        : {
            dot: "bg-slate-400",
            text: "text-slate-600",
            label: "No live catalog synced yet",
          };

  return (
    <section className="mb-6 rounded-xl border border-slate-200 bg-white p-4 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <span
            className={`inline-block h-2.5 w-2.5 rounded-full ${overallBadge.dot}`}
          />
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
            Catalog Freshness &amp; Retailer Health
          </h2>
          <span className={`text-xs font-semibold ${overallBadge.text}`}>
            · {overallBadge.label}
          </span>
          {health.total_live_offers > 0 && (
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
              {health.total_live_offers} live SKUs ·{" "}
              {health.comparable_concepts_count} cross-store staple concepts
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-50"
          >
            {refreshing ? "Checking..." : "Refresh status"}
          </button>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-xs font-medium text-emerald-700 hover:underline"
          >
            {expanded ? "Hide details" : "Show details"}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-3 grid gap-3 border-t border-slate-100 pt-3 sm:grid-cols-3">
          {health.retailers.map((retailer) => {
            const badge = getBadgeClasses(retailer);
            return (
              <div
                key={retailer.retailer_slug}
                className="rounded-lg border border-slate-200 bg-slate-50/50 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-semibold text-slate-900">
                    {retailer.retailer_name}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${badge.pill}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${badge.dot}`} />
                    {badge.label}
                  </span>
                </div>

                <div className="mt-2 flex items-baseline justify-between text-xs text-slate-700">
                  <span>
                    <strong className="text-slate-900">
                      {retailer.active_offer_count}
                    </strong>{" "}
                    active SKUs
                  </span>
                  <span className="text-slate-500">
                    {retailer.classified_concept_count} staple concepts
                  </span>
                </div>

                <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                  <span>Updated: {formatAgeLabel(retailer.newest_age_hours)}</span>
                  {retailer.average_effective_confidence !== null && (
                    <span>
                      Conf:{" "}
                      {Math.round(retailer.average_effective_confidence * 100)}%
                    </span>
                  )}
                </div>

                {retailer.last_warning && (
                  <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-[11px] text-amber-900 ring-1 ring-amber-200">
                    {retailer.last_warning}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
