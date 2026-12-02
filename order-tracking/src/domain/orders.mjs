const fixtureTime = (minutesAgo) => new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
}).format(Date.now() - minutesAgo * 60_000);

const demoOrders = [
  {
    orderNumber: 'ORD-1042',
    email: 'guest@example.test',
    phoneNumber: '+14155550123',
    status: 'Out for delivery',
    eta: 'In about 20-30 minutes',
    estimatedDeliveryDate: '2026-11-30',
    updatedAt: new Date().toISOString(),
    items: ['Seasonal produce box', 'Sourdough loaf'],
    map: {
      available: true,
      label: 'Fictional market-to-door route',
      area: 'Demo neighborhood, no real location',
    },
    timeline: [
      { label: 'Order received', time: fixtureTime(48), complete: true },
      { label: 'Packed with care', time: fixtureTime(30), complete: true },
      { label: 'Out for delivery', time: fixtureTime(8), complete: true },
      { label: 'Delivered', time: 'On the way', complete: false },
    ],
  },
];

const normalizeEmail = (email) => email.trim().toLowerCase();
const normalizeOrderNumber = (orderNumber) => orderNumber.trim().toUpperCase();
const normalizePhoneNumber = (phoneNumber) => phoneNumber.replaceAll(' ', '').replaceAll('-', '');
const isValidPhoneNumber = (phoneNumber) => /^\+[1-9]\d{7,14}$/.test(normalizePhoneNumber(phoneNumber));

export function createOrderService(orders = demoOrders) {
  const smsQueue = [];
  const smsOptIns = new Map();
  const smsOptOuts = new Map();
  const queuedMilestones = new Map();

  function hasValidEmail(email) {
    return typeof email === 'string' && email.length <= 254;
  }

  function matchOrder(orderNumber, email, phoneNumber) {
    if (typeof orderNumber !== 'string' || orderNumber.length > 32) return null;

    const normalizedOrderNumber = normalizeOrderNumber(orderNumber);
    const canMatchEmail = hasValidEmail(email) && email.trim().length > 0;
    const canMatchPhone = typeof phoneNumber === 'string'
      && phoneNumber.trim().length > 0
      && isValidPhoneNumber(phoneNumber);

    if (!canMatchEmail && !canMatchPhone) return null;

    return orders.find((order) => {
      if (order.orderNumber !== normalizedOrderNumber) return null;
      const emailMatches = canMatchEmail
        && order.email === normalizeEmail(email);
      const phoneMatches = canMatchPhone
        && order.phoneNumber === normalizePhoneNumber(phoneNumber);
      return emailMatches || phoneMatches;
    }) ?? null;
  }

  function toPublicOrder(order) {
    return {
      orderNumber: order.orderNumber,
      status: order.status,
      eta: order.eta,
      estimatedDeliveryDate: order.estimatedDeliveryDate,
      updatedAt: order.updatedAt,
      items: [...order.items],
      map: order.map ? { ...order.map } : { available: false },
      timeline: order.timeline.map((event) => ({ ...event })),
    };
  }

  function verifyAndFind(details) {
    return matchOrder(details.orderNumber, details.email, details.phoneNumber);
  }

  return {
    lookup(orderNumber, email, phoneNumber) {
      const order = matchOrder(orderNumber, email, phoneNumber);
      return order ? toPublicOrder(order) : null;
    },

    subscribeForSms({ orderNumber, email, phoneNumber, consent }) {
      const order = matchOrder(orderNumber, email, phoneNumber);
      if (!order) return { kind: 'not_found' };
      if (consent !== true) return { kind: 'consent_required' };
      if (typeof phoneNumber !== 'string' || !isValidPhoneNumber(phoneNumber)) {
        return { kind: 'invalid_phone' };
      }

      const normalizedPhone = normalizePhoneNumber(phoneNumber);
      smsOptIns.set(order.orderNumber, normalizedPhone.slice(-4));
      smsOptOuts.delete(order.orderNumber);

      return { kind: 'queued', mode: 'demo' };
    },

    simulateMilestone(details) {
      const order = verifyAndFind(details);
      if (!order) return { kind: 'not_found' };

      const status = typeof details.status === 'string'
        ? details.status.trim()
        : '';
      if (!['Shipped', 'Out for delivery'].includes(status)) {
        return { kind: 'invalid_status' };
      }

      if (smsOptOuts.get(order.orderNumber) === true
        || !smsOptIns.has(order.orderNumber)) {
        return { kind: 'not_opted_in' };
      }

      const phoneLastFour = smsOptIns.get(order.orderNumber);
      const trackingLink = `/track?order=${encodeURIComponent(order.orderNumber)}&demo=1`;
      const existingStatuses = queuedMilestones.get(order.orderNumber) ?? new Set();
      if (existingStatuses.has(status)) {
        return { kind: 'already_queued', status, trackingLink };
      }

      smsQueue.push({
        orderNumber: order.orderNumber,
        phoneLastFour,
        status,
        message: `${status}: track ${order.orderNumber} at ${trackingLink}`,
        trackingLink,
      });
      existingStatuses.add(status);
      queuedMilestones.set(order.orderNumber, existingStatuses);

      order.status = status;
      order.updatedAt = new Date().toISOString();
      if (status === 'Shipped') {
        const packed = order.timeline.find((event) => event.label === 'Packed with care');
        if (packed) packed.complete = true;
        const outForDelivery = order.timeline.find((event) => event.label === 'Out for delivery');
        if (outForDelivery) outForDelivery.complete = false;
      } else {
        const outForDelivery = order.timeline.find((event) => event.label === 'Out for delivery');
        if (outForDelivery) outForDelivery.complete = true;
      }
      return { kind: 'queued', mode: 'demo', status, trackingLink };
    },

    unsubscribeFromSms(details) {
      const order = verifyAndFind(details);
      if (!order) return { kind: 'not_found' };

      smsOptOuts.set(order.orderNumber, true);
      smsOptIns.delete(order.orderNumber);
      return { kind: 'unsubscribed', mode: 'demo' };
    },

    getMockSmsQueue() {
      return smsQueue.map((entry) => ({ ...entry }));
    },

    getSmsOptOutStatus(orderNumber) {
      return smsOptOuts.get(normalizeOrderNumber(orderNumber)) === true;
    },

    getSmsOptInStatus(orderNumber) {
      return smsOptIns.has(normalizeOrderNumber(orderNumber));
    },
  };
}