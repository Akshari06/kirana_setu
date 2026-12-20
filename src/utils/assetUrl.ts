/**
 * Broken AI Studio shared-preview host that returns HTTP 404 for public /api/* requests.
 * Ignored so static deployments never send API calls to it.
 */
const BROKEN_PREVIEW_API_HOST =
  'ais-pre-i63z7jbof3ls7yl7ycjq7p-890782010505.asia-southeast1.run.app';

/**
 * Runtime-generated product cutouts created on the AI Studio server that are
 * confirmed absent (HTTP 404) on the static GitHub Pages deployment.
 */
export const STATIC_MISSING_GENERATED_ASSETS = new Set<string>([
  'auto_02dbc0c041c89a_nobg.webp',
  'auto_3aad14a0054335_nobg.webp',
  'auto_951408b865c9fb_nobg.webp',
  'auto_b412bdd26beac1_nobg.webp',
  'auto_bbe34288018650_nobg.webp',
  'auto_d030ec19f2c17e_nobg.webp',
]);

/**
 * Resolves static asset URLs (e.g. `/assets/products/p01.jpg`) safely for:
 * - Local dev & Cloud Run (`BASE_URL = '/'`)
 * - GitHub Pages subpath builds (`BASE_URL = '/kirana_setu/'` or `'./'`)
 * External `https://`, `http://`, `data:`, and `blob:` URLs pass through unchanged.
 */
export function resolveAssetUrl(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';

  if (
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:')
  ) {
    return trimmed;
  }

  const base = (import.meta.env.BASE_URL || '/').trim() || '/';
  const normalizedBase = base.endsWith('/') ? base : `${base}/`;

  if (trimmed.startsWith('/assets/') || trimmed.startsWith('assets/')) {
    const cleanRel = trimmed.replace(/^\/+/, '');
    return `${normalizedBase}${cleanRel}`;
  }

  if (trimmed.startsWith('./assets/')) {
    const cleanRel = trimmed.replace(/^\.\//, '');
    return `${normalizedBase}${cleanRel}`;
  }

  return trimmed;
}

/**
 * Returns true when running on GitHub Pages (including `akshari06.github.io`).
 */
export function isGitHubPagesHostname(hostname?: string): boolean {
  const raw =
    typeof hostname === 'string'
      ? hostname
      : typeof window !== 'undefined'
        ? window.location.hostname
        : '';
  const host = raw.trim().toLowerCase();
  if (!host) return false;
  return (
    host === 'akshari06.github.io' ||
    host === 'github.io' ||
    host.endsWith('.github.io')
  );
}

/**
 * Optional backend API base URL (set via VITE_API_BASE_URL in environments with
 * a working backend). Always disabled on GitHub Pages and ignores the broken
 * AI Studio preview URL whose `/api/*` endpoints return HTTP 404.
 */
export function getApiBaseUrl(): string {
  if (isGitHubPagesHostname()) return '';
  const configured =
    typeof import.meta.env.VITE_API_BASE_URL === 'string'
      ? import.meta.env.VITE_API_BASE_URL.trim()
      : '';
  if (!configured) return '';
  try {
    const parsed = new URL(configured);
    if (parsed.hostname.toLowerCase() === BROKEN_PREVIEW_API_HOST) {
      return '';
    }
  } catch {
    // Allow non-URL relative prefixes if ever configured
  }
  return configured.replace(/\/+$/, '');
}

/**
 * Builds an API endpoint URL compatible with same-origin servers (e.g. AI Studio
 * preview / local dev) and working cross-origin backends configured via
 * VITE_API_BASE_URL.
 */
export function apiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${cleanPath}` : cleanPath;
}

/**
 * Always returns true on GitHub Pages (including `akshari06.github.io`),
 * regardless of whether VITE_API_BASE_URL is configured.
 */
export function isStaticPagesHost(hostname?: string): boolean {
  return isGitHubPagesHostname(hostname);
}

let cachedServerApiDown = false;

export function markServerApiUnavailable(): void {
  cachedServerApiDown = true;
}

export function shouldSkipServerApi(): boolean {
  return cachedServerApiDown || isStaticPagesHost();
}

/**
 * Detects static-host responses (e.g. GitHub Pages 404/405 HTML page for POST /api/*).
 */
export function isStaticApiResponseUnavailable(res: Response): boolean {
  if (res.status === 404 || res.status === 405 || res.status === 501) return true;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) return true;
  return false;
}

/**
 * True when an asset path points to a runtime server-generated file
 * that may not exist inside a static GitHub Pages build.
 */
export function isServerGeneratedProductAsset(raw?: string | null): boolean {
  if (!raw) return false;
  const clean = raw.trim().toLowerCase();
  return (
    clean.startsWith('/assets/products/auto_') ||
    clean.startsWith('/assets/products/custom_') ||
    clean.startsWith('/assets/products/pdf_') ||
    clean.includes('/assets/products/auto_') ||
    clean.includes('/assets/products/custom_') ||
    clean.includes('/assets/products/pdf_')
  );
}

/**
 * True when an asset path references one of the runtime-generated images
 * known to return HTTP 404 on static GitHub Pages builds.
 */
export function isMissingOnStaticPagesAsset(raw?: string | null): boolean {
  if (!raw) return false;
  const filename = raw.trim().split('?')[0].split('#')[0].split('/').pop()?.toLowerCase() || '';
  return STATIC_MISSING_GENERATED_ASSETS.has(filename);
}
