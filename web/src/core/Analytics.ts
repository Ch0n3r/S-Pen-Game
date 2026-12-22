/**
 * Провайдер GA4: отправляет события напрямую в Measurement Protocol
 * (https://www.google-analytics.com/mp/collect?measurement_id=...&api_secret=...).
 *
 * Что вписать руками перед релизом (GA4 → Администрирование → Потоки данных):
 *  - ga4MeasurementId — ID потока «Веб» вида G-XXXXXXXXXX (не «G-XXXXXXX» из
 *    старого формата и не Measurement ID приложения);
 *  - ga4ApiSecret — секрет Measurement Protocol: Потоки данных → нужный поток →
 *    «Секреты Measurement Protocol» → «Создать». Значение показывается один раз.
 * Пока ключи пустые или enabled=false, провайдер молча ничего не шлёт.
 */
import { ANALYTICS_CONFIG, type AnalyticsConfig } from './analytics-config';

export type AnalyticsParams = Record<string, string | number | boolean | null | undefined>;

/** События игры. Имена стабильные, в snake_case. */
export const AnalyticsEvent = {
  APP_START: 'app_start',
  GAME_SELECT: 'game_select',
  GAME_START: 'game_start',
  GAME_OVER: 'game_over',
  RETRY: 'retry',
  AD_REQUEST: 'ad_request',
  AD_RESULT: 'ad_result',
  PURCHASE: 'purchase',
  ACHIEVEMENT_UNLOCK: 'achievement_unlock',
  LANGUAGE_CHANGE: 'language_change',
  LEADERBOARD_OPEN: 'leaderboard_open',
} as const;

export type AnalyticsEventName = (typeof AnalyticsEvent)[keyof typeof AnalyticsEvent];

/** Контракт любого провайдера аналитики. */
export interface AnalyticsProvider {
  readonly name: string;
  init?(config: AnalyticsConfig): void;
  track(event: string, params?: AnalyticsParams): void;
  setEnabled?(enabled: boolean): void;
}

/** Заглушка: ничего не отправляет. */
export class NoopAnalytics implements AnalyticsProvider {
  readonly name = 'noop';
  track() {}
}

/** Отладочный провайдер: складывает события в память (для тестов и диагностики). */
export class MemoryAnalytics implements AnalyticsProvider {
  readonly name = 'memory';
  readonly events: { event: string; params: AnalyticsParams; at: number }[] = [];
  track(event: string, params: AnalyticsParams = {}) {
    this.events.push({ event, params: { ...params }, at: Date.now() });
    if (this.events.length > 200) this.events.shift();
  }
  clear() { this.events.length = 0; }
}

/** Нативный мост: если в APK подключён AnalyticsNative.track(name, json). */
export class NativeAnalytics implements AnalyticsProvider {
  readonly name = 'native';
  track(event: string, params: AnalyticsParams = {}) {
    try {
      const native = (window as unknown as { AnalyticsNative?: { track?: (e: string, json: string) => void } }).AnalyticsNative;
      native?.track?.(event, JSON.stringify(params));
    } catch { /* аналитика не должна ломать игру */ }
  }
}

/**
 * GA4 через Measurement Protocol. Работает без gtag и без сети при создании:
 * каждое событие — один fetch POST с JSON. Ошибки сети глотаются.
 *
 * Параметры события уходят как есть (GA4 примет строки, числа и булевы;
 * вложенные объекты и массивы GA4 отбрасывает). client_id — случайный
 * идентификатор установки, он же нужен GA4, чтобы собрать сессию.
 */
export class Ga4Analytics implements AnalyticsProvider {
  readonly name = 'ga4';
  private endpoint = '';
  private clientId = '';
  private fetchImpl: typeof fetch;

  constructor(options: { fetch?: typeof fetch; clientId?: string } = {}) {
    this.fetchImpl = options.fetch ?? ((...args) => fetch(...args));
    this.clientId = options.clientId ?? makeClientId();
  }

  init(config: AnalyticsConfig) {
    const id = config.ga4MeasurementId.trim();
    const secret = config.ga4ApiSecret.trim();
    this.endpoint = id && secret
      ? `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(id)}&api_secret=${encodeURIComponent(secret)}`
      : '';
  }

  track(event: string, params: AnalyticsParams = {}) {
    if (!this.endpoint) return;
    const body = {
      client_id: this.clientId,
      events: [{
        name: event,
        params: { ...params, engagement_time_msec: 1, session_id: this.clientId.slice(-10) },
      }],
    };
    try {
      void this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {});
    } catch { /* аналитика не должна ломать игру */ }
  }
}

function makeClientId(): string {
  try {
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c?.randomUUID) return c.randomUUID();
  } catch { /* ignore */ }
  return `${Date.now()}.${Math.floor(Math.random() * 1e9)}`;
}

let current: AnalyticsProvider = new NoopAnalytics();
let enabled = false;
let initialized = false;
const queue: { event: string; params: AnalyticsParams }[] = [];

/** Зарегистрировать провайдера. Провайдер-агностично: любой объект с track(). */
export function setAnalyticsProvider(provider: AnalyticsProvider, config: AnalyticsConfig = ANALYTICS_CONFIG) {
  current = provider;
  enabled = config.enabled;
  try { provider.init?.(config); provider.setEnabled?.(config.enabled); } catch { /* ignore */ }
  initialized = true;
  if (enabled) {
    for (const item of queue.splice(0)) {
      try { provider.track(item.event, item.params); } catch { /* ignore */ }
    }
  } else {
    queue.length = 0;
  }
}

export function configureAnalytics(config: AnalyticsConfig = ANALYTICS_CONFIG) {
  const provider = config.provider === 'native' ? new NativeAnalytics()
    : config.provider === 'ga4' ? new Ga4Analytics()
    : new NoopAnalytics();
  setAnalyticsProvider(provider, config);
}

export function getAnalyticsProvider(): AnalyticsProvider { return current; }

/** Отправить событие. Никогда не бросает исключений. */
export function track(event: string, params: AnalyticsParams = {}) {
  try {
    if (!initialized) configureAnalytics();
    const safe: AnalyticsParams = {};
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) safe[k] = v;
    }
    if (!enabled) return;
    current.track(event, safe);
  } catch { /* ignore */ }
}

/** Для тестов: сбросить провайдера и очередь. */
export function resetAnalyticsForTests() {
  current = new NoopAnalytics();
  enabled = false;
  initialized = false;
  queue.length = 0;
}
