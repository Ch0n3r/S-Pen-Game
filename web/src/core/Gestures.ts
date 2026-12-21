import type { Renderer } from './Renderer';
import { TAU } from './math';
import { GAMES } from './ArcadeCatalog';
import { t as tr, getLang } from './i18n';

/** Жест пером — пиктограмма вместо фразы «наклони перо, чтобы…». */
export type Gesture = 'tiltX' | 'tiltY' | 'tilt' | 'moveX' | 'moveY' | 'move' | 'press' | 'hold' | 'draw' | 'hover' | 'hoverHold' | 'ink' | 'inkFlick';

export interface HelpRow { g: Gesture; label: string; }
export interface GameHelp { title: string; color: string; rows: HelpRow[]; }

/** Вся справка по управлению — в одном месте: её показывают и отсчёт, и «?» в меню. */
const HELP_ROWS: Record<string, { g: Gesture; label: string }[]> = {
  sky:     [{ g: 'moveY', label: 'нос вверх · вниз' }, { g: 'moveX', label: 'скорость' }, { g: 'hold', label: 'форсаж' }],
  race:    [{ g: 'hold', label: 'газ' }, { g: 'moveX', label: 'руль' }, { g: 'moveY', label: 'тормоз · назад' }],
  hunt:    [{ g: 'move', label: 'прицел' }, { g: 'press', label: 'выстрел' }, { g: 'hold', label: 'перезарядка' }],
  runes:   [{ g: 'move', label: 'курсор' }, { g: 'draw', label: 'руна' }, { g: 'press', label: 'две руны — комбо' }],
  maze:    [{ g: 'move', label: 'наклон доски' }, { g: 'hold', label: 'тормоз · ровно' }],
  blocks:  [{ g: 'moveX', label: 'ракетка' }, { g: 'press', label: 'запуск' }, { g: 'hold', label: 'ускорение' }],
  lander:  [{ g: 'moveX', label: 'крен — держится' }, { g: 'hold', label: 'тяга' }],
  shoal:   [{ g: 'hover', label: 'веди стаю над стеклом' }],
  echo:    [{ g: 'hover', label: 'взмах над стеклом' }, { g: 'hoverHold', label: 'замри над находкой' }],
  inlay:   [{ g: 'ink', label: 'веди по трещине' }, { g: 'inkFlick', label: 'соединяй по порядку' }],
  regatta: [{ g: 'ink', label: 'рисуй порывы ветра' }, { g: 'inkFlick', label: 'веди лодку к буйкам' }],
};

/** Вся справка по управлению — в одном месте: её показывают и отсчёт, и «?» в меню. */
const TANDEM_LABEL = 'кнопка — свой двигатель'; // переводится через t() в helpFor
let cacheLang = '';
let cache: Record<string, GameHelp> = {};

function buildHelp(): Record<string, GameHelp> {
  if (cacheLang === currentLangKey() && cache) return cache;
  cacheLang = currentLangKey();
  cache = Object.fromEntries(
    GAMES.map((g) => [g.id, {
      title: g.title,
      color: g.color,
      rows: (HELP_ROWS[g.id] ?? []).map((row) => ({ g: row.g, label: tr(row.label) })),
    }]),
  );
  return cache;
}

/** Меняется при переключении языка — сбрасывает кэш подписей. */
function currentLangKey(): string { return getLang(); }

export function helpFor(id: string, paired: boolean): GameHelp | undefined {
  const help = buildHelp()[id];
  if (!help) return undefined;
  if (paired && id === 'lander') {
    return { ...help, rows: [{ g: 'hold', label: tr(TANDEM_LABEL) }] };
  }
  return help;
}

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
  // Перо держат в руке и НАКЛОНЯЮТ: кисть остаётся на месте, остриё ходит.
  // Поэтому на картинках неподвижна верхняя часть пера (точка-«рука»),
  // а качается остриё.
  const hand = (hx: number, hy: number) => {
    g.fillStyle = 'rgba(255,255,255,0.22)';
    g.beginPath(); g.arc(hx, hy, s * 0.085, 0, TAU); g.fill();
    g.strokeStyle = 'rgba(255,255,255,0.5)'; g.lineWidth = 1.2;
    g.beginPath(); g.arc(hx, hy, s * 0.085, 0, TAU); g.stroke();
  };
  switch (kind) {
    case 'tiltX':
    case 'moveX': {
      // вид спереди: рука вверху, остриё качается влево-вправо
      const px = x, py = y - s * 0.4;
      const swing = (a: number, alpha: number) =>
        pen(r, px + Math.sin(a) * P, py + Math.cos(a) * P, P, -a, color, 0, alpha);
      swing(-0.55, 0.16); swing(0.55, 0.16);
      swing(k * 0.55, 1);
      hand(px, py);
      axis(r, x, y + s * 0.46, 0, s * 0.3, ch, color, dir);
      break;
    }
    case 'tiltY':
    case 'moveY': {
      // вид сбоку: рука слева, остриё ходит вверх-вниз
      const px = x - s * 0.36, py = y;
      const swing = (b: number, alpha: number) =>
        pen(r, px + Math.cos(b) * P, py + Math.sin(b) * P, P, b - Math.PI / 2, color, 0, alpha);
      swing(-0.5, 0.16); swing(0.5, 0.16);
      swing(k * 0.5, 1);
      hand(px, py);
      axis(r, x + s * 0.42, y, Math.PI / 2, s * 0.3, ch, color, dir);
      break;
    }
    case 'tilt':
    case 'move': {
      // рука на месте, остриё описывает круг — наклон в любую сторону
      const px = x, py = y - s * 0.42;
      const a = t * 2.4;
      const tx = px + Math.cos(a) * s * 0.26, ty = py + P * 0.92 + Math.sin(a) * s * 0.09;
      g.strokeStyle = color; g.globalAlpha *= 0.4; g.lineWidth = Math.max(1.5, s * 0.035);
      g.setLineDash([s * 0.05, s * 0.07]);
      g.beginPath(); g.ellipse(px, py + P * 0.92, s * 0.26, s * 0.09, 0, 0, TAU); g.stroke();
      g.setLineDash([]); g.globalAlpha /= 0.4;
      const len = Math.hypot(tx - px, ty - py);
      r.glow(tx, ty, s * 0.15, color, 0.8);
      pen(r, tx, ty, len, -Math.atan2(tx - px, ty - py), color, 0);
      hand(px, py);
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
    case 'hover': {
      const glassY = y + s * 0.28;
      const tipX = x + Math.sin(t * 2.3) * s * 0.18;
      const tipY = glassY - s * 0.16;
      g.strokeStyle = 'rgba(235,242,234,0.45)';
      g.lineWidth = Math.max(1.5, s * 0.035);
      g.beginPath(); g.moveTo(x - s * 0.36, glassY); g.lineTo(x + s * 0.36, glassY); g.stroke();
      const ph = (t * 1.1) % 1;
      for (let i = 0; i < 2; i++) {
        const q = (ph + i * 0.5) % 1;
        g.strokeStyle = color;
        g.lineWidth = Math.max(1.2, s * 0.03);
        g.globalAlpha *= (1 - q) * 0.85;
        g.beginPath();
        g.ellipse(tipX, glassY, s * (0.06 + q * 0.22), s * (0.02 + q * 0.06), 0, 0, TAU);
        g.stroke();
        g.globalAlpha /= (1 - q) * 0.85 || 1;
      }
      r.glow(tipX, glassY, s * 0.16, color, 0.55);
      pen(r, tipX, tipY, P * 0.68, 0.28, color, 0.4);
      break;
    }
    case 'hoverHold': {
      const glassY = y + s * 0.28;
      const tipY = glassY - s * 0.17 + Math.sin(t * 3.2) * s * 0.015;
      const p = Math.min(1, ((t * 0.55) % 1) * 1.25);
      g.strokeStyle = 'rgba(235,242,234,0.45)';
      g.lineWidth = Math.max(1.5, s * 0.035);
      g.beginPath(); g.moveTo(x - s * 0.36, glassY); g.lineTo(x + s * 0.36, glassY); g.stroke();
      g.strokeStyle = color;
      g.lineWidth = Math.max(1.8, s * 0.04);
      g.beginPath();
      g.ellipse(x, glassY, s * 0.2, s * 0.06, 0, -Math.PI / 2, -Math.PI / 2 + TAU * p);
      g.stroke();
      r.glow(x, glassY, s * 0.18, color, 0.7);
      pen(r, x, tipY, P * 0.68, 0.24, color, 0.8);
      break;
    }
    case 'ink': {
      const glassY = y + s * 0.26;
      const p = Math.min(1, ((t * 0.55) % 1) * 1.25);
      const x0 = x - s * 0.28, x1 = x + s * 0.26;
      const tipX = x0 + (x1 - x0) * p;
      g.strokeStyle = 'rgba(235,242,234,0.35)';
      g.lineWidth = Math.max(1.5, s * 0.03);
      g.beginPath(); g.moveTo(x - s * 0.36, glassY); g.lineTo(x + s * 0.36, glassY); g.stroke();
      g.strokeStyle = color;
      g.lineWidth = Math.max(2.5, s * 0.065);
      g.beginPath(); g.moveTo(x0, glassY); g.lineTo(tipX, glassY); g.stroke();
      r.glow(tipX, glassY, s * 0.14, color, 0.85);
      pen(r, tipX, glassY, P * 0.7, 0.32, color, 0.9);
      break;
    }
    case 'inkFlick': {
      const glassY = y + s * 0.26;
      const raw = (t * 0.8) % 1;
      const p = Math.min(1, raw * 1.35);
      const x0 = x - s * 0.28, x1 = x + s * 0.24;
      const tipX = x0 + (x1 - x0) * p;
      const lift = raw > 0.74 ? (raw - 0.74) * s * 0.55 : 0;
      g.strokeStyle = 'rgba(235,242,234,0.35)';
      g.lineWidth = Math.max(1.5, s * 0.03);
      g.beginPath(); g.moveTo(x - s * 0.36, glassY); g.lineTo(x + s * 0.36, glassY); g.stroke();
      g.strokeStyle = color;
      g.lineWidth = Math.max(2.2, s * 0.055);
      g.beginPath();
      g.moveTo(x0, glassY);
      g.quadraticCurveTo((x0 + tipX) * 0.5, glassY - s * 0.06 * p, tipX, glassY - lift * 0.4);
      g.stroke();
      chevron(r, tipX + s * 0.05, glassY - lift * 0.4, 0, s * 0.1, color, 0.9);
      pen(r, tipX, glassY - lift, P * 0.68, 0.36, color, 0.8);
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
