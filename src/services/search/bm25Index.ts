import type { RawOffer } from "@/domain";
import { normalizeForMatching } from "@/services/parser/text";

const STOP_WORDS = new Set([
  "de",
  "cu",
  "din",
  "la",
  "si",
  "in",
  "pe",
  "pentru",
  "un",
  "una",
  "o",
  "of",
  "and",
  "with",
  "the",
  "for",
  "per",
  "tip",
  "stil",
]);

/**
 * Curated Romanian/English morphological stem normalizations for grocery nouns
 * so singular/plural and diminutive forms match identically in BM25.
 */
const STEM_EXCEPTIONS: Record<string, string> = {
  oua: "ou",
  oule: "ou",
  ouale: "ou",
  eggs: "egg",
  cartofi: "cartof",
  cartofiori: "cartof",
  potatoes: "potato",
  pulpe: "pulp",
  pulpa: "pulp",
  rosii: "rosi",
  rosie: "rosi",
  tomatoes: "tomato",
  mere: "mar",
  marul: "mar",
  apples: "apple",
  banane: "banan",
  banana: "banan",
  bananas: "banan",
  portocale: "portocal",
  portocala: "portocal",
  oranges: "orang",
  orange: "orang",
  ciuperci: "ciuperc",
  ciuperca: "ciuperc",
  mushrooms: "mushroom",
  branzeturi: "branz",
  branza: "branz",
  iaurturi: "iaurt",
  chipsuri: "chip",
  chips: "chip",
  carnati: "carnat",
  carnaciori: "carnat",
  sausages: "sausag",
  sausage: "sausag",
  aripioare: "arip",
  aripi: "arip",
  wings: "wing",
  sticle: "sticl",
  sticla: "sticl",
  pachete: "pachet",
  caserole: "caserol",
  caserola: "caserol",
  boabe: "boab",
  capsule: "capsul",
  tablete: "tablet",
  prosoape: "prosop",
  servetele: "servetel",
  legume: "legum",
  fructe: "fruct",
  paste: "past",
  spaghete: "spaghet",
  spaghetti: "spaghet",
  biscuiti: "biscuit",
  napolitane: "napolitan",
  bomboane: "bomboan",
  prajituri: "prajitur",
  bauturi: "bautur",
  bautura: "bautur",
  bucati: "bucat",
  bucata: "bucat",
  muschiulet: "muschi",
};

export function stemGroceryToken(rawToken: string): string {
  const token = rawToken.toLowerCase();
  if (STEM_EXCEPTIONS[token]) {
    return STEM_EXCEPTIONS[token]!;
  }
  if (token.length <= 4) {
    return token;
  }
  // Light Romanian definite-article / plural suffix trimming (conservative to avoid over-stemming)
  if (token.endsWith("urile") && token.length > 7) return token.slice(0, -5);
  if (token.endsWith("ilor") && token.length > 6) return token.slice(0, -4);
  if (token.endsWith("ului") && token.length > 6) return token.slice(0, -4);
  if (token.endsWith("uri") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("ele") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("ile") && token.length > 6) return token.slice(0, -3);
  if (token.endsWith("ul") && token.length > 5) return token.slice(0, -2);
  if (token.endsWith("es") && token.length > 5) return token.slice(0, -2);
  if (token.endsWith("s") && token.length > 4 && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

export function tokenizeStemmed(text: string): string[] {
  return normalizeForMatching(text)
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !STOP_WORDS.has(tok))
    .map(stemGroceryToken);
}

function buildCharTrigrams(text: string): Map<string, number> {
  const norm = ` ${normalizeForMatching(text).replace(/[^a-z0-9]+/g, " ").trim()} `;
  const map = new Map<string, number>();
  if (norm.length < 3) return map;
  for (let i = 0; i <= norm.length - 3; i += 1) {
    const tri = norm.slice(i, i + 3);
    map.set(tri, (map.get(tri) ?? 0) + 1);
  }
  return map;
}

/**
 * Character 3-gram cosine similarity (0..1) providing typo & morphology
 * resilience across Romanian and English product titles.
 */
export function computeTrigramSimilarity(a: string, b: string): number {
  const triA = buildCharTrigrams(a);
  const triB = buildCharTrigrams(b);
  if (triA.size === 0 || triB.size === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (const [k, v] of triA.entries()) {
    normA += v * v;
    const vb = triB.get(k);
    if (vb) dot += v * vb;
  }
  for (const v of triB.values()) {
    normB += v * v;
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

interface IndexedDoc {
  id: string;
  length: number;
  termFreqs: Map<string, number>;
  titleNormalized: string;
}

/**
 * Lightweight Okapi BM25 index (k1 = 1.5, b = 0.75) over stemmed Romanian/English
 * grocery tokens. Indexing ~2,000 offers takes <3 ms in memory.
 */
export class Bm25CatalogIndex {
  private readonly docs = new Map<string, IndexedDoc>();
  private readonly idf = new Map<string, number>();
  private readonly avgDocLen: number;
  private readonly k1 = 1.5;
  private readonly b = 0.75;

  constructor(offers: RawOffer[]) {
    const df = new Map<string, number>();
    let totalLen = 0;

    for (const offer of offers) {
      const titleAndBrand = [offer.raw_brand ?? "", offer.raw_title].join(" ");
      // Weight title + brand tokens 2x relative to category_hint
      const tokens = [
        ...tokenizeStemmed(titleAndBrand),
        ...tokenizeStemmed(titleAndBrand),
        ...tokenizeStemmed(offer.category_hint ?? ""),
      ];
      const tf = new Map<string, number>();
      for (const tok of tokens) {
        tf.set(tok, (tf.get(tok) ?? 0) + 1);
      }
      for (const uniqueTok of tf.keys()) {
        df.set(uniqueTok, (df.get(uniqueTok) ?? 0) + 1);
      }
      totalLen += tokens.length;
      this.docs.set(offer.external_id, {
        id: offer.external_id,
        length: tokens.length,
        termFreqs: tf,
        titleNormalized: normalizeForMatching(titleAndBrand),
      });
    }

    const N = Math.max(1, offers.length);
    this.avgDocLen = Math.max(1, totalLen / N);

    for (const [term, docFreq] of df.entries()) {
      // Standard Okapi BM25 IDF with non-negative floor
      const val = Math.log((N - docFreq + 0.5) / (docFreq + 0.5) + 1);
      this.idf.set(term, val);
    }
  }

  scoreDocument(
    externalId: string,
    weightedQueryTerms: Array<{ term: string; weight: number }>
  ): number {
    const doc = this.docs.get(externalId);
    if (!doc || doc.length === 0) return 0;

    let score = 0;
    const lenNorm = 1 - this.b + (this.b * doc.length) / this.avgDocLen;

    for (const { term, weight } of weightedQueryTerms) {
      const tf = doc.termFreqs.get(term) ?? 0;
      if (tf === 0) continue;
      const idf = this.idf.get(term) ?? 0.5;
      const numer = tf * (this.k1 + 1);
      const denom = tf + this.k1 * lenNorm;
      score += weight * idf * (numer / denom);
    }

    return score;
  }
}

export interface RankedChannel {
  ids: string[];
  weight: number;
}

/**
 * Weighted Reciprocal Rank Fusion (RRF):
 * score(d) = Σ weight_c / (k + rank_c(d))
 */
export function fuseRanksWithRrf(
  channels: RankedChannel[],
  k: number = 60
): Map<string, number> {
  const fused = new Map<string, number>();

  for (const channel of channels) {
    for (let i = 0; i < channel.ids.length; i += 1) {
      const id = channel.ids[i]!;
      const contribution = channel.weight / (k + i + 1);
      fused.set(id, (fused.get(id) ?? 0) + contribution);
    }
  }

  return fused;
}
