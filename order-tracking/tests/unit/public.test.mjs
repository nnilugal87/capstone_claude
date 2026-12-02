import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const appSource = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const htmlSource = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const stylesSource = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');

test('AC-01/02/03: page semantics, announcements, focus, and responsive demo behavior', () => {
  assert.match(htmlSource, /<header\b/);
  assert.match(htmlSource, /<main\b/);
  assert.match(htmlSource, /<footer\b/);
  assert.match(htmlSource, /<form id="lookup-form"/);
  assert.match(htmlSource, /<form id="sms-form"/);

  for (const id of ['order-number', 'email', 'lookup-phone', 'phone-number', 'sms-consent']) {
    assert.match(htmlSource, new RegExp(`<label[^>]*for="${id}"`), `field ${id} needs an explicit label`);
  }

  assert.match(htmlSource, /id="order-status" aria-live="polite" aria-atomic="true"/);
  assert.match(htmlSource, /id="lookup-message" role="status" aria-live="polite"/);
  assert.match(htmlSource, /id="sms-message" role="status" aria-live="polite"/);
  assert.match(htmlSource, /FICTIONAL DEMO MAP/);
  assert.match(htmlSource, /Simulated SMS demo\. No real messages are sent\./);
  assert.match(htmlSource, /aria-describedby="sms-demo-note"/);

  assert.match(stylesSource, /\.wordmark:focus-visible\s*\{[^}]*outline:/);
  assert.match(stylesSource, /input:focus-visible\s*\{[^}]*outline:/);
  assert.match(stylesSource, /\.button:focus-visible\s*\{[^}]*outline:/);
  assert.match(stylesSource, /\.tracking-layout\s*\{[^}]*grid-template-columns: minmax\(300px/);
  assert.match(stylesSource, /@media \(max-width: 760px\)\s*\{[\s\S]*?\.tracking-layout\s*\{[^}]*grid-template-columns: 1fr/);
  assert.match(stylesSource, /@media \(max-width: 430px\)\s*\{[\s\S]*?\.phone-row\s*\{[^}]*flex-direction: column/);
  assert.match(stylesSource, /body\s*\{[^}]*min-width: 0/);
  assert.match(stylesSource, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?animation: none !important; transition: none !important; transform: none !important;/);
});

class TestElement {
  listeners = new Map();
  children = [];
  dataset = {};
  hidden = false;
  textContent = '';
  value = '';
  checked = false;

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  requestSubmit() {
    return this.listeners.get('submit')({ preventDefault() {} });
  }
}

function createBrowserHarness() {
  const selectors = [
    '#lookup-form', '#lookup-message', '#order-panel', '#empty-panel', '#sms-form', '#sms-message',
    '#order-status', '#order-reference', '#order-eta', '#order-delivery-date', '#last-updated',
    '#order-map', '#order-map-label', '#order-map-area', '#order-timeline', '#order-items',
    '#sample-button', '#sms-stop',
  ];
  const elements = new Map(selectors.map((selector) => [selector, new TestElement()]));
  const lookupForm = elements.get('#lookup-form');
  lookupForm.elements = {
    orderNumber: new TestElement(),
    email: new TestElement(),
    phoneNumber: new TestElement(),
  };
  elements.get('#sms-form').elements = {
    phoneNumber: new TestElement(),
    consent: new TestElement(),
  };

  const documentListeners = new Map();
  const intervals = new Map();
  const clearedIntervals = [];
  const requests = [];
  let nextIntervalId = 1;
  let lookupAvailable = true;
  const order = {
    status: 'Out for delivery',
    orderNumber: 'ORD-1042',
    eta: '<img src=x onerror=alert(1)>',
    estimatedDeliveryDate: '2026-11-30',
    updatedAt: '2026-11-30T12:00:00.000Z',
    timeline: [{ label: '<b>Packed</b>', time: '12:00 PM', complete: true }],
    items: ['<script>not executable</script>'],
    map: { available: true, label: 'Fictional route', area: 'Demo neighborhood' },
  };

  const context = {
    document: {
      hidden: true,
      querySelector: (selector) => elements.get(selector),
      createElement: () => new TestElement(),
      addEventListener: (type, listener) => documentListeners.set(type, listener),
    },
    window: { location: { search: '' } },
    URLSearchParams,
    Intl,
    Date,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url === '/api/orders/sms') {
        const payload = JSON.parse(options.body);
        if (payload.consent !== true) {
          return { ok: false, json: async () => ({ error: 'Consent is required to enable updates.' }) };
        }
        if (!/^\+[1-9]\d{7,14}$/.test(payload.phoneNumber)) {
          return { ok: false, json: async () => ({ error: 'Enter a valid phone number in international format.' }) };
        }
        return {
          ok: true,
          json: async () => ({
            status: 'demo_queued',
            message: 'SMS delivery is simulated in this demo. No message was sent.',
          }),
        };
      }
      if (url === '/api/orders/sms/stop') {
        return {
          ok: true,
          json: async () => ({
            status: 'demo_unsubscribed',
            message: 'SMS updates have been stopped for this order in the demo.',
          }),
        };
      }
      return {
        ok: lookupAvailable,
        json: async () => lookupAvailable
          ? order
          : { error: 'Order not found. Check your details and try again.' },
      };
    },
    setInterval: (callback, delay) => {
      const id = nextIntervalId++;
      intervals.set(id, { callback, delay });
      return id;
    },
    clearInterval: (id) => {
      clearedIntervals.push(id);
      intervals.delete(id);
    },
  };

  vm.runInNewContext(appSource, context);

  return {
    elements,
    intervals,
    clearedIntervals,
    requests,
    document: context.document,
    documentListeners,
    setFetch(handler) { context.fetch = handler; },
    setLookupAvailable(value) { lookupAvailable = value; },
    setMapAvailable(value) { order.map.available = value; },
  };
}

test('AC-01: tracking renders contact-free details and polls only while visible', async () => {
  const browser = createBrowserHarness();
  const lookupForm = browser.elements.get('#lookup-form');
  lookupForm.elements.orderNumber.value = 'ORD-1042';
  lookupForm.elements.email.value = 'guest@example.test';

  await lookupForm.requestSubmit();

  assert.equal(browser.requests.length, 1);
  assert.equal(browser.intervals.size, 0, 'hidden pages must not start polling');
  assert.equal(browser.elements.get('#order-panel').hidden, false);
  assert.equal(browser.elements.get('#empty-panel').hidden, true);
  assert.equal(browser.elements.get('#order-status').textContent, 'Out for delivery');
  assert.equal(browser.elements.get('#order-eta').textContent, '<img src=x onerror=alert(1)>');
  assert.equal(browser.elements.get('#order-delivery-date').textContent, '2026-11-30');
  assert.equal(browser.elements.get('#order-map').hidden, false);
  assert.equal(browser.elements.get('#order-map-label').textContent, 'Fictional route');
  assert.equal(browser.elements.get('#order-map-area').textContent, 'Demo neighborhood');
  assert.equal(browser.elements.get('#order-timeline').children[0].children[0].textContent, '<b>Packed</b>');
  assert.equal(browser.elements.get('#order-items').children[0].textContent, '<script>not executable</script>');
  assert.equal(browser.elements.get('#order-eta').innerHTML, undefined);
  const displayedTrackingValues = [
    browser.elements.get('#order-status').textContent,
    browser.elements.get('#order-reference').textContent,
    browser.elements.get('#order-eta').textContent,
    browser.elements.get('#order-delivery-date').textContent,
    browser.elements.get('#order-map-label').textContent,
    browser.elements.get('#order-map-area').textContent,
    ...browser.elements.get('#order-timeline').children.flatMap((item) => item.children.map((child) => child.textContent)),
    ...browser.elements.get('#order-items').children.map((item) => item.textContent),
  ].join(' ');
  assert.equal(displayedTrackingValues.includes('guest@example.test'), false);
  assert.equal(displayedTrackingValues.includes('+14155550123'), false);
  assert.equal(browser.requests[0].options.body.includes('guest@example.test'), true);

  browser.document.hidden = false;
  await browser.documentListeners.get('visibilitychange')();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(browser.requests.length, 2);
  assert.equal(browser.intervals.size, 1);
  assert.equal([...browser.intervals.values()][0].delay, 15_000);

  await browser.documentListeners.get('visibilitychange')();
  assert.equal(browser.intervals.size, 1, 'visible transitions must not create duplicate intervals');

  browser.document.hidden = true;
  await browser.documentListeners.get('visibilitychange')();
  assert.equal(browser.intervals.size, 0);

  browser.document.hidden = false;
  await browser.documentListeners.get('visibilitychange')();
  assert.equal(browser.intervals.size, 1);
  browser.setLookupAvailable(false);
  const [timerId, timer] = [...browser.intervals.entries()][0];
  await timer.callback();

  assert.equal(browser.intervals.size, 0, 'a lost lookup must stop future polling');
  assert.ok(browser.clearedIntervals.includes(timerId));
  assert.equal(browser.elements.get('#order-panel').hidden, true);
  assert.equal(browser.elements.get('#empty-panel').hidden, false);
});

test('AC-01: tracking hides fictional map details when map data is unavailable', async () => {
  const browser = createBrowserHarness();
  browser.setMapAvailable(false);
  const lookupForm = browser.elements.get('#lookup-form');
  lookupForm.elements.orderNumber.value = 'ORD-1042';
  lookupForm.elements.email.value = 'guest@example.test';

  await lookupForm.requestSubmit();

  assert.equal(browser.elements.get('#order-panel').hidden, false);
  assert.equal(browser.elements.get('#order-map').hidden, true);
});

test('AC-03: STOP UI requests opt-out and displays a contact-free acknowledgement', async () => {
  assert.match(htmlSource, /id="sms-stop"[^>]*>STOP demo updates/);

  const browser = createBrowserHarness();
  const lookupForm = browser.elements.get('#lookup-form');
  lookupForm.elements.orderNumber.value = 'ORD-1042';
  lookupForm.elements.email.value = 'guest@example.test';
  await lookupForm.requestSubmit();

  await browser.elements.get('#sms-stop').listeners.get('click')();

  const stopRequest = browser.requests.at(-1);
  assert.equal(stopRequest.url, '/api/orders/sms/stop');
  assert.deepEqual(JSON.parse(stopRequest.options.body), {
    orderNumber: 'ORD-1042',
    email: 'guest@example.test',
  });
  assert.equal(browser.elements.get('#sms-message').textContent,
    'SMS updates have been stopped for this order in the demo.');
  assert.equal(browser.elements.get('#sms-message').textContent.includes('guest@example.test'), false);
  assert.equal(browser.elements.get('#sms-message').textContent.includes('+14155550123'), false);
});

test('AC-02: SMS UI requires consent, validates international format, and shows no phone in its response', async () => {
  assert.match(htmlSource, /name="consent" type="checkbox" required/);
  assert.match(htmlSource, /id="sms-phone-hint"[^>]*>Use international format with a country code/);

  const browser = createBrowserHarness();
  const lookupForm = browser.elements.get('#lookup-form');
  lookupForm.elements.orderNumber.value = 'ORD-1042';
  lookupForm.elements.email.value = 'guest@example.test';
  await lookupForm.requestSubmit();

  const smsForm = browser.elements.get('#sms-form');
  smsForm.elements.phoneNumber.value = '+44 20 7946 0958';
  smsForm.elements.consent.checked = false;
  await smsForm.requestSubmit();
  assert.equal(browser.elements.get('#sms-message').textContent, 'Consent is required to enable updates.');

  smsForm.elements.phoneNumber.value = '555-0123';
  smsForm.elements.consent.checked = true;
  await smsForm.requestSubmit();
  assert.equal(browser.elements.get('#sms-message').textContent, 'Enter a valid phone number in international format.');

  smsForm.elements.phoneNumber.value = '+44 20 7946 0958';
  await smsForm.requestSubmit();
  assert.equal(browser.elements.get('#sms-message').textContent, 'SMS delivery is simulated in this demo. No message was sent.');
  const optInRequest = JSON.parse(browser.requests.at(-1).options.body);
  assert.equal(optInRequest.phoneNumber, '+442079460958');
  assert.equal(optInRequest.consent, true);
  assert.equal(browser.elements.get('#sms-message').textContent.includes('+442079460958'), false);
});

test('AC-03: tracking UI shows a recoverable message for unreachable or malformed API responses', async () => {
  for (const fetchHandler of [
    async () => { throw new Error('network detail'); },
    async () => ({ ok: false, json: async () => { throw new Error('parser detail'); } }),
  ]) {
    const browser = createBrowserHarness();
    browser.setFetch(fetchHandler);
    const lookupForm = browser.elements.get('#lookup-form');
    lookupForm.elements.orderNumber.value = 'ORD-1042';
    lookupForm.elements.email.value = 'guest@example.test';

    await lookupForm.requestSubmit();

    const message = browser.elements.get('#lookup-message').textContent;
    assert.match(message, /Please try again/);
    assert.equal(message.includes('network detail'), false);
    assert.equal(message.includes('parser detail'), false);
    assert.equal(browser.elements.get('#empty-panel').hidden, false);
  }
});