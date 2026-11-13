import type { SaveData } from './Engine';

export type Slot = 'plane' | 'car' | 'ball';

export interface Item {
  id: string;
  title: string;
  /** Короткая метка: в какой игре работает. */
  tag: string;
  price: number;
  slot?: Slot;       // есть слот — это облик, нет — постоянное усиление
  color?: string;
  symbol?: string;
}

/** Каталог магазина. Усиления действуют всегда, облики надеваются по одному на слот. */
export const ITEMS: Item[] = [
  { id: 'perk_shield', title: 'Двойной щит', tag: 'SKY',             price: 200, symbol: '◈', color: '#8fd6ff' },
  { id: 'perk_time',   title: '+10 секунд',  tag: 'RACER · HUNT · MAZE', price: 150, symbol: '+10', color: '#7dffb0' },
  { id: 'perk_life',   title: '+1 жизнь',    tag: 'BLOCKS · COURIER', price: 200, symbol: '♥', color: '#ff7ab8' },
  { id: 'perk_mana',   title: 'Быстрая мана', tag: 'RUNES',          price: 150, symbol: '✦', color: '#b388ff' },
  { id: 'plane_red',   title: 'Алый',     tag: 'SKY',   price: 60,  slot: 'plane', color: '#ff6b6b' },
  { id: 'plane_gold',  title: 'Золотой',  tag: 'SKY',   price: 120, slot: 'plane', color: '#ffd166' },
  { id: 'car_blue',    title: 'Синий',    tag: 'RACER', price: 60,  slot: 'car',   color: '#4aa8ff' },
  { id: 'car_gold',    title: 'Золотой',  tag: 'RACER', price: 120, slot: 'car',   color: '#ffd166' },
  { id: 'ball_steel',  title: 'Стальной', tag: 'MAZE',  price: 80,  slot: 'ball',  color: '#c3cee2' },
  { id: 'ball_lime',   title: 'Лаймовый', tag: 'MAZE',  price: 80,  slot: 'ball',  color: '#9be564' },
];

/** Цвет надетого облика или запасной, если в слоте ничего нет. */
export function skinColor(save: SaveData, slot: Slot, fallback: string): string {
  const id = save.equip[slot];
  if (!id || !save.owned.includes(id)) return fallback;
  return ITEMS.find(i => i.id === id)?.color ?? fallback;
}
