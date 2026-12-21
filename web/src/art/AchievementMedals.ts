import type { Renderer } from '../core/Renderer';
import { PALETTE, rrPath } from '../core/Theme';
import { TAU } from '../core/math';

/**
 * ИКОНКИ ДОСТИЖЕНИЙ — гравированные медали оптического стола.
 *
 * У каждого достижения своя медаль с собственным сюжетом внутри, а не
 * переиспользованный значок усиления. Закрытая медаль выглядит как тёмная
 * заготовка с матовой гравировкой, открытая — как отчеканенная эмаль с
 * морской бирюзой и медным рантом и лёгким бликом.
 */
export const MEDAL_KEYS = [
  'first_score',
  'three_modes',
  'arcade_tour',
  'first_delivery',
  'first_buoy',
  'nursery_keeper',
  'quiet_current',
  'ink_and_wind',
  'workshop_passport',
] as const;

export type MedalKey = (typeof MEDAL_KEYS)[number];

export function hasMedal(key: string): key is MedalKey {
  return (MEDAL_KEYS as readonly string[]).includes(key);
}

export function drawAchievementMedal(
  r: Renderer,
  key: string,
  x: number,
  y: number,
  radius: number,
  unlocked: boolean,
  t = 0,
) {
  if (radius <= 0) return;
  const g = r.ctx;
  const R = radius;
  const rimLight = unlocked ? '#FFD9B4' : '#46687B';
  const rimMid = unlocked ? PALETTE.copper : '#294556';
  const rimDark = unlocked ? PALETTE.copperDeep : '#142734';
  const inkA = unlocked ? '#123447' : '#0E202D';
  const inkB = unlocked ? '#0A1C29' : '#091621';
  const lineCol = unlocked ? PALETTE.seaGlass : '#6C8A99';
  const bright = unlocked ? PALETTE.vellum : '#8BA4B0';

  g.save();

  if (unlocked) r.glow(x, y, R * 2.15, PALETTE.seaGlass, 0.26);

  // ---- Рант медали --------------------------------------------------------
  const rim = g.createLinearGradient(x - R, y - R, x + R, y + R);
  rim.addColorStop(0, rimLight);
  rim.addColorStop(0.42, rimMid);
  rim.addColorStop(1, rimDark);
  g.beginPath();
  g.arc(x, y, R, 0, TAU);
  g.fillStyle = rim;
  g.fill();

  // Насечки по ребру
  g.save();
  g.strokeStyle = unlocked ? 'rgba(92, 46, 14, 0.55)' : 'rgba(4, 12, 18, 0.55)';
  g.lineWidth = Math.max(0.8, R * 0.055);
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * TAU;
    g.beginPath();
    g.moveTo(x + Math.cos(a) * R * 0.87, y + Math.sin(a) * R * 0.87);
    g.lineTo(x + Math.cos(a) * R * 0.995, y + Math.sin(a) * R * 0.995);
    g.stroke();
  }
  g.restore();

  // Тонкий световой кант по верхней дуге
  g.save();
  g.beginPath();
  g.arc(x, y, R * 0.93, Math.PI * 1.05, Math.PI * 1.62);
  g.strokeStyle = unlocked ? 'rgba(255, 245, 228, 0.75)' : 'rgba(180, 210, 225, 0.28)';
  g.lineWidth = Math.max(1, R * 0.06);
  g.lineCap = 'round';
  g.stroke();
  g.restore();

  // ---- Внутренний диск ----------------------------------------------------
  const inner = R * 0.79;
  const disc = g.createRadialGradient(x - R * 0.22, y - R * 0.26, R * 0.08, x, y, inner);
  disc.addColorStop(0, unlocked ? '#1B4A60' : '#16303F');
  disc.addColorStop(0.62, inkA);
  disc.addColorStop(1, inkB);
  g.beginPath();
  g.arc(x, y, inner, 0, TAU);
  g.fillStyle = disc;
  g.fill();
  g.strokeStyle = unlocked ? 'rgba(160, 242, 219, 0.52)' : 'rgba(108, 138, 153, 0.32)';
  g.lineWidth = Math.max(1, R * 0.055);
  g.stroke();

  // Тонкая гравированная окружность внутри
  g.beginPath();
  g.arc(x, y, inner * 0.88, 0, TAU);
  g.strokeStyle = unlocked ? 'rgba(160, 242, 219, 0.16)' : 'rgba(139, 164, 176, 0.12)';
  g.lineWidth = Math.max(0.7, R * 0.035);
  g.stroke();

  // ---- Сюжет медали -------------------------------------------------------
  g.save();
  g.beginPath();
  g.arc(x, y, inner * 0.94, 0, TAU);
  g.clip();
  g.translate(x, y);
  const s = R * 0.48;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  drawPictogram(g, hasMedal(key) ? key : 'first_score', s, lineCol, bright, unlocked);
  g.restore();

  // ---- Блик по эмали (только у открытой) ----------------------------------
  if (unlocked) {
    g.save();
    g.beginPath();
    g.arc(x, y, inner, 0, TAU);
    g.clip();
    const sweep = ((t * 0.16) % 1) * 3 - 1;
    const gx = x + sweep * R * 1.4;
    const sheen = g.createLinearGradient(gx - R * 0.5, y - R, gx + R * 0.5, y + R);
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0)');
    sheen.addColorStop(0.5, 'rgba(235, 242, 234, 0.20)');
    sheen.addColorStop(1, 'rgba(255, 255, 255, 0)');
    g.fillStyle = sheen;
    g.fillRect(x - R, y - R, R * 2, R * 2);
    g.restore();
  }

  // Крошечная искра на верхнем краю открытой медали
  if (unlocked) {
    const tw = 0.55 + 0.45 * Math.sin(t * 2.2 + radius);
    r.glow(x + R * 0.48, y - R * 0.62, R * 0.3, PALETTE.gold, 0.5 * tw);
    r.circle(x + R * 0.48, y - R * 0.62, Math.max(1, R * 0.045), PALETTE.vellum);
  }

  g.restore();
}

function star(g: CanvasRenderingContext2D, cx: number, cy: number, r: number, points = 4, inner = 0.36) {
  g.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const a = (i / (points * 2)) * TAU - Math.PI / 2;
    const rad = i % 2 ? r * inner : r;
    const px = cx + Math.cos(a) * rad;
    const py = cy + Math.sin(a) * rad;
    if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
  }
  g.closePath();
}

function fish(g: CanvasRenderingContext2D, x: number, y: number, s: number, dir: 1 | -1, color: string) {
  g.save();
  g.translate(x, y);
  g.scale(dir, 1);
  g.fillStyle = color;
  g.beginPath();
  g.ellipse(0, 0, s * 0.46, s * 0.24, 0, 0, TAU);
  g.fill();
  g.beginPath();
  g.moveTo(-s * 0.36, 0);
  g.lineTo(-s * 0.78, -s * 0.26);
  g.lineTo(-s * 0.78, s * 0.26);
  g.closePath();
  g.fill();
  g.fillStyle = PALETTE.inkDeep;
  g.globalAlpha = 0.55;
  g.beginPath();
  g.arc(s * 0.24, -s * 0.05, s * 0.055, 0, TAU);
  g.fill();
  g.restore();
}

function drawPictogram(
  g: CanvasRenderingContext2D,
  key: MedalKey,
  s: number,
  color: string,
  bright: string,
  unlocked: boolean,
) {
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = Math.max(1.5, s * 0.15);

  switch (key) {
    case 'first_score': {
      // Первый штрих: росчерк пера и само перо- nib
      g.strokeStyle = color;
      g.lineWidth = Math.max(1.7, s * 0.2);
      g.beginPath();
      g.moveTo(-s * 0.9, s * 0.5);
      g.bezierCurveTo(-s * 0.35, s * 0.8, -s * 0.2, -s * 0.05, s * 0.25, -s * 0.18);
      g.stroke();
      // Перо
      g.save();
      g.rotate(-Math.PI / 4);
      g.beginPath();
      g.moveTo(s * 0.62, 0);
      g.quadraticCurveTo(s * 0.1, -s * 0.42, -s * 0.42, -s * 0.2);
      g.quadraticCurveTo(-s * 0.2, s * 0.16, s * 0.62, 0);
      g.closePath();
      g.fillStyle = bright;
      g.fill();
      g.strokeStyle = color;
      g.lineWidth = Math.max(1.2, s * 0.1);
      g.beginPath();
      g.moveTo(s * 0.62, 0);
      g.lineTo(-s * 0.08, -s * 0.02);
      g.stroke();
      g.restore();
      g.fillStyle = PALETTE.copper;
      star(g, s * 0.3, -s * 0.2, s * 0.2, 4, 0.3);
      g.fill();
      break;
    }
    case 'three_modes': {
      // Три стихии: воздух, над экраном, стекло — три слоя и вертикаль пера
      g.lineWidth = Math.max(1.4, s * 0.13);
      g.beginPath();
      g.ellipse(0, s * 0.52, s * 0.9, s * 0.2, 0, 0, TAU);
      g.stroke();
      g.globalAlpha = 0.75;
      g.beginPath();
      g.ellipse(0, 0, s * 0.62, s * 0.19, 0, 0, TAU);
      g.stroke();
      g.globalAlpha = 0.55;
      g.beginPath();
      g.ellipse(0, -s * 0.5, s * 0.34, s * 0.15, 0, 0, TAU);
      g.stroke();
      g.globalAlpha = 1;
      g.setLineDash([s * 0.12, s * 0.12]);
      g.beginPath();
      g.moveTo(0, -s * 0.32);
      g.lineTo(0, s * 0.3);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = bright;
      g.beginPath();
      g.arc(0, -s * 0.5, s * 0.12, 0, TAU);
      g.fill();
      g.fillStyle = PALETTE.copper;
      g.beginPath();
      g.arc(0, 0, s * 0.1, 0, TAU);
      g.fill();
      g.fillStyle = color;
      g.beginPath();
      g.arc(0, s * 0.52, s * 0.12, 0, TAU);
      g.fill();
      break;
    }
    case 'arcade_tour': {
      // Весь автомат: 11 огней карусели вокруг центральной звезды
      g.globalAlpha = 0.35;
      g.lineWidth = Math.max(1, s * 0.07);
      g.beginPath();
      g.arc(0, 0, s * 0.78, 0, TAU);
      g.stroke();
      g.globalAlpha = 1;
      for (let i = 0; i < 11; i++) {
        const a = (i / 11) * TAU - Math.PI / 2;
        const px = Math.cos(a) * s * 0.78;
        const py = Math.sin(a) * s * 0.78;
        g.fillStyle = i === 0 ? PALETTE.copper : (unlocked ? bright : color);
        g.globalAlpha = i === 0 ? 1 : 0.82;
        g.beginPath();
        g.arc(px, py, i === 0 ? s * 0.13 : s * 0.085, 0, TAU);
        g.fill();
      }
      g.globalAlpha = 1;
      g.fillStyle = bright;
      star(g, 0, 0, s * 0.34, 4, 0.32);
      g.fill();
      g.fillStyle = PALETTE.inkDeep;
      g.beginPath();
      g.arc(0, 0, s * 0.07, 0, TAU);
      g.fill();
      break;
    }
    case 'first_delivery': {
      // Первая доставка: лунный горизонт и посадочный модуль
      g.lineWidth = Math.max(1.5, s * 0.14);
      g.beginPath();
      g.arc(0, s * 1.2, s * 0.95, Math.PI * 1.14, Math.PI * 1.86);
      g.stroke();
      // корпус
      g.beginPath();
      g.moveTo(-s * 0.26, -s * 0.18);
      g.lineTo(s * 0.26, -s * 0.18);
      g.lineTo(s * 0.38, s * 0.34);
      g.lineTo(-s * 0.38, s * 0.34);
      g.closePath();
      g.globalAlpha = 0.85;
      g.fill();
      g.globalAlpha = 1;
      // верхний люк
      g.beginPath();
      g.arc(0, -s * 0.18, s * 0.16, Math.PI, 0);
      g.fill();
      // окно
      g.fillStyle = PALETTE.inkDeep;
      g.beginPath();
      g.arc(0, s * 0.06, s * 0.1, 0, TAU);
      g.fill();
      // опоры
      g.strokeStyle = bright;
      g.lineWidth = Math.max(1.3, s * 0.1);
      g.beginPath();
      g.moveTo(-s * 0.28, s * 0.32); g.lineTo(-s * 0.66, s * 0.74);
      g.moveTo(s * 0.28, s * 0.32); g.lineTo(s * 0.66, s * 0.74);
      g.moveTo(-s * 0.82, s * 0.74); g.lineTo(-s * 0.52, s * 0.74);
      g.moveTo(s * 0.52, s * 0.74); g.lineTo(s * 0.82, s * 0.74);
      g.stroke();
      // звёзды
      g.fillStyle = PALETTE.copper;
      star(g, -s * 0.62, -s * 0.52, s * 0.16, 4, 0.3);
      g.fill();
      g.fillStyle = bright;
      star(g, s * 0.68, -s * 0.42, s * 0.11, 4, 0.3);
      g.fill();
      break;
    }
    case 'first_buoy': {
      // Первый буй: маячок на волне
      g.lineWidth = Math.max(1.4, s * 0.12);
      for (let row = 0; row < 2; row++) {
        const wy = s * (0.58 + row * 0.22);
        g.beginPath();
        for (let i = 0; i <= 8; i++) {
          const px = -s * 0.9 + (i / 8) * s * 1.8;
          const py = wy + Math.sin(i * 1.4 + row) * s * 0.07;
          if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
        }
        g.stroke();
      }
      // корпус буя
      g.beginPath();
      g.moveTo(-s * 0.2, -s * 0.3);
      g.lineTo(s * 0.2, -s * 0.3);
      g.lineTo(s * 0.36, s * 0.36);
      g.lineTo(-s * 0.36, s * 0.36);
      g.closePath();
      g.globalAlpha = 0.85;
      g.fill();
      g.globalAlpha = 1;
      // полоса
      g.strokeStyle = PALETTE.inkDeep;
      g.lineWidth = Math.max(2, s * 0.16);
      g.beginPath();
      g.moveTo(-s * 0.3, s * 0.08);
      g.lineTo(s * 0.3, s * 0.08);
      g.stroke();
      // фонарь
      g.fillStyle = bright;
      g.beginPath();
      g.arc(0, -s * 0.5, s * 0.17, 0, TAU);
      g.fill();
      g.strokeStyle = PALETTE.copper;
      g.lineWidth = Math.max(1.3, s * 0.1);
      g.beginPath();
      g.moveTo(-s * 0.48, -s * 0.66); g.lineTo(-s * 0.66, -s * 0.82);
      g.moveTo(s * 0.48, -s * 0.66); g.lineTo(s * 0.66, -s * 0.82);
      g.stroke();
      break;
    }
    case 'nursery_keeper': {
      // Хранитель стаи: три рыбы вокруг приманки
      g.strokeStyle = color;
      g.lineWidth = Math.max(1.2, s * 0.09);
      g.globalAlpha = 0.4;
      g.beginPath();
      g.arc(0, -s * 0.48, s * 0.22, 0, TAU);
      g.stroke();
      g.globalAlpha = 1;
      g.fillStyle = PALETTE.copper;
      g.beginPath();
      g.arc(0, -s * 0.48, s * 0.1, 0, TAU);
      g.fill();
      g.strokeStyle = PALETTE.copper;
      g.beginPath();
      g.moveTo(0, -s * 0.72); g.lineTo(0, -s * 0.86);
      g.moveTo(-s * 0.2, -s * 0.62); g.lineTo(-s * 0.32, -s * 0.7);
      g.moveTo(s * 0.2, -s * 0.62); g.lineTo(s * 0.32, -s * 0.7);
      g.stroke();
      fish(g, -s * 0.38, s * 0.2, s, 1, bright);
      fish(g, s * 0.42, s * 0.04, s * 0.9, -1, color);
      fish(g, -s * 0.02, s * 0.68, s * 0.85, 1, color);
      break;
    }
    case 'quiet_current': {
      // Тихое течение: эхолот и рыба в лучах
      g.lineWidth = Math.max(1.4, s * 0.12);
      for (const q of [0.46, 0.82]) {
        g.globalAlpha = q === 0.46 ? 0.85 : 0.45;
        g.beginPath();
        g.arc(-s * 0.18, s * 0.62, s * q * 1.35, Math.PI * 1.12, Math.PI * 1.88);
        g.stroke();
      }
      g.globalAlpha = 1;
      fish(g, s * 0.1, -s * 0.1, s * 0.95, 1, bright);
      g.fillStyle = color;
      for (const [dx, dy, q] of [[-0.62, -0.5, 0.08], [-0.42, -0.72, 0.055], [0.72, -0.5, 0.06]]) {
        g.beginPath();
        g.arc(dx * s, dy * s, q * s, 0, TAU);
        g.fill();
      }
      g.strokeStyle = color;
      g.lineWidth = Math.max(1.1, s * 0.08);
      g.beginPath();
      g.moveTo(-s * 0.78, s * 0.62);
      g.lineTo(s * 0.78, s * 0.62);
      g.stroke();
      break;
    }
    case 'ink_and_wind': {
      // Штрих и ветер: порывы с завитками и мазок туши
      g.lineWidth = Math.max(1.5, s * 0.14);
      g.beginPath();
      g.moveTo(-s * 0.86, -s * 0.42);
      g.lineTo(s * 0.18, -s * 0.42);
      g.quadraticCurveTo(s * 0.62, -s * 0.42, s * 0.55, -s * 0.78);
      g.quadraticCurveTo(s * 0.45, -s * 1.02, s * 0.2, -s * 0.86);
      g.moveTo(-s * 0.86, -s * 0.04);
      g.lineTo(s * 0.62, -s * 0.04);
      g.moveTo(-s * 0.62, s * 0.3);
      g.lineTo(s * 0.06, s * 0.3);
      g.quadraticCurveTo(s * 0.44, s * 0.3, s * 0.38, s * 0.68);
      g.quadraticCurveTo(s * 0.28, s * 0.9, s * 0.04, s * 0.76);
      g.stroke();
      // мазок туши
      g.strokeStyle = PALETTE.copper;
      g.lineWidth = Math.max(2.4, s * 0.26);
      g.beginPath();
      g.moveTo(-s * 0.62, s * 0.8);
      g.quadraticCurveTo(s * 0.0, s * 0.56, s * 0.66, s * 0.82);
      g.stroke();
      break;
    }
    case 'workshop_passport': {
      // Паспорт мастерской: книжка с печатью-шестернёй
      g.lineWidth = Math.max(1.4, s * 0.12);
      rrPath(g, -s * 0.58, -s * 0.74, s * 1.16, s * 1.48, s * 0.16);
      g.globalAlpha = 0.25;
      g.fill();
      g.globalAlpha = 1;
      g.stroke();
      g.beginPath();
      g.moveTo(-s * 0.36, -s * 0.72);
      g.lineTo(-s * 0.36, s * 0.72);
      g.stroke();
      // шестерня-печать
      g.strokeStyle = PALETTE.copper;
      g.lineWidth = Math.max(1.4, s * 0.11);
      g.beginPath();
      g.arc(s * 0.08, -s * 0.12, s * 0.27, 0, TAU);
      g.stroke();
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        g.beginPath();
        g.moveTo(s * 0.08 + Math.cos(a) * s * 0.33, -s * 0.12 + Math.sin(a) * s * 0.33);
        g.lineTo(s * 0.08 + Math.cos(a) * s * 0.45, -s * 0.12 + Math.sin(a) * s * 0.45);
        g.stroke();
      }
      g.fillStyle = PALETTE.copper;
      g.beginPath();
      g.arc(s * 0.08, -s * 0.12, s * 0.09, 0, TAU);
      g.fill();
      // строки паспорта
      g.strokeStyle = color;
      g.lineWidth = Math.max(1.2, s * 0.09);
      g.beginPath();
      g.moveTo(-s * 0.06, s * 0.36); g.lineTo(s * 0.44, s * 0.36);
      g.moveTo(-s * 0.06, s * 0.54); g.lineTo(s * 0.28, s * 0.54);
      g.stroke();
      break;
    }
  }
}
