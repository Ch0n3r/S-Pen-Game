import type { Renderer } from './Renderer';
import { TAU } from './math';

/** Жест пером — пиктограмма вместо фразы «наклони перо, чтобы…». */
export type Gesture = 'tiltX' | 'tiltY' | 'tilt' | 'moveX' | 'moveY' | 'move' | 'press' | 'hold' | 'draw';

export interface HelpRow { g: Gesture; label: string; }
export interface GameHelp { title: string; color: string; rows: HelpRow[]; }

/** Вся справка по управлению — в одном месте: её показывают и отсчёт, и «?» в меню. */
export const HELP: Record<string, GameHelp> = {
  sky:    { title: 'SKY DRIFTER',  color: '#5ad2ff', rows: [{ g: 'tiltY', label: 'высота' }, { g: 'tiltX', label: 'скорость' }, { g: 'hold', label: 'форсаж' }] },
  race:   { title: 'TILT RACER',   color: '#7dffb0', rows: [{ g: 'moveX', label: 'руль' }, { g: 'moveY', label: 'газ · тормоз' }, { g: 'hold', label: 'ручник' }] },
  hunt:   { title: 'BIRD HUNT',    color: '#ffd166', rows: [{ g: 'move', label: 'прицел' }, { g: 'press', label: 'выстрел' }, { g: 'hold', label: 'перезарядка' }] },
  runes:  { title: 'INK RUNES',    color: '#b388ff', rows: [{ g: 'draw', label: 'руна' }, { g: 'move', label: 'курсор' }] },
  maze:   { title: 'MARBLE MAZE',  color: '#ff9f6b', rows: [{ g: 'tilt', label: 'катить' }, { g: 'hold', label: 'тормоз' }] },
  blocks: { title: 'NEON BLOCKS',  color: '#ff7ab8', rows: [{ g: 'moveX', label: 'ракетка' }, { g: 'press', label: 'запуск' }, { g: 'hold', label: 'ускорение' }] },
  lander: { title: 'MOON COURIER', color: '#c9d6ff', rows: [{ g: 'tiltX', label: 'крен' }, { g: 'hold', label: 'тяга' }] },
};

function pen(r: Renderer, x: number, y: number, s: number, angle: number, color: string, glow: number) {
  const g = r.ctx;
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  // корпус пера: остриё внизу, в начале координат
  g.fillStyle = '#e6ecff';
  g.beginPath();
  g.moveTo(0, 0); g.lineTo(-s * 0.09, -s * 0.2); g.lineTo(-s * 0.09, -s * 0.95);
  g.lineTo(s * 0.09, -s * 0.95); g.lineTo(s * 0.09, -s * 0.2);
  g.closePath(); g.fill();
  g.fillStyle = '#20284a';
  g.beginPath(); g.moveTo(0, 0); g.lineTo(-s * 0.045, -s * 0.1); g.lineTo(s * 0.045, -s * 0.1); g.closePath(); g.fill();
  // кнопка
  if (glow > 0) r.glow(s * 0.02, -s * 0.42, s * 0.42 * glow, color, 0.9);
  g.fillStyle = glow > 0 ? color : '#7f8db5';
  g.fillRect(-s * 0.05, -s * 0.52, s * 0.1, s * 0.2);
  g.restore();
}

function arrow(r: Renderer, x0: number, y0: number, x1: number, y1: number, color: string, w: number) {
  const g = r.ctx;
  const a = Math.atan2(y1 - y0, x1 - x0);
  g.strokeStyle = color; g.fillStyle = color; g.lineWidth = w; g.lineCap = 'round';
  g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  g.beginPath();
  g.moveTo(x1 + Math.cos(a) * w * 1.6, y1 + Math.sin(a) * w * 1.6);
  g.lineTo(x1 + Math.cos(a + 2.5) * w * 2.4, y1 + Math.sin(a + 2.5) * w * 2.4);
  g.lineTo(x1 + Math.cos(a - 2.5) * w * 2.4, y1 + Math.sin(a - 2.5) * w * 2.4);
  g.fill();
  g.lineCap = 'butt';
}

/** Анимированная пиктограмма жеста в квадрате со стороной s и центром (x, y). */
export function drawGesture(r: Renderer, kind: Gesture, x: number, y: number, s: number, color: string, t: number) {
  const g = r.ctx;
  const k = Math.sin(t * 3);
  const base = y + s * 0.42;
  const w = Math.max(1.5, s * 0.05);
  switch (kind) {
    case 'tiltX':
      pen(r, x, base, s * 0.8, k * 0.55, color, 0);
      g.strokeStyle = color; g.lineWidth = w;
      g.beginPath(); g.arc(x, base, s * 0.5, -Math.PI / 2 - 0.7, -Math.PI / 2 + 0.7); g.stroke();
      break;
    case 'tiltY':
      // наклон «от себя / на себя» показан как перо, которое укорачивается
      pen(r, x - s * 0.12, base, s * (0.62 + k * 0.18), 0.25, color, 0);
      arrow(r, x + s * 0.3, y, x + s * 0.3, y - s * 0.3, color, w);
      arrow(r, x + s * 0.3, y, x + s * 0.3, y + s * 0.3, color, w);
      break;
    case 'tilt':
      pen(r, x, base, s * 0.75, Math.sin(t * 3) * 0.45, color, 0);
      g.strokeStyle = color; g.lineWidth = w;
      g.beginPath(); g.ellipse(x, base - s * 0.72, s * 0.34, s * 0.12, 0, 0, TAU); g.stroke();
      break;
    case 'moveX':
      pen(r, x + k * s * 0.24, base, s * 0.72, 0.3, color, 0);
      arrow(r, x, y - s * 0.42, x - s * 0.36, y - s * 0.42, color, w);
      arrow(r, x, y - s * 0.42, x + s * 0.36, y - s * 0.42, color, w);
      break;
    case 'moveY':
      pen(r, x - s * 0.14, base - s * 0.1 + k * s * 0.12, s * 0.66, 0.3, color, 0);
      arrow(r, x + s * 0.32, y, x + s * 0.32, y - s * 0.34, color, w);
      arrow(r, x + s * 0.32, y, x + s * 0.32, y + s * 0.34, color, w);
      break;
    case 'move':
      pen(r, x + Math.cos(t * 2.4) * s * 0.14, base - s * 0.08 + Math.sin(t * 2.4) * s * 0.1, s * 0.62, 0.3, color, 0);
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2;
        arrow(r, x + s * 0.3 + Math.cos(a) * s * 0.06, y - s * 0.24 + Math.sin(a) * s * 0.06,
          x + s * 0.3 + Math.cos(a) * s * 0.2, y - s * 0.24 + Math.sin(a) * s * 0.2, color, w * 0.8);
      }
      break;
    case 'press': {
      const on = (t * 1.5) % 1 < 0.35;
      pen(r, x, base, s * 0.8, 0.3, color, on ? 1 : 0);
      break;
    }
    case 'hold': {
      const p = (t * 0.7) % 1;
      pen(r, x - s * 0.1, base, s * 0.8, 0.3, color, 1);
      g.strokeStyle = 'rgba(255,255,255,0.2)'; g.lineWidth = w * 1.2;
      g.beginPath(); g.arc(x + s * 0.3, y - s * 0.2, s * 0.15, 0, TAU); g.stroke();
      g.strokeStyle = color;
      g.beginPath(); g.arc(x + s * 0.3, y - s * 0.2, s * 0.15, -Math.PI / 2, -Math.PI / 2 + TAU * p); g.stroke();
      break;
    }
    case 'draw': {
      const p = (t * 0.6) % 1;
      const px = (u: number) => x - s * 0.36 + u * s * 0.72;
      const py = (u: number) => y + s * 0.2 - Math.abs(Math.sin(u * Math.PI * 1.5)) * s * 0.4;
      g.strokeStyle = color; g.lineWidth = w * 1.3; g.lineCap = 'round'; g.lineJoin = 'round';
      g.beginPath();
      for (let i = 0; i <= 20; i++) {
        const u = (i / 20) * p;
        i === 0 ? g.moveTo(px(u), py(u)) : g.lineTo(px(u), py(u));
      }
      g.stroke();
      g.lineCap = 'butt';
      pen(r, px(p), py(p), s * 0.55, 0.35, color, 1);
      break;
    }
  }
}

/** Ряд «пиктограмма + слово» по центру cx. Возвращает занятую высоту. */
export function drawHelpRow(r: Renderer, help: GameHelp, cx: number, y: number, t: number, cell = 92, icon = 44) {
  const n = help.rows.length;
  help.rows.forEach((row, i) => {
    const x = cx + (i - (n - 1) / 2) * cell;
    r.roundRect(x - icon * 0.62, y - icon * 0.62, icon * 1.24, icon * 1.24, 12, 'rgba(255,255,255,0.06)');
    drawGesture(r, row.g, x, y, icon, help.color, t + i * 0.7);
    r.text(row.label, x, y + icon * 0.62 + 13, 11.5, '#d5e1fb', 'center', 600);
  });
  return icon * 1.24 + 26;
}
