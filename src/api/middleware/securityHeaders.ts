import type { RequestHandler } from 'express';
import helmet from 'helmet';

/** Placeholder swapped in for the `{s}` subdomain token so the template parses as a URL. */
const SUBDOMAIN_PLACEHOLDER = 'subdomainplaceholder';

/**
 * Origin the map tiles are loaded from, derived from the configured tile URL template
 * (DR-13). A `{s}` subdomain token becomes a CSP wildcard host.
 */
export function tileOrigin(mapTileUrl: string): string {
  const parsed = new URL(mapTileUrl.replace('{s}', SUBDOMAIN_PLACEHOLDER));
  return parsed.origin.replace(SUBDOMAIN_PLACEHOLDER, '*');
}

/** The architecture s7 CSP verbatim; only the tile origin comes from config, and only in img-src. */
export function buildCspDirectives(mapTileUrl: string): Record<string, string[]> {
  return {
    'default-src': ["'self'"],
    'script-src': ["'self'"],
    'style-src': ["'self'"],
    'img-src': ["'self'", 'data:', tileOrigin(mapTileUrl)],
    'connect-src': ["'self'"],
    'frame-ancestors': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
  };
}

const HSTS_MAX_AGE_SECONDS = 31_536_000;

export function securityHeaders(mapTileUrl: string): RequestHandler {
  return helmet({
    // helmet defaults (upgrade-insecure-requests, https: styles, ...) would deviate from the spec.
    contentSecurityPolicy: { useDefaults: false, directives: buildCspDirectives(mapTileUrl) },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    strictTransportSecurity: { maxAge: HSTS_MAX_AGE_SECONDS, includeSubDomains: true },
    xPoweredBy: false,
  });
}

/** API responses may contain order data and must never be cached. */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
