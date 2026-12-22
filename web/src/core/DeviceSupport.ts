/**
 * Поддержка air-игр (S Pen + гироскоп).
 *
 * Air-играм нужны и перо, и гироскоп в пере: «наклони перо». У обычных
 * телефонов и планшетов без Bluetooth-пера с гироскопом этого нет, поэтому
 * air-игры на них скрываются, а hover/ink остаются.
 *
 * Модель приходит из Android (SPenNative.deviceModel() → Build.MODEL).
 * Список ниже — по официальной поддержке S Pen Air Actions (Samsung):
 *   - Galaxy Note8 / Note9 (SM-N950, SM-N960)
 *   - Galaxy Note10 / Note10+ / Note10+ 5G (SM-N970, SM-N975, SM-N976)
 *   - Galaxy Note20 / Note20 Ultra (SM-N980, SM-N981, SM-N985, SM-N986)
 *   - Galaxy S22 Ultra / S23 Ultra / S24 Ultra / S25 Ultra
 *     (SM-S908, SM-S918, SM-S928, SM-S938)
 *   - Galaxy Z Fold4 / Fold5 / Fold6 / Fold7
 *     (SM-F936, SM-F946, SM-F956, SM-F966)
 *
 * Планшетные S Pen и S21 Ultra S Pen не входят в список: у них нет
 * гироскопа для air motion. Неизвестная модель (браузер, не Samsung, моста
 * нет) считается неподдерживаемой: список поддерживаемых устройств закрытый,
 * поэтому air-игры показываются только на известных моделях Samsung.
 */
const AIR_MODELS: RegExp[] = [
  /^SM-N950/, /^SM-N960/,
  /^SM-N970/, /^SM-N975/, /^SM-N976/,
  /^SM-N980/, /^SM-N981/, /^SM-N985/, /^SM-N986/,
  /^SM-S908/, /^SM-S918/, /^SM-S928/, /^SM-S938/,
  /^SM-F936/, /^SM-F946/, /^SM-F956/, /^SM-F966/,
];

/** Читает модель устройства: из моста Android, иначе из User-Agent. */
export function deviceModel(): string | null {
  try {
    if (typeof window !== 'undefined') {
      const fromBridge = window.SPenNative?.deviceModel?.();
      if (fromBridge) return String(fromBridge).trim();
      const nav = (window as { navigator?: { userAgent?: string } }).navigator;
      const m = nav?.userAgent?.match(/\bSM-[A-Z0-9]+\b/);
      if (m) return m[0];
    }
  } catch { /* мост недоступен — считаем модель неизвестной */ }
  return null;
}

/** true — air-игры показываем. Только известные модели Samsung из списка;
 *  неизвестная модель (в том числе браузер) считается неподдерживаемой. */
export function supportsAirGames(model: string | null = deviceModel()): boolean {
  if (!model) return false;
  const m = model.trim().toUpperCase();
  if (!m.startsWith('SM-')) return false;
  return AIR_MODELS.some(re => re.test(m));
}
