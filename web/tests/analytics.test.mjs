import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { createServer } from 'vite';
import { serverOptions } from './peer-fixture.mjs';

let vite, mod;
before(async () => {
  vite = await createServer(serverOptions());
  mod = await vite.ssrLoadModule('/src/core/Analytics.ts');
});
after(async () => { await vite?.close(); });

it('routes events to any registered provider only when enabled', () => {
  mod.resetAnalyticsForTests();
  const mem = new mod.MemoryAnalytics();
  mod.setAnalyticsProvider(mem, { enabled: true, provider: 'memory', ga4MeasurementId: '', ga4ApiSecret: '', apiKey: '' });
  mod.track(mod.AnalyticsEvent.GAME_START, { game: 'sky', extra: undefined });
  mod.track(mod.AnalyticsEvent.PURCHASE, { item: 'hat', price: 10, currency: 'coins' });
  assert.equal(mem.events.length, 2);
  assert.equal(mem.events[0].event, 'game_start');
  assert.deepEqual(mem.events[0].params, { game: 'sky' });
  assert.equal(mem.events[1].event, 'purchase');
});

it('drops events when disabled and never throws', () => {
  mod.resetAnalyticsForTests();
  const mem = new mod.MemoryAnalytics();
  mod.setAnalyticsProvider(mem, { enabled: false, provider: 'memory', ga4MeasurementId: '', ga4ApiSecret: '', apiKey: '' });
  mod.track(mod.AnalyticsEvent.APP_START);
  assert.equal(mem.events.length, 0);
  mod.setAnalyticsProvider({ name: 'broken', track() { throw new Error('boom'); } }, { enabled: true, provider: 'broken', ga4MeasurementId: '', ga4ApiSecret: '', apiKey: '' });
  assert.doesNotThrow(() => mod.track(mod.AnalyticsEvent.RETRY));
});
