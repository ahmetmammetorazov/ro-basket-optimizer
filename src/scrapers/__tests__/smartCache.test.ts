import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createEmptySyncCache,
  diffAndUpdateItemCache,
  isCategoryCacheFresh,
  isVolatileCategory,
  makeCategoryCacheKey,
  syncNormalizedOffersToLocalCatalog,
  type NormalizedOffer,
} from "@/scrapers";
import { loadLivePloiestiOffersSync } from "@/services/ingestion";

function makeNormOffer(
  overrides: Partial<NormalizedOffer> & {
    retailer: NormalizedOffer["retailer"];
    external_id: string;
    product_name: string;
    active_price_ron: number;
  }
): NormalizedOffer {
  return {
    store_location: "Ploiești",
    source_type: "web_api",
    brand: null,
    category: "Băcănie",
    pack_size_raw: "1 L",
    unit_basis: "l",
    regular_price_ron: null,
    discount_pct: null,
    unit_price_ron: overrides.active_price_ron,
    unit_price_text: `${overrides.active_price_ron.toFixed(2)} RON/L`,
    loyalty_tier: "standard",
    sgr_deposit_applies: false,
    sgr_deposit_ron: null,
    valid_from: "2026-12-28",
    valid_to: "2027-01-10",
    availability_status: "available",
    image_url: null,
    source_url: "https://example.invalid/item",
    scraped_at: "2026-12-31T10:00:00+02:00",
    ...overrides,
  };
}

describe("Smart Delta Cache & Delta Merge Pipeline", () => {
  it("applies shorter TTL (18h) to volatile/promo aisles and longer TTL (72h) to stable aisles", () => {
    const cache = createEmptySyncCache(new Date("2026-12-31T00:00:00Z"));
    expect(isVolatileCategory("kaufland-card-xtra-26", "Kaufland Card XTRA")).toBe(true);
    expect(isVolatileCategory("lactate-branzeturi-56", "Lactate")).toBe(true);
    expect(isVolatileCategory("paste-fainoase-110", "Băcănie · Paste")).toBe(false);

    const fetchedAt = "2026-12-30T08:00:00Z";
    cache.categories[makeCategoryCacheKey("kaufland", "kaufland-card-xtra-26")] = {
      retailer: "kaufland",
      category_slug: "kaufland-card-xtra-26",
      category_name: "Kaufland Card XTRA",
      is_volatile: true,
      last_fetched_at: fetchedAt,
      item_count: 45,
    };
    cache.categories[makeCategoryCacheKey("kaufland", "paste-fainoase-110")] = {
      retailer: "kaufland",
      category_slug: "paste-fainoase-110",
      category_name: "Băcănie · Paste",
      is_volatile: false,
      last_fetched_at: fetchedAt,
      item_count: 120,
    };

    // 24h later: volatile aisle (>18h) MUST refresh; stable aisle (<72h) stays cached!
    const after24h = new Date("2026-12-31T08:00:00Z");
    expect(
      isCategoryCacheFresh({
        cache,
        retailer: "kaufland",
        categorySlug: "kaufland-card-xtra-26",
        now: after24h,
      })
    ).toBe(false);
    expect(
      isCategoryCacheFresh({
        cache,
        retailer: "kaufland",
        categorySlug: "paste-fainoase-110",
        now: after24h,
      })
    ).toBe(true);

    // 80h later: stable aisle (>72h) also expires and refreshes
    const after80h = new Date("2027-01-02T16:00:00Z");
    expect(
      isCategoryCacheFresh({
        cache,
        retailer: "kaufland",
        categorySlug: "paste-fainoase-110",
        now: after80h,
      })
    ).toBe(false);
  });

  it("diffs item checksums accurately (new, unchanged, price-changed)", () => {
    const cache = createEmptySyncCache();
    const itemA = makeNormOffer({
      retailer: "kaufland",
      external_id: "kf-milk-1",
      product_name: "Lapte 3,5% 1L",
      active_price_ron: 5.55,
    });

    const pass1 = diffAndUpdateItemCache(cache, [itemA]);
    expect(pass1.newItems).toBe(1);
    expect(pass1.changedItems).toBe(0);
    expect(pass1.unchangedItems).toBe(0);

    const pass2 = diffAndUpdateItemCache(cache, [itemA]);
    expect(pass2.newItems).toBe(0);
    expect(pass2.changedItems).toBe(0);
    expect(pass2.unchangedItems).toBe(1);

    const discounted = makeNormOffer({
      retailer: "kaufland",
      external_id: "kf-milk-1",
      product_name: "Lapte 3,5% 1L",
      active_price_ron: 4.49,
      regular_price_ron: 5.55,
    });
    const pass3 = diffAndUpdateItemCache(cache, [discounted]);
    expect(pass3.newItems).toBe(0);
    expect(pass3.changedItems).toBe(1);
    expect(pass3.unchangedItems).toBe(0);
  });

  it("delta_merge overlays promo price updates onto cached baseline without wiping everyday SKUs", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "smart-cache-test-"));
    try {
      const now = new Date("2026-12-31T10:00:00+02:00");
      // 1. Full baseline with 3 everyday Kaufland items
      const baseline = [
        makeNormOffer({
          retailer: "kaufland",
          external_id: "kf-1",
          product_name: "Lapte UHT 1L",
          active_price_ron: 5.55,
        }),
        makeNormOffer({
          retailer: "kaufland",
          external_id: "kf-2",
          product_name: "Paste Barilla 500g",
          pack_size_raw: "500 g",
          unit_basis: "kg",
          active_price_ron: 7.99,
        }),
        makeNormOffer({
          retailer: "kaufland",
          external_id: "kf-3",
          product_name: "Sampon Nivea 400ml",
          pack_size_raw: "400 ml",
          unit_basis: "l",
          active_price_ron: 19.99,
        }),
      ];

      const fullRes = await syncNormalizedOffersToLocalCatalog(baseline, tmpRoot, {
        mergeMode: "replace",
        now,
      });
      expect(fullRes.totalLiveOffers).toBe(3);
      expect(fullRes.deltaSummary.newItems).toBe(3);

      // 2. Fast delta sync only sends 1 discounted milk item + 1 brand-new promo item
      const deltaBatch = [
        makeNormOffer({
          retailer: "kaufland",
          external_id: "kf-1",
          product_name: "Lapte UHT 1L",
          active_price_ron: 4.49,
          regular_price_ron: 5.55,
          loyalty_tier: "kaufland_card",
        }),
        makeNormOffer({
          retailer: "kaufland",
          external_id: "kf-4",
          product_name: "Coca-Cola 2L",
          pack_size_raw: "2 L",
          active_price_ron: 10.99,
        }),
      ];

      const deltaRes = await syncNormalizedOffersToLocalCatalog(deltaBatch, tmpRoot, {
        mergeMode: "delta_merge",
        now: new Date("2026-12-31T18:00:00+02:00"),
      });

      // All 3 baseline SKUs preserved + 1 new SKU = 4 total (NOT wiped down to 2!)
      expect(deltaRes.totalLiveOffers).toBe(4);
      expect(deltaRes.heldRetailers).toHaveLength(0);
      expect(deltaRes.deltaSummary.changedItems).toBe(1);
      expect(deltaRes.deltaSummary.newItems).toBe(1);

      const stored = loadLivePloiestiOffersSync(tmpRoot);
      const milk = stored.find((o) => o.external_id === "kf-1");
      const pasta = stored.find((o) => o.external_id === "kf-2");
      expect(milk?.effective_price_ron).toBe(4.49);
      expect(pasta?.effective_price_ron).toBe(7.99);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
