import { BasketOptimizerWorkbench } from "@/components/BasketOptimizerWorkbench";
import { loadPloiestiStores } from "@/db/fixtures";

export default function HomePage() {
  const stores = loadPloiestiStores();

  return (
    <main>
      <BasketOptimizerWorkbench initialStores={stores} />
    </main>
  );
}
