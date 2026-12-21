import type { Renderer } from './Renderer';
import { clamp } from './math';

/**
 * ДИЗАЙН-СИСТЕМА S Pen Arcade.
 *
 * Один источник правды для палитры, типографики, радиусов и общих элементов
 * интерфейса. Визуальный язык — «оптический печатный стол»: глубокий прусский
 * фон, стеклянная бирюза, бумага-калька и медный акцент. Фирменная деталь —
 * световой штрих пера (drawInkUnderline) под заголовками и шкала-линейка
 * (drawScaleTicks), как на измерительном приборе.
 */

export const PALETTE = {
  inkDeep: '#091622',
  ink: '#10283A',
  inkSoft: '#0B1D2B',
  petrol: '#245568',
  raised: '#16384E',
  seaGlass: '#A0F2DB',
  seaGlassDim: '#6FBFAE',
  vellum: '#EBF2EA',
  copper: '#FFAE73',
  copperDeep: '#8C5319',
  gold: '#FFD166',
  coral: '#FF8A8A',
  muted: '#8DB3C2',
  mutedDim: '#5E7E8C',
  hairline: 'rgba(235, 242, 234, 0.12)',
  hairlineStrong: 'rgba(160, 242, 219, 0.42)',
  plate: 'rgba(16, 40, 58, 0.96)',
  plateSoft: 'rgba(16, 40, 58, 0.86)',
  scrim: 'rgba(7, 17, 26, 0.82)',
} as const;

export const FONT_STACK = '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif';

export function font(size: number, weight = 600): string {
  return `${weight} ${size}px ${FONT_STACK}`;
}

/** Типографическая шкала: кегль и насыщенность для каждого уровня. */
export const TYPE = {
  display: { size: 34, weight: 800 },
  title: { size: 16, weight: 800 },
  heading: { size: 14, weight: 800 },
  subtitle: { size: 12.5, weight: 700 },
  body: { size: 12, weight: 600 },
  caption: { size: 10.5, weight: 600 },
  micro: { size: 9.5, weight: 700 },
} as const;

export const RADIUS = { sm: 8, md: 12, lg: 16, xl: 18, pill: 999 } as const;
export const SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 22 } as const;

/** Трассировка скруглённого прямоугольника без ctx.roundRect (старые WebView). */
export function rrPath(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  if (w <= 0 || h <= 0) return;
  const rr = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

/** Угловые приводные метки оптического стола. */
export function drawRegistrationTicks(
  g: CanvasRenderingContext2D,
  x: number, y: number, w: number, h: number,
  len = 8, alpha = 0.36,
) {
  g.save();
  g.strokeStyle = PALETTE.vellum;
  g.globalAlpha = alpha;
  g.lineWidth = 1.25;
  g.beginPath();
  g.moveTo(x + 4, y + 4 + len); g.lineTo(x + 4, y + 4); g.lineTo(x + 4 + len, y + 4);
  g.moveTo(x + w - 4 - len, y + 4); g.lineTo(x + w - 4, y + 4); g.lineTo(x + w - 4, y + 4 + len);
  g.moveTo(x + 4, y + h - 4 - len); g.lineTo(x + 4, y + h - 4); g.lineTo(x + 4 + len, y + h - 4);
  g.moveTo(x + w - 4 - len, y + h - 4); g.lineTo(x + w - 4, y + h - 4); g.lineTo(x + w - 4, y + h - 4 - len);
  g.stroke();
  g.restore();
}

export interface PlateOpts {
  radius?: number;
  fill?: string;
  accent?: string;
  accentAlpha?: number;
  inner?: boolean;
  ticks?: boolean;
  glow?: boolean;
  glowY?: number;
  strokeWidth?: number;
}

/** Карточка-пластина оптического стола: заливка, акцентная рамка, внутренний контур. */
export function drawPlate(
  r: Renderer,
  x: number, y: number, w: number, h: number,
  opts: PlateOpts = {},
) {
  const g = r.ctx;
  const radius = opts.radius ?? RADIUS.xl;
  const accent = opts.accent ?? PALETTE.seaGlass;
  if (opts.glow) {
    r.glow(x + w / 2, y + (opts.glowY ?? Math.min(h * 0.16, 44)), Math.min(w * 0.55, 280), accent, 0.16);
  }
  rrPath(g, x, y, w, h, radius);
  g.fillStyle = opts.fill ?? PALETTE.plate;
  g.fill();
  g.save();
  g.strokeStyle = accent;
  g.globalAlpha = opts.accentAlpha ?? 0.45;
  g.lineWidth = opts.strokeWidth ?? 1.4;
  g.stroke();
  g.restore();
  if (opts.inner !== false) {
    rrPath(g, x + 5, y + 5, w - 10, h - 10, Math.max(4, radius - 4));
    g.strokeStyle = 'rgba(235, 242, 234, 0.10)';
    g.lineWidth = 1;
    g.stroke();
  }
  if (opts.ticks !== false) drawRegistrationTicks(g, x, y, w, h, 8, 0.36);
}

export type ButtonTone = 'primary' | 'secondary' | 'ghost' | 'danger';

export interface ButtonOpts {
  tone?: ButtonTone;
  accent?: string;
  fontSize?: number;
  icon?: (g: CanvasRenderingContext2D, cx: number, cy: number, color: string, size: number) => void;
  glow?: boolean;
  radius?: number;
  disabled?: boolean;
}

/** Единая кнопка: primary / secondary / ghost / danger. */
export function drawButton(
  r: Renderer,
  x: number, y: number, w: number, h: number,
  label: string,
  opts: ButtonOpts = {},
) {
  const g = r.ctx;
  const tone = opts.tone ?? 'primary';
  const accent = opts.accent ?? PALETTE.seaGlass;
  const radius = opts.radius ?? Math.min(h / 2, 14);
  const fs = opts.fontSize ?? clamp(h * 0.3, 10, 14.5);
  const cy = y + h / 2;
  const alpha = opts.disabled ? 0.42 : 1;

  g.save();
  g.globalAlpha *= alpha;

  if (tone === 'primary') {
    if (opts.glow !== false) r.glow(x + w / 2, cy, w * 0.56, accent, 0.2);
    rrPath(g, x, y, w, h, radius);
    g.fillStyle = accent;
    g.fill();
    // Верхний блик и нижняя тень — объём эмалевой клавиши
    g.save();
    g.clip();
    const sheen = g.createLinearGradient(0, y, 0, y + h);
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0.28)');
    sheen.addColorStop(0.45, 'rgba(255, 255, 255, 0.04)');
    sheen.addColorStop(1, 'rgba(0, 0, 0, 0.16)');
    g.fillStyle = sheen;
    g.fillRect(x, y, w, h);
    g.restore();
    rrPath(g, x + 0.5, y + 0.5, w - 1, h - 1, radius);
    g.strokeStyle = 'rgba(235, 242, 234, 0.45)';
    g.lineWidth = 1;
    g.stroke();
  } else if (tone === 'secondary') {
    rrPath(g, x, y, w, h, radius);
    g.fillStyle = 'rgba(36, 85, 104, 0.42)';
    g.fill();
    g.strokeStyle = accent;
    g.globalAlpha *= 0.62;
    g.lineWidth = 1.4;
    g.stroke();
    g.globalAlpha /= 0.62;
  } else if (tone === 'danger') {
    const col = accent === PALETTE.seaGlass ? PALETTE.coral : accent;
    rrPath(g, x, y, w, h, radius);
    g.fillStyle = 'rgba(255, 138, 138, 0.08)';
    g.fill();
    g.strokeStyle = col;
    g.globalAlpha *= 0.7;
    g.lineWidth = 1.4;
    g.stroke();
    g.globalAlpha /= 0.7;
  } else {
    rrPath(g, x, y, w, h, radius);
    g.fillStyle = 'rgba(235, 242, 234, 0.05)';
    g.fill();
    g.strokeStyle = 'rgba(235, 242, 234, 0.22)';
    g.lineWidth = 1;
    g.stroke();
  }

  let textColor: string;
  if (tone === 'primary') textColor = PALETTE.inkDeep;
  else if (tone === 'danger') textColor = accent === PALETTE.seaGlass ? PALETTE.coral : accent;
  else if (tone === 'secondary') textColor = accent;
  else textColor = PALETTE.vellum;

  const iconSize = fs > 0 ? Math.max(10, Math.round(fs * 0.95)) : Math.round(clamp(h * 0.42, 12, 18));
  const hasIcon = !!opts.icon;
  const tw = label && fs > 0 ? r.textWidth(label, fs, tone === 'primary' ? 800 : 700) : 0;
  const groupW = hasIcon ? iconSize + (tw > 0 ? 8 + tw : 0) : tw;
  const startX = x + (w - groupW) / 2;
  if (hasIcon) opts.icon!(g, startX + iconSize / 2, cy, textColor, iconSize);
  if (tw > 0) {
    r.text(
      label,
      hasIcon ? startX + iconSize + 8 : x + w / 2,
      cy + 0.5,
      fs,
      textColor,
      hasIcon ? 'left' : 'center',
      tone === 'primary' ? 800 : 700,
    );
  }

  g.restore();
}

/** Компактная плашка-чип (режим, статус, счётчик). */
export function drawChip(
  r: Renderer,
  x: number, y: number, w: number, h: number,
  label: string,
  opts: { color?: string; fill?: string; fontSize?: number; active?: boolean; stroke?: boolean } = {},
) {
  const g = r.ctx;
  const color = opts.color ?? PALETTE.seaGlass;
  const fs = opts.fontSize ?? clamp(h * 0.52, 8.5, 11.5);
  r.roundRect(x, y, w, h, Math.min(h / 2, 12), opts.fill ?? (opts.active ? 'rgba(160, 242, 219, 0.16)' : 'rgba(36, 85, 104, 0.5)'));
  if (opts.stroke !== false) {
    g.save();
    g.strokeStyle = color;
    g.globalAlpha *= 0.55;
    g.lineWidth = 1;
    g.stroke();
    g.restore();
  }
  r.text(label, x + w / 2, y + h / 2 + 0.5, fs, color, 'center', 700);
}

/** Круглая кнопка закрытия с крестиком. */
export function drawCloseButton(r: Renderer, cx: number, cy: number, rad = 15) {
  const g = r.ctx;
  r.circle(cx, cy, rad, 'rgba(255, 255, 255, 0.08)');
  r.ring(cx, cy, rad, 'rgba(235, 242, 234, 0.22)', 1);
  g.save();
  g.strokeStyle = PALETTE.vellum;
  g.lineWidth = 2.1;
  g.lineCap = 'round';
  const d = rad * 0.4;
  g.beginPath();
  g.moveTo(cx - d, cy - d); g.lineTo(cx + d, cy + d);
  g.moveTo(cx + d, cy - d); g.lineTo(cx - d, cy + d);
  g.stroke();
  g.restore();
}

/** Тумблер с плавным состоянием. */
export function drawToggle(r: Renderer, x: number, cy: number, on: boolean, accent: string = PALETTE.seaGlass) {
  const sw = 50, sh = 26;
  const g = r.ctx;
  r.roundRect(x, cy - sh / 2, sw, sh, sh / 2, on ? accent : 'rgba(255, 255, 255, 0.16)');
  if (on) r.glow(x + sw - sh / 2, cy, 16, accent, 0.35);
  g.save();
  g.strokeStyle = on ? 'rgba(16, 40, 58, 0.35)' : 'rgba(235, 242, 234, 0.18)';
  g.lineWidth = 1;
  g.stroke();
  g.restore();
  r.circle(on ? x + sw - sh / 2 : x + sh / 2, cy, sh / 2 - 3, on ? PALETTE.inkDeep : PALETTE.vellum);
}

/** Дорожка слайдера с ручкой; frac ∈ [0;1]. */
export function drawSlider(
  r: Renderer,
  x: number, cy: number, w: number,
  frac: number, accent: string = PALETTE.seaGlass, active = false,
) {
  const f = clamp(frac, 0, 1);
  r.roundRect(x, cy - 3.5, w, 7, 3.5, 'rgba(255,255,255,0.14)');
  r.roundRect(x, cy - 3.5, Math.max(7, w * f), 7, 3.5, accent);
  if (active) r.glow(x + w * f, cy, 22, accent, 0.7);
  r.circle(x + w * f, cy, active ? 11 : 9, PALETTE.vellum);
  r.ring(x + w * f, cy, active ? 11 : 9, 'rgba(16, 40, 58, 0.35)', 1);
}

/** Затемнение сцены под модальной панелью. */
export function drawScrim(r: Renderer, w: number, h: number, k: number) {
  const g = r.ctx;
  g.save();
  g.globalAlpha = k;
  g.fillStyle = PALETTE.scrim;
  g.fillRect(0, 0, w, h);
  g.restore();
}

/** Шкала прибора: деления с бегущей световой меткой. */
export function drawScaleTicks(
  r: Renderer,
  x: number, y: number, w: number,
  count: number, t: number,
  color: string = PALETTE.seaGlass,
) {
  const g = r.ctx;
  const n = Math.max(2, count);
  g.save();
  g.strokeStyle = color;
  for (let i = 0; i <= n; i++) {
    const px = x + (i / n) * w;
    const long = i % 4 === 0;
    g.globalAlpha = long ? 0.34 : 0.16;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(px, y);
    g.lineTo(px, y + (long ? 7 : 4));
    g.stroke();
  }
  const p = (t * 0.11) % 1;
  const mx = x + p * w;
  r.glow(mx, y + 2, 9, color, 0.55);
  r.circle(mx, y + 2, 1.4, PALETTE.vellum);
  g.restore();
}

/**
 * Фирменный «световой штрих пера»: живая каллиграфическая линия с искрой,
 * бегущей по ней. Тонкий знак авторского стиля под заголовками и в карточках.
 */
export function drawInkUnderline(
  r: Renderer,
  x: number, y: number, w: number,
  t: number,
  color: string = PALETTE.seaGlass,
  alpha = 1,
) {
  if (w <= 8) return;
  const g = r.ctx;
  const n = 26;
  const wave = (fx: number, amp: number) =>
    y + Math.sin(fx * Math.PI * 1.6 + 0.4) * 2.1 * amp * Math.sin(fx * Math.PI);
  g.save();
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (let pass = 0; pass < 2; pass++) {
    g.beginPath();
    for (let i = 0; i <= n; i++) {
      const fx = i / n;
      const px = x + fx * w;
      const py = wave(fx, pass === 0 ? 1 : 0.5);
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.strokeStyle = color;
    g.globalAlpha = alpha * (pass === 0 ? 0.55 : 0.18);
    g.lineWidth = pass === 0 ? 1.8 : 4.2;
    g.stroke();
  }
  const p = (t * 0.32) % 1;
  const sx = x + p * w;
  const sy = wave(p, 1);
  r.glow(sx, sy, 9, color, 0.7 * alpha);
  r.circle(sx, sy, 1.5, PALETTE.vellum);
  r.circle(x + w, y, 1.3, color);
  g.restore();
}

/** Тонкая шкала прогресса. */
export function drawProgressBar(
  r: Renderer,
  x: number, y: number, w: number, h: number,
  frac: number,
  color: string = PALETTE.seaGlass,
  bg: string = 'rgba(255, 255, 255, 0.12)',
) {
  const f = clamp(frac, 0, 1);
  r.roundRect(x, y, w, h, h / 2, bg);
  if (f > 0.005) {
    r.roundRect(x, y, Math.max(h, w * f), h, h / 2, color);
    const g = r.ctx;
    g.save();
    g.globalAlpha = 0.25;
    r.roundRect(x + 1, y + 0.5, Math.max(0, Math.max(h, w * f) - 2), Math.max(1, h * 0.4), h / 4, PALETTE.vellum);
    g.restore();
  }
}

/** Маленький значок-галочка в кружке (выполнено). */
export function drawCheckSeal(r: Renderer, cx: number, cy: number, rad: number, color: string = PALETTE.seaGlass) {
  const g = r.ctx;
  r.glow(cx, cy, rad * 2.1, color, 0.28);
  r.circle(cx, cy, rad, 'rgba(160, 242, 219, 0.16)');
  r.ring(cx, cy, rad, color, 1.4);
  g.save();
  g.strokeStyle = color;
  g.lineWidth = Math.max(1.8, rad * 0.24);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(cx - rad * 0.42, cy + rad * 0.02);
  g.lineTo(cx - rad * 0.1, cy + rad * 0.34);
  g.lineTo(cx + rad * 0.46, cy - rad * 0.32);
  g.stroke();
  g.restore();
}
