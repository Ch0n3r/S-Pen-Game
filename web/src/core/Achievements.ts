import { t } from './i18n';
import type { IconId } from './Icons';
import { GAMES, type ArcadeMode } from './ArcadeCatalog';
import { ITEMS } from './Shop';

/** Минимум данных сохранения, нужный для расчёта достижений. */
export interface AchievementSave {
  best: Record<string, number>;
  owned: string[];
  achievements: string[];
}

export type AchievementKey =
  | 'first_score' | 'three_modes' | 'arcade_tour'
  | 'first_delivery' | 'first_buoy' | 'nursery_keeper'
  | 'quiet_current' | 'ink_and_wind' | 'workshop_passport';

export interface AchievementDef {
  key: AchievementKey;
  icon: IconId;
  /** Название и описание — через t(), чтобы переключались вместе с языком. */
  title: string;
  desc: string;
  /** Цель прогресса; 1 — разовое событие. */
  target: number;
  value(save: AchievementSave): number;
}

const PERMANENT_SHOP_BY_ITEM = new Map<string, string>();
for (const { id, game, slot } of ITEMS) {
  if (slot === undefined && GAMES.some((g) => g.id === game)) PERMANENT_SHOP_BY_ITEM.set(id, game);
}

function scoredIds(save: AchievementSave): string[] {
  const out: string[] = [];
  for (const g of GAMES) {
    const s = save.best[g.id];
    if (typeof s === 'number' && Number.isFinite(s) && s > 0) out.push(g.id);
  }
  return out;
}

function modesPlayed(save: AchievementSave): Set<ArcadeMode> {
  const scored = new Set(scoredIds(save));
  const modes = new Set<ArcadeMode>();
  for (const g of GAMES) if (scored.has(g.id)) modes.add(g.mode);
  return modes;
}

function scoreOf(save: AchievementSave, id: string, cap: number): number {
  const v = save.best[id];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, cap) : 0;
}

function pairProgress(save: AchievementSave, a: string, b: string, goal: number): number {
  return Math.round(scoreOf(save, a, goal) + scoreOf(save, b, goal));
}

function hasWorkshopPassport(owned: readonly string[]): boolean {
  let first: string | undefined;
  let second: string | undefined;
  for (const id of owned) {
    const shop = PERMANENT_SHOP_BY_ITEM.get(id);
    if (shop === undefined || shop === first || shop === second) continue;
    if (first === undefined) first = shop;
    else if (second === undefined) second = shop;
    else return true;
  }
  return false;
}

export const ACHIEVEMENTS: readonly AchievementDef[] = [
  {
    key: 'first_score',
    icon: 'gold',
    get title() { return t('Первый штрих'); },
    get desc() { return t('Получи первый результат в любой мини-игре'); },
    target: 1,
    value: (s) => Math.min(1, scoredIds(s).length),
  },
  {
    key: 'three_modes',
    icon: 'brush',
    get title() { return t('Три стихии'); },
    get desc() { return t('Сыграй в воздухе, над экраном и на стекле'); },
    target: 3,
    value: (s) => modesPlayed(s).size,
  },
  {
    key: 'arcade_tour',
    icon: 'rudder',
    get title() { return t('Весь автомат'); },
    get desc() { return t('Получи результат в 11 мини-играх'); },
    target: GAMES.length,
    value: (s) => scoredIds(s).length,
  },
  {
    key: 'first_delivery',
    icon: 'sail',
    get title() { return t('Первая доставка'); },
    get desc() { return t('Посади груз в «Луноставке»'); },
    target: 1,
    value: (s) => (s.best.lander > 0 ? 1 : 0),
  },
  {
    key: 'first_buoy',
    icon: 'beacon',
    get title() { return t('Первый буй'); },
    get desc() { return t('Пройди первую гонку в «Регате»'); },
    target: 1,
    value: (s) => (s.best.regatta > 0 ? 1 : 0),
  },
  {
    key: 'nursery_keeper',
    icon: 'lure',
    get title() { return t('Хранитель стаи'); },
    get desc() { return t('Сыграй в «Косяк»'); },
    target: 1,
    value: (s) => (s.best.shoal > 0 ? 1 : 0),
  },
  {
    key: 'quiet_current',
    icon: 'sonar',
    get title() { return t('Тихое течение'); },
    get desc() { return t('500 очков в «Косяке» и «Эхе»'); },
    target: 1000,
    value: (s) => pairProgress(s, 'shoal', 'echo', 500),
  },
  {
    key: 'ink_and_wind',
    icon: 'gust',
    get title() { return t('Штрих и ветер'); },
    get desc() { return t('1000 очков в «Инкрусте» и «Регате»'); },
    target: 2000,
    value: (s) => pairProgress(s, 'inlay', 'regatta', 1000),
  },
  {
    key: 'workshop_passport',
    icon: 'book',
    get title() { return t('Паспорт мастерской'); },
    get desc() { return t('Купи постоянные улучшения из трёх мастерских'); },
    target: 1,
    value: (s) => (hasWorkshopPassport(s.owned) ? 1 : 0),
  },
];

export interface AchievementProgress {
  def: AchievementDef;
  value: number;
  target: number;
  unlocked: boolean;
}

/** Прогресс всех достижений для экрана-галереи. */
export function achievementProgress(save: AchievementSave): AchievementProgress[] {
  const earned = new Set(save.achievements ?? []);
  return ACHIEVEMENTS.map((def) => {
    const raw = def.value(save);
    const value = Math.max(0, Math.min(def.target, Math.round(raw)));
    return { def, value, target: def.target, unlocked: earned.has(def.key) || value >= def.target };
  });
}

type ToastSink = (def: AchievementDef) => void;
let toastSink: ToastSink | null = null;
export function setAchievementToastSink(sink: ToastSink | null) { toastSink = sink; }

function notifyNative(keys: string[]) {
  try {
    const pg = window.PlayGamesNative;
    if (!pg?.isAvailable() || keys.length === 0) return;
    pg.unlockAchievements(keys.join(','));
  } catch { /* сервис недоступен */ }
}

/**
 * Пересчитать достижения, записать новые в сохранение, отправить в Play Games
 * и показать тост. silent — при старте/синке облака, чтобы не спамить.
 */
export function syncAchievements(save: AchievementSave, silent = false): AchievementDef[] {
  if (!Array.isArray(save.achievements)) save.achievements = [];
  const earned = save.achievements;
  const fresh: AchievementDef[] = [];
  const allDone: string[] = [];
  for (const def of ACHIEVEMENTS) {
    const raw = def.value(save);
    if (raw >= def.target) allDone.push(def.key);
    if (raw >= def.target && !earned.includes(def.key)) {
      earned.push(def.key);
      fresh.push(def);
    }
  }
  // Чистим неизвестные ключи (старые версии/битые данные).
  for (let i = earned.length - 1; i >= 0; i--) {
    if (!ACHIEVEMENTS.some((a) => a.key === earned[i])) earned.splice(i, 1);
  }
  if (allDone.length) notifyNative(allDone);
  if (!silent) for (const def of fresh) toastSink?.(def);
  return fresh;
}
