import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOrderService } from './orders.mjs';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const publicRoot = resolve(projectRoot, 'public');
const maxBodyBytes = 16 * 1024;
const securityHeaders = {
  'Content-Security-Policy': "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};
const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    ...securityHeaders,
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  });
  response.end(JSON.stringify(data));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      const error = new Error('Request body too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Invalid JSON');
    error.statusCode = 400;
    throw error;
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    const error = new Error('Expected a JSON object');
    error.statusCode = 400;
    throw error;
  }

  return body;
}

async function serveStatic(pathname, response) {
  let filePath;
  try {
    const decodedPath = decodeURIComponent(pathname);
    const relativePath = decodedPath === '/' ? '/index.html' : decodedPath;
    filePath = resolve(publicRoot, `.${relativePath}`);
  } catch {
    sendJson(response, 404, { error: 'Not found.' });
    return;
  }

  if (filePath !== publicRoot && !filePath.startsWith(`${publicRoot}${sep}`)) {
    sendJson(response, 404, { error: 'Not found.' });
    return;
  }

  try {
    const content = await readFile(filePath);
    response.writeHead(200, {
      ...securityHeaders,
      'Cache-Control': 'no-cache',
      'Content-Type': contentTypes[extname(filePath)] ?? 'application/octet-stream',
    });
    response.end(content);
  } catch {
    sendJson(response, 404, { error: 'Not found.' });
  }
}

export function createAppServer({ orderService = createOrderService() } = {}) {
  return createServer(async (request, response) => {
    const requestUrl = new URL(request.url, 'http://localhost');

    try {
      if (request.method === 'GET' && requestUrl.pathname === '/api/health') {
        sendJson(response, 200, { status: 'ok' });
        return;
      }

      if (request.method === 'POST' && requestUrl.pathname === '/api/orders/lookup') {
        const body = await readJsonBody(request);
        const order = orderService.lookup(body.orderNumber, body.email, body.phoneNumber);
        if (!order) {
          sendJson(response, 404, { error: 'Order not found. Check your details and try again.' });
          return;
        }

        sendJson(response, 200, order);
        return;
      }

      if (request.method === 'POST' && requestUrl.pathname === '/api/orders/sms') {
        const body = await readJsonBody(request);
        const result = orderService.subscribeForSms(body);
        if (result.kind === 'not_found') {
          sendJson(response, 404, { error: 'Order not found. Check your details and try again.' });
          return;
        }
        if (result.kind === 'consent_required') {
          sendJson(response, 400, { error: 'Consent is required to enable updates.' });
          return;
        }
        if (result.kind === 'invalid_phone') {
          sendJson(response, 400, { error: 'Enter a valid phone number in international format.' });
          return;
        }

        sendJson(response, 202, {
          status: 'demo_queued',
          message: 'SMS delivery is simulated in this demo. No message was sent.',
        });
        return;
      }

      if (request.method === 'POST' && requestUrl.pathname === '/api/orders/sms/milestone') {
        const body = await readJsonBody(request);
        const result = orderService.simulateMilestone(body);
        if (result.kind === 'not_found') {
          sendJson(response, 404, { error: 'Order not found. Check your details and try again.' });
          return;
        }
        if (result.kind === 'invalid_status') {
          sendJson(response, 400, { error: 'Enter a supported order milestone.' });
          return;
        }
        if (result.kind === 'not_opted_in') {
          sendJson(response, 409, { error: 'SMS updates are not enabled for this order in the demo.' });
          return;
        }
        if (result.kind === 'already_queued') {
          sendJson(response, 200, {
            status: 'demo_already_queued',
            message: 'This milestone SMS is already queued in the demo.',
            trackingLink: result.trackingLink,
          });
          return;
        }

        sendJson(response, 202, {
          status: 'demo_milestone_queued',
          message: 'A simulated milestone SMS was queued. No message was sent.',
          trackingLink: result.trackingLink,
        });
        return;
      }

      if (request.method === 'POST' && requestUrl.pathname === '/api/orders/sms/stop') {
        const body = await readJsonBody(request);
        const result = orderService.unsubscribeFromSms(body);
        if (result.kind === 'not_found') {
          sendJson(response, 404, { error: 'Order not found. Check your details and try again.' });
          return;
        }

        sendJson(response, 200, {
          status: 'demo_unsubscribed',
          message: 'SMS updates have been stopped for this order in the demo.',
        });
        return;
      }

      if (request.method === 'GET' && requestUrl.pathname === '/track') {
        await serveStatic('/index.html', response);
        return;
      }

      if (request.method === 'GET' && !requestUrl.pathname.startsWith('/api/')) {
        await serveStatic(requestUrl.pathname, response);
        return;
      }

      sendJson(response, 404, { error: 'Not found.' });
    } catch (error) {
      if (error.statusCode === 400 || error.statusCode === 413) {
        sendJson(response, error.statusCode, {
          error: error.statusCode === 413 ? 'Request body is too large.' : 'Request must contain valid JSON.',
        });
        return;
      }

      sendJson(response, 500, { error: 'The request could not be completed.' });
    }
  });
}

const isDirectRun = process.argv[1]
  && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('PORT must be an integer between 0 and 65535.');
    process.exitCode = 1;
  } else {
    createAppServer().listen(port, '127.0.0.1', () => {
      console.log(`Order tracking demo listening at http://127.0.0.1:${port}`);
    });
  }
}