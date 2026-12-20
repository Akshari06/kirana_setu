/**
 * Resolves static asset URLs (e.g. `/assets/products/p01.jpg`) safely for:
 * - Local dev & Cloud Run (`BASE_URL = '/'`)
 * - GitHub Pages subpath builds (`BASE_URL = '/<repo-name>/'` or `'./'`)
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
 * Optional backend API base URL (set via VITE_API_BASE_URL in GitHub Secrets
 * if hosting the Express backend separately from GitHub Pages).
 */
export function getApiBaseUrl(): string {
  const configured =
    typeof import.meta.env.VITE_API_BASE_URL === 'string'
      ? import.meta.env.VITE_API_BASE_URL.trim()
      : '';
  return configured.replace(/\/+$/, '');
}

/**
 * Builds an API endpoint URL compatible with both same-origin servers and
 * cross-origin hosted backends configured via VITE_API_BASE_URL.
 */
export function apiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${cleanPath}` : cleanPath;
}

/**
 * Returns true when running on a static host (like GitHub Pages) with no
 * configured backend URL.
 */
export function isStaticPagesHost(): boolean {
  if (getApiBaseUrl()) return false;
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host.endsWith('.github.io') || host === 'github.io';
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
