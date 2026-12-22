import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { Engine, Scene, SceneContext, owns } from '../core/Engine';
import { drawGesture } from '../core/Gestures';
import { Shell } from '../core/Shell';
import { clamp, damp, fbm, lerp, makeNoise1D, makeRng, mixHex, TAU } from '../core/math';

interface Pad { x: number; w: number; y: number; }

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const natural = (n: unknown): n is number => finite(n) && Number.isSafeInteger(n) && n >= 0;
const milli = (n: number) => Math.round(n * 1e3) / 1e3;

interface PoseSample {
  t: number;
  x: number; y: number;
  vx: number; vy: number;
  angle: number; angVel: number;
}

/** Локация: цвета, тяготение, ветер. Сменяется каждые три доставки. */
interface World {
  name: string;
  sky: [string, string, string];
  far: [string, string];
  soil: [string, string];
  rim: string;
  planet: [string, string, string] | null;
  gravity: number;
  /** Сила ветра, px/с². 0 — безветрие. */
  wind: number;
  /** Сколько туманных (пылевых) банок лежит на локации. */
  fog: number;
  dust: string;
}
const WORLDS: World[] = [
  { get name() { return t('ЛУНА'); }, sky: ['#04050d', '#0b1026', '#1b1d3a'], far: ['#141731', '#1c2040'], soil: ['#565d7c', '#1e2238'],
    rim: '#aab3d6', planet: ['#9fd0ff', '#3b6fd0', '#152a66'], gravity: 62, wind: 0, fog: 0, dust: '#9aa2c0' },
  { get name() { return t('ЕВРОПА'); }, sky: ['#020812', '#0a2238', '#1c4a66'], far: ['#12304a', '#1a3e5c'], soil: ['#b8d8e8', '#3a6078'],
    rim: '#f2fbff', planet: ['#f0d8b0', '#c08a50', '#5a3418'], gravity: 54, wind: 0, fog: 2, dust: '#d8eef8' },
  { get name() { return t('МАРС'); }, sky: ['#1a0806', '#5a2412', '#c06a3a'], far: ['#3a1810', '#4a2014'], soil: ['#9a5232', '#3a1a10'],
    rim: '#f0a878', planet: null, gravity: 76, wind: 46, fog: 0, dust: '#d08a5a' },
  { get name() { return t('ТИТАН'); }, sky: ['#171003', '#4a3812', '#9a7a30'], far: ['#33280e', '#40330f'], soil: ['#75632e', '#2a2410'],
    rim: '#e6c878', planet: ['#f0dca0', '#c9a250', '#6a5020'], gravity: 68, wind: 70, fog: 3, dust: '#c9a85a' },
  { get name() { return t('ИО'); }, sky: ['#0a0a04', '#2a2408', '#5a4a10'], far: ['#28220a', '#34300c'], soil: ['#a89a30', '#3a3410'],
    rim: '#f0e060', planet: ['#f0c890', '#b0703a', '#4a2810'], gravity: 72, wind: 95, fog: 1, dust: '#d8c850' },
  { get name() { return t('ВЕНЕРА'); }, sky: ['#2a1404', '#8a4a10', '#e0a040'], far: ['#5a300c', '#6e3c10'], soil: ['#b0702a', '#40200a'],
    rim: '#ffd890', planet: null, gravity: 90, wind: 80, fog: 4, dust: '#f0c070' },
];

/** Корабль локации: чем дальше, тем крупнее, тяжелее и неповоротливее. */
interface Ship {
  name: string;
  scale: number;
  /** Во сколько раз корпус выше базового: дальние ракеты длиннее. */
  tall: number;
  /** Предельная угловая скорость, рад/с. */
  turn: number;
  /** Насколько вяло корабль набирает и гасит вращение (сек, полупериод). */
  lag: number;
  thrust: number;
  burn: number;
  /** Расход маневровых двигателей на рад/с вращения. */
  rcs: number;
  hull: string;
}
const SHIPS: Ship[] = [
  { get name() { return t('СКАУТ'); },    scale: 1.0,  tall: 1.0, turn: 1.25, lag: 0.10, thrust: 200, burn: 8.5,  rcs: 1.6, hull: '#e6ecff' },
  { get name() { return t('КУРЬЕР'); },   scale: 1.15, tall: 1.5, turn: 1.05, lag: 0.14, thrust: 194, burn: 9.0,  rcs: 1.9, hull: '#d8f0ff' },
  { get name() { return t('ГРУЗОВИК'); }, scale: 1.3,  tall: 2.0, turn: 0.9,  lag: 0.18, thrust: 188, burn: 9.5,  rcs: 2.2, hull: '#f0dcc8' },
  { get name() { return t('ТЯГАЧ'); },    scale: 1.45, tall: 2.6, turn: 0.75, lag: 0.23, thrust: 182, burn: 10.0, rcs: 2.5, hull: '#f0e2c4' },
  { get name() { return t('ТИТАН-М'); },  scale: 1.6,  tall: 3.2, turn: 0.62, lag: 0.28, thrust: 176, burn: 10.5, rcs: 2.8, hull: '#e8e0a0' },
  { get name() { return t('КОЛОСС'); },   scale: 1.75, tall: 3.9, turn: 0.52, lag: 0.34, thrust: 170, burn: 11.0, rcs: 3.1, hull: '#ffd8a0' },
];

interface FlightMotion {
  x: number; y: number;
  vx: number; vy: number;
  angle: number; angVel: number;
  lever: number; fuel: number;
}

/**
 * MOON COURIER — посадочный модуль возит посылки между площадками.
 *
 * Управление:
 *   перо влево/вправо — задаёт крен; он ОСТАЁТСЯ там, куда его поставили
 *   кнопка стилуса    — тяга главного двигателя
 *
 * Крен набирается движением пера (канал дельт), а не наклоном: наклон сам
 * утекает к нулю, и в долгом перелёте корабль выпрямлялся без спроса.
 * Поворачивают корабль маневровые двигатели — медленно и за топливо.
 *
 * Каждые три доставки — новая локация и новая ракета, всё длиннее и
 * неповоротливее: Луна, Европа с туманом, Марс с ветром, Титан, Ио, Венера.
 */
export class MoonCourier implements Scene {
  name = 'lander';

  private rng = makeRng(1);
  private heights: number[] = [];
  private pads: Pad[] = [];
  private stars: { x: number; y: number; s: number }[] = [];
  private craters: { x: number; y: number; rx: number; ry: number }[] = [];
  private boulders: { x: number; y: number; r: number; tilt: number }[] = [];
  private observatories: { u: number; kind: number; scale: number }[] = [];
  private engineHeat = 0;

  // Matches FlightMotion so live flight steps can operate in place.
  x = 0; y = 0;
  vx = 0; vy = 0;
  angle = 0;
  angVel = 0;
  /** Заданный крен [-1;1] — рычаг, который двигают пером. */
  lever = 0;
  fuel = 100;
  private px = 0; private py = 0;
  private thrusting = false;
  private thrustL = false;
  private thrustR = false;
  private landed = true;
  private homePad = 0;
  private target = 1;
  private deliveries = 0;
  private stage = 0;
  private lives = 3;
  private score = 0;
  private dead = 0;       // таймер после аварии
  private warp = 0;       // таймер перелёта на новую локацию
  private over = false;
  private overT = 0;
  private t = 0;
  private thrustSnd = 0;
  private wind = 0;
  private gust = 0;
  /** Путь, пройденный ветром: полосы едут ровно с его скоростью и в его сторону. */
  private windPath = 0;
  private gustT = 3;
  /** Туманные банки локации: мировые координаты, медленно дрейфуют по ветру. */
  private fog: { x: number; w: number; h: number }[] = [];
  private note: { text: string; color: string; t: number } | null = null;
  private duelSeed: number | null = null;
  private txSeq = 0;
  private rxStateSeq = 0;
  private rxEventSeq = 0;
  private guestThrust = false;
  private peerStateAt = -Infinity;
  private sentThrust = false;
  private hostLegs = false;
  private hostTank = false;
  private hostFlightT = 0;
  private fogPath = 0;
  private senderToLocalOffset = 0;
  private clockMapped = false;
  private poseBuf: PoseSample[] = Array.from({ length: 12 }, () => ({
    t: 0, x: 0, y: 0, vx: 0, vy: 0, angle: 0, angVel: 0,
  }));
  private poseHead = 0;
  private poseCount = 0;
  private previewState: FlightMotion = {
    x: 0, y: 0, vx: 0, vy: 0, angle: 0, angVel: 0, lever: 0, fuel: 0,
  };
  private previewDash: [number, number] = [0, 0];
  private static readonly NO_DASH: number[] = [];
  private static readonly WORLD = 3200;
  private static readonly STEP = 20;
  private static readonly SAFE_VY = 80;
  private static readonly SAFE_VX = 48;
  private static readonly SAFE_ANGLE = 0.38;
  private static readonly FOOT = 13;
  private static readonly FOOT_SPREAD = 11;
  /** Сколько движения пера (в долях экрана) даёт полный крен. */
  private static readonly LEVER_GAIN = 3.2;
  private static readonly MAX_ANGLE = 1.1;
  private static readonly COOP_BANK = 0.5;
  private static readonly PER_STAGE = 3;
  private static readonly PEER_STALE_MS = 350;
  private static readonly PLAYBACK_DELAY_MS = 90;
  private static readonly MAX_EXTRAP_MS = 120;
  private static readonly GUST_HALF_LIFE = 1.6;
  private static readonly PREVIEW_STEPS = Math.ceil(4 / Engine.STEP);

  private shell = new Shell('lander', () => this.restart(), () => {
    this.over = false; this.overT = 0; this.lives = 1; this.dead = 0;
    this.fuel = Math.max(this.fuel, 70);
    this.putOnPad();
  });
  private ctxRef: SceneContext | null = null;

  private get world(): World { return WORLDS[this.stage % WORLDS.length]; }
  private get ship(): Ship { return SHIPS[Math.min(this.stage, SHIPS.length - 1)]; }
  private get foot() { return MoonCourier.FOOT * this.ship.scale; }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
    if (duel.connected) duel.on(this.onDuelMessage);
  }

  exit() {
    this.sendThrustEdge(false);
    duel.off(this.onDuelMessage);
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) {
    this.sendThrustEdge(false);
    this.shell.pause(ctx);
  }

  private restart() {
    const ctx = this.ctxRef!;
    this.duelSeed = duel.connected ? duel.seed : null;
    this.rng = makeRng(this.duelSeed ?? ((Date.now() & 0xffff) | 11));
    this.txSeq = this.rxStateSeq = this.rxEventSeq = 0;
    this.sentThrust = this.guestThrust = this.hostLegs = this.hostTank = false;
    this.peerStateAt = -Infinity;
    this.poseHead = this.poseCount = 0;
    this.senderToLocalOffset = 0;
    this.clockMapped = false;
    if (this.duelSeed !== null) this.windPath = 0;
    this.deliveries = 0; this.stage = 0; this.score = 0;
    this.lives = owns(ctx.save, 'lander_life') ? 4 : 3;
    this.over = false; this.overT = 0; this.note = null; this.dead = 0; this.warp = 0;
    this.fuel = 100;
    this.buildWorld();
    ctx.r.camX = this.x; ctx.r.camY = this.y - 60;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  /** Рельеф и площадки текущей локации. */
  private buildWorld() {
    // В дуэте рельеф не зависит от числа кадров, выхлопов или порывов ветра.
    const rng = this.duelSeed === null ? this.rng : makeRng(this.duelSeed ^ Math.imul(this.stage, 0x9e3779b9));
    const seed = Math.floor(rng() * 65535) | 1;
    const noise = makeNoise1D(seed);
    const n = Math.floor(MoonCourier.WORLD / MoonCourier.STEP) + 1;
    const rough = 1 + (this.stage % WORLDS.length) * 0.1;
    this.heights = [];
    for (let i = 0; i < n; i++) {
      const u = i * 0.035;
      this.heights.push(fbm(noise, u, 4) * 230 * rough + fbm(noise, u * 4 + 70, 2) * 40);
    }
    // площадки: ровные полки; под крупный корабль — шире
    this.pads = [];
    const count = 6;
    const base = 104 * (0.72 + this.ship.scale * 0.38);
    for (let k = 0; k < count; k++) {
      const cx = ((k + 0.5) / count) * MoonCourier.WORLD + (rng() - 0.5) * 160;
      const w = base - (k % 3) * 10;
      const i0 = Math.floor((cx - w / 2) / MoonCourier.STEP) - 1;
      const i1 = Math.ceil((cx + w / 2) / MoonCourier.STEP) + 1;
      const y = this.heights[Math.round(cx / MoonCourier.STEP)];
      for (let i = Math.max(0, i0); i <= Math.min(n - 1, i1); i++) this.heights[i] = y;
      this.pads.push({ x: cx, w, y });
    }
    this.stars = [];
    for (let i = 0; i < 110; i++) this.stars.push({ x: rng(), y: rng(), s: 0.6 + rng() * 1.6 });
    this.homePad = 2;
    this.target = 3;
    this.wind = 0; this.gust = 0; this.gustT = 3;
    this.fog = [];
    this.fogPath = 0;
    for (let k = 0; k < this.world.fog; k++) {
      this.fog.push({ x: rng() * MoonCourier.WORLD, w: 360 + rng() * 320, h: 300 + rng() * 160 });
    }
    this.putOnPad();
    // Кэшированные детали рельефа и далёких обсерваторий (без мерцания в кадре).
    const decorRng = makeRng(seed ^ 0x71b3);
    this.craters = [];
    for (let k = 0; k < 28; k++) {
      const cx = 60 + decorRng() * (MoonCourier.WORLD - 120);
      let onPad = false;
      for (const p of this.pads) if (Math.abs(cx - p.x) < p.w * 0.65) { onPad = true; break; }
      if (onPad) continue;
      this.craters.push({
        x: cx,
        y: this.ground(cx) + 18 + decorRng() * 52,
        rx: 12 + decorRng() * 20,
        ry: 4 + decorRng() * 5,
      });
    }
    this.boulders = [];
    for (let k = 0; k < 34; k++) {
      const bx = 50 + decorRng() * (MoonCourier.WORLD - 100);
      let onPad = false;
      for (const p of this.pads) if (Math.abs(bx - p.x) < p.w * 0.65) { onPad = true; break; }
      if (onPad) continue;
      this.boulders.push({
        x: bx,
        y: this.ground(bx),
        r: 4 + decorRng() * 7,
        tilt: (decorRng() - 0.5) * 0.6,
      });
    }
    this.observatories = [];
    for (let k = 0; k < 5; k++) {
      this.observatories.push({
        u: (k + 0.3 + decorRng() * 0.4) / 5,
        kind: k % 3,
        scale: 0.85 + decorRng() * 0.35,
      });
    }
    this.engineHeat = 0;
  }

  private putOnPad() {
    const p = this.pads[this.homePad];
    this.x = this.px = p.x;
    this.y = this.py = p.y - this.foot;
    this.vx = 0; this.vy = 0; this.angle = 0; this.angVel = 0; this.lever = 0;
    this.landed = true;
    this.thrusting = false;
    this.thrustL = false; this.thrustR = false;
  }

  private ground(x: number) {
    const f = clamp(x / MoonCourier.STEP, 0, this.heights.length - 1.001);
    const i = Math.floor(f);
    return lerp(this.heights[i], this.heights[i + 1], f - i);
  }

  /** Мягкие опоры из магазина расширяют допуск по скорости касания. */
  private hasLandingLegs(ctx: SceneContext) {
    return duel.connected && !duel.isHost ? this.hostLegs : owns(ctx.save, 'lander_legs');
  }
  private safeVy(ctx: SceneContext) { return MoonCourier.SAFE_VY * (this.hasLandingLegs(ctx) ? 1.3 : 1); }
  private safeVx(ctx: SceneContext) { return MoonCourier.SAFE_VX * (this.hasLandingLegs(ctx) ? 1.3 : 1); }
  private burnFactor(ctx: SceneContext) {
    const tank = duel.connected && !duel.isHost ? this.hostTank : owns(ctx.save, 'lander_tank');
    return tank ? 0.75 : 1;
  }

  private gravity() { return this.world.gravity + Math.min(this.deliveries, 12) * 1.5; }

  private say(text: string, color: string, t = 1.8) { this.note = { text, color, t }; }

  private pickTarget() {
    let next = this.target;
    const far = this.deliveries % MoonCourier.PER_STAGE === 2;
    for (let tries = 0; tries < 20; tries++) {
      next = Math.floor(this.rng() * this.pads.length);
      const gap = Math.abs(next - this.homePad);
      if (gap >= 1 && (far || gap <= 2)) break;
    }
    if (next === this.homePad) next = (this.homePad + 1) % this.pads.length;
    this.target = next;
  }

  private sendThrustEdge(on: boolean) {
    if (!duel.connected || duel.isHost || this.duelSeed !== duel.seed || on === this.sentThrust) return;
    this.sentThrust = on;
    duel.sendEvent({ k: 'thr', on, seed: this.duelSeed, q: ++this.txSeq });
  }

  private pushPoseSample(t: number, x: number, y: number, vx: number, vy: number, angle: number, angVel: number) {
    const slot = this.poseBuf[this.poseHead];
    slot.t = t; slot.x = x; slot.y = y;
    slot.vx = vx; slot.vy = vy;
    slot.angle = angle; slot.angVel = angVel;
    this.poseHead = (this.poseHead + 1) % this.poseBuf.length;
    if (this.poseCount < this.poseBuf.length) this.poseCount++;
  }

  private sampleGuestPose(now: number) {
    const count = this.poseCount;
    if (count === 0) return;
    const buf = this.poseBuf;
    const len = buf.length;
    const oldest = (this.poseHead - count + len) % len;
    const newest = (this.poseHead - 1 + len) % len;
    const targetT = now - this.senderToLocalOffset - MoonCourier.PLAYBACK_DELAY_MS;

    if (targetT <= buf[oldest].t) {
      const s = buf[oldest];
      this.x = s.x; this.y = s.y;
      this.vx = s.vx; this.vy = s.vy;
      this.angle = s.angle; this.angVel = s.angVel;
      return;
    }

    if (targetT >= buf[newest].t) {
      const s = buf[newest];
      const aheadMs = targetT - s.t;
      if (!this.landed && this.dead <= 0 && this.warp <= 0 && !this.over && aheadMs > 0) {
        const dtSec = Math.min(aheadMs, MoonCourier.MAX_EXTRAP_MS) / 1000;
        const ex = clamp(s.x + s.vx * dtSec, 40, MoonCourier.WORLD - 40);
        let ey = s.y + s.vy * dtSec;
        const minFootY = this.contactY(ex, MoonCourier.FOOT_SPREAD * this.ship.scale) - this.foot;
        if (ey > minFootY) ey = minFootY;
        this.x = ex; this.y = ey;
        this.vx = s.vx; this.vy = s.vy;
        this.angle = clamp(s.angle + s.angVel * dtSec, -MoonCourier.MAX_ANGLE, MoonCourier.MAX_ANGLE);
        this.angVel = s.angVel;
      } else {
        this.x = s.x; this.y = s.y;
        this.vx = s.vx; this.vy = s.vy;
        this.angle = s.angle; this.angVel = s.angVel;
      }
      return;
    }

    for (let k = 0; k < count - 1; k++) {
      const s0 = buf[(oldest + k) % len];
      const s1 = buf[(oldest + k + 1) % len];
      if (targetT >= s0.t && targetT <= s1.t) {
        const span = s1.t - s0.t;
        const u = span > 0 ? (targetT - s0.t) / span : 1;
        this.x = lerp(s0.x, s1.x, u);
        this.y = lerp(s0.y, s1.y, u);
        this.vx = lerp(s0.vx, s1.vx, u);
        this.vy = lerp(s0.vy, s1.vy, u);
        this.angle = lerp(s0.angle, s1.angle, u);
        this.angVel = lerp(s0.angVel, s1.angVel, u);
        return;
      }
    }
  }

  private sendFlightState(ctx: SceneContext) {
    if (this.duelSeed !== duel.seed) return;
    duel.sendState({
      seed: this.duelSeed, q: ++this.txSeq,
      x: Math.round(this.x * 10) / 10, y: Math.round(this.y * 10) / 10, vx: milli(this.vx), vy: milli(this.vy),
      a: milli(this.angle), av: milli(this.angVel),
      fu: milli(this.fuel), tl: this.thrustL, tr: this.thrustR,
      dl: this.deliveries, st: this.stage, li: this.lives, tg: this.target, sc: this.score,
      dd: Math.ceil(Math.max(0, this.dead) * 1e3) / 1e3,
      wr: Math.ceil(Math.max(0, this.warp) * 1e3) / 1e3,
      // Посадку и площадку нельзя надёжно вывести из округлённых координат.
      ld: this.landed, hp: this.homePad, lg: this.hasLandingLegs(ctx),
      tk: this.burnFactor(ctx) < 1, ft: milli(this.t), gu: milli(this.gust),
      wi: milli(this.wind), wp: Math.round(this.windPath), fp: Math.round(this.fogPath),
      ts: Math.round(performance.now()),
    }, 50);
  }

  private sendFlightEvent(event: Record<string, unknown>) {
    if (this.duelSeed === duel.seed) duel.sendEvent({ ...event, seed: this.duelSeed, q: ++this.txSeq });
  }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    const q = m.q;
    if (!ctx || !duel.connected || m.game !== this.name || this.duelSeed !== duel.seed
        || m.seed !== this.duelSeed || !natural(q)) return;

    if (duel.isHost) {
      if (q <= this.rxStateSeq) return;
      if (m.t === 'in' && typeof m.th === 'boolean') {
        this.guestThrust = m.th;
      } else if (m.t === 'evt' && m.k === 'thr' && typeof m.on === 'boolean') {
        this.guestThrust = m.on;
      } else return;
      this.rxStateSeq = q;
      this.peerStateAt = performance.now();
    } else if (m.t === 'state' && q > this.rxStateSeq) {
      this.receiveFlightState(ctx, m, q);
    } else if (m.t === 'evt' && q > this.rxEventSeq) {
      this.receiveFlightEvent(ctx, m, q);
    }
  };

  private receiveFlightState(ctx: SceneContext, m: Record<string, unknown>, q: number) {
    const { x, y, vx, vy, a, av, fu, tl, tr, dl, st, li, tg, sc, dd, wr, ld, hp, lg, tk, ft, gu, wi, wp, fp, ts } = m;
    if (!finite(x) || !finite(y) || !finite(vx) || !finite(vy) || !finite(a) || !finite(av)
        || !finite(fu) || fu < 0 || fu > 100
        || typeof tl !== 'boolean' || typeof tr !== 'boolean' || typeof ld !== 'boolean' || typeof lg !== 'boolean'
        || !natural(dl) || !natural(st) || !natural(li) || li > 4 || !natural(sc)
        || !natural(tg) || tg >= this.pads.length || !natural(hp) || hp >= this.pads.length
        || typeof tk !== 'boolean' || !finite(ft) || ft < 0 || !finite(gu) || Math.abs(gu) > 1.3
        || !finite(dd) || dd < 0 || !finite(wr) || wr < 0 || !finite(wi) || !finite(wp) || !finite(fp)
        || !finite(ts) || ts < 0) return;

    const now = performance.now();
    const wasStale = now - this.peerStateAt >= MoonCourier.PEER_STALE_MS;
    const changedWorld = st !== this.stage;
    const snap = this.poseCount === 0 || changedWorld
      || (!this.landed && ld)
      || (this.dead <= 0 && dd > 0)
      || (this.dead > 0 && dd === 0)
      || (this.warp > 0 && wr === 0);

    this.rxStateSeq = q;
    this.peerStateAt = now;
    if (changedWorld) {
      this.stage = st;
      this.buildWorld();
      ctx.r.camX = x; ctx.r.camY = y - 60;
    }
    if (!wasStale && this.fuel > 0 && fu === 0) { this.say(t('ТОПЛИВО КОНЧИЛОСЬ'), '#ff8080'); ctx.audio.fail(); }
    this.lever = 0;
    this.fuel = fu;
    const inactive = dd > 0 || wr > 0 || (li === 0 && dd === 0) || fu <= 0;
    this.thrustL = inactive ? false : tl;
    this.thrustR = inactive ? false : tr;
    this.thrusting = this.thrustL || this.thrustR;
    this.deliveries = dl; this.lives = li; this.target = tg; this.score = sc;
    this.dead = dd; this.warp = wr; this.over = li === 0 && dd === 0;
    this.landed = ld; this.homePad = hp; this.hostLegs = lg;
    this.hostTank = tk; this.hostFlightT = ft; this.gust = gu;
    this.wind = wi; this.windPath = wp; this.fogPath = fp;

    const rawOffset = now - ts;
    // Оценку смещения часов инициализируем по первому пакету раунда и держим
    // минимум (now - ts): запоздавший или отложенный в очереди пакет не должен
    // сдвигать воспроизведение назад или уводить метки времени в будущее.
    if (!this.clockMapped || rawOffset < this.senderToLocalOffset) {
      this.senderToLocalOffset = rawOffset;
      this.clockMapped = true;
    }
    // После паузы в связи старейший пакет очереди может быть позади уже нарисованного корабля.
    // Обновляем историю, но сразу переносим корпус только при смене состояния самого модуля.
    if (snap || wasStale) this.poseHead = this.poseCount = 0;
    const lastIdx = (this.poseHead + this.poseBuf.length - 1) % this.poseBuf.length;
    const sampleT = this.poseCount ? Math.max(ts, this.poseBuf[lastIdx].t) : ts;
    this.pushPoseSample(sampleT, x, y, vx, vy, a, av);
    if (snap) {
      this.x = this.px = x; this.y = this.py = y;
      this.vx = vx; this.vy = vy; this.angle = a; this.angVel = av;
    }
  }

  private receiveFlightEvent(ctx: SceneContext, m: Record<string, unknown>, q: number) {
    if (m.k === 'delivery' && finite(m.x) && finite(m.y) && natural(m.gain) && natural(m.st)
        && typeof m.soft === 'boolean' && typeof m.jump === 'boolean') {
      ctx.save.coins += 3 + m.st;
      ctx.audio.thud();
      ctx.input.vibrate(20);
      this.deliveryFx(ctx, m.x, m.y, m.gain, m.soft);
      if (m.jump) ctx.r.flash('#ffffff', 0.9);
    } else if (m.k === 'crash' && finite(m.x) && finite(m.y) && typeof m.why === 'string' && m.why.length < 80) {
      this.thrustL = this.thrustR = this.thrusting = false;
      this.crashFx(ctx, m.x, m.y, m.why);
    } else if (m.k === 'warp' && natural(m.st)) {
      this.thrustL = this.thrustR = this.thrusting = false;
      this.announceWorld(ctx, m.st);
    } else return;
    this.rxEventSeq = q;
  }

  private updateGuest(ctx: SceneContext, dt: number) {
    if (this.duelSeed !== duel.seed) return;
    const th = ctx.pen.button;
    this.sendThrustEdge(th);
    duel.sendState({ t: 'in', th, seed: this.duelSeed, q: ++this.txSeq }, 45);
    const now = performance.now();
    const fresh = now - this.peerStateAt < MoonCourier.PEER_STALE_MS;
    if (!fresh) {
      this.thrustL = this.thrustR = this.thrusting = false;
    }
    if (this.dead <= 0 && this.warp <= 0) {
      this.px = this.x; this.py = this.y;
      this.sampleGuestPose(now);
      if (this.thrusting && fresh) this.twinExhaust(ctx, dt);
      this.trackCamera(ctx, dt);
    }
  }
  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    const playing = this.shell.update(ctx, dt);
    const twin = duel.connected;
    const guest = twin && !duel.isHost;
    if (!playing) {
      if (guest) this.sendThrustEdge(false);
      else if (twin && this.shell.phase === 'countdown') this.sendFlightState(ctx);
      return;
    }
    this.t += dt;
    if (this.note) { this.note.t -= dt; if (this.note.t <= 0) this.note = null; }
    const { dx } = ctx.input.consumeDelta();

    if (this.over) {
      if (guest) this.sendThrustEdge(false);
      this.overT += dt;
      if (this.overT > 1.1) {
        this.shell.finish(ctx, { get title() { return t('МОДУЛИ КОНЧИЛИСЬ'); }, score: this.score, note: t("доставок: {0} · {1}", { 0: (this.deliveries), 1: (this.world.name) }) });
      }
    } else if (guest) {
      this.updateGuest(ctx, dt);
    } else {
      this.fly(ctx, dt, dx, twin);
    }
    if (twin && !guest) this.sendFlightState(ctx);
  }

  private fly(ctx: SceneContext, dt: number, dx: number, twin: boolean) {
    const { pen, r, audio } = ctx;

    if (this.warp > 0) {
      this.thrustL = this.thrustR = this.thrusting = false;
      // перелёт на следующую локацию: экран белеет, мир строится заново
      const before = this.warp;
      this.warp -= dt;
      if (before > 0.6 && this.warp <= 0.6) {
        this.stage++;
        this.buildWorld();
        this.fuel = 100;
        r.camX = this.x; r.camY = this.y - 60;
        this.announceWorld(ctx, this.stage);
        if (twin) this.sendFlightEvent({ k: 'warp', st: this.stage });
      }
      return;
    }

    if (this.dead > 0) {
      this.thrustL = this.thrustR = this.thrusting = false;
      this.dead -= dt;
      if (this.dead <= 0) {
        if (this.lives <= 0) { this.over = true; return; }
        this.fuel = Math.max(this.fuel, 60);
        this.putOnPad();
      }
      return;
    }

    const ship = this.ship, world = this.world;
    this.px = this.x; this.py = this.y;

    // Тяга: одиночный режим (классический) vs дуэль (сдвоенный катамаран)
    let wantThrust = false;
    const hasGuestInput = twin && performance.now() - this.peerStateAt < MoonCourier.PEER_STALE_MS;
    if (twin) {
      this.thrustL = pen.button && this.fuel > 0;
      this.thrustR = hasGuestInput && this.guestThrust && this.fuel > 0;
      this.thrusting = this.thrustL || this.thrustR;
      wantThrust = this.thrusting;
    } else {
      // Одиночный режим: классический маршевый двигатель
      this.thrusting = pen.button && this.fuel > 0;
      this.thrustL = false;
      this.thrustR = false;
      wantThrust = this.thrusting;
    }
    this.engineHeat = damp(this.engineHeat, wantThrust ? 1 : 0, wantThrust ? 0.12 : 0.45, dt);

    // --- ветер и буря ------------------------------------------------------------
    if (world.wind > 0) {
      this.gustT -= dt;
      if (this.gustT <= 0) { this.gustT = 2.5 + this.rng() * 4; this.gust = (this.rng() * 2 - 1) * 1.3; }
      this.gust = damp(this.gust, 0, MoonCourier.GUST_HALF_LIFE, dt);
      this.wind = this.stepWind(this.wind, world.wind, this.gust, this.t, dt);
      this.windPath += this.wind * dt;
    }

    // туман ползёт по ветру и заворачивается через край мира
    if (this.duelSeed !== null) {
      this.fogPath += (this.wind * 0.25 + 6) * dt;
    } else {
      for (const f of this.fog) {
        f.x += (this.wind * 0.25 + 6) * dt;
        if (f.x > MoonCourier.WORLD + f.w) f.x = -f.w;
        if (f.x < -f.w) f.x = MoonCourier.WORLD + f.w;
      }
    }

    if (this.landed) {
      this.angle = damp(this.angle, 0, 0.05, dt);
      this.angVel = 0; this.lever = 0;
      if (wantThrust) { this.landed = false; this.vy = -25; }
    }

    if (!this.landed) {
      // --- крен: в одиночной игре пером, в дуэте — только кнопками двигателей --
      this.lever = twin ? 0 : clamp(this.lever + dx * MoonCourier.LEVER_GAIN, -1, 1);
      const oldVx = this.vx, oldVy = this.vy;
      const turnPush = this.stepFlightForces(this, dt, ship, this.gravity(), this.wind,
        wantThrust ? this.burnFactor(ctx) : 1, twin, twin ? this.thrustL : wantThrust, this.thrustR);
      if (turnPush !== 0 && this.rng() < Math.min(1, Math.abs(turnPush) * 0.5)) {
        const dir = Math.sign(turnPush);
        const ca = Math.cos(this.angle), sa = Math.sin(this.angle);
        const nose = (11 + (ship.tall - 1) * 18) * ship.scale;
        const nx = this.x + sa * nose - ca * dir * 8 * ship.scale;
        const ny = this.y - ca * nose - sa * dir * 8 * ship.scale;
        r.spawn(nx, ny, -ca * dir * 90 + oldVx, -sa * dir * 90 + oldVy, 0.22, 2.2, '#e6f2ff', { drag: 3 });
      }

      if (wantThrust) {
        if (twin) {
          this.twinExhaust(ctx, dt);
        } else {
          this.thrustSnd -= dt;
          if (this.thrustSnd <= 0) { this.thrustSnd = 0.07; audio.thrust(); }
          const sa = Math.sin(this.angle), ca = Math.cos(this.angle);
          const ex = this.x - sa * 14 * ship.scale, ey = this.y + ca * 14 * ship.scale;
          for (let i = 0; i < 2; i++) {
            r.spawn(ex, ey,
              -sa * 200 + (this.rng() - 0.5) * 70 + this.vx,
              ca * 200 + (this.rng() - 0.5) * 70 + this.vy,
              0.35, 4 * ship.scale, this.rng() < 0.5 ? '#ffb347' : '#ffe9a8', { drag: 2 });
          }
        }
        if (this.fuel <= 0) { this.say(t('ТОПЛИВО КОНЧИЛОСЬ'), '#ff8080'); audio.fail(); }
      }

      this.moveFlight(this, dt);
      const spread = MoonCourier.FOOT_SPREAD * ship.scale;
      if (this.y + this.foot >= this.contactY(this.x, spread)) {
        const pad = this.landingPadAt(this.x, spread);
        if (pad >= 0 && this.vy < -5) { /* взлетаем с площадки — не касание */ }
        else if (pad >= 0 && this.canLand(ctx, this)) this.touchdown(ctx, pad);
        else this.crash(ctx, pad < 0 ? t('МИМО ПЛОЩАДКИ')
          : Math.abs(this.angle) >= MoonCourier.SAFE_ANGLE ? t('СЛИШКОМ КРИВО') : t('СЛИШКОМ БЫСТРО'));
      }
    }

    this.trackCamera(ctx, dt);
  }

  private stepWind(wind: number, strength: number, gust: number, t: number, dt: number) {
    return damp(wind, strength * (Math.sin(t * 0.3) * 0.6 + gust), 0.5, dt);
  }

  /** Advances motion only; returns signed RCS effort for the live exhaust effect. */
  private stepFlightForces(s: FlightMotion, dt: number, ship: Ship, gravity: number, wind: number,
                           burnFactor: number, twin: boolean, left: boolean, right: boolean) {
    // A firing engine gets the whole tick even if its fuel runs out partway through.
    const hasFuel = s.fuel > 0;
    const thrust = hasFuel && (left || right) ? (twin && left !== right ? 0.55 : 1) : 0;
    const targetAngle = twin
      ? (hasFuel && left !== right ? (left ? MoonCourier.COOP_BANK : -MoonCourier.COOP_BANK) : 0)
      : s.lever * MoonCourier.MAX_ANGLE;
    const targetVel = hasFuel ? clamp((targetAngle - s.angle) * 3.2, -ship.turn, ship.turn) : 0;
    const prevVel = s.angVel;
    s.angVel = damp(s.angVel, targetVel, ship.lag, dt);
    s.angle += s.angVel * dt;

    const deltaVel = s.angVel - prevVel;
    const push = Math.abs(deltaVel) / dt;
    const usingRcs = hasFuel && push > 0.25;
    if (usingRcs) s.fuel = Math.max(0, s.fuel - push * ship.rcs * 0.35 * dt);

    s.vy += gravity * dt;
    s.vx += wind * 0.55 * dt;
    if (thrust > 0) {
      s.vx += Math.sin(s.angle) * ship.thrust * thrust * dt;
      s.vy -= Math.cos(s.angle) * ship.thrust * thrust * dt;
      s.fuel = Math.max(0, s.fuel - ship.burn * thrust * burnFactor * dt);
    }
    return usingRcs ? Math.sign(deltaVel) * push : 0;
  }

  private moveFlight(s: FlightMotion, dt: number) {
    s.x += s.vx * dt;
    s.y += s.vy * dt;
    // Soft world walls and upward drag above the flight ceiling.
    if (s.x < 40) { s.x = 40; s.vx = Math.abs(s.vx) * 0.3; }
    if (s.x > MoonCourier.WORLD - 40) { s.x = MoonCourier.WORLD - 40; s.vx = -Math.abs(s.vx) * 0.3; }
    if (s.vy < 0 && this.ground(s.x) - s.y > 430) s.vy *= Math.exp(-4 * dt);
  }

  private contactY(x: number, spread: number) {
    return Math.min(this.ground(x - spread), this.ground(x), this.ground(x + spread));
  }

  private landingPadAt(x: number, spread: number) {
    let pad = -1;
    for (let i = 0; i < this.pads.length; i++) {
      const p = this.pads[i];
      if (Math.abs(x - p.x) < p.w / 2 - spread * 0.7) pad = i;
    }
    return pad;
  }

  private canLand(ctx: SceneContext, s: FlightMotion) {
    return s.vy >= -5 && Math.abs(s.vy) < this.safeVy(ctx) && Math.abs(s.vx) < this.safeVx(ctx)
      && Math.abs(s.angle) < MoonCourier.SAFE_ANGLE;
  }

  private drawFlightPreview(ctx: SceneContext, ship: Ship) {
    if (this.shell.phase !== 'playing' || this.landed || this.dead > 0 || this.warp > 0 || this.over) return;
    let nearPad = false;
    for (const p of this.pads) {
      const height = p.y - this.y;
      if (height > 0 && height < 230 && Math.abs(this.x - p.x) < p.w * 0.8) { nearPad = true; break; }
    }
    if (!nearPad) return;

    const twin = duel.connected, guest = twin && !duel.isHost;
    const fresh = twin && this.duelSeed === duel.seed && performance.now() - this.peerStateAt < MoonCourier.PEER_STALE_MS;
    if (guest && !fresh) return;
    const foot = this.foot, spread = MoonCourier.FOOT_SPREAD * ship.scale;
    if (this.y + foot >= this.contactY(this.x, spread)) return;

    const s = this.previewState;
    s.x = this.x; s.y = this.y; s.vx = this.vx; s.vy = this.vy;
    s.angle = this.angle; s.angVel = this.angVel;
    s.lever = twin ? 0 : this.lever; s.fuel = this.fuel;
    const strength = this.world.wind, gravity = this.gravity();
    const dt = Engine.STEP;
    let wind = this.wind, gust = this.gust, t = guest ? this.hostFlightT : this.t;

    const { ctx: g, camZoom } = ctx.r;
    g.save();
    g.beginPath();
    g.moveTo(s.x, s.y + foot);
    let hit = false, safe = false;
    for (let i = 0; i < MoonCourier.PREVIEW_STEPS; i++) {
      // Extrapolate the current gust and wind cycle without rolling a new random gust.
      if (strength > 0) {
        t += dt;
        gust = damp(gust, 0, MoonCourier.GUST_HALF_LIFE, dt);
        wind = this.stepWind(wind, strength, gust, t, dt);
      }
      const x0 = s.x, y0 = s.y + foot;
      // Project a cutoff now: keep the ship's momentum, but neither engine fires during the preview.
      this.stepFlightForces(s, dt, ship, gravity, wind, 1, twin, false, false);
      this.moveFlight(s, dt);
      if (s.y + foot >= this.contactY(s.x, spread)) {
        hit = true;
        safe = this.landingPadAt(s.x, spread) >= 0 && this.canLand(ctx, s);
        // Clip the last segment to the same three-probe contact surface used for flight.
        let lo = 0, hi = 1;
        for (let j = 0; j < 8; j++) {
          const f = (lo + hi) * 0.5;
          if (lerp(y0, s.y + foot, f) >= this.contactY(lerp(x0, s.x, f), spread)) hi = f;
          else lo = f;
        }
        s.x = lerp(x0, s.x, hi);
        s.y = this.contactY(s.x, spread) - foot;
      }
      g.lineTo(s.x, s.y + foot);
      if (hit) break;
    }
    g.strokeStyle = hit ? (safe ? '#7dffb0' : '#ff9f6b') : '#c9d6ff';
    g.lineWidth = 1.5 / camZoom;
    g.globalAlpha = 0.75;
    this.previewDash[0] = 5 / camZoom;
    this.previewDash[1] = 4 / camZoom;
    g.setLineDash(this.previewDash);
    g.stroke();
    if (hit) {
      g.setLineDash(MoonCourier.NO_DASH);
      g.globalAlpha = 1;
      g.beginPath();
      g.arc(s.x, s.y + foot, 3 / camZoom, 0, TAU);
      g.stroke();
    }
    g.restore();
  }

  private trackCamera(ctx: SceneContext, dt: number) {
    const { r } = ctx, ship = this.ship;
    // --- камера -----------------------------------------------------------------
    const alt = this.ground(this.x) - this.y;
    const tp = this.pads[this.target];
    // Камера чуть тянется к цели: игрок видит, куда лететь.
    const look = clamp((tp.x - this.x) * 0.18, -110, 110);
    r.camX = damp(r.camX, this.x + this.vx * 0.35 + look, 0.25, dt);
    // В кадре всегда и модуль, и грунт под ним: камера смотрит между ними,
    // а масштаб подбирается под высоту.
    r.camY = damp(r.camY, this.y + alt * 0.42 - 18, 0.22, dt);
    r.camZoom = damp(r.camZoom, clamp((ctx.h * 0.6) / (alt + 70 * ship.scale), 0.48, 1.15 / Math.sqrt(ship.scale)), 0.35, dt);
  }

  private twinExhaust(ctx: SceneContext, dt: number) {
    const { r, audio } = ctx, scale = this.ship.scale;
    this.thrustSnd -= dt;
    if (this.thrustSnd <= 0) { this.thrustSnd = 0.07; audio.thrust(); }

    const ca = Math.cos(this.angle), sa = Math.sin(this.angle);
    for (let side = -1; side <= 1; side += 2) {
      const left = side < 0;
      if (!(left ? this.thrustL : this.thrustR)) continue;
      const x = this.x - sa * 14 * scale + side * ca * 10 * scale;
      const y = this.y + ca * 14 * scale + side * sa * 10 * scale;
      for (let i = 0; i < 2; i++) {
        r.spawn(x, y,
          -sa * 190 + (this.rng() - 0.5) * 50 + this.vx,
          ca * 190 + (this.rng() - 0.5) * 50 + this.vy,
          0.35, 3.5 * scale, this.rng() < 0.5 ? (left ? '#00e5ff' : '#ffb347') : (left ? '#ffe9a8' : '#ffd54f'), { drag: 2 });
      }
    }
  }

  private announceWorld(ctx: SceneContext, stage: number) {
    const world = WORLDS[stage % WORLDS.length], ship = SHIPS[Math.min(stage, SHIPS.length - 1)];
    this.say(`${world.name} · ${ship.name}`, world.rim, 3);
    ctx.audio.win();
  }

  private deliveryFx(ctx: SceneContext, x: number, y: number, gain: number, soft: boolean) {
    ctx.audio.win();
    ctx.r.popup(x, y - 40, `+${gain}`, '#7dffb0', 20);
    ctx.r.burst(x, y, 30, 240, '#7dffb0', 0.8);
    if (soft) this.say(t('МЯГКАЯ ПОСАДКА'), '#7dffb0');
  }

  private touchdown(ctx: SceneContext, pad: number) {
    const { r, audio } = ctx;
    const p = this.pads[pad];
    const impact = Math.abs(this.vy);
    this.landed = true;
    this.y = p.y - this.foot;
    this.vx = 0; this.vy = 0;
    audio.thud();
    ctx.input.vibrate(20);
    for (let i = 0; i < 12; i++) {
      r.spawn(this.x + (this.rng() - 0.5) * 30 * this.ship.scale, p.y, (this.rng() - 0.5) * 160, -this.rng() * 40,
        0.7, 4, this.world.dust, { additive: false, drag: 2 });
    }
    if (pad === this.target) {
      this.deliveries++;
      const softBonus = Math.round((1 - impact / this.safeVy(ctx)) * 200);
      const gain = 400 + softBonus + Math.round(this.fuel) * 2 + this.deliveries * 50 + this.stage * 150;
      this.score += gain;
      this.fuel = Math.min(100, this.fuel + 45);
      ctx.save.coins += 3 + this.stage;
      this.homePad = pad;
      this.deliveryFx(ctx, this.x, this.y, gain, softBonus > 140);
      if (this.deliveries % MoonCourier.PER_STAGE === 0) {
        // три доставки — летим на следующую локацию
        this.warp = 1.4;
        this.thrustL = this.thrustR = this.thrusting = false;
        this.score += 500;
        r.flash('#ffffff', 0.9);
      } else {
        this.pickTarget();
      }
      if (duel.connected) {
        this.sendFlightEvent({ k: 'delivery', x: Math.round(this.x), y: Math.round(this.y),
          gain, st: this.stage, soft: softBonus > 140, jump: this.warp > 0 });
      }
    } else if (pad !== this.homePad) {
      this.homePad = pad;
      ctx.audio.tick();
    }
  }

  private crash(ctx: SceneContext, why: string) {
    this.lives--;
    this.dead = 1.3;
    this.thrustL = this.thrustR = this.thrusting = false;
    this.crashFx(ctx, this.x, this.y, why);
    if (duel.connected) {
      this.sendFlightEvent({ k: 'crash', x: Math.round(this.x), y: Math.round(this.y), why });
    }
  }

  private crashFx(ctx: SceneContext, x: number, y: number, why: string) {
    const { r, audio } = ctx;
    r.burst(x, y, 60, 380, '#ff8a4a', 1.0, 80);
    r.burst(x, y, 20, 180, '#d0d6e8', 1.2, 60);
    r.addShake(22);
    r.flash('#ff8a5c', 0.4);
    audio.explode();
    ctx.input.vibrate(120);
    this.say(why, '#ff8080');
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const world = this.world, ship = this.ship;
    r.gradient([[0, world.sky[0]], [0.7, world.sky[1]], [1, world.sky[2]]]);

    r.ui();
    const starA = world.gravity > 74 ? 0.25 : world.wind > 0 ? 0.5 : 1;
    for (const s of this.stars) {
      const sx = ((s.x * w - r.camX * 0.03 * s.s) % w + w) % w;
      g.globalAlpha = (0.35 + 0.4 * Math.abs(Math.sin(this.t * 0.8 + s.x * 40))) * starA;
      g.fillStyle = '#ffffff';
      g.fillRect(sx, s.y * h * 0.85, s.s, s.s);
    }
    g.globalAlpha = 1;
    // планета на горизонте (с терминатором и кольцами)
    if (world.planet) {
      const ex = w * 0.8 - r.camX * 0.02, ey = h * 0.24;
      r.glow(ex, ey, 115, world.planet[1], 0.35);
      if (world.name === t('ТИТАН')) {
        g.strokeStyle = 'rgba(240,220,160,0.45)'; g.lineWidth = 4;
        g.beginPath(); g.ellipse(ex, ey, 62, 12, -0.3, Math.PI, TAU); g.stroke();
      }
      const planet = g.createRadialGradient(ex - 12, ey - 12, 4, ex, ey, 38);
      planet.addColorStop(0, world.planet[0]);
      planet.addColorStop(0.6, world.planet[1]);
      planet.addColorStop(1, world.planet[2]);
      g.fillStyle = planet;
      g.beginPath(); g.arc(ex, ey, 36, 0, TAU); g.fill();
      // Тень терминатора
      g.fillStyle = 'rgba(4,6,18,0.34)';
      g.beginPath(); g.arc(ex + 8, ey + 7, 31, -0.4, Math.PI * 0.85); g.fill();
      if (world.name === t('ТИТАН')) {
        g.strokeStyle = 'rgba(240,220,160,0.68)'; g.lineWidth = 4;
        g.beginPath(); g.ellipse(ex, ey, 62, 12, -0.3, 0, Math.PI); g.stroke();
        g.strokeStyle = 'rgba(255,245,210,0.35)'; g.lineWidth = 1.5;
        g.beginPath(); g.ellipse(ex, ey, 53, 10, -0.3, 0, Math.PI); g.stroke();
      }
    }
    // дальние горы и силуэты обсерваторий
    for (let layer = 0; layer < 2; layer++) {
      g.fillStyle = world.far[layer];
      const k = 0.12 + layer * 0.14;
      const ridgeY = (x: number) => {
        const u = (x + r.camX * k) * 0.006;
        return h * (0.62 + layer * 0.1) - Math.sin(u) * 34 - Math.sin(u * 2.7 + layer) * 18 - (r.camY * k * 0.3);
      };
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= w + 24; x += 24) g.lineTo(x, ridgeY(x));
      g.lineTo(w, h);
      g.fill();

      // Тонкий световой гребень дальней гряды
      g.strokeStyle = world.rim;
      g.globalAlpha = layer === 0 ? 0.14 : 0.22;
      g.lineWidth = 1;
      g.beginPath();
      for (let x = 0; x <= w + 24; x += 24) x === 0 ? g.moveTo(x, ridgeY(x)) : g.lineTo(x, ridgeY(x));
      g.stroke();
      g.globalAlpha = 1;

      // Далёкие обсерватории и радиомачты на заднем хребте
      if (layer === 0) {
        const span = 1800;
        for (const obs of this.observatories) {
          const ox = (((obs.u * span - r.camX * k) % span) + span) % span - 120;
          if (ox < -40 || ox > w + 40) continue;
          const oy = ridgeY(ox);
          const sc = obs.scale;
          g.fillStyle = world.far[0];
          g.strokeStyle = world.rim;
          g.lineWidth = 1;
          if (obs.kind === 0) {
            // Купол обсерватории
            g.fillRect(ox - 10 * sc, oy - 7 * sc, 20 * sc, 9 * sc);
            g.beginPath(); g.arc(ox, oy - 7 * sc, 9 * sc, Math.PI, TAU); g.fill();
            g.globalAlpha = 0.28; g.stroke(); g.globalAlpha = 1;
            g.fillStyle = world.rim;
            g.fillRect(ox + 2 * sc, oy - 14 * sc, 2, 5 * sc);
          } else if (obs.kind === 1) {
            // Радиотелескоп
            g.fillRect(ox - 3 * sc, oy - 9 * sc, 6 * sc, 11 * sc);
            g.beginPath(); g.arc(ox, oy - 12 * sc, 8 * sc, 0.35, Math.PI - 0.35); g.fill();
            g.globalAlpha = 0.3; g.stroke(); g.globalAlpha = 1;
          } else {
            // Маяк ретранслятора
            g.fillRect(ox - 1.5, oy - 18 * sc, 3, 20 * sc);
            r.circle(ox, oy - 19 * sc, 1.8, world.rim);
          }
        }
      }
    }
    r.restore();

    r.camera();
    const STEP = MoonCourier.STEP;
    const halfW = w / 2 / r.camZoom + STEP * 2;
    const i0 = Math.max(0, Math.floor((r.camX - halfW) / STEP));
    const i1 = Math.min(this.heights.length - 1, Math.ceil((r.camX + halfW) / STEP));
    const bottom = r.camY + h / r.camZoom + 200;

    // луч над целью и направляющие шевроны посадки
    const tp = this.pads[this.target];
    const beam = g.createLinearGradient(0, tp.y - 520, 0, tp.y);
    beam.addColorStop(0, 'rgba(125,255,176,0)');
    beam.addColorStop(1, `rgba(125,255,176,${0.2 + Math.sin(this.t * 4) * 0.07})`);
    g.fillStyle = beam;
    g.fillRect(tp.x - tp.w / 2, tp.y - 520, tp.w, 520);
    g.strokeStyle = 'rgba(125,255,176,0.32)';
    g.lineWidth = 1.5;
    const cw = Math.min(18, tp.w * 0.22);
    for (let c = 0; c < 4; c++) {
      const phase = ((this.t * 0.55 + c * 0.25) % 1);
      const cy = tp.y - 24 - phase * 220;
      g.globalAlpha = (1 - phase) * 0.55;
      g.beginPath();
      g.moveTo(tp.x - cw, cy - 6); g.lineTo(tp.x, cy + 4); g.lineTo(tp.x + cw, cy - 6);
      g.stroke();
    }
    g.globalAlpha = 1;

    // грунт и слоистые пласты реголита
    if (i1 > i0) {
      const soil = g.createLinearGradient(0, r.camY - 100, 0, bottom);
      soil.addColorStop(0, world.soil[0]);
      soil.addColorStop(1, world.soil[1]);
      g.fillStyle = soil;
      g.beginPath();
      g.moveTo(i0 * STEP - (i0 === 0 ? 2000 : 0), bottom);
      if (i0 === 0) g.lineTo(-2000, this.heights[0]);
      for (let i = i0; i <= i1; i++) g.lineTo(i * STEP, this.heights[i]);
      if (i1 === this.heights.length - 1) g.lineTo(i1 * STEP + 2000, this.heights[i1]);
      g.lineTo(i1 * STEP + (i1 === this.heights.length - 1 ? 2000 : 0), bottom);
      g.closePath();
      g.fill();

      // Подповерхностные пласты реголита (2 глубинных среза)
      const strata1 = mixHex(world.soil[0], world.soil[1], 0.45);
      const strata2 = mixHex(world.soil[0], world.soil[1], 0.78);
      for (let s = 0; s < 2; s++) {
        g.fillStyle = s === 0 ? strata1 : strata2;
        g.beginPath();
        g.moveTo(i0 * STEP - (i0 === 0 ? 2000 : 0), bottom);
        for (let i = i0; i <= i1; i++) {
          const off = s === 0 ? 28 + Math.sin(i * 0.35) * 6 : 72 + Math.cos(i * 0.22) * 10;
          g.lineTo(i * STEP, this.heights[i] + off);
        }
        g.lineTo(i1 * STEP + (i1 === this.heights.length - 1 ? 2000 : 0), bottom);
        g.closePath();
        g.fill();
      }

      // Кэшированные кратеры со световой кромкой
      for (const c of this.craters) {
        if (c.x + c.rx < i0 * STEP || c.x - c.rx > i1 * STEP) continue;
        g.fillStyle = 'rgba(0,0,0,0.22)';
        g.beginPath(); g.ellipse(c.x, c.y, c.rx, c.ry, 0, 0, TAU); g.fill();
        g.strokeStyle = world.rim;
        g.globalAlpha = 0.22;
        g.lineWidth = 1.2;
        g.beginPath(); g.ellipse(c.x, c.y + 0.5, c.rx, c.ry, 0, Math.PI, TAU); g.stroke();
        g.globalAlpha = 1;
      }

      // Кэшированные камни на рельефе
      for (const b of this.boulders) {
        if (b.x + b.r < i0 * STEP || b.x - b.r > i1 * STEP) continue;
        g.save();
        g.translate(b.x, b.y);
        g.rotate(b.tilt);
        g.fillStyle = world.soil[0];
        g.beginPath();
        g.moveTo(-b.r, 2); g.lineTo(-b.r * 0.6, -b.r * 0.8); g.lineTo(b.r * 0.3, -b.r); g.lineTo(b.r, 2);
        g.closePath();
        g.fill();
        g.strokeStyle = world.rim;
        g.lineWidth = 1;
        g.globalAlpha = 0.5;
        g.stroke();
        g.globalAlpha = 1;
        g.restore();
      }

      // Подсветка гребня реголита и основная кромка
      g.strokeStyle = 'rgba(255,255,255,0.08)';
      g.lineWidth = 5;
      g.lineJoin = 'round';
      g.beginPath();
      for (let i = i0; i <= i1; i++) i === i0 ? g.moveTo(i * STEP, this.heights[i] + 3) : g.lineTo(i * STEP, this.heights[i] + 3);
      g.stroke();
      g.strokeStyle = world.rim;
      g.lineWidth = 2.5;
      g.beginPath();
      for (let i = i0; i <= i1; i++) i === i0 ? g.moveTo(i * STEP, this.heights[i]) : g.lineTo(i * STEP, this.heights[i]);
      g.stroke();
    }
    // края мира
    g.fillStyle = 'rgba(255,90,90,0.12)';
    g.fillRect(-2000, r.camY - 2000, 2000 + 26, 4000);
    g.fillRect(MoonCourier.WORLD - 26, r.camY - 2000, 2000, 4000);

    // площадки
    for (let i = 0; i < this.pads.length; i++) {
      const p = this.pads[i];
      if (Math.abs(p.x - r.camX) > halfW + 100) continue;
      const isTarget = i === this.target;
      const isHome = i === this.homePad;
      const col = isTarget ? '#7dffb0' : isHome ? '#ffb347' : '#8fa5d8';
      const lx0 = p.x - p.w / 2, rx0 = p.x + p.w / 2;
      // Ферменные опоры, уходящие в грунт
      g.strokeStyle = '#4c5674';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(lx0 + 8, p.y + 3); g.lineTo(lx0 + 3, p.y + 18);
      g.moveTo(lx0 + 16, p.y + 3); g.lineTo(lx0 + 8, p.y + 14);
      g.moveTo(rx0 - 8, p.y + 3); g.lineTo(rx0 - 3, p.y + 18);
      g.moveTo(rx0 - 16, p.y + 3); g.lineTo(rx0 - 8, p.y + 14);
      g.stroke();
      // Несущая платформа и палуба
      r.roundRect(lx0 + 4, p.y + 2, p.w - 8, 5, 1.5, '#3b435e');
      r.roundRect(lx0, p.y - 4, p.w, 7, 3, col);
      // Внутренняя посадочная полоса и маркировка
      r.roundRect(lx0 + 10, p.y - 2.5, p.w - 20, 3, 1, 'rgba(10,16,32,0.45)');
      r.text(`P${i + 1}`, p.x, p.y + 11, 8.5, col, 'center', 700);
      // Световые стойки по краям
      const blink = Math.sin(this.t * 6 + i) > 0;
      for (const sx of [-1, 1]) {
        const lx = p.x + sx * (p.w / 2 - 3);
        g.fillStyle = '#59607e';
        g.fillRect(lx - 1, p.y - 9, 2, 5);
        if (isTarget && blink) r.glow(lx, p.y - 10, 18, '#7dffb0', 0.9);
        r.circle(lx, p.y - 10, 2.5, isTarget ? (blink ? '#eafff3' : '#3f8a60') : isHome ? '#ffb347' : '#59607e');
      }
    }
    this.drawFlightPreview(ctx, ship);

    r.drawParticles();
    // Эффект приземного выхлопа (пыль и поток вдоль реголита при малой высоте)
    if (this.dead <= 0 && !this.over && this.warp <= 0 && this.thrusting) {
      const alt = this.ground(this.x) - this.y;
      if (alt > 0 && alt < 95 * ship.scale) {
        const k = 1 - alt / (95 * ship.scale);
        const gy = this.ground(this.x);
        const spread = (18 + k * 42) * ship.scale;
        g.fillStyle = world.dust;
        g.globalAlpha = 0.22 * k;
        g.beginPath(); g.ellipse(this.x - spread * 0.55, gy - 2, spread * 0.6, 3 + k * 4, 0, 0, TAU); g.fill();
        g.beginPath(); g.ellipse(this.x + spread * 0.55, gy - 2, spread * 0.6, 3 + k * 4, 0, 0, TAU); g.fill();
        g.globalAlpha = 1;
      }
    }

    // ---- корабль (СДВОЕННЫЙ КАТАМАРАН / ДУЭТ-КОРАБЛЬ) -------------------------
    if (this.dead <= 0 && !this.over) {
      const ix = lerp(this.px, this.x, alpha), iy = lerp(this.py, this.y, alpha);
      g.save();
      g.translate(ix, iy);
      g.rotate(this.angle);
      // На общем плане корабль рисуется крупнее, чтобы не превращаться в точку.
      const big = Math.max(1, 0.8 / (r.camZoom * ship.scale)) * ship.scale;
      g.translate(0, this.foot);
      g.scale(big, big);
      g.translate(0, -MoonCourier.FOOT);
      const top = -11 - (ship.tall - 1) * 18;   // верх корпуса: дальние ракеты длиннее

      if (duel.connected) {
        // --- Двухкорпусный катамаран (кооператив) ---
        // Центральная соединительная ферма / мостик между гондолами
        g.fillStyle = '#4a5578';
        g.fillRect(-10, top + 8, 20, 5);
        g.fillRect(-8, 0, 16, 4);
        // Диагональные раскосы фермы
        g.strokeStyle = '#6b7a9e';
        g.lineWidth = 1.5;
        g.beginPath();
        g.moveTo(-9, top + 10); g.lineTo(9, 2);
        g.moveTo(9, top + 10); g.lineTo(-9, 2);
        g.stroke();

        // Опоры посадки (левая и правая)
        g.strokeStyle = '#c9d6ff';
        g.lineWidth = 2;
        g.beginPath();
        // Левая нога
        g.moveTo(-10, 5); g.lineTo(-16, 13); g.moveTo(-19, 13); g.lineTo(-13, 13);
        // Правая нога
        g.moveTo(10, 5); g.lineTo(16, 13); g.moveTo(13, 13); g.lineTo(19, 13);
        g.stroke();

        // Пламя левого двигателя (P1)
        if (this.thrustL) {
          const fl = 14 + Math.sin(this.t * 50) * 5;
          r.glow(-10, 15, 24, '#00e5ff', 0.8);
          g.fillStyle = '#00e5ff';
          g.beginPath(); g.moveTo(-14, 9); g.lineTo(-10, 9 + fl); g.lineTo(-6, 9); g.fill();
          g.fillStyle = '#e0f7fa';
          g.beginPath(); g.moveTo(-12, 9); g.lineTo(-10, 9 + fl * 0.55); g.lineTo(-8, 9); g.fill();
        }
        // Пламя правого двигателя (P2)
        if (this.thrustR) {
          const fl = 14 + Math.sin(this.t * 50 + 2) * 5;
          r.glow(10, 15, 24, '#ffb347', 0.8);
          g.fillStyle = '#ffb347';
          g.beginPath(); g.moveTo(6, 9); g.lineTo(10, 9 + fl); g.lineTo(14, 9); g.fill();
          g.fillStyle = '#fff3c4';
          g.beginPath(); g.moveTo(8, 9); g.lineTo(10, 9 + fl * 0.55); g.lineTo(12, 9); g.fill();
        }

        // Сопла двигателей
        g.fillStyle = '#555e7d';
        g.beginPath(); g.moveTo(-13, 6); g.lineTo(-15, 11); g.lineTo(-5, 11); g.lineTo(-7, 6); g.fill();
        g.beginPath(); g.moveTo(7, 6); g.lineTo(5, 11); g.lineTo(15, 11); g.lineTo(13, 6); g.fill();

        // Левый корпус (гондола P1)
        r.roundRect(-15, top, 10, 7 - top, 4, ship.hull);
        // Правый корпус (гондола P2)
        r.roundRect(5, top, 10, 7 - top, 4, ship.hull);

        // Обтекатели носовые
        g.fillStyle = ship.hull;
        g.beginPath(); g.moveTo(-15, top + 3); g.quadraticCurveTo(-10, top - 10, -5, top + 3); g.fill();
        g.beginPath(); g.moveTo(5, top + 3); g.quadraticCurveTo(10, top - 10, 15, top + 3); g.fill();

        // Иллюминаторы капсул:
        // P1 (левый) - Cyan
        r.circle(-10, top + 8, 3.2, '#00e5ff');
        r.circle(-11, top + 7, 1.2, '#ffffff');
        // P2 (правый) - Amber/Gold
        r.circle(10, top + 8, 3.2, '#ffb347');
        r.circle(9, top + 7, 1.2, '#ffffff');

        // Посылка в центре между корпусами
        r.roundRect(-5, -4, 10, 8, 2, '#ffcc00');
        r.roundRect(-4, -3, 8, 2, 1, '#ff9900');
      } else {
        // --- Классический одиночный корабль ---
        if (this.engineHeat > 0.05) {
          r.glow(0, 12, 14, '#ff7a4a', this.engineHeat * 0.45);
        }
        if (this.thrusting) {
          const fl = 16 + Math.sin(this.t * 50) * 5;
          r.glow(0, 16, 30, '#ffb347', 0.8);
          g.fillStyle = '#ffb347';
          g.beginPath(); g.moveTo(-5, 9); g.lineTo(0, 9 + fl); g.lineTo(5, 9); g.fill();
          g.fillStyle = '#fff3c4';
          g.beginPath(); g.moveTo(-2.5, 9); g.lineTo(0, 9 + fl * 0.55); g.lineTo(2.5, 9); g.fill();
          // Диски Маха в факеле двигателя
          g.strokeStyle = 'rgba(255,255,255,0.6)';
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(-2.5, 13); g.lineTo(2.5, 13);
          g.moveTo(-1.8, 17); g.lineTo(1.8, 17);
          g.stroke();
        }
        // опоры
        g.strokeStyle = '#c9d6ff';
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(-7, 5); g.lineTo(-13, 13); g.moveTo(-16, 13); g.lineTo(-10, 13);
        g.moveTo(7, 5); g.lineTo(13, 13); g.moveTo(16, 13); g.lineTo(10, 13);
        g.stroke();
        // сопло
        g.fillStyle = '#6b7396';
        g.beginPath(); g.moveTo(-4, 6); g.lineTo(-6, 11); g.lineTo(6, 11); g.lineTo(4, 6); g.fill();
        // боковые баки у ракет побольше
        if (ship.tall >= 2) {
          const th = Math.min(-top - 6, 30);
          r.roundRect(-14.5, 6 - th, 5, th, 2.5, '#9fb0d8');
          r.roundRect(9.5, 6 - th, 5, th, 2.5, '#9fb0d8');
        }
        // корпус и обтекатель
        r.roundRect(-10, top, 20, 7 - top, 6, ship.hull);
        if (ship.tall > 1) {
          g.fillStyle = ship.hull;
          g.beginPath(); g.moveTo(-9, top + 4); g.quadraticCurveTo(0, top - 16, 9, top + 4); g.fill();
          // пояса на длинном корпусе
          g.fillStyle = 'rgba(40,50,90,0.35)';
          for (let yb = -8; yb > top + 8; yb -= 18) g.fillRect(-10, yb, 20, 2);
        }
        r.roundRect(-10, 1, 20, 6, 3, 'rgba(60,70,110,0.35)');
        r.circle(0, top + 9, 4.5, '#1b2a55');
        r.circle(-1.2, top + 7.8, 1.5, '#7fb6ff');
        // сопла маневровых — точки у «плеч»
        r.circle(-10, top + 3, 1.3, '#56607f'); r.circle(10, top + 3, 1.3, '#56607f');
        // посылка: на крыше у скаута, на борту у ракет
        if (ship.tall > 1) r.roundRect(-3.5, -6, 7, 6, 1.5, '#ffb347');
        else r.roundRect(-4, top - 5, 8, 6, 1.5, '#ffb347');
      }

      g.restore();
    }

    // туман — именно область локации: влетел в неё — площадки и рельеф не видно
    for (const f of this.fog) {
      let x = f.x;
      if (this.duelSeed !== null) {
        const span = MoonCourier.WORLD + 2 * f.w;
        x = (x + f.w + this.fogPath) % span;
        if (x < 0) x += span;
        x -= f.w;
      }
      if (Math.abs(x - r.camX) > halfW + f.w) continue;
      const base = this.ground(clamp(x, 0, MoonCourier.WORLD)) + 40;
      for (let k = 0; k < 5; k++) {
        const cx = x + (k - 2) * f.w * 0.2 + Math.sin(this.t * 0.4 + k * 1.7) * 18;
        const cy = base - f.h * (0.35 + (k % 2) * 0.22);
        const rad = f.w * (0.34 + (k % 3) * 0.05);
        const grad = g.createRadialGradient(cx, cy, rad * 0.15, cx, cy, rad);
        grad.addColorStop(0, world.dust);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        g.globalAlpha = 0.5;
        g.fillStyle = grad;
        g.beginPath(); g.ellipse(cx, cy, rad, rad * 0.75, 0, 0, TAU); g.fill();
      }
      g.globalAlpha = 1;
    }

    r.drawPopups();
    r.restore();

    // ---- буря и перелёт --------------------------------------------------------
    r.ui();
    // ветер: полосы через весь экран — длиннее и гуще, чем сильнее дует
    {
      const k = clamp(Math.abs(this.wind) / 90, 0, 1);
      if (k > 0.06) {
        const dir = this.wind >= 0 ? 1 : -1;
        g.strokeStyle = world.dust;
        g.lineCap = 'round';
        const n = 22;
        for (let i = 0; i < n; i++) {
          // длина штриха — сила ветра; смещение — накопленный путь ветра,
          // так что при смене направления полосы плавно тормозят и идут назад
          const len = (30 + (i * 37) % 70) * k * 2.2 + 3;
          const span = w + 400;
          const x = (((this.windPath * (3.2 + (i % 5) * 0.7) + i * 197) % span) + span) % span - 200;
          const y = ((i * 0.618034) % 1) * h;
          g.globalAlpha = (0.14 + ((i * 7) % 5) * 0.05) * (0.25 + k);
          g.lineWidth = 1.5 + (i % 3) * 0.8;
          g.beginPath(); g.moveTo(x, y); g.lineTo(x - len * dir, y + Math.sin(this.t * 2 + i) * 2); g.stroke();
        }
        g.globalAlpha = 1;
        g.lineCap = 'butt';
      }
    }
    if (this.warp > 0) {
      g.globalAlpha = clamp(1 - Math.abs(this.warp - 0.6) / 0.6, 0, 1);
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, w, h);
      g.globalAlpha = 1;
    }

    // ---- HUD -----------------------------------------------------------------
    r.vignette(0.4);
    r.label(`${Math.floor(this.score)}`, 18, 28, 26, '#ffffff', 'left', 800);
    r.label(`${world.name} · ${ship.name}`, 18, 51, 11, world.rim);
    // посылки до следующей локации
    for (let i = 0; i < MoonCourier.PER_STAGE; i++) {
      r.roundRect(18 + i * 15, 60, 11, 10, 2, i < this.deliveries % MoonCourier.PER_STAGE ? '#ffb347' : 'rgba(255,255,255,0.18)');
    }
    for (let i = 0; i < this.lives; i++) r.roundRect(18 + i * 15, 76, 10, 10, 3, '#e6ecff');

    // топливо и приборы
    if (duel.connected) {
      const bx = w / 2 - 90;
      r.panel(bx - 10, 10, 200, 50, 10, 0.5);
      r.bar(bx, 17, 180, 8, this.fuel / 100, this.fuel < 20 ? '#ff6b6b' : '#ffb347');
      const okV = Math.abs(this.vy) < this.safeVy(ctx), okH = Math.abs(this.vx) < this.safeVx(ctx);
      const okA = Math.abs(this.angle) < MoonCourier.SAFE_ANGLE;
      const good = '#7dffb0', bad = '#ff8080';
      r.text(`↓ ${Math.abs(this.vy).toFixed(0)}`, bx + 10, 44, 12.5, okV ? good : bad, 'left', 700);
      r.text(`↔ ${Math.abs(this.vx).toFixed(0)}`, bx + 75, 44, 12.5, okH ? good : bad, 'left', 700);
      r.text(`∠ ${Math.abs(this.angle * 57.3).toFixed(0)}°`, bx + 135, 44, 12.5, okA ? good : bad, 'left', 700);

      // Сдвоенные двигатели (Кооператив: P1 левый / P2 правый)
      const ey = 66;
      const guest = !duel.isHost;
      const localBtn = this.shell.phase === 'playing' && !this.over && this.dead <= 0 && this.warp <= 0
        && this.fuel > 0 && (this.ctxRef?.pen.button ?? false);
      const showL = this.thrustL;
      const showR = guest ? localBtn : this.thrustR;
      r.roundRect(bx - 10, ey, 95, 17, 4, showL ? 'rgba(0,229,255,0.22)' : 'rgba(255,255,255,0.06)');
      r.circle(bx - 2, ey + 8.5, 3.5, showL ? '#00e5ff' : '#556677');
      r.text(t('P1 ЛЕВЫЙ'), bx + 6, ey + 12, 9, showL ? '#00e5ff' : '#8899aa', 'left', 700);

      r.roundRect(bx + 95, ey, 95, 17, 4, showR ? 'rgba(255,179,71,0.22)' : 'rgba(255,255,255,0.06)');
      r.circle(bx + 103, ey + 8.5, 3.5, showR ? '#ffb347' : '#556677');
      r.text(t('P2 ПРАВЫЙ'), bx + 111, ey + 12, 9, showR ? '#ffb347' : '#8899aa', 'left', 700);

      // индикатор крена: заданный крен от двигателей и текущий угол корпуса
      {
        const gx = w / 2 - 60, gy = 89, gw = 120;
        const bankCmd = this.fuel > 0 && showL !== showR
          ? (showL ? MoonCourier.COOP_BANK : -MoonCourier.COOP_BANK) : 0;
        r.roundRect(gx, gy, gw, 5, 2.5, 'rgba(255,255,255,0.16)');
        r.roundRect(gx + gw / 2 - 0.5, gy - 2, 1, 9, 0, 'rgba(255,255,255,0.4)');
        r.roundRect(gx + gw / 2 - 2 + (this.angle / MoonCourier.MAX_ANGLE) * (gw / 2 - 2), gy - 1, 4, 7, 2, 'rgba(255,255,255,0.55)');
        r.roundRect(gx + gw / 2 - 3 + (bankCmd / MoonCourier.MAX_ANGLE) * (gw / 2 - 3), gy - 3, 6, 11, 3, '#5ad2ff');
      }
    } else {
      // Классический одиночный приборный щиток (адаптивный под портретный экран)
      const pw = Math.min(180, w - 160);
      const bx = w / 2 - pw / 2 + 10;
      const by = w < 420 ? 54 : 10;
      r.panel(w / 2 - pw / 2, by, pw, 52, 10, 0.55);
      const fuelColor = this.fuel < 22
        ? (Math.sin(this.t * 8) > 0 ? '#ff6b6b' : '#ff9f6b')
        : '#ffb347';
      r.bar(bx, by + 7, pw - 20, 8, this.fuel / 100, fuelColor);
      const okV = Math.abs(this.vy) < this.safeVy(ctx), okH = Math.abs(this.vx) < this.safeVx(ctx);
      const okA = Math.abs(this.angle) < MoonCourier.SAFE_ANGLE;
      const good = '#7dffb0', bad = '#ff8080';
      const colW = (pw - 20) / 3;
      r.text(`↓${Math.abs(this.vy).toFixed(0)}`, bx, by + 29, 12.5, okV ? good : bad, 'left', 700);
      r.text(`↔${Math.abs(this.vx).toFixed(0)}`, bx + colW, by + 29, 12.5, okH ? good : bad, 'left', 700);
      r.text(`∠${Math.abs(this.angle * 57.3).toFixed(0)}°`, bx + colW * 2, by + 29, 12.5, okA ? good : bad, 'left', 700);
      const altM = Math.max(0, Math.round((this.ground(this.x) - this.y - this.foot) / 10));
      r.text(t("ВЫС {0} м", { 0: (altM) }), w / 2, by + 44, 10, '#a9bde8', 'center', 700);

      // рычаг крена: где он стоит и где сейчас корпус
      {
        const gx = w / 2 - 60, gy = by + 60, gw = 120;
        r.roundRect(gx, gy, gw, 5, 2.5, 'rgba(255,255,255,0.16)');
        r.roundRect(gx + gw / 2 - 0.5, gy - 2, 1, 9, 0, 'rgba(255,255,255,0.4)');
        r.roundRect(gx + gw / 2 - 2 + (this.angle / MoonCourier.MAX_ANGLE) * (gw / 2 - 2), gy - 1, 4, 7, 2, 'rgba(255,255,255,0.55)');
        r.roundRect(gx + gw / 2 - 2 + this.lever * (gw / 2 - 2), gy - 3, 4, 11, 2, '#ffb347');
      }
    }

    // ветер: стрелка тем длиннее, чем он сильнее
    if (world.wind > 0) {
      const wx = w - 96, wy = 76;
      const len = clamp(this.wind / 90, -1, 1) * 30;
      r.panel(wx - 40, wy - 13, 80, 26, 13, 0.5);
      g.strokeStyle = Math.abs(len) > 18 ? '#ff9f6b' : '#cfe0ff'; g.fillStyle = g.strokeStyle;
      g.lineWidth = 3; g.lineCap = 'round';
      g.beginPath(); g.moveTo(wx - len, wy); g.lineTo(wx + len, wy); g.stroke();
      const s = Math.sign(len) || 1;
      g.beginPath(); g.moveTo(wx + len + s * 7, wy); g.lineTo(wx + len - s * 2, wy - 6); g.lineTo(wx + len - s * 2, wy + 6); g.fill();
      g.lineCap = 'butt';
    }

    // стрелка к цели, если она за краем экрана
    const sx = (tp.x - r.camX) * r.camZoom + w / 2;
    if (sx < 30 || sx > w - 30) {
      const dir = sx < 30 ? -1 : 1;
      const ax = dir < 0 ? 24 : w - 24, ay = h * 0.5;
      const bob = Math.sin(this.t * 5) * 4 * dir;
      g.fillStyle = '#7dffb0';
      g.beginPath();
      g.moveTo(ax + bob + dir * 10, ay); g.lineTo(ax + bob - dir * 6, ay - 11); g.lineTo(ax + bob - dir * 6, ay + 11);
      g.fill();
      r.label(t("{0} м", { 0: (Math.round(Math.abs(tp.x - this.x) / 10)) }), ax - dir * 14, ay, 12, '#7dffb0', dir < 0 ? 'left' : 'right');
    }

    if (this.landed && this.dead <= 0 && !this.over && this.warp <= 0) {
      drawGesture(r, 'hold', w / 2, h * 0.36, 46, '#ffb347', this.t);
      if (duel.connected) {
        r.text(t('КНОПКА: СВОЙ ДВИГАТЕЛЬ · ОБА: ПРЯМО'), w / 2, h * 0.36 + 38, 11, '#c9d6ff', 'center', 700);
      }
    }
    if (this.note) {
      g.globalAlpha = clamp(this.note.t * 2.5, 0, 1);
      r.juice(this.note.text, w / 2, h * 0.24, 17, this.note.color, 0.3);
      g.globalAlpha = 1;
    }
    r.restore();
    this.shell.render(ctx);
  }
}
