import path from 'node:path';
import express from 'express';

/**
 * Static hosting (FR-1, DR-13): the tracking page, its own assets, and a WHITELIST of self-hosted
 * Leaflet files. No directory is served wholesale from node_modules, and request paths are never
 * joined onto a filesystem path for vendor files: only exact whitelist keys resolve.
 *
 * `__dirname` is src/api/routes (ts) or dist/api/routes (built); three levels up is the project root
 * in both layouts.
 */
export const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const LEAFLET_DIST = path.join(PROJECT_ROOT, 'node_modules', 'leaflet', 'dist');

const ONE_YEAR_SECONDS = 31_536_000;
const VENDOR_CACHE_CONTROL = `public, max-age=${ONE_YEAR_SECONDS}, immutable`;

const VENDOR_NAMES = [
  'leaflet.js',
  'leaflet.css',
  'images/layers.png',
  'images/layers-2x.png',
  'images/marker-icon.png',
  'images/marker-icon-2x.png',
  'images/marker-shadow.png',
] as const;

/** Public name (path after /vendor/) -> absolute file. Built once from fixed literals. */
export const VENDOR_FILES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(VENDOR_NAMES.map((name) => [name, path.join(LEAFLET_DIST, name)])),
);

const TRACK_PAGE = path.join(PUBLIC_DIR, 'track.html');

function createVendorRouter(): express.Router {
  const router = express.Router();
  router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const name = req.path.slice(1);
    // Own-property check: names like `__proto__` or `constructor` must not resolve.
    if (!Object.hasOwn(VENDOR_FILES, name)) return next();
    const file = VENDOR_FILES[name];
    if (file === undefined) return next();
    res.sendFile(
      file,
      { headers: { 'Cache-Control': VENDOR_CACHE_CONTROL }, dotfiles: 'deny' },
      (err) => {
        if (err && !res.headersSent) next();
      },
    );
  });
  return router;
}

export function createStaticRouter(): express.Router {
  const router = express.Router();

  router.get('/track', (_req, res, next) => {
    // The query string is never read: the page prefills from it client-side (FR-1, NFR-5).
    res.sendFile(
      TRACK_PAGE,
      { headers: { 'Cache-Control': 'no-cache' }, dotfiles: 'deny' },
      (err) => {
        if (err && !res.headersSent) next();
      },
    );
  });

  router.use(
    '/track/assets',
    express.static(PUBLIC_DIR, {
      dotfiles: 'deny',
      index: false,
      fallthrough: true,
      redirect: false,
      etag: true,
      maxAge: 0,
    }),
  );
  router.use('/vendor', createVendorRouter());
  return router;
}
