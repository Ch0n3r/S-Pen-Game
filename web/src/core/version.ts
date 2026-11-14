export const VERSION = '0.9.5';

/**
 * Куда ведёт кнопка «поддержать» на главном экране. Пока пусто — кнопка
 * честно говорит, что ссылки ещё нет. Сюда вписывается страница
 * пожертвований автора (https://…).
 */
export const DONATE_URL = '';

/**
 * Покупка мини-игр за монеты. Механика готова, но выключена: пока false,
 * все игры открыты. Цены — в GAME_PRICES; бесплатные игры там не указаны.
 */
export const UNLOCKS_ENABLED = false;
export const GAME_PRICES: Record<string, number> = {
  hunt: 150, runes: 300, maze: 150, blocks: 200, lander: 300,
};
