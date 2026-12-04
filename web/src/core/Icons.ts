import type { Renderer } from './Renderer';
import { TAU } from './math';

/**
 * Значки усилений и улучшений. Каждый рисует сам предмет, а не букву в
 * кружке: по картинке должно быть понятно, что даёт вещь.
 * s — «радиус» значка: рисунок вписан примерно в квадрат 2s×2s.
 */
export type IconId =
  | 'pellets' | 'mag' | 'reload' | 'choke' | 'time' | 'rate' | 'bigshot' | 'coin'
  | 'pierce' | 'slow' | 'crit' | 'explosive' | 'auto' | 'dmg' | 'double' | 'wind'
  | 'shield' | 'magnet' | 'turbine' | 'turbo' | 'tires' | 'heart' | 'paddle'
  | 'fireball' | 'tank' | 'legs' | 'mana' | 'crystal' | 'book' | 'bridge'
  | 'lure' | 'beacon' | 'current' | 'sonar' | 'lens' | 'gold' | 'brush' | 'sail' | 'rudder' | 'gust';

export function drawIcon(r: Renderer, id: IconId, x: number, y: number, s: number, color: string) {
  const g = r.ctx;
  g.save();
  g.translate(x, y);
  g.fillStyle = color; g.strokeStyle = color;
  g.lineWidth = Math.max(1.6, s * 0.14); g.lineCap = 'round'; g.lineJoin = 'round';
  const dot = (dx: number, dy: number, rad: number, c = color) => { g.fillStyle = c; g.beginPath(); g.arc(dx, dy, rad, 0, TAU); g.fill(); };
  const DARK = '#141a36', LIGHT = '#ffffff';
  switch (id) {
    case 'pellets': // россыпь дроби, летящая конусом
      for (const [dx, dy, q] of [[-0.7, 0, 0.2], [-0.2, -0.45, 0.17], [-0.15, 0.4, 0.17], [0.35, -0.7, 0.15], [0.4, 0, 0.16], [0.35, 0.72, 0.15], [0.85, -0.3, 0.13], [0.85, 0.35, 0.13]]) dot(dx * s, dy * s, q * s);
      break;
    case 'mag': { // магазин с патронами
      g.fillStyle = '#3a4468';
      g.beginPath(); g.moveTo(-s * 0.5, -s * 0.9); g.lineTo(s * 0.5, -s * 0.9); g.lineTo(s * 0.7, s * 0.9); g.lineTo(-s * 0.3, s * 0.9); g.closePath(); g.fill();
      for (let i = 0; i < 3; i++) { g.fillStyle = color; g.fillRect(-s * 0.36 + i * s * 0.05, -s * 0.72 + i * s * 0.5, s * 0.72, s * 0.3); }
      break;
    }
    case 'reload': { // круговая стрелка
      g.beginPath(); g.arc(0, 0, s * 0.72, -0.4, Math.PI * 1.45); g.stroke();
      g.beginPath(); g.moveTo(s * 0.98, -s * 0.72); g.lineTo(s * 0.62, -s * 0.2); g.lineTo(s * 0.34, -s * 0.78); g.closePath(); g.fill();
      break;
    }
    case 'choke': // мишень: кучно в центр
      for (const q of [0.92, 0.58]) { g.beginPath(); g.arc(0, 0, s * q, 0, TAU); g.stroke(); }
      dot(0, 0, s * 0.24); dot(s * 0.2, -s * 0.12, s * 0.1, LIGHT); dot(-s * 0.14, s * 0.1, s * 0.1, LIGHT);
      break;
    case 'time': { // секундомер
      g.beginPath(); g.arc(0, s * 0.1, s * 0.78, 0, TAU); g.stroke();
      g.fillRect(-s * 0.16, -s, s * 0.32, s * 0.24);
      g.beginPath(); g.moveTo(0, s * 0.1); g.lineTo(0, -s * 0.42); g.moveTo(0, s * 0.1); g.lineTo(s * 0.34, s * 0.3); g.stroke();
      break;
    }
    case 'rate': // три пули подряд
      for (let i = 0; i < 3; i++) {
        const bx = -s * 0.9 + i * s * 0.62;
        g.fillStyle = color;
        g.beginPath(); g.moveTo(bx, -s * 0.28); g.lineTo(bx + s * 0.36, -s * 0.28); g.lineTo(bx + s * 0.6, 0); g.lineTo(bx + s * 0.36, s * 0.28); g.lineTo(bx, s * 0.28); g.closePath(); g.fill();
      }
      break;
    case 'bigshot': // крупная дробина рядом с мелкой
      dot(-s * 0.2, 0, s * 0.72); dot(-s * 0.42, -s * 0.24, s * 0.2, LIGHT); dot(s * 0.72, s * 0.5, s * 0.24);
      break;
    case 'coin': // монета с ребром и бликом
      dot(0, s * 0.1, s * 0.82, '#b8861e'); dot(0, 0, s * 0.82);
      g.strokeStyle = '#b8861e'; g.beginPath(); g.arc(0, 0, s * 0.52, 0, TAU); g.stroke();
      g.fillStyle = '#b8861e'; g.fillRect(-s * 0.08, -s * 0.34, s * 0.16, s * 0.68);
      break;
    case 'pierce': { // стрела насквозь через две мишени
      for (const dx of [-0.42, 0.34]) { g.strokeStyle = LIGHT; g.globalAlpha = 0.55; g.beginPath(); g.arc(dx * s, 0, s * 0.4, 0, TAU); g.stroke(); g.globalAlpha = 1; }
      g.strokeStyle = color; g.beginPath(); g.moveTo(-s, 0); g.lineTo(s * 0.66, 0); g.stroke();
      g.fillStyle = color; g.beginPath(); g.moveTo(s, 0); g.lineTo(s * 0.5, -s * 0.3); g.lineTo(s * 0.5, s * 0.3); g.closePath(); g.fill();
      break;
    }
    case 'slow': { // спящая птица: месяц и «z»
      g.beginPath(); g.arc(-s * 0.15, 0, s * 0.75, 0.6, TAU - 0.6); g.arc(s * 0.2, 0, s * 0.6, TAU - 0.9, 0.9, true); g.closePath(); g.fill();
      g.strokeStyle = LIGHT; g.lineWidth = Math.max(1.2, s * 0.1);
      g.beginPath(); g.moveTo(s * 0.4, -s * 0.8); g.lineTo(s * 0.86, -s * 0.8); g.lineTo(s * 0.4, -s * 0.36); g.lineTo(s * 0.86, -s * 0.36); g.stroke();
      break;
    }
    case 'crit': { // прицел с яркой точкой в центре
      g.beginPath(); g.arc(0, 0, s * 0.7, 0, TAU); g.stroke();
      for (let i = 0; i < 4; i++) { const a = i * Math.PI / 2; g.beginPath(); g.moveTo(Math.cos(a) * s * 0.45, Math.sin(a) * s * 0.45); g.lineTo(Math.cos(a) * s, Math.sin(a) * s); g.stroke(); }
      dot(0, 0, s * 0.2, LIGHT);
      break;
    }
    case 'explosive': { // взрыв-звезда
      g.beginPath();
      for (let i = 0; i < 16; i++) { const a = (i / 16) * TAU; const q = i % 2 ? 0.5 : 1; g.lineTo(Math.cos(a) * s * q, Math.sin(a) * s * q); }
      g.closePath(); g.fill();
      dot(0, 0, s * 0.3, '#fff3c4');
      break;
    }
    case 'auto': { // лента патронов
      g.strokeStyle = '#3a4468'; g.beginPath(); g.moveTo(-s, s * 0.5); g.quadraticCurveTo(0, -s * 0.2, s, s * 0.3); g.stroke();
      for (let i = 0; i < 5; i++) {
        const u = i / 4, bx = -s * 0.86 + u * s * 1.72, by = s * 0.42 - Math.sin(u * Math.PI) * s * 0.5;
        g.fillStyle = color; g.fillRect(bx - s * 0.1, by - s * 0.5, s * 0.2, s * 0.56);
        dot(bx, by - s * 0.5, s * 0.1);
      }
      break;
    }
    case 'dmg': { // тяжёлая пуля
      g.beginPath(); g.moveTo(-s * 0.36, s * 0.9); g.lineTo(-s * 0.36, -s * 0.2); g.quadraticCurveTo(-s * 0.3, -s * 0.9, 0, -s); g.quadraticCurveTo(s * 0.3, -s * 0.9, s * 0.36, -s * 0.2); g.lineTo(s * 0.36, s * 0.9); g.closePath(); g.fill();
      g.fillStyle = DARK; g.fillRect(-s * 0.36, s * 0.2, s * 0.72, s * 0.14);
      break;
    }
    case 'double': // две звезды
      for (const [dx, dy, q] of [[-0.35, 0.15, 0.62], [0.45, -0.3, 0.46]]) {
        g.fillStyle = color; g.beginPath();
        for (let i = 0; i < 10; i++) { const a = (i / 10) * TAU - Math.PI / 2; const rad = s * q * (i % 2 ? 0.45 : 1); g.lineTo(dx * s + Math.cos(a) * rad, dy * s + Math.sin(a) * rad); }
        g.closePath(); g.fill();
      }
      break;
    case 'wind': { // сердце с плюсом — второе дыхание
      g.beginPath(); g.moveTo(0, s * 0.9);
      g.bezierCurveTo(-s * 1.4, -s * 0.1, -s * 0.7, -s * 1.15, 0, -s * 0.4);
      g.bezierCurveTo(s * 0.7, -s * 1.15, s * 1.4, -s * 0.1, 0, s * 0.9); g.fill();
      g.fillStyle = LIGHT; g.fillRect(-s * 0.1, -s * 0.3, s * 0.2, s * 0.62); g.fillRect(-s * 0.31, -s * 0.09, s * 0.62, s * 0.2);
      break;
    }
    case 'shield': { // щит с полосой
      g.beginPath(); g.moveTo(0, -s); g.lineTo(s * 0.8, -s * 0.6); g.lineTo(s * 0.7, s * 0.2); g.quadraticCurveTo(s * 0.4, s * 0.8, 0, s); g.quadraticCurveTo(-s * 0.4, s * 0.8, -s * 0.7, s * 0.2); g.lineTo(-s * 0.8, -s * 0.6); g.closePath(); g.fill();
      g.fillStyle = LIGHT; g.globalAlpha = 0.5;
      g.beginPath(); g.moveTo(0, -s * 0.74); g.lineTo(0, s * 0.72); g.quadraticCurveTo(-s * 0.3, s * 0.56, -s * 0.5, s * 0.14); g.lineTo(-s * 0.58, -s * 0.46); g.closePath(); g.fill();
      g.globalAlpha = 1;
      break;
    }
    case 'magnet': { // подкова с красно-белыми концами
      g.lineWidth = s * 0.42; g.lineCap = 'butt';
      g.beginPath(); g.arc(0, -s * 0.1, s * 0.56, Math.PI, 0); g.stroke();
      g.beginPath(); g.moveTo(-s * 0.56, -s * 0.1); g.lineTo(-s * 0.56, s * 0.5); g.moveTo(s * 0.56, -s * 0.1); g.lineTo(s * 0.56, s * 0.5); g.stroke();
      g.fillStyle = LIGHT; g.fillRect(-s * 0.77, s * 0.5, s * 0.42, s * 0.34); g.fillRect(s * 0.35, s * 0.5, s * 0.42, s * 0.34);
      break;
    }
    case 'turbine': { // вентилятор турбины
      g.beginPath(); g.arc(0, 0, s * 0.95, 0, TAU); g.stroke();
      for (let i = 0; i < 5; i++) { const a = (i / 5) * TAU; g.beginPath(); g.moveTo(0, 0); g.quadraticCurveTo(Math.cos(a + 0.5) * s * 0.6, Math.sin(a + 0.5) * s * 0.6, Math.cos(a) * s * 0.8, Math.sin(a) * s * 0.8); g.lineTo(0, 0); g.fill(); }
      dot(0, 0, s * 0.18, DARK);
      break;
    }
    case 'turbo': { // спидометр со стрелкой в красной зоне
      g.beginPath(); g.arc(0, s * 0.3, s * 0.9, Math.PI, 0); g.stroke();
      g.strokeStyle = '#ff5a5a'; g.beginPath(); g.arc(0, s * 0.3, s * 0.9, -0.7, 0); g.stroke();
      g.strokeStyle = LIGHT; g.beginPath(); g.moveTo(0, s * 0.3); g.lineTo(s * 0.55, -s * 0.3); g.stroke();
      dot(0, s * 0.3, s * 0.16, LIGHT);
      break;
    }
    case 'tires': { // колесо с протектором
      g.lineWidth = s * 0.34; g.strokeStyle = '#20263f';
      g.beginPath(); g.arc(0, 0, s * 0.74, 0, TAU); g.stroke();
      g.strokeStyle = color; g.lineWidth = Math.max(1.4, s * 0.1);
      for (let i = 0; i < 10; i++) { const a = (i / 10) * TAU; g.beginPath(); g.moveTo(Math.cos(a) * s * 0.6, Math.sin(a) * s * 0.6); g.lineTo(Math.cos(a + 0.2) * s * 0.9, Math.sin(a + 0.2) * s * 0.9); g.stroke(); }
      dot(0, 0, s * 0.3);
      break;
    }
    case 'heart':
      g.beginPath(); g.moveTo(0, s * 0.9);
      g.bezierCurveTo(-s * 1.4, -s * 0.1, -s * 0.7, -s * 1.15, 0, -s * 0.4);
      g.bezierCurveTo(s * 0.7, -s * 1.15, s * 1.4, -s * 0.1, 0, s * 0.9); g.fill();
      dot(-s * 0.36, -s * 0.36, s * 0.14, LIGHT);
      break;
    case 'paddle': { // длинная ракетка со стрелками в стороны
      g.fillRect(-s * 0.7, -s * 0.16, s * 1.4, s * 0.32);
      g.fillStyle = LIGHT;
      g.beginPath(); g.moveTo(-s, 0); g.lineTo(-s * 0.74, -s * 0.36); g.lineTo(-s * 0.74, s * 0.36); g.fill();
      g.beginPath(); g.moveTo(s, 0); g.lineTo(s * 0.74, -s * 0.36); g.lineTo(s * 0.74, s * 0.36); g.fill();
      dot(0, -s * 0.6, s * 0.18, LIGHT);
      break;
    }
    case 'fireball': { // шар в языках пламени
      g.beginPath(); g.moveTo(-s * 0.6, s * 0.5); g.quadraticCurveTo(-s, -s * 0.2, -s * 0.36, -s * 0.5); g.quadraticCurveTo(-s * 0.3, -s, s * 0.1, -s * 0.94);
      g.quadraticCurveTo(0, -s * 0.5, s * 0.4, -s * 0.5); g.quadraticCurveTo(s, -s * 0.1, s * 0.6, s * 0.5); g.quadraticCurveTo(0, s, -s * 0.6, s * 0.5); g.fill();
      dot(0, s * 0.2, s * 0.4, '#fff3c4');
      break;
    }
    case 'tank': { // канистра
      g.beginPath(); g.moveTo(-s * 0.6, -s * 0.5); g.lineTo(s * 0.2, -s * 0.5); g.lineTo(s * 0.6, -s * 0.1); g.lineTo(s * 0.6, s * 0.9); g.lineTo(-s * 0.6, s * 0.9); g.closePath(); g.fill();
      g.fillRect(-s * 0.4, -s * 0.9, s * 0.44, s * 0.3);
      g.strokeStyle = DARK; g.beginPath(); g.moveTo(-s * 0.34, s * 0.1); g.lineTo(s * 0.34, s * 0.66); g.moveTo(s * 0.34, s * 0.1); g.lineTo(-s * 0.34, s * 0.66); g.stroke();
      break;
    }
    case 'legs': { // опоры модуля с амортизаторами
      g.fillRect(-s * 0.4, -s * 0.9, s * 0.8, s * 0.56);
      g.beginPath(); g.moveTo(-s * 0.3, -s * 0.34); g.lineTo(-s * 0.8, s * 0.7); g.moveTo(s * 0.3, -s * 0.34); g.lineTo(s * 0.8, s * 0.7);
      g.moveTo(-s, s * 0.7); g.lineTo(-s * 0.56, s * 0.7); g.moveTo(s, s * 0.7); g.lineTo(s * 0.56, s * 0.7); g.stroke();
      g.strokeStyle = LIGHT; g.lineWidth = Math.max(1.2, s * 0.08);
      for (const sx of [-1, 1]) { g.beginPath(); for (let i = 0; i < 4; i++) g.lineTo(sx * s * (0.42 + i * 0.09) + (i % 2 ? s * 0.1 : -s * 0.1), -s * 0.1 + i * s * 0.2); g.stroke(); }
      break;
    }
    case 'mana': { // капля маны с искрой
      g.beginPath(); g.moveTo(0, -s); g.quadraticCurveTo(s * 0.9, s * 0.1, 0, s * 0.95); g.quadraticCurveTo(-s * 0.9, s * 0.1, 0, -s); g.fill();
      dot(-s * 0.2, s * 0.2, s * 0.16, LIGHT);
      break;
    }
    case 'crystal': { // гранёный кристалл ядра
      g.beginPath(); g.moveTo(0, -s); g.lineTo(s * 0.62, -s * 0.1); g.lineTo(0, s); g.lineTo(-s * 0.62, -s * 0.1); g.closePath(); g.fill();
      g.fillStyle = LIGHT; g.globalAlpha = 0.5;
      g.beginPath(); g.moveTo(0, -s); g.lineTo(s * 0.14, -s * 0.1); g.lineTo(-s * 0.62, -s * 0.1); g.closePath(); g.fill();
      g.globalAlpha = 1;
      break;
    }
    case 'book': { // раскрытая книга рун
      g.beginPath(); g.moveTo(0, -s * 0.5); g.quadraticCurveTo(-s * 0.5, -s * 0.8, -s, -s * 0.5); g.lineTo(-s, s * 0.6); g.quadraticCurveTo(-s * 0.5, s * 0.3, 0, s * 0.6);
      g.quadraticCurveTo(s * 0.5, s * 0.3, s, s * 0.6); g.lineTo(s, -s * 0.5); g.quadraticCurveTo(s * 0.5, -s * 0.8, 0, -s * 0.5); g.fill();
      g.strokeStyle = DARK; g.lineWidth = Math.max(1.2, s * 0.09);
      g.beginPath(); g.moveTo(0, -s * 0.5); g.lineTo(0, s * 0.6);
      g.moveTo(-s * 0.7, -s * 0.2); g.lineTo(-s * 0.45, s * 0.15); g.lineTo(-s * 0.25, -s * 0.2);
      g.moveTo(s * 0.25, -s * 0.2); g.lineTo(s * 0.7, -s * 0.2); g.lineTo(s * 0.25, s * 0.15); g.lineTo(s * 0.7, s * 0.15); g.stroke();
      break;
    }
    case 'bridge': { // дощатый мостик над ямой
      dot(0, s * 0.3, s * 0.62, DARK);
      for (let i = 0; i < 4; i++) { g.fillStyle = color; g.fillRect(-s * 0.95 + i * s * 0.49, -s * 0.2, s * 0.42, s * 0.5); }
      g.strokeStyle = LIGHT; g.lineWidth = Math.max(1.2, s * 0.08);
      g.beginPath(); g.moveTo(-s, -s * 0.36); g.lineTo(s, -s * 0.36); g.stroke();
      break;
    }
    case 'lure': { // световая приманка над водной рябью
      g.beginPath(); g.ellipse(0, s * 0.61, s * 0.88, s * 0.22, 0, 0, TAU); g.stroke();
      g.beginPath(); g.moveTo(0, -s * 0.94);
      g.quadraticCurveTo(s * 0.06, -s * 0.51, s * 0.52, -s * 0.42);
      g.quadraticCurveTo(s * 0.06, -s * 0.33, 0, s * 0.16);
      g.quadraticCurveTo(-s * 0.06, -s * 0.33, -s * 0.52, -s * 0.42);
      g.quadraticCurveTo(-s * 0.06, -s * 0.51, 0, -s * 0.94);
      g.closePath(); g.fill();
      dot(0, -s * 0.42, s * 0.12, LIGHT);
      break;
    }
    case 'beacon': { // маяк с расходящимися лучами
      g.beginPath(); g.moveTo(0, -s * 0.95); g.lineTo(s * 0.44, -s * 0.57); g.lineTo(-s * 0.44, -s * 0.57); g.closePath(); g.fill();
      g.beginPath(); g.moveTo(-s * 0.24, -s * 0.14); g.lineTo(s * 0.24, -s * 0.14);
      g.lineTo(s * 0.45, s * 0.84); g.lineTo(-s * 0.45, s * 0.84); g.closePath(); g.fill();
      g.fillStyle = LIGHT; g.fillRect(-s * 0.18, -s * 0.49, s * 0.36, s * 0.25);
      g.beginPath(); g.moveTo(-s * 0.48, -s * 0.36); g.lineTo(-s * 0.91, -s * 0.53);
      g.moveTo(s * 0.48, -s * 0.36); g.lineTo(s * 0.91, -s * 0.53); g.stroke();
      break;
    }
    case 'current': { // пара водных потоков со стрелкой
      g.beginPath();
      g.moveTo(-s * 0.9, -s * 0.29); g.bezierCurveTo(-s * 0.37, -s * 0.91, s * 0.19, s * 0.08, s * 0.77, -s * 0.46);
      g.moveTo(s * 0.42, -s * 0.49); g.lineTo(s * 0.77, -s * 0.46); g.lineTo(s * 0.71, -s * 0.11);
      g.moveTo(-s * 0.9, s * 0.38); g.bezierCurveTo(-s * 0.37, -s * 0.24, s * 0.19, s * 0.75, s * 0.77, s * 0.21);
      g.stroke();
      break;
    }
    case 'sonar': { // развёртка со светящейся отметкой
      for (const q of [0.41, 0.87]) { g.beginPath(); g.arc(0, 0, s * q, 0, TAU); g.stroke(); }
      g.beginPath(); g.moveTo(0, 0); g.lineTo(s * 0.63, -s * 0.6); g.stroke();
      dot(-s * 0.52, -s * 0.37, s * 0.14, LIGHT);
      break;
    }
    case 'lens': { // лупа с бликом на стекле
      g.beginPath(); g.arc(-s * 0.22, -s * 0.22, s * 0.57, 0, TAU); g.stroke();
      g.strokeStyle = LIGHT;
      g.beginPath(); g.arc(-s * 0.22, -s * 0.22, s * 0.32, Math.PI * 1.06, Math.PI * 1.48); g.stroke();
      g.strokeStyle = color; g.lineWidth = Math.max(1.6, s * 0.29);
      g.beginPath(); g.moveTo(s * 0.22, s * 0.22); g.lineTo(s * 0.76, s * 0.76); g.stroke();
      break;
    }
    case 'gold': { // золотой слиток с освещённой гранью
      g.beginPath(); g.moveTo(-s * 0.94, s * 0.12); g.lineTo(-s * 0.45, -s * 0.54);
      g.lineTo(s * 0.52, -s * 0.54); g.lineTo(s * 0.94, s * 0.12);
      g.lineTo(s * 0.82, s * 0.54); g.lineTo(-s * 0.82, s * 0.54); g.closePath(); g.fill();
      g.strokeStyle = DARK;
      g.beginPath(); g.moveTo(-s * 0.84, s * 0.12); g.lineTo(s * 0.84, s * 0.12); g.stroke();
      g.strokeStyle = LIGHT;
      g.beginPath(); g.moveTo(-s * 0.31, -s * 0.29); g.lineTo(s * 0.25, -s * 0.29); g.stroke();
      break;
    }
    case 'brush': { // кисть с обоймой и острым ворсом
      g.rotate(Math.PI / 4);
      g.lineWidth = Math.max(1.6, s * 0.25);
      g.beginPath(); g.moveTo(0, -s * 0.93); g.lineTo(0, -s * 0.14); g.stroke();
      g.beginPath(); g.moveTo(-s * 0.29, s * 0.1); g.lineTo(s * 0.29, s * 0.1);
      g.quadraticCurveTo(s * 0.47, s * 0.65, -s * 0.26, s); g.quadraticCurveTo(-s * 0.12, s * 0.66, -s * 0.3, s * 0.49);
      g.quadraticCurveTo(-s * 0.44, s * 0.29, -s * 0.29, s * 0.1); g.fill();
      g.fillStyle = LIGHT; g.fillRect(-s * 0.31, -s * 0.19, s * 0.62, s * 0.29);
      break;
    }
    case 'sail': { // над корпусом два паруса
      g.beginPath(); g.moveTo(-s * 0.04, -s * 0.95); g.lineTo(-s * 0.04, s * 0.24); g.lineTo(-s * 0.82, s * 0.24); g.closePath(); g.fill();
      g.fillStyle = LIGHT;
      g.beginPath(); g.moveTo(s * 0.15, -s * 0.56); g.lineTo(s * 0.76, s * 0.24); g.lineTo(s * 0.15, s * 0.24); g.closePath(); g.fill();
      g.fillStyle = color;
      g.beginPath(); g.moveTo(-s * 0.98, s * 0.43); g.lineTo(s * 0.98, s * 0.43);
      g.quadraticCurveTo(s * 0.63, s * 0.87, s * 0.43, s * 0.87); g.lineTo(-s * 0.54, s * 0.87); g.closePath(); g.fill();
      break;
    }
    case 'rudder': { // перо руля со штоком и румпелем
      g.beginPath(); g.moveTo(-s * 0.7, -s * 0.8); g.lineTo(-s * 0.33, -s * 0.49);
      g.lineTo(-s * 0.33, s * 0.29); g.stroke();
      g.beginPath(); g.moveTo(-s * 0.33, -s * 0.21); g.lineTo(s * 0.64, -s * 0.11);
      g.quadraticCurveTo(s * 0.73, s * 0.54, s * 0.4, s * 0.79); g.lineTo(-s * 0.33, s * 0.89); g.closePath(); g.fill();
      dot(-s * 0.33, -s * 0.49, s * 0.14, LIGHT);
      break;
    }
    case 'gust': { // порыв ветра с завитками
      g.beginPath();
      g.moveTo(-s * 0.6, -s * 0.34); g.lineTo(s * 0.26, -s * 0.34);
      g.quadraticCurveTo(s * 0.67, -s * 0.34, s * 0.6, -s * 0.68); g.quadraticCurveTo(s * 0.47, -s * 0.99, s * 0.16, -s * 0.79);
      g.moveTo(-s * 0.92, s * 0.04); g.lineTo(s * 0.91, s * 0.04);
      g.moveTo(-s * 0.55, s * 0.42); g.lineTo(s * 0.27, s * 0.42);
      g.quadraticCurveTo(s * 0.64, s * 0.42, s * 0.57, s * 0.72); g.quadraticCurveTo(s * 0.45, s * 1.01, s * 0.15, s * 0.83);
      g.stroke();
      break;
    }
  }
  g.restore();
}
