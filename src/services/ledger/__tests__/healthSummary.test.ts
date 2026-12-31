import { describe, expect, it } from "vitest";
import type { RawOffer } from "@/domain";
import {
  buildCatalogHealthReport,
  type RetailerHealthSnapshot,
} from "../index";

function makeOffer(
  retailer_slug: RawOffer["retailer_slug"],
  external_id: string,
  concept_id: string,
  fetched_at: string
): RawOffer {
  return {
    external_id,
    retailer_slug,
    store_branch_id: `branch-${retailer_slug}-ploiesti-value-centre`,
    raw_title: `${retailer_slug} ${concept_id}`,
    raw_brand: null,
    category_hint: "grocery",
    canonical_product_slug: null,
    concept_id,
    processing_state: "fresh_raw",
    pricing_mode: "fixed_pack",
    pack_size_value: 1,
    pack_size_unit: "kg",
    currency: "RON",
    regular_price_ron: 25.0,
    promo_price_ron: null,
    effective_price_ron: 25.0,
    normalized_unit_price_ron: 25.0,
    normalized_unit: "kg",
    loyalty_required: false,
    loyalty_program: null,
    min_quantity: 1,
    bundle_rule: null,
    in_stock_status: "in_stock",
    provenance: {
      city: "Ploiești",
      county: "Prahova",
      county_code: "RO-PH",
      store_scope: "ploiesti_city_flyer",
      source_type: "web_catalog",
      source_url: "https://example.invalid/offer",
      fetched_at,
      valid_from: "2026-12-26T00:00:00+02:00",
      valid_to: "2027-01-05T23:59:59+02:00",
      last_verified_at: null,
      verification_status: "unverified",
      promo_type: "none",
      confidence_score: 0.95,
    },
  };
}

describe("Catalog health summary & Retailer Health Dashboard data", () => {
  const now = new Date("2026-12-31T12:00:00+02:00");

  it("reports healthy overall status and cross-store comparable concepts when all 3 Value Centre chains are fresh", () => {
    const freshTs = "2026-12-31T08:00:00+02:00"; // 4h old
    const offers: RawOffer[] = [
      makeOffer("lidl", "l-1", "chicken_breast", freshTs),
      makeOffer("lidl", "l-2", "milk_cow", freshTs),
      makeOffer("kaufland", "k-1", "chicken_breast", freshTs),
      makeOffer("kaufland", "k-2", "milk_cow", freshTs),
      makeOffer("carrefour", "c-1", "chicken_breast", freshTs),
      makeOffer("carrefour", "c-2", "butter", freshTs),
    ];

    const report = buildCatalogHealthReport({
      offers,
      healthSnapshot: null,
      now,
      dataSourceMode: "live",
    });

    expect(report.overall_status).toBe("healthy");
    expect(report.total_live_offers).toBe(6);
    expect(report.total_unique_concepts).toBe(3);
    expect(report.comparable_concepts_count).toBe(2); // chicken_breast (3), milk_cow (2)
    expect(report.all_three_chains_concepts_count).toBe(1); // chicken_breast
    expect(report.retailers).toHaveLength(3);

    for (const r of report.retailers) {
      expect(r.freshness_status).toBe("fresh");
      expect(r.sync_status).toBe("healthy");
      expect(r.newest_age_hours).toBe(4);
      expect(r.active_offer_count).toBe(2);
    }
  });

  it("marks overall_status as degraded when a retailer is held_last_known_good or stale", () => {
    const freshTs = "2026-12-31T10:00:00+02:00";
    const staleTs = "2026-12-27T08:00:00+02:00"; // 100h old (> 72h)
    const offers: RawOffer[] = [
      makeOffer("lidl", "l-1", "milk_cow", freshTs),
      makeOffer("kaufland", "k-1", "milk_cow", freshTs),
      makeOffer("carrefour", "c-1", "milk_cow", staleTs),
    ];

    const snapshot: RetailerHealthSnapshot = {
      region_slug: "ro-ph-ploiesti",
      updated_at: now.toISOString(),
      retailers: {
        carrefour: {
          retailer_slug: "carrefour",
          status: "held_last_known_good",
          active_offer_count: 1,
          last_incoming_count: 0,
          previous_offer_count: 1,
          last_attempt_at: now.toISOString(),
          last_success_at: staleTs,
          last_warning: "Carrefour HTTP 502 — holding previous snapshot.",
        },
      },
    };

    const report = buildCatalogHealthReport({
      offers,
      healthSnapshot: snapshot,
      now,
      dataSourceMode: "live",
    });

    expect(report.overall_status).toBe("degraded");
    const carrefour = report.retailers.find(
      (r) => r.retailer_slug === "carrefour"
    )!;
    expect(carrefour.freshness_status).toBe("stale");
    expect(carrefour.sync_status).toBe("held_last_known_good");
    expect(carrefour.last_warning).toContain("HTTP 502");
  });

  it("reports empty status cleanly when no live offers are synced yet", () => {
    const report = buildCatalogHealthReport({
      offers: [],
      healthSnapshot: null,
      now,
      dataSourceMode: "fixture",
    });

    expect(report.overall_status).toBe("empty");
    expect(report.total_live_offers).toBe(0);
    expect(report.comparable_concepts_count).toBe(0);
    for (const r of report.retailers) {
      expect(r.freshness_status).toBe("empty");
      expect(r.sync_status).toBe("never_synced");
      expect(r.newest_age_hours).toBeNull();
    }
  });
});
