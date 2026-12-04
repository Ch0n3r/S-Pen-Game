export type ArcadeMode = 'air' | 'hover' | 'ink';

export const MODE_LABEL: Record<ArcadeMode, string> = {
  air: 'В воздухе',
  hover: 'Над экраном',
  ink: 'На стекле',
};

export const GAMES: readonly {
  id: string;
  title: string;
  color: string;
  mode: ArcadeMode;
  prompt: string;
  music: string;
}[] = [
  { id: 'sky',     title: 'SKY DRIFTER',     color: '#5ad2ff', mode: 'air',   prompt: 'Наклоняй перо и веди самолёт сквозь каньон', music: 'sky' },
  { id: 'race',    title: 'TILT RACER',      color: '#7dffb0', mode: 'air',   prompt: 'Газ кнопкой и точный крен на виражах', music: 'race' },
  { id: 'hunt',    title: 'BIRD HUNT',       color: '#ffd166', mode: 'air',   prompt: 'Наводи прицел наклоном и стреляй по целям', music: 'hunt' },
  { id: 'runes',   title: 'INK RUNES',       color: '#b388ff', mode: 'air',   prompt: 'Рисуй руны в воздухе и собирай комбо', music: 'runes' },
  { id: 'maze',    title: 'MARBLE MAZE',     color: '#ff9f6b', mode: 'air',   prompt: 'Наклоняй доску и проведи шар к выходу', music: 'maze' },
  { id: 'blocks',  title: 'NEON BLOCKS',     color: '#ff7ab8', mode: 'air',   prompt: 'Отбивай шар ракеткой и круши неон', music: 'blocks' },
  { id: 'lander',  title: 'MOON COURIER',    color: '#c9d6ff', mode: 'air',   prompt: 'Мягкая посадка на тяге и точном крене', music: 'lander' },
  { id: 'shoal',   title: 'LUMINOUS SHOAL', color: '#A0F2DB', mode: 'hover', prompt: 'Веди стайку светящихся рыб в питомник приманкой над экраном', music: 'shoal' },
  { id: 'echo',    title: 'ECHO SONAR',     color: '#9ED8FF', mode: 'hover', prompt: 'Прояви рельеф взмахом над экраном и замри над находкой', music: 'echo' },
  { id: 'inlay',   title: 'KINTSUGI',       color: '#F2C278', mode: 'ink',   prompt: 'Заполняй золотые трещины фарфора по порядку касанием пера', music: 'inlay' },
  { id: 'regatta', title: 'PAPER REGATTA',  color: '#FF9C82', mode: 'ink',   prompt: 'Рисуй порывы ветра по стеклу, направляя кораблик к буйкам', music: 'regatta' },
];

export function modeOf(id: string): ArcadeMode {
  return GAMES.find((g) => g.id === id)?.mode ?? 'air';
}
