import type { SaveData } from './Engine';
import { t } from './i18n';

/** Слот экипировки: в каждом надето что-то одно (или ничего — стандарт). */
export type Slot = 'plane' | 'car' | 'ball' | 'weapon' | 'lure' | 'boat';

export interface Item {
  id: string;
  /** Сцена мини-игры, в чьём магазине лежит товар. */
  game: string;
  title: string;
  /** Что даёт — два-три слова под названием. */
  note: string;
  price: number;
  slot?: Slot;       // есть слот — вещь надевается; нет — действует всегда
  color: string;
  /** Ключ значка из core/Icons.ts (для вещей без слота). */
  symbol: string;
}

/**
 * Каталог. У каждой мини-игры свой магазин: усиления, которые меняют
 * правила именно этой игры, и облики. Монеты общие.
 */
export const ITEMS: Item[] = [
  // --- Sky Drifter ---
  { id: 'perk_shield', game: 'sky', get title() { return t('Двойной щит'); }, get note() { return t('держит два удара'); }, price: 200, color: '#8fd6ff', symbol: 'shield' },
  { id: 'sky_magnet', game: 'sky', get title() { return t('Магнит'); }, get note() { return t('кольца берутся издалека'); }, price: 150, color: '#ffd166', symbol: 'magnet' },
  { id: 'sky_cool', game: 'sky', get title() { return t('Турбина'); }, get note() { return t('форсаж греется медленнее'); }, price: 150, color: '#5ad2ff', symbol: 'turbine' },
  { id: 'plane_red', game: 'sky', get title() { return t('Алый'); }, get note() { return t('окраска'); }, price: 60, slot: 'plane', color: '#ff6b6b', symbol: '' },
  { id: 'plane_gold', game: 'sky', get title() { return t('Золотой'); }, get note() { return t('окраска'); }, price: 120, slot: 'plane', color: '#ffd166', symbol: '' },
  // --- Tilt Racer ---
  { id: 'race_time', game: 'race', get title() { return t('+10 секунд'); }, get note() { return t('к старту заезда'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'race_turbo', game: 'race', get title() { return t('Турбо'); }, get note() { return t('быстрее разгон и ход'); }, price: 200, color: '#ff9f43', symbol: 'turbo' },
  { id: 'race_tires', game: 'race', get title() { return t('Слики'); }, get note() { return t('цепче в поворотах и на траве'); }, price: 200, color: '#c9d6ff', symbol: 'tires' },
  { id: 'car_blue', game: 'race', get title() { return t('Синий'); }, get note() { return t('окраска'); }, price: 60, slot: 'car', color: '#4aa8ff', symbol: '' },
  { id: 'car_gold', game: 'race', get title() { return t('Золотой'); }, get note() { return t('окраска'); }, price: 120, slot: 'car', color: '#ffd166', symbol: '' },
  // --- Bird Hunt: оружие ---
  { id: 'gun_double', game: 'hunt', get title() { return t('Двустволка'); }, get note() { return t('залп по стае вблизи · вдали слаба, 2 патрона'); }, price: 150, slot: 'weapon', color: '#ff8a6b', symbol: '❘❘' },
  { id: 'gun_rifle', game: 'hunt', get title() { return t('Снайперка'); }, get note() { return t('любая дальность, шьёт троих · медленная'); }, price: 300, slot: 'weapon', color: '#b388ff', symbol: '➵' },
  { id: 'gun_smg', game: 'hunt', get title() { return t('Автомат'); }, get note() { return t('очередь, 24 патрона · ствол уводит'); }, price: 500, slot: 'weapon', color: '#ff7ab8', symbol: '⋙' },
  { id: 'gun_mini', game: 'hunt', get title() { return t('Миниган'); }, get note() { return t('шквал, лента на 120 · раскрутка, разброс'); }, price: 800, slot: 'weapon', color: '#ffd166', symbol: '' },
  { id: 'hunt_time', game: 'hunt', get title() { return t('+10 секунд'); }, get note() { return t('к старту охоты'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  // --- Ink Runes ---
  { id: 'perk_mana', game: 'runes', get title() { return t('Быстрая мана'); }, get note() { return t('восполняется на треть быстрее'); }, price: 150, color: '#6b9cff', symbol: 'mana' },
  { id: 'runes_core', game: 'runes', get title() { return t('Крепкое ядро'); }, get note() { return t('130 здоровья вместо 100'); }, price: 200, color: '#ffd166', symbol: 'crystal' },
  { id: 'runes_sage', game: 'runes', get title() { return t('Знаток рун'); }, get note() { return t('комбо открываются раньше'); }, price: 250, color: '#b388ff', symbol: 'book' },
  // --- Marble Maze ---
  { id: 'maze_time', game: 'maze', get title() { return t('+10 секунд'); }, get note() { return t('к старту'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'maze_magnet', game: 'maze', get title() { return t('Магнит'); }, get note() { return t('звёзды берутся через клетку'); }, price: 150, color: '#ffd166', symbol: 'magnet' },
  { id: 'maze_bridge', game: 'maze', get title() { return t('Мостик'); }, get note() { return t('первая яма уровня не роняет'); }, price: 200, color: '#c9a36b', symbol: 'bridge' },
  { id: 'ball_steel', game: 'maze', get title() { return t('Стальной'); }, get note() { return t('облик'); }, price: 80, slot: 'ball', color: '#c3cee2', symbol: '' },
  { id: 'ball_lime', game: 'maze', get title() { return t('Лаймовый'); }, get note() { return t('облик'); }, price: 80, slot: 'ball', color: '#9be564', symbol: '' },
  // --- Neon Blocks ---
  { id: 'blocks_life', game: 'blocks', get title() { return t('+1 жизнь'); }, get note() { return t('четыре шара на игру'); }, price: 200, color: '#ff7ab8', symbol: 'heart' },
  { id: 'blocks_wide', game: 'blocks', get title() { return t('Длинная ракетка'); }, get note() { return t('на четверть шире'); }, price: 200, color: '#5ad2ff', symbol: 'paddle' },
  { id: 'blocks_fire', game: 'blocks', get title() { return t('Огненный шар'); }, get note() { return t('прошивает слабые блоки'); }, price: 300, color: '#ff9f43', symbol: 'fireball' },
  // --- Moon Courier ---
  { id: 'lander_life', game: 'lander', get title() { return t('+1 модуль'); }, get note() { return t('четыре попытки'); }, price: 200, color: '#c9d6ff', symbol: 'heart' },
  { id: 'lander_tank', game: 'lander', get title() { return t('Большой бак'); }, get note() { return t('топливо уходит медленнее'); }, price: 200, color: '#ffb347', symbol: 'tank' },
  { id: 'lander_legs', game: 'lander', get title() { return t('Мягкие опоры'); }, get note() { return t('прощают жёсткую посадку'); }, price: 250, color: '#7dffb0', symbol: 'legs' },
  // --- Shoal ---
  { id: 'shoal_beam', game: 'shoal', get title() { return t('Яркий маяк'); }, get note() { return t('шире и дальше луч'); }, price: 150, color: '#FFE293', symbol: 'lure' },
  { id: 'shoal_calm', game: 'shoal', get title() { return t('Тихая вода'); }, get note() { return t('слабее сносит течением'); }, price: 200, color: '#A0F2DB', symbol: 'current' },
  { id: 'shoal_time', game: 'shoal', get title() { return t('+10 секунд'); }, get note() { return t('к старту прилива'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'lure_amber', game: 'shoal', get title() { return t('Янтарный маяк'); }, get note() { return t('окраска'); }, price: 80, slot: 'lure', color: '#FFAE73', symbol: '' },
  // --- Echo ---
  { id: 'echo_lens', game: 'echo', get title() { return t('Широкий сонар'); }, get note() { return t('больше радиус линзы'); }, price: 160, color: '#8FD6FF', symbol: 'lens' },
  { id: 'echo_focus', game: 'echo', get title() { return t('Быстрый анализ'); }, get note() { return t('быстрее распознаёт вид'); }, price: 220, color: '#B388FF', symbol: 'sonar' },
  { id: 'echo_time', game: 'echo', get title() { return t('+12 секунд'); }, get note() { return t('к экспедиции'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  // --- Inlay ---
  { id: 'inlay_tip', game: 'inlay', get title() { return t('Толстая кисть'); }, get note() { return t('шире допуск на трещине'); }, price: 180, color: '#FFAE73', symbol: 'brush' },
  { id: 'inlay_gold', game: 'inlay', get title() { return t('Сусальное золото'); }, get note() { return t('больше очков и длины шва'); }, price: 220, color: '#FFD166', symbol: 'gold' },
  { id: 'inlay_time', game: 'inlay', get title() { return t('+15 секунд'); }, get note() { return t('на реставрацию'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  // --- Regatta ---
  { id: 'regatta_catch', game: 'regatta', get title() { return t('Широкий парус'); }, get note() { return t('больше захват ветра'); }, price: 160, color: '#EBF2EA', symbol: 'sail' },
  { id: 'regatta_keel', game: 'regatta', get title() { return t('Острый киль'); }, get note() { return t('меньше сносит и крепче борт'); }, price: 200, color: '#8FD6FF', symbol: 'rudder' },
  { id: 'regatta_time', game: 'regatta', get title() { return t('+10 секунд'); }, get note() { return t('к регате'); }, price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'boat_crimson', game: 'regatta', get title() { return t('Алый оригами'); }, get note() { return t('окраска'); }, price: 80, slot: 'boat', color: '#FF6B6B', symbol: '' },
];

export const itemsOf = (game: string) => ITEMS.filter(i => i.game === game);

/** Куплено ли усиление. */
export const has = (save: SaveData, id: string) => save.owned.includes(id);

/** Что надето в слоте (id) или '' — стандартная вещь. */
export function equipped(save: SaveData, slot: Slot): string {
  const id = save.equip[slot];
  return id && save.owned.includes(id) ? id : '';
}

/** Цвет надетого облика или запасной, если в слоте ничего нет. */
export function skinColor(save: SaveData, slot: Slot, fallback: string): string {
  const id = equipped(save, slot);
  return id ? ITEMS.find(i => i.id === id)?.color ?? fallback : fallback;
}

/** Купить (true — успех) либо, для купленной вещи со слотом, надеть/снять. */
export function buyOrEquip(save: SaveData, it: Item): 'bought' | 'equipped' | 'poor' | 'none' {
  if (!save.owned.includes(it.id)) {
    if (save.coins < it.price) return 'poor';
    save.coins -= it.price;
    save.owned.push(it.id);
    if (it.slot) save.equip[it.slot] = it.id;
    return 'bought';
  }
  if (!it.slot) return 'none';
  if (save.equip[it.slot] === it.id) delete save.equip[it.slot];
  else save.equip[it.slot] = it.id;
  return 'equipped';
}
