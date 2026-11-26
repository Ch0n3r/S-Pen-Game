import type { SaveData } from './Engine';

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
  { id: 'perk_shield', game: 'sky', title: 'Двойной щит', note: 'держит два удара', price: 200, color: '#8fd6ff', symbol: 'shield' },
  { id: 'sky_magnet', game: 'sky', title: 'Магнит', note: 'кольца берутся издалека', price: 150, color: '#ffd166', symbol: 'magnet' },
  { id: 'sky_cool', game: 'sky', title: 'Турбина', note: 'форсаж греется медленнее', price: 150, color: '#5ad2ff', symbol: 'turbine' },
  { id: 'plane_red', game: 'sky', title: 'Алый', note: 'окраска', price: 60, slot: 'plane', color: '#ff6b6b', symbol: '' },
  { id: 'plane_gold', game: 'sky', title: 'Золотой', note: 'окраска', price: 120, slot: 'plane', color: '#ffd166', symbol: '' },
  // --- Tilt Racer ---
  { id: 'race_time', game: 'race', title: '+10 секунд', note: 'к старту заезда', price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'race_turbo', game: 'race', title: 'Турбо', note: 'быстрее разгон и ход', price: 200, color: '#ff9f43', symbol: 'turbo' },
  { id: 'race_tires', game: 'race', title: 'Слики', note: 'цепче в поворотах и на траве', price: 200, color: '#c9d6ff', symbol: 'tires' },
  { id: 'car_blue', game: 'race', title: 'Синий', note: 'окраска', price: 60, slot: 'car', color: '#4aa8ff', symbol: '' },
  { id: 'car_gold', game: 'race', title: 'Золотой', note: 'окраска', price: 120, slot: 'car', color: '#ffd166', symbol: '' },
  // --- Bird Hunt: оружие ---
  { id: 'gun_double', game: 'hunt', title: 'Двустволка', note: 'залп по стае вблизи · вдали слаба, 2 патрона', price: 150, slot: 'weapon', color: '#ff8a6b', symbol: '❘❘' },
  { id: 'gun_rifle', game: 'hunt', title: 'Снайперка', note: 'любая дальность, шьёт троих · медленная', price: 300, slot: 'weapon', color: '#b388ff', symbol: '➵' },
  { id: 'gun_smg', game: 'hunt', title: 'Автомат', note: 'очередь, 24 патрона · ствол уводит', price: 500, slot: 'weapon', color: '#ff7ab8', symbol: '⋙' },
  { id: 'gun_mini', game: 'hunt', title: 'Миниган', note: 'шквал, лента на 120 · раскрутка, разброс', price: 800, slot: 'weapon', color: '#ffd166', symbol: '' },
  { id: 'hunt_time', game: 'hunt', title: '+10 секунд', note: 'к старту охоты', price: 150, color: '#7dffb0', symbol: 'time' },
  // --- Ink Runes ---
  { id: 'perk_mana', game: 'runes', title: 'Быстрая мана', note: 'восполняется на треть быстрее', price: 150, color: '#6b9cff', symbol: 'mana' },
  { id: 'runes_core', game: 'runes', title: 'Крепкое ядро', note: '130 здоровья вместо 100', price: 200, color: '#ffd166', symbol: 'crystal' },
  { id: 'runes_sage', game: 'runes', title: 'Знаток рун', note: 'комбо открываются раньше', price: 250, color: '#b388ff', symbol: 'book' },
  // --- Marble Maze ---
  { id: 'maze_time', game: 'maze', title: '+10 секунд', note: 'к старту', price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'maze_magnet', game: 'maze', title: 'Магнит', note: 'звёзды берутся через клетку', price: 150, color: '#ffd166', symbol: 'magnet' },
  { id: 'maze_bridge', game: 'maze', title: 'Мостик', note: 'первая яма уровня не роняет', price: 200, color: '#c9a36b', symbol: 'bridge' },
  { id: 'ball_steel', game: 'maze', title: 'Стальной', note: 'облик', price: 80, slot: 'ball', color: '#c3cee2', symbol: '' },
  { id: 'ball_lime', game: 'maze', title: 'Лаймовый', note: 'облик', price: 80, slot: 'ball', color: '#9be564', symbol: '' },
  // --- Neon Blocks ---
  { id: 'blocks_life', game: 'blocks', title: '+1 жизнь', note: 'четыре шара на игру', price: 200, color: '#ff7ab8', symbol: 'heart' },
  { id: 'blocks_wide', game: 'blocks', title: 'Длинная ракетка', note: 'на четверть шире', price: 200, color: '#5ad2ff', symbol: 'paddle' },
  { id: 'blocks_fire', game: 'blocks', title: 'Огненный шар', note: 'прошивает слабые блоки', price: 300, color: '#ff9f43', symbol: 'fireball' },
  // --- Moon Courier ---
  { id: 'lander_life', game: 'lander', title: '+1 модуль', note: 'четыре попытки', price: 200, color: '#c9d6ff', symbol: 'heart' },
  { id: 'lander_tank', game: 'lander', title: 'Большой бак', note: 'топливо уходит медленнее', price: 200, color: '#ffb347', symbol: 'tank' },
  { id: 'lander_legs', game: 'lander', title: 'Мягкие опоры', note: 'прощают жёсткую посадку', price: 250, color: '#7dffb0', symbol: 'legs' },
  // --- Shoal ---
  { id: 'shoal_beam', game: 'shoal', title: 'Яркий маяк', note: 'шире и дальше луч', price: 150, color: '#FFE293', symbol: 'lure' },
  { id: 'shoal_calm', game: 'shoal', title: 'Тихая вода', note: 'слабее сносит течением', price: 200, color: '#A0F2DB', symbol: 'current' },
  { id: 'shoal_time', game: 'shoal', title: '+10 секунд', note: 'к старту прилива', price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'lure_amber', game: 'shoal', title: 'Янтарный маяк', note: 'окраска', price: 80, slot: 'lure', color: '#FFAE73', symbol: '' },
  // --- Echo ---
  { id: 'echo_lens', game: 'echo', title: 'Широкий сонар', note: 'больше радиус линзы', price: 160, color: '#8FD6FF', symbol: 'lens' },
  { id: 'echo_focus', game: 'echo', title: 'Быстрый анализ', note: 'быстрее распознаёт вид', price: 220, color: '#B388FF', symbol: 'sonar' },
  { id: 'echo_time', game: 'echo', title: '+12 секунд', note: 'к экспедиции', price: 150, color: '#7dffb0', symbol: 'time' },
  // --- Inlay ---
  { id: 'inlay_tip', game: 'inlay', title: 'Толстая кисть', note: 'шире допуск на трещине', price: 180, color: '#FFAE73', symbol: 'brush' },
  { id: 'inlay_gold', game: 'inlay', title: 'Сусальное золото', note: 'больше очков и длины шва', price: 220, color: '#FFD166', symbol: 'gold' },
  { id: 'inlay_time', game: 'inlay', title: '+15 секунд', note: 'на реставрацию', price: 150, color: '#7dffb0', symbol: 'time' },
  // --- Regatta ---
  { id: 'regatta_catch', game: 'regatta', title: 'Широкий парус', note: 'больше захват ветра', price: 160, color: '#EBF2EA', symbol: 'sail' },
  { id: 'regatta_keel', game: 'regatta', title: 'Острый киль', note: 'меньше сносит и крепче борт', price: 200, color: '#8FD6FF', symbol: 'rudder' },
  { id: 'regatta_time', game: 'regatta', title: '+10 секунд', note: 'к регате', price: 150, color: '#7dffb0', symbol: 'time' },
  { id: 'boat_crimson', game: 'regatta', title: 'Алый оригами', note: 'окраска', price: 80, slot: 'boat', color: '#FF6B6B', symbol: '' },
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
