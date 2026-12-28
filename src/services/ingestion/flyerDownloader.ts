import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  RetailerSlugSchema,
  StoreScopeSchema,
  type RetailerSlug,
  type StoreScope,
} from "@/domain";

export type SupportedFlyerMimeType =
  | "application/pdf"
  | "image/png"
  | "image/jpeg"
  | "image/webp";

export const FlyerSourceConfigSchema = z.object({
  id: z.string().min(1),
  retailer_slug: RetailerSlugSchema,
  enabled: z.boolean().default(true),
  download_url: z.string().url().nullable().default(null),
  drop_folder: z.string().min(1),
  store_scope: StoreScopeSchema.default("ploiesti_city_flyer"),
  store_branch_ids: z.array(z.string().min(1)).default([]),
  valid_from: z.string().datetime({ offset: true }).optional(),
  valid_to: z.string().datetime({ offset: true }).optional(),
  default_validity_days: z.number().int().min(1).max(31).default(7),
});
export type FlyerSourceConfig = z.infer<typeof FlyerSourceConfigSchema>;

export const FlyerSourceManifestSchema = z.object({
  region_slug: z.string().min(1),
  city: z.string().min(1),
  county: z.string().min(1),
  county_code: z.string().min(2),
  notes: z.string().optional(),
  sources: z.array(FlyerSourceConfigSchema),
});
export type FlyerSourceManifest = z.infer<typeof FlyerSourceManifestSchema>;

export interface CollectedFlyerDocument {
  sourceId: string;
  retailerSlug: RetailerSlug;
  storeScope: StoreScope;
  storeBranchIds: string[];
  sourceUrl: string;
  fileName: string;
  bytes: Uint8Array;
  mimeType: SupportedFlyerMimeType;
  sha256: string;
  origin: "http_download" | "drop_folder";
  validFrom?: string;
  validTo?: string;
  defaultValidityDays: number;
}

export interface SkippedFlyerNotice {
  sourceId: string;
  retailerSlug: RetailerSlug;
  sourceUrl: string;
  status:
    | "already_processed"
    | "blocked_or_unavailable"
    | "manual_download_required"
    | "unsupported_file";
  reason: string;
}

export type DownloadFlyerResult =
  | {
      status: "downloaded";
      bytes: Uint8Array;
      mimeType: SupportedFlyerMimeType;
      sha256: string;
      sourceUrl: string;
      fileName: string;
    }
  | {
      status: "blocked_or_unavailable" | "manual_download_required";
      httpStatus?: number;
      reason: string;
    };

/**
 * Inspects file magic bytes to verify that a downloaded or dropped document is
 * genuinely a PDF or supported raster image (never an HTML bot-gate page).
 */
export function detectDocumentMimeType(
  bytes: Uint8Array
): SupportedFlyerMimeType | null {
  if (bytes.length >= 5) {
    // %PDF-
    if (
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    ) {
      return "application/pdf";
    }
  }

  if (bytes.length >= 8) {
    // PNG signature
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return "image/png";
    }
  }

  if (bytes.length >= 3) {
    // JPEG SOI marker
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
  }

  if (bytes.length >= 12) {
    // RIFF....WEBP
    const riff =
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46;
    const webp =
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50;
    if (riff && webp) {
      return "image/webp";
    }
  }

  return null;
}

export function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export async function loadFlyerSourceManifest(
  manifestPath?: string
): Promise<FlyerSourceManifest> {
  const resolved =
    manifestPath ??
    path.resolve(process.cwd(), "data", "flyer-sources.ro-ph-ploiesti.json");
  const raw = await fs.readFile(resolved, "utf8");
  return FlyerSourceManifestSchema.parse(JSON.parse(raw));
}

export async function downloadFlyerFromUrl(
  url: string,
  fetchImpl: typeof fetch = fetch
): Promise<DownloadFlyerResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": "PloiestiGroceryBasketOptimizer/0.1 (honest-flyer-sync)",
        Accept: "application/pdf,image/png,image/jpeg,image/webp,*/*;q=0.5",
      },
      signal: AbortSignal.timeout(25_000),
    });
  } catch (err) {
    return {
      status: "blocked_or_unavailable",
      reason: `Network fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!response.ok) {
    return {
      status: "blocked_or_unavailable",
      httpStatus: response.status,
      reason: `HTTP ${response.status} from ${url} (manual PDF download into drop_folder recommended).`,
    };
  }

  const arrayBuffer = await response.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  const mimeType = detectDocumentMimeType(bytes);

  if (!mimeType) {
    const contentType = response.headers.get("content-type") ?? "unknown";
    return {
      status: "manual_download_required",
      httpStatus: response.status,
      reason: `URL returned non-PDF/non-image content (${contentType}, likely an interactive viewer or anti-bot page). Download the PDF manually into the chain's drop_folder.`,
    };
  }

  const urlPath = new URL(url).pathname;
  const fileName = path.basename(urlPath) || `flyer.${mimeType.split("/")[1]}`;

  return {
    status: "downloaded",
    bytes,
    mimeType,
    sha256: sha256Hex(bytes),
    sourceUrl: url,
    fileName,
  };
}

const ALLOWED_EXTENSIONS = new Set([".pdf", ".png", ".jpg", ".jpeg", ".webp"]);

export async function collectPloiestiFlyers(options: {
  manifestPath?: string;
  alreadyProcessedHashes?: Set<string>;
  fetchImpl?: typeof fetch;
  workspaceRoot?: string;
} = {}): Promise<{
  documents: CollectedFlyerDocument[];
  skipped: SkippedFlyerNotice[];
}> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const manifest = await loadFlyerSourceManifest(options.manifestPath);
  const processed = options.alreadyProcessedHashes ?? new Set<string>();
  const seenInBatch = new Set<string>();

  const documents: CollectedFlyerDocument[] = [];
  const skipped: SkippedFlyerNotice[] = [];

  for (const source of manifest.sources) {
    if (!source.enabled) {
      continue;
    }

    // 1. Optional direct HTTP download when configured
    if (source.download_url) {
      const dl = await downloadFlyerFromUrl(
        source.download_url,
        options.fetchImpl
      );
      if (dl.status === "downloaded") {
        if (processed.has(dl.sha256) || seenInBatch.has(dl.sha256)) {
          skipped.push({
            sourceId: source.id,
            retailerSlug: source.retailer_slug,
            sourceUrl: dl.sourceUrl,
            status: "already_processed",
            reason: `Document SHA-256 ${dl.sha256.slice(0, 12)} already processed.`,
          });
        } else {
          seenInBatch.add(dl.sha256);
          documents.push({
            sourceId: source.id,
            retailerSlug: source.retailer_slug,
            storeScope: source.store_scope,
            storeBranchIds: source.store_branch_ids,
            sourceUrl: dl.sourceUrl,
            fileName: dl.fileName,
            bytes: dl.bytes,
            mimeType: dl.mimeType,
            sha256: dl.sha256,
            origin: "http_download",
            validFrom: source.valid_from,
            validTo: source.valid_to,
            defaultValidityDays: source.default_validity_days,
          });
        }
      } else {
        skipped.push({
          sourceId: source.id,
          retailerSlug: source.retailer_slug,
          sourceUrl: source.download_url,
          status: dl.status,
          reason: dl.reason,
        });
      }
    }

    // 2. Local drop folder scan (always checked so manual PDF/screenshot drops work automatically)
    const dropDir = path.resolve(workspaceRoot, source.drop_folder);
    let entries: string[] = [];
    try {
      entries = await fs.readdir(dropDir);
    } catch {
      entries = [];
    }

    for (const fileName of entries.sort()) {
      const ext = path.extname(fileName).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        continue;
      }

      const fullPath = path.join(dropDir, fileName);
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) {
        continue;
      }

      const bytes = new Uint8Array(await fs.readFile(fullPath));
      const mimeType = detectDocumentMimeType(bytes);
      const fileUri = `https://local-flyer.invalid/${manifest.region_slug}/${source.retailer_slug}/${encodeURIComponent(fileName)}`;

      if (!mimeType) {
        skipped.push({
          sourceId: source.id,
          retailerSlug: source.retailer_slug,
          sourceUrl: fileUri,
          status: "unsupported_file",
          reason: `File "${fileName}" failed magic-byte verification (not a valid PDF/PNG/JPEG/WebP).`,
        });
        continue;
      }

      const hash = sha256Hex(bytes);
      if (processed.has(hash) || seenInBatch.has(hash)) {
        skipped.push({
          sourceId: source.id,
          retailerSlug: source.retailer_slug,
          sourceUrl: fileUri,
          status: "already_processed",
          reason: `File "${fileName}" (SHA-256 ${hash.slice(0, 12)}) already processed.`,
        });
        continue;
      }

      seenInBatch.add(hash);
      documents.push({
        sourceId: source.id,
        retailerSlug: source.retailer_slug,
        storeScope: source.store_scope,
        storeBranchIds: source.store_branch_ids,
        sourceUrl: fileUri,
        fileName,
        bytes,
        mimeType,
        sha256: hash,
        origin: "drop_folder",
        validFrom: source.valid_from,
        validTo: source.valid_to,
        defaultValidityDays: source.default_validity_days,
      });
    }
  }

  return { documents, skipped };
}
