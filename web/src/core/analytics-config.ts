/**
 * Конфигурация аналитики. Провайдер-агностично: ключи пока пустые.
 * Впишите ID выбранного провайдера (Firebase Analytics, GA4 Measurement Protocol,
 * AppsFlyer, Amplitude и т. п.) перед релизом или передайте их через нативный мост.
 */
export interface AnalyticsConfig {
  /** Включена ли отправка событий. По умолчанию выключена, пока нет ключей. */
  enabled: boolean;
  /** Имя провайдера: 'console' | 'native' | 'ga4' | 'noop'. */
  provider: string;
  /** GA4 measurement_id, вида G-XXXXXXXXXX. Плейсхолдер. */
  ga4MeasurementId: string;
  /** GA4 api_secret. Плейсхолдер. */
  ga4ApiSecret: string;
  /** Произвольный ключ приложения у другого провайдера. Плейсхолдер. */
  apiKey: string;
}

export const ANALYTICS_CONFIG: AnalyticsConfig = {
  enabled: true,
  provider: 'ga4',
  ga4MeasurementId: 'G-90M8SX9QEJ',
  ga4ApiSecret: 'ZGD15dSsRGaToOdrjdtf1A',
  apiKey: '',
};
