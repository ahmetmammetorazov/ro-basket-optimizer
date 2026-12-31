import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NormalizedOfferSchema,
  syncNormalizedOffersToLocalCatalog,
  type NormalizedOffer,
} from "@/scrapers";
import { loadLivePloiestiOffersSync } from "@/services/ingestion";
import {
  computeDecayedConfidence,
  evaluateRetailerSyncGuard,
  loadRetailerHealthSnapshotSync,
  readPriceHistory,
} from "@/services/ledger";

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ro-basket-ledger-"));
  tempDirs.push(dir);
  return dir;
}

function makeNormalizedOffer(
  index: number,
  overrides: Partial<NormalizedOffer> = {}
): NormalizedOffer {
  return NormalizedOfferSchema.parse({
    retailer: "carrefour",
    store_location: "Ploiești",
    source_type: "web_api",
    external_id: `crf-item-${index}`,
    product_name: `Piept de pui dezosat ${index}`,
    brand: "Fragedo",
    category: "Carne",
    pack_size_raw: "1 kg",
    unit_basis: "kg",
    active_price_ron: 29.99,
    regular_price_ron: 34.99,
    discount_pct: 14.29,
    unit_price_ron: 29.99,
    unit_price_text: "29.99 RON/kg",
    loyalty_tier: "standard",
    sgr_deposit_applies: false,
    sgr_deposit_ron: null,
    valid_from: "2026-12-28",
    valid_to: "2027-01-03",
    availability_status: "available",
    image_url: null,
    source_url: "https://carrefour.ro/produse/piept-pui",
    scraped_at: "2026-12-28T10:00:00+02:00",
    ...overrides,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Step 2 — Event-Sourced Price Ledger & Last-Known-Good Anomaly Guard", () => {
  it("blocks >35% sudden retailer drop (holding last-known-good) and allows --force-replace override", () => {
    // 709 -> 72 (89.8% drop during midnight 502 maintenance) MUST be held!
    const blocked = evaluateRetailerSyncGuard({
      retailer: "carrefour",
      previousCount: 709,
      incomingCount: 72,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.heldLastKnownGood).toBe(true);
    expect(blocked.reason).toContain("dropped by 90%");

    // Normal weekly fluctuation (500 -> 440 = 12% drop) is allowed
    const normal = evaluateRetailerSyncGuard({
      retailer: "kaufland",
      previousCount: 500,
      incomingCount: 440,
    });
    expect(normal.allowed).toBe(true);
    expect(normal.heldLastKnownGood).toBe(false);

    // Bootstrap from 0 previous offers is always allowed
    const bootstrap = evaluateRetailerSyncGuard({
      retailer: "lidl",
      previousCount: 0,
      incomingCount: 50,
    });
    expect(bootstrap.allowed).toBe(true);

    // Explicit --force-replace overrides drop guard
    const forced = evaluateRetailerSyncGuard({
      retailer: "carrefour",
      previousCount: 709,
      incomingCount: 72,
      forceReplace: true,
    });
    expect(forced.allowed).toBe(true);
  });

  it("holds last-known-good catalog on disk during a partial outage and records immutable price-change history", async () => {
    const workspace = createTempWorkspace();
    const initial20 = Array.from({ length: 20 }, (_, i) =>
      makeNormalizedOffer(i + 1, { active_price_ron: 29.99 })
    );

    // 1. Initial healthy sync -> 20 offers written, 20 ledger entries appended
    const first = await syncNormalizedOffersToLocalCatalog(initial20, workspace, {
      now: new Date("2026-12-28T10:00:00+02:00"),
    });
    expect(first.written).toBe(20);
    expect(first.totalLiveOffers).toBe(20);
    expect(first.ledgerAppended).toBe(20);
    expect(first.heldRetailers).toHaveLength(0);

    // 2. Re-sync identical prices -> 0 new ledger entries (deduplicated!)
    const unchanged = await syncNormalizedOffersToLocalCatalog(
      initial20,
      workspace,
      { now: new Date("2026-12-28T12:00:00+02:00") }
    );
    expect(unchanged.ledgerAppended).toBe(0);

    // 3. Simulated Carrefour outage: only 4 offers returned (80% drop!) -> HELD!
    const partialOutage = initial20.slice(0, 4);
    const held = await syncNormalizedOffersToLocalCatalog(
      partialOutage,
      workspace,
      { now: new Date("2026-12-28T23:55:00+02:00") }
    );
    expect(held.written).toBe(0);
    expect(held.totalLiveOffers).toBe(20);
    expect(held.heldRetailers).toHaveLength(1);
    expect(loadLivePloiestiOffersSync(workspace)).toHaveLength(20);

    const healthAfterOutage = loadRetailerHealthSnapshotSync(workspace);
    expect(healthAfterOutage?.retailers.carrefour?.status).toBe(
      "held_last_known_good"
    );
    expect(healthAfterOutage?.retailers.carrefour?.active_offer_count).toBe(20);
    expect(healthAfterOutage?.retailers.carrefour?.last_incoming_count).toBe(4);

    // 4. Recovery run where item #1 drops from 29.99 -> 26.49 RON -> records 1 new price-change entry!
    const recovered = initial20.map((o, idx) =>
      idx === 0 ? makeNormalizedOffer(1, { active_price_ron: 26.49 }) : o
    );
    const afterRecovery = await syncNormalizedOffersToLocalCatalog(
      recovered,
      workspace,
      { now: new Date("2026-12-29T08:00:00+02:00") }
    );
    expect(afterRecovery.written).toBe(20);
    expect(afterRecovery.ledgerAppended).toBe(1);

    const item1History = await readPriceHistory(
      { externalId: "crf-item-1", retailerSlug: "carrefour" },
      workspace
    );
    expect(item1History).toHaveLength(2);
    expect(item1History[0]?.effective_price_ron).toBe(29.99);
    expect(item1History[1]?.effective_price_ron).toBe(26.49);
    expect(item1History[1]?.concept_id).toBe("fresh_chicken_breast");
  });

  it("computes freshness-decayed confidence accurately by source tier and age", () => {
    const now = new Date("2026-12-30T12:00:00+02:00");

    const freshReceipt = computeDecayedConfidence(
      {
        provenance: {
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          store_scope: "branch_verified",
          source_type: "receipt_verified",
          source_url: "receipt://ploiesti-1",
          fetched_at: "2026-12-30T10:00:00+02:00",
          valid_from: "2026-12-30T00:00:00+02:00",
          valid_to: "2027-01-05T23:59:59+02:00",
          last_verified_at: "2026-12-30T10:00:00+02:00",
          verification_status: "store_verified",
          promo_type: "none",
          confidence_score: 0.99,
        },
      },
      now
    );
    expect(freshReceipt.freshnessTier).toBe("fresh");
    expect(freshReceipt.effectiveConfidence).toBe(0.99);

    const staleFlyer = computeDecayedConfidence(
      {
        provenance: {
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          store_scope: "ploiesti_city_flyer",
          source_type: "flyer_ocr",
          source_url: "https://assets.leaflets.schwarz/lidl.pdf",
          fetched_at: "2026-12-20T10:00:00+02:00",
          valid_from: "2026-12-20T00:00:00+02:00",
          valid_to: "2027-01-05T23:59:59+02:00",
          last_verified_at: null,
          verification_status: "flyer_matched",
          promo_type: "flyer_discount",
          confidence_score: 0.92,
        },
      },
      now
    );
    expect(staleFlyer.freshnessTier).toBe("stale");
    expect(staleFlyer.effectiveConfidence).toBeLessThan(0.7);

    const expiredOffer = computeDecayedConfidence(
      {
        provenance: {
          city: "Ploiești",
          county: "Prahova",
          county_code: "RO-PH",
          store_scope: "ploiesti_city_flyer",
          source_type: "web_catalog",
          source_url: "https://kaufland.ro/oferte",
          fetched_at: "2026-12-28T10:00:00+02:00",
          valid_from: "2026-12-21T00:00:00+02:00",
          valid_to: "2026-12-29T23:59:59+02:00",
          last_verified_at: null,
          verification_status: "unverified",
          promo_type: "flyer_discount",
          confidence_score: 0.96,
        },
      },
      now
    );
    expect(expiredOffer.isExpired).toBe(true);
    expect(expiredOffer.freshnessTier).toBe("expired");
    expect(expiredOffer.effectiveConfidence).toBeLessThanOrEqual(0.48);
  });
});
