import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { clamp, damp, makeRng, TAU } from '../core/math';

type FossilKind =
  | 'ammonite'
  | 'trilobite'
  | 'belemnite'
  | 'crinoid'
  | 'tooth'
  | 'fish'
  | 'coral';

interface FossilMeta {
  kind: FossilKind;
  name: string;
  short: string;
}

const FOSSILS: readonly FossilMeta[] = [
  { kind: 'ammonite',  name: 'АММОНИТ',      short: 'Аммонит' },
  { kind: 'trilobite', name: 'ТРИЛОБИТ',     short: 'Трилобит' },
  { kind: 'belemnite', name: 'БЕЛЕМНИТ',     short: 'Белемнит' },
  { kind: 'crinoid',   name: 'МОРСКАЯ ЛИЛИЯ', short: 'Лилия' },
  { kind: 'tooth',     name: 'ЗУБ АКУЛЫ',    short: 'Зуб' },
  { kind: 'fish',      name: 'СКЕЛЕТ РЫБЫ',  short: 'Скелет' },
  { kind: 'coral',     name: 'ВЕЕРНЫЙ КОРАЛЛ', short: 'Коралл' },
];

const FOSSIL_BY_KIND: Record<FossilKind, FossilMeta> = {
  ammonite: FOSSILS[0],
  trilobite: FOSSILS[1],
  belemnite: FOSSILS[2],
  crinoid: FOSSILS[3],
  tooth: FOSSILS[4],
  fish: FOSSILS[5],
  coral: FOSSILS[6],
};

interface Specimen {
  id: number;
  kind: FossilKind;
  x: number;
  y: number;
  rot: number;
  r: number;
  isTarget: boolean;
  catalogued: boolean;
  reveal: number;
  flash: number;
}

interface SonarPing {
  x: number;
  y: number;
  t: number;
  maxT: number;
  maxR: number;
  color: string;
}

/**
 * Гравированный силуэт ископаемого — один и тот же рисунок используется
 * и на батиметрической карте, и в карточке цели в HUD.
 */
function drawFossilGlyph(
  g: CanvasRenderingContext2D,
  kind: FossilKind,
  x: number,
  y: number,
  r: number,
  stroke: string,
  fill: string,
  lineWidth = 1.6,
) {
  g.save();
  g.translate(x, y);
  g.strokeStyle = stroke;
  g.fillStyle = fill;
  g.lineWidth = lineWidth;
  g.lineCap = 'round';
  g.lineJoin = 'round';

  switch (kind) {
    case 'ammonite': {
      // Логарифмическая спираль раковины + радиальные перегородки
      g.beginPath();
      const turns = 2.35;
      const steps = 42;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const a = u * turns * TAU - Math.PI * 0.4;
        const rad = r * (0.12 + 0.78 * u);
        const px = Math.cos(a) * rad;
        const py = Math.sin(a) * rad;
        if (i === 0) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.stroke();
      // Внешнее устье и перегородки (септы)
      g.beginPath();
      g.arc(0, 0, r * 0.9, -Math.PI * 0.45, Math.PI * 1.45);
      g.stroke();
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * TAU;
        g.beginPath();
        g.moveTo(Math.cos(a) * r * 0.42, Math.sin(a) * r * 0.42);
        g.lineTo(Math.cos(a + 0.16) * r * 0.88, Math.sin(a + 0.16) * r * 0.88);
        g.stroke();
      }
      break;
    }

    case 'trilobite': {
      // Трёхдольный овальный панцирь с цефалоном и сегментами торакса
      g.beginPath();
      g.ellipse(0, 0, r * 0.62, r * 0.9, 0, 0, TAU);
      g.fill();
      g.stroke();
      // Головной щит (полумесяц) и боковые шипы
      g.beginPath();
      g.arc(0, -r * 0.28, r * 0.6, Math.PI * 1.05, -0.05 * Math.PI);
      g.stroke();
      g.beginPath();
      g.moveTo(-r * 0.58, -r * 0.28);
      g.lineTo(-r * 0.72, r * 0.04);
      g.moveTo(r * 0.58, -r * 0.28);
      g.lineTo(r * 0.72, r * 0.04);
      g.stroke();
      // Осевая доля (рахис)
      g.beginPath();
      g.ellipse(0, r * 0.1, r * 0.2, r * 0.72, 0, 0, TAU);
      g.stroke();
      // Поперечные сегменты
      for (let i = -2; i <= 3; i++) {
        const sy = i * r * 0.19;
        const w = Math.sqrt(Math.max(0.1, 1 - (sy / (r * 0.9)) ** 2)) * r * 0.58;
        g.beginPath();
        g.moveTo(-w, sy);
        g.quadraticCurveTo(0, sy + r * 0.08, w, sy);
        g.stroke();
      }
      break;
    }

    case 'belemnite': {
      // Вытянутый ростр-стрела с конической фрагмоконовой полостью
      g.beginPath();
      g.moveTo(0, -r * 0.96);
      g.quadraticCurveTo(r * 0.26, -r * 0.15, r * 0.22, r * 0.88);
      g.lineTo(-r * 0.22, r * 0.88);
      g.quadraticCurveTo(-r * 0.26, -r * 0.15, 0, -r * 0.96);
      g.closePath();
      g.fill();
      g.stroke();
      // Продольная борозда и поперечные камеры у основания
      g.beginPath();
      g.moveTo(0, -r * 0.78);
      g.lineTo(0, r * 0.25);
      g.moveTo(-r * 0.16, r * 0.35);
      g.lineTo(0, r * 0.08);
      g.lineTo(r * 0.16, r * 0.35);
      g.stroke();
      for (let i = 0; i < 3; i++) {
        const cy = r * (0.45 + i * 0.14);
        g.beginPath();
        g.moveTo(-r * 0.17, cy);
        g.lineTo(r * 0.17, cy);
        g.stroke();
      }
      break;
    }

    case 'crinoid': {
      // Стебельчатая морская лилия с чашечкой и 5 перистыми лучами
      g.beginPath();
      g.moveTo(0, r * 0.2);
      g.lineTo(0, r * 0.92);
      g.stroke();
      for (let i = 0; i < 4; i++) {
        const sy = r * (0.38 + i * 0.15);
        g.beginPath();
        g.moveTo(-r * 0.1, sy);
        g.lineTo(r * 0.1, sy);
        g.stroke();
      }
      // Чашечка
      g.beginPath();
      g.moveTo(-r * 0.22, -r * 0.04);
      g.lineTo(0, r * 0.22);
      g.lineTo(r * 0.22, -r * 0.04);
      g.closePath();
      g.fill();
      g.stroke();
      // Веер из 5 перистых рук
      for (let i = -2; i <= 2; i++) {
        const a = -Math.PI / 2 + i * 0.42;
        const ex = Math.cos(a) * r * 0.92;
        const ey = Math.sin(a) * r * 0.92 + r * 0.08;
        g.beginPath();
        g.moveTo(i * r * 0.06, -r * 0.02);
        g.quadraticCurveTo(ex * 0.55, ey * 0.45, ex, ey);
        g.stroke();
        // Мелкие пиннулы
        const nx = -Math.sin(a) * r * 0.12;
        const ny = Math.cos(a) * r * 0.12;
        for (let k = 1; k <= 2; k++) {
          const t = k * 0.34;
          const px = ex * t;
          const py = ey * t;
          g.beginPath();
          g.moveTo(px - nx, py - ny);
          g.lineTo(px + nx, py + ny);
          g.stroke();
        }
      }
      break;
    }

    case 'tooth': {
      // Треугольный зуб с V-образным корнем и зазубренной кромкой
      g.beginPath();
      g.moveTo(-r * 0.7, -r * 0.62);
      g.quadraticCurveTo(0, -r * 0.36, r * 0.7, -r * 0.62);
      g.lineTo(r * 0.55, -r * 0.24);
      g.lineTo(0, r * 0.92);
      g.lineTo(-r * 0.55, -r * 0.24);
      g.closePath();
      g.fill();
      g.stroke();
      // Эмалевый гребень и граница корня
      g.beginPath();
      g.moveTo(-r * 0.52, -r * 0.24);
      g.quadraticCurveTo(0, -r * 0.08, r * 0.52, -r * 0.24);
      g.moveTo(0, -r * 0.12);
      g.lineTo(0, r * 0.74);
      g.stroke();
      break;
    }

    case 'fish': {
      // Скелет рыбы: череп, изогнутый позвоночник, рёбра, вильчатый хвост
      g.beginPath();
      g.moveTo(-r * 0.55, 0);
      g.quadraticCurveTo(-r * 0.05, -r * 0.16, r * 0.58, 0);
      g.stroke();
      // Череп
      g.beginPath();
      g.moveTo(-r * 0.92, -r * 0.04);
      g.lineTo(-r * 0.54, -r * 0.28);
      g.lineTo(-r * 0.5, r * 0.24);
      g.closePath();
      g.fill();
      g.stroke();
      // Глазница
      g.beginPath();
      g.arc(-r * 0.65, -r * 0.05, r * 0.08, 0, TAU);
      g.stroke();
      // Рёбра
      for (let i = -2; i <= 2; i++) {
        const rx = i * r * 0.16;
        const rh = r * (0.34 - Math.abs(i) * 0.06);
        g.beginPath();
        g.moveTo(rx, -rh);
        g.quadraticCurveTo(rx + r * 0.06, 0, rx, rh);
        g.stroke();
      }
      // Вильчатый хвостовой плавник
      g.beginPath();
      g.moveTo(r * 0.58, 0);
      g.lineTo(r * 0.92, -r * 0.38);
      g.moveTo(r * 0.58, 0);
      g.lineTo(r * 0.92, r * 0.38);
      g.moveTo(r * 0.68, -r * 0.1);
      g.lineTo(r * 0.86, 0);
      g.lineTo(r * 0.68, r * 0.1);
      g.stroke();
      break;
    }

    case 'coral': {
      // Дихотомически ветвящийся веерный коралл
      g.beginPath();
      g.moveTo(0, r * 0.9);
      g.lineTo(0, r * 0.28);
      // Левая и правая главные ветви
      g.moveTo(0, r * 0.32);
      g.lineTo(-r * 0.42, -r * 0.16);
      g.lineTo(-r * 0.72, -r * 0.56);
      g.moveTo(-r * 0.42, -r * 0.16);
      g.lineTo(-r * 0.22, -r * 0.68);
      g.moveTo(0, r * 0.32);
      g.lineTo(r * 0.42, -r * 0.16);
      g.lineTo(r * 0.72, -r * 0.56);
      g.moveTo(r * 0.42, -r * 0.16);
      g.lineTo(r * 0.22, -r * 0.68);
      // Центральный побег
      g.moveTo(0, r * 0.28);
      g.lineTo(0, -r * 0.45);
      g.lineTo(-r * 0.14, -r * 0.84);
      g.moveTo(0, -r * 0.45);
      g.lineTo(r * 0.14, -r * 0.84);
      g.stroke();
      // Полипы на концах (читаются при любом масштабе)
      const tips: [number, number][] = [
        [-0.72, -0.56], [-0.22, -0.68], [-0.14, -0.84],
        [0.14, -0.84], [0.22, -0.68], [0.72, -0.56],
      ];
      for (const [tx, ty] of tips) {
        g.beginPath();
        g.arc(tx * r, ty * r, r * 0.08, 0, TAU);
        g.fill();
        g.stroke();
      }
      break;
    }
  }
  g.restore();
}

/**
 * ECHO («Эхолокатор») — гидрографический поиск ископаемых пером над экраном.
 *
 * Управление:
 *   наведение пера над картой (hover, без касания) — включает эхо-линзу
 *   удержание линзы над нужным образцом              — каталогизирует находку
 *   касание экрана / увод пера / смена цели        — сбрасывает накопление
 */
export class Echo implements Scene {
  name = 'echo';

  private rng = makeRng(101);
  private shell = new Shell('echo', () => this.restart());
  private ctxRef: SceneContext | null = null;

  private specimens: Specimen[] = [];
  private targetQueue: number[] = [];
  private targetIdx = 0;

  private board = 1;
  private score = 0;
  private foundTotal = 0;
  private streak = 0;
  private maxTime = 60;
  private timeLeft = 60;
  private hasHovered = false;
  private wasHovering = false;
  private over = false;
  private boardClearT = 0;
  private contactHintT = 0;
  private timeSinceFind = 0;
  private pingTimer = 1.4;
  private t = 0;

  private lensX = 0;
  private lensY = 0;
  private lensR = 78;
  private dwell = 0;
  private dwellDuration = 0.75;
  private dwellingId = -1;
  private hoveredDecoyId = -1;

  private pings: SonarPing[] = [];

  // Кэш статичной батиметрической карты (перерисовывается только при смене сектора/размера)
  private chartCanvas: HTMLCanvasElement | null = null;
  private chartW = 0;
  private chartH = 0;
  private chartBoard = -1;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
  }

  suspend(ctx: SceneContext) {
    this.shell.pause(ctx);
    this.resetDwell();
    this.wasHovering = false;
  }

  exit(_ctx: SceneContext) {
    this.resetDwell();
    this.wasHovering = false;
  }

  private resetDwell() {
    this.dwell = 0;
    this.dwellingId = -1;
    this.hoveredDecoyId = -1;
  }

  private restart() {
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 7);
    this.board = 1;
    this.score = 0;
    this.foundTotal = 0;
    this.streak = 0;
    this.maxTime = 60;
    this.timeLeft = this.maxTime;
    this.hasHovered = false;
    this.wasHovering = false;
    this.over = false;
    this.boardClearT = 0;
    this.contactHintT = 0;
    this.timeSinceFind = 0;
    this.pingTimer = 1.2;
    this.t = 0;
    this.pings.length = 0;
    this.resetDwell();

    this.lensX = ctx.w / 2;
    this.lensY = ctx.h * 0.54;
    this.lensR = clamp(Math.min(ctx.w, ctx.h) * 0.21, 66, 94);

    ctx.r.camX = ctx.w / 2;
    ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1;
    ctx.r.camRot = 0;

    this.buildBoard(ctx.w, ctx.h, this.board);
    this.chartBoard = -1;

    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private buildBoard(w: number, h: number, board: number) {
    this.specimens.length = 0;
    this.targetQueue.length = 0;
    this.targetIdx = 0;
    this.resetDwell();

    const targetCount = board === 1 ? 2 : board <= 3 ? 3 : 4;
    const decoyCount = board === 1 ? 3 : Math.min(7, 3 + board);
    this.dwellDuration = clamp(0.72 + (board - 1) * 0.03, 0.72, 0.84);

    // Перемешиваем виды, чтобы цели не совпадали с приманками
    const pool = FOSSILS.map(f => f.kind);
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(this.rng() * (i + 1));
      const tmp = pool[i];
      pool[i] = pool[j];
      pool[j] = tmp;
    }

    const targetKinds = pool.slice(0, targetCount);
    const decoyPool = pool.slice(targetCount);

    const top = clamp(h * 0.17, 74, 90);
    const bottom = h - 26;
    const left = 34;
    const right = w - 34;
    const spanX = Math.max(80, right - left);
    const spanY = Math.max(80, bottom - top);

    const rBase = clamp(Math.min(w, h) * 0.062, 21, 28);
    const minDist = Math.max(rBase * 2.5, Math.min(spanX, spanY) * 0.22);

    const placePoint = (central: boolean): { x: number; y: number } => {
      for (let attempt = 0; attempt < 48; attempt++) {
        const rx = central ? 0.22 + this.rng() * 0.56 : 0.06 + this.rng() * 0.88;
        const ry = central ? 0.18 + this.rng() * 0.62 : 0.06 + this.rng() * 0.88;
        const x = left + spanX * rx;
        const y = top + spanY * ry;
        let ok = true;
        for (const s of this.specimens) {
          if (Math.hypot(s.x - x, s.y - y) < minDist) {
            ok = false;
            break;
          }
        }
        if (ok) return { x, y };
      }
      // Запасная раскладка с гарантированным шагом
      const idx = this.specimens.length;
      const cols = Math.max(2, Math.floor(spanX / minDist));
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      return {
        x: clamp(left + (col + 0.5) * (spanX / cols), left + rBase, right - rBase),
        y: clamp(top + (row + 0.5) * (spanY / 3), top + rBase, bottom - rBase),
      };
    };

    let nextId = 1;
    for (let i = 0; i < targetCount; i++) {
      const pos = placePoint(board === 1 && i === 0);
      const id = nextId++;
      this.specimens.push({
        id,
        kind: targetKinds[i],
        x: pos.x,
        y: pos.y,
        rot: (this.rng() - 0.5) * 0.5,
        r: rBase,
        isTarget: true,
        catalogued: false,
        reveal: 0,
        flash: 0,
      });
      this.targetQueue.push(id);
    }

    for (let i = 0; i < decoyCount; i++) {
      const pos = placePoint(false);
      const kind = decoyPool[i % decoyPool.length];
      this.specimens.push({
        id: nextId++,
        kind,
        x: pos.x,
        y: pos.y,
        rot: (this.rng() - 0.5) * 0.7,
        r: rBase * (0.94 + this.rng() * 0.12),
        isTarget: false,
        catalogued: false,
        reveal: 0,
        flash: 0,
      });
    }
  }

  private currentTarget(): Specimen | null {
    if (this.targetIdx >= this.targetQueue.length) return null;
    const id = this.targetQueue[this.targetIdx];
    return this.specimens.find(s => s.id === id) ?? null;
  }

  private ensureChartCache(w: number, h: number, board: number) {
    const cw = Math.max(1, Math.round(w));
    const ch = Math.max(1, Math.round(h));
    if (this.chartCanvas && this.chartW === cw && this.chartH === ch && this.chartBoard === board) {
      return;
    }
    this.chartW = cw;
    this.chartH = ch;
    this.chartBoard = board;
    if (!this.chartCanvas) this.chartCanvas = document.createElement('canvas');
    this.chartCanvas.width = cw;
    this.chartCanvas.height = ch;

    const g = this.chartCanvas.getContext('2d');
    if (!g) return;

    const rng = makeRng(board * 919 + cw * 13 + ch * 7);

    // Глубокий прусский фон морской карты
    const bg = g.createLinearGradient(0, 0, 0, ch);
    bg.addColorStop(0, '#0C1F2E');
    bg.addColorStop(0.55, '#10283A');
    bg.addColorStop(1, '#0E2434');
    g.fillStyle = bg;
    g.fillRect(0, 0, cw, ch);

    // Батиметрические зоны (изобаты)
    const centers = [
      { x: cw * (0.28 + rng() * 0.44), y: ch * (0.35 + rng() * 0.35) },
      { x: cw * (0.2 + rng() * 0.6), y: ch * (0.28 + rng() * 0.48) },
    ];
    for (let ring = 0; ring < 7; ring++) {
      const c = centers[ring % centers.length];
      const baseR = Math.min(cw, ch) * (0.14 + ring * 0.11);
      const p1 = rng() * TAU;
      const p2 = rng() * TAU;
      g.beginPath();
      const segs = 56;
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * TAU;
        const wob =
          1 +
          0.16 * Math.sin(a * 2 + p1) +
          0.09 * Math.cos(a * 3 + p2) +
          0.05 * Math.sin(a * 5 - p1);
        const px = c.x + Math.cos(a) * baseR * wob * 1.25;
        const py = c.y + Math.sin(a) * baseR * wob * 0.82;
        if (i === 0) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.closePath();
      g.fillStyle = ring % 2 === 0 ? 'rgba(36, 85, 104, 0.12)' : 'rgba(16, 40, 58, 0.14)';
      g.fill();
      g.strokeStyle = ring % 3 === 0 ? 'rgba(158, 216, 255, 0.14)' : 'rgba(36, 85, 104, 0.48)';
      g.lineWidth = ring % 3 === 0 ? 1.1 : 0.9;
      g.stroke();
    }

    // Гидрографическая координатная сетка
    const step = clamp(Math.round(Math.min(cw, ch) / 5.5), 54, 84);
    g.strokeStyle = 'rgba(235, 242, 234, 0.055)';
    g.lineWidth = 1;
    g.beginPath();
    for (let x = step; x < cw; x += step) {
      g.moveTo(x + 0.5, 0);
      g.lineTo(x + 0.5, ch);
    }
    for (let y = step; y < ch; y += step) {
      g.moveTo(0, y + 0.5);
      g.lineTo(cw, y + 0.5);
    }
    g.stroke();

    // Промеры глубин (типографика научной карты)
    g.fillStyle = 'rgba(158, 216, 255, 0.22)';
    g.font = '600 9.5px "Inter", "Segoe UI", system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const baseDepth = 320 + (board - 1) * 180;
    for (let i = 0; i < 6; i++) {
      const dx = cw * (0.14 + rng() * 0.72);
      const dy = ch * (0.22 + rng() * 0.68);
      const depth = baseDepth + Math.floor(rng() * 140);
      g.fillText(`−${depth}м`, dx, dy);
    }

    // Небольшая роза ветров в правом нижнем углу
    const rx = cw - 34;
    const ry = ch - 30;
    g.save();
    g.translate(rx, ry);
    g.strokeStyle = 'rgba(235, 242, 234, 0.18)';
    g.lineWidth = 1;
    g.beginPath();
    g.arc(0, 0, 14, 0, TAU);
    g.moveTo(0, -18);
    g.lineTo(0, 18);
    g.moveTo(-18, 0);
    g.lineTo(18, 0);
    g.stroke();
    g.fillStyle = 'rgba(158, 216, 255, 0.35)';
    g.font = '700 8px "Inter", "Segoe UI", system-ui, sans-serif';
    g.fillText('С', 0, -23);
    g.restore();
  }

  update(ctx: SceneContext, dt: number) {
    this.t += dt;
    if (!this.shell.update(ctx, dt)) {
      this.resetDwell();
      this.wasHovering = false;
      return;
    }

    if (this.over) return;

    const { r, audio } = ctx;
    const surface = ctx.input.surface;
    const isHover = surface.phase === 'hover';
    const isContact = surface.phase === 'contact';

    if (this.contactHintT > 0) this.contactHintT = Math.max(0, this.contactHintT - dt);

    // Анимация эхо-пингов и затухания вспышек
    for (let i = this.pings.length - 1; i >= 0; i--) {
      const p = this.pings[i];
      p.t += dt;
      if (p.t >= p.maxT) this.pings.splice(i, 1);
    }
    for (const s of this.specimens) {
      if (s.flash > 0) s.flash = Math.max(0, s.flash - dt * 2.2);
    }

    // Переход на следующий сектор после короткой паузы на празднование
    if (this.boardClearT > 0) {
      this.boardClearT -= dt;
      this.resetDwell();
      if (this.boardClearT <= 0) {
        this.board++;
        this.buildBoard(ctx.w, ctx.h, this.board);
        this.chartBoard = -1;
        this.timeSinceFind = 0;
        this.pingTimer = 0.8;
      }
      return;
    }

    // Таймер экспедиции не тикает до первого наведения пера (hover)
    if (isHover && !this.hasHovered) {
      this.hasHovered = true;
      this.lensX = clamp(surface.x * ctx.w, 0, ctx.w);
      this.lensY = clamp(surface.y * ctx.h, 0, ctx.h);
    }

    if (this.hasHovered) {
      this.timeLeft -= dt;
      this.timeSinceFind += dt;
      if (this.timeLeft <= 0) {
        this.timeLeft = 0;
        this.over = true;
        this.resetDwell();
        this.shell.finish(ctx, {
          title: 'ЭКСПЕДИЦИЯ ЗАВЕРШЕНА',
          score: this.score,
          note: `сектор ${this.board} · образцов ${this.foundTotal}`,
          win: this.foundTotal >= 4,
        });
        return;
      }
    }

    const target = this.currentTarget();

    // Мягкий периодический сонарный ориентир в районе текущей цели
    if (target && this.hasHovered) {
      this.pingTimer -= dt;
      if (this.pingTimer <= 0) {
        this.pingTimer = this.timeSinceFind > 4.5 ? 1.5 : 2.5;
        const ox = Math.cos(this.t * 1.7 + target.id) * 14;
        const oy = Math.sin(this.t * 1.3 + target.id) * 14;
        this.pings.push({
          x: target.x + ox,
          y: target.y + oy,
          t: 0,
          maxT: 1.25,
          maxR: this.lensR * 0.95,
          color: '#9ED8FF',
        });
      }
    }

    // Истинный hover обязателен для работы линзы и накопления dwell
    if (!isHover) {
      this.resetDwell();
      this.wasHovering = false;
      if (isContact) this.contactHintT = 0.85;
      for (const s of this.specimens) {
        s.reveal = damp(s.reveal, 0, 0.08, dt);
      }
      return;
    }

    const rawX = clamp(surface.x * ctx.w, 0, ctx.w);
    const rawY = clamp(surface.y * ctx.h, 0, ctx.h);
    if (!this.wasHovering) {
      this.lensX = rawX;
      this.lensY = rawY;
    } else {
      this.lensX = damp(this.lensX, rawX, 0.018, dt);
      this.lensY = damp(this.lensY, rawY, 0.018, dt);
    }
    this.wasHovering = true;

    const baseR = clamp(Math.min(ctx.w, ctx.h) * 0.21, 66, 94);
    const dist = Number.isFinite(surface.distance) ? clamp(surface.distance, 0, 1) : 0.4;
    this.lensR = baseR * (0.94 + (1 - dist) * 0.12);

    // Плавное проявление образцов в пределах линзы
    let decoyHit = -1;
    for (const s of this.specimens) {
      const d = Math.hypot(s.x - this.lensX, s.y - this.lensY);
      const vis = s.catalogued ? 1 : clamp(1 - (d - s.r * 0.4) / this.lensR, 0, 1);
      s.reveal = damp(s.reveal, vis, 0.05, dt);
      if (!s.isTarget && d < s.r + 16) decoyHit = s.id;
    }
    this.hoveredDecoyId = decoyHit;

    // Проверка удержания над совпадающим образцом
    if (target && !target.catalogued) {
      const distToTarget = Math.hypot(target.x - this.lensX, target.y - this.lensY);
      const lockR = target.r + 22;
      if (distToTarget <= lockR) {
        if (this.dwellingId !== target.id) {
          this.dwell = 0;
          this.dwellingId = target.id;
          audio.tick();
        }
        // Чуть быстрее при точном наведении в центр образца
        const precision = distToTarget < target.r * 0.85 ? 1.15 : 1.0;
        this.dwell = Math.min(1, this.dwell + (dt * precision) / this.dwellDuration);

        if (this.dwell >= 1) {
          target.catalogued = true;
          target.flash = 1;
          this.dwell = 0;
          this.dwellingId = -1;
          this.foundTotal++;
          this.streak++;
          this.timeSinceFind = 0;

          const pts = 150 + Math.min(4, this.streak - 1) * 40 + (this.board - 1) * 30;
          this.score += pts;
          ctx.save.coins += 2;
          audio.pickup();
          ctx.input.vibrate(14);

          r.burst(target.x, target.y, 18, 175, '#A0F2DB', 0.55);
          r.popup(target.x, target.y - target.r - 8, `+${pts}`, '#A0F2DB', 16);
          this.pings.push({
            x: target.x,
            y: target.y,
            t: 0,
            maxT: 0.75,
            maxR: target.r * 2.6,
            color: '#A0F2DB',
          });

          this.targetIdx++;
          if (this.targetIdx >= this.targetQueue.length) {
            this.boardClearT = 1.15;
            this.timeLeft = Math.min(this.maxTime, this.timeLeft + 6);
            const boardBonus = 250 + this.board * 50;
            this.score += boardBonus;
            ctx.save.coins += 5;
            audio.win();
            r.popup(ctx.w / 2, ctx.h * 0.42, `СЕКТОР ${this.board} ИЗУЧЕН  +6с`, '#9ED8FF', 18);
          }
        }
      } else {
        this.dwell = 0;
        this.dwellingId = -1;
      }
    } else {
      this.dwell = 0;
      this.dwellingId = -1;
    }
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w;
    const h = ctx.h;

    this.ensureChartCache(w, h, this.board);

    // 1. Статичная батиметрическая карта
    g.save();
    g.setTransform(r.dpr, 0, 0, r.dpr, 0, 0);
    if (this.chartCanvas) g.drawImage(this.chartCanvas, 0, 0, w, h);
    g.restore();

    r.camera();

    const surface = ctx.input.surface;
    const isHover = surface.phase === 'hover' && this.shell.phase === 'playing';
    const target = this.currentTarget();

    // 2. Мягкие ориентиры на карте: слабые отметки донных аномалий и сонарные пинги
    for (const s of this.specimens) {
      if (s.catalogued) continue;
      const pulse = 0.5 + 0.5 * Math.sin(this.t * 2.4 + s.id * 1.3);
      g.save();
      g.translate(s.x, s.y);
      g.strokeStyle = 'rgba(158, 216, 255, 0.16)';
      g.lineWidth = 1;
      g.setLineDash([3, 4]);
      g.beginPath();
      g.arc(0, 0, s.r * (0.72 + pulse * 0.08), 0, TAU);
      g.stroke();
      g.setLineDash([]);
      // Перекрестие-отметка на осадке
      g.strokeStyle = 'rgba(235, 242, 234, 0.12)';
      g.beginPath();
      g.moveTo(-4, 0); g.lineTo(4, 0);
      g.moveTo(0, -4); g.lineTo(0, 4);
      g.stroke();
      g.restore();
    }

    for (const p of this.pings) {
      const k = p.t / p.maxT;
      const rad = p.maxR * (0.2 + 0.8 * k);
      g.save();
      g.globalAlpha = (1 - k) * 0.45;
      g.strokeStyle = p.color;
      g.lineWidth = 1.6;
      g.beginPath();
      g.arc(p.x, p.y, rad, 0, TAU);
      g.stroke();
      g.restore();
    }

    // 3. Освещённое окно эхо-линзы (только в фазе hover)
    if (isHover) {
      r.glow(this.lensX, this.lensY, this.lensR * 1.18, '#9ED8FF', 0.16);
      g.save();
      g.beginPath();
      g.arc(this.lensX, this.lensY, this.lensR, 0, TAU);
      g.fillStyle = 'rgba(16, 56, 78, 0.34)';
      g.fill();
      g.restore();
    }

    // 4. Гравированные ископаемые (проявляются линзой или уже каталогизированы)
    for (const s of this.specimens) {
      if (!s.catalogued && s.reveal <= 0.02) continue;
      g.save();
      g.translate(s.x, s.y);
      g.rotate(s.rot);

      if (s.catalogued) {
        g.globalAlpha = 0.72;
        drawFossilGlyph(
          g,
          s.kind,
          0,
          0,
          s.r * 0.88,
          '#A0F2DB',
          'rgba(160, 242, 219, 0.14)',
          1.5,
        );
        // Печать каталога (морское стекло)
        g.rotate(-s.rot);
        g.strokeStyle = '#A0F2DB';
        g.lineWidth = 1.6;
        g.beginPath();
        g.arc(0, 0, s.r + 4, 0, TAU);
        g.stroke();
      } else {
        const alpha = clamp(s.reveal, 0, 1);
        g.globalAlpha = alpha;
        const isMatch = !!target && s.kind === target.kind && s.isTarget;
        const stroke = isMatch ? '#EBF2EA' : '#FFAE73';
        const fill = isMatch ? 'rgba(158, 216, 255, 0.16)' : 'rgba(255, 174, 115, 0.1)';
        drawFossilGlyph(g, s.kind, 0, 0, s.r * 0.92, stroke, fill, isMatch ? 1.85 : 1.45);

        g.rotate(-s.rot);
        if (isMatch) {
          // Сплошная двойная рамка совпадения (читается и при дальтонизме)
          g.strokeStyle = 'rgba(158, 216, 255, 0.65)';
          g.lineWidth = 1.3;
          g.beginPath();
          g.arc(0, 0, s.r + 5, 0, TAU);
          g.stroke();
        } else {
          // Пунктирная рамка + знак «×» для приманки
          g.strokeStyle = 'rgba(255, 174, 115, 0.55)';
          g.lineWidth = 1.2;
          g.setLineDash([4, 4]);
          g.beginPath();
          g.arc(0, 0, s.r + 4, 0, TAU);
          g.stroke();
          g.setLineDash([]);
          if (this.hoveredDecoyId === s.id) {
            g.strokeStyle = '#FFAE73';
            g.lineWidth = 1.6;
            const cr = 5;
            g.beginPath();
            g.moveTo(s.r - cr, -s.r - cr);
            g.lineTo(s.r + cr, -s.r + cr);
            g.moveTo(s.r + cr, -s.r - cr);
            g.lineTo(s.r - cr, -s.r + cr);
            g.stroke();
          }
        }
      }
      g.restore();
    }

    // 5. Контур эхо-линзы, шкала удержания (dwell) и компас подсказки
    if (isHover) {
      g.save();
      // Внешнее гравированное кольцо линзы
      g.strokeStyle = this.dwellingId !== -1 ? '#A0F2DB' : '#9ED8FF';
      g.lineWidth = 1.8;
      g.beginPath();
      g.arc(this.lensX, this.lensY, this.lensR, 0, TAU);
      g.stroke();

      // Деления шкалы на ободе линзы
      g.strokeStyle = 'rgba(235, 242, 234, 0.35)';
      g.lineWidth = 1;
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * TAU + this.t * 0.15;
        const r0 = this.lensR - 5;
        const r1 = this.lensR + (i % 3 === 0 ? 4 : 1);
        g.beginPath();
        g.moveTo(this.lensX + Math.cos(a) * r0, this.lensY + Math.sin(a) * r0);
        g.lineTo(this.lensX + Math.cos(a) * r1, this.lensY + Math.sin(a) * r1);
        g.stroke();
      }

      // Центральный прицел
      g.strokeStyle = 'rgba(235, 242, 234, 0.5)';
      g.lineWidth = 1.2;
      g.beginPath();
      g.moveTo(this.lensX - 7, this.lensY); g.lineTo(this.lensX - 2, this.lensY);
      g.moveTo(this.lensX + 2, this.lensY); g.lineTo(this.lensX + 7, this.lensY);
      g.moveTo(this.lensX, this.lensY - 7); g.lineTo(this.lensX, this.lensY - 2);
      g.moveTo(this.lensX, this.lensY + 2); g.lineTo(this.lensX, this.lensY + 7);
      g.stroke();

      // Прогрессивное кольцо удержания (dwell)
      if (this.dwell > 0 && this.dwellingId !== -1) {
        const dwTarget = this.specimens.find(s => s.id === this.dwellingId);
        const cx = dwTarget ? dwTarget.x : this.lensX;
        const cy = dwTarget ? dwTarget.y : this.lensY;
        const dr = dwTarget ? dwTarget.r + 11 : 30;
        g.strokeStyle = 'rgba(160, 242, 219, 0.24)';
        g.lineWidth = 4;
        g.beginPath();
        g.arc(cx, cy, dr, 0, TAU);
        g.stroke();

        g.strokeStyle = '#A0F2DB';
        g.lineCap = 'round';
        g.lineWidth = 4.5;
        g.beginPath();
        g.arc(cx, cy, dr, -Math.PI / 2, -Math.PI / 2 + TAU * clamp(this.dwell, 0, 1));
        g.stroke();
        g.lineCap = 'butt';
      }

      // Мягкая дуга-пеленг к цели, если поиск затянулся (> 5 с)
      if (target && this.timeSinceFind > 5.0 && this.dwellingId === -1) {
        const dx = target.x - this.lensX;
        const dy = target.y - this.lensY;
        if (Math.hypot(dx, dy) > this.lensR * 0.85) {
          const ang = Math.atan2(dy, dx);
          g.strokeStyle = 'rgba(158, 216, 255, 0.72)';
          g.lineWidth = 3;
          g.lineCap = 'round';
          g.beginPath();
          g.arc(this.lensX, this.lensY, this.lensR + 8, ang - 0.28, ang + 0.28);
          g.stroke();
          g.lineCap = 'butt';
        }
      }
      g.restore();
    }

    r.drawParticles();
    r.restore();
    r.drawPopups();

    // 6. HUD: карточка искомого силуэта, таймер, счёт, подсказка до первого hover
    r.ui();

    // Слева: карточка текущего образца с точным силуэтом
    const narrow = w < 480;
    const cardW = narrow ? 142 : Math.min(226, w - 230);
    const cardH = 52;
    r.panel(10, 10, Math.max(138, cardW), cardH, 12, 0.72);
    if (target) {
      const meta = FOSSIL_BY_KIND[target.kind];
      drawFossilGlyph(g, target.kind, narrow ? 32 : 38, 36, narrow ? 16 : 19, '#9ED8FF', 'rgba(158, 216, 255, 0.16)', 1.5);
      r.text('ОБРАЗЕЦ', narrow ? 54 : 66, 22, 9, '#9ED8FF', 'left', 700);
      r.text(narrow ? meta.short.toUpperCase() : meta.name, narrow ? 54 : 66, 39, narrow ? 11.5 : 13, '#EBF2EA', 'left', 800);
    } else {
      r.text(`СЕКТОР ${this.board}`, 22, 36, 13, '#A0F2DB', 'left', 800);
    }

    // По центру (левее кнопки паузы): таймер и прогресс сектора
    const rightReserve = 64;
    const hudRight = w - rightReserve;
    const midX = narrow ? 10 + cardW + (hudRight - 70 - (10 + cardW)) / 2 : clamp(w * 0.54, 185, hudRight - 95);
    const barW = narrow ? 56 : 84;
    const timerColor = !this.hasHovered
      ? '#9ED8FF'
      : this.timeLeft <= 10
        ? '#FFAE73'
        : '#EBF2EA';
    const timeStr = `${Math.ceil(this.timeLeft)} с`;
    r.label(timeStr, midX, 24, narrow ? 16 : 18, timerColor, 'center', 800);
    r.bar(midX - barW / 2, 39, barW, 5, this.timeLeft / this.maxTime, timerColor, 'rgba(235,242,234,0.14)');

    // Справа (до кнопки паузы): счёт и цель сектора
    const doneOnBoard = Math.min(this.targetIdx, this.targetQueue.length);
    const totalOnBoard = this.targetQueue.length;
    r.label(String(this.score), hudRight - 4, 22, narrow ? 15.5 : 17, '#EBF2EA', 'right', 800);
    r.text(
      narrow ? `С${this.board} · ${doneOnBoard}/${totalOnBoard}` : `Сектор ${this.board} · ${doneOnBoard}/${totalOnBoard}`,
      hudRight - 4,
      40,
      10.5,
      '#A0F2DB',
      'right',
      600,
    );

    // Подсказка до первого наведения (таймер при этом стоит)
    if (this.shell.phase === 'playing' && !this.hasHovered && !this.over) {
      const pw = Math.min(w - 32, 340);
      const px = (w - pw) / 2;
      const py = h - 66;
      r.panel(px, py, pw, 44, 12, 0.78);
      r.text('Наведи перо над картой, не касаясь экрана', w / 2, py + 16, 12.5, '#EBF2EA', 'center', 700);
      r.text('Таймер пойдёт после первого наведения', w / 2, py + 32, 10.5, '#9ED8FF', 'center', 500);
    } else if (this.shell.phase === 'playing' && this.contactHintT > 0) {
      const pw = Math.min(w - 40, 290);
      const px = (w - pw) / 2;
      const py = h - 56;
      r.panel(px, py, pw, 34, 10, 0.8);
      r.text('Приподними перо · работает только наведение', w / 2, py + 17, 11.5, '#FFAE73', 'center', 700);
    }

    r.restore();
    this.shell.render(ctx);
  }
}
