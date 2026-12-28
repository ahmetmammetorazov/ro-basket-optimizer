import { BasketOptimizerWorkbench } from "@/components/BasketOptimizerWorkbench";
import { getDataSourceMode } from "@/config/location";
import { loadPloiestiStores } from "@/db/fixtures";
import { resolvePloiestiOffersForMode } from "@/services/ingestion";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const stores = loadPloiestiStores();
  const resolved = resolvePloiestiOffersForMode(getDataSourceMode());

  return (
    <main>
      <BasketOptimizerWorkbench
        initialStores={stores}
        initialCatalogMeta={{
          dataSourceMode: resolved.dataSourceMode,
          liveOfferCount: resolved.liveOfferCount,
          fixtureOfferCount: resolved.fixtureOfferCount,
        }}
      />
    </main>
  );
}
