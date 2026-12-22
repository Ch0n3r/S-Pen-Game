import { Scene, SceneContext, owns } from '../core/Engine';
import { t } from '../core/i18n';
import { duel } from '../core/Duel';
import { Shell } from '../core/Shell';
import { clamp, damp, makeRng, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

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
  { kind: 'ammonite',  get name() { return t('АММОНИТ'); },      get short() { return t('Аммонит'); } },
  { kind: 'trilobite', get name() { return t('ТРИЛОБИТ'); },     get short() { return t('Трилобит'); } },
  { kind: 'belemnite', get name() { return t('БЕЛЕМНИТ'); },     get short() { return t('Белемнит'); } },
  { kind: 'crinoid',   get name() { return t('МОРСКАЯ ЛИЛИЯ'); }, get short() { return t('Лилия'); } },
  { kind: 'tooth',     get name() { return t('ЗУБ АКУЛЫ'); },    get short() { return t('Зуб'); } },
  { kind: 'fish',      get name() { return t('СКЕЛЕТ РЫБЫ'); },  get short() { return t('Скелет'); } },
  { kind: 'coral',     get name() { return t('ВЕЕРНЫЙ КОРАЛЛ'); }, get short() { return t('Коралл'); } },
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

// Keep one wide chart in solo and duel. Each viewport fits it uniformly;
// only local input/rendering use that fit, never the shared simulation.
const CHART_W = 700;
const CHART_H = 300;
const CHART_COLUMNS = 5;
const CHART_ROWS = 3;
const CHART_DIAGONAL = Math.hypot(CHART_W, CHART_H);
const BASE_TIME = 60;
const TIME_BONUS = 12;
const WIDE_LENS = 1;
const FAST_FOCUS = 2;
const EXTRA_TIME = 4;
const SILT_LOCK = 0.2;
const SURGE_TIME = 1.5;
const SURGE_RADIUS = 110;
const AMBER_COINS = 7;
const HYDRO_DELAY = 4.5;
const NET_INTERVAL = 45;
const PEER_LENS_HALF = 0.022;
const LENS_TIMEOUT = 235;
const BLUE = '#9ED8FF';
const MINT = PALETTE.seaGlass;
const VIOLET = '#C9B6FF';
const AMBER = '#FFD58A';
const COPPER = PALETTE.copper;
const SOLID: number[] = [];
const FOSSIL_DASH = [4, 5];
const PLUME_DASH = [2, 9];
const SURGE_DASH = [5, 6];
const PEER_DASH = [7, 5];

type Seat = 0 | 1;
type SpecimenRole = 'target' | 'decoy' | 'amber';

interface Specimen {
  id: number;
  kind: FossilKind;
  x: number;
  y: number;
  rot: number;
  r: number;
  role: SpecimenRole;
  owner: Seat | -1;
  silt: number;
  slowSettle: boolean;
  reveal: number;
  flash: number;
}

interface Pilot {
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  distance: number;
  on: boolean;
  stroke: number;
  perks: number;
  scan: number;
  dwell: number;
  decoy: number;
  warning: number;
  score: number;
  streak: number;
  finds: number;
  coins: number;
  surge: { x: number; y: number; time: number };
}

interface Plume {
  anchorX: number;
  anchorY: number;
  x: number;
  y: number;
  rx: number;
  ry: number;
  phase: number;
  rate: number;
}

type LensWire = [x: number, y: number, distance: number, on: boolean, perks: number];
type PilotWire = [score: number, streak: number, finds: number, coins: number,
  scan: number, dwell: number, decoy: number, warning: number, x: number, y: number, surge: number];
type BedWire = [owner: Seat | -1, silt: number, reveal: number, slow: boolean];

const unit = (n: number) => Math.round(n * 1000) / 1000;
const cs = (seconds: number) => Math.round(seconds * 100);
const between = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const integer = (n: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): n is number =>
  between(n, min, max) && Number.isSafeInteger(n);

function isLensWire(v: unknown): v is LensWire {
  return Array.isArray(v) && v.length === 5 && between(v[0], 0, 1) && between(v[1], 0, 1)
    && between(v[2], 0, 1) && typeof v[3] === 'boolean' && integer(v[4], 0, 7);
}

function isPilotWire(v: unknown, specimenCount: number): v is PilotWire {
  return Array.isArray(v) && v.length === 11 && integer(v[0]) && integer(v[1]) && integer(v[2]) && integer(v[3])
    && (v[4] === -1 || integer(v[4], 1, specimenCount)) && between(v[5], 0, 1)
    && (v[6] === -1 || integer(v[6], 1, specimenCount)) && between(v[7], 0, 1)
    && between(v[8], 0, 1) && between(v[9], 0, 1) && integer(v[10], 0, cs(SURGE_TIME));
}

function isBedWire(v: unknown): v is BedWire {
  return Array.isArray(v) && v.length === 4 && integer(v[0], -1, 1) && between(v[1], 0, 1)
    && between(v[2], 0, 1) && typeof v[3] === 'boolean';
}

function makePilot(): Pilot {
  return {
    x: CHART_W / 2, y: CHART_H / 2, prevX: CHART_W / 2, prevY: CHART_H / 2,
    distance: 0.4, on: false, stroke: 0, perks: 0, scan: -1, dwell: 0, decoy: -1, warning: 0,
    score: 0, streak: 0, finds: 0, coins: 0, surge: { x: 0, y: 0, time: 0 },
  };
}

const lensBoost = (p: Pilot) => (p.perks & WIDE_LENS) !== 0 ? 1.28 : 1;
const lensRadius = (p: Pilot, distance = p.distance) => 77 * (0.94 + (1 - distance) * 0.12) * lensBoost(p);
const lockRadius = (s: Specimen) => s.r + 12;
const targetCountFor = (board: number) => board === 1 ? 2 : board <= 3 ? 3 : 4;
const decoyCountFor = (board: number) => board === 1 ? 3 : Math.min(7, 3 + board);

function resetScan(p: Pilot) {
  p.scan = p.decoy = -1;
  p.dwell = p.warning = 0;
}

function dropLens(p: Pilot) {
  p.on = false;
  resetScan(p);
}

function shuffle<T>(items: T[], rng: () => number) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const item = items[i];
    items[i] = items[j];
    items[j] = item;
  }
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

  private shell = new Shell('echo', () => this.restart(), () => this.revive());
  private ctxRef: SceneContext | null = null;
  private seed = 1;
  private linked = false;
  private seat: Seat = 0;
  private pilots: [Pilot, Pilot] = [makePilot(), makePilot()];
  private peerView = { x: CHART_W / 2, y: CHART_H / 2, distance: 0.4, active: false };
  private sentSeq = 0;
  private receivedSeq = 0;
  private receivedAt = -Infinity;
  private nextPacketAt = -Infinity;
  private hostPlaying = false;

  private specimens: Specimen[] = [];
  private plumes: Plume[] = [];
  private pings: SonarPing[] = [];
  private amber: Specimen | null = null;
  private amberFrom = 0;
  private amberUntil = 0;
  private board = 1;
  private targetIdx = 0;
  private maxTime = BASE_TIME;
  private timeLeft = BASE_TIME;
  private hasHovered = false;
  private over = false;
  private boardClearT = 0;
  private boardAge = 0;
  private contactHintT = 0;
  private timeSinceFind = 0;
  private pingTimer = 1.2;
  private blastT = 0;
  private hydroPhase = 0;
  private t = 0;

  private view = { x: 0, y: 0, scale: 1, w: -1, h: -1, linked: false };
  private chartCanvas: HTMLCanvasElement | null = null;
  private chartBoard = -1;

  private get self() { return this.pilots[this.seat]; }
  private get peer() { return this.pilots[this.seat === 0 ? 1 : 0]; }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
    duel.on(this.onDuelMessage);
  }

  suspend(ctx: SceneContext) {
    this.shell.pause(ctx);
    this.closeLocalLens();
  }

  exit(_ctx: SceneContext) {
    this.closeLocalLens();
    duel.off(this.onDuelMessage);
    this.ctxRef = null;
  }

  private closeLocalLens() {
    const wasOn = this.self.on;
    dropLens(this.self);
    if (this.linked && duel.connected && duel.seed === this.seed) {
      if (this.seat === 1 && wasOn) this.sendHover(true);
      else if (this.seat === 0) this.sendChart(false, 'hold');
    }
  }

  private restart() {
    const ctx = this.ctxRef;
    if (!ctx) return;
    this.linked = duel.connected;
    this.seat = this.linked && !duel.isHost ? 1 : 0;
    this.seed = this.linked ? duel.seed : Date.now() >>> 0;
    const perks = (owns(ctx.save, 'echo_lens') ? WIDE_LENS : 0)
      | (owns(ctx.save, 'echo_focus') ? FAST_FOCUS : 0)
      | (owns(ctx.save, 'echo_time') ? EXTRA_TIME : 0);
    this.pilots = [makePilot(), makePilot()];
    this.peerView.active = false;
    this.self.perks = perks;
    this.sentSeq = this.receivedSeq = 0;
    this.nextPacketAt = this.receivedAt = -Infinity;
    this.hostPlaying = false;
    this.maxTime = BASE_TIME + ((perks & EXTRA_TIME) ? TIME_BONUS : 0);
    this.timeLeft = this.maxTime;
    this.hasHovered = this.over = false;
    this.contactHintT = this.blastT = this.t = 0;

    ctx.r.camZoom = 1;
    ctx.r.camRot = 0;
    this.view.w = -1;
    this.layout(ctx);
    this.buildBoard(1);
    this.shell.score = () => this.self.score;
    this.shell.begin(ctx);
  }

  private revive() {
    if (!this.ctxRef || !this.over || duel.connected) return;
    this.linked = false;
    this.over = false;
    this.timeLeft += 18;
    this.contactHintT = 0;
    dropLens(this.self);
    for (const p of this.pilots) p.surge.time = 0;
    for (const s of this.specimens) {
      if (s.owner !== -1 || (s.role === 'amber' && !this.amberOpen())) continue;
      s.silt = 0;
      s.slowSettle = (this.self.perks & FAST_FOCUS) !== 0;
      s.reveal = 1;
    }
    this.blastT = 2.1;
    this.pings.push({ x: CHART_W / 2, y: CHART_H / 2, t: 0, maxT: 1.1, maxR: CHART_DIAGONAL / 2, color: MINT });
  }

  private layout(ctx: SceneContext) {
    if (this.view.w === ctx.w && this.view.h === ctx.h && this.view.linked === this.linked) return;
    this.view.w = ctx.w;
    this.view.h = ctx.h;
    this.view.linked = this.linked;
    const top = this.linked ? 110 : 72;
    const availableH = Math.max(1, ctx.h - top - 52);
    const scale = Math.max(0.001, Math.min((ctx.w - 16) / CHART_W, availableH / CHART_H));
    this.view.scale = scale;
    this.view.x = (ctx.w - CHART_W * scale) / 2;
    this.view.y = top + (availableH - CHART_H * scale) / 2;
    ctx.r.camX = ctx.w / 2;
    ctx.r.camY = ctx.h / 2;
  }

  private buildBoard(board: number) {
    const rng = makeRng(this.seed ^ Math.imul(board, 0x9e3779b9));
    const targetCount = targetCountFor(board);
    const decoyCount = decoyCountFor(board);
    const pool = FOSSILS.map(f => f.kind);
    const cells = Array.from({ length: CHART_COLUMNS * CHART_ROWS }, (_, i) => i);
    shuffle(pool, rng);
    shuffle(cells, rng);
    if (board === 1) {
      const middleRow = Math.floor(CHART_ROWS / 2) * CHART_COLUMNS;
      const central = cells.findIndex(i => i > middleRow && i < middleRow + CHART_COLUMNS - 1);
      const first = cells[0];
      cells[0] = cells[central];
      cells[central] = first;
    }

    this.board = board;
    this.chartBoard = -1;
    this.targetIdx = 0;
    this.boardClearT = this.boardAge = this.timeSinceFind = this.hydroPhase = this.blastT = 0;
    this.pingTimer = 1.2;
    this.specimens.length = this.plumes.length = this.pings.length = 0;
    for (const p of this.pilots) {
      resetScan(p);
      p.prevX = p.x;
      p.prevY = p.y;
      p.surge.time = 0;
    }
    for (let i = 0; i < targetCount + decoyCount + (board > 1 ? 1 : 0); i++) {
      const role = i < targetCount ? 'target' : i < targetCount + decoyCount ? 'decoy' : 'amber';
      const cell = cells[i];
      const kind = role === 'target' ? pool[i] : role === 'amber' ? pool[Math.floor(rng() * pool.length)]
        : pool[targetCount + (i - targetCount) % (pool.length - targetCount)];
      this.specimens.push({
        id: i + 1, kind, role, owner: -1,
        x: (cell % CHART_COLUMNS + 0.5) * CHART_W / CHART_COLUMNS + (rng() - 0.5) * 34,
        y: (Math.floor(cell / CHART_COLUMNS) + 0.5) * CHART_H / CHART_ROWS + (rng() - 0.5) * 14,
        rot: (rng() - 0.5) * 0.65, r: 20 + rng() * 2,
        silt: board > 1 ? 1 : 0, slowSettle: false, reveal: 0, flash: 0,
      });
    }
    this.amber = board > 1 ? this.specimens[this.specimens.length - 1] : null;
    if (this.amber) {
      this.amberFrom = 2.8 + rng() * 1.8;
      this.amberUntil = this.amberFrom + 9.5;
    }
    for (let i = 0; i < Math.min(3, board - 1); i++) {
      const anchorX = (0.2 + rng() * 0.6) * CHART_W;
      const anchorY = (0.2 + rng() * 0.6) * CHART_H;
      this.plumes.push({
        anchorX, anchorY, x: anchorX, y: anchorY,
        rx: 65 + rng() * 32, ry: 49 + rng() * 26,
        phase: rng() * TAU, rate: 0.26 + rng() * 0.13,
      });
    }
    this.movePlumes();
  }

  private currentTarget() {
    return this.targetIdx < targetCountFor(this.board) ? this.specimens[this.targetIdx] : null;
  }

  private amberOpen() {
    return this.amber !== null && this.amber.owner === -1 && this.boardClearT <= 0
      && this.boardAge >= this.amberFrom && this.boardAge < this.amberUntil;
  }

  private ensureChartCache() {
    if (this.chartCanvas && this.chartBoard === this.board) return;
    const cw = CHART_W;
    const ch = CHART_H;
    this.chartBoard = this.board;
    if (!this.chartCanvas) this.chartCanvas = document.createElement('canvas');
    this.chartCanvas.width = cw;
    this.chartCanvas.height = ch;

    const g = this.chartCanvas.getContext('2d');
    if (!g) return;

    const rng = makeRng(this.seed ^ Math.imul(this.board, 919));

    // Глубокий прусский фон морской карты
    const bg = g.createLinearGradient(0, 0, 0, ch);
    bg.addColorStop(0, '#0C1F2E');
    bg.addColorStop(0.55, PALETTE.ink);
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
    const baseDepth = 320 + (this.board - 1) * 180;
    for (let i = 0; i < 6; i++) {
      const dx = cw * (0.14 + rng() * 0.72);
      const dy = ch * (0.22 + rng() * 0.68);
      const depth = baseDepth + Math.floor(rng() * 140);
      g.fillText(t("−{0}м", { 0: (depth) }), dx, dy);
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
    g.fillText(t('С'), 0, -23);
    g.restore();
  }

  update(ctx: SceneContext, dt: number) {
    const playing = this.shell.update(ctx, dt) && !this.over;
    if (this.linked && !duel.connected) {
      this.linked = false;
      dropLens(this.peer);
      dropLens(this.self);
    }
    this.layout(ctx);
    const wasOn = this.self.on;
    this.readLocalLens(ctx, playing, dt);
    if (this.linked && performance.now() - this.receivedAt > LENS_TIMEOUT) {
      dropLens(this.peer);
      if (this.seat === 1) {
        this.hostPlaying = false;
        resetScan(this.self);
      }
    }
    this.updatePeerView(playing, dt);

    if (this.linked && this.seat === 1) {
      if (!this.over) {
        if (!wasOn && this.self.on) this.nextPacketAt = -Infinity;
        this.sendHover(wasOn && !this.self.on);
      }
      if (playing && this.hostPlaying) {
        if (this.hasHovered && this.boardClearT <= 0 && this.timeLeft > 0) {
          this.boardAge += dt;
          this.movePlumes();
        }
        this.animate(dt);
      }
      return;
    }

    if (playing) {
      this.tickChart(ctx, dt);
      if (!this.over) this.animate(dt);
    } else {
      resetScan(this.peer);
      this.peer.prevX = this.peer.x;
      this.peer.prevY = this.peer.y;
    }
    if (this.linked) this.sendChart(playing && !this.over);
  }

  private readLocalLens(ctx: SceneContext, playing: boolean, dt: number) {
    const p = this.self;
    const surface = ctx.input.surface;
    this.contactHintT = Math.max(0, this.contactHintT - dt);
    if (!playing || surface.phase !== 'hover' || !Number.isFinite(surface.x) || !Number.isFinite(surface.y)) {
      if (playing && surface.phase === 'contact') this.contactHintT = 0.9;
      dropLens(p);
      return;
    }
    const view = this.view;
    const x = (surface.x * view.w - view.x) / view.scale;
    const y = (surface.y * view.h - view.y) / view.scale;
    // Hover over the HUD or portrait letterbox is not a sweep along the chart rim.
    if (x < 0 || x > CHART_W || y < 0 || y > CHART_H) {
      dropLens(p);
      return;
    }
    if (!p.on) {
      p.x = p.prevX = x;
      p.y = p.prevY = y;
      p.stroke++;
    } else {
      p.x = damp(p.x, x, 0.018, dt);
      p.y = damp(p.y, y, 0.018, dt);
    }
    p.on = true;
    p.distance = Number.isFinite(surface.distance) ? clamp(surface.distance, 0, 1) : 0.4;
  }

  private updatePeerView(playing: boolean, dt: number) {
    if (!this.linked || !this.peer.on || !playing || this.over || (this.seat === 1 && !this.hostPlaying)) {
      this.peerView.active = false;
      return;
    }
    if (!this.peerView.active) {
      this.peerView.x = this.peer.x;
      this.peerView.y = this.peer.y;
      this.peerView.distance = this.peer.distance;
      this.peerView.active = true;
    } else {
      this.peerView.x = damp(this.peerView.x, this.peer.x, PEER_LENS_HALF, dt);
      this.peerView.y = damp(this.peerView.y, this.peer.y, PEER_LENS_HALF, dt);
      this.peerView.distance = damp(this.peerView.distance, this.peer.distance, PEER_LENS_HALF, dt);
    }
  }

  private tickChart(ctx: SceneContext, dt: number) {
    for (const p of this.pilots) p.surge.time = Math.max(0, p.surge.time - dt);
    if (this.boardClearT > 0) {
      this.boardClearT = Math.max(0, this.boardClearT - dt);
      if (this.boardClearT === 0) {
        this.buildBoard(this.board + 1);
        if (this.linked) this.sendChart(true, 'board');
      }
      return;
    }
    // Only a real hover, locally or from the live guest lens, starts the shared clock.
    if (!this.hasHovered && !this.self.on && !this.peer.on) return;
    this.hasHovered = true;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    this.boardAge += dt;
    this.timeSinceFind += dt;
    if (this.timeLeft > 0) {
      this.movePlumes();
      this.scanBed(dt);
      this.chargeDecoy(ctx, this.pilots[0], dt);
      this.chargeDecoy(ctx, this.pilots[1], dt);
    }
    if (this.timeLeft === 0) {
      this.finish(ctx);
      if (this.linked) this.sendChart(false, 'end');
      return;
    }

    const target = this.currentTarget();
    const amber = this.amberOpen() ? this.amber : null;
    const a = this.pilots[0], b = this.pilots[1];
    const aTime = this.advanceDwell(ctx, a, target, amber, dt);
    const bTime = this.advanceDwell(ctx, b, target, amber, dt);
    const aId = a.scan, bId = b.scan;
    // Decide by the dwell's crossing time within this tick; an exact tie goes to seat 0.
    if (aTime <= bTime) {
      if (aTime <= dt) this.claim(ctx, 0, aId);
      if (bTime <= dt) this.claim(ctx, 1, bId);
    } else {
      if (bTime <= dt) this.claim(ctx, 1, bId);
      if (aTime <= dt) this.claim(ctx, 0, aId);
    }
  }

  private movePlumes() {
    for (const cloud of this.plumes) {
      const a = this.boardAge * cloud.rate + cloud.phase;
      cloud.x = cloud.anchorX + Math.sin(a) * 119;
      cloud.y = cloud.anchorY + Math.sin(a * 0.7 + cloud.phase) * 84;
    }
  }

  private mudAt(x: number, y: number) {
    let mud = 0;
    for (const p of this.plumes) {
      const d = Math.hypot((x - p.x) / p.rx, (y - p.y) / p.ry);
      if (d < 1) mud = Math.max(mud, 1 - d * d);
    }
    return mud;
  }

  private scrambled(x: number, y: number) {
    for (const p of this.pilots) {
      const cloud = p.surge;
      if (cloud.time > 0 && (cloud.x - x) ** 2 + (cloud.y - y) ** 2 < SURGE_RADIUS ** 2) return true;
    }
    return false;
  }

  private brush(p: Pilot, s: Specimen, radius: number, distance: number) {
    if (distance < 0.9) return 0;
    const dx = p.x - p.prevX, dy = p.y - p.prevY;
    if (distance > radius * 2.8) return 0; // A jump is not a sweep across the chart.
    const step = clamp(((s.x - p.prevX) * dx + (s.y - p.prevY) * dy) / (distance * distance), 0, 1);
    const d = Math.hypot(s.x - (p.prevX + step * dx), s.y - (p.prevY + step * dy));
    return d < radius ? Math.min(distance, radius * 0.68) * (1 - 0.82 * d / radius) : 0;
  }

  private scanBed(dt: number) {
    const a = this.pilots[0], b = this.pilots[1];
    const ra = lensRadius(a), rb = lensRadius(b);
    const deep = this.board > 1;
    const depth = Math.min(5, Math.max(0, this.board - 2));
    const strideA = deep && a.on ? Math.hypot(a.x - a.prevX, a.y - a.prevY) : 0;
    const strideB = deep && b.on ? Math.hypot(b.x - b.prevX, b.y - b.prevY) : 0;
    const amberOpen = this.amberOpen();
    for (const s of this.specimens) {
      if (s.owner !== -1) continue;
      if (s.role === 'amber' && !amberOpen) { s.reveal = 0; continue; }
      const da = a.on ? Math.hypot(s.x - a.x, s.y - a.y) : Infinity;
      const db = b.on ? Math.hypot(s.x - b.x, s.y - b.y) : Infinity;
      const muddiness = this.mudAt(s.x, s.y);
      const scrambled = this.scrambled(s.x, s.y);
      if (deep) {
        const sweepA = scrambled ? 0 : this.brush(a, s, ra, strideA);
        const sweepB = scrambled ? 0 : this.brush(b, s, rb, strideB);
        if (sweepA + sweepB > 0) {
          // A stationary partner can boost a sweep, but two stationary lenses cannot dig.
          const crossPulse = da < ra && db < rb ? 1.65 : 1;
          const cleared = (sweepA + sweepB) * crossPulse * (1 - muddiness * 0.4) / (69 + depth * 5);
          s.silt = Math.max(0, s.silt - cleared);
          s.slowSettle = (sweepA > 0 && (a.perks & FAST_FOCUS) !== 0) || (sweepB > 0 && (b.perks & FAST_FOCUS) !== 0);
        } else if (da >= ra && db >= rb && this.blastT <= 0) {
          s.silt = Math.min(1, s.silt + dt * (0.11 + depth * 0.013) * (s.slowSettle ? 0.62 : 1));
        }
      }
      const lamp = Math.max(0, 1 - da / ra, 1 - db / rb, this.blastT / 2.1);
      s.reveal = scrambled ? 0 : damp(s.reveal, lamp * (1 - 0.74 * muddiness), 0.065, dt);
    }
    if (strideA >= 0.9) { a.prevX = a.x; a.prevY = a.y; }
    if (strideB >= 0.9) { b.prevX = b.x; b.prevY = b.y; }
  }

  private chargeDecoy(ctx: SceneContext, p: Pilot, dt: number) {
    let decoy: Specimen | undefined;
    if (p.on && this.timeLeft > 0) {
      for (const s of this.specimens) {
        if (s.role !== 'decoy' || s.silt > SILT_LOCK) continue;
        if (Math.hypot(s.x - p.x, s.y - p.y) <= s.r + 7 && !this.scrambled(s.x, s.y)) { decoy = s; break; }
      }
    }
    if (!decoy || p.decoy !== decoy.id) p.warning = 0;
    p.decoy = decoy?.id ?? -1;
    if (!decoy) return;
    p.warning += dt / 1.05;
    if (p.warning < 1) return;

    this.timeLeft = Math.max(0, this.timeLeft - 3);
    p.streak = 0;
    p.surge.x = decoy.x;
    p.surge.y = decoy.y;
    p.surge.time = SURGE_TIME;
    resetScan(p);
    for (const s of this.specimens) {
      if (s.owner === -1 && this.scrambled(s.x, s.y)) s.reveal = 0;
    }
    this.presentSurge(ctx, p === this.self);
  }

  private advanceDwell(ctx: SceneContext, p: Pilot, target: Specimen | null, amber: Specimen | null, dt: number) {
    let sample = p.on ? target : null;
    let distance = sample ? Math.hypot(sample.x - p.x, sample.y - p.y) : Infinity;
    if (p.on && amber) {
      const ad = Math.hypot(amber.x - p.x, amber.y - p.y);
      if (ad < distance) { sample = amber; distance = ad; }
    }
    if (!sample || distance > lockRadius(sample) || sample.silt > SILT_LOCK || this.scrambled(sample.x, sample.y)) {
      p.scan = -1;
      p.dwell = 0;
      return Infinity;
    }
    if (p.scan !== sample.id) {
      p.scan = sample.id;
      p.dwell = 0;
      if (p === this.self) ctx.audio.tick();
    }
    const precision = distance < sample.r * 0.85 ? 1.15 : 1;
    const focus = (p.perks & FAST_FOCUS) !== 0 ? 1.35 : 1;
    const duration = Math.min(0.87, 0.72 + (this.board - 1) * 0.03);
    const speed = precision * focus / duration;
    const remaining = (1 - p.dwell) / speed;
    p.dwell = Math.min(1, p.dwell + dt * speed);
    return p.dwell === 1 ? Math.min(dt, remaining) : Infinity;
  }

  private claim(ctx: SceneContext, seat: Seat, id: number) {
    const s = this.specimens[id - 1];
    if (!s || s.owner !== -1) return;
    const rare = s.role === 'amber';
    if (rare ? !this.amberOpen() : s !== this.currentTarget()) return;
    s.owner = seat;
    s.flash = 1;
    s.reveal = 1;
    const p = this.pilots[seat];
    let points = 100;
    let coins = AMBER_COINS;
    if (!rare) {
      p.finds++;
      p.streak++;
      this.targetIdx++;
      this.timeSinceFind = this.hydroPhase = 0;
      points = 150 + Math.min(4, p.streak - 1) * 40 + (this.board - 1) * 30;
      coins = 2;
    }
    const sectorClear = this.targetIdx === targetCountFor(this.board);
    let extraTime = 0;
    if (sectorClear) {
      this.boardClearT = 1.15;
      extraTime = Math.min(6, this.maxTime - this.timeLeft);
      this.timeLeft += extraTime;
      p.score += 250 + this.board * 50;
      coins += 5;
    }
    p.score += points;
    p.coins += coins;
    if (seat === this.seat) ctx.save.coins += coins;
    else if (this.linked) duel.oppScore = p.score;
    for (const pilot of this.pilots) {
      if (sectorClear) resetScan(pilot);
      else if (pilot.scan === id) { pilot.scan = -1; pilot.dwell = 0; }
    }
    this.presentFind(ctx, s, points, extraTime);
    if (this.linked) this.sendChart(true, 'find', s.id, points, cs(extraTime));
  }

  private presentFind(ctx: SceneContext, s: Specimen, points: number, extraTime: number) {
    this.layout(ctx);
    const { x, y, scale } = this.view;
    const mine = s.owner === this.seat;
    const amber = s.role === 'amber';
    const color = amber ? AMBER : mine ? MINT : VIOLET;
    if (mine) {
      ctx.audio.pickup();
      ctx.input.vibrate(amber ? 24 : 14);
    } else {
      ctx.audio.tick();
    }
    ctx.r.burst(x + s.x * scale, y + s.y * scale, 15, 175 * scale, color, 0.55);
    ctx.r.popup(x + s.x * scale, y + (s.y - s.r - 8) * scale,
      mine ? amber ? t("Янтарь +{0} монет", { 0: (AMBER_COINS) }) : `+${points}` : t('Находка соперника'), color, 14);
    this.pings.push({ x: s.x, y: s.y, t: 0, maxT: 0.75, maxR: s.r * 2.8, color });
    if (this.boardClearT > 0) {
      const bonus = extraTime > 0 ? t(" · +{0} с", { 0: (Math.ceil(extraTime)) }) : '';
      if (mine) ctx.audio.win();
      ctx.r.popup(ctx.w / 2, ctx.h * 0.42, t("Сектор {0} изучен{1}", { 0: (this.board), 1: (bonus) }), BLUE, 16);
    }
  }

  private presentSurge(ctx: SceneContext, mine: boolean) {
    ctx.r.flash(COPPER, mine ? 0.26 : 0.13);
    if (mine) {
      ctx.audio.fail();
      ctx.input.vibrate(30);
    }
  }

  private finish(ctx: SceneContext) {
    this.over = true;
    for (const p of this.pilots) dropLens(p);
    this.shell.finish(ctx, {
      get title() { return t('ЭКСПЕДИЦИЯ ЗАВЕРШЕНА'); },
      score: this.self.score,
      note: t("сектор {0} · образцов {1}", { 0: (this.board), 1: (this.self.finds) }),
      win: this.linked ? this.self.score > this.peer.score : this.self.finds >= 4,
    });
  }

  private hydroHeat(target: Specimen) {
    const p = this.self;
    return 1 - clamp(Math.hypot(target.x - p.x, target.y - p.y) / (CHART_DIAGONAL * lensBoost(p)), 0, 1);
  }

  private animate(dt: number) {
    this.t += dt;
    this.blastT = Math.max(0, this.blastT - dt);
    for (let i = this.pings.length - 1; i >= 0; i--) {
      const ping = this.pings[i];
      ping.t += dt;
      if (ping.t >= ping.maxT) this.pings.splice(i, 1);
    }
    for (const s of this.specimens) s.flash = Math.max(0, s.flash - dt * 2.2);
    const target = this.currentTarget();
    if (!target || !this.hasHovered) return;
    if (this.board === 1) {
      this.pingTimer -= dt;
      if (this.pingTimer <= 0) {
        this.pingTimer = this.timeSinceFind > HYDRO_DELAY ? 1.5 : 2.5;
        this.pings.push({ x: target.x + Math.cos(this.t * 1.7) * 14, y: target.y + Math.sin(this.t * 1.3) * 14,
          t: 0, maxT: 1.25, maxR: 75, color: BLUE });
      }
    } else if (this.self.on && this.timeSinceFind >= HYDRO_DELAY) {
      this.hydroPhase = (this.hydroPhase + dt * (0.55 + this.hydroHeat(target) ** 2 * 2.9)) % 1;
    }
  }

  private packetDue(interval: number) {
    const now = performance.now();
    if (now < this.nextPacketAt) return false;
    this.nextPacketAt = now + interval;
    return true;
  }

  private sendHover(release: boolean) {
    const p = this.self;
    if (!release && !this.packetDue(p.on ? NET_INTERVAL : 145)) return;
    const message = {
      k: 'hover', seed: this.seed, n: ++this.sentSeq, stroke: p.stroke,
      x: unit(p.x / CHART_W), y: unit(p.y / CHART_H), on: p.on, d: unit(p.distance), perks: p.perks,
    };
    // A lift/contact can't be swallowed by rate-limiting; stroke also guards reordered packets.
    if (release) duel.sendEvent(message);
    else duel.sendState(message, NET_INTERVAL);
  }

  private sendChart(playing: boolean, event?: 'hold' | 'board' | 'find' | 'end', id = 0, points = 0, bonus = 0) {
    if (!event && !this.packetDue(playing ? NET_INTERVAL : 145)) return;
    const p = this.pilots[0], guest = this.pilots[1];
    const lens: LensWire = [unit(p.x / CHART_W), unit(p.y / CHART_H), unit(p.distance), p.on, p.perks];
    const message = {
      k: event ?? 'chart', seed: this.seed, n: ++this.sentSeq,
      board: this.board, index: this.targetIdx, age: cs(this.boardAge), since: cs(this.timeSinceFind),
      left: Math.min(this.maxTime * 100, Math.ceil(this.timeLeft * 100)), cap: this.maxTime,
      clear: Math.ceil(this.boardClearT * 100), playing, started: this.hasHovered, stroke: guest.stroke,
      lens, pilots: this.pilots.map((d): PilotWire => [
        d.score, d.streak, d.finds, d.coins, d.scan, unit(d.dwell), d.decoy, unit(d.warning),
        unit(d.surge.x / CHART_W), unit(d.surge.y / CHART_H), cs(d.surge.time),
      ]),
      bed: this.specimens.map((s): BedWire => [s.owner, Math.ceil(s.silt * 1000) / 1000, unit(s.reveal), s.slowSettle]),
    };
    if (event) {
      // Events include the checkpoint so a guest can recover even on a missed board transition.
      duel.sendEvent(event === 'find' ? { ...message, id, points, bonus } : message);
    } else duel.sendState(message, NET_INTERVAL);
  }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    if (!ctx || !this.linked || !duel.connected || m.game !== this.name
      || m.seed !== this.seed || duel.seed !== this.seed || !integer(m.n, this.receivedSeq + 1)) return;
    if (this.seat === 0) {
      const guest = this.pilots[1];
      if (this.over || m.k !== 'hover' || !((m.t === 'state' && typeof m.on === 'boolean') || (m.t === 'evt' && m.on === false))
        || !between(m.x, 0, 1) || !between(m.y, 0, 1) || !between(m.d, 0, 1)
        || !integer(m.perks, 0, 7) || !integer(m.stroke, guest.stroke) || (m.on && m.stroke === 0)) return;
      const firstInput = this.receivedSeq === 0;
      this.receivedSeq = m.n;
      this.receivedAt = performance.now();
      if (firstInput) {
        guest.perks = m.perks;
        // Either time perk extends the shared clock once, not once per player.
        if (this.maxTime === BASE_TIME && (guest.perks & EXTRA_TIME) !== 0) {
          this.maxTime += TIME_BONUS;
          this.timeLeft += TIME_BONUS;
        }
      }
      if (!m.on) {
        guest.stroke = m.stroke;
        dropLens(guest);
        this.peerView.active = false;
        return;
      }
      guest.x = m.x * CHART_W;
      guest.y = m.y * CHART_H;
      guest.distance = m.d;
      if (!guest.on || guest.stroke !== m.stroke) {
        resetScan(guest);
        guest.prevX = guest.x;
        guest.prevY = guest.y;
        this.peerView.active = false;
      }
      guest.stroke = m.stroke;
      guest.on = true;
    } else if ((m.t === 'state' && m.k === 'chart') ||
      (m.t === 'evt' && (m.k === 'board' || m.k === 'find' || m.k === 'end' || m.k === 'hold'))) {
      this.applyChart(ctx, m, m.n);
    }
  };

  private applyChart(ctx: SceneContext, m: Record<string, unknown>, sequence: number) {
    const { board, index, left, cap, clear, age, since, playing, started, lens, pilots, bed, stroke } = m;
    if (!integer(board, this.board) || !integer(index, 0, targetCountFor(board))
      || (board === this.board && index < this.targetIdx) || !integer(clear, 0, 115)
      || (cap !== BASE_TIME && cap !== BASE_TIME + TIME_BONUS) || !integer(left, 0, cap * 100)
      || !integer(age) || !integer(since, 0, age) || !integer(stroke, 0, this.self.stroke)
      || typeof playing !== 'boolean' || typeof started !== 'boolean' || (!started && (left !== cap * 100 || board !== 1))
      || !isLensWire(lens) || !Array.isArray(bed) || !Array.isArray(pilots) || pilots.length !== 2) return;
    const count = targetCountFor(board) + decoyCountFor(board) + (board > 1 ? 1 : 0);
    const [host, guest] = pilots;
    if (bed.length !== count || !bed.every(isBedWire) || !isPilotWire(host, count) || !isPilotWire(guest, count)
      || host[3] < this.peer.coins || guest[3] < this.self.coins) return;
    if (m.k === 'find' && (!integer(m.id, 1, count) || !integer(m.points, 1) || !integer(m.bonus, 0, 600)
      || bed[m.id - 1][0] === -1)) return;

    this.receivedSeq = sequence;
    this.receivedAt = performance.now();
    this.hostPlaying = playing;
    if (board !== this.board) this.buildBoard(board);
    if (this.targetIdx !== index) this.hydroPhase = 0;
    this.targetIdx = index;
    this.boardAge = age / 100;
    this.timeSinceFind = since / 100;
    this.boardClearT = clear / 100;
    this.hasHovered = started;
    this.timeLeft = left / 100;
    this.maxTime = cap;
    this.movePlumes();

    const p = this.peer;
    p.x = lens[0] * CHART_W;
    p.y = lens[1] * CHART_H;
    p.distance = lens[2];
    p.on = playing && lens[3];
    if (!p.on || board !== this.board) this.peerView.active = false;
    p.perks = lens[4];
    ctx.save.coins += guest[3] - this.self.coins;
    const scanning = this.self.on && this.shell.phase === 'playing' && ctx.input.surface.phase === 'hover'
      && playing && stroke === this.self.stroke;
    this.applyPilot(ctx, this.peer, host, p.on);
    this.applyPilot(ctx, this.self, guest, scanning);
    duel.oppScore = this.peer.score;
    for (let i = 0; i < count; i++) {
      const s = this.specimens[i];
      const [owner, silt, reveal, slow] = bed[i];
      if (s.owner === -1 && owner !== -1) s.flash = 1;
      s.owner = owner;
      s.silt = silt;
      s.reveal = reveal;
      s.slowSettle = slow;
    }
    if (m.k === 'find' && integer(m.id, 1, count) && integer(m.points, 1) && integer(m.bonus, 0, 600)
      && this.shell.phase === 'playing') this.presentFind(ctx, this.specimens[m.id - 1], m.points, m.bonus / 100);
    if (started && left === 0 && !this.over) this.finish(ctx);
  }

  private applyPilot(ctx: SceneContext, p: Pilot, data: PilotWire, scanning: boolean) {
    const [score, streak, finds, coins, scan, dwell, decoy, warning, x, y, surge] = data;
    p.score = score;
    p.streak = streak;
    p.finds = finds;
    p.coins = coins;
    if (scanning) {
      if (p === this.self && scan !== -1 && p.scan !== scan) ctx.audio.tick();
      p.scan = scan;
      p.dwell = dwell;
      p.decoy = decoy;
      p.warning = warning;
    } else resetScan(p);
    if (surge / 100 > p.surge.time + 0.25 && this.shell.phase === 'playing') this.presentSurge(ctx, p === this.self);
    p.surge.x = x * CHART_W;
    p.surge.y = y * CHART_H;
    p.surge.time = surge / 100;
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    this.layout(ctx);
    this.ensureChartCache();

    const target = this.currentTarget();
    const live = this.shell.phase === 'playing' && !this.over && (!this.linked || this.seat === 0 || this.hostPlaying);
    const mine = live && this.self.on && ctx.input.surface.phase === 'hover';
    const theirs = live && this.linked && this.peer.on;
    const peerX = this.peerView.active ? this.peerView.x : this.peer.x;
    const peerY = this.peerView.active ? this.peerView.y : this.peer.y;
    const peerDist = this.peerView.active ? this.peerView.distance : this.peer.distance;
    const ownRadius = lensRadius(this.self), peerRadius = lensRadius(this.peer, peerDist);
    const cross = mine && theirs && Math.hypot(this.self.x - peerX, this.self.y - peerY) < ownRadius + peerRadius;

    r.clear('#0C1F2E');
    r.camera();
    g.save();
    g.translate(this.view.x, this.view.y);
    g.scale(this.view.scale, this.view.scale);
    g.beginPath();
    g.rect(0, 0, CHART_W, CHART_H);
    g.clip();
    if (this.chartCanvas) g.drawImage(this.chartCanvas, 0, 0);
    g.strokeStyle = 'rgba(158,216,255,0.28)';
    g.strokeRect(0.75, 0.75, CHART_W - 1.5, CHART_H - 1.5);

    if (mine) r.glow(this.self.x, this.self.y, ownRadius * 1.22, BLUE, 0.21);
    if (theirs) r.glow(peerX, peerY, peerRadius * 1.22, VIOLET, 0.17);
    if (cross) {
      g.save();
      g.beginPath();
      g.arc(this.self.x, this.self.y, ownRadius, 0, TAU);
      g.clip();
      g.globalAlpha = 0.11 + 0.065 * (1 + Math.sin(this.t * 10));
      r.circle(peerX, peerY, peerRadius, MINT);
      g.restore();
    }

    this.drawClouds(g);
    this.drawSpecimens(ctx, target);
    for (const p of this.pings) {
      const life = p.t / p.maxT;
      g.globalAlpha = (1 - life) * 0.64;
      r.ring(p.x, p.y, p.maxR * (0.16 + 0.84 * life), p.color, 1.7);
    }
    g.globalAlpha = 1;
    if (theirs) this.drawLens(ctx, this.peer, peerRadius, false, peerX, peerY);
    if (mine) {
      this.drawLens(ctx, this.self, ownRadius, true);
      if (target && this.board > 1 && this.timeSinceFind >= HYDRO_DELAY && this.self.scan === -1) {
        this.drawHydrophone(g, target, ownRadius);
      }
    }
    g.restore();

    r.drawParticles();
    r.restore();
    r.drawPopups();
    this.drawHud(ctx, target, cross);
    this.shell.render(ctx);
  }

  private drawClouds(g: CanvasRenderingContext2D) {
    g.save();
    for (const cloud of this.plumes) {
      g.fillStyle = '#4C503F';
      for (let i = 0; i < 3; i++) {
        const size = 1 - i * 0.23;
        g.globalAlpha = 0.12 + i * 0.07;
        g.beginPath();
        g.ellipse(cloud.x, cloud.y, cloud.rx * size, cloud.ry * size, 0, 0, TAU);
        g.fill();
      }
      g.globalAlpha = 0.26;
      g.strokeStyle = '#B3AF8F';
      g.lineWidth = 1;
      g.setLineDash(PLUME_DASH);
      g.beginPath();
      g.ellipse(cloud.x, cloud.y, cloud.rx * 0.88, cloud.ry * 0.88, 0, 0, TAU);
      g.stroke();
    }
    for (const p of this.pilots) {
      const cloud = p.surge;
      if (cloud.time <= 0) continue;
      const envelope = cloud.time / SURGE_TIME;
      g.globalAlpha = 0.12 + envelope * 0.22;
      g.fillStyle = '#AA6949';
      g.beginPath();
      g.arc(cloud.x, cloud.y, SURGE_RADIUS, 0, TAU);
      g.fill();
      g.globalAlpha = envelope * 0.75;
      g.strokeStyle = COPPER;
      g.lineWidth = 1.7;
      g.setLineDash(SURGE_DASH);
      g.beginPath();
      g.arc(cloud.x, cloud.y, SURGE_RADIUS * (1 - envelope * 0.48), 0, TAU);
      g.stroke();
    }
    g.restore();
  }

  private drawSpecimens(ctx: SceneContext, target: Specimen | null) {
    const g = ctx.r.ctx;
    const amberOpen = this.amberOpen();
    for (const s of this.specimens) {
      const amber = s.role === 'amber';
      const claimed = s.owner !== -1;
      const match = s === target;
      if (amber && !claimed && !amberOpen) continue;
      if (!claimed && s.reveal <= 0.025 && !amber && this.board > 1) continue;
      g.save();
      g.translate(s.x, s.y);

      if (amber && !claimed) {
        // The optional timed find is announced by a gold diamond, not a target ping.
        const d = s.r + 9;
        g.strokeStyle = AMBER;
        g.globalAlpha = 0.24 + 0.13 * (1 + Math.sin(this.t * 5));
        g.setLineDash(FOSSIL_DASH);
        g.beginPath();
        g.moveTo(0, -d); g.lineTo(d, 0); g.lineTo(0, d); g.lineTo(-d, 0);
        g.closePath();
        g.stroke();
        g.setLineDash(SOLID);
      } else if (this.board === 1 && !claimed) {
        g.strokeStyle = 'rgba(158,216,255,0.21)';
        g.setLineDash(FOSSIL_DASH);
        g.beginPath();
        g.arc(0, 0, s.r * 0.79, 0, TAU);
        g.stroke();
        g.setLineDash(SOLID);
      }

      if (!claimed && s.reveal <= 0.025) { g.restore(); continue; }
      if (!claimed && s.silt > SILT_LOCK) {
        // Only a lens exposes the silt disturbance; its outline doesn't identify a species.
        g.globalAlpha = s.reveal;
        g.strokeStyle = '#C0AE88';
        g.lineWidth = 1.4;
        g.setLineDash(FOSSIL_DASH);
        g.lineDashOffset = s.silt * 8;
        g.beginPath();
        g.ellipse(0, 0, s.r + 5, s.r * 0.73, s.rot, 0, TAU);
        g.stroke();
        g.setLineDash(SOLID);
        g.beginPath();
        for (let i = -1; i <= 1; i++) {
          const y = i * 7;
          g.moveTo(-s.r * 0.58, y);
          g.quadraticCurveTo(0, y - 3, s.r * 0.58, y + 1);
        }
        g.stroke();
        g.restore();
        continue;
      }

      const color = amber ? AMBER : claimed ? s.owner === this.seat ? MINT : VIOLET
        : match ? PALETTE.vellum : s.role === 'decoy' ? COPPER : '#6FA6C5';
      g.globalAlpha = claimed ? 0.72 + s.flash * 0.28 : s.reveal;
      g.rotate(s.rot);
      drawFossilGlyph(g, s.kind, 0, 0, s.r * 0.93, color, 'rgba(158,216,255,0.12)', match ? 1.85 : 1.55);
      g.rotate(-s.rot);
      g.strokeStyle = color;
      g.lineWidth = claimed ? 2 : 1.35;
      if (!match && !claimed) g.setLineDash(FOSSIL_DASH);
      g.beginPath();
      g.arc(0, 0, s.r + 5 + s.flash * 5, 0, TAU);
      g.stroke();
      g.setLineDash(SOLID);
      if (!claimed && s.role === 'decoy') {
        const x = s.r * 0.78, y = -x;
        g.beginPath();
        g.moveTo(x - 4, y - 4); g.lineTo(x + 4, y + 4);
        g.moveTo(x + 4, y - 4); g.lineTo(x - 4, y + 4);
        g.stroke();
      }
      g.restore();
    }
  }

  private drawLens(ctx: SceneContext, p: Pilot, radius: number, mine: boolean, x = p.x, y = p.y) {
    const g = ctx.r.ctx;
    g.save();
    g.globalAlpha = 1 - 0.43 * this.mudAt(x, y);
    g.strokeStyle = mine ? p.warning > 0 ? COPPER : p.scan !== -1 ? MINT : BLUE : VIOLET;
    g.lineWidth = mine ? 1.8 : 1.65;
    if (!mine) g.setLineDash(PEER_DASH);
    g.beginPath();
    g.arc(x, y, radius, 0, TAU);
    g.stroke();
    g.setLineDash(SOLID);
    if (mine) {
      g.strokeStyle = 'rgba(235,242,234,0.46)';
      g.lineWidth = 1.1;
      g.beginPath();
      for (let i = 0; i < 12; i++) {
        const a = i * TAU / 12;
        const dx = Math.cos(a), dy = Math.sin(a);
        const outer = radius + (i % 3 === 0 ? 4 : 1);
        g.moveTo(x + dx * (radius - 5), y + dy * (radius - 5));
        g.lineTo(x + dx * outer, y + dy * outer);
      }
      g.moveTo(x - 7, y); g.lineTo(x - 2, y);
      g.moveTo(x + 2, y); g.lineTo(x + 7, y);
      g.moveTo(x, y - 7); g.lineTo(x, y - 2);
      g.moveTo(x, y + 2); g.lineTo(x, y + 7);
      g.stroke();
    }
    if (p.warning > 0) {
      this.drawGauge(g, x, y, radius - 8, p.warning, mine ? COPPER : VIOLET);
    } else if (p.scan !== -1 && p.dwell > 0) {
      const s = this.specimens[p.scan - 1];
      if (s) this.drawGauge(g, s.x, s.y, s.r + (mine ? 12 : 17), p.dwell,
        s.role === 'amber' && mine ? AMBER : mine ? MINT : VIOLET);
    } else if (mine && this.board > 1) {
      for (const s of this.specimens) {
        if (s.owner === -1 && s.silt > SILT_LOCK && s.reveal > 0.16 && Math.hypot(s.x - x, s.y - y) <= lockRadius(s)) {
          this.drawGauge(g, x, y, radius - 8, (1 - s.silt) / (1 - SILT_LOCK), '#C0AE88');
          break;
        }
      }
    }
    g.restore();
  }

  private drawGauge(g: CanvasRenderingContext2D, x: number, y: number, radius: number, fill: number, color: string) {
    g.strokeStyle = 'rgba(235,242,234,0.20)';
    g.lineWidth = 3;
    g.beginPath();
    g.arc(x, y, radius, 0, TAU);
    g.stroke();
    g.strokeStyle = color;
    g.lineCap = 'round';
    g.beginPath();
    g.arc(x, y, radius, -Math.PI / 2, -Math.PI / 2 + TAU * clamp(fill, 0, 1));
    g.stroke();
    g.lineCap = 'butt';
  }

  private drawHydrophone(g: CanvasRenderingContext2D, target: Specimen, radius: number) {
    const { x, y } = this.self;
    const heat = this.hydroHeat(target);
    const pulse = (1 - Math.cos(this.hydroPhase * TAU)) / 2;
    const signal = (1 - 0.72 * this.mudAt(x, y)) * (this.scrambled(x, y) ? 0.28 : 1);
    // Give a sector, not a point on the map. Pulse rate and strength carry the range.
    const sector = TAU / 8;
    const bearing = Math.round(Math.atan2(target.y - y, target.x - x) / sector) * sector;
    const spread = 0.34 + 0.45 * (1 - heat);
    g.save();
    g.strokeStyle = BLUE;
    g.globalAlpha = signal * (0.12 + 0.36 * heat) * (0.4 + 0.6 * pulse);
    g.lineWidth = 1.4;
    g.beginPath();
    g.arc(x, y, radius + 8 + pulse * 4, 0, TAU);
    g.stroke();
    g.globalAlpha = signal * (0.28 + 0.67 * heat) * (0.48 + 0.52 * pulse);
    g.lineCap = 'round';
    g.lineWidth = 2.5 + heat;
    g.beginPath();
    g.arc(x, y, radius + 11 + pulse * 4, bearing - spread, bearing + spread);
    g.stroke();
    g.restore();
  }

  private drawHud(ctx: SceneContext, target: Specimen | null, cross: boolean) {
    const { r, w, h } = ctx;
    const narrow = w < 480;
    const top = this.linked ? 50 : 10;
    const right = w - (this.linked ? 10 : 62);
    const width = right - 10;
    const timerX = 10 + width * 0.63;
    const barW = clamp(width * 0.17, 32, 80);
    const timerColor = !this.hasHovered ? BLUE : this.timeLeft <= 10 ? COPPER : PALETTE.vellum;
    r.ui();
    r.panel(10, top, width, 51, 12, 0.76);
    if (target) {
      const meta = FOSSIL_BY_KIND[target.kind];
      drawFossilGlyph(r.ctx, target.kind, narrow ? 30 : 37, top + 26, narrow ? 13 : 18, BLUE, 'rgba(158,216,255,0.15)');
      r.text(t('Образец'), narrow ? 49 : 64, top + 14, 10, BLUE, 'left', 700);
      r.text(narrow ? meta.short : meta.name, narrow ? 49 : 64, top + 34, narrow ? 11.5 : 13, PALETTE.vellum, 'left', 800);
    } else {
      r.text(t('Сектор изучен'), 22, top + 26, 12, MINT, 'left', 800);
    }
    r.label(t("{0} с", { 0: (Math.ceil(this.timeLeft)) }), timerX, top + 16, 17, timerColor, 'center', 800);
    r.bar(timerX - barW / 2, top + 33, barW, 5, this.timeLeft / this.maxTime, timerColor, 'rgba(235,242,234,0.14)');
    r.label(String(this.self.score), right - 10, top + 15, 16, PALETTE.vellum, 'right', 800);
    const progress = `${this.targetIdx}/${targetCountFor(this.board)}`;
    r.text(narrow ? t("С{0} · {1}", { 0: (this.board), 1: (progress) }) : t("Сектор {0} · {1}", { 0: (this.board), 1: (progress) }),
      right - 10, top + 35, 10, MINT, 'right', 700);

    if (this.shell.phase === 'playing' && !this.over) {
      let title: string, detail = '', color = BLUE;
      const contact = ctx.input.surface.phase === 'contact' || (this.contactHintT > 0 && !this.self.on);
      const warning = this.self.warning > 0;
      if (contact) {
        title = t('Приподними перо над экраном');
        detail = t('Касание сбрасывает удержание');
        color = COPPER;
      } else if (!this.hasHovered) {
        title = t('Наведи перо над картой, не касаясь экрана');
        detail = t('Таймер пойдёт после первого наведения');
      } else if (this.linked && this.seat === 1 && !this.hostPlaying) {
        title = t('Ждём продолжения у ведущего');
      } else if (warning) {
        title = t('Ложный сигнал · отведи перо');
        detail = t('Всплеск отнимет 3 секунды');
        color = COPPER;
      } else if (this.self.surge.time > 0 || this.peer.surge.time > 0) {
        title = t('Всплеск мути · −3 с');
        detail = t('В зоне всплеска сонар временно слеп');
        color = COPPER;
      } else if (cross) {
        title = t('Перекрёстный импульс');
        detail = t('В перекрытии линз ил уходит быстрее');
        color = MINT;
      } else if (this.blastT > 0) {
        title = t('Импульс восстановления · +18 с');
        detail = t('Широкий сонар расчистил карту');
        color = MINT;
      } else if (this.board === 1) {
        title = t('Сверь силуэт и удерживай линзу');
        detail = t('Обходи образцы с крестиком');
      } else if (this.self.on && this.mudAt(this.self.x, this.self.y) > 0.55) {
        title = t('Донный шлейф приглушает сонар');
        detail = t('Обойди шлейф или дождись течения');
      } else if (this.timeSinceFind >= HYDRO_DELAY) {
        title = t('Гидрофон: ближе к цели — пульс чаще');
        detail = t('Проведи линзой, чтобы смахнуть ил');
      } else {
        title = t('Проведи линзой, чтобы смахнуть ил');
        detail = t('Без линзы ил постепенно оседает снова');
      }
      const amber = !contact && !warning && this.amberOpen();
      if (amber) detail = t("Редкий янтарь · {0} с · +{1} монет", { 0: (Math.ceil(this.amberUntil - this.boardAge)), 1: (AMBER_COINS) });
      const pw = Math.min(w - 20, 378);
      const hintY = Math.min(h - 48, this.view.y + CHART_H * this.view.scale + 8);
      r.panel((w - pw) / 2, hintY, pw, 38, 10, 0.78);
      r.text(title, w / 2, hintY + (detail ? 14 : 19), narrow ? 11.5 : 12.5, color, 'center', 700);
      if (detail) r.text(detail, w / 2, hintY + 28, 10, amber ? AMBER : PALETTE.vellum, 'center', 600);
    }
    r.restore();
  }
}
