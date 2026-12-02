import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrderService } from '../src/orders.mjs';

test('AC-01: a guest can retrieve the matching order by email or phone without exposing contacts', () => {
  const service = createOrderService();
  const byEmail = service.lookup(' ord-1042 ', 'GUEST@example.test');
  const byPhone = service.lookup('ORD-1042', undefined, '+14155550123');

  for (const order of [byEmail, byPhone]) {
    assert.equal(order.status, 'Out for delivery');
    assert.equal(order.orderNumber, 'ORD-1042');
    assert.equal(order.estimatedDeliveryDate, '2026-11-30');
    assert.equal(order.map.available, true);
    assert.equal('email' in order, false);
    assert.equal('phoneNumber' in order, false);
  }
});

test('AC-01: lookup normalizes international phone formatting before fixture matching', () => {
  const order = createOrderService().lookup('ord-1042', undefined, ' +1 415-555-0123 ');

  assert.equal(order?.orderNumber, 'ORD-1042');
  assert.equal('email' in order, false);
  assert.equal('phoneNumber' in order, false);
});

test('AC-03: lookup rejects wrong, missing, and oversized verification values', () => {
  const service = createOrderService();

  assert.equal(service.lookup('ORD-0000', 'guest@example.test'), null);
  assert.equal(service.lookup('ORD-1042', 'other@example.test'), null);
  assert.equal(service.lookup('ORD-1042', undefined, '+19999999999'), null);
  assert.equal(service.lookup('ORD-1042', undefined, undefined), null);
  assert.equal(service.lookup('ORD-1042', '', ''), null);
  assert.equal(service.lookup(undefined, 'guest@example.test'), null);
  assert.equal(service.lookup('ORD-1042', 'x'.repeat(255)), null);
});

test('AC-01: verified order contains the public tracking contract and optional map metadata', () => {
  const order = createOrderService().lookup('ORD-1042', 'guest@example.test');

  assert.deepEqual(Object.keys(order).sort(), [
    'estimatedDeliveryDate', 'eta', 'items', 'map', 'orderNumber', 'status', 'timeline', 'updatedAt',
  ].sort());
  assert.equal(JSON.stringify(order).includes('guest@example.test'), false);
  assert.equal(JSON.stringify(order).includes('+14155550123'), false);
  assert.equal(order.eta, 'In about 20-30 minutes');
  assert.equal(order.estimatedDeliveryDate, '2026-11-30');
  assert.deepEqual(order.timeline.map((event) => event.label), [
    'Order received', 'Packed with care', 'Out for delivery', 'Delivered',
  ]);
  assert.deepEqual(order.items, ['Seasonal produce box', 'Sourdough loaf']);
  assert.deepEqual(order.map, {
    available: true,
    label: 'Fictional market-to-door route',
    area: 'Demo neighborhood, no real location',
  });
});

test('AC-02: SMS enrollment requires consent and a valid international phone number', () => {
  const service = createOrderService();

  assert.deepEqual(service.subscribeForSms({
    orderNumber: 'ORD-1042',
    email: 'guest@example.test',
    phoneNumber: '+14155550123',
    consent: false,
  }), { kind: 'consent_required' });
  assert.deepEqual(service.subscribeForSms({
    orderNumber: 'ORD-1042',
    email: 'guest@example.test',
    phoneNumber: '555-0123',
    consent: true,
  }), { kind: 'invalid_phone' });
});

test('AC-02: international opt-in retains only a masked phone value', () => {
  const service = createOrderService();
  const phoneNumber = '+44 20 7946 0958';

  assert.deepEqual(service.subscribeForSms({
    orderNumber: 'ORD-1042',
    email: 'guest@example.test',
    phoneNumber,
    consent: true,
  }), { kind: 'queued', mode: 'demo' });
  assert.equal(service.simulateMilestone({
    orderNumber: 'ORD-1042', email: 'guest@example.test', status: 'Shipped',
  }).kind, 'queued');

  const queue = service.getMockSmsQueue();
  assert.equal(queue[0].phoneLastFour, '0958');
  assert.equal(JSON.stringify(queue).includes(phoneNumber.replaceAll(' ', '')), false);
  assert.equal(JSON.stringify(service.lookup('ORD-1042', 'guest@example.test')).includes(phoneNumber), false);
});

test('AC-02: each opted-in milestone queues once with status and local tracking link', () => {
  const service = createOrderService();
  assert.equal(service.simulateMilestone({
    orderNumber: 'ORD-1042', email: 'guest@example.test', status: 'Shipped',
  }).kind, 'not_opted_in');

  assert.deepEqual(service.subscribeForSms({
    orderNumber: 'ORD-1042',
    email: 'guest@example.test',
    phoneNumber: '+14155550123',
    consent: true,
  }), { kind: 'queued', mode: 'demo' });

  const statuses = ['Shipped', 'Out for delivery'];
  const trackingLink = '/track?order=ORD-1042&demo=1';
  for (const status of statuses) {
    const details = { orderNumber: 'ORD-1042', email: 'guest@example.test', status };
    const result = service.simulateMilestone(details);
    assert.deepEqual(result, { kind: 'queued', mode: 'demo', status, trackingLink });
    assert.deepEqual(service.simulateMilestone(details), {
      kind: 'already_queued', status, trackingLink,
    });
  }

  const queue = service.getMockSmsQueue();
  assert.equal(queue.length, statuses.length);
  assert.deepEqual(queue.map((entry) => entry.status), statuses);
  for (const entry of queue) {
    assert.equal(entry.phoneLastFour, '0123');
    assert.ok(entry.message.includes(entry.status));
    assert.ok(entry.message.includes(trackingLink));
  }
  assert.equal(JSON.stringify(queue).includes('+14155550123'), false);
});

test('AC-03: STOP records opt-out and suppresses both later milestones', () => {
  const service = createOrderService();
  service.subscribeForSms({
    orderNumber: 'ORD-1042', email: 'guest@example.test',
    phoneNumber: '+14155550123', consent: true,
  });
  assert.equal(service.getSmsOptInStatus('ORD-1042'), true);

  assert.deepEqual(service.unsubscribeFromSms({
    orderNumber: 'ORD-1042', email: 'guest@example.test',
  }), { kind: 'unsubscribed', mode: 'demo' });
  assert.equal(service.getSmsOptInStatus('ORD-1042'), false);
  assert.equal(service.getSmsOptOutStatus('ORD-1042'), true);
  for (const status of ['Shipped', 'Out for delivery']) {
    assert.deepEqual(service.simulateMilestone({
      orderNumber: 'ORD-1042', email: 'guest@example.test', status,
    }), { kind: 'not_opted_in' });
  }
  assert.deepEqual(service.getMockSmsQueue(), []);
});