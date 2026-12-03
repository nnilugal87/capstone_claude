/** @jest-environment jsdom */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const html = readFileSync(join(process.cwd(), 'public', 'track.html'), 'utf8');
const script = readFileSync(join(process.cwd(), 'public', 'track.js'), 'utf8');

function loadPage(query = ''):
  { form: HTMLFormElement; order: HTMLInputElement; contact: HTMLInputElement; } {
  document.open();
  document.write(html);
  document.close();
  window.history.replaceState({}, '', `/track${query}`);
  window.eval(script);
  return {
    form: document.querySelector<HTMLFormElement>('#track-form') as HTMLFormElement,
    order: document.querySelector<HTMLInputElement>('#orderId') as HTMLInputElement,
    contact: document.querySelector<HTMLInputElement>('#contact') as HTMLInputElement,
  };
}

describe('tracking page logic', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  it('pre-fills Order ID from query and strips the contact-free query', () => {
    loadPage('?order=ORD-DEMO0003&ignored=1');
    expect((document.querySelector('#orderId') as HTMLInputElement).value).toBe('ORD-DEMO0003');
    expect(window.location.search).toBe('?ignored=1');
  });

  it('builds a four-step timeline with the current step marked', () => {
    loadPage();
    const timeline = document.querySelector('#tracking-timeline') as HTMLOListElement;
    const api = (globalThis as unknown as { TrackPageApi: {
      buildTimeline(container: HTMLOListElement, steps: unknown[]): void;
    } }).TrackPageApi;
    api.buildTimeline(timeline, [
      { status: 'CONFIRMED', state: 'completed', completedAt: '2026-12-01T09:00:00.000Z' },
      { status: 'SHIPPED', state: 'current', completedAt: '2026-12-02T10:00:00.000Z' },
      { status: 'OUT_FOR_DELIVERY', state: 'upcoming', completedAt: null },
      { status: 'DELIVERED', state: 'upcoming', completedAt: null },
    ]);
    expect(timeline.children).toHaveLength(4);
    expect(timeline.children.item(1)?.getAttribute('aria-current')).toBe('step');
    expect(timeline.children.item(2)?.textContent).toContain('Out for Delivery');
  });

  it.each([404, 429])('shows the same generic error for HTTP %i', async (status) => {
    loadPage();
    (document.querySelector('#orderId') as HTMLInputElement).value = 'ORD-DEMO0003';
    (document.querySelector('#contact') as HTMLInputElement).value = 'buyer.three@example.com';
    globalThis.fetch = jest.fn().mockResolvedValue({ status, ok: false } as Response);

    document.querySelector<HTMLFormElement>('#track-form')?.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
    await Promise.resolve();

    const error = document.querySelector('#form-error') as HTMLParagraphElement;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toBe("We couldn't find an order matching those details");
  });

  it('shows location text and no map when coordinates are null', () => {
    loadPage();
    const api = (globalThis as unknown as { TrackPageApi: { renderLocation(view: unknown): void } }).TrackPageApi;
    api.renderLocation({ location: null });
    expect((document.querySelector('#tracking-location') as HTMLElement).hidden).toBe(true);
    expect((document.querySelector('#tracking-map') as HTMLElement).hidden).toBe(true);
  });

  it('shows location text and initializes Leaflet only when coordinates exist', () => {
    loadPage();
    const mapCalls: unknown[] = [];
    (globalThis as unknown as { L: unknown }).L = {
      map: jest.fn(() => {
        const map: { setView: jest.Mock; addTo: jest.Mock } = {
          setView: jest.fn(),
          addTo: jest.fn(),
        };
        map.setView.mockReturnValue(map);
        mapCalls.push(map);
        return map;
      }),
      tileLayer: jest.fn(() => ({ addTo: jest.fn() })),
      marker: jest.fn(() => ({ addTo: jest.fn() })),
    };
    const api = (globalThis as unknown as { TrackPageApi: { renderLocation(view: unknown): void } }).TrackPageApi;
    api.renderLocation({ location: { lat: 41.8781, lon: -87.6298 } });
    expect((document.querySelector('#tracking-location-text') as HTMLElement).textContent).toContain('41.8781');
    expect((document.querySelector('#tracking-location') as HTMLElement).hidden).toBe(false);
    expect((document.querySelector('#tracking-map') as HTMLElement).hidden).toBe(false);
    expect(mapCalls).toHaveLength(1);
  });

  it('does not submit when required fields are missing', () => {
    const { form } = loadPage();
    const fetchMock = jest.fn();
    globalThis.fetch = fetchMock;
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
