import { NextResponse } from "next/server";
import { buildCatalogHealthReport } from "@/services/ledger";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const strict = url.searchParams.get("strict") === "true";

  const report = buildCatalogHealthReport();
  const status =
    strict && report.overall_status === "empty" ? 503 : 200;

  return NextResponse.json(report, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
