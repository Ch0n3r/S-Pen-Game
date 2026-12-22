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

it('GA4 provider posts events to Measurement Protocol with the configured keys', () => {
  mod.resetAnalyticsForTests();
  const calls = [];
  const fakeFetch = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({ ok: true });
  };
  const ga4 = new mod.Ga4Analytics({ fetch: fakeFetch, clientId: '1234.5678' });
  mod.setAnalyticsProvider(ga4, {
    enabled: true, provider: 'ga4',
    ga4MeasurementId: 'G-TEST12345', ga4ApiSecret: 'secret-xyz', apiKey: '',
  });
  mod.track(mod.AnalyticsEvent.GAME_START, { game: 'sky', extra: undefined });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/www\.google-analytics\.com\/mp\/collect\?/);
  assert.match(calls[0].url, /measurement_id=G-TEST12345/);
  assert.match(calls[0].url, /api_secret=secret-xyz/);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.client_id, '1234.5678');
  assert.equal(body.events[0].name, 'game_start');
  assert.equal(body.events[0].params.game, 'sky');
  assert.equal(body.events[0].params.extra, undefined);
});

it('GA4 provider stays silent with empty keys or when disabled', () => {
  mod.resetAnalyticsForTests();
  let calls = 0;
  const fakeFetch = () => { calls++; return Promise.resolve({ ok: true }); };
  const ga4 = new mod.Ga4Analytics({ fetch: fakeFetch, clientId: '1.2' });
  mod.setAnalyticsProvider(ga4, {
    enabled: true, provider: 'ga4', ga4MeasurementId: '', ga4ApiSecret: '', apiKey: '',
  });
  mod.track(mod.AnalyticsEvent.APP_START);
  mod.setAnalyticsProvider(ga4, {
    enabled: false, provider: 'ga4', ga4MeasurementId: 'G-X', ga4ApiSecret: 's', apiKey: '',
  });
  mod.track(mod.AnalyticsEvent.APP_START);
  assert.equal(calls, 0);
});

it('GA4 provider never throws when fetch rejects', async () => {
  mod.resetAnalyticsForTests();
  const ga4 = new mod.Ga4Analytics({ fetch: () => Promise.reject(new Error('offline')), clientId: '1.2' });
  mod.setAnalyticsProvider(ga4, {
    enabled: true, provider: 'ga4', ga4MeasurementId: 'G-X', ga4ApiSecret: 's', apiKey: '',
  });
  assert.doesNotThrow(() => mod.track(mod.AnalyticsEvent.RETRY));
  await new Promise(r => setTimeout(r, 0));
});
