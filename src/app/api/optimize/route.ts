import { NextResponse } from "next/server";
import { z } from "zod";
import { DEFAULT_LOCATION_SCOPE, getDataSourceMode } from "@/config/location";
import { loadPloiestiFixtureBundle } from "@/db/fixtures";
import { ParsedListItemSchema } from "@/domain";
import { optimizeBasket } from "@/services/optimizer";
import { parseGroceryList } from "@/services/parser";

const OptimizeRequestSchema = z
  .object({
    rawInput: z.string().optional(),
    items: z.array(ParsedListItemSchema).optional(),
    includeLoyaltyPromos: z.boolean().default(true),
    asOf: z.string().datetime({ offset: true }).optional(),
  })
  .refine(
    (data) =>
      Boolean(data.rawInput && data.rawInput.trim().length > 0) ||
      (data.items !== undefined && data.items.length > 0),
    {
      message: "Provide either a non-empty rawInput string or parsed items.",
    }
  );

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  const parsedRequest = OptimizeRequestSchema.safeParse(body);
  if (!parsedRequest.success) {
    return NextResponse.json(
      {
        error: "Invalid optimization request.",
        issues: parsedRequest.error.issues,
      },
      { status: 400 }
    );
  }

  const { rawInput, items, includeLoyaltyPromos, asOf } = parsedRequest.data;
  const parsedItems =
    items && items.length > 0 ? items : parseGroceryList(rawInput ?? "");

  if (parsedItems.length === 0) {
    return NextResponse.json(
      { error: "Could not extract any grocery items from your list." },
      { status: 400 }
    );
  }

  const { stores, canonicalProducts, offers } = loadPloiestiFixtureBundle();
  const dataSourceMode = getDataSourceMode();

  const result = optimizeBasket({
    items: parsedItems,
    offers,
    canonicalProducts,
    stores,
    location: DEFAULT_LOCATION_SCOPE,
    dataSourceMode,
    includeLoyaltyPromos,
    now: asOf ? new Date(asOf) : new Date(),
  });

  return NextResponse.json({
    parsedItems,
    result,
    stores,
  });
}
