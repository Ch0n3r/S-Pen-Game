import type { Renderer } from './Renderer';
import { TAU } from './math';

/** Жест пером — пиктограмма вместо фразы «наклони перо, чтобы…». */
export type Gesture = 'tiltX' | 'tiltY' | 'tilt' | 'moveX' | 'moveY' | 'move' | 'press' | 'hold' | 'draw';

export interface HelpRow { g: Gesture; label: string; }
export interface GameHelp { title: string; color: string; rows: HelpRow[]; }

/** Вся справка по управлению — в одном месте: её показывают и отсчёт, и «?» в меню. */
export const HELP: Record<string, GameHelp> = {
  sky:    { title: 'SKY DRIFTER',  color: '#5ad2ff', rows: [{ g: 'moveY', label: 'нос вверх · вниз' }, { g: 'moveX', label: 'скорость' }, { g: 'hold', label: 'форсаж' }] },
  race:   { title: 'TILT RACER',   color: '#7dffb0', rows: [{ g: 'moveX', label: 'руль' }, { g: 'moveY', label: 'газ · тормоз' }, { g: 'hold', label: 'ручник' }] },
  hunt:   { title: 'BIRD HUNT',    color: '#ffd166', rows: [{ g: 'move', label: 'прицел' }, { g: 'press', label: 'выстрел' }, { g: 'hold', label: 'перезарядка' }] },
  runes:  { title: 'INK RUNES',    color: '#b388ff', rows: [{ g: 'move', label: 'курсор' }, { g: 'draw', label: 'руна' }, { g: 'press', label: 'две руны — комбо' }] },
  maze:   { title: 'MARBLE MAZE',  color: '#ff9f6b', rows: [{ g: 'move', label: 'наклон доски' }, { g: 'hold', label: 'тормоз · ровно' }] },
  blocks: { title: 'NEON BLOCKS',  color: '#ff7ab8', rows: [{ g: 'moveX', label: 'ракетка' }, { g: 'press', label: 'запуск' }, { g: 'hold', label: 'ускорение' }] },
  lander: { title: 'MOON COURIER', color: '#c9d6ff', rows: [{ g: 'moveX', label: 'крен — держится' }, { g: 'hold', label: 'тяга' }] },
};

/**
 * Перо: остриё в начале координат, корпус уходит вверх. Объёмное —
 * с бликом, клипсой и кнопкой: по плоскому прямоугольнику было не понять,
 * что это стилус.
 */
function pen(r: Renderer, x: number, y: number, s: number, angle: number, color: string, lit: number, alpha = 1) {
  const g = r.ctx;
  const w = s * 0.17, L = s;
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  g.globalAlpha *= alpha;
  // корпус
  const body = g.createLinearGradient(-w / 2, 0, w / 2, 0);
  body.addColorStop(0, '#aeb9d6');
  body.addColorStop(0.35, '#ffffff');
  body.addColorStop(1, '#8793b5');
  g.fillStyle = body;
  g.beginPath();
  g.moveTo(-w / 2, -L * 0.2);
  g.lineTo(-w / 2, -L + w / 2);
  g.arc(0, -L + w / 2, w / 2, Math.PI, 0);
  g.lineTo(w / 2, -L * 0.2);
  g.closePath();
  g.fill();
  // конус и остриё
  g.fillStyle = '#56607f';
  g.beginPath(); g.moveTo(-w / 2, -L * 0.2); g.lineTo(w / 2, -L * 0.2); g.lineTo(w * 0.14, -L * 0.04); g.lineTo(-w * 0.14, -L * 0.04); g.closePath(); g.fill();
  g.fillStyle = '#1b2140';
  g.beginPath(); g.moveTo(-w * 0.14, -L * 0.04); g.lineTo(w * 0.14, -L * 0.04); g.lineTo(0, 0); g.closePath(); g.fill();
  // клипса
  g.fillStyle = '#6f7ba0';
  g.fillRect(w * 0.18, -L * 0.96, w * 0.2, L * 0.28);
  // кнопка
  if (lit > 0) r.glow(0, -L * 0.42, s * 0.34 * lit, color, 0.95);
  g.fillStyle = lit > 0 ? color : '#56607f';
  g.beginPath();
  g.moveTo(-w * 0.26, -L * 0.52); g.lineTo(w * 0.26, -L * 0.52); g.lineTo(w * 0.26, -L * 0.33); g.lineTo(-w * 0.26, -L * 0.33);
  g.closePath(); g.fill();
  g.restore();
}

/** Стрелка-«шеврон»: читается лучше тонкой линии с наконечником. */
function chevron(r: Renderer, x: number, y: number, angle: number, size: number, color: string, alpha: number) {
  const g = r.ctx;
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  g.globalAlpha *= alpha;
  g.strokeStyle = color;
  g.lineWidth = Math.max(2, size * 0.3);
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath(); g.moveTo(-size * 0.5, -size * 0.6); g.lineTo(size * 0.3, 0); g.lineTo(-size * 0.5, size * 0.6); g.stroke();
  g.restore();
}

/** Пара шевронов в обе стороны оси; тот, куда сейчас идёт движение, ярче. */
function axis(r: Renderer, x: number, y: number, angle: number, gap: number, size: number, color: string, dir: number) {
  const dx = Math.cos(angle) * gap, dy = Math.sin(angle) * gap;
  chevron(r, x + dx, y + dy, angle, size, color, dir > 0 ? 1 : 0.35);
  chevron(r, x - dx, y - dy, angle + Math.PI, size, color, dir < 0 ? 1 : 0.35);
}

/** Анимированная пиктограмма жеста в квадрате со стороной s и центром (x, y). */
export function drawGesture(r: Renderer, kind: Gesture, x: number, y: number, s: number, color: string, t: number) {
  const g = r.ctx;
  const k = Math.sin(t * 2.6);              // -1..1, плавное туда-обратно
  const dir = Math.cos(t * 2.6);            // знак — куда сейчас движется
  const base = y + s * 0.4;
  const P = s * 0.74;                       // длина пера
  const ch = s * 0.13;
  g.lineCap = 'round';
  switch (kind) {
    case 'tiltX': {
      // перо качается вокруг острия, «призраки» показывают крайние положения
      pen(r, x, base, P, -0.6, color, 0, 0.16);
      pen(r, x, base, P, 0.6, color, 0, 0.16);
      pen(r, x, base, P, k * 0.6, color, 0);
      axis(r, x, y - s * 0.44, 0, s * 0.3, ch, color, dir);
      break;
    }
    case 'tiltY': {
      // вид сбоку: перо — рычаг, нос ходит вверх-вниз
      const th = -Math.PI / 2 + k * 0.5;
      pen(r, x - s * 0.1 - Math.sin(th) * P / 2, y + s * 0.02 + Math.cos(th) * P / 2, P, th, color, 0);
      axis(r, x + s * 0.38, y, Math.PI / 2, s * 0.26, ch, color, dir);
      break;
    }
    case 'tilt': {
      pen(r, x, base, P, Math.sin(t * 2.6) * 0.5, color, 0);
      g.strokeStyle = color; g.lineWidth = Math.max(2, s * 0.045);
      g.beginPath(); g.ellipse(x, base - P * 0.98, s * 0.3, s * 0.1, 0, 0, TAU); g.stroke();
      break;
    }
    case 'moveX': {
      const off = k * s * 0.22;
      // шлейф за пером
      for (let i = 1; i <= 3; i++) pen(r, x + off - dir * i * s * 0.06, base - s * 0.06, P * 0.86, 0.32, color, 0, 0.12 - i * 0.03);
      pen(r, x + off, base - s * 0.06, P * 0.86, 0.32, color, 0);
      axis(r, x, base + s * 0.04, 0, s * 0.3, ch, color, dir);
      break;
    }
    case 'moveY': {
      const off = k * s * 0.16;
      for (let i = 1; i <= 3; i++) pen(r, x - s * 0.12, base - s * 0.1 + off - dir * i * s * 0.05, P * 0.8, 0.32, color, 0, 0.12 - i * 0.03);
      pen(r, x - s * 0.12, base - s * 0.1 + off, P * 0.8, 0.32, color, 0);
      axis(r, x + s * 0.36, y, Math.PI / 2, s * 0.26, ch, color, dir);
      break;
    }
    case 'move': {
      // остриё обводит круг: «веди куда хочешь»
      const cx = x - s * 0.06, cy = y + s * 0.2, rad = s * 0.17;
      g.strokeStyle = color; g.globalAlpha *= 0.35; g.lineWidth = Math.max(1.5, s * 0.035);
      g.setLineDash([s * 0.05, s * 0.07]);
      g.beginPath(); g.arc(cx, cy, rad, 0, TAU); g.stroke();
      g.setLineDash([]); g.globalAlpha /= 0.35;
      const a = t * 2.4;
      const tx = cx + Math.cos(a) * rad, ty = cy + Math.sin(a) * rad;
      r.glow(tx, ty, s * 0.16, color, 0.8);
      pen(r, tx, ty, P * 0.8, 0.32, color, 0);
      break;
    }
    case 'press': {
      const ph = (t * 1.3) % 1;
      const on = ph < 0.4;
      const bx = x - s * 0.05 + Math.sin(0.32) * P * 0.44, by = base - Math.cos(0.32) * P * 0.44;
      // расходящиеся кольца от кнопки
      g.strokeStyle = color; g.lineWidth = Math.max(1.5, s * 0.04);
      for (let i = 0; i < 2; i++) {
        const q = (ph + i * 0.5) % 1;
        g.globalAlpha *= (1 - q) * 0.8;
        g.beginPath(); g.arc(bx, by, s * (0.1 + q * 0.3), 0, TAU); g.stroke();
        g.globalAlpha /= (1 - q) * 0.8 || 1;
      }
      pen(r, x - s * 0.05, base, P, 0.32, color, on ? 1 : 0.0001);
      break;
    }
    case 'hold': {
      const p = Math.min(1, ((t * 0.55) % 1) * 1.25);
      const bx = x - s * 0.05 + Math.sin(0.32) * P * 0.44, by = base - Math.cos(0.32) * P * 0.44;
      pen(r, x - s * 0.05, base, P, 0.32, color, 1);
      g.lineWidth = Math.max(2, s * 0.05);
      g.strokeStyle = 'rgba(255,255,255,0.16)';
      g.beginPath(); g.arc(bx, by, s * 0.2, 0, TAU); g.stroke();
      g.strokeStyle = color;
      g.beginPath(); g.arc(bx, by, s * 0.2, -Math.PI / 2, -Math.PI / 2 + TAU * p); g.stroke();
      break;
    }
    case 'draw': {
      const p = Math.min(1, ((t * 0.5) % 1) * 1.3);
      // руна-галочка: перо ведёт светящийся след
      const pts: [number, number][] = [[-0.34, -0.12], [-0.06, 0.3], [0.3, -0.2]];
      const at = (u: number): [number, number] => {
        const seg = Math.min(1, Math.floor(u * 2)), f = Math.min(1, u * 2 - seg);
        const a = pts[seg], b = pts[seg + 1];
        return [x + (a[0] + (b[0] - a[0]) * f) * s, y + s * 0.08 + (a[1] + (b[1] - a[1]) * f) * s];
      };
      for (const [lw, al] of [[s * 0.16, 0.25], [s * 0.06, 1]] as const) {
        g.strokeStyle = color; g.lineWidth = lw; g.lineJoin = 'round';
        g.globalAlpha *= al;
        g.beginPath();
        for (let i = 0; i <= 16; i++) { const q = at((i / 16) * p); i === 0 ? g.moveTo(q[0], q[1]) : g.lineTo(q[0], q[1]); }
        g.stroke();
        g.globalAlpha /= al;
      }
      const tip = at(p);
      pen(r, tip[0], tip[1], P * 0.66, 0.4, color, 1);
      break;
    }
  }
  g.lineCap = 'butt';
}

/** Ряд «пиктограмма + слово» по центру cx. Возвращает занятую высоту. */
export function drawHelpRow(r: Renderer, help: GameHelp, cx: number, y: number, t: number, cell = 104, icon = 56) {
  const g = r.ctx;
  const n = help.rows.length;
  help.rows.forEach((row, i) => {
    const x = cx + (i - (n - 1) / 2) * cell;
    const h = icon * 1.3;
    const bg = g.createLinearGradient(0, y - h / 2, 0, y + h / 2);
    bg.addColorStop(0, 'rgba(255,255,255,0.10)');
    bg.addColorStop(1, 'rgba(255,255,255,0.03)');
    r.roundRect(x - h / 2, y - h / 2, h, h, 14, 'rgba(0,0,0,0)');
    g.fillStyle = bg; g.fill();
    g.globalAlpha = 0.45; g.strokeStyle = help.color; g.lineWidth = 1.5; g.stroke(); g.globalAlpha = 1;
    g.save();
    g.beginPath(); g.rect(x - h / 2, y - h / 2, h, h); g.clip();
    drawGesture(r, row.g, x, y + icon * 0.06, icon * 1.3, help.color, t + i * 0.9);
    g.restore();
    r.text(row.label, x, y + h / 2 + 14, 12, '#e3ebff', 'center', 600);
  });
  return icon * 1.3 + 28;
}
