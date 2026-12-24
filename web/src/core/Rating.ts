import type { Renderer } from './Renderer';
import { t } from './i18n';
import { PALETTE, TYPE, drawButton, drawInkUnderline, drawPlate, drawScrim } from './Theme';

/**
 * Авто-предложение оценить игру в Google Play.
 *
 * Считаем сессии и время, проведённое в мини-играх; когда набралось
 * достаточно, один раз показываем окно в меню/хабе (никогда — поверх
 * активной игры). За оценку один раз начисляем 200 монет в общий кошелёк.
 */

/** Страница игры в Google Play. applicationId play-флейвора — com.spen.arcade. */
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.spen.arcade';

export const RATING_REWARD_COINS = 200;
/** Порог по числу запусков приложения… */
export const RATING_PROMPT_SESSIONS = 3;
/** …или по суммарному времени игры (10 минут). */
export const RATING_PROMPT_SECONDS = 600;

export interface RatingState {
  coins: number;
  ratingSessions: number;
  ratingPlaySeconds: number;
  ratingPromptShown: boolean;
  ratingRewardGiven: boolean;
}

export interface RatingBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RatingDialogBoxes {
  panel: RatingBox;
  rate: RatingBox;
  later: RatingBox;
}

/** Учесть запуск приложения (вызывается один раз на старте). */
export function noteRatingSession(save: RatingState): void {
  const n = Number.isFinite(save.ratingSessions) ? Math.floor(save.ratingSessions) : 0;
  save.ratingSessions = Math.max(0, n) + 1;
}

/** Учесть время, проведённое в мини-игре (dt в секундах). */
export function addRatingPlayTime(save: RatingState, dt: number): void {
  if (!Number.isFinite(dt) || dt <= 0) return;
  const cur = Number.isFinite(save.ratingPlaySeconds) ? save.ratingPlaySeconds : 0;
  save.ratingPlaySeconds = Math.max(0, cur) + dt;
}

/** Пора ли показать предложение. Один раз: после показа флаг навсегда true. */
export function ratingPromptDue(save: RatingState): boolean {
  if (save.ratingPromptShown) return false;
  return save.ratingSessions >= RATING_PROMPT_SESSIONS
    || save.ratingPlaySeconds >= RATING_PROMPT_SECONDS;
}

/**
 * Кнопка «Оценить»: начислить 200 монет один раз и погасить предложение.
 * true — монеты начислены сейчас; false — награда уже была выдана раньше.
 */
export function claimRatingReward(save: RatingState): boolean {
  if (save.ratingRewardGiven) return false;
  save.ratingRewardGiven = true;
  save.ratingPromptShown = true;
  const coins = Number.isFinite(save.coins) ? save.coins : 0;
  save.coins = coins + RATING_REWARD_COINS;
  return true;
}

/** «Позже»: закрыть предложение; второй раз оно не появится. */
export function dismissRatingPrompt(save: RatingState): void {
  save.ratingPromptShown = true;
}

/** Нарисовать окно авто-предложения в экранных координатах. */
export function drawRatingDialog(
  r: Renderer, w: number, h: number, time = 0,
): RatingDialogBoxes {
  const g = r.ctx;
  drawScrim(r, w, h, 0.84);
  const pw = Math.min(w - 32, 420);
  const ph = Math.min(h - 24, 300);
  const px = (w - pw) / 2;
  const py = (h - ph) / 2;

  g.save();
  drawPlate(r, px, py, pw, ph, {
    radius: 20,
    fill: 'rgba(13, 33, 48, 0.97)',
    accent: PALETTE.copper,
    accentAlpha: 0.46,
    glow: true,
    glowY: 30,
  });

  r.text(t('ПОНРАВИЛАСЬ ИГРА?'), px + pw / 2, py + 34, TYPE.title.size, PALETTE.vellum, 'center', TYPE.title.weight);
  drawInkUnderline(r, px + pw / 2 - Math.min(84, pw * 0.3), py + 48, Math.min(168, pw * 0.6), time, PALETTE.copper, 0.9);

  r.text(t('Поставьте оценку в Google Play'), px + pw / 2, py + 78, 13, PALETTE.vellum, 'center', 600);
  r.text(t('и получите 200 монет'), px + pw / 2, py + 100, 13, PALETTE.copper, 'center', 800);

  r.circle(px + pw / 2 - 22, py + 124, 6.5, PALETTE.copper);
  r.ring(px + pw / 2 - 22, py + 124, 6.5, 'rgba(235, 242, 234, 0.6)', 1.1);
  r.text('+200', px + pw / 2 + 2, py + 124.5, 14, PALETTE.copper, 'left', 800);

  const gap = 10;
  const bh = 42;
  const bw = (pw - 48 - gap) / 2;
  const by = py + ph - bh - 16;
  const later: RatingBox = { x: px + 24, y: by, w: bw, h: bh };
  const rate: RatingBox = { x: px + 24 + bw + gap, y: by, w: bw, h: bh };

  drawButton(r, later.x, later.y, bw, bh, t('ПОЗЖЕ'), {
    tone: 'secondary', accent: PALETTE.seaGlass, fontSize: 11.5, radius: 13,
  });
  drawButton(r, rate.x, rate.y, bw, bh, t('ОЦЕНИТЬ'), {
    tone: 'primary', accent: PALETTE.copper, fontSize: 12, radius: 13,
  });

  g.restore();
  return {
    panel: { x: px, y: py, w: pw, h: ph },
    rate,
    later,
  };
}

/** Попадание точки (в пикселях экрана) в прямоугольник. */
export function ratingHit(box: RatingBox, x: number, y: number, pad = 6): boolean {
  return x >= box.x - pad && x <= box.x + box.w + pad && y >= box.y - pad && y <= box.y + box.h + pad;
}
