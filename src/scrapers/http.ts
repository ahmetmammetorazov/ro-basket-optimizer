export interface RetryFetchOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  minJitterMs?: number;
  maxJitterMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export const DEFAULT_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function randomBetween(minMs: number, maxMs: number): number {
  const low = Math.max(0, Math.min(minMs, maxMs));
  const high = Math.max(low, maxMs);
  return Math.floor(low + Math.random() * (high - low + 1));
}

export async function politeDelay(
  minMs: number = 600,
  maxMs: number = 1600
): Promise<void> {
  await sleep(randomBetween(minMs, maxMs));
}

/**
 * Per-host interval rate limiter with random jitter for polite scraping.
 */
export class PoliteRateLimiter {
  private readonly lastRequestByHost = new Map<string, number>();

  constructor(
    private readonly minIntervalMs: number = 900,
    private readonly maxJitterMs: number = 600
  ) {}

  async waitForSlot(url: string): Promise<void> {
    let host = "default";
    try {
      host = new URL(url).host;
    } catch {
      host = "default";
    }

    const now = Date.now();
    const last = this.lastRequestByHost.get(host) ?? 0;
    const elapsed = now - last;
    const requiredGap = this.minIntervalMs + randomBetween(0, this.maxJitterMs);

    if (elapsed < requiredGap) {
      await sleep(requiredGap - elapsed);
    }

    this.lastRequestByHost.set(host, Date.now());
  }
}

const BOT_PROTECTION_SIGNATURES: Array<{ label: string; pattern: RegExp }> = [
  {
    label: "Cloudflare challenge",
    pattern:
      /cf-browser-verification|challenges\.cloudflare\.com|just a moment\.\.\.|turnstile/i,
  },
  {
    label: "Akamai / Bot Manager challenge",
    pattern: /_abck|akamai.*access denied|reference\s+#18\./i,
  },
  {
    label: "DataDome / PerimeterX challenge",
    pattern: /datadome|px-captcha|captcha-delivery\.com/i,
  },
  {
    label: "Generic CAPTCHA gate",
    pattern: /g-recaptcha|h-captcha|verify you are human/i,
  },
];

/**
 * Inspects response HTML to detect anti-bot/CAPTCHA gates honestly.
 * Adapters never bypass challenges; they stop cleanly and report the gate.
 */
export function detectBotProtectionHtml(html: string): string | null {
  const sample = html.slice(0, 25_000);
  for (const sig of BOT_PROTECTION_SIGNATURES) {
    if (sig.pattern.test(sample)) {
      return sig.label;
    }
  }
  return null;
}

export async function fetchWithBackoff(
  url: string,
  init: RequestInit = {},
  options: RetryFetchOptions = {}
): Promise<Response> {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 800;
  const maxDelayMs = options.maxDelayMs ?? 8000;
  const minJitterMs = options.minJitterMs ?? 150;
  const maxJitterMs = options.maxJitterMs ?? 550;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        ...init,
        headers: {
          "User-Agent": DEFAULT_BROWSER_USER_AGENT,
          "Accept-Language": "ro-RO,ro;q=0.9,en;q=0.8",
          ...(init.headers ?? {}),
        },
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });

      // Do not hammer 403/401/404 responses — return immediately so caller handles honestly
      if (
        response.ok ||
        (response.status >= 400 &&
          response.status < 500 &&
          response.status !== 429)
      ) {
        return response;
      }

      if (attempt === maxRetries) {
        return response;
      }

      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      await sleep(backoff + randomBetween(minJitterMs, maxJitterMs));
    } catch (err) {
      lastError = err;
      if (attempt === maxRetries) {
        throw err;
      }
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      await sleep(backoff + randomBetween(minJitterMs, maxJitterMs));
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`Request failed for ${url}`);
}
