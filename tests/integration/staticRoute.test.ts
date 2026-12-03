import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { createLogger } from '../../src/logger';
import { createServer } from '../../src/server';
import { PROJECT_ROOT, VENDOR_FILES } from '../../src/api/routes/staticRoute';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

async function makeApp() {
  const dataDir = mkdtempSync(join(tmpdir(), 'static-route-'));
  dirs.push(dataDir);
  const server = await createServer({
    env: {
      SMS_PROVIDER: 'mock',
      SMS_WEBHOOK_SECRET: 'sms-secret-value-AAAA',
      CARRIER_WEBHOOK_SECRET: 'carrier-secret-value-BBBB',
      DATA_DIR: dataDir,
    },
    logger: createLogger({ level: 'silent' }),
  });
  return server.app;
}

describe('static hosting', () => {
  it('resolves the project root to a directory containing package.json and public/', () => {
    expect(existsSync(join(PROJECT_ROOT, 'package.json'))).toBe(true);
    expect(existsSync(join(PROJECT_ROOT, 'public', 'track.html'))).toBe(true);
  });

  it('GET /track serves HTML without credentials, with security and no-cache headers', async () => {
    const res = await request(await makeApp()).get('/track');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toContain('max-age=');
    expect(res.text).toContain('<main');
  });

  it('serves accessible T-32 tracking markup with external assets only', async () => {
    const res = await request(await makeApp()).get('/track');
    expect(res.text).toContain('name="orderId"');
    expect(res.text).toContain('name="contact"');
    expect(res.text).toContain('autocomplete="off"');
    expect(res.text).toContain('inputmode="text"');
    expect(res.text).toContain('role="alert"');
    expect(res.text).toContain('aria-live="polite"');
    expect(res.text).toContain('/track/assets/track.css');
    expect(res.text).not.toMatch(/<style\b/i);
    expect(res.text).toContain('src="/track/assets/track.js" defer');
    expect(res.text).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  });

  it('serves responsive tracking styles', async () => {
    const res = await request(await makeApp()).get('/track/assets/track.css');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/css/);
    expect(res.text).toContain('@media');
    expect(res.text).toContain(':focus-visible');
    expect(res.text).toMatch(/#(?:1f2937|111827|172554)/i);
  });

  it('GET /track?order=... serves the same HTML and never echoes the query', async () => {
    const app = await makeApp();
    const plain = await request(app).get('/track');
    const res = await request(app).get('/track?order=ORD-ABC123');
    expect(res.status).toBe(200);
    expect(res.text).toBe(plain.text);
    expect(res.text).not.toContain('ORD-ABC123');
  });

  it('supports HEAD /track and rejects POST /track with the generic 404', async () => {
    const app = await makeApp();
    expect((await request(app).head('/track')).status).toBe(200);
    const post = await request(app).post('/track');
    expect(post.status).toBe(404);
    expect(post.body).toEqual(expect.objectContaining({ error: 'not_found' }));
  });

  it('serves leaflet.js and leaflet.css with long immutable cache', async () => {
    const app = await makeApp();
    const js = await request(app).get('/vendor/leaflet.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toMatch(/javascript/);
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.headers['content-security-policy']).toBeDefined();
    const css = await request(app).get('/vendor/leaflet.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toMatch(/text\/css/);
    expect(css.headers['cache-control']).toContain('immutable');
  });

  it('serves whitelisted leaflet images', async () => {
    const res = await request(await makeApp()).get('/vendor/images/marker-icon.png');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toContain('immutable');
  });

  it('whitelists exactly the files leaflet.css needs', () => {
    expect(Object.keys(VENDOR_FILES).sort()).toEqual([
      'images/layers-2x.png',
      'images/layers.png',
      'images/marker-icon-2x.png',
      'images/marker-icon.png',
      'images/marker-shadow.png',
      'leaflet.css',
      'leaflet.js',
    ]);
  });

  it.each([
    '/vendor/leaflet-src.js',
    '/vendor/leaflet.js.map',
    '/vendor/images/',
    '/vendor/',
    '/vendor',
    '/vendor/images/nope.png',
    '/vendor/../package.json',
    '/vendor/%2e%2e/package.json',
    '/vendor/%2e%2e%2f%2e%2e%2fpackage.json',
    '/vendor/..%2fpackage.json',
    '/vendor/..%5cpackage.json',
    '/vendor/images/..%2f..%2fleaflet-src.js',
    '/vendor/%00leaflet.js',
    '/vendor/leaflet.js%00.png',
    '/vendor/__proto__',
    '/vendor/constructor',
    '/assets/../../.env',
    '/track/assets/../../package.json',
    '/track/assets/%2e%2e/package.json',
    '/track/assets/%2e%2e%2f%2e%2e%2f.env',
    '/track/assets/..%5c..%5cpackage.json',
    '/track/assets/.gitkeep',
    '/track/assets/.env',
    '/track/assets/',
    '/track/assets',
    '/track/assets/%00',
    '/track/assets/missing.css',
  ])('returns generic 404 for %s', async (path) => {
    const res = await request(await makeApp()).get(path);
    expect(res.status).toBe(404);
    expect(res.body).toEqual(expect.objectContaining({ error: 'not_found' }));
    expect(res.text).not.toContain('guest-order-tracking');
    expect(res.text).not.toContain('L.version');
  });

  it('keeps /api routed and generic', async () => {
    const app = await makeApp();
    const wrongType = await request(app)
      .post('/api/track')
      .set('Content-Type', 'text/plain')
      .send('x');
    expect(wrongType.status).toBe(415);
    const unknown = await request(app).get('/api/nothing');
    expect(unknown.status).toBe(404);
    expect(unknown.headers['content-type']).toMatch(/json/);
    expect(unknown.headers['cache-control']).toBe('no-store');
    const track = await request(app)
      .post('/api/track')
      .send({ orderId: 'ORD-ZZZZZZ99', contact: 'nobody@example.com' });
    expect(track.status).toBe(404);
    expect(track.body.error).toBe('order_not_found');
  });
});
