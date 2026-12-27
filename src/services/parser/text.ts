const ROMANIAN_DIACRITIC_MAP: Record<string, string> = {
  ă: "a",
  â: "a",
  î: "i",
  ș: "s",
  ş: "s",
  ț: "t",
  ţ: "t",
};

/**
 * Normalizes Romanian/English text to lowercase ASCII for reliable matching
 * while preserving apostrophes and basic decimals/percentages.
 */
export function normalizeForMatching(input: string): string {
  return input
    .normalize("NFC")
    .toLowerCase()
    .replace(/[ăâîșşțţ]/g, (ch) => ROMANIAN_DIACRITIC_MAP[ch] ?? ch)
    .replace(/[’`´]/g, "'")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Splits a raw shopping list string into individual item phrases.
 * Preserves Romanian decimal commas (e.g. "1,5 kg") while splitting on
 * list commas, semicolons, newlines, and bullet points.
 */
export function splitGroceryInput(input: string): string[] {
  if (!input.trim()) {
    return [];
  }

  return input
    .split(/\r?\n|;|(?<!\d),|,(?!\d)/)
    .map((segment) =>
      segment
        .trim()
        .replace(/^(?:[-*•]+|\d+[.)])\s+/, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter((segment) => segment.length > 0);
}

/**
 * Parses a decimal number written with either dot or Romanian comma ("1,5" -> 1.5).
 */
export function parseLocaleNumber(raw: string): number {
  return Number.parseFloat(raw.replace(",", "."));
}
