import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/health/route";
import { CatalogHealthReportSchema } from "@/services/ledger";

describe("GET /api/health — Ploiești Value Centre retailer health API", () => {
  it("returns a valid CatalogHealthReport covering all 3 Ploiești Value Centre chains", async () => {
    const response = await GET(new Request("http://localhost:3000/api/health"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const json = await response.json();
    const parsed = CatalogHealthReportSchema.parse(json);

    expect(parsed.region_slug).toBe("ro-ph-ploiesti");
    expect(parsed.city).toBe("Ploiești");
    expect(parsed.retailers.map((r) => r.retailer_slug)).toEqual([
      "lidl",
      "kaufland",
      "carrefour",
    ]);
  });
});
