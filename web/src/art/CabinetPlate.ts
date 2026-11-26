// Hero key-art plate for the Title screen: a metallic S Pen floating diagonally
// over an isometric optical print table with sea-glass & copper contour ribbons.
// Static layers (table, vellum sheets, base contours, pen body) are cached into
// offscreen canvases once; per-frame rendering only composites caches and draws
// lightweight animated contour pulses and tip motion.

type G = CanvasRenderingContext2D;

const BASE_W = 350;
const BASE_H = 225;
const CACHE_SCALE = 2; // 700x450 crisp 2x backing store (~1.2MB)
const TAU = Math.PI * 2;

// Palette — luminous optical print table
const C_INK_DEEP = '#091622';
const C_INK = '#10283A';
const C_SEA_GLASS = '#A0F2DB';
const C_VELLUM = '#EBF2EA';
const C_COPPER = '#FFAE73';

// Focal point on the isometric table where the nib hovers (in 350x225 space)
const NIB_X = 144;
const NIB_Y = 128;

const PEN_ANGLE = Math.PI * 0.825; // ~148.5 deg: from upper-right to lower-left
const PEN_LEN = 172;
const PEN_R = 8.2;

interface Cache {
  table: HTMLCanvasElement;
  pen: HTMLCanvasElement;
  penW: number;
  penH: number;
  penTipX: number;
  penTipY: number;
}

let cache: Cache | null = null;

function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

/** 2:1 isometric projection helper centered around (cx, cy). */
function iso(cx: number, cy: number, u: number, v: number, z = 0): [number, number] {
  return [cx + (u - v) * 0.9, cy + (u + v) * 0.45 - z];
}

function tracePoly(g: G, pts: ReadonlyArray<readonly [number, number]>) {
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) g.lineTo(pts[i][0], pts[i][1]);
  g.closePath();
}

function buildTableCache(): HTMLCanvasElement {
  const c = makeCanvas(BASE_W * CACHE_SCALE, BASE_H * CACHE_SCALE);
  const g = c.getContext('2d');
  if (!g) return c;

  g.scale(CACHE_SCALE, CACHE_SCALE);

  // Subtle ambient vignette / optical glow behind the table
  const bgGlow = g.createRadialGradient(NIB_X + 18, NIB_Y - 12, 10, 175, 118, 195);
  bgGlow.addColorStop(0, 'rgba(36, 85, 104, 0.42)');
  bgGlow.addColorStop(0.55, 'rgba(16, 40, 58, 0.24)');
  bgGlow.addColorStop(1, 'rgba(9, 22, 34, 0)');
  g.fillStyle = bgGlow;
  g.fillRect(0, 0, BASE_W, BASE_H);

  // Isometric optical print table slab
  const cx = 176;
  const cy = 148;
  const hw = 128; // u half-extent
  const hd = 92;  // v half-extent
  const slabH = 14;

  const pTop = iso(cx, cy, -hw, -hd);
  const pRight = iso(cx, cy, hw, -hd);
  const pBottom = iso(cx, cy, hw, hd);
  const pLeft = iso(cx, cy, -hw, hd);

  const pRightB = iso(cx, cy, hw, -hd, -slabH);
  const pBottomB = iso(cx, cy, hw, hd, -slabH);
  const pLeftB = iso(cx, cy, -hw, hd, -slabH);

  // Deep under-table drop shadow
  g.save();
  for (let i = 0; i < 3; i++) {
    const off = 8 + i * 6;
    const expand = i * 4;
    tracePoly(g, [
      iso(cx, cy + off, -hw - expand, -hd - expand, -slabH),
      iso(cx, cy + off, hw + expand, -hd - expand, -slabH),
      iso(cx, cy + off, hw + expand, hd + expand, -slabH),
      iso(cx, cy + off, -hw - expand, hd + expand, -slabH),
    ]);
    g.fillStyle = i === 0 ? 'rgba(4, 10, 16, 0.55)' : i === 1 ? 'rgba(4, 10, 16, 0.28)' : 'rgba(4, 10, 16, 0.12)';
    g.fill();
  }
  g.restore();

  // Slab front-left face (lit by cool ambient)
  tracePoly(g, [pLeft, pBottom, pBottomB, pLeftB]);
  const leftGrad = g.createLinearGradient(pLeft[0], pLeft[1], pBottomB[0], pBottomB[1]);
  leftGrad.addColorStop(0, '#1B4459');
  leftGrad.addColorStop(1, '#0E2434');
  g.fillStyle = leftGrad;
  g.fill();

  // Copper inlay groove along front-left face
  const pLeftM1 = iso(cx, cy, -hw, hd, -slabH * 0.44);
  const pBottomM1 = iso(cx, cy, hw, hd, -slabH * 0.44);
  g.beginPath();
  g.moveTo(pLeftM1[0], pLeftM1[1]);
  g.lineTo(pBottomM1[0], pBottomM1[1]);
  g.strokeStyle = 'rgba(255, 174, 115, 0.42)';
  g.lineWidth = 1.1;
  g.stroke();

  // Slab front-right face (in deep shadow)
  tracePoly(g, [pBottom, pRight, pRightB, pBottomB]);
  const rightGrad = g.createLinearGradient(pBottom[0], pBottom[1], pRightB[0], pRightB[1]);
  rightGrad.addColorStop(0, '#0C1E2C');
  rightGrad.addColorStop(1, '#07121C');
  g.fillStyle = rightGrad;
  g.fill();

  // Subtle sea-glass rim on front-right groove
  const pRightM1 = iso(cx, cy, hw, -hd, -slabH * 0.44);
  g.beginPath();
  g.moveTo(pBottomM1[0], pBottomM1[1]);
  g.lineTo(pRightM1[0], pRightM1[1]);
  g.strokeStyle = 'rgba(160, 242, 219, 0.18)';
  g.lineWidth = 0.9;
  g.stroke();

  // Slab top surface
  tracePoly(g, [pTop, pRight, pBottom, pLeft]);
  const topGrad = g.createLinearGradient(pTop[0], pTop[1], pBottom[0], pBottom[1]);
  topGrad.addColorStop(0, '#173A4E');
  topGrad.addColorStop(0.45, '#1D495F');
  topGrad.addColorStop(1, '#10283A');
  g.fillStyle = topGrad;
  g.fill();

  // Clip interior details to slab top
  g.save();
  tracePoly(g, [pTop, pRight, pBottom, pLeft]);
  g.clip();

  // Optical luminous pool on the print table under the pen
  const pool = g.createRadialGradient(NIB_X + 6, NIB_Y + 4, 4, NIB_X + 6, NIB_Y + 4, 110);
  pool.addColorStop(0, 'rgba(160, 242, 219, 0.22)');
  pool.addColorStop(0.42, 'rgba(36, 85, 104, 0.26)');
  pool.addColorStop(0.75, 'rgba(255, 174, 115, 0.08)');
  pool.addColorStop(1, 'rgba(16, 40, 58, 0)');
  g.fillStyle = pool;
  g.fillRect(0, 0, BASE_W, BASE_H);

  // Precision isometric grid
  g.lineWidth = 0.75;
  const step = 16;
  for (let u = -hw + step; u < hw; u += step) {
    const a = iso(cx, cy, u, -hd);
    const b = iso(cx, cy, u, hd);
    g.beginPath();
    g.moveTo(a[0], a[1]);
    g.lineTo(b[0], b[1]);
    g.strokeStyle = u % (step * 2) === 0 ? 'rgba(160, 242, 219, 0.14)' : 'rgba(160, 242, 219, 0.06)';
    g.stroke();
  }
  for (let v = -hd + step; v < hd; v += step) {
    const a = iso(cx, cy, -hw, v);
    const b = iso(cx, cy, hw, v);
    g.beginPath();
    g.moveTo(a[0], a[1]);
    g.lineTo(b[0], b[1]);
    g.strokeStyle = v % (step * 2) === 0 ? 'rgba(160, 242, 219, 0.14)' : 'rgba(160, 242, 219, 0.06)';
    g.stroke();
  }

  // Stacked tracing-paper / optical vellum sheets
  drawVellumSheet(g, cx - 6, cy - 3, 94, 66, -0.05, 0.06, 0.22);
  drawVellumSheet(g, cx + 2, cy - 1, 88, 60, 0.025, 0.09, 0.36);

  // Registration crosshairs at corners of top vellum sheet
  drawRegMark(g, cx + 2, cy - 1, -76, -48);
  drawRegMark(g, cx + 2, cy - 1, 76, -48);
  drawRegMark(g, cx + 2, cy - 1, 76, 48);
  drawRegMark(g, cx + 2, cy - 1, -76, 48);

  // Static sea-glass & copper contour ribbons beneath the nib
  drawStaticContours(g);

  g.restore();

  // Crisp top chamfer edge highlights on the table slab
  g.beginPath();
  g.moveTo(pLeft[0], pLeft[1]);
  g.lineTo(pTop[0], pTop[1]);
  g.lineTo(pRight[0], pRight[1]);
  g.strokeStyle = 'rgba(235, 242, 234, 0.28)';
  g.lineWidth = 1;
  g.stroke();

  g.beginPath();
  g.moveTo(pLeft[0], pLeft[1]);
  g.lineTo(pBottom[0], pBottom[1]);
  g.lineTo(pRight[0], pRight[1]);
  g.strokeStyle = 'rgba(160, 242, 219, 0.42)';
  g.lineWidth = 1.1;
  g.stroke();

  return c;
}

function drawVellumSheet(
  g: G,
  cx: number,
  cy: number,
  hw: number,
  hd: number,
  twist: number,
  fillAlpha: number,
  edgeAlpha: number,
) {
  const rot = (u: number, v: number): [number, number] => {
    const ct = Math.cos(twist);
    const st = Math.sin(twist);
    return iso(cx, cy, u * ct - v * st, u * st + v * ct);
  };

  const c0 = rot(-hw, -hd);
  const c1 = rot(hw, -hd);
  const c2 = rot(hw, hd);
  const c3 = rot(-hw, hd);

  // Soft sheet shadow
  tracePoly(g, [
    [c0[0] + 2, c0[1] + 3],
    [c1[0] + 2, c1[1] + 3],
    [c2[0] + 2, c2[1] + 3],
    [c3[0] + 2, c3[1] + 3],
  ]);
  g.fillStyle = 'rgba(6, 15, 24, 0.32)';
  g.fill();

  // Translucent vellum body
  tracePoly(g, [c0, c1, c2, c3]);
  g.fillStyle = `rgba(235, 242, 234, ${fillAlpha})`;
  g.fill();
  g.strokeStyle = `rgba(235, 242, 234, ${edgeAlpha})`;
  g.lineWidth = 0.85;
  g.stroke();
}

function drawRegMark(g: G, cx: number, cy: number, u: number, v: number) {
  const [x, y] = iso(cx, cy, u, v);
  const d = 3.5;
  g.beginPath();
  g.moveTo(x - d, y);
  g.lineTo(x + d, y);
  g.moveTo(x, y - d * 0.65);
  g.lineTo(x, y + d * 0.65);
  g.strokeStyle = 'rgba(235, 242, 234, 0.34)';
  g.lineWidth = 0.75;
  g.stroke();
}

function drawStaticContours(g: G) {
  // Sweeping multi-strand optical ribbon flowing from lower-left toward the nib
  const strands = 5;
  for (let i = 0; i < strands; i++) {
    const spread = (i - (strands - 1) * 0.5) * 3.4;
    const isCopper = i === 1 || i === 3;
    const isCore = i === 2;

    g.beginPath();
    g.moveTo(46 + spread * 0.4, 178 + spread * 0.9);
    g.bezierCurveTo(
      76 + spread * 0.7,
      142 + spread * 1.1,
      108 - spread * 0.5,
      160 + spread * 0.8,
      NIB_X + spread * 0.25,
      NIB_Y + spread * 0.12,
    );
    g.strokeStyle = isCore
      ? 'rgba(235, 242, 234, 0.72)'
      : isCopper
        ? 'rgba(255, 174, 115, 0.52)'
        : 'rgba(160, 242, 219, 0.48)';
    g.lineWidth = isCore ? 1.5 : 1.05;
    g.stroke();
  }

  // Secondary tail ribbon exiting upper-right of the nib area
  for (let i = 0; i < 3; i++) {
    const spread = (i - 1) * 3.2;
    g.beginPath();
    g.moveTo(NIB_X, NIB_Y);
    g.bezierCurveTo(
      174 + spread * 0.8,
      116 - spread * 0.5,
      212 + spread * 0.4,
      128 + spread * 0.9,
      258 + spread * 0.6,
      106 + spread * 0.7,
    );
    g.strokeStyle = i === 1 ? 'rgba(160, 242, 219, 0.34)' : 'rgba(255, 174, 115, 0.24)';
    g.lineWidth = 0.95;
    g.stroke();
  }

  // Topographic isometric contour rings around the nib focal point
  const ringCount = 6;
  for (let i = 0; i < ringCount; i++) {
    const k = (i + 1) / ringCount;
    const rx = 14 + k * 54;
    const ry = rx * 0.48;
    const tilt = -0.14 + i * 0.03;

    g.save();
    g.translate(NIB_X + i * 2.5, NIB_Y + i * 0.8);
    g.rotate(tilt);
    g.beginPath();
    g.ellipse(0, 0, rx, ry, 0, 0, TAU);
    g.strokeStyle =
      i % 2 === 0
        ? `rgba(160, 242, 219, ${(0.42 - k * 0.26).toFixed(3)})`
        : `rgba(255, 174, 115, ${(0.36 - k * 0.22).toFixed(3)})`;
    g.lineWidth = i === 0 ? 1.25 : 0.9;
    g.stroke();
    g.restore();
  }
}

function buildPenCache(): { canvas: HTMLCanvasElement; w: number; h: number; tipX: number; tipY: number } {
  // Local pen coordinate space: tip at (tipX, tipY), body extends along -X axis
  // (we rotate by PEN_ANGLE when compositing so -X becomes upper-right tail).
  const padL = 22;
  const padR = 24;
  const w = PEN_LEN + padL + padR;
  const h = 44;
  const tipX = padL + PEN_LEN;
  const tipY = h * 0.5;

  const c = makeCanvas(w * CACHE_SCALE, h * CACHE_SCALE);
  const g = c.getContext('2d');
  if (!g) return { canvas: c, w, h, tipX, tipY };

  g.scale(CACHE_SCALE, CACHE_SCALE);
  g.translate(tipX, tipY);

  // Dimensions along -X from tip (0) to tail (-PEN_LEN)
  const nibLen = 7.5;
  const coneLen = 28;
  const collarLen = 6;
  const bodyEnd = -(nibLen + coneLen + collarLen); // -41.5
  const tailStart = -PEN_LEN + 10;
  const r = PEN_R;

  // 1. Main cylindrical/faceted metallic barrel
  const barrelGrad = g.createLinearGradient(0, -r, 0, r);
  barrelGrad.addColorStop(0.0, '#1B3345');
  barrelGrad.addColorStop(0.16, '#4E768E');
  barrelGrad.addColorStop(0.30, '#AFC8D6'); // crisp primary specular ridge
  barrelGrad.addColorStop(0.42, '#5F8499');
  barrelGrad.addColorStop(0.68, '#1A3447');
  barrelGrad.addColorStop(0.88, '#0D1B27');
  barrelGrad.addColorStop(1.0, '#2C5C6C'); // subtle sea-glass bounce light on underside

  g.beginPath();
  g.moveTo(bodyEnd, -r * 0.96);
  g.lineTo(tailStart, -r);
  g.arcTo(tailStart - 10, -r, tailStart - 10, 0, r);
  g.arcTo(tailStart - 10, r, tailStart, r, r);
  g.lineTo(bodyEnd, r * 0.96);
  g.closePath();
  g.fillStyle = barrelGrad;
  g.fill();

  // Subtle dark outer silhouette stroke for crisp separation
  g.strokeStyle = 'rgba(7, 17, 26, 0.85)';
  g.lineWidth = 1.0;
  g.stroke();

  // Raised flat facet highlight strip along the barrel
  g.beginPath();
  g.moveTo(bodyEnd - 2, -r * 0.42);
  g.lineTo(tailStart + 4, -r * 0.42);
  g.strokeStyle = 'rgba(235, 242, 234, 0.46)';
  g.lineWidth = 1.15;
  g.stroke();

  // Fine lower chamfer highlight (sea-glass table reflection)
  g.beginPath();
  g.moveTo(bodyEnd - 2, r * 0.72);
  g.lineTo(tailStart + 6, r * 0.72);
  g.strokeStyle = 'rgba(160, 242, 219, 0.28)';
  g.lineWidth = 0.85;
  g.stroke();

  // 2. Tail plunger cap & copper precision ring
  const ringX = tailStart + 8;
  g.beginPath();
  g.rect(ringX - 2.2, -r * 0.99, 3.2, r * 1.98);
  const copperRing = g.createLinearGradient(0, -r, 0, r);
  copperRing.addColorStop(0, '#9E542B');
  copperRing.addColorStop(0.32, '#FFD2AD');
  copperRing.addColorStop(0.65, C_COPPER);
  copperRing.addColorStop(1, '#6E3719');
  g.fillStyle = copperRing;
  g.fill();

  // Plunger seam
  g.beginPath();
  g.moveTo(ringX - 2.5, -r * 0.98);
  g.lineTo(ringX - 2.5, r * 0.98);
  g.strokeStyle = 'rgba(7, 17, 26, 0.75)';
  g.lineWidth = 0.9;
  g.stroke();

  // 3. Raised tactile side button in recessed bezel
  const btnX = bodyEnd - 44;
  const btnW = 24;
  const btnH = 4.4;
  const btnY = -r * 0.34;

  // Recessed slot
  roundRect(g, btnX - 1.5, btnY - 1.2, btnW + 3, btnH + 2.4, 2.6);
  g.fillStyle = '#0A1622';
  g.fill();

  // Raised metallic button pill
  roundRect(g, btnX, btnY, btnW, btnH, 2.0);
  const btnGrad = g.createLinearGradient(0, btnY, 0, btnY + btnH);
  btnGrad.addColorStop(0, '#D4E4EC');
  btnGrad.addColorStop(0.35, '#7294A8');
  btnGrad.addColorStop(1, '#1A3142');
  g.fillStyle = btnGrad;
  g.fill();
  g.strokeStyle = 'rgba(235, 242, 234, 0.35)';
  g.lineWidth = 0.65;
  g.stroke();

  // Micro sea-glass indicator tick on button
  g.beginPath();
  g.moveTo(btnX + 4, btnY + btnH * 0.5);
  g.lineTo(btnX + 10, btnY + btnH * 0.5);
  g.strokeStyle = 'rgba(160, 242, 219, 0.75)';
  g.lineWidth = 0.9;
  g.stroke();

  // 4. Machined metallic ferrule / collar
  const collarStart = bodyEnd;
  const collarEnd = bodyEnd + collarLen;
  const collarGrad = g.createLinearGradient(0, -r, 0, r);
  collarGrad.addColorStop(0, '#3D5B6E');
  collarGrad.addColorStop(0.28, '#DCE9F0');
  collarGrad.addColorStop(0.55, '#6C8FA3');
  collarGrad.addColorStop(1, '#182C3C');

  g.beginPath();
  g.moveTo(collarStart, -r * 0.98);
  g.lineTo(collarEnd, -r * 0.92);
  g.lineTo(collarEnd, r * 0.92);
  g.lineTo(collarStart, r * 0.98);
  g.closePath();
  g.fillStyle = collarGrad;
  g.fill();

  // Collar micro-grooves
  g.beginPath();
  g.moveTo(collarStart + 1.8, -r * 0.95);
  g.lineTo(collarStart + 1.8, r * 0.95);
  g.moveTo(collarEnd - 1.2, -r * 0.91);
  g.lineTo(collarEnd - 1.2, r * 0.91);
  g.strokeStyle = 'rgba(9, 22, 34, 0.65)';
  g.lineWidth = 0.85;
  g.stroke();

  // 5. Tapered nose cone
  const coneEnd = -nibLen;
  const coneGrad = g.createLinearGradient(0, -r * 0.9, 0, r * 0.9);
  coneGrad.addColorStop(0, '#132535');
  coneGrad.addColorStop(0.28, '#4F778E');
  coneGrad.addColorStop(0.45, '#89AFC2');
  coneGrad.addColorStop(0.7, '#1B3548');
  coneGrad.addColorStop(1, '#0C1A26');

  g.beginPath();
  g.moveTo(collarEnd, -r * 0.9);
  g.quadraticCurveTo(collarEnd + coneLen * 0.55, -r * 0.45, coneEnd, -1.65);
  g.lineTo(coneEnd, 1.65);
  g.quadraticCurveTo(collarEnd + coneLen * 0.55, r * 0.45, collarEnd, r * 0.9);
  g.closePath();
  g.fillStyle = coneGrad;
  g.fill();
  g.strokeStyle = 'rgba(7, 17, 26, 0.8)';
  g.lineWidth = 0.85;
  g.stroke();

  // Specular highlight along cone
  g.beginPath();
  g.moveTo(collarEnd + 1, -r * 0.42);
  g.quadraticCurveTo(collarEnd + coneLen * 0.5, -r * 0.22, coneEnd - 1, -0.75);
  g.strokeStyle = 'rgba(235, 242, 234, 0.55)';
  g.lineWidth = 0.95;
  g.stroke();
  // 6. Fine S Pen nib
  g.beginPath();
  g.moveTo(coneEnd, -1.45);
  g.lineTo(-1.2, -0.55);
  g.arc(0, 0, 0.6, -Math.PI * 0.5, Math.PI * 0.5);
  g.lineTo(coneEnd, 1.45);
  g.closePath();
  const nibGrad = g.createLinearGradient(coneEnd, 0, 0, 0);
  nibGrad.addColorStop(0, '#5A788A');
  nibGrad.addColorStop(0.6, '#C8DFD8');
  nibGrad.addColorStop(1, C_SEA_GLASS);
  g.fillStyle = nibGrad;
  g.fill();

  return { canvas: c, w, h, tipX, tipY };
}

function roundRect(g: G, x: number, y: number, w: number, h: number, r: number) {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  g.beginPath();
  g.moveTo(x + rr, y);
  g.arcTo(x + w, y, x + w, y + h, rr);
  g.arcTo(x + w, y + h, x, y + h, rr);
  g.arcTo(x, y + h, x, y, rr);
  g.arcTo(x, y, x + w, y, rr);
  g.closePath();
}

function ensureCache(): Cache | null {
  if (cache) return cache;
  if (typeof document === 'undefined') return null;
  const table = buildTableCache();
  const penInfo = buildPenCache();
  cache = {
    table,
    pen: penInfo.canvas,
    penW: penInfo.w,
    penH: penInfo.h,
    penTipX: penInfo.tipX,
    penTipY: penInfo.tipY,
  };
  return cache;
}

/**
 * Draws the editorial S Pen + isometric optical print table illustration
 * inside `(x, y, w, h)`. Self-contained with save/restore and box clipping.
 */
export function drawCabinetPlate(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
): void {
  if (w <= 0 || h <= 0) return;

  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();

  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = 'high';

  // Seamless deep Prussian ink base across full responsive box
  const bg = g.createLinearGradient(x, y, x + w, y + h);
  bg.addColorStop(0, C_INK_DEEP);
  bg.addColorStop(0.55, C_INK);
  bg.addColorStop(1, '#091824');
  g.fillStyle = bg;
  g.fillRect(x, y, w, h);

  const c = ensureCache();
  if (!c) {
    g.restore();
    return;
  }

  // Uniformly fit 350x225 stage centered inside (x, y, w, h) without distortion
  const scale = Math.min(w / BASE_W, h / BASE_H);
  const ox = x + (w - BASE_W * scale) * 0.5;
  const oy = y + (h - BASE_H * scale) * 0.5;

  g.translate(ox, oy);
  g.scale(scale, scale);

  // Subtle floating bob & micro-tilt for the S Pen
  const bob = Math.sin(t * 1.35);
  const hoverLift = bob * 2.4;
  const tilt = Math.cos(t * 1.35) * 0.008;

  // 1. Cached optical print table + vellum + static contour ribbons
  g.drawImage(c.table, 0, 0, BASE_W, BASE_H);

  // 2. Animated subtle contour wave & nib focal reticle on the table surface
  const pulse = (t * 0.55) % 1;
  const rippleRx = 14 + pulse * 46;
  const rippleRy = rippleRx * 0.48;
  const rippleAlpha = (1 - pulse) * (1 - pulse) * 0.42;

  g.save();
  g.translate(NIB_X + pulse * 2.2, NIB_Y + pulse * 0.7);
  g.rotate(-0.14);
  g.beginPath();
  g.ellipse(0, 0, rippleRx, rippleRy, 0, 0, TAU);
  g.strokeStyle = `rgba(160, 242, 219, ${rippleAlpha.toFixed(3)})`;
  g.lineWidth = 1.1;
  g.stroke();
  g.restore();

  // Secondary copper harmonic ring offset in phase
  const pulse2 = (t * 0.55 + 0.5) % 1;
  const r2x = 12 + pulse2 * 40;
  const r2y = r2x * 0.48;
  const a2 = (1 - pulse2) * (1 - pulse2) * 0.34;
  g.save();
  g.translate(NIB_X + pulse2 * 2.0, NIB_Y + pulse2 * 0.6);
  g.rotate(-0.1);
  g.beginPath();
  g.ellipse(0, 0, r2x, r2y, 0, 0, TAU);
  g.strokeStyle = `rgba(255, 174, 115, ${a2.toFixed(3)})`;
  g.lineWidth = 0.95;
  g.stroke();
  g.restore();

  // Precision hover reticle directly beneath the nib
  const retScale = 1 + bob * 0.08;
  g.save();
  g.translate(NIB_X, NIB_Y);
  g.scale(retScale, retScale * 0.5);
  g.beginPath();
  g.arc(0, 0, 6.5, 0, TAU);
  g.strokeStyle = 'rgba(235, 242, 234, 0.78)';
  g.lineWidth = 1.15;
  g.stroke();

  g.beginPath();
  g.arc(0, 0, 2.2, 0, TAU);
  g.fillStyle = C_SEA_GLASS;
  g.fill();
  g.restore();

  // 3. Inky cast shadow of the floating pen on the table surface
  // Shadow tightens when pen bobs lower, softens when pen rises
  const shadowScale = 1 + bob * 0.04;
  const shadowAlpha = 0.42 - bob * 0.05;
  g.save();
  g.translate(NIB_X + 12, NIB_Y + 9);
  g.rotate(PEN_ANGLE - 0.14);
  for (let i = 0; i < 3; i++) {
    const spreadY = (3.5 + i * 3.8) * shadowScale;
    const len = 146 + i * 8;
    g.beginPath();
    g.ellipse(-len * 0.52, 0, len * 0.52, spreadY, 0, 0, TAU);
    g.fillStyle =
      i === 0
        ? `rgba(4, 11, 18, ${shadowAlpha.toFixed(3)})`
        : i === 1
          ? `rgba(4, 11, 18, ${(shadowAlpha * 0.52).toFixed(3)})`
          : `rgba(4, 11, 18, ${(shadowAlpha * 0.24).toFixed(3)})`;
    g.fill();
  }
  g.restore();

  // 4. Implied motion luminous arc & micro-sparks near the nib tip
  const tipWorldX = NIB_X + 2;
  const tipWorldY = NIB_Y - 12 + hoverLift;

  // Delicate luminous wake behind the nib tip
  g.beginPath();
  g.moveTo(tipWorldX - 24, tipWorldY + 14);
  g.quadraticCurveTo(tipWorldX - 10, tipWorldY + 7, tipWorldX, tipWorldY);
  g.strokeStyle = 'rgba(160, 242, 219, 0.48)';
  g.lineWidth = 1.25;
  g.stroke();

  // Two tiny deterministic light motes drifting along the ribbon tangent
  for (let i = 0; i < 2; i++) {
    const m = (t * 0.7 + i * 0.5) % 1;
    const mx = NIB_X - m * 42 + Math.sin(t * 2.1 + i * 2) * 3;
    const my = NIB_Y + m * 14 + Math.cos(t * 1.7 + i) * 2.5;
    const ma = Math.sin(m * Math.PI) * 0.85;
    g.beginPath();
    g.arc(mx, my, 1.35 - m * 0.5, 0, TAU);
    g.fillStyle = i === 0 ? `rgba(160, 242, 219, ${ma.toFixed(3)})` : `rgba(255, 174, 115, ${ma.toFixed(3)})`;
    g.fill();
  }

  // 5. Hero metallic S Pen sprite
  g.save();
  g.translate(tipWorldX, tipWorldY);
  g.rotate(PEN_ANGLE + tilt);
  g.drawImage(c.pen, -c.penTipX, -c.penTipY, c.penW, c.penH);

  // Subtle luminous tip energy point
  const tipPulse = 0.7 + 0.3 * Math.sin(t * 3.2);
  g.beginPath();
  g.arc(0, 0, 2.8, 0, TAU);
  g.fillStyle = `rgba(160, 242, 219, ${(0.35 * tipPulse).toFixed(3)})`;
  g.fill();
  g.beginPath();
  g.arc(0, 0, 1.15, 0, TAU);
  g.fillStyle = C_VELLUM;
  g.fill();
  g.restore();

  g.restore();
}
