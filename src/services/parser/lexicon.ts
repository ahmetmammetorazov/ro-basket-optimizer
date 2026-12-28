import type { ClarificationChip, MeasurementUnit } from "@/domain";

export const UNIT_ALIASES: Record<string, MeasurementUnit> = {
  kg: "kg",
  kilogram: "kg",
  kilograme: "kg",
  kilograms: "kg",
  kilo: "kg",
  kilos: "kg",
  g: "g",
  gr: "g",
  gram: "g",
  grame: "g",
  grams: "g",
  l: "l",
  lt: "l",
  litru: "l",
  litri: "l",
  liter: "l",
  liters: "l",
  litre: "l",
  litres: "l",
  ml: "ml",
  mililitri: "ml",
  milliliters: "ml",
  buc: "buc",
  bucata: "buc",
  bucati: "buc",
  pc: "buc",
  pcs: "buc",
  piece: "buc",
  pieces: "buc",
  unit: "buc",
  units: "buc",
  pack: "pack",
  packs: "pack",
  pachet: "pack",
  pachete: "pack",
  punga: "pack",
  pungi: "pack",
  bag: "pack",
  bags: "pack",
  cutie: "pack",
  cutii: "pack",
  box: "pack",
  boxes: "pack",
  caserola: "pack",
  caserole: "pack",
  sticla: "buc",
  sticle: "buc",
  bottle: "buc",
  bottles: "buc",
  doza: "buc",
  doze: "buc",
  can: "buc",
  cans: "buc",
  borcan: "buc",
  borcane: "buc",
  jar: "buc",
  jars: "buc",
  rola: "buc",
  role: "buc",
  roll: "buc",
  rolls: "buc",
  capsula: "buc",
  capsule: "buc",
  loaf: "buc",
  loaves: "buc",
};

export interface BrandLexiconEntry {
  canonicalName: string;
  aliases: string[];
}

export const BRAND_LEXICON: BrandLexiconEntry[] = [
  { canonicalName: "Lay's", aliases: ["lay's", "lays"] },
  { canonicalName: "Zuzu", aliases: ["zuzu"] },
  { canonicalName: "Napolact", aliases: ["napolact"] },
  { canonicalName: "Vel Pitar", aliases: ["vel pitar"] },
  { canonicalName: "Tomi", aliases: ["tomi"] },
  { canonicalName: "Sultan", aliases: ["sultan"] },
  { canonicalName: "Bonduelle", aliases: ["bonduelle"] },
  { canonicalName: "D'aucy", aliases: ["d'aucy", "daucy"] },
  { canonicalName: "Olympia", aliases: ["olympia"] },
  { canonicalName: "Pilos", aliases: ["pilos"] },
  { canonicalName: "K-Classic", aliases: ["k-classic", "k classic"] },
  { canonicalName: "Carrefour Classic", aliases: ["carrefour classic"] },
  { canonicalName: "Proxi", aliases: ["proxi"] },
];

export interface ProductIntentRule {
  category: string;
  cutOrVariant: string;
  keywords: string[];
  defaultUnit?: MeasurementUnit;
}

/**
 * Ordered from most specific (multi-word variants) to general product nouns.
 */
export const PRODUCT_INTENT_RULES: ProductIntentRule[] = [
  {
    category: "meat",
    cutOrVariant: "ground_beef",
    keywords: [
      "ground beef",
      "minced beef",
      "carne tocata de vita",
      "carne tocata vita",
      "vita tocata",
    ],
  },
  {
    category: "meat",
    cutOrVariant: "beef_thigh",
    keywords: [
      "beef thigh",
      "pulpa de vita",
      "pulpa vita",
      "carne de vita",
      "carne vita",
      "beef",
      "vita",
    ],
  },
  {
    category: "meat",
    cutOrVariant: "chicken_drumsticks",
    keywords: [
      "chicken drumsticks",
      "chicken legs",
      "pulpe de pui",
      "pulpe pui",
      "ciocanele de pui",
      "ciocanele pui",
    ],
  },
  {
    category: "meat",
    cutOrVariant: "chicken_breast",
    keywords: [
      "chicken breast",
      "chicken meat",
      "piept de pui dezosat",
      "piept pui dezosat",
      "piept de pui",
      "piept pui",
      "carne de pui",
      "chicken",
      "pui",
    ],
  },
  {
    category: "snacks",
    cutOrVariant: "paprika_chips",
    keywords: [
      "paprika chips",
      "chips paprika",
      "chipsuri paprika",
      "chipsuri cu gust de paprika",
      "paprika",
    ],
  },
  {
    category: "dairy",
    cutOrVariant: "milk",
    keywords: ["whole milk", "lapte de consum", "lapte", "milk"],
  },
  {
    category: "dairy",
    cutOrVariant: "yogurt",
    keywords: ["natural yogurt", "iaurt natural", "iaurt", "yogurt", "yoghurt"],
  },
  {
    category: "dairy",
    cutOrVariant: "butter",
    keywords: ["butter", "unt"],
  },
  {
    category: "dairy",
    cutOrVariant: "telemea_cheese",
    keywords: ["telemea de vaca", "branza telemea", "telemea", "branza", "cheese"],
  },
  {
    category: "dairy",
    cutOrVariant: "sour_cream",
    keywords: ["sour cream", "smantana"],
  },
  {
    category: "eggs",
    cutOrVariant: "eggs",
    keywords: ["eggs", "egg", "oua", "ou"],
  },
  {
    category: "bakery",
    cutOrVariant: "bread",
    keywords: ["sliced bread", "paine feliata", "paine alba", "paine", "bread"],
  },
  {
    category: "pantry",
    cutOrVariant: "sunflower_oil",
    keywords: [
      "sunflower oil",
      "cooking oil",
      "ulei de floarea-soarelui",
      "ulei floarea soarelui",
      "ulei",
      "oil",
    ],
  },
  {
    category: "pantry",
    cutOrVariant: "sugar",
    keywords: ["white sugar", "zahar alb", "zahar", "sugar"],
  },
  {
    category: "produce",
    cutOrVariant: "potatoes",
    keywords: ["white potatoes", "cartofi albi", "cartofi", "potatoes", "potato"],
  },
];

export interface AmbiguousCategoryRule {
  category: string;
  exactTriggers: string[];
  reason: string;
  chips: ClarificationChip[];
}

export const AMBIGUOUS_CATEGORY_RULES: AmbiguousCategoryRule[] = [
  {
    category: "dairy",
    exactTriggers: [
      "dairy products",
      "dairy",
      "lactate",
      "produse lactate",
      "produse din lapte",
    ],
    reason:
      'Broad category "dairy products" could match milk, yogurt, butter, cheese, or sour cream. Pick specific item(s) for accurate store pricing.',
    chips: [
      {
        label: "1 L Milk (3.5%)",
        suggested_query: "1 L milk",
        canonical_category: "dairy",
        canonical_product_slug: "lapte-3-5-1l",
      },
      {
        label: "400 g Natural Yogurt",
        suggested_query: "400 g natural yogurt",
        canonical_category: "dairy",
        canonical_product_slug: "iaurt-natural-400g",
      },
      {
        label: "200 g Butter (82%)",
        suggested_query: "200 g butter",
        canonical_category: "dairy",
        canonical_product_slug: "unt-82-200g",
      },
      {
        label: "300 g Telemea Cheese",
        suggested_query: "300 g telemea cheese",
        canonical_category: "dairy",
        canonical_product_slug: "telemea-vaca-300g",
      },
      {
        label: "400 g Sour Cream (20%)",
        suggested_query: "400 g sour cream",
        canonical_category: "dairy",
        canonical_product_slug: "smantana-20-400g",
      },
    ],
  },
  {
    category: "meat",
    exactTriggers: ["meat", "meats", "carne", "produse din carne"],
    reason:
      'Broad category "meat" varies widely in RON/kg by cut. Choose beef or chicken cut(s) for accurate comparison.',
    chips: [
      {
        label: "1 kg Beef Thigh",
        suggested_query: "1 kg beef thigh",
        canonical_category: "meat",
        canonical_product_slug: "carne-vita-pulpa-kg",
      },
      {
        label: "500 g Ground Beef",
        suggested_query: "500 g ground beef",
        canonical_category: "meat",
        canonical_product_slug: "carne-vita-tocata-500g",
      },
      {
        label: "1 kg Chicken Breast",
        suggested_query: "1 kg chicken breast",
        canonical_category: "meat",
        canonical_product_slug: "piept-pui-dezosat-kg",
      },
      {
        label: "1 kg Chicken Drumsticks",
        suggested_query: "1 kg chicken drumsticks",
        canonical_category: "meat",
        canonical_product_slug: "pulpe-pui-inferioare-kg",
      },
    ],
  },
  {
    category: "snacks",
    exactTriggers: ["snacks", "chips", "chipsuri", "gustari"],
    reason:
      'Broad item "chips/snacks" needs a brand or flavor to compare exact shelf prices.',
    chips: [
      {
        label: "Lay's Paprika (140 g)",
        suggested_query: "140 g Lay's paprika chips",
        canonical_category: "snacks",
        canonical_product_slug: "lays-paprika-140g",
      },
    ],
  },
];
