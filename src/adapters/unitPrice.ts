import type { RawOffer } from "@/domain";
import type { NormalizedUnitPriceResult } from "./types";

type UnitPriceInput = Pick<
  RawOffer,
  "effective_price_ron" | "pack_size_value" | "pack_size_unit" | "pricing_mode"
>;

function roundTo4Decimals(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Deterministic RON unit-price normalization shared across retailer adapters.
 * Matches PostgreSQL Decimal(10, 4) precision.
 */
export function normalizeOfferUnitPrice(
  offer: UnitPriceInput
): NormalizedUnitPriceResult {
  if (
    !Number.isFinite(offer.effective_price_ron) ||
    offer.effective_price_ron <= 0
  ) {
    throw new Error(
      `Cannot normalize unit price: invalid effective_price_ron=${offer.effective_price_ron}`
    );
  }

  if (!Number.isFinite(offer.pack_size_value) || offer.pack_size_value <= 0) {
    throw new Error(
      `Cannot normalize unit price: invalid pack_size_value=${offer.pack_size_value}`
    );
  }

  if (
    offer.pricing_mode === "per_kg_variable" &&
    offer.pack_size_unit !== "kg" &&
    offer.pack_size_unit !== "g"
  ) {
    throw new Error(
      `Variable-weight offer requires mass unit ("kg" or "g"), received "${offer.pack_size_unit}"`
    );
  }

  switch (offer.pack_size_unit) {
    case "kg":
      return {
        normalized_unit_price_ron: roundTo4Decimals(
          offer.effective_price_ron / offer.pack_size_value
        ),
        normalized_unit: "kg",
      };
    case "g":
      return {
        normalized_unit_price_ron: roundTo4Decimals(
          offer.effective_price_ron / (offer.pack_size_value / 1000)
        ),
        normalized_unit: "kg",
      };
    case "l":
      return {
        normalized_unit_price_ron: roundTo4Decimals(
          offer.effective_price_ron / offer.pack_size_value
        ),
        normalized_unit: "l",
      };
    case "ml":
      return {
        normalized_unit_price_ron: roundTo4Decimals(
          offer.effective_price_ron / (offer.pack_size_value / 1000)
        ),
        normalized_unit: "l",
      };
    case "buc":
    case "pack":
      return {
        normalized_unit_price_ron: roundTo4Decimals(
          offer.effective_price_ron / offer.pack_size_value
        ),
        normalized_unit: "buc",
      };
  }
}
