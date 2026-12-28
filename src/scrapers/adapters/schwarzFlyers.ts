import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadFlyerSourceManifest } from "@/services/ingestion/flyerDownloader";
import { DEFAULT_BROWSER_USER_AGENT, fetchWithBackoff } from "../http";
import type { ScraperRetailer } from "../types";

export interface DiscoveredSchwarzFlyer {
  retailer: "lidl" | "kaufland";
  identifier: string;
  title: string;
  pdfUrl: string;
  validFrom: string | null;
  validTo: string | null;
  pageCount: number | null;
  sourcePageUrl: string;
}

const KAUFLAND_CATALOGS_URL =
  "https://www.kaufland.ro/cataloage-cu-reduceri.html";
const LIDL_CATALOGS_URL =
  "https://www.lidl.ro/c/cataloage-online/s10019911";
const SCHWARZ_FLYER_API =
  "https://endpoints.leaflets.schwarz/v4/flyer";

/**
 * Skips pure non-food / informational Lidl & Kaufland brochures (toys, decor,
 * recipes, customer info notices, loyalty how-to guides).
 */
const EXCLUDED_FLYER_SLUG_OR_TITLE =
  /jucarii|decoratiuni|nota-de-informare|retete|brosura-lidl-plus|craciun-decor|gradina|bricolaj|atelier|jucării|decorațiuni/i;

function toIsoDateOnly(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? null;
}

function isFlyerActive(
  validFrom: string | null,
  validTo: string | null,
  now: Date
): boolean {
  const todayIso = now.toISOString().slice(0, 10);
  // Keep flyers that are active today or start within the next 3 days, and haven't expired > 1 day ago
  if (validTo && validTo < todayIso) {
    return false;
  }
  if (validFrom) {
    const startMs = Date.parse(`${validFrom}T00:00:00Z`);
    const nowMs = now.getTime();
    if (Number.isFinite(startMs) && startMs - nowMs > 4 * 86_400_000) {
      return false;
    }
  }
  return true;
}

async function fetchSchwarzFlyerMetadata(
  identifier: string,
  retailer: "lidl" | "kaufland",
  sourcePageUrl: string,
  fetchImpl: typeof fetch
): Promise<DiscoveredSchwarzFlyer | null> {
  const apiUrl = `${SCHWARZ_FLYER_API}?flyer_identifier=${encodeURIComponent(identifier)}&region_id=0&region_code=0`;
  const res = await fetchWithBackoff(
    apiUrl,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": DEFAULT_BROWSER_USER_AGENT,
      },
    },
    { fetchImpl, maxRetries: 2, timeoutMs: 15_000 }
  );

  if (!res.ok) return null;

  const data = (await res.json()) as { flyer?: Record<string, unknown> } & Record<
    string,
    unknown
  >;
  const flyer =
    data.flyer && typeof data.flyer === "object"
      ? (data.flyer as Record<string, unknown>)
      : data;

  const pdfUrl = typeof flyer.pdfUrl === "string" ? flyer.pdfUrl.trim() : "";
  if (!pdfUrl || !/^https?:\/\//i.test(pdfUrl)) return null;

  const title =
    (typeof flyer.title === "string" && flyer.title.trim()) ||
    (typeof flyer.name === "string" && flyer.name.trim()) ||
    identifier;

  if (EXCLUDED_FLYER_SLUG_OR_TITLE.test(`${identifier} ${title}`)) {
    return null;
  }

  const validFrom =
    toIsoDateOnly(flyer.offerStartDate) ?? toIsoDateOnly(flyer.startDate);
  const validTo =
    toIsoDateOnly(flyer.offerEndDate) ?? toIsoDateOnly(flyer.endDate);
  const pageCount = Array.isArray(flyer.pages) ? flyer.pages.length : null;

  return {
    retailer,
    identifier,
    title,
    pdfUrl,
    validFrom,
    validTo,
    pageCount,
    sourcePageUrl,
  };
}

/**
 * Dynamically discovers currently active Schwarz digital PDF brochures for
 * Lidl RO or Kaufland RO, falling back to `data/flyer-sources.ro-ph-ploiesti.json`.
 */
export async function discoverActiveSchwarzFlyers(
  retailer: "lidl" | "kaufland",
  options: {
    now?: Date;
    maxFlyers?: number;
    fetchImpl?: typeof fetch;
    warnings?: string[];
  } = {}
): Promise<DiscoveredSchwarzFlyer[]> {
  const now = options.now ?? new Date();
  const maxFlyers = options.maxFlyers ?? (retailer === "kaufland" ? 4 : 3);
  const fetchImpl = options.fetchImpl ?? fetch;
  const warnings = options.warnings ?? [];
  const discovered: DiscoveredSchwarzFlyer[] = [];
  const seenPdfUrls = new Set<string>();

  const catalogUrl =
    retailer === "kaufland" ? KAUFLAND_CATALOGS_URL : LIDL_CATALOGS_URL;

  try {
    const res = await fetchWithBackoff(
      catalogUrl,
      {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": DEFAULT_BROWSER_USER_AGENT,
        },
      },
      { fetchImpl, maxRetries: 2, timeoutMs: 20_000 }
    );

    if (res.ok) {
      const html = await res.text();
      const identifiers = new Set<string>();

      if (retailer === "kaufland") {
        for (const m of html.matchAll(/RO_ro_[A-Za-z0-9_-]+/g)) {
          identifiers.add(m[0]);
        }
        for (const m of html.matchAll(/flyerIdentifier=([A-Za-z0-9_-]+)/g)) {
          if (m[1]) identifiers.add(m[1]);
        }
      } else {
        for (const m of html.matchAll(
          /\/l\/ro\/cataloage\/([A-Za-z0-9_-]+)/g
        )) {
          if (m[1] && !EXCLUDED_FLYER_SLUG_OR_TITLE.test(m[1])) {
            identifiers.add(m[1]);
          }
        }
      }

      for (const id of identifiers) {
        try {
          const meta = await fetchSchwarzFlyerMetadata(
            id,
            retailer,
            catalogUrl,
            fetchImpl
          );
          if (!meta) continue;
          if (!isFlyerActive(meta.validFrom, meta.validTo, now)) continue;
          if (seenPdfUrls.has(meta.pdfUrl)) continue;
          seenPdfUrls.add(meta.pdfUrl);
          discovered.push(meta);
        } catch (err) {
          warnings.push(
            `Schwarz flyer metadata lookup failed for ${id}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    } else {
      warnings.push(
        `Schwarz catalog index ${catalogUrl} returned HTTP ${res.status}.`
      );
    }
  } catch (err) {
    warnings.push(
      `Schwarz catalog discovery failed for ${retailer}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Fallback to local manifest URL if discovery returned nothing
  if (discovered.length === 0) {
    try {
      const manifest = await loadFlyerSourceManifest();
      const source = manifest.sources.find(
        (s) => s.retailer_slug === retailer && s.enabled && s.download_url
      );
      if (source?.download_url) {
        discovered.push({
          retailer,
          identifier: source.id,
          title: source.id,
          pdfUrl: source.download_url,
          validFrom: null,
          validTo: null,
          pageCount: null,
          sourcePageUrl: source.download_url,
        });
      }
    } catch {
      // ignore missing manifest
    }
  }

  // Prioritize main weekly catalog first, then largest page count
  discovered.sort((a, b) => {
    const aWeekly = /saptamanal|leaflet5|OC1/i.test(`${a.identifier} ${a.title}`)
      ? 1
      : 0;
    const bWeekly = /saptamanal|leaflet5|OC1/i.test(`${b.identifier} ${b.title}`)
      ? 1
      : 0;
    if (aWeekly !== bWeekly) return bWeekly - aWeekly;
    return (b.pageCount ?? 0) - (a.pageCount ?? 0);
  });

  return discovered.slice(0, maxFlyers);
}

/**
 * Downloads a flyer PDF to a local disk cache (`data/flyer-cache/<retailer>/`)
 * so repeated runs within the same week avoid re-downloading 20–50 MB files.
 */
export async function downloadCachedFlyerPdf(
  pdfUrl: string,
  retailer: ScraperRetailer,
  options: {
    workspaceRoot?: string;
    fetchImpl?: typeof fetch;
  } = {}
): Promise<Uint8Array> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const fetchImpl = options.fetchImpl ?? fetch;

  const cacheDir = path.resolve(
    workspaceRoot,
    "data",
    "flyer-cache",
    retailer
  );
  await fsp.mkdir(cacheDir, { recursive: true });

  const hash = crypto
    .createHash("sha256")
    .update(pdfUrl)
    .digest("hex")
    .slice(0, 16);
  const safeBase = path
    .basename(new URL(pdfUrl).pathname)
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 80);
  const cachePath = path.join(cacheDir, `${hash}-${safeBase || "flyer.pdf"}`);

  try {
    const stat = await fsp.stat(cachePath);
    if (stat.size > 10_000) {
      const cached = await fsp.readFile(cachePath);
      if (cached.subarray(0, 4).toString("ascii") === "%PDF") {
        return new Uint8Array(cached);
      }
    }
  } catch {
    // Cache miss
  }

  const res = await fetchWithBackoff(
    pdfUrl,
    {
      method: "GET",
      headers: {
        Accept: "application/pdf,*/*",
        "User-Agent": DEFAULT_BROWSER_USER_AGENT,
      },
    },
    { fetchImpl, maxRetries: 3, timeoutMs: 90_000 }
  );

  if (!res.ok) {
    throw new Error(`Failed to download flyer PDF ${pdfUrl}: HTTP ${res.status}`);
  }

  const bytes = new Uint8Array(await res.arrayBuffer());
  if (
    bytes.byteLength < 1024 ||
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "%PDF"
  ) {
    throw new Error(`Downloaded payload from ${pdfUrl} is not a valid PDF.`);
  }

  await fsp.writeFile(cachePath, bytes);
  return bytes;
}
