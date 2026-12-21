import { t } from './i18n';

export type ArcadeMode = 'air' | 'hover' | 'ink';

export const MODE_LABEL: Record<ArcadeMode, string> = {
  get air() { return t('В воздухе'); },
  get hover() { return t('Над экраном'); },
  get ink() { return t('На стекле'); },
};

export const GAMES: readonly {
  id: string;
  title: string;
  color: string;
  mode: ArcadeMode;
  prompt: string;
  music: string;
}[] = [
  { id: 'sky',     title: 'SKY DRIFTER',     color: '#5ad2ff', mode: 'air',   get prompt() { return t('Наклоняй перо и веди самолёт сквозь каньон'); }, music: 'sky' },
  { id: 'race',    title: 'TILT RACER',      color: '#7dffb0', mode: 'air',   get prompt() { return t('Газ кнопкой и точный крен на виражах'); }, music: 'race' },
  { id: 'hunt',    title: 'BIRD HUNT',       color: '#ffd166', mode: 'air',   get prompt() { return t('Наводи прицел наклоном и стреляй по целям'); }, music: 'hunt' },
  { id: 'runes',   title: 'INK RUNES',       color: '#b388ff', mode: 'air',   get prompt() { return t('Рисуй руны в воздухе и собирай комбо'); }, music: 'runes' },
  { id: 'maze',    title: 'MARBLE MAZE',     color: '#ff9f6b', mode: 'air',   get prompt() { return t('Наклоняй доску и проведи шар к выходу'); }, music: 'maze' },
  { id: 'blocks',  title: 'NEON BLOCKS',     color: '#ff7ab8', mode: 'air',   get prompt() { return t('Отбивай шар ракеткой и круши неон'); }, music: 'blocks' },
  { id: 'lander',  title: 'MOON COURIER',    color: '#c9d6ff', mode: 'air',   get prompt() { return t('Мягкая посадка на тяге и точном крене'); }, music: 'lander' },
  { id: 'shoal',   title: 'LUMINOUS SHOAL', color: '#A0F2DB', mode: 'hover', get prompt() { return t('Веди стайку светящихся рыб в питомник приманкой над экраном'); }, music: 'shoal' },
  { id: 'echo',    title: 'ECHO SONAR',     color: '#9ED8FF', mode: 'hover', get prompt() { return t('Прояви рельеф взмахом над экраном и замри над находкой'); }, music: 'echo' },
  { id: 'inlay',   title: 'KINTSUGI',       color: '#F2C278', mode: 'ink',   get prompt() { return t('Заполняй золотые трещины фарфора по порядку касанием пера'); }, music: 'inlay' },
  { id: 'regatta', title: 'PAPER REGATTA',  color: '#FF9C82', mode: 'ink',   get prompt() { return t('Рисуй порывы ветра по стеклу, направляя кораблик к буйкам'); }, music: 'regatta' },
];

export function modeOf(id: string): ArcadeMode {
  return GAMES.find((g) => g.id === id)?.mode ?? 'air';
}
