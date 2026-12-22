import { owns, Scene, SceneContext } from '../core/Engine';
import { t } from '../core/i18n';
import { duel } from '../core/Duel';
import { Shell } from '../core/Shell';
import { skinColor } from '../core/Shop';
import { angleLerp, clamp, damp, makeRng, mixHex, segmentHitsCircle, smoothstep, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

interface Buoy {
  x: number;
  y: number;
  anchorX: number;
  anchorY: number;
  px: number;
  py: number;
  r: number;
  order: number;
  pulse: number;
}

type Skipper = 0 | 1;
type HazardKind = 'reef' | 'lily' | 'eddy';
type BumpKind = Exclude<HazardKind, 'eddy'> | 'hull';

interface Hazard {
  kind: HazardKind;
  x: number;
  y: number;
  r: number;
  tilt: number;
}

interface BreezeLane {
  x: number;
  y: number;
  ux: number;
  uy: number;
  length: number;
  width: number;
  crosswind: boolean;
}

interface Boat {
  x: number;
  y: number;
  px: number;
  py: number;
  vx: number;
  vy: number;
  gustX: number;
  gustY: number;
  angle: number;
  prevAngle: number;
  bank: number;
  spin: number;
  shock: number;
  wake: number;
  streak: number;
  streakTimer: number;
  score: number;
  cleared: number;
  coins: number;
  perks: number;
  paper: string;
  shade: string;
  well: string;
  rim: string;
}

type WireBoat = [x: number, y: number, vx: number, vy: number, angle: number, bank: number,
  shock: number, perks: number, paper: string, cleared: number, coins: number];

interface WindFlick {
  sx: number;
  sy: number;
  ex: number;
  ey: number;
  st: number;
  pr: number;
}

interface Ripple {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  maxLife: number;
  color: string;
}

interface Gust {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  life: number;
  maxLife: number;
  strength: number;
  pressure: number;
  player: Skipper;
}

interface WaterMote {
  x: number;
  y: number;
  phase: number;
  size: number;
}

const MAX_RIPPLES = 28;
const MAX_GUSTS = 8;
const MAX_STROKE_PTS = 32;
const MAX_MOTES = 18;

const BOAT_R = 16;
const CATCH_RADIUS = 76;
const MIN_FLICK_DIST = 14;
const MAX_FLICK_DIST = 190;
const MIN_IMPULSE = 115;
const MAX_IMPULSE = 335;
const MAX_SPEED = 470;
const GUST_SETTLE = 0.11;
const WATER_DRAG = 0.92;
const SPEED_DRAG = 0.32;
const START_TIME = 40;
const MAX_TIME = 55;
const REEF_PENALTY = 2.5;
const LEAD_BONUS = 150;
const WIDE_SAIL = 1;
const KEEL = 2;
const EXTRA_TIME = 4;
const DUEL_W = 800;
const DUEL_H = 420;
const STATE_MS = 45;
const POSE_HISTORY = 240; // four seconds of host ticks, for validating stroke origins
const MAX_GUST_SPEED = MAX_SPEED * 1.15;
const INPUT_OPEN = 1;
const RACE_STARTED = 2;
const RACE_OVER = 4;

const COL_INK = PALETTE.ink;
const COL_PETROL = '#245568';
const COL_SEAGLASS = PALETTE.seaGlass;
const COL_PAPER = PALETTE.vellum;
const COL_APRICOT = PALETTE.copper;
const COL_ACCENT = '#FF9C82';
const COL_RIVAL = '#8FD6FF';
const COL_REEF = '#FF817B';
const COL_LILY = '#98DDA8';

const other = (p: Skipper): Skipper => p === 0 ? 1 : 0;
const teamColor = (p: Skipper) => p === 0 ? COL_SEAGLASS : COL_RIVAL;
const rounded = (n: number) => Math.round(n * 1000) / 1000;
const inRange = (n: unknown, min: number, max: number): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const unit = (n: unknown): n is number => inRange(n, 0, 1);
const nat = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isSkipper = (n: unknown): n is Skipper => n === 0 || n === 1;
const isPaper = (v: unknown): v is string => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

function wireBoat(v: unknown): v is WireBoat {
  if (!Array.isArray(v) || v.length !== 11) return false;
  const [x, y, vx, vy, a, bank, shock, perks, paper, cleared, coins]: readonly unknown[] = v;
  return unit(x) && unit(y) && inRange(vx, -1, 1) && inRange(vy, -1, 1)
    && inRange(a, -TAU, TAU) && inRange(bank, -1, 1) && unit(shock)
    && nat(perks) && perks <= 7 && isPaper(paper) && nat(cleared) && nat(coins);
}

function wireFlick(m: Record<string, unknown>): WindFlick | null {
  const { sx, sy, ex, ey, st, pr } = m;
  return unit(sx) && unit(sy) && unit(ex) && unit(ey) && unit(st) && unit(pr)
    ? { sx, sy, ex, ey, st, pr } : null;
}

function newBoat(): Boat {
  return {
    x: 0, y: 0, px: 0, py: 0, vx: 0, vy: 0, gustX: 0, gustY: 0, angle: 0, prevAngle: 0, bank: 0, spin: 0,
    shock: 0, wake: 0, streak: 0, streakTimer: 0, score: 0, cleared: 0, coins: 0, perks: 0,
    paper: COL_PAPER, shade: '#B8CBC4', well: '#7E9996', rim: '#FCFFF9',
  };
}

function catchRadius(b: Boat) { return CATCH_RADIUS * (b.perks & WIDE_SAIL ? 1.35 : 1); }
function buoyCount(stage: number) { return Math.min(6, 3 + stage); }
function flickStrength(d: number) {
  return clamp((d - MIN_FLICK_DIST) / (MAX_FLICK_DIST - MIN_FLICK_DIST), 0.14, 1);
}

// Earliest contact within this step, relative to the drifting buoy. This avoids
// awarding every simultaneous crossing to whichever boat is updated first.
function buoyEntry(b: Boat, buoy: Buoy) {
  const sx = b.px - buoy.px, sy = b.py - buoy.py;
  const dx = b.x - buoy.x - sx, dy = b.y - buoy.y - sy;
  const c = sx * sx + sy * sy - (buoy.r + BOAT_R + 4) ** 2;
  if (c <= 0) return 0;
  const a = dx * dx + dy * dy, h = sx * dx + sy * dy;
  const disc = h * h - a * c;
  if (a === 0 || h >= 0 || disc < 0) return Infinity;
  const t = (-h - Math.sqrt(disc)) / a;
  return t <= 1 ? t : Infinity;
}

/**
 * БУМАЖНАЯ РЕГАТА — направляем бумажный кораблик порывами ветра через
 * пронумерованные буйки.
 *
 * Управление (на стекле):
 *   проведи пером от области вокруг лодки в нужную сторону и отпусти —
 *   порыв ветра толкнёт парус в направлении и с силой росчерка.
 */
export class Regatta implements Scene {
  name = 'regatta';

  private ctxRef: SceneContext | null = null;
  private unsubStroke: (() => void) | null = null;
  private seed = 1;
  private worldW = DUEL_W;
  private worldH = DUEL_H;
  private bounds = this.pondBounds(DUEL_W, DUEL_H);

  private shell = new Shell(
    'regatta',
    () => this.restart(),
    () => this.revive(),
  );

  private boats: [Boat, Boat] = [newBoat(), newBoat()];
  private player: Skipper = 0;
  private multiplayer = false;
  private guestRig = false;
  private hostOpen = false;
  private hostTick = 0;
  private inputAfter = 0;
  private stateTick = 0;
  private stateAt = -Infinity;
  private sentAt = -Infinity;
  private gustSerial = 0;
  private lastGuestGust = 0;
  private effectSerial = 0;
  private lastEffect = 0;
  private poseTicks = new Float64Array(POSE_HISTORY);
  private poseX = new Float32Array(POSE_HISTORY);
  private poseY = new Float32Array(POSE_HISTORY);

  private get guest() { return this.multiplayer && this.player === 1; }
  private get localBoat() { return this.boats[this.player]; }

  // Течение (начиная со 2 этапа)
  private curX = 0;
  private curY = 0;

  // Курс и счёт
  private buoys: Buoy[] = [];
  private hazards: Hazard[] = [];
  private lanes: BreezeLane[] = [];
  private nextBuoy = 0;
  private stage = 1;
  private startTime = START_TIME;
  private timeLeft = START_TIME;
  private courseTime = 0;
  private hasMoved = false;
  private stageBannerT = 0;
  private over = false;
  private overT = 0;
  private t = 0;

  // Жест ветра (через onStroke)
  private strokeActive = false;
  private strokeStartX = 0;
  private strokeStartY = 0;
  private strokeEndX = 0;
  private strokeEndY = 0;
  private strokePressure = 0.5;
  private strokeViewW = 0;
  private strokeViewH = 0;
  private strokeTick = 0;
  private strokePtsX = new Float32Array(MAX_STROKE_PTS);
  private strokePtsY = new Float32Array(MAX_STROKE_PTS);
  private strokeCount = 0;
  private catchMissT = 0;

  // Предвыделенные пулы эффектов
  private ripples: Ripple[] = [];
  private rippleHead = 0;
  private gusts: Gust[] = [];
  private gustHead = 0;
  private motes: WaterMote[] = [];

  // Кэш статичного слоя пруда
  private pondCanvas: HTMLCanvasElement | null = null;
  private pondW = 0;
  private pondH = 0;
  private pondDpr = 0;

  constructor() {
    for (let i = 0; i < MAX_RIPPLES; i++) {
      this.ripples.push({ x: 0, y: 0, r: 0, maxR: 30, life: 0, maxLife: 1, color: COL_SEAGLASS });
    }
    for (let i = 0; i < MAX_GUSTS; i++) {
      this.gusts.push({ x0: 0, y0: 0, x1: 0, y1: 0, life: 0, maxLife: 0.6, strength: 0.5, pressure: 0.5, player: 0 });
    }
    for (let i = 0; i < MAX_MOTES; i++) {
      this.motes.push({ x: 0, y: 0, phase: i * 0.7, size: 1.5 + (i % 3) * 0.7 });
    }
  }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.unsubStroke?.();
    this.unsubStroke = ctx.input.onStroke((kind, x, y, pressure) => {
      this.handleStroke(ctx, kind, x, y, pressure);
    });
    this.restart();
    duel.on(this.onDuelMessage);
  }

  exit(_ctx: SceneContext) {
    duel.off(this.onDuelMessage);
    this.clearGesture();
    this.unsubStroke?.();
    this.unsubStroke = null;
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) {
    this.clearGesture();
    this.shell.pause(ctx);
  }

  private clearGesture() {
    this.strokeActive = false;
    this.strokeCount = 0;
  }

  private restart() {
    const ctx = this.ctxRef;
    if (!ctx) return;
    this.multiplayer = duel.connected;
    this.player = this.multiplayer && !duel.isHost ? 1 : 0;
    this.seed = this.multiplayer ? duel.seed : (Date.now() & 0xffff) | 11;
    // Both devices simulate/display the same geometry, even with different aspect ratios.
    this.worldW = this.multiplayer ? DUEL_W : Math.max(420, ctx.w);
    this.worldH = this.multiplayer ? DUEL_H : Math.max(300, ctx.h);
    this.bounds = this.pondBounds(this.worldW, this.worldH);
    this.boats = [newBoat(), newBoat()];
    const perks = (owns(ctx.save, 'regatta_catch') ? WIDE_SAIL : 0)
      | (owns(ctx.save, 'regatta_keel') ? KEEL : 0)
      | (owns(ctx.save, 'regatta_time') ? EXTRA_TIME : 0);
    this.setRig(this.localBoat, perks, skinColor(ctx.save, 'boat', COL_PAPER));
    this.guestRig = false;
    this.hostOpen = false;
    this.hostTick = this.inputAfter = this.stateTick = 0;
    this.sentAt = this.stateAt = -Infinity;
    this.gustSerial = this.lastGuestGust = this.effectSerial = this.lastEffect = 0;
    this.poseTicks.fill(0);

    this.stage = 1;
    this.startTime = START_TIME + (perks & EXTRA_TIME ? 10 : 0);
    this.timeLeft = this.startTime;
    this.hasMoved = false;
    this.stageBannerT = 0;
    this.over = false;
    this.overT = this.t = this.courseTime = 0;
    this.catchMissT = 0;
    this.rippleHead = this.gustHead = 0;
    for (const rp of this.ripples) rp.life = 0;
    for (const gust of this.gusts) gust.life = 0;
    this.clearGesture();

    this.localBoat.x = this.worldW * 0.24;
    this.localBoat.y = this.worldH * 0.56;
    this.buildCourse();
    const rng = makeRng(this.seed ^ 0x9e37);
    for (const m of this.motes) {
      m.x = rng() * this.worldW;
      m.y = rng() * this.worldH;
    }
    this.syncCamera(ctx);
    this.shell.score = () => this.localBoat.score;
    this.shell.begin(ctx);
  }

  private setRig(b: Boat, perks: number, paper: string) {
    b.perks = perks;
    if (paper === b.paper) return;
    b.paper = paper;
    b.shade = mixHex(paper, COL_INK, 0.24);
    b.well = mixHex(paper, COL_INK, 0.5);
    b.rim = mixHex(paper, '#FFFFFF', 0.56);
  }

  private steadyBoat(b: Boat, x: number, y: number, angle: number) {
    b.x = b.px = x;
    b.y = b.py = y;
    b.angle = b.prevAngle = angle;
    b.vx = b.vy = b.gustX = b.gustY = b.bank = b.spin = b.wake = b.shock = 0;
  }

  private revive() {
    const b = this.localBoat;
    this.steadyBoat(b, b.x, b.y, b.angle);
    this.over = false;
    this.overT = 0;
    this.timeLeft += 20;
    this.hasMoved = false;
    this.clearGesture();
  }

  private viewScale(ctx: SceneContext) {
    return Math.max(0.001, Math.min(ctx.w / this.worldW, ctx.h / this.worldH));
  }

  private syncCamera(ctx: SceneContext) {
    ctx.r.camX = this.worldW / 2;
    ctx.r.camY = this.worldH / 2;
    ctx.r.camZoom = this.viewScale(ctx);
    ctx.r.camRot = 0;
  }

  private pondBounds(w: number, h: number) {
    return {
      left: 26,
      right: Math.max(120, w - 26),
      top: 54,
      bottom: Math.max(140, h - 26),
    };
  }

  private buildCourse() {
    const rng = makeRng(this.seed ^ Math.imul(this.stage, 0x9e3779b1));
    const count = buoyCount(this.stage);
    const { left: bankL, right: bankR, top: bankT, bottom: bankB } = this.bounds;
    const left = bankL + 28, right = bankR - 28, top = bankT + 30, bottom = bankB - 28;
    const startX = this.multiplayer ? this.worldW * 0.24 : this.localBoat.x;
    const startY = this.multiplayer ? this.worldH * 0.56 : this.localBoat.y;
    const maxLeg = Math.max(156, Math.hypot(right - left, bottom - top) * 0.48);
    this.buoys.length = this.hazards.length = this.lanes.length = 0;
    this.nextBuoy = 0;

    const currentAngle = rng() * TAU;
    const currentSpeed = this.stage < 2 ? 0 : Math.min(24, 10 + this.stage * 2.5);
    this.curX = Math.cos(currentAngle) * currentSpeed;
    this.curY = Math.sin(currentAngle) * currentSpeed;
    // Reserve the first eddy before packing the waypoints, even on a small pond.
    if (this.stage >= 2) this.placeHazard(rng, 'eddy', 62 + Math.min(16, this.stage * 3), startX, startY);
    const eddy = this.hazards[0];

    let prevX = startX, prevY = startY;
    for (let i = 0; i < count; i++) {
      let bestX = left, bestY = top, best = -Infinity;
      for (let attempt = 0; attempt < 64; attempt++) {
        const x = left + rng() * (right - left), y = top + rng() * (bottom - top);
        const leg = Math.hypot(x - prevX, y - prevY);
        const dStart = Math.hypot(x - startX, y - startY);
        let gap = dStart;
        for (const buoy of this.buoys) gap = Math.min(gap, Math.hypot(x - buoy.x, y - buoy.y));
        const edge = Math.min(x - left, right - x, y - top, bottom - y);
        const eddyCore = eddy ? Math.max(0, eddy.r * 0.65 + 32 - Math.hypot(x - eddy.x, y - eddy.y)) : 0;
        const grade = Math.min(gap, 104) + edge * 0.22 - Math.max(0, leg - maxLeg) * 2
          - Math.max(0, 67 - gap) * 5 - Math.max(0, (i === 0 ? 110 : 58) - dStart) * 5 - eddyCore * 7;
        if (grade > best) { best = grade; bestX = x; bestY = y; }
      }
      this.buoys.push({
        x: bestX, y: bestY, anchorX: bestX, anchorY: bestY, px: bestX, py: bestY,
        r: 18, order: i + 1, pulse: rng() * TAU,
      });
      prevX = bestX;
      prevY = bestY;
    }

    const first = this.buoys[0];
    const bearing = Math.atan2(first.y - startY, first.x - startX);
    if (this.multiplayer) {
      // New heats start side by side and at equal range to buoy 1.
      const side = (this.seed + this.stage) % 2 === 0 ? 26 : -26;
      const dx = Math.sin(bearing) * side, dy = -Math.cos(bearing) * side;
      this.steadyBoat(this.boats[0], startX + dx, startY + dy, bearing);
      this.steadyBoat(this.boats[1], startX - dx, startY - dy, bearing);
    } else if (!this.hasMoved) {
      this.steadyBoat(this.localBoat, startX, startY, bearing);
    }

    this.placeHazard(rng, 'reef', 21, startX, startY);
    if (this.stage >= 2) this.placeHazard(rng, 'reef', 19, startX, startY);
    this.placeHazard(rng, 'lily', 20, startX, startY);
    this.placeHazard(rng, 'lily', 17, startX, startY);
    if (this.stage >= 5) this.placeHazard(rng, 'eddy', 54, startX, startY);

    this.addBreeze(startX, startY, first.x, first.y, false);
    this.addBreeze(this.buoys[1].x, this.buoys[1].y, this.buoys[2].x, this.buoys[2].y, true);
    this.moveBuoys();
  }

  private placeHazard(rng: () => number, kind: HazardKind, radius: number, startX: number, startY: number) {
    const { left, right, top, bottom } = this.bounds;
    for (let r = radius; r >= radius * 0.65; r *= 0.82) {
      const margin = kind === 'eddy' ? r * 0.78 : r + 2 * BOAT_R + 3;
      let best = -Infinity, bestX = 0, bestY = 0;
      for (let i = 0; i < 60; i++) {
        const fx = i < 4 ? i % 2 : rng();
        const fy = i < 4 ? Math.floor(i / 2) : rng();
        const x = left + margin + fx * (right - left - margin * 2);
        const y = top + margin + fy * (bottom - top - margin * 2);
        let gap = Math.hypot(x - startX, y - startY) - r - (this.multiplayer ? 53 : 30);
        for (const b of this.buoys) {
          const clearance = kind === 'eddy' ? r * 0.65 + 29 : r + b.r + 13;
          gap = Math.min(gap, Math.hypot(x - b.x, y - b.y) - clearance);
        }
        for (const h of this.hazards) {
          const channel = kind === 'eddy' || h.kind === 'eddy' ? 12 : 2 * BOAT_R + 4;
          gap = Math.min(gap, Math.hypot(x - h.x, y - h.y) - r - h.r - channel);
        }
        if (gap < 0) continue;
        // Place features close enough to a leg to offer an actual routing choice.
        const first = this.buoys[0];
        let onLeg = first !== undefined && segmentHitsCircle(startX, startY, first.x, first.y, x, y, r + 30);
        for (let j = 1; !onLeg && j < this.buoys.length; j++) {
          const a = this.buoys[j - 1], b = this.buoys[j];
          onLeg = segmentHitsCircle(a.x, a.y, b.x, b.y, x, y, r + 30);
        }
        const inset = Math.min(x - left, right - x, y - top, bottom - y) - margin;
        const grade = Math.min(gap, 26) + (onLeg ? 30 : 0) + Math.min(inset, 32) * 0.28;
        if (grade > best) { best = grade; bestX = x; bestY = y; }
      }
      if (best > -Infinity) {
        this.hazards.push({ kind, x: bestX, y: bestY, r, tilt: rng() * TAU });
        return;
      }
    }
  }

  private addBreeze(x: number, y: number, ex: number, ey: number, crosswind: boolean) {
    const bearing = Math.atan2(ey - y, ex - x) + (crosswind ? Math.PI / 2 : 0);
    this.lanes.push({
      x: (x + ex) * 0.5, y: (y + ey) * 0.5,
      ux: Math.cos(bearing), uy: Math.sin(bearing),
      length: crosswind ? 59 : clamp(Math.hypot(ex - x, ey - y) * 0.36, 40, 95),
      width: crosswind ? 18 : 23, crosswind,
    });
  }

  private moveBuoys() {
    if (this.stage < 3) return;
    for (const b of this.buoys) {
      b.px = b.x;
      b.py = b.y;
      b.x = b.anchorX + Math.sin(this.courseTime * 1.12 + b.pulse) * 8;
      b.y = b.anchorY + Math.sin(this.courseTime * 1.53 + b.pulse * 1.7) * 6;
    }
  }

  private canFlick(ctx: SceneContext) {
    return ctx.scene === this.name && this.shell.phase === 'playing' && !this.over
      && (!this.multiplayer || (duel.connected && duel.seed === this.seed && (this.guest ? this.hostOpen : this.guestRig)));
  }

  private handleStroke(
    ctx: SceneContext,
    kind: 'down' | 'move' | 'up' | 'cancel',
    nx: number,
    ny: number,
    pressure: number,
  ) {
    const screenX = nx * ctx.w, screenY = ny * ctx.h;
    if (kind === 'cancel' || !unit(nx) || !unit(ny) || !this.canFlick(ctx)
      || (screenX >= ctx.w - 74 && screenY <= 74)) {
      this.clearGesture();
      return;
    }

    const zoom = this.viewScale(ctx);
    const rawX = (screenX - ctx.w / 2) / zoom + this.worldW / 2;
    const rawY = (screenY - ctx.h / 2) / zoom + this.worldH / 2;
    const b = this.localBoat;
    if (kind === 'down') {
      this.clearGesture();
      if (!inRange(rawX, 0, this.worldW) || !inRange(rawY, 0, this.worldH)) return;
      if (Math.hypot(rawX - b.x, rawY - b.y) > catchRadius(b)) {
        this.catchMissT = 0.38;
        return;
      }
      this.strokeActive = true;
      this.strokeStartX = this.strokeEndX = this.strokePtsX[0] = rawX;
      this.strokeStartY = this.strokeEndY = this.strokePtsY[0] = rawY;
      this.strokePressure = unit(pressure) ? pressure : 0.5;
      this.strokeTick = this.stateTick;
      this.strokeViewW = ctx.w;
      this.strokeViewH = ctx.h;
      this.strokeCount = 1;
      return;
    }
    if (!this.strokeActive) return;
    if (this.strokeViewW !== ctx.w || this.strokeViewH !== ctx.h) {
      this.clearGesture();
      return;
    }

    const x = clamp(rawX, 0, this.worldW), y = clamp(rawY, 0, this.worldH);
    if (kind === 'move') {
      this.strokeEndX = x;
      this.strokeEndY = y;
      if (unit(pressure)) this.strokePressure = pressure;
      const last = this.strokeCount - 1;
      const dx = x - this.strokePtsX[last], dy = y - this.strokePtsY[last];
      if (dx * dx + dy * dy >= 25) {
        const i = Math.min(this.strokeCount, MAX_STROKE_PTS - 1);
        this.strokePtsX[i] = x;
        this.strokePtsY[i] = y;
        this.strokeCount = Math.min(this.strokeCount + 1, MAX_STROKE_PTS);
      }
      return;
    }

    const sx = this.strokeStartX, sy = this.strokeStartY;
    const pr = this.strokePressure, q = this.strokeTick;
    this.clearGesture();
    // Only the down-to-up displacement counts, not movement along the preview trail.
    const distance = Math.hypot(x - sx, y - sy);
    if (distance < MIN_FLICK_DIST) return;
    if (this.guest) {
      const nsx = rounded(sx / this.worldW), nsy = rounded(sy / this.worldH);
      const nex = rounded(x / this.worldW), ney = rounded(y / this.worldH);
      const packedDistance = Math.hypot((nex - nsx) * this.worldW, (ney - nsy) * this.worldH);
      if (packedDistance < MIN_FLICK_DIST) return;
      duel.sendEvent({
        k: 'gust', rs: this.seed, q, i: ++this.gustSerial,
        sx: nsx, sy: nsy, ex: nex, ey: ney,
        st: rounded(flickStrength(packedDistance)), pr: rounded(pr),
      });
      return;
    }
    this.applyGust(ctx, this.player, sx, sy, x, y, pr);
  }

  private applyGust(ctx: SceneContext, p: Skipper, sx: number, sy: number, ex: number, ey: number, pr: number) {
    const dx = ex - sx, dy = ey - sy, d = Math.hypot(dx, dy);
    if (d < MIN_FLICK_DIST) return;
    const ux = dx / d, uy = dy / d, strength = flickStrength(d);
    const b = this.boats[p];
    const impulse = (MIN_IMPULSE + strength * (MAX_IMPULSE - MIN_IMPULSE)) * (b.perks & WIDE_SAIL ? 1.15 : 1);
    this.queueGust(b, ux * impulse, uy * impulse);

    if (this.multiplayer) {
      const rival = this.boats[other(p)];
      const along = clamp((rival.x - sx) * ux + (rival.y - sy) * uy, 0, Math.min(d, MAX_FLICK_DIST));
      const gap = Math.hypot(rival.x - sx - ux * along, rival.y - sy - uy * along);
      const wash = impulse * 0.48 * clamp(1 - gap / 46, 0, 1);
      if (wash > 0) this.queueGust(rival, ux * wash, uy * wash);
      this.emitEffect({
        k: 'gust', p,
        sx: rounded(sx / this.worldW), sy: rounded(sy / this.worldH),
        ex: rounded(ex / this.worldW), ey: rounded(ey / this.worldH),
        st: rounded(strength), pr: rounded(pr),
      });
    }
    this.hasMoved = true;
    this.showGust(ctx, p, sx, sy, ex, ey, strength, pr);
  }

  private queueGust(b: Boat, x: number, y: number) {
    b.gustX += x;
    b.gustY += y;
    const pending = Math.hypot(b.gustX, b.gustY);
    // Bound stacked flicks so excess input at the speed cap doesn't bank a long push.
    if (pending > MAX_GUST_SPEED) {
      b.gustX *= MAX_GUST_SPEED / pending;
      b.gustY *= MAX_GUST_SPEED / pending;
    }
  }

  private showGust(ctx: SceneContext, p: Skipper, sx: number, sy: number, ex: number, ey: number, st: number, pr: number) {
    const dx = ex - sx, dy = ey - sy, d = Math.hypot(dx, dy);
    // Rounding normalized endpoints on the wire can shave off just under one world unit.
    if (d < MIN_FLICK_DIST - 1) return;
    this.spawnGust(sx, sy, ex, ey, st, pr, p);
    const b = this.boats[p], color = teamColor(p);
    this.spawnRipple(b.x, b.y, 38 + st * 22, color);
    for (let i = 0; i < 8; i++) {
      const f = 0.2 + (i / 8) * 0.7;
      const x = sx + dx * f + (Math.random() - 0.5) * 14;
      const y = sy + dy * f + (Math.random() - 0.5) * 14;
      const v = (90 + st * 160) * (0.6 + Math.random() * 0.5) / d;
      ctx.r.spawn(x, y, dx * v, dy * v, 0.35 + Math.random() * 0.25, 2 + st * 1.5,
        i % 2 === 0 ? color : COL_PAPER, { drag: 2.8 });
    }
    ctx.audio.boost();
  }

  private spawnRipple(x: number, y: number, maxR: number, color: string) {
    const rp = this.ripples[this.rippleHead];
    this.rippleHead = (this.rippleHead + 1) % MAX_RIPPLES;
    rp.x = x;
    rp.y = y;
    rp.r = 6;
    rp.maxR = maxR;
    rp.life = 0.75;
    rp.maxLife = 0.75;
    rp.color = color;
  }
  private spawnGust(x0: number, y0: number, x1: number, y1: number, strength: number, pressure: number, player: Skipper) {
    const g = this.gusts[this.gustHead];
    this.gustHead = (this.gustHead + 1) % MAX_GUSTS;
    g.x0 = x0;
    g.y0 = y0;
    g.x1 = x1;
    g.y1 = y1;
    g.life = 0.65;
    g.maxLife = 0.65;
    g.strength = strength;
    g.pressure = pressure;
    g.player = player;
  }

  update(ctx: SceneContext, dt: number) {
    if (this.multiplayer && !duel.connected) {
      // Keep the local hull and the last synchronized course on link loss.
      this.multiplayer = false;
      this.clearGesture();
    }

    const playing = this.shell.update(ctx, dt);
    if (!playing) {
      this.clearGesture();
    } else {
      this.updateEffects(dt);
      if (!this.over && !this.guest && (!this.multiplayer || this.guestRig)) {
        this.stepRace(ctx, dt);
      } else if (this.guest && this.hostOpen && this.hasMoved && !this.over) {
        this.addWake(this.boats[0], dt);
        this.addWake(this.boats[1], dt);
      }
      if (this.over) {
        this.overT += dt;
        if (this.overT > 0.75) {
          const b = this.localBoat;
          if (this.multiplayer) {
            duel.oppScore = this.boats[other(this.player)].score;
            duel.oppDone = true; // Both boats share the same finish time.
          }
          this.shell.finish(ctx, {
            title: t('РЕГАТА ЗАВЕРШЕНА'), score: b.score,
            note: t("этап {0} · буйков {1}", { 0: (this.stage), 1: (b.cleared) }),
          });
        }
      }
    }

    if (this.multiplayer && !this.guest) {
      this.hostTick++;
      const open = playing && this.guestRig && !this.over;
      if (!open) this.inputAfter = this.hostTick;
      this.publishState(open);
    }
  }

  private stepRace(ctx: SceneContext, dt: number) {
    this.courseTime += dt;
    this.moveBuoys();
    // A tap, a hover, or waiting at the line never starts the clock.
    if (!this.hasMoved) return;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    if (this.timeLeft === 0) { this.endRace(ctx); return; }

    this.stepBoat(ctx, this.player, dt);
    if (this.multiplayer) {
      this.stepBoat(ctx, other(this.player), dt);
      this.bumpHulls(ctx);
    }
    if (this.timeLeft === 0) { this.endRace(ctx); return; }

    this.trimBoat(this.localBoat, dt);
    if (this.multiplayer) this.trimBoat(this.boats[other(this.player)], dt);

    const target = this.buoys[this.nextBuoy];
    if (!target) return;
    const localHit = buoyEntry(this.localBoat, target);
    const rivalHit = this.multiplayer ? buoyEntry(this.boats[other(this.player)], target) : Infinity;
    if (!Number.isFinite(Math.min(localHit, rivalHit))) return;
    const p = localHit === rivalHit
      ? ((this.seed + this.stage + target.order) % 2 === 0 ? 0 : 1)
      : localHit < rivalHit ? this.player : other(this.player);
    this.claimBuoy(ctx, p, target);
  }

  private stepBoat(ctx: SceneContext, p: Skipper, dt: number) {
    const b = this.boats[p];
    b.px = b.x;
    b.py = b.y;
    b.shock = Math.max(0, b.shock - dt);
    b.streakTimer = Math.max(0, b.streakTimer - dt);
    if (b.streakTimer === 0) b.streak = 0;

    const drift = b.perks & KEEL ? 0.5 : 1;
    let ax = this.curX * drift, ay = this.curY * drift, yaw = 0;
    for (const lane of this.lanes) {
      const dx = b.x - lane.x, dy = b.y - lane.y;
      const across = Math.abs(-dx * lane.uy + dy * lane.ux) / lane.width;
      const along = Math.abs(dx * lane.ux + dy * lane.uy) / lane.length;
      if (across >= 1 || along >= 1) continue;
      const push = (lane.crosswind ? 192 : 146) * smoothstep(1 - across) * clamp((1 - along) * 4, 0, 1);
      ax += lane.ux * push;
      ay += lane.uy * push;
    }
    for (const h of this.hazards) {
      if (h.kind !== 'eddy') continue;
      const dx = b.x - h.x, dy = b.y - h.y, d = Math.hypot(dx, dy);
      if (d >= h.r) continue;
      const radial = d / h.r, depth = 1 - radial;
      const nx = d > 0.001 ? dx / d : Math.cos(h.tilt);
      const ny = d > 0.001 ? dy / d : Math.sin(h.tilt);
      const dir = h.tilt < Math.PI ? 1 : -1;
      const tx = -ny * dir, ty = nx * dir;
      const tangentSpeed = b.vx * tx + b.vy * ty;
      // A fast flick with the swirl at the rim turns the pull into a useful sling.
      const sling = clamp((radial - 0.52) * 5, 0, 1) * clamp((tangentSpeed - 95) / 115, 0, 1);
      const flow = smoothstep(clamp(depth * 5, 0, 1)) * drift;
      const pull = (108 + 192 * depth) * (1 - sling * 0.96) * clamp(d / 12, 0, 1);
      const swirl = 100 + 85 * depth + 290 * sling;
      ax += (-nx * pull + tx * swirl) * flow;
      ay += (-ny * pull + ty * swirl) * flow;
      yaw += dir * (3 + 9 * depth) * (1 - sling * 0.95) * flow;
    }
    b.spin = damp(b.spin, yaw, 0.14, dt);
    // Spend the gust over several ticks. Lighter drag at low speed keeps the
    // coasting range of a flick even though its initial shove is smaller.
    const remaining = Math.exp(-dt / GUST_SETTLE);
    const gustRate = (1 - remaining) / dt;
    const dragRate = WATER_DRAG + SPEED_DRAG * Math.min(1, Math.hypot(b.vx, b.vy) / MAX_SPEED);
    const drag = Math.exp(-dragRate * dt);
    const flow = (1 - drag) / dragRate;
    b.vx = b.vx * drag + (ax + b.gustX * gustRate) * flow;
    b.vy = b.vy * drag + (ay + b.gustY * gustRate) * flow;
    b.gustX *= remaining;
    b.gustY *= remaining;
    this.capBoatSpeed(b);
    b.x += b.vx * dt;
    b.y += b.vy * dt;

    for (const h of this.hazards) {
      if (h.kind !== 'eddy') this.bounceHazard(ctx, p, h);
    }
    this.bounceBank(ctx, b);
  }

  private capBoatSpeed(b: Boat) {
    const limit = b.perks & WIDE_SAIL ? MAX_GUST_SPEED : MAX_SPEED;
    const speed = Math.hypot(b.vx, b.vy);
    if (speed > limit) {
      b.vx *= limit / speed;
      b.vy *= limit / speed;
    }
  }

  private bounceHazard(ctx: SceneContext, p: Skipper, h: Hazard) {
    const b = this.boats[p];
    const dx = b.x - h.x, dy = b.y - h.y, reach = BOAT_R + h.r;
    const d = Math.hypot(dx, dy);
    if (d >= reach) return;
    const nx = d > 0.001 ? dx / d : Math.cos(h.tilt);
    const ny = d > 0.001 ? dy / d : Math.sin(h.tilt);
    b.x = h.x + nx * (reach + 0.15);
    b.y = h.y + ny * (reach + 0.15);
    const incoming = b.vx * nx + b.vy * ny;
    if (incoming >= 0) return;

    const reef = h.kind === 'reef';
    const keep = reef ? 0.90 : 0.44;
    const bounce = reef ? 0.96 : 0.24;
    b.vx = (b.vx - incoming * nx) * keep - incoming * bounce * nx;
    b.vy = (b.vy - incoming * ny) * keep - incoming * bounce * ny;
    if (incoming > -6) return;
    if (reef) {
      b.streak = b.streakTimer = 0;
      if (b.shock > 0) return;
      b.shock = 0.52;
      b.spin += 1.9;
      const loss = REEF_PENALTY * (b.perks & KEEL ? 0.5 : 1);
      this.timeLeft = Math.max(0, this.timeLeft - loss);
      this.bumpEffect(ctx, p, 'reef', b.x, b.y, loss);
    } else {
      this.bumpEffect(ctx, p, 'lily', b.x, b.y, 0);
    }
  }

  private bounceBank(ctx: SceneContext, b: Boat) {
    const { left, right, top, bottom } = this.bounds;
    const x = clamp(b.x, left + BOAT_R, right - BOAT_R);
    const y = clamp(b.y, top + BOAT_R, bottom - BOAT_R);
    let impact = 0;
    if ((b.x - x) * b.vx > 0) { impact = Math.abs(b.vx); b.vx *= -0.45; }
    if ((b.y - y) * b.vy > 0) { impact = Math.max(impact, Math.abs(b.vy)); b.vy *= -0.45; }
    b.x = x;
    b.y = y;
    if (impact > 18) {
      this.spawnRipple(x, y, 34, COL_SEAGLASS);
      ctx.audio.bounce(0.75);
    }
  }

  private bumpHulls(ctx: SceneContext) {
    const [a, b] = this.boats;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
    if (d >= BOAT_R * 2) return;
    const nx = d > 0.001 ? dx / d : 1, ny = d > 0.001 ? dy / d : 0;
    const sep = (BOAT_R * 2 - d + 0.15) * 0.5;
    a.x -= nx * sep;
    a.y -= ny * sep;
    b.x += nx * sep;
    b.y += ny * sep;
    const closing = (a.vx - b.vx) * nx + (a.vy - b.vy) * ny;
    if (closing > 0) {
      const j = closing * 0.85; // equal-mass contact, restitution 0.7
      a.vx -= j * nx;
      a.vy -= j * ny;
      b.vx += j * nx;
      b.vy += j * ny;
      this.capBoatSpeed(a);
      this.capBoatSpeed(b);
      if (closing > 18) this.bumpEffect(ctx, 0, 'hull', (a.x + b.x) / 2, (a.y + b.y) / 2, 0);
    }
    this.bounceBank(ctx, a);
    this.bounceBank(ctx, b);
  }

  private trimBoat(b: Boat, dt: number) {
    b.prevAngle = b.angle;
    const speed = Math.hypot(b.vx, b.vy);
    let turn = b.spin * dt;
    if (speed > 8) {
      const steer = smoothstep(clamp((speed - 8) / 56, 0, 1)) * Math.max(0.03, 1 - Math.abs(b.spin) / 7);
      const nose = angleLerp(b.angle, Math.atan2(b.vy, b.vx), 1 - Math.exp(-5.6 * steer * dt));
      turn += nose - b.angle;
    }
    b.angle = (b.angle + turn) % TAU;
    b.bank = damp(b.bank, clamp(turn / (4 * dt), -1, 1) * 0.55, 0.16, dt);
    this.addWake(b, dt);
  }

  private addWake(b: Boat, dt: number) {
    const speed = Math.hypot(b.vx, b.vy);
    if (speed <= 12) return;
    b.wake += speed * dt;
    if (b.wake >= 26) {
      b.wake %= 26;
      this.spawnRipple(b.x - Math.cos(b.angle) * 12, b.y - Math.sin(b.angle) * 12,
        24 + Math.min(18, speed * 0.04), COL_SEAGLASS);
    }
  }

  private claimBuoy(ctx: SceneContext, p: Skipper, target: Buoy) {
    const b = this.boats[p];
    b.cleared++;
    b.streak = Math.min(5, b.streak + 1);
    b.streakTimer = 4.2;
    const gain = 100 + this.stage * 25 + (b.streak - 1) * 50 + (this.multiplayer ? LEAD_BONUS : 0);
    b.score += gain;
    b.coins++;
    if (p === this.player) ctx.save.coins++;
    this.timeLeft = Math.min(MAX_TIME, this.timeLeft + 3.5);
    this.showBuoyClaim(ctx, p, target.x, target.y, gain, b.streak);
    this.emitEffect({ k: 'buoy', p, x: rounded(target.x / this.worldW), y: rounded(target.y / this.worldH), gain, combo: b.streak });

    this.nextBuoy++;
    if (this.nextBuoy < this.buoys.length) return;
    this.stage++;
    const bonus = 250 + this.stage * 50;
    b.score += bonus;
    b.coins += 3;
    if (p === this.player) ctx.save.coins += 3;
    this.timeLeft = Math.min(MAX_TIME, this.timeLeft + 10);
    this.clearGesture();
    this.inputAfter = this.hostTick;
    this.buildCourse();
    this.showStage(ctx, p, this.stage, bonus);
    this.emitEffect({ k: 'stage', p, stg: this.stage, gain: bonus });
  }

  private showBuoyClaim(ctx: SceneContext, p: Skipper, x: number, y: number, gain: number, combo: number) {
    const color = teamColor(p);
    const streak = combo > 1 ? ` ×${combo}` : '';
    this.spawnRipple(x, y, 58, color);
    ctx.r.burst(x, y, 14, 170, color, 0.55);
    if (this.multiplayer) {
      ctx.r.popup(x, y - 24, t("P{0}  +{1}{2}  ·  Лидер +{3}", { 0: (p + 1), 1: (gain - LEAD_BONUS), 2: (streak), 3: (LEAD_BONUS) }), color, 14);
    } else {
      ctx.r.popup(x, y - 20, `+${gain}${streak}`, combo >= 3 ? COL_APRICOT : color, 15);
    }
    ctx.audio.pickup();
    if (p === this.player) ctx.input.vibrate(14);
  }

  private bumpEffect(ctx: SceneContext, p: Skipper, what: BumpKind, x: number, y: number, loss: number) {
    this.showBump(ctx, p, what, x, y, loss);
    this.emitEffect({ k: 'bump', what, p, x: rounded(x / this.worldW), y: rounded(y / this.worldH), loss });
  }

  private showBump(ctx: SceneContext, p: Skipper, what: BumpKind, x: number, y: number, loss: number) {
    const color = what === 'reef' ? COL_REEF : what === 'lily' ? COL_LILY : COL_APRICOT;
    this.spawnRipple(x, y, what === 'lily' ? 33 : 51, color);
    if (what === 'reef') {
      ctx.r.burst(x, y, 11, 125, color, 0.44);
      ctx.r.popup(x, y - 25, t("Риф −{0} с", { 0: (String(loss).replace('.', ',')) }), color, 15);
      ctx.audio.thud();
      if (p === this.player) ctx.input.vibrate(34);
    } else {
      ctx.audio.bounce(what === 'lily' ? 0.67 : 1.24);
      if (what === 'hull') ctx.input.vibrate(16);
    }
  }

  private showStage(ctx: SceneContext, p: Skipper, stage: number, bonus: number) {
    this.stageBannerT = 1.6;
    ctx.r.flash(COL_SEAGLASS, 0.15);
    const title = this.multiplayer ? `P${p + 1}  +${bonus}` : `+${bonus}`;
    ctx.r.popup(this.worldW * 0.5, this.worldH * 0.36, t("ЭТАП {0}  {1}", { 0: (stage), 1: (title) }), teamColor(p), 19);
    ctx.audio.win();
  }

  private endRace(ctx: SceneContext) {
    this.over = true;
    this.overT = 0;
    this.clearGesture();
    ctx.audio.fail();
  }

  private updateEffects(dt: number) {
    this.t += dt;
    this.catchMissT = Math.max(0, this.catchMissT - dt);
    this.stageBannerT = Math.max(0, this.stageBannerT - dt);

    for (const rp of this.ripples) {
      if (rp.life <= 0) continue;
      rp.life -= dt;
      rp.r = rp.maxR - (rp.maxR - 6) * (rp.life / rp.maxLife) ** 2;
    }
    for (const g of this.gusts) if (g.life > 0) g.life -= dt;

    for (const m of this.motes) {
      m.x += (this.curX * 0.85 + Math.sin(this.t * 0.9 + m.phase) * 4) * dt;
      m.y += (this.curY * 0.85 + Math.cos(this.t * 0.8 + m.phase) * 3) * dt;
      if (m.x < 0) m.x += this.worldW;
      if (m.x > this.worldW) m.x -= this.worldW;
      if (m.y < 0) m.y += this.worldH;
      if (m.y > this.worldH) m.y -= this.worldH;
    }
  }

  private publishState(open: boolean) {
    const now = performance.now();
    if (now - this.sentAt < STATE_MS) return;
    this.sentAt = now;
    const [a, b] = this.boats;
    const slot = this.hostTick % POSE_HISTORY;
    if (open) {
      this.poseTicks[slot] = this.hostTick;
      this.poseX[slot] = b.x;
      this.poseY[slot] = b.y;
    }
    duel.oppScore = b.score;
    duel.sendState({
      b1: this.packBoat(a), b2: this.packBoat(b),
      cur: [rounded(this.curX / this.worldW), rounded(this.curY / this.worldH)],
      nb: this.nextBuoy, stg: this.stage, tm: rounded(this.timeLeft), sc: [a.score, b.score],
      rs: this.seed, q: this.hostTick, pt: rounded(this.courseTime),
      flags: (open ? INPUT_OPEN : 0) | (this.hasMoved ? RACE_STARTED : 0) | (this.over ? RACE_OVER : 0),
    }, STATE_MS);
  }

  private packBoat(b: Boat): WireBoat {
    return [rounded(b.x / this.worldW), rounded(b.y / this.worldH),
      rounded(b.vx / MAX_GUST_SPEED), rounded(b.vy / MAX_GUST_SPEED),
      rounded(b.angle), rounded(b.bank), rounded(b.shock), b.perks, b.paper, b.cleared, b.coins];
  }

  private emitEffect(event: Record<string, unknown>) {
    if (!this.multiplayer || this.guest || !duel.connected) return;
    duel.sendEvent({ ...event, rs: this.seed, eid: ++this.effectSerial });
  }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name || !this.multiplayer || !duel.connected
      || m.game !== this.name || m.rs !== this.seed || duel.seed !== this.seed) return;
    if (this.guest) {
      if (m.t === 'state') this.acceptState(ctx, m);
      else if (m.t === 'evt') this.acceptEffect(ctx, m);
    } else if (m.t === 'evt') {
      this.acceptGuest(ctx, m);
    }
  };

  private acceptGuest(ctx: SceneContext, m: Record<string, unknown>) {
    if (m.k === 'rig') {
      if (this.guestRig || !nat(m.perks) || m.perks > 7 || !isPaper(m.paper)) return;
      this.setRig(this.boats[1], m.perks, m.paper);
      this.guestRig = true;
      // There is one race clock. Either starting-time perk extends it once.
      if ((m.perks & EXTRA_TIME) && this.startTime === START_TIME) {
        this.startTime += 10;
        this.timeLeft += 10;
      }
      return;
    }
    if (m.k !== 'gust' || !this.canFlick(ctx)) return;
    const { i, q } = m;
    if (!nat(i) || i <= this.lastGuestGust || !nat(q) || q <= this.inputAfter
      || q > this.hostTick || this.hostTick - q >= POSE_HISTORY) return;
    const slot = q % POSE_HISTORY;
    if (this.poseTicks[slot] !== q) return;
    const gust = wireFlick(m);
    if (!gust) return;
    const sx = gust.sx * this.worldW, sy = gust.sy * this.worldH;
    const ex = gust.ex * this.worldW, ey = gust.ey * this.worldH;
    // Check the authoritative pose shown when the pen went down, not the
    // position reached after a stroke's duration plus network latency.
    if (Math.hypot(sx - this.poseX[slot], sy - this.poseY[slot]) > catchRadius(this.boats[1]) + 0.6
      || Math.hypot(ex - sx, ey - sy) < MIN_FLICK_DIST) return;
    this.lastGuestGust = i;
    this.applyGust(ctx, 1, sx, sy, ex, ey, gust.pr);
  }

  private acceptState(ctx: SceneContext, m: Record<string, unknown>) {
    const { b1, b2, cur, nb, stg, tm, sc, q, pt, flags } = m;
    if (!nat(q) || q <= this.stateTick || !nat(stg) || stg < this.stage
      || !nat(nb) || nb >= buoyCount(stg) || (stg === this.stage && nb < this.nextBuoy)
      || !inRange(tm, 0, MAX_TIME) || !inRange(pt, this.courseTime, Number.MAX_SAFE_INTEGER)
      || !nat(flags) || flags > 7 || !wireBoat(b1) || !wireBoat(b2)
      || !Array.isArray(cur) || cur.length !== 2 || !Array.isArray(sc) || sc.length !== 2) return;
    const [curX, curY]: readonly unknown[] = cur;
    const [s1, s2]: readonly unknown[] = sc;
    if (!inRange(curX, -1, 1) || !inRange(curY, -1, 1) || !nat(s1) || !nat(s2)
      || s1 < this.boats[0].score || s2 < this.boats[1].score || b2[10] < this.localBoat.coins) return;

    const first = this.stateTick === 0;
    const stageChanged = stg !== this.stage;
    const open = (flags & INPUT_OPEN) !== 0;
    const { perks, paper } = this.localBoat;
    const now = performance.now();
    const blend = clamp((now - this.stateAt) / STATE_MS, 0, 1);
    this.stateAt = now;
    this.stateTick = q;
    this.hostOpen = open;
    this.hasMoved = (flags & RACE_STARTED) !== 0;
    this.courseTime = pt;
    if (stageChanged || !open) this.clearGesture();
    if (stageChanged) {
      this.stage = stg;
      this.buildCourse();
      this.stageBannerT = 1.6;
    } else {
      this.moveBuoys();
    }
    const snap = first || stageChanged || !open;
    ctx.save.coins += b2[10] - this.localBoat.coins;
    this.unpackBoat(this.boats[0], b1, snap, blend);
    this.unpackBoat(this.boats[1], b2, snap, blend);
    this.setRig(this.boats[0], b1[7], b1[8]);
    this.boats[0].score = s1;
    this.boats[1].score = s2;
    duel.oppScore = s1;
    this.nextBuoy = nb;
    this.curX = curX * this.worldW;
    this.curY = curY * this.worldH;
    this.timeLeft = tm;
    this.startTime = START_TIME + ((b1[7] | perks) & EXTRA_TIME ? 10 : 0);
    if ((flags & RACE_OVER) && !this.over) this.endRace(ctx);

    // Announce the guest rig only once the host is listening for this round.
    if (first) duel.sendEvent({ k: 'rig', rs: this.seed, perks, paper });
  }

  private unpackBoat(b: Boat, data: WireBoat, snap: boolean, blend: number) {
    const [x, y, vx, vy, angle, bank, shock, , , cleared, coins] = data;
    b.px = snap ? x * this.worldW : b.px + (b.x - b.px) * blend;
    b.py = snap ? y * this.worldH : b.py + (b.y - b.py) * blend;
    b.prevAngle = snap ? angle : angleLerp(b.prevAngle, b.angle, blend);
    b.x = x * this.worldW;
    b.y = y * this.worldH;
    b.vx = vx * MAX_GUST_SPEED;
    b.vy = vy * MAX_GUST_SPEED;
    b.angle = angle;
    b.bank = bank;
    b.shock = shock;
    b.cleared = cleared;
    b.coins = coins;
  }

  private acceptEffect(ctx: SceneContext, m: Record<string, unknown>) {
    const { eid, p } = m;
    if (!nat(eid) || eid <= this.lastEffect || !isSkipper(p) || this.shell.phase !== 'playing' || this.over) return;
    switch (m.k) {
      case 'gust': {
        const g = wireFlick(m);
        if (!g) return;
        this.showGust(ctx, p, g.sx * this.worldW, g.sy * this.worldH, g.ex * this.worldW, g.ey * this.worldH, g.st, g.pr);
        break;
      }
      case 'buoy': {
        const { x, y, gain, combo } = m;
        if (!unit(x) || !unit(y) || !nat(gain) || gain < LEAD_BONUS || !nat(combo) || combo < 1 || combo > 5) return;
        this.showBuoyClaim(ctx, p, x * this.worldW, y * this.worldH, gain, combo);
        break;
      }
      case 'bump': {
        const { x, y, what, loss } = m;
        if (!unit(x) || !unit(y) || !inRange(loss, 0, REEF_PENALTY)
          || (what !== 'reef' && what !== 'lily' && what !== 'hull')) return;
        this.showBump(ctx, p, what, x * this.worldW, y * this.worldH, loss);
        break;
      }
      case 'stage': {
        const { stg, gain } = m;
        if (!nat(stg) || stg < this.stage || stg > this.stage + 1 || !nat(gain)) return;
        this.showStage(ctx, p, stg, gain);
        break;
      }
      default: return;
    }
    this.lastEffect = eid;
  }

  private ensurePondCache(w: number, h: number, dpr: number) {
    if (this.pondCanvas && this.pondW === w && this.pondH === h && this.pondDpr === dpr) {
      return this.pondCanvas;
    }
    const c = this.pondCanvas ?? document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * dpr));
    c.height = Math.max(1, Math.round(h * dpr));
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Глубокий фон пруда: полуночная прусская тушь -> петроль
    const bg = g.createRadialGradient(w * 0.5, h * 0.48, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    bg.addColorStop(0, COL_PETROL);
    bg.addColorStop(0.55, '#173A4E');
    bg.addColorStop(1, COL_INK);
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);

    // Тонкие световые контуры глубины (стилистика оптического светового стола)
    g.strokeStyle = 'rgba(160, 242, 219, 0.065)';
    g.lineWidth = 1;
    for (let i = 1; i <= 5; i++) {
      const inset = i * 26;
      const rw = w - inset * 2;
      const rh = h - inset * 2 - 20;
      if (rw <= 40 || rh <= 40) break;
      const rad = Math.min(48, rw * 0.2, rh * 0.2);
      this.traceRoundRect(g, inset, inset + 16, rw, rh, rad);
      g.stroke();
    }

    // Вырезанные из бумаги мягкие берега по краям
    const b = this.pondBounds(w, h);
    g.save();
    g.beginPath();
    g.rect(0, 0, w, h);
    this.traceRoundRectPath(g, b.left, b.top, b.right - b.left, b.bottom - b.top, 26);
    g.fillStyle = 'rgba(10, 26, 39, 0.55)';
    g.fill('evenodd');
    g.restore();

    // Тонкая кромка берега цвета морского стекла
    g.strokeStyle = 'rgba(160, 242, 219, 0.18)';
    g.lineWidth = 1.5;
    this.traceRoundRect(g, b.left, b.top, b.right - b.left, b.bottom - b.top, 26);
    g.stroke();

    // Декоративные бумажные кувшинки по углам берега
    const drawLily = (lx: number, ly: number, lr: number, rot: number, alpha: number) => {
      g.save();
      g.translate(lx, ly);
      g.rotate(rot);
      g.fillStyle = `rgba(36, 85, 104, ${alpha})`;
      g.strokeStyle = `rgba(160, 242, 219, ${alpha * 0.65})`;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(0, 0);
      g.arc(0, 0, lr, 0.25, TAU - 0.25);
      g.closePath();
      g.fill();
      g.stroke();
      g.restore();
    };
    drawLily(18, h - 18, 26, -0.6, 0.55);
    drawLily(42, h - 10, 15, -1.2, 0.45);
    drawLily(w - 18, h - 16, 24, -2.5, 0.55);
    drawLily(16, 46, 20, 0.7, 0.45);

    this.pondCanvas = c;
    this.pondW = w;
    this.pondH = h;
    this.pondDpr = dpr;
    return c;
  }
  private traceRoundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    g.beginPath();
    this.traceRoundRectPath(g, x, y, w, h, r);
  }

  private traceRoundRectPath(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    g.moveTo(x + rad, y);
    g.arcTo(x + w, y, x + w, y + h, rad);
    g.arcTo(x + w, y + h, x, y + h, rad);
    g.arcTo(x, y + h, x, y, rad);
    g.arcTo(x, y, x + w, y, rad);
    g.closePath();
  }


  private drawBreeze(g: CanvasRenderingContext2D, lane: BreezeLane) {
    const { length, width, crosswind } = lane;
    g.save();
    g.translate(lane.x, lane.y);
    g.rotate(Math.atan2(lane.uy, lane.ux));
    this.traceRoundRect(g, -length, -width, 2 * length, 2 * width, width);
    g.fillStyle = crosswind ? 'rgba(255, 174, 115, 0.10)' : 'rgba(160, 242, 219, 0.10)';
    g.fill();
    g.lineWidth = 1;
    g.strokeStyle = crosswind ? 'rgba(255, 174, 115, 0.32)' : 'rgba(160, 242, 219, 0.28)';
    g.stroke();
    g.clip();

    g.strokeStyle = crosswind ? 'rgba(255, 191, 153, 0.65)' : 'rgba(160, 242, 219, 0.65)';
    g.lineWidth = 1.35;
    g.beginPath();
    const slide = (this.t * (crosswind ? 75 : 52)) % 28;
    for (let x = -length - 8 + slide; x < length; x += 28) {
      g.moveTo(x - 6, -5);
      g.lineTo(x + 2, 0);
      g.lineTo(x - 6, 5);
      g.moveTo(x - 16, -width * 0.52);
      g.lineTo(x, -width * 0.52);
      g.moveTo(x - 11, width * 0.52);
      g.lineTo(x + 4, width * 0.52);
    }
    g.stroke();
    g.restore();
  }

  private drawHazard(g: CanvasRenderingContext2D, h: Hazard) {
    g.save();
    g.translate(h.x, h.y);
    if (h.kind === 'eddy') {
      this.drawEddy(g, h);
    } else if (h.kind === 'lily') {
      g.rotate(h.tilt + Math.sin(this.t * 1.6 + h.tilt) * 0.12);
      g.fillStyle = '#4A8977';
      g.strokeStyle = COL_LILY;
      g.lineWidth = 1.25;
      g.beginPath();
      g.moveTo(0, 0);
      g.arc(0, 0, h.r, 0.32, TAU - 0.32);
      g.closePath();
      g.fill();
      g.stroke();
      g.fillStyle = 'rgba(179, 230, 172, 0.35)';
      g.beginPath();
      g.moveTo(0, 0);
      g.arc(0, 0, h.r - 2, 3, 4.72);
      g.closePath();
      g.fill();
      g.strokeStyle = 'rgba(190, 242, 195, 0.64)';
      g.beginPath();
      g.moveTo(-h.r * 0.82, 0);
      g.lineTo(0, 0);
      g.moveTo(-h.r * 0.58, -h.r * 0.56);
      g.lineTo(-h.r * 0.34, 0);
      g.lineTo(-h.r * 0.5, h.r * 0.48);
      g.stroke();
    } else {
      // Granite's coral waterline and angular facets distinguish it from soft pads.
      g.rotate(h.tilt);
      g.strokeStyle = 'rgba(255, 129, 123, 0.58)';
      g.lineWidth = 1.3;
      g.setLineDash([4, 4]);
      g.beginPath();
      g.arc(0, 0, h.r + 4, 0, TAU);
      g.stroke();
      g.setLineDash([]);
      g.scale(h.r, h.r);
      g.fillStyle = '#647B8A';
      g.strokeStyle = '#BAD0D6';
      g.lineWidth = 0.055;
      g.beginPath();
      g.moveTo(-0.96, -0.12);
      g.lineTo(-0.49, -0.82);
      g.lineTo(0.4, -0.91);
      g.lineTo(0.97, -0.13);
      g.lineTo(0.53, 0.8);
      g.lineTo(-0.31, 0.85);
      g.closePath();
      g.fill();
      g.stroke();
      g.fillStyle = '#9EAFB6';
      g.beginPath();
      g.moveTo(-0.49, -0.82);
      g.lineTo(0.4, -0.91);
      g.lineTo(0.62, -0.24);
      g.lineTo(-0.22, 0.18);
      g.closePath();
      g.fill();
      g.fillStyle = '#405965';
      g.beginPath();
      g.moveTo(-0.22, 0.18);
      g.lineTo(0.97, -0.13);
      g.lineTo(0.53, 0.8);
      g.lineTo(-0.31, 0.85);
      g.closePath();
      g.fill();
    }
    g.restore();
  }

  private drawEddy(g: CanvasRenderingContext2D, h: Hazard) {
    g.fillStyle = 'rgba(9, 34, 52, 0.48)';
    g.strokeStyle = 'rgba(143, 214, 255, 0.42)';
    g.lineWidth = 1.25;
    g.setLineDash([4, 6]);
    g.beginPath();
    g.arc(0, 0, h.r, 0, TAU);
    g.fill();
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = 'rgba(4, 21, 39, 0.46)';
    g.beginPath();
    g.arc(0, 0, h.r * 0.37, 0, TAU);
    g.fill();
    const dir = h.tilt < Math.PI ? 1 : -1;
    g.strokeStyle = 'rgba(143, 214, 255, 0.72)';
    g.lineWidth = 1.6;
    g.beginPath();
    for (let i = 0; i < 3; i++) {
      const bearing = h.tilt + i * TAU / 3 + this.t * dir * 1.28;
      for (let j = 0; j <= 16; j++) {
        const f = j / 16;
        const a = bearing + dir * f * 2.2, r = h.r * (0.92 - 0.77 * f);
        const x = Math.cos(a) * r, y = Math.sin(a) * r;
        if (j === 0) g.moveTo(x, y);
        else g.lineTo(x, y);
      }
      // The bright rim chevrons show the direction of a slingshot.
      const a = bearing - dir * 0.17, r = h.r * 0.84;
      const x = Math.cos(a) * r, y = Math.sin(a) * r;
      const tx = -Math.sin(a) * dir, ty = Math.cos(a) * dir;
      g.moveTo(x - tx * 5 + ty * 4, y - ty * 5 - tx * 4);
      g.lineTo(x + tx * 3, y + ty * 3);
      g.lineTo(x - tx * 5 - ty * 4, y - ty * 5 + tx * 4);
    }
    g.stroke();
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = this.worldW, h = this.worldH;
    this.syncCamera(ctx);
    const zoom = r.camZoom;
    const pond = this.ensurePondCache(w, h, r.dpr * zoom);
    r.ui();
    g.fillStyle = COL_INK;
    g.fillRect(0, 0, ctx.w, ctx.h);
    r.restore();

    r.camera();
    g.beginPath();
    g.rect(0, 0, w, h);
    g.clip();
    g.drawImage(pond, 0, 0, w, h);

    g.fillStyle = 'rgba(160, 242, 219, 0.28)';
    for (const m of this.motes) {
      g.beginPath();
      g.arc(m.x, m.y, m.size, 0, TAU);
      g.fill();
    }

    g.save();
    const { left, right, top, bottom } = this.bounds;
    this.traceRoundRect(g, left, top, right - left, bottom - top, 26);
    g.clip();
    for (const lane of this.lanes) this.drawBreeze(g, lane);
    for (const feature of this.hazards) this.drawHazard(g, feature);
    g.restore();

    for (const rp of this.ripples) {
      if (rp.life <= 0) continue;
      const a = clamp(rp.life / rp.maxLife, 0, 1);
      g.globalAlpha = a * 0.55;
      g.strokeStyle = rp.color;
      g.lineWidth = 1.5 + a;
      g.beginPath();
      g.arc(rp.x, rp.y, rp.r, 0, TAU);
      g.stroke();
    }
    g.globalAlpha = 1;

    const blend = this.guest ? clamp((performance.now() - this.stateAt) / STATE_MS, 0, 1) : alpha;
    const boat = this.localBoat;
    const bx = boat.px + (boat.x - boat.px) * blend;
    const by = boat.py + (boat.y - boat.py) * blend;
    const target = this.buoys[this.nextBuoy];
    if (target) {
      g.save();
      g.strokeStyle = 'rgba(255, 156, 130, 0.26)';
      g.lineWidth = 1.5;
      g.setLineDash([5, 9]);
      g.lineDashOffset = -this.t * 28;
      g.beginPath();
      g.moveTo(bx, by);
      g.lineTo(target.px + (target.x - target.px) * blend, target.py + (target.y - target.py) * blend);
      g.stroke();
      g.restore();
    }

    for (const b of this.buoys) if (b !== target) this.drawBuoy(r, b, false, blend);
    if (target) this.drawBuoy(r, target, true, blend);

    // Hover is a visual cursor, never a source of impulses or network events.
    const surf = ctx.input.surface;
    const screenX = surf.x * ctx.w, screenY = surf.y * ctx.h;
    const hx = (screenX - ctx.w / 2) / zoom + w / 2;
    const hy = (screenY - ctx.h / 2) / zoom + h / 2;
    const hover = surf.phase === 'hover' && this.canFlick(ctx)
      && inRange(hx, 0, w) && inRange(hy, 0, h) && !(screenX >= ctx.w - 74 && screenY <= 74);
    const catchR = catchRadius(boat);
    const near = hover && Math.hypot(hx - boat.x, hy - boat.y) <= catchR;

    g.save();
    g.globalAlpha = this.strokeActive ? 0.65 : this.catchMissT > 0
      ? 0.55 + Math.sin(this.t * 28) * 0.25 : near ? 0.52 : this.hasMoved ? 0.22 : 0.38;
    g.strokeStyle = this.strokeActive ? COL_ACCENT : near ? COL_APRICOT : teamColor(this.player);
    g.lineWidth = this.strokeActive || near ? 2 : 1.25;
    g.setLineDash([7, 7]);
    g.lineDashOffset = -this.t * 14;
    g.beginPath();
    g.arc(boat.x, boat.y, catchR, 0, TAU);
    g.stroke();
    g.restore();

    for (const gust of this.gusts) {
      if (gust.life <= 0) continue;
      this.drawWindRibbon(g, gust.x0, gust.y0, gust.x1, gust.y1, gust.strength, gust.pressure,
        gust.life / gust.maxLife * 0.85, false, teamColor(gust.player));
    }
    if (this.strokeActive) {
      const d = Math.hypot(this.strokeEndX - this.strokeStartX, this.strokeEndY - this.strokeStartY);
      this.drawWindStrokeTrail(g, d >= MIN_FLICK_DIST ? flickStrength(d) : 0, this.strokePressure);
    }

    if (this.multiplayer) this.drawPaperBoat(r, other(this.player), blend);
    this.drawPaperBoat(r, this.player, blend);
    if (hover && !this.strokeActive) {
      r.ring(hx, hy, near ? 12 : 9, near ? 'rgba(255, 174, 115, 0.78)' : 'rgba(160, 242, 219, 0.45)', 1.5);
    }

    r.drawParticles();
    r.restore();
    r.drawPopups();
    this.renderHud(ctx);
    this.shell.render(ctx);
  }

  private drawBuoy(r: SceneContext['r'], b: Buoy, active: boolean, blend: number) {
    const g = r.ctx;
    const x = b.px + (b.x - b.px) * blend;
    const y = b.py + (b.y - b.py) * blend;
    const bob = this.stage >= 3 ? Math.sin(this.courseTime * 2.1 + b.pulse) * 2.2 : 0;
    if (this.stage >= 3) r.ring(x, y + 4, b.r + 4 + bob, 'rgba(160, 242, 219, 0.15)', 1);
    const passed = b.order <= this.nextBuoy;
    g.save();
    g.translate(x, y - bob);

    if (passed) {
      g.globalAlpha = 0.38;
      r.circle(0, 0, b.r * 0.72, 'rgba(36, 85, 104, 0.7)');
      r.ring(0, 0, b.r * 0.72, COL_SEAGLASS, 1.5);
      r.text('✓', 0, 1, 13, COL_SEAGLASS, 'center', 700);
      g.restore();
      return;
    }

    if (active) {
      const pulse = 0.5 + 0.5 * Math.sin(this.t * 4.5 + b.pulse);
      r.glow(0, 0, b.r * (2.2 + pulse * 0.6), COL_ACCENT, 0.28 + pulse * 0.16);
      r.ring(0, 0, b.r + 6 + pulse * 5, 'rgba(255, 156, 130, 0.45)', 1.5);

      // Восьмигранный бумажный буёк
      g.fillStyle = COL_ACCENT;
      g.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU + this.t * 0.45;
        const rad = i % 2 === 0 ? b.r : b.r * 0.84;
        const px = Math.cos(a) * rad;
        const py = Math.sin(a) * rad;
        if (i === 0) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.closePath();
      g.fill();

      g.fillStyle = COL_PAPER;
      g.beginPath();
      g.arc(0, 0, b.r * 0.56, 0, TAU);
      g.fill();

      r.text(String(b.order), 0, 1, 15, COL_INK, 'center', 800);
    } else {
      // Будущий буёк — приглушённый петроль и морское стекло
      g.globalAlpha = 0.82;
      g.fillStyle = COL_PETROL;
      g.beginPath();
      g.arc(0, 0, b.r * 0.82, 0, TAU);
      g.fill();
      r.ring(0, 0, b.r * 0.82, COL_SEAGLASS, 1.5);
      r.text(String(b.order), 0, 1, 13, COL_PAPER, 'center', 700);
    }

    g.restore();
  }

  private drawPaperBoat(r: SceneContext['r'], p: Skipper, blend: number) {
    const g = r.ctx;
    const b = this.boats[p];
    const x = b.px + (b.x - b.px) * blend;
    const y = b.py + (b.y - b.py) * blend;
    if (b.shock > 0) {
      r.glow(x, y, 32, COL_REEF, b.shock * 0.9);
      r.ring(x, y, 23, COL_REEF, 1.5);
    }

    g.save();
    g.translate(x, y);
    g.rotate(angleLerp(b.prevAngle, b.angle, blend));

    g.fillStyle = 'rgba(7, 21, 32, 0.45)';
    g.beginPath();
    g.ellipse(0, 5, 22, 11, 0, 0, TAU);
    g.fill();

    g.scale(1, 1 - Math.abs(b.bank) * 0.2);
    g.lineJoin = 'round';
    // The flat keel and two lifted ends read as a hull before the folds are drawn.
    g.fillStyle = b.shade;
    g.strokeStyle = 'rgba(16, 40, 58, 0.66)';
    g.lineWidth = 1.4;
    g.beginPath();
    g.moveTo(-22, -9);
    g.lineTo(-12, -6);
    g.lineTo(13, -6);
    g.lineTo(24, -11);
    g.lineTo(20, 1);
    g.lineTo(12, 13);
    g.lineTo(-13, 13);
    g.lineTo(-20, 3);
    g.closePath();
    g.fill();
    g.stroke();

    // Dark open well, framed by two narrow turned-over gunwales.
    g.fillStyle = b.well;
    g.beginPath();
    g.moveTo(-22, -9);
    g.lineTo(-11, -3);
    g.lineTo(13, -3);
    g.lineTo(24, -11);
    g.lineTo(18, 0);
    g.lineTo(12, 5);
    g.lineTo(-10, 5);
    g.lineTo(-15, 1);
    g.closePath();
    g.fill();

    g.fillStyle = b.rim;
    g.beginPath();
    g.moveTo(-22, -9);
    g.lineTo(-12, -6);
    g.lineTo(13, -6);
    g.lineTo(24, -11);
    g.lineTo(13, -3);
    g.lineTo(-11, -3);
    g.closePath();
    g.fill();

    // A peaked center tuck rises from the well; the ridge separates its paper faces.
    g.fillStyle = b.shade;
    g.beginPath();
    g.moveTo(-10, 5);
    g.lineTo(-1, -17);
    g.lineTo(12, 5);
    g.closePath();
    g.fill();
    g.stroke();
    g.fillStyle = b.rim;
    g.beginPath();
    g.moveTo(-10, 5);
    g.lineTo(-1, -17);
    g.lineTo(1, 5);
    g.closePath();
    g.fill();

    // Leave the swept end panels shaded; the broad near face shows the actual skin.
    g.fillStyle = b.paper;
    g.beginPath();
    g.moveTo(-15, 1);
    g.lineTo(-10, 5);
    g.lineTo(12, 5);
    g.lineTo(18, 0);
    g.lineTo(10, 13);
    g.lineTo(-12, 13);
    g.closePath();
    g.fill();

    g.strokeStyle = b.rim;
    g.lineWidth = 1.4;
    g.beginPath();
    g.moveTo(-22, -9);
    g.lineTo(-15, 1);
    g.lineTo(-10, 5);
    g.lineTo(12, 5);
    g.lineTo(18, 0);
    g.lineTo(24, -11);
    g.stroke();

    // A small stripe on the bow keeps player identity separate from the paper tint.
    g.strokeStyle = this.multiplayer ? teamColor(p) : COL_ACCENT;
    g.lineWidth = 2;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(12, 8.5);
    g.lineTo(16.5, 4.5);
    g.stroke();

    g.restore();
    if (this.multiplayer) r.label(`P${p + 1}`, x, y + 29, 11, teamColor(p), 'center', 800);
  }

  private drawWindStrokeTrail(g: CanvasRenderingContext2D, strength: number, pressure: number) {
    if (this.strokeCount < 2) return;
    const width = 2 + pressure * 3.5;

    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';

    // Мягкое свечение вдоль шлейфа
    g.strokeStyle = strength > 0 ? 'rgba(160, 242, 219, 0.35)' : 'rgba(235, 242, 234, 0.25)';
    g.lineWidth = width + 5;
    g.beginPath();
    g.moveTo(this.strokePtsX[0], this.strokePtsY[0]);
    for (let i = 1; i < this.strokeCount; i++) {
      g.lineTo(this.strokePtsX[i], this.strokePtsY[i]);
    }
    g.stroke();

    // Основная линия росчерка
    g.strokeStyle = strength > 0 ? COL_SEAGLASS : COL_PAPER;
    g.lineWidth = width;
    g.stroke();

    // Наконечник направления ветра
    this.drawWindRibbon(
      g,
      this.strokeStartX,
      this.strokeStartY,
      this.strokeEndX,
      this.strokeEndY,
      strength,
      pressure,
      0.95,
      true,
    );
    g.restore();
  }

  private drawWindRibbon(
    g: CanvasRenderingContext2D,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    strength: number,
    pressure: number,
    alpha: number,
    preview: boolean,
    color: string = COL_SEAGLASS,
  ) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) return;

    const ang = Math.atan2(dy, dx);
    const nx = -dy / dist;
    const ny = dx / dist;

    g.save();
    g.globalAlpha = alpha;
    g.lineCap = 'round';

    if (!preview) {
      g.strokeStyle = color;
      g.lineWidth = 1.6 + pressure * 2.2;
      g.beginPath();
      g.moveTo(x0, y0);
      g.lineTo(x1, y1);
      g.stroke();

      // Боковые воздушные струйки
      g.strokeStyle = 'rgba(235, 242, 234, 0.55)';
      g.lineWidth = 1.1;
      for (const s of [-7, 7]) {
        g.beginPath();
        g.moveTo(x0 + dx * 0.15 + nx * s, y0 + dy * 0.15 + ny * s);
        g.lineTo(x0 + dx * 0.85 + nx * s, y0 + dy * 0.85 + ny * s);
        g.stroke();
      }
    }

    // Стрелка-шеврон на конце вектора ветра
    if (strength > 0) {
      const head = 9 + strength * 6;
      g.translate(x1, y1);
      g.rotate(ang);
      g.strokeStyle = preview ? COL_APRICOT : color;
      g.lineWidth = 2.4;
      g.beginPath();
      g.moveTo(-head, -head * 0.58);
      g.lineTo(0, 0);
      g.lineTo(-head, head * 0.58);
      g.stroke();
    }

    g.restore();
  }

  private renderHud(ctx: SceneContext) {
    const { r, w, h } = ctx;
    const b = this.localBoat;
    const score = this.multiplayer ? `P${this.player + 1}  ${b.score}` : String(b.score);
    const peerLabel = `${duel.peerName}: ${duel.oppScore}${duel.oppDone ? ' ✓' : ''}`;
    const panelW = Math.min(210, w - 24);
    const low = this.multiplayer && w - 98 - r.textWidth(peerLabel, 12, 700) < panelW;
    const y = low ? h - 54 : 12;
    const timerX = 12 + panelW - 44;
    const urgent = this.hasMoved && this.timeLeft < 8;

    r.ui();
    r.panel(12, y, panelW, 42, 12, 0.72);
    r.text(score, 24, y + 14, 17, this.multiplayer ? teamColor(this.player) : COL_PAPER, 'left', 800);
    r.text(t("Этап {0} · Буй {1}/{2}", { 0: (this.stage), 1: (this.nextBuoy + 1), 2: (this.buoys.length) }),
      24, y + 31, 10.5, COL_SEAGLASS, 'left', 600);
    r.text(t("{0} с", { 0: (this.timeLeft.toFixed(1)) }), timerX, y + 15, 16, urgent ? COL_REEF : COL_PAPER, 'center', 800);
    r.bar(timerX - 26, y + 30, 52, 4, this.timeLeft / this.startTime, urgent ? COL_REEF : COL_SEAGLASS);

    if (this.shell.phase === 'playing' && !this.over) {
      const waiting = this.multiplayer && (this.guest ? !this.hostOpen : !this.guestRig);
      const hint = waiting ? (this.guest ? t('Ждём старт от ведущего') : t('Ждём второй кораблик'))
        : this.hasMoved ? '' : t('Смахни от своего кораблика к бую 1');
      if (hint) {
        const pw = Math.min(w - 28, r.textWidth(hint, 12.5, 600) + 28);
        const hintY = low ? h - 94 : h - 46;
        r.panel((w - pw) * 0.5, hintY, pw, 32, 12, 0.72);
        r.text(hint, w * 0.5, hintY + 16, 12.5, COL_PAPER, 'center', 600);
      }
    }

    if (this.stageBannerT > 0) {
      r.ctx.globalAlpha = clamp(this.stageBannerT, 0, 1);
      r.label(t("Этап {0}", { 0: (this.stage) }), w * 0.5, h * 0.24, 24, COL_SEAGLASS, 'center', 800);
      const tip = this.stage === 2 ? t('Вихри: скользи вдоль обода') : this.stage === 3 ? t('Буйки дрейфуют') : '';
      if (tip) r.label(tip, w * 0.5, h * 0.24 + 24, 13, COL_PAPER, 'center', 700);
      r.ctx.globalAlpha = 1;
    }

    r.restore();
  }
}
