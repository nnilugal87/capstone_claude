import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createOrderService } from '../src/orders.mjs';
import { createAppServer } from '../src/server.mjs';

const orderService = createOrderService();
const server = createAppServer({ orderService });
let baseUrl;

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test('health endpoint responds without caching', async () => {
  const response = await fetch(`${baseUrl}/api/health`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('AC-01/03/04: API and static responses apply restrictive same-origin headers', async () => {
  const apiResponse = await fetch(`${baseUrl}/api/health`);
  const pageResponse = await fetch(`${baseUrl}/`);
  const apiHeaders = apiResponse.headers;
  const pageHeaders = pageResponse.headers;

  for (const headers of [apiHeaders, pageHeaders]) {
    const policy = headers.get('content-security-policy');
    assert.match(policy, /default-src 'self'/);
    assert.match(policy, /script-src 'self'/);
    assert.match(policy, /connect-src 'self'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.equal(headers.get('referrer-policy'), 'no-referrer');
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('x-frame-options'), 'DENY');
    assert.equal(headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
  }

  assert.equal(apiHeaders.get('cache-control'), 'no-store');
  assert.equal(pageHeaders.get('cache-control'), 'no-cache');
});

test('AC-03: unknown API, static, and method routes return generic 404 responses', async () => {
  const requests = [
    fetch(`${baseUrl}/api/unknown`),
    fetch(`${baseUrl}/missing.js`),
    fetch(`${baseUrl}/api/health`, { method: 'POST' }),
  ];
  const responses = await Promise.all(requests);

  for (const response of responses) {
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Not found.' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  }
});

test('AC-01: lookup returns order status without guest contact details', async () => {
  const response = await fetch(`${baseUrl}/api/orders/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'ORD-1042', email: 'guest@example.test' }),
  });
  const order = await response.json();

  assert.equal(response.status, 200);
  assert.equal(order.status, 'Out for delivery');
  assert.equal(order.eta, 'In about 20-30 minutes');
  assert.equal('email' in order, false);
});

test('AC-01: lookup also works with normalized phone verification and omits contacts', async () => {
  const response = await fetch(`${baseUrl}/api/orders/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderNumber: ' ord-1042 ', phoneNumber: ' +1 415-555-0123 ' }),
  });
  const order = await response.json();

  assert.equal(response.status, 200);
  assert.equal(order.estimatedDeliveryDate, '2026-11-30');
  assert.equal(order.map.available, true);
  assert.deepEqual(Object.keys(order).sort(), [
    'estimatedDeliveryDate', 'eta', 'items', 'map', 'orderNumber', 'status', 'timeline', 'updatedAt',
  ].sort());
  assert.equal('phoneNumber' in order, false);
  assert.equal('email' in order, false);
});

test('AC-03: wrong or missing verification details return a generic not-found response', async () => {
  const cases = [
    { orderNumber: 'ORD-0000', email: 'guest@example.test' },
    { orderNumber: 'ORD-1042', email: 'other@example.test' },
    { orderNumber: 'ORD-1042', phoneNumber: '+19999999999' },
    { orderNumber: 'ORD-1042' },
    { orderNumber: 'ORD-1042', email: '', phoneNumber: '' },
  ];
  const requests = await Promise.all(cases.map((body) => fetch(`${baseUrl}/api/orders/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })));

  const payloads = await Promise.all(requests.map(async (response) => ({
    status: response.status,
    body: await response.json(),
  })));
  assert.deepEqual(payloads, [
    { status: 404, body: { error: 'Order not found. Check your details and try again.' } },
    { status: 404, body: { error: 'Order not found. Check your details and try again.' } },
    { status: 404, body: { error: 'Order not found. Check your details and try again.' } },
    { status: 404, body: { error: 'Order not found. Check your details and try again.' } },
    { status: 404, body: { error: 'Order not found. Check your details and try again.' } },
  ]);
});

test('AC-01: verified order contains an ordered progress timeline and item summary', async () => {
  const response = await fetch(`${baseUrl}/api/orders/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'ORD-1042', email: 'guest@example.test' }),
  });
  const order = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(order.timeline.map((event) => event.label), [
    'Order received', 'Packed with care', 'Out for delivery', 'Delivered',
  ]);
  assert.deepEqual(order.items, ['Seasonal produce box', 'Sourdough loaf']);
});

test('AC-04: malformed, scalar, and oversized request bodies fail safely', async () => {
  const endpoints = [
    '/api/orders/lookup',
    '/api/orders/sms',
    '/api/orders/sms/milestone',
    '/api/orders/sms/stop',
  ];
  const cases = [
    { body: '{invalid', status: 400, error: 'Request must contain valid JSON.' },
    { body: 'null', status: 400, error: 'Request must contain valid JSON.' },
    { body: JSON.stringify({ value: 'x'.repeat(20_000) }), status: 413, error: 'Request body is too large.' },
  ];

  for (const endpoint of endpoints) {
    for (const requestCase of cases) {
      const response = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: requestCase.body,
      });

      assert.equal(response.status, requestCase.status);
      assert.deepEqual(await response.json(), { error: requestCase.error });

      const healthResponse = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthResponse.status, 200);
      assert.deepEqual(await healthResponse.json(), { status: 'ok' });
    }
  }
});

test('AC-02: SMS opt-in requires consent, accepts international phones, and returns no contact value', async () => {
  const withoutConsent = await fetch(`${baseUrl}/api/orders/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orderNumber: 'ORD-1042',
      email: 'guest@example.test',
      phoneNumber: '+14155550123',
      consent: false,
    }),
  });
  const invalidPhone = await fetch(`${baseUrl}/api/orders/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orderNumber: 'ORD-1042',
      email: 'guest@example.test',
      phoneNumber: '555-0123',
      consent: true,
    }),
  });
  const invalidPhoneBody = await invalidPhone.json();
  const response = await fetch(`${baseUrl}/api/orders/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orderNumber: 'ORD-1042',
      email: 'guest@example.test',
      phoneNumber: '+44 20 7946 0958',
      consent: true,
    }),
  });
  const responseBody = await response.json();
  const lookup = await fetch(`${baseUrl}/api/orders/lookup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'ORD-1042', email: 'guest@example.test' }),
  });
  const publicOrder = await lookup.json();

  assert.equal(withoutConsent.status, 400);
  assert.deepEqual(await withoutConsent.json(), { error: 'Consent is required to enable updates.' });
  assert.equal(invalidPhone.status, 400);
  assert.deepEqual(invalidPhoneBody, { error: 'Enter a valid phone number in international format.' });
  assert.equal(response.status, 202);
  assert.deepEqual(responseBody, {
    status: 'demo_queued',
    message: 'SMS delivery is simulated in this demo. No message was sent.',
  });
  assert.equal(JSON.stringify(responseBody).includes('+442079460958'), false);
  assert.equal(JSON.stringify(publicOrder).includes('+442079460958'), false);
  assert.equal(JSON.stringify(publicOrder).includes('+14155550123'), false);
});

test('AC-02: SMS actions reject unverified orders and unsupported milestones safely', async () => {
  const requests = [
    {
      body: { orderNumber: 'ORD-0000', email: 'guest@example.test', phoneNumber: '+14155550123', consent: true },
      endpoint: '/api/orders/sms',
      status: 404,
      error: 'Order not found. Check your details and try again.',
    },
    {
      body: { orderNumber: 'ORD-0000', email: 'guest@example.test', status: 'Delivered' },
      endpoint: '/api/orders/sms/milestone',
      status: 404,
      error: 'Order not found. Check your details and try again.',
    },
    {
      body: { orderNumber: 'ORD-1042', email: 'guest@example.test', status: 'Delivered' },
      endpoint: '/api/orders/sms/milestone',
      status: 400,
      error: 'Enter a supported order milestone.',
    },
    {
      body: { orderNumber: 'ORD-0000', email: 'guest@example.test' },
      endpoint: '/api/orders/sms/stop',
      status: 404,
      error: 'Order not found. Check your details and try again.',
    },
  ];

  for (const request of requests) {
    const response = await fetch(`${baseUrl}${request.endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request.body),
    });
    const payload = await response.json();

    assert.equal(response.status, request.status);
    assert.deepEqual(payload, { error: request.error });
    assert.equal(JSON.stringify(payload).includes('guest@example.test'), false);
    assert.equal(JSON.stringify(payload).includes('+14155550123'), false);
  }
});

test('AC-02: each opted-in milestone queues once without sending a message', async () => {
  const originalFetch = globalThis.fetch;
  const externalFetches = [];
  globalThis.fetch = (input, options) => {
    const requestUrl = new URL(input instanceof Request ? input.url : String(input), baseUrl);
    if (requestUrl.origin !== baseUrl) {
      externalFetches.push(requestUrl.origin);
      return Promise.reject(new Error('External requests are disabled in this test.'));
    }
    return originalFetch(input, options);
  };

  try {
    const optIn = await fetch(`${baseUrl}/api/orders/sms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: 'ORD-1042', email: 'guest@example.test',
        phoneNumber: '+14155550123', consent: true,
      }),
    });
    assert.equal(optIn.status, 202);

    const statuses = ['Shipped', 'Out for delivery'];
    const trackingLink = '/track?order=ORD-1042&demo=1';
    for (const milestone of statuses) {
      const body = JSON.stringify({
        orderNumber: 'ORD-1042', email: 'guest@example.test', status: milestone,
      });
      const first = await fetch(`${baseUrl}/api/orders/sms/milestone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      const firstBody = await first.json();
      const repeated = await fetch(`${baseUrl}/api/orders/sms/milestone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      const repeatedBody = await repeated.json();

      assert.equal(first.status, 202);
      assert.equal(firstBody.status, 'demo_milestone_queued');
      assert.match(firstBody.message, /No message was sent/);
      assert.equal(firstBody.trackingLink, trackingLink);
      assert.equal(repeated.status, 200);
      assert.equal(repeatedBody.status, 'demo_already_queued');
      assert.equal(repeatedBody.trackingLink, trackingLink);
    }

    const queue = orderService.getMockSmsQueue();
    assert.equal(queue.length, statuses.length);
    assert.deepEqual(queue.map((entry) => entry.status), statuses);
    for (const entry of queue) {
      assert.ok(entry.message.includes(entry.status));
      assert.ok(entry.message.includes(trackingLink));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(externalFetches, []);
});

test('AC-03: STOP records opt-out, suppresses both milestones, and returns no contact data', async () => {
  const optIn = await fetch(`${baseUrl}/api/orders/sms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orderNumber: 'ORD-1042', email: 'guest@example.test',
      phoneNumber: '+14155550123', consent: true,
    }),
  });
  assert.equal(optIn.status, 202);

  const queuedBeforeStop = orderService.getMockSmsQueue().length;
  const response = await fetch(`${baseUrl}/api/orders/sms/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderNumber: 'ORD-1042', email: 'guest@example.test' }),
  });
  const acknowledgement = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(acknowledgement, {
    status: 'demo_unsubscribed',
    message: 'SMS updates have been stopped for this order in the demo.',
  });
  assert.equal(JSON.stringify(acknowledgement).includes('guest@example.test'), false);
  assert.equal(JSON.stringify(acknowledgement).includes('+14155550123'), false);
  assert.equal(orderService.getSmsOptOutStatus('ORD-1042'), true);

  for (const status of ['Shipped', 'Out for delivery']) {
    const milestone = await fetch(`${baseUrl}/api/orders/sms/milestone`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: 'ORD-1042', email: 'guest@example.test', status,
      }),
    });

    assert.equal(milestone.status, 409);
    assert.deepEqual(await milestone.json(), {
      error: 'SMS updates are not enabled for this order in the demo.',
    });
  }

  assert.equal(orderService.getMockSmsQueue().length, queuedBeforeStop);
});

test('quick tracking route is locally accessible', async () => {
  const response = await fetch(`${baseUrl}/track?order=ORD-1042&demo=1`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Track my order/);
});

test('the tracking page is served with browser security headers', async () => {
  const response = await fetch(`${baseUrl}/`);
  const page = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.match(page, /Your order,/);
});

test('AC-03: rejected lookup requests do not log submitted contact values', async () => {
  const loggedValues = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...values) => loggedValues.push(values.join(' '));
  console.error = (...values) => loggedValues.push(values.join(' '));

  try {
    const response = await fetch(`${baseUrl}/api/orders/lookup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        orderNumber: 'ORD-1042',
        email: 'private-contact@example.test',
        phoneNumber: '+19999999999',
      }),
    });
    const payload = await response.json();

    assert.equal(response.status, 404);
    assert.deepEqual(payload, { error: 'Order not found. Check your details and try again.' });
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }

  assert.equal(loggedValues.some((value) => value.includes('private-contact@example.test')), false);
  assert.equal(loggedValues.some((value) => value.includes('+19999999999')), false);
});