/**
 * Конфигурация аналитики. Провайдер-агностично.
 * Провайдер 'ga4' отправляет события напрямую в GA4 Measurement Protocol
 * (реализация Ga4Analytics приходит вместе с веткой release/0.13.0-prep).
 * Ключи ниже — боевые: ресурс S-Pen Arcade, веб-поток «S-Pen Arcade Web».
 */
export interface AnalyticsConfig {
  /** Включена ли отправка событий. */
  enabled: boolean;
  /** Имя провайдера: 'console' | 'native' | 'ga4' | 'noop'. */
  provider: string;
  /** GA4 measurement_id, вида G-XXXXXXXXXX. */
  ga4MeasurementId: string;
  /** GA4 api_secret (Measurement Protocol). */
  ga4ApiSecret: string;
  /** Произвольный ключ приложения у другого провайдера. */
  apiKey: string;
}

export const ANALYTICS_CONFIG: AnalyticsConfig = {
  enabled: true,
  provider: 'ga4',
  ga4MeasurementId: 'G-90M8SX9QEJ',
  ga4ApiSecret: 'ZGD15dSsRGaToOdrjdtf1A',
  apiKey: '',
};
