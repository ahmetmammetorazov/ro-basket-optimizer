import crypto from "node:crypto";
import { isLikelyNonGrocery } from "../groceryFilter";
import {
  parsePackSize,
  parseRomanianNumber,
  resolveRomanianDateRange,
} from "../normalizer";
import type {
  LoyaltyTier,
  RawOfferCandidateInput,
  ScraperRetailer,
} from "../types";

export interface PdfTextSpan {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PdfPageTextLayout {
  pageNumber: number;
  width: number;
  height: number;
  spans: PdfTextSpan[];
}

interface PriceAnchor {
  id: number;
  raw: string;
  value: number;
  x: number;
  y: number;
  w: number;
  h: number;
  regularPrice: number | null;
  discountPct: number | null;
  loyaltyTier: LoyaltyTier;
  sgrApplies: boolean;
}

interface TextBlock {
  id: number;
  x: number;
  topY: number;
  bottomY: number;
  maxRight: number;
  lines: PdfTextSpan[];
  brand: string | null;
  productName: string;
  packSizeRaw: string;
  unitPriceText: string | null;
  unitPriceNormalizedRon: number | null;
  unitPriceComparableUnit: "kg" | "l" | "piece" | null;
}

const PRICE_TOKEN_PATTERN = /^(\d{1,4},\d{2})\*{0,2}$/;
const DISCOUNT_TOKEN_PATTERN = /^-(\d{1,2})%$/;

const PACK_LINE_PATTERN =
  /^(?:(?:per|\/)\s*(?:100\s*(?:g|ml)|kg|l|buc\.?)|(?:kg|l|buc\.?|bucat[ăa]|bucăți|pachet|set)|(?:cca\.?\s*)?(?:\(?\d+\s*\+\s*\d+\)?\s*[x×]\s*)?(?:\d+\s*[x×]\s*)?\d+(?:[.,]\d+)?\s*(?:de\s+)?(?:kg|g|gr|l|lt|ml|buc\.?|bucat[ăa]|bucăți|piese|plicuri|capsule|role|spălări|spalari|utilizări|utilizari|pungi|foi|tablete|dischete|bat\.?|felii|doze|sticle)(?:\s*\*+)?|(?:masă\s+solidă|plasă|caserolă|pachet|cutie|borcan|sticlă|tavă|pungă)\s*[:.]?\s*\d+(?:[.,]\d+)?\s*(?:kg|g|ml|l|buc\.?|bucat[ăa]|bucăți)?)$/i;

const UNIT_PRICE_LINE_PATTERN =
  /^(?:1\s*(kg|l|buc\.?|spălare|spalare)|100\s*(g|ml))\s*=\s*(\d{1,4}[.,]\d{2})\s*(?:lei|ron)?$/i;

const FLOATING_PACK_BADGE_PATTERN =
  /^(?:plasă|caserolă|cca\.?|pachet|set|cutie|tavă)\s+\d+(?:[.,]\d+)?\s*(?:kg|g|l|ml|buc\.?|bucăți)$/i;

const NON_PRODUCT_LINE_PATTERN =
  /^(?:super\s*pre[tț]|p[âa]n[ăa]\s+la|reducere|la\s+toat[ăa]\s+gama|oferta\s+se\s+aplic[ăa]|oferte\s+valabile|ofert[ăa]\s+valabil[ăa]|articolele\s+se\s+g[ăa]sesc|pre[tț]uri\s+exprimate|se\s+aprovizioneaz[ăa]|produse\s+destinate|toate\s+ofertele|mai\s+multe\s+pe|www\.|kw\s*\d+|cu\s+lidl\s+plus|cu\s+kaufland\s+card|lidl\s+plus|kaufland\s+card|reducerea\s+se\s+aplic[ăa]|aplic[ăa]\s+prin\s+activarea|la\s+casele\s+de\s+marcat|la\s+vitrina|in\s+limita|în\s+limita|stocului|disponibil|garan[tț]ie|\+50\s*bani|pentru\s+produsele|cu\s+simbolul|ambalaj\s+cu\s+garan|de\s+(?:luni|mar[tț]i|miercuri|joi|vineri|s[âa]mb[ăa]t[ăa]|duminic[ăa])|ofertele\s+din\s+aceast[ăa]|la\s+mul[tț]i\s+ani|știi\s+c[ăa]\s+merit[ăa]|prospe[tț]ime|proasp[ăa]t|inspira[tț]ie|cump[ăa]r[ăa]\s+de|prime[șs]ti\s+un|nou!|top\s*pre[tț]|s[ăa]pt[ăa]m[âa]na|\d+\s+la\s+pre[tț]\s+de|cel\s+mult\s+\d+|mult\s+\d+\s+buc|bon\s+fiscal|nu\s+se\s+recomand[ăa]\s+consumul|imagini(?:le)?\s+sunt\s+cu\s+titlu|\d+\s*buc\s*\/\s*\d+\s*set|\d+%\s*(?:bumbac|poliester))/i;

const DETAIL_ONLY_LINE_PATTERN =
  /^(?:calitatea\s+[i1v]+|alc\.?\s*\d|mas[ăa]\s+solid[ăa]|la\s+vitrina|\d+\s*%\s*(?:gr[ăa]sime|glazur[ăa])|din\s+rom[âa]nia|produs\s+[îi]n|provenien[tț][ăa]|orig\.?:|calibru\s+\d|de\s+la\s+pui\s+hr[ăa]ni|cu\s+\d+%\s+porumb|2\s+pahare\s+incluse|ambalat\s+[îi]n|congelat|refrigerat|divers[eă]\s+sortimente|sortimente\s+diverse|diverse\s+arome|diverse\s+modele|diverse\s+dimensiuni|pentru\s+copii|f[ăa]r[ăa]\s+conservan[tț]i|\*+)/i;

function cleanSpanText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isGarbledText(text: string): boolean {
  // Some Lidl footer fonts use broken ToUnicode maps (e.g. "ľSe ǳȝrovizioneǳzǵ")
  const weirdChars = (text.match(/[\u0180-\u024F\u0250-\u02AF]/g) ?? []).length;
  return weirdChars >= 3;
}

/**
 * Merges fragmented tokens on the exact same baseline (e.g., "-" + "26" + "%" -> "-26%",
 * or split words on the same horizontal row).
 */
function mergeHorizontalFragments(spans: PdfTextSpan[]): PdfTextSpan[] {
  const sorted = [...spans].sort((a, b) => a.y - b.y || a.x - b.x);
  const merged: PdfTextSpan[] = [];

  for (const span of sorted) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(prev.y - span.y) <= 1.8 &&
      Math.abs(prev.h - span.h) <= Math.max(2, prev.h * 0.25)
    ) {
      const gap = span.x - (prev.x + prev.w);
      // Merge exact duplicates / shadow overlays on top of each other
      if (
        Math.abs(prev.x - span.x) <= 2 &&
        prev.str.toLowerCase() === span.str.toLowerCase()
      ) {
        prev.w = Math.max(prev.w, span.w);
        continue;
      }
      // Merge adjacent horizontal fragments belonging to the same token/phrase
      if (gap >= -3 && gap <= Math.max(5, prev.h * 0.55)) {
        const needsSpace =
          gap > Math.max(1.8, prev.h * 0.16) &&
          !/[-/(\[]$/.test(prev.str) &&
          !/^[,.;:!?%\])\-]/.test(span.str);
        prev.str = `${prev.str}${needsSpace ? " " : ""}${span.str}`;
        prev.w = Math.max(prev.x + prev.w, span.x + span.w) - prev.x;
        continue;
      }
    }
    merged.push({ ...span });
  }

  return merged;
}

function parseUnitPriceLine(line: string): {
  text: string;
  normalizedRon: number;
  comparableUnit: "kg" | "l" | "piece";
} | null {
  const m = line.match(UNIT_PRICE_LINE_PATTERN);
  if (!m) return null;
  const price = parseRomanianNumber(m[3]!);
  if (price === null || price <= 0) return null;

  if (m[1]) {
    const u = m[1].toLowerCase();
    if (u === "kg") {
      return {
        text: `${price.toFixed(2).replace(".", ",")} lei / kg`,
        normalizedRon: price,
        comparableUnit: "kg",
      };
    }
    if (u === "l") {
      return {
        text: `${price.toFixed(2).replace(".", ",")} lei / L`,
        normalizedRon: price,
        comparableUnit: "l",
      };
    }
    return {
      text: `${price.toFixed(2).replace(".", ",")} lei / buc`,
      normalizedRon: price,
      comparableUnit: "piece",
    };
  }

  if (m[2]) {
    const u = m[2].toLowerCase();
    if (u === "g") {
      return {
        text: `${price.toFixed(2).replace(".", ",")} lei / 100 g`,
        normalizedRon: Math.round(price * 1000) / 100,
        comparableUnit: "kg",
      };
    }
    return {
      text: `${price.toFixed(2).replace(".", ",")} lei / 100 ml`,
      normalizedRon: Math.round(price * 1000) / 100,
      comparableUnit: "l",
    };
  }

  return null;
}

function isAllCapsBrandLine(line: string): boolean {
  const letters = line.replace(/[^A-Za-zĂÂÎȘȚăâîșț]/g, "");
  if (letters.length < 2 || letters.length > 26) return false;
  if (PACK_LINE_PATTERN.test(line)) return false;
  if (/^\d/.test(line)) return false;
  return letters === letters.toUpperCase();
}

function joinRomanianLines(lines: string[]): string {
  let result = "";
  for (const raw of lines) {
    const part = raw.trim();
    if (!part) continue;
    if (!result) {
      result = part;
    } else if (result.endsWith("-") && !result.endsWith(" -")) {
      // Join hyphenated word breaks like "floarea-" + "soarelui" -> "floarea-soarelui"
      result = `${result}${part}`;
    } else {
      result = `${result} ${part}`;
    }
  }
  return result.replace(/\s+/g, " ").trim();
}

function detectPageValidity(
  spans: PdfTextSpan[],
  now: Date,
  defaultValidFrom?: string | null,
  defaultValidTo?: string | null
): { validFrom: string | null; validTo: string | null } {
  for (const s of spans) {
    if (s.y > 140 && s.y < 520) continue;
    if (
      /(?:de\s+(?:luni|mar[tț]i|miercuri|joi|vineri|s[âa]mb[ăa]t[ăa]|duminic[ăa])|valabil[eă]?\s+[îi]n\s+perioada|\d{1,2}\.\d{2}(?:\.\d{4})?\s*[-–]\s*\d{1,2}\.\d{2})/i.test(
        s.str
      )
    ) {
      const resolved = resolveRomanianDateRange(
        s.str,
        now,
        defaultValidFrom,
        defaultValidTo
      );
      if (resolved.validFrom && resolved.validTo) {
        const startMs = Date.parse(`${resolved.validFrom}T00:00:00Z`);
        const endMs = Date.parse(`${resolved.validTo}T00:00:00Z`);
        const spanDays = (endMs - startMs) / 86_400_000;
        const minReasonableMs = now.getTime() - 120 * 86_400_000;
        const maxReasonableMs = now.getTime() + 60 * 86_400_000;
        if (
          Number.isFinite(startMs) &&
          Number.isFinite(endMs) &&
          spanDays >= 0 &&
          spanDays <= 45 &&
          startMs >= minReasonableMs &&
          endMs <= maxReasonableMs
        ) {
          return resolved;
        }
      }
    }
  }
  return {
    validFrom: defaultValidFrom ?? null,
    validTo: defaultValidTo ?? null,
  };
}

function detectSectionCategory(spans: PdfTextSpan[]): string | null {
  for (const s of spans) {
    if (s.y > 95) continue;
    if (
      s.h >= 8 &&
      s.h <= 22 &&
      s.str.length >= 4 &&
      s.str.length <= 55 &&
      !/\d{2}\.\d{2}|www\.|kw\s*\d+|ofertele\s+din|prospe[tț]ime|știi\s+c[ăa]|la\s+mul[tț]i/i.test(
        s.str
      )
    ) {
      return s.str;
    }
  }
  return null;
}

/**
 * Pure spatial extractor for a single PDF page layout (unit-testable without I/O).
 */
export function extractOffersFromPdfPageLayout(
  layout: PdfPageTextLayout,
  options: {
    retailer: ScraperRetailer;
    storeLocation: string;
    sourceUrl: string;
    scrapedAt: string;
    now?: Date;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly?: boolean;
  }
): RawOfferCandidateInput[] {
  const now = options.now ?? new Date();
  const groceryOnly = options.groceryOnly ?? true;

  // 1. Clean raw spans & drop tiny stamp letters ("ÎN LIMITA STOCULUI DISPONIBIL") + footer boilerplate
  const rawCleaned: PdfTextSpan[] = [];
  for (const s of layout.spans) {
    const str = cleanSpanText(s.str);
    if (!str || isGarbledText(str)) continue;
    // Skip page footer legal boilerplate
    if (s.y > layout.height - 46 && s.h <= 11) continue;
    // Skip rotated/split single-letter "ÎN LIMITA STOCULUI DISPONIBIL" badges
    if (s.h < 7.5 && str.length <= 4 && !/^\d/.test(str)) continue;
    rawCleaned.push({ ...s, str });
  }

  const spans = mergeHorizontalFragments(rawCleaned);
  if (spans.length === 0) return [];

  const pageDates = detectPageValidity(
    spans,
    now,
    options.catalogValidFrom,
    options.catalogValidTo
  );
  const pageCategory = detectSectionCategory(spans);

  // Detect Kaufland Card horizontal section banner (items below this banner require Kaufland Card)
  let kauflandCardBannerY: number | null = null;
  if (options.retailer === "kaufland") {
    for (const s of spans) {
      if (
        /reducerea\s+se\s+aplic[ăa]\s+prin\s+scanarea/i.test(s.str) ||
        (/kaufland\s*card/i.test(s.str) && s.h >= 11 && s.x >= 50)
      ) {
        kauflandCardBannerY =
          kauflandCardBannerY === null ? s.y : Math.min(kauflandCardBannerY, s.y);
      }
    }
  }

  // 2. Identify active price anchors (large font >= 18pt matching Romanian comma decimal)
  const priceAnchors: PriceAnchor[] = [];
  const usedAsPriceIds = new Set<number>();

  spans.forEach((s, idx) => {
    if (s.h < 18) return;
    const m = s.str.match(PRICE_TOKEN_PATTERN);
    if (!m) return;
    const val = parseRomanianNumber(m[1]!);
    if (val === null || val <= 0 || val > 999) return;

    // Deduplicate identical price rendered twice at the exact same spot
    const dup = priceAnchors.find(
      (p) =>
        Math.abs(p.x - s.x) <= 6 &&
        Math.abs(p.y - s.y) <= 6 &&
        Math.abs(p.value - val) < 0.005
    );
    if (dup) {
      usedAsPriceIds.add(idx);
      return;
    }

    usedAsPriceIds.add(idx);
    priceAnchors.push({
      id: priceAnchors.length,
      raw: m[1]!,
      value: val,
      x: s.x,
      y: s.y,
      w: s.w,
      h: s.h,
      regularPrice: null,
      discountPct: null,
      loyaltyTier:
        kauflandCardBannerY !== null && s.y > kauflandCardBannerY + 15
          ? "kaufland_card"
          : "standard",
      sgrApplies: false,
    });
  });

  if (priceAnchors.length === 0) return [];

  // 3. Attach nearby old/regular prices, discount %, loyalty badges, and SGR badges to each PriceAnchor
  const consumedMetaSpanIds = new Set<number>(usedAsPriceIds);

  for (const anchor of priceAnchors) {
    let bestOld: { idx: number; val: number; dist: number } | null = null;
    let bestDiscount: { idx: number; pct: number; dist: number } | null = null;

    spans.forEach((s, idx) => {
      if (usedAsPriceIds.has(idx)) return;
      const dx = s.x - anchor.x;
      const dy = s.y - anchor.y;

      // Old / strikethrough price (smaller font than active price, strictly higher value, right above/beside)
      const oldMatch = s.str.match(/^(\d{1,4},\d{2})$/);
      if (
        oldMatch &&
        s.h >= 8.5 &&
        s.h < anchor.h * 0.85 &&
        dx >= -35 &&
        dx <= anchor.w + 40 &&
        dy >= -anchor.h * 1.45 - 25 &&
        dy <= 16
      ) {
        const oldVal = parseRomanianNumber(oldMatch[1]!);
        if (
          oldVal !== null &&
          oldVal > anchor.value &&
          oldVal <= anchor.value * 4
        ) {
          const dist = Math.hypot(dx, dy);
          if (!bestOld || dist < bestOld.dist) {
            bestOld = { idx, val: oldVal, dist };
          }
        }
      }

      // Discount badge (-25%, -33%, etc.)
      const discMatch = s.str.match(DISCOUNT_TOKEN_PATTERN);
      if (
        discMatch &&
        dx >= -45 &&
        dx <= anchor.w + 45 &&
        dy >= -anchor.h * 1.6 - 35 &&
        dy <= 16
      ) {
        const pct = Number.parseInt(discMatch[1]!, 10);
        if (pct > 0 && pct <= 80) {
          const dist = Math.hypot(dx, dy);
          if (!bestDiscount || dist < bestDiscount.dist) {
            bestDiscount = { idx, pct, dist };
          }
        }
      }

      // Local loyalty badge ("Cu Lidl Plus", "Kaufland Card") right near the price
      if (
        dx >= -55 &&
        dx <= anchor.w + 65 &&
        dy >= -anchor.h * 1.8 - 45 &&
        dy <= 25
      ) {
        if (/lidl\s*plus/i.test(s.str)) {
          anchor.loyaltyTier = "lidl_plus";
          consumedMetaSpanIds.add(idx);
        } else if (/kaufland\s*card/i.test(s.str) && s.h < 12) {
          anchor.loyaltyTier = "kaufland_card";
          consumedMetaSpanIds.add(idx);
        }
      }

      // Nearby SGR badge ("+50 bani", "GARANȚIE")
      if (
        /\+50\s*bani|garan[tț]ie|ambalaj\s+cu\s+garan/i.test(s.str) &&
        Math.hypot(dx, dy) <= 135
      ) {
        anchor.sgrApplies = true;
      }
    });

    if (bestOld) {
      anchor.regularPrice = (bestOld as { idx: number; val: number }).val;
      consumedMetaSpanIds.add((bestOld as { idx: number }).idx);
    }
    if (bestDiscount) {
      anchor.discountPct = (bestDiscount as { idx: number; pct: number }).pct;
      consumedMetaSpanIds.add((bestDiscount as { idx: number }).idx);
    }
  }

  // Collect floating pack-size badges (Lidl produce/meat badges like "plasă 2 kg", "cca. 1,2 kg")
  const floatingPackBadges: PdfTextSpan[] = [];
  spans.forEach((s, idx) => {
    if (consumedMetaSpanIds.has(idx)) return;
    if (s.h >= 9.5 && s.h <= 15 && FLOATING_PACK_BADGE_PATTERN.test(s.str)) {
      floatingPackBadges.push(s);
      consumedMetaSpanIds.add(idx);
    }
  });

  // 4. Cluster body text lines into left-aligned vertical Product Text Blocks
  const bodySpans: PdfTextSpan[] = [];
  spans.forEach((s, idx) => {
    if (consumedMetaSpanIds.has(idx)) return;
    if (s.h < 7.2 || s.h > 19) return;
    if (s.str.length < 2) return;
    if (NON_PRODUCT_LINE_PATTERN.test(s.str)) return;
    if (/^\d{1,4},\d{2}\*{0,2}$/.test(s.str)) return;
    if (/^-?\d{1,2}%$/.test(s.str)) return;
    if (/^[\d\s.*-]+$/.test(s.str)) return;
    bodySpans.push(s);
  });

  // Sort top-to-bottom then left-to-right to form vertical columns
  bodySpans.sort((a, b) => a.y - b.y || a.x - b.x);

  const rawBlocks: PdfTextSpan[][] = [];
  for (const span of bodySpans) {
    let bestBlock: PdfTextSpan[] | null = null;
    let bestGap = Infinity;

    for (const block of rawBlocks) {
      const last = block[block.length - 1]!;
      const first = block[0]!;
      const xDiff = Math.min(
        Math.abs(span.x - first.x),
        Math.abs(span.x - last.x)
      );
      const dy = span.y - last.y;
      const maxVerticalGap = Math.max(22, last.h * 1.45);
      if (xDiff <= 6 && dy > 0 && dy <= maxVerticalGap) {
        if (dy < bestGap) {
          bestGap = dy;
          bestBlock = block;
        }
      }
    }

    if (bestBlock) {
      bestBlock.push(span);
    } else {
      rawBlocks.push([span]);
    }
  }

  // Parse each clustered block into structured product fields
  const textBlocks: TextBlock[] = [];
  for (const lines of rawBlocks) {
    const titleLines: string[] = [];
    const brandLines: string[] = [];
    let packSizeRaw = "";
    let unitPriceText: string | null = null;
    let unitPriceNormalizedRon: number | null = null;
    let unitPriceComparableUnit: "kg" | "l" | "piece" | null = null;
    let seenNonBrand = false;

    for (const line of lines) {
      const txt = line.str.replace(/\*+$/, "").trim();
      if (!txt) continue;

      const parsedUnit = parseUnitPriceLine(txt);
      if (parsedUnit) {
        unitPriceText = parsedUnit.text;
        unitPriceNormalizedRon = parsedUnit.normalizedRon;
        unitPriceComparableUnit = parsedUnit.comparableUnit;
        continue;
      }

      if (PACK_LINE_PATTERN.test(txt)) {
        // Prefer more specific pack size over bare "buc" / "kg" if both appear
        if (
          !packSizeRaw ||
          (/\d/.test(txt) && !/\d/.test(packSizeRaw)) ||
          (/^\d+\s*[x×]/.test(txt) && !/^\d+\s*[x×]/.test(packSizeRaw))
        ) {
          packSizeRaw = txt;
        }
        continue;
      }

      if (DETAIL_ONLY_LINE_PATTERN.test(txt)) {
        // Still extract embedded weight from detail lines like "masă solidă: 850 g"
        if (!packSizeRaw) {
          const embeddedPack = txt.match(
            /\d+(?:[.,]\d+)?\s*(?:kg|g|ml|l|buc)\b/i
          );
          if (embeddedPack) {
            packSizeRaw = embeddedPack[0];
          }
        }
        continue;
      }

      if (!seenNonBrand && isAllCapsBrandLine(txt) && line.h <= 16.5) {
        brandLines.push(txt);
      } else {
        seenNonBrand = true;
        titleLines.push(txt);
      }
    }

    // If a block only had uppercase lines (e.g., "NUTLINE SEMINȚE"), treat as title
    let brand: string | null = null;
    let productName = "";
    if (titleLines.length > 0) {
      brand = brandLines.length > 0 ? joinRomanianLines(brandLines) : null;
      const joinedTitle = joinRomanianLines(titleLines);
      productName =
        brand && !joinedTitle.toLowerCase().includes(brand.toLowerCase())
          ? `${brand} ${joinedTitle}`
          : joinedTitle;
    } else if (brandLines.length >= 2) {
      brand = brandLines[0]!;
      productName = joinRomanianLines(brandLines);
    }

    productName = productName.replace(/\s+/g, " ").trim();
    if (
      productName.length < 3 ||
      productName.length > 130 ||
      NON_PRODUCT_LINE_PATTERN.test(productName) ||
      /bon\s+fiscal|limita\s+stocului|la\s+casele\s+de\s+marcat/i.test(productName)
    ) {
      continue;
    }
    // Reject dangling lowercase preposition fragments (e.g., "de porc", "cu unt")
    if (/^(?:de|din|cu|la|pentru|si|și)\s+\S+$/i.test(productName)) {
      continue;
    }
    // Reject purely numeric or banner noise
    if (!/[a-zA-ZăâîșțĂÂÎȘȚ]{3,}/.test(productName)) continue;

    const topY = Math.min(...lines.map((l) => l.y));
    const bottomY = Math.max(...lines.map((l) => l.y));
    const maxRight = Math.max(...lines.map((l) => l.x + l.w));

    // If no pack size inside block, look for a floating Lidl pack badge just above this block
    if (!packSizeRaw && floatingPackBadges.length > 0) {
      let bestBadge: { str: string; dist: number } | null = null;
      for (const badge of floatingPackBadges) {
        const dx = Math.abs(badge.x - lines[0]!.x);
        const dy = topY - badge.y;
        if (dx <= 75 && dy >= 10 && dy <= 310) {
          const dist = Math.hypot(dx, dy * 0.5);
          if (!bestBadge || dist < bestBadge.dist) {
            bestBadge = { str: badge.str, dist };
          }
        }
      }
      if (bestBadge) {
        packSizeRaw = bestBadge.str;
      }
    }

    textBlocks.push({
      id: textBlocks.length,
      x: lines[0]!.x,
      topY,
      bottomY,
      maxRight,
      lines,
      brand,
      productName,
      packSizeRaw,
      unitPriceText,
      unitPriceNormalizedRon,
      unitPriceComparableUnit,
    });
  }

  if (textBlocks.length === 0) return [];

  // 5. Optimal 1-to-1 spatial matching between text blocks and active price anchors
  interface MatchEdge {
    block: TextBlock;
    anchor: PriceAnchor;
    cost: number;
  }

  const edges: MatchEdge[] = [];

  for (const block of textBlocks) {
    const parsedPack = parsePackSize(block.packSizeRaw || block.productName);

    for (const anchor of priceAnchors) {
      const dxLeft = anchor.x - block.x;
      const dxFromRight = anchor.x - block.maxRight;
      const dyBottom = anchor.y - block.bottomY;
      const dyTop = anchor.y - block.topY;

      let geomCost: number | null = null;

      // Mode A: Side-by-side (price to the RIGHT of text block, aligned near block bottom)
      if (
        dxLeft >= 20 &&
        dxLeft <= 190 &&
        dxFromRight >= -25 &&
        dxFromRight <= 135 &&
        dyBottom >= -30 &&
        dyBottom <= 48
      ) {
        geomCost = Math.abs(dyBottom) * 2.2 + Math.max(0, dxFromRight) * 0.9 + dxLeft * 0.35;
      }

      // Mode B: Stacked (price directly BELOW text block, roughly same column)
      const stackedDx = Math.abs(anchor.x - block.x);
      if (
        stackedDx <= 68 &&
        dyBottom >= 14 &&
        dyBottom <= 135
      ) {
        const stackedCost = stackedDx * 1.4 + dyBottom * 0.85 + 15;
        if (geomCost === null || stackedCost < geomCost) {
          geomCost = stackedCost;
        }
      }

      // Mode C: Mirrored side-by-side (price to the LEFT of text block)
      const leftGap = block.x - (anchor.x + anchor.w);
      if (
        leftGap >= -12 &&
        leftGap <= 55 &&
        dyBottom >= -22 &&
        dyBottom <= 32 &&
        dyTop >= -10
      ) {
        const leftCost = Math.abs(dyBottom) * 2.4 + Math.max(0, leftGap) * 1.2 + 35;
        if (geomCost === null || leftCost < geomCost) {
          geomCost = leftCost;
        }
      }

      if (geomCost === null) continue;

      // Cross-check unit price math when both pack size and printed unit price are available!
      if (
        block.unitPriceNormalizedRon !== null &&
        block.unitPriceComparableUnit !== null &&
        parsedPack.baseUnit === block.unitPriceComparableUnit &&
        parsedPack.totalBaseQuantity &&
        parsedPack.totalBaseQuantity > 0
      ) {
        const computedUnit = anchor.value / parsedPack.totalBaseQuantity;
        const ratio =
          Math.abs(computedUnit - block.unitPriceNormalizedRon) /
          block.unitPriceNormalizedRon;
        if (ratio <= 0.12) {
          // Mathematical confirmation — almost guaranteed true match!
          geomCost = Math.max(0, geomCost - 60);
        } else if (ratio > 0.25 && !/\(\d+\+\d+\)/.test(block.packSizeRaw)) {
          // Strong contradiction — reject mismatched neighbor!
          continue;
        }
      }

      edges.push({ block, anchor, cost: geomCost });
    }
  }

  edges.sort((a, b) => a.cost - b.cost);

  const matchedBlocks = new Set<number>();
  const matchedAnchors = new Set<number>();
  const candidates: RawOfferCandidateInput[] = [];

  const sourceHash = crypto
    .createHash("sha256")
    .update(options.sourceUrl)
    .digest("hex")
    .slice(0, 8);

  for (const edge of edges) {
    if (matchedBlocks.has(edge.block.id) || matchedAnchors.has(edge.anchor.id)) {
      continue;
    }
    matchedBlocks.add(edge.block.id);
    matchedAnchors.add(edge.anchor.id);

    const { block, anchor } = edge;
    if (groceryOnly && isLikelyNonGrocery(block.productName, pageCategory)) {
      continue;
    }

    candidates.push({
      retailer: options.retailer,
      store_location: options.storeLocation,
      source_type: "pdf_ocr_fallback",
      external_id: `${options.retailer}-pdf-${sourceHash}-p${layout.pageNumber}-${block.id}`,
      product_name: block.productName,
      brand: block.brand,
      category: pageCategory,
      pack_size_raw: block.packSizeRaw,
      active_price_ron: anchor.value,
      regular_price_ron: anchor.regularPrice,
      discount_pct: anchor.discountPct,
      unit_price_text: block.unitPriceText,
      loyalty_tier: anchor.loyaltyTier,
      sgr_deposit_applies: anchor.sgrApplies ? true : undefined,
      valid_from: pageDates.validFrom,
      valid_to: pageDates.validTo,
      availability_status: "available",
      image_url: null,
      source_url: options.sourceUrl,
      scraped_at: options.scrapedAt,
    });
  }

  return candidates;
}

/**
 * Extracts structured offers directly from a vector PDF's embedded text layer
 * using `pdfjs-dist` (100% local, deterministic, zero external API calls).
 */
export async function extractOffersFromVectorPdf(
  pdfBytes: Uint8Array,
  options: {
    retailer: ScraperRetailer;
    storeLocation: string;
    sourceUrl: string;
    scrapedAt: string;
    now?: Date;
    catalogValidFrom?: string | null;
    catalogValidTo?: string | null;
    groceryOnly?: boolean;
  }
): Promise<{
  pageCount: number;
  pagesWithText: number;
  candidates: RawOfferCandidateInput[];
}> {
  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes),
    verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    useSystemFonts: true,
  });
  const doc = await loadingTask.promise;

  const candidates: RawOfferCandidateInput[] = [];
  let pagesWithText = 0;

  try {
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();

      const spans: PdfTextSpan[] = [];
      for (const item of textContent.items) {
        if (!("str" in item) || typeof item.str !== "string") continue;
        if (!item.str.trim()) continue;
        const t = item.transform as number[];
        const h = Math.hypot(t[2] ?? 0, t[3] ?? 0);
        spans.push({
          str: item.str,
          x: t[4] ?? 0,
          y: viewport.height - (t[5] ?? 0),
          w: typeof item.width === "number" ? item.width : 0,
          h,
        });
      }

      if (spans.length > 0) {
        pagesWithText += 1;
        const pageCandidates = extractOffersFromPdfPageLayout(
          {
            pageNumber,
            width: viewport.width,
            height: viewport.height,
            spans,
          },
          options
        );
        candidates.push(...pageCandidates);
      }
    }
  } finally {
    await loadingTask.destroy();
  }

  return {
    pageCount: doc.numPages,
    pagesWithText,
    candidates,
  };
}
