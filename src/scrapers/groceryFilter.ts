import { normalizeForMatching } from "@/services/parser";

/**
 * Excludes non-supermarket hardware, electronics, apparel, furniture, toys,
 * auto, and pet supplies while ALLOWING both groceries (food & beverages)
 * AND personal care / household essentials (shampoo, shower gel, toothpaste,
 * soap, diapers, detergents, toilet paper).
 */
const EXCLUDED_CATEGORY_PATTERN =
  /\b(electrocasnice|aspiratoare|textile|fashion|imbracaminte|incaltaminte|jucarii|atelier|gradina|parkside|sport|fitness|locuinta|amenajare|mobilier|auto|pet\s*shop|petshop|pet\s+food|animale|tutun|tigari|bricolaj|unelte|multimedia|tehnologie|flori|plante)\b/i;

const EXCLUDED_TITLE_PATTERN =
  /\b(aspirator|parkside|bormasina|surubelnita|ciocan|fierastrau|pantaloni|tricou|geaca|hanorac|pulover|pijama|blugi|colanti|fleece|esmara|livergy|crivit|sosete|papuci|lenjerie|incaltaminte|perna|pilota|prosop\b|bumbac|tigaie|oala|crati[t]a|farfurie|cuptor electric|jucarie|hrana.*cain|hrana.*pisic|hrana umeda|pentru pisici|pentru caini|mini dog|dog food|cat food|pedigree|whiskas|friskies|nisip pisici|lumanare|bec led|baterii|prelungitor|vopsea.*oua|vopsea granulata|phalaenopsis|orhidee|kalanchoe|spathiphyllum|buchet\s+(?:de\s+)?(?:lalele|trandafiri|crizanteme|flori)|in ghiveci|diametru ghiveci|diametru vas|inaltime planta|vas ceramic|trandafir\b|marimi:\s*[smlx]|material:\s*(?:poliester|plastic)|scaun auto|servetele umede auto|solutie de degivrare|banda elastica|banda sport|benzi pentru fitness|gimnastica|antrenament|bandaj pentru fixare|set curatenie|set de coafat|periuta de dinti electrica)\b/i;

/**
 * Returns true if a scraped item is outside supermarket grocery + personal care
 * + household essentials (e.g., power tools, clothing, electronics, pet food).
 */
export function isLikelyNonGrocery(
  productName: string,
  category?: string | null
): boolean {
  const normCategory = normalizeForMatching(category ?? "");
  if (normCategory && EXCLUDED_CATEGORY_PATTERN.test(normCategory)) {
    return true;
  }

  const normTitle = normalizeForMatching(productName);
  if (EXCLUDED_TITLE_PATTERN.test(normTitle)) {
    return true;
  }

  return false;
}
