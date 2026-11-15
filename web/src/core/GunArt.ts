// Рисунки оружия для Bird Hunt: один и тот же профиль и в игре, и в магазине.
// Ствол смотрит вдоль +X, начало координат — у рукояти. Всё собрано из
// скруглённых форм с градиентами: металл с бликом, дерево, воронёная сталь.

type G = CanvasRenderingContext2D;
const TAU = Math.PI * 2;

/** Длина оружия до дульного среза в его собственных единицах. */
export const GUN_LEN: Record<string, number> = {
  '': 78, gun_double: 92, gun_rifle: 112, gun_smg: 92, gun_mini: 92,
};
export const gunLen = (id: string) => GUN_LEN[id] ?? GUN_LEN[''];

function rr(g: G, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}
function poly(g: G, pts: number[]) {
  g.beginPath();
  g.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i], pts[i + 1]);
  g.closePath();
}
function grad(g: G, y0: number, y1: number, stops: [number, string][]) {
  const gr = g.createLinearGradient(0, y0, 0, y1);
  for (const [o, c] of stops) gr.addColorStop(o, c);
  return gr;
}
const steel = (g: G, y0: number, y1: number) =>
  grad(g, y0, y1, [[0, '#5a6274'], [0.22, '#aab3c6'], [0.5, '#4a5162'], [1, '#14161c']]);
const blued = (g: G, y0: number, y1: number) =>
  grad(g, y0, y1, [[0, '#3a4050'], [0.2, '#6a7388'], [0.5, '#2a2e3a'], [1, '#0e0f14']]);
const wood = (g: G, y0: number, y1: number) =>
  grad(g, y0, y1, [[0, '#a06a3c'], [0.35, '#7a4a28'], [1, '#3e2414']]);
const polymer = (g: G, y0: number, y1: number) =>
  grad(g, y0, y1, [[0, '#3c4250'], [0.4, '#262a34'], [1, '#121419']]);

function barrel(g: G, x: number, y: number, len: number, th: number, fill?: CanvasGradient) {
  g.fillStyle = fill ?? steel(g, y - th / 2, y + th / 2);
  rr(g, x, y - th / 2, len, th, th * 0.35); g.fill();
  g.fillStyle = '#08090c';
  rr(g, x + len - 2, y - th / 2 + 0.6, 2, th - 1.2, 0.8); g.fill();
}

/** Рукав и кисть — в игре пистолет держит рука, иначе он уходит за край. */
function arm(g: G) {
  g.fillStyle = grad(g, -12, 16, [[0, '#4a6a4a'], [1, '#22382a']]);
  rr(g, -40, -9, 66, 24, 9); g.fill();
  g.fillStyle = grad(g, -8, 18, [[0, '#e8b890'], [1, '#b07850']]);
  rr(g, 20, -3, 20, 19, 7); g.fill();
}

export function drawGun(g: G, id: string, spin = 0, inGame = false) {
  g.save();
  g.lineJoin = 'round';
  g.lineCap = 'round';
  switch (id) {
    case 'gun_double': {
      // двустволка: ореховый приклад, колодка, два ствола друг над другом
      g.fillStyle = wood(g, -10, 16);
      poly(g, [-36, 2, -30, -5, 6, -8, 14, -6, 14, 7, 2, 9, -30, 17, -37, 14]); g.fill();
      g.strokeStyle = 'rgba(255,220,170,0.25)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(-30, -2); g.quadraticCurveTo(-10, -5, 8, -5); g.stroke();
      g.fillStyle = '#1a1c22'; rr(g, -39, 1, 4, 14, 1.5); g.fill();
      barrel(g, 26, -4.2, 66, 7);
      barrel(g, 26, 3.4, 66, 7);
      g.fillStyle = wood(g, 4, 14); rr(g, 34, 5.5, 30, 7.5, 3.5); g.fill();
      g.fillStyle = steel(g, -9, 9); rr(g, 10, -9, 20, 18, 4); g.fill();
      g.strokeStyle = 'rgba(20,22,28,0.6)'; g.lineWidth = 0.8;
      g.beginPath(); g.arc(20, 0, 4.5, 0, TAU); g.stroke();
      g.strokeStyle = '#2a2e38'; g.lineWidth = 1.6;
      g.beginPath(); g.arc(12, 11, 6, 0.1, Math.PI - 0.1); g.stroke();
      g.fillStyle = '#e9c46a'; g.beginPath(); g.arc(89, -8.6, 1.3, 0, TAU); g.fill();
      break;
    }
    case 'gun_rifle': {
      // снайперка: приклад со щекой, длинный ствол, оптика, дульный тормоз
      g.fillStyle = wood(g, -10, 16);
      poly(g, [-36, 4, -32, -6, -14, -9, 4, -6, 30, -6, 46, -2, 46, 5, 8, 7, -8, 12, -30, 17, -37, 14]); g.fill();
      g.fillStyle = '#1a1c22'; rr(g, -39, 2, 4, 14, 1.5); g.fill();
      barrel(g, 30, -2, 78, 4.6, blued(g, -4.3, 0.3));
      g.fillStyle = blued(g, -6, 2); rr(g, 100, -5.2, 11, 6.4, 1.6); g.fill();
      g.fillStyle = '#08090c'; g.fillRect(103, -5.2, 1.4, 6.4); g.fillRect(106.5, -5.2, 1.4, 6.4);
      g.fillStyle = blued(g, -7, 3); rr(g, 4, -7, 30, 9, 2.5); g.fill();
      g.strokeStyle = '#aab3c6'; g.lineWidth = 1.8;
      g.beginPath(); g.moveTo(22, -1); g.lineTo(27, 5); g.stroke();
      g.fillStyle = '#c8d0e0'; g.beginPath(); g.arc(27.5, 5.5, 2, 0, TAU); g.fill();
      // оптика
      g.fillStyle = '#16181e'; g.fillRect(12, -10, 3, 4); g.fillRect(34, -10, 3, 4);
      g.fillStyle = blued(g, -17, -9); rr(g, 4, -16, 44, 6.4, 3); g.fill();
      rr(g, -1, -18, 10, 10.4, 3.5); g.fill();
      rr(g, 43, -18.6, 12, 11.6, 4); g.fill();
      g.fillStyle = '#16181e'; rr(g, 22, -19.5, 5, 4, 1.5); g.fill();
      g.fillStyle = grad(g, -18, -8, [[0, '#bfe6ff'], [1, '#2a6ac0']]);
      g.beginPath(); g.ellipse(54.4, -12.8, 1.5, 4.6, 0, 0, TAU); g.fill();
      g.strokeStyle = '#2a2e38'; g.lineWidth = 1.6;
      g.beginPath(); g.arc(12, 9, 5.5, 0.1, Math.PI - 0.1); g.stroke();
      break;
    }
    case 'gun_smg': {
      // автомат: складной приклад, ствольная коробка, цевьё с прорезями, рожок
      g.strokeStyle = '#2c303c'; g.lineWidth = 3.4;
      g.beginPath(); g.moveTo(2, -4); g.lineTo(-32, -4); g.lineTo(-34, 10); g.lineTo(-22, 4); g.lineTo(2, 3); g.stroke();
      g.fillStyle = '#16181e'; rr(g, -37, -6, 5, 18, 2); g.fill();
      barrel(g, 62, -1.5, 30, 4.2, blued(g, -3.6, 0.6));
      g.fillStyle = '#16181e'; rr(g, 80, -9, 2.6, 8, 1); g.fill();
      g.fillStyle = polymer(g, 4, 30);
      poly(g, [20, 5, 31, 5, 37, 27, 35, 31, 25, 31, 23, 27]); g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.12)'; g.lineWidth = 0.8;
      g.beginPath(); g.moveTo(24, 12); g.lineTo(33, 12); g.moveTo(25, 19); g.lineTo(35, 19); g.stroke();
      g.fillStyle = polymer(g, 4, 24);
      poly(g, [2, 4, 12, 4, 8, 23, -3, 22]); g.fill();
      g.fillStyle = blued(g, -9, 7); rr(g, 0, -8.5, 44, 15, 3.5); g.fill();
      g.fillStyle = polymer(g, -7, 7); rr(g, 42, -7, 26, 12.5, 3); g.fill();
      g.fillStyle = '#08090c';
      for (let i = 0; i < 4; i++) { rr(g, 46 + i * 5.4, -3.6, 2.6, 5.6, 1.2); g.fill(); }
      g.fillStyle = '#16181e'; rr(g, 6, -12, 12, 4, 1.5); g.fill();
      g.strokeStyle = '#2a2e38'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(15, 8, 5, 0.1, Math.PI - 0.1); g.stroke();
      break;
    }
    case 'gun_mini': {
      // миниган: короб с лентой, корпус привода, блок из шести стволов
      g.fillStyle = grad(g, 8, 28, [[0, '#6a7040'], [1, '#2e3218']]);
      rr(g, -2, 9, 28, 19, 3); g.fill();
      g.strokeStyle = '#e9c46a'; g.lineWidth = 2.2;
      g.beginPath(); g.moveTo(22, 12); g.quadraticCurveTo(32, 4, 28, -2); g.stroke();
      g.strokeStyle = '#2c303c'; g.lineWidth = 3.2;
      g.beginPath(); g.moveTo(-6, -8); g.lineTo(-22, -8); g.lineTo(-22, 6); g.lineTo(-6, 6); g.stroke();
      g.strokeStyle = '#2c303c'; g.lineWidth = 2.6;
      g.beginPath(); g.moveTo(10, -12); g.lineTo(14, -19); g.lineTo(30, -19); g.lineTo(34, -12); g.stroke();
      // стволы: дальние темнее и рисуются первыми
      const bs: { y: number; z: number }[] = [];
      for (let i = 0; i < 6; i++) {
        const a = spin + (i / 6) * TAU;
        bs.push({ y: Math.sin(a) * 7.6, z: Math.cos(a) });
      }
      bs.sort((a, b) => a.z - b.z);
      for (const b of bs) {
        const v = Math.round(52 + (b.z + 1) * 52);
        g.fillStyle = grad(g, b.y - 2.2, b.y + 2.2, [[0, `rgb(${v + 50},${v + 56},${v + 70})`], [1, `rgb(${v - 30},${v - 28},${v - 22})`]]);
        rr(g, 34, b.y - 2.1, 56, 4.2, 1.6); g.fill();
      }
      g.fillStyle = blued(g, -12, 12);
      rr(g, 56, -11.5, 5, 23, 2); g.fill();
      rr(g, 84, -11.5, 5, 23, 2); g.fill();
      g.fillStyle = steel(g, -13, 13); rr(g, -8, -13, 44, 26, 7); g.fill();
      g.fillStyle = 'rgba(10,12,16,0.5)';
      for (let i = 0; i < 3; i++) { rr(g, 2 + i * 9, -6, 4, 12, 2); g.fill(); }
      break;
    }
    default: {
      // пистолет: затвор с насечкой, рамка, рукоять
      if (inGame) arm(g);
      const x0 = inGame ? 26 : 8;
      g.save(); g.translate(x0, 0);
      g.fillStyle = polymer(g, 0, 26);
      poly(g, [0, 2, 15, 2, 12, 24, 9, 27, -4, 27, -6, 23]); g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.1)'; g.lineWidth = 0.8;
      g.beginPath();
      for (let i = 0; i < 4; i++) { g.moveTo(-2 + i * 0.4, 10 + i * 4); g.lineTo(11 - i * 0.5, 10 + i * 4); }
      g.stroke();
      g.fillStyle = polymer(g, -2, 7); rr(g, -2, 0, 50, 7, 2.5); g.fill();
      g.fillStyle = steel(g, -9, 2); rr(g, -4, -9, 56, 11, 2.6); g.fill();
      g.strokeStyle = 'rgba(10,12,16,0.55)'; g.lineWidth = 1;
      g.beginPath();
      for (let i = 0; i < 5; i++) { g.moveTo(-1 + i * 2.4, -7.5); g.lineTo(-1 + i * 2.4, 0.5); }
      g.stroke();
      g.fillStyle = '#08090c'; rr(g, 50, -6.6, 2, 5.4, 0.8); g.fill();
      rr(g, 22, -7.5, 12, 3, 1); g.fill();
      g.fillStyle = '#16181e'; rr(g, -3, -11.5, 4, 3, 1); g.fill(); rr(g, 46, -11, 3, 2.5, 1); g.fill();
      g.strokeStyle = '#2a2e38'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(20, 7, 5.5, 0, Math.PI); g.stroke();
      g.restore();
    }
  }
  g.restore();
}
