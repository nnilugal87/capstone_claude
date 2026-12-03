import path from 'node:path';
import { performance } from 'node:perf_hooks';
import request from 'supertest';
import { loadConfig } from '../../src/config';
import { buildApp } from '../../src/api/buildApp';
import { createLogger } from '../../src/logger';
import {
  createInMemoryOrderRepository,
  loadSeedOrders,
} from '../../src/repositories/InMemoryOrderRepository';

const SEED = path.resolve(__dirname, '..', '..', 'data', 'orders.seed.json');

it('tracking lookup p95 remains below 500 ms over 500 mock-store requests', async () => {
  const logger = createLogger({ level: 'silent' });
  const config = loadConfig({
    SMS_WEBHOOK_SECRET: 'sms-secret-value-AAAA',
    CARRIER_WEBHOOK_SECRET: 'carrier-secret-value-BBBB',
  });
  const app = buildApp({
    config,
    logger,
    orderRepository: createInMemoryOrderRepository(loadSeedOrders(SEED)),
  });

  const durations: number[] = [];
  for (let i = 0; i < 500; i += 1) {
    const start = performance.now();
    const response = await request(app)
      .post('/api/track')
      .send({ orderId: 'ORD-DEMO0003', contact: 'buyer.three@example.com' });
    durations.push(performance.now() - start);
    expect(response.status).toBe(200);
  }

  durations.sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1] ?? 500;
  expect(p95).toBeLessThan(500);
});
