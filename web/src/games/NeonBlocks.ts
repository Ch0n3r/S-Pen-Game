import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { Scene, SceneContext, owns } from '../core/Engine';
import { drawGesture } from '../core/Gestures';
import { Shell } from '../core/Shell';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, damp, makeRng } from '../core/math';
import { PALETTE } from '../core/Theme';

type Side = 'p1' | 'p2';
type Role = 'solo' | 'host' | 'guest';

interface Brick { c: number; r: number; hp: number; max: number; hit: number; }
interface Ball {
  id: number; x: number; y: number; px: number; py: number; vx: number; vy: number;
  stuck: boolean; dead: boolean; owner: Side; fire: number;
  targetX?: number; targetY?: number;
}
type DropKind = 'wide' | 'multi' | 'life' | 'slow';
interface Drop { id: number; x: number; y: number; kind: DropKind; side: Side; dead: boolean; targetY?: number; }

// Fixed physics aspect in duels. Only normalized positions cross the wire;
// each screen scales the same court independently of its viewport dimensions.
const COURT_W = 720;
const COURT_H = 400;
const BASE_PADDLE_W = 96;
const WIDE_PADDLE_W = 150;
const PADDLE_INSET = 38;
const MAX_BALLS = 6;
const MAX_DROPS = 2;
const HOST_MS = 45;
const GUEST_MS = 40;

type WireBall = [id: number, x: number, y: number, owner: Side, stuck: boolean, fire: number];
type WireDrop = [id: number, x: number, y: number, kind: DropKind, side: Side];
type DuelEffect =
  | { k: 'brick'; x: number; y: number; p: Side; hp: number; max: number; f: number; c: number; g: number }
  | { k: 'bounce'; x: number; p: Side; f: number; ch: boolean }
  | { k: 'goal'; p: Side; g: number }
  | { k: 'life'; p: Side; l: number; lost: boolean }
  | { k: 'pickup'; p: Side; kind: DropKind };

const unit = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1;
const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const side = (v: unknown): v is Side => v === 'p1' || v === 'p2';
const dropKind = (v: unknown): v is DropKind => v === 'wide' || v === 'multi' || v === 'life' || v === 'slow';
const normalize = (v: number, span: number) => Math.round(clamp(v / span, 0, 1) * 1000) / 1000;

function wireBall(v: unknown): v is WireBall {
  return Array.isArray(v) && v.length === 6 && integer(v[0], 1) && unit(v[1]) && unit(v[2]) &&
    side(v[3]) && typeof v[4] === 'boolean' && integer(v[5], 0, 3);
}

function wireDrop(v: unknown): v is WireDrop {
  return Array.isArray(v) && v.length === 5 && integer(v[0], 1) && unit(v[1]) && unit(v[2]) &&
    dropKind(v[3]) && side(v[4]);
}

function duelEffect(m: Record<string, unknown>): m is Record<string, unknown> & DuelEffect {
  if (!side(m.p)) return false;
  switch (m.k) {
    case 'brick': return unit(m.x) && unit(m.y) && integer(m.max, 1, 3) && integer(m.hp, 0, m.max) &&
      integer(m.f, 0, 3) && integer(m.c, 1) && integer(m.g, 1);
    case 'bounce': return unit(m.x) && integer(m.f, 0, 3) && typeof m.ch === 'boolean';
    case 'goal': return integer(m.g, 1);
    case 'life': return integer(m.l, 0, 5) && typeof m.lost === 'boolean';
    case 'pickup': return dropKind(m.kind) && m.kind !== 'life';
    default: return false;
  }
}

const DROP_INFO: Record<DropKind, { color: string; label: string; text: string }> = {
  wide:  { color: '#5ad2ff', label: '↔', get text() { return t('ШИРОКАЯ РАКЕТКА'); } },
  multi: { color: PALETTE.gold, label: '●●', get text() { return t('ТРИ ШАРА'); } },
  life:  { color: '#ff7ab8', label: '♥', get text() { return t('+1 ЖИЗНЬ'); } },
  slow:  { color: '#7dffb0', label: '∿', get text() { return t('ЗАМЕДЛЕНИЕ'); } },
};
const HP_COLORS = ['#5ad2ff', PALETTE.gold, '#ff7ab8'];

/**
 * NEON BLOCKS — дуэль ракеток с двух сторон сквозь стену блоков.
 *
 * Управление:
 *   перо влево/вправо — ракетка идёт за пером
 *   нажатие кнопки    — запустить шар
 *   удержание кнопки  — зарядка огненного шара и резкое ускорение
 *
 * Игрок 1 (снизу) и Игрок 2 / Бот (сверху) разбивают блоки в центре,
 * а затем играют друг против друга в понг. Тот, кто пропустит шар за ракетку,
 * теряет жизнь!
 */
export class NeonBlocks implements Scene {
  name = 'blocks';

  private rng = makeRng(1);
  private bricks: Brick[] = [];
  private balls: Ball[] = [];
  private drops: Drop[] = [];
  private paddle = new PointerCursor();
  private paddleW = 96;
  private rivalX = 0;
  private role: Role = 'solo';
  private rivalTargetX = COURT_W / 2;
  private rivalPaddleW = BASE_PADDLE_W;
  private rivalVel = 0;
  private rivalCharge = false;
  private rivalLaunch = 0;
  private rivalWideT = 0;
  private rivalScore = 0;
  private rivalCoins = 0;
  private nextServe: Side = 'p1';
  private entityId = 0;
  private sendSeq = 0;
  private stateSeq = -1;
  private eventSeq = -1;
  private lastSendAt = -Infinity;
  private packedBricks: string | null = null;
  private rivalLives = 3;
  private holdCharge = 0;
  private wideT = 0;
  private slowT = 0;
  private lives = 3;
  private level = 1;
  private score = 0;
  private combo = 0;
  private over = false;
  private overT = 0;
  private clearT = 0;
  private t = 0;
  private note: { text: string; color: string; t: number } | null = null;
  private wantLaunch = false;
  /** Скорость ракетки, px/с (сглаженная) — она задаёт подрезку шара. */
  private paddleVel = 0;
  private boost = 0;
  private bound = false;
  private bgCanvas: HTMLCanvasElement | null = null;
  private bgKey = '';
  private impacts: { x: number; y: number; t: number; color: string }[] = [];

  private static readonly COLS = 10;
  private static readonly TOP = 58;
  private static readonly BRICK_H = 18;
  private static readonly BALL_R = 6;
  private static readonly PADDLE_H = 10;

  private onEvent = (kind: string) => {
    if (this.ctxRef?.scene !== 'blocks' || this.shell.phase !== 'playing') return;
    if (kind === 'button_down') this.wantLaunch = true;
  };

  private shell = new Shell('blocks', () => this.restart(), () => { this.over = false; this.overT = 0; this.lives = 1; this.resetBall('p1'); });
  private ctxRef: SceneContext | null = null;

  private get online() { return this.role !== 'solo'; }
  private get localSide(): Side { return this.role === 'guest' ? 'p2' : 'p1'; }

  private connectionRole(): Role {
    return duel.connected ? (duel.isHost ? 'host' : 'guest') : 'solo';
  }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    duel.on(this.onDuelMessage);
    this.restart();
  }

  exit() {
    duel.off(this.onDuelMessage);
    this.ctxRef = null;
    this.wantLaunch = false;
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.role = this.connectionRole();
    this.rng = makeRng(this.online ? duel.seed : (Date.now() & 0xffff) | 9);
    this.lives = !this.online && owns(ctx.save, 'blocks_life') ? 4 : 3;
    this.rivalLives = 3;
    this.level = 1; this.score = 0; this.combo = 0;
    this.over = false; this.overT = 0; this.note = null;
    const w = this.online ? COURT_W : ctx.w;
    this.paddle.reset(w / 2, 0);
    this.rivalX = this.rivalTargetX = w / 2;
    if (this.online) this.paddleW = BASE_PADDLE_W;
    this.rivalPaddleW = BASE_PADDLE_W;
    this.rivalVel = 0; this.rivalCharge = false; this.rivalLaunch = 0;
    this.rivalScore = 0; this.rivalCoins = 0;
    this.nextServe = 'p1'; this.entityId = 0;
    this.sendSeq = 0; this.stateSeq = -1; this.eventSeq = -1; this.lastSendAt = -Infinity;
    this.wantLaunch = false;
    this.paddleVel = 0; this.boost = 0; this.holdCharge = 0;
    this.impacts.length = 0;
    if (!this.bound) { ctx.input.onEvent(this.onEvent); this.bound = true; }
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.buildLevel();
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private duelRows(level = this.level) { return Math.min(3 + Math.floor(level / 2), 5); }

  private buildLevel() {
    this.packedBricks = null;
    this.bricks.length = 0;
    this.drops.length = 0;
    this.wideT = 0; this.rivalWideT = 0; this.slowT = 0; this.clearT = 0;
    if (this.role === 'guest') { this.balls.length = 0; return; }
    if (!this.online) this.rivalLives = 3 + Math.floor(this.level / 2);
    const cols = NeonBlocks.COLS;
    const rows = this.online ? this.duelRows() : Math.min(4 + Math.floor(this.level / 2), 7);
    const pattern = (this.level - 1) % 5;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const m = Math.min(c, cols - 1 - c);
        let on = true;
        if (pattern === 1) on = (r + c) % 2 === 0;
        else if (pattern === 2) on = m >= r - 1;
        else if (pattern === 3) on = c % 3 !== 2;
        else if (pattern === 4) on = !(r % 2 === 1 && m % 2 === 1);
        if (!on) continue;
        const tough = this.level >= 2 && (r === 0 || (this.level >= 4 && r === 1));
        const hp = tough ? Math.min(1 + Math.floor(this.level / 3), 3) : 1;
        this.bricks.push({ c, r, hp, max: hp, hit: 0 });
      }
    }
    this.resetBall(this.nextServe);
  }

  private resetBall(servedTo: Side = 'p1') {
    this.balls.length = 0;
    const ball: Ball = {
      id: ++this.entityId, x: 0, y: 0, px: 0, py: 0, vx: 0, vy: 0,
      stuck: true, dead: false, owner: servedTo, fire: 0,
    };
    if (this.online) this.dockBall(ball);
    this.balls.push(ball);
    this.combo = 0;
  }

  private speed() { return (320 + Math.min(this.level - 1, 8) * 20) * (this.slowT > 0 ? 0.7 : 1); }

  private geo(ctx: SceneContext) {
    const margin = 14;
    const bw = ((this.online ? COURT_W : ctx.w) - margin * 2) / NeonBlocks.COLS;
    if (this.online) {
      const height = this.duelRows() * (NeonBlocks.BRICK_H + 4) - 4;
      return { margin, bw, py: COURT_H - PADDLE_INSET - NeonBlocks.PADDLE_H, py2: PADDLE_INSET,
        topY: (COURT_H - height) / 2 };
    }
    return { margin, bw, py: ctx.h - 42, py2: -100, topY: NeonBlocks.TOP };
  }

  private dockBall(ball: Ball) {
    const atTop = ball.owner === 'p2';
    const y = PADDLE_INSET + NeonBlocks.PADDLE_H + NeonBlocks.BALL_R + 1;
    ball.x = ball.px = atTop ? this.rivalX : this.paddle.x;
    ball.y = ball.py = atTop ? y : COURT_H - y;
  }

  private viewY(y: number) { return this.role === 'guest' ? COURT_H - y : y; }

  private fireColor(owner: Side) { return owner === this.localSide ? '#4ae8ff' : '#ff5a36'; }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    const { t, n } = m;
    if (!ctx || ctx.scene !== this.name || !this.online || this.role !== this.connectionRole() ||
        m.game !== this.name || m.sd !== duel.seed || duel.wantRestart === this.name || !integer(n, 1)) return;

    if (t === 'state' && n > this.stateSeq) {
      if (this.role === 'host') {
        if (!unit(m.x) || typeof m.ch !== 'boolean') return;
        this.rivalTargetX = m.x * COURT_W;
        this.rivalCharge = m.ch;
      } else if (!this.receiveCourt(ctx, m)) return;
      this.stateSeq = n;
    } else if (t === 'evt' && n > this.eventSeq) {
      if (this.role === 'host') {
        if (m.k !== 'launch' || !integer(m.b, 1) || this.clearT > 0 || this.over ||
            !this.balls.some(b => b.id === m.b && b.stuck && b.owner === 'p2')) return;
        this.rivalLaunch = m.b;
      } else {
        if (!duelEffect(m)) return;
        if (this.shell.phase === 'playing') this.playDuelEffect(ctx, m);
      }
      this.eventSeq = n;
    }
  };

  private sendPaddle(playing: boolean) {
    const now = performance.now();
    if (now - this.lastSendAt >= GUEST_MS) {
      this.lastSendAt = now;
      duel.sendState({ x: normalize(this.paddle.x, COURT_W), ch: playing && this.holdCharge > 0.25,
        sd: duel.seed, n: ++this.sendSeq }, GUEST_MS);
    }
    if (playing && this.wantLaunch && this.clearT <= 0) {
      const serve = this.balls.find(b => b.stuck && b.owner === 'p2');
      if (serve) duel.sendEvent({ k: 'launch', b: serve.id, sd: duel.seed, n: ++this.sendSeq });
    }
  }

  private sendCourt() {
    const now = performance.now();
    if (now - this.lastSendAt < HOST_MS) return;
    this.lastSendAt = now;

    // Row-major health, with 0 for an empty slot. A live tile packs max HP
    // and current HP in one digit: (max - 1) * 3 + hp.
    if (this.packedBricks === null) {
      let bricks = '';
      for (const b of this.bricks) {
        bricks = bricks.padEnd(b.r * NeonBlocks.COLS + b.c, '0');
        bricks += b.hp > 0 ? (b.max - 1) * 3 + b.hp : 0;
      }
      this.packedBricks = bricks.padEnd(this.duelRows() * NeonBlocks.COLS, '0');
    }
    const balls = this.balls.map((b): WireBall => [b.id, normalize(b.x, COURT_W), normalize(b.y, COURT_H),
      b.owner, b.stuck, b.fire]);
    const drops = this.drops.map((d): WireDrop => [d.id, normalize(d.x, COURT_W), normalize(d.y, COURT_H), d.kind, d.side]);
    duel.sendState({
      sd: duel.seed, n: ++this.sendSeq, rx: normalize(this.paddle.x, COURT_W),
      rl: this.rivalLives, ml: this.lives, lv: this.level, sc: this.score, rs: this.rivalScore,
      mw: Math.ceil(this.wideT * 10), rw: Math.ceil(this.rivalWideT * 10), st: Math.ceil(this.slowT * 10),
      cl: Math.ceil(this.clearT * 10), ch: this.shell.phase === 'playing' && this.holdCharge > 0.25,
      cb: this.combo, cc: this.rivalCoins, balls, drops, bricks: this.packedBricks,
    }, HOST_MS);
  }

  private receiveCourt(ctx: SceneContext, m: Record<string, unknown>): boolean {
    const { rx, rl, ml, lv, sc, rs, mw, rw, st, cl, ch, cb, cc, balls, drops, bricks } = m;
    if (!unit(rx) || !integer(rl, 0, 5) || !integer(ml, 0, 5) || !integer(lv, 1) || !integer(sc) || !integer(rs) ||
        !integer(mw, 0, 140) || !integer(rw, 0, 140) || !integer(st, 0, 100) || !integer(cl, 0, 12) ||
        typeof ch !== 'boolean' || !integer(cb) || !integer(cc, this.rivalCoins) ||
        typeof bricks !== 'string' || bricks.length !== this.duelRows(lv) * NeonBlocks.COLS || /[^0145789]/.test(bricks) ||
        !Array.isArray(balls) || balls.length > MAX_BALLS || !balls.every(wireBall) ||
        balls.some((b, i) => i > 0 && b[0] <= balls[i - 1][0]) ||
        !Array.isArray(drops) || drops.length > MAX_DROPS || !drops.every(wireDrop) ||
        drops.some((d, i) => i > 0 && d[0] <= drops[i - 1][0])) return false;

    this.rivalTargetX = rx * COURT_W;
    if (this.stateSeq < 0) this.rivalX = this.rivalTargetX;
    this.rivalCharge = ch;
    this.lives = rl; this.rivalLives = ml;
    this.score = rs; this.rivalScore = sc;
    this.wideT = rw / 10; this.rivalWideT = mw / 10; this.slowT = st / 10;
    if (this.clearT <= 0 && cl > 0 && this.shell.phase === 'playing') this.clearEffect(ctx, 500 + lv * 100);
    this.clearT = cl / 10;
    this.combo = cb;
    this.over = rl === 0 || ml === 0;
    ctx.save.coins += cc - this.rivalCoins;
    this.rivalCoins = cc;

    if (lv !== this.level || bricks !== this.packedBricks) {
      if (lv !== this.level) { this.bricks.length = 0; this.level = lv; }
      for (let i = 0; i < bricks.length; i++) {
        const code = bricks.charCodeAt(i) - 48;
        const hp = code > 0 ? 1 + (code - 1) % 3 : 0;
        const max = code > 0 ? Math.ceil(code / 3) : 1;
        const b = this.bricks[i];
        if (b) {
          if (hp < b.hp) b.hit = 0.12;
          b.hp = hp; b.max = max;
        } else {
          this.bricks.push({ c: i % NeonBlocks.COLS, r: Math.floor(i / NeonBlocks.COLS), hp, max, hit: 0 });
        }
      }
      this.packedBricks = bricks;
    }

    // IDs outlive packet drops and array compaction; a serve or multiball
    // never interpolates from a different ball's old position.
    compact(this.balls, b => balls.some(wire => wire[0] === b.id));
    for (let i = 0; i < balls.length; i++) {
      const [id, nx, ny, owner, stuck, fire] = balls[i];
      const x = nx * COURT_W, y = this.viewY(ny * COURT_H);
      const b = this.balls[i];
      if (b?.id === id) {
        b.targetX = x; b.targetY = y;
        b.owner = owner; b.stuck = stuck; b.fire = fire;
      } else {
        this.balls.splice(i, 0, { id, x, y, px: x, py: y, vx: 0, vy: 0,
          owner, stuck, fire, dead: false, targetX: x, targetY: y });
      }
    }
    compact(this.drops, d => drops.some(wire => wire[0] === d.id));
    for (let i = 0; i < drops.length; i++) {
      const [id, nx, ny, kind, p] = drops[i];
      const y = this.viewY(ny * COURT_H);
      const d = this.drops[i];
      if (d?.id === id) d.targetY = y;
      else this.drops.splice(i, 0, { id, x: nx * COURT_W, y, kind, side: p, dead: false, targetY: y });
    }
    return true;
  }

  private interpolateCourt(ctx: SceneContext, dt: number) {
    for (const b of this.balls) {
      b.px = b.x; b.py = b.y;
      if (b.stuck) {
        b.x = b.px = b.owner === 'p2' ? this.paddle.x : this.rivalX;
        b.y = b.py = b.targetY ?? b.y;
      } else {
        b.x = damp(b.x, b.targetX ?? b.x, 0.025, dt);
        b.y = damp(b.y, b.targetY ?? b.y, 0.025, dt);
        b.vx = (b.x - b.px) / dt; b.vy = (b.y - b.py) / dt;
        this.fireSparks(ctx, b);
      }
    }
    for (const d of this.drops) d.y = damp(d.y, d.targetY ?? d.y, 0.025, dt);
  }

  private say(text: string, color: string) { this.note = { text, color, t: 1.4 }; }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (this.role !== this.connectionRole()) this.restart();
    if (!this.shell.update(ctx, dt)) {
      this.wantLaunch = false;
      if (this.role === 'host') {
        if (this.shell.phase === 'paused') this.rivalLaunch = 0;
        this.sendCourt();
      } else if (this.role === 'guest' && this.shell.phase !== 'over') this.sendPaddle(false);
      return;
    }
    const { r } = ctx;
    this.t += dt;
    r.camX = ctx.w / 2; r.camY = ctx.h / 2;

    if (this.over) {
      this.overT += dt;
      if (this.overT > 0.9) {
        const win = this.online && this.lives > 0;
        this.shell.finish(ctx, { title: win ? t('ПОБЕДА!') : t('ШАРЫ КОНЧИЛИСЬ'), win,
          score: this.score, note: t("уровень {0}", { 0: (this.level) }) });
      }
    } else {
      this.updatePaddles(ctx, dt);
      if (this.note) { this.note.t -= dt; if (this.note.t <= 0) this.note = null; }
      for (const b of this.bricks) b.hit = Math.max(0, b.hit - dt);
      for (const imp of this.impacts) imp.t -= dt;
      compact(this.impacts, (imp) => imp.t > 0);

      if (this.role === 'guest') {
        this.sendPaddle(true);
        this.interpolateCourt(ctx, dt);
      } else this.stepWorld(ctx, dt);
    }
    this.wantLaunch = false;
    this.rivalLaunch = 0;
    if (this.role === 'host') this.sendCourt();

  }

  private updatePaddles(ctx: SceneContext, dt: number) {

    // --- ракетка игрока 1 (снизу) --------------------------------------------
    if (this.role !== 'guest') {
      this.wideT = Math.max(0, this.wideT - dt);
      this.rivalWideT = Math.max(0, this.rivalWideT - dt);
      this.slowT = Math.max(0, this.slowT - dt);
    }
    if (this.online) {
      // Both players start on equal footing; shop upgrades remain solo perks.
      this.paddleW = this.wideT > 0 ? WIDE_PADDLE_W : BASE_PADDLE_W;
      this.rivalPaddleW = this.rivalWideT > 0 ? WIDE_PADDLE_W : BASE_PADDLE_W;
    } else {
      const wideBase = owns(ctx.save, 'blocks_wide');
      this.paddleW = damp(this.paddleW, this.wideT > 0 ? (wideBase ? 178 : 150) : (wideBase ? 120 : 96), 0.08, dt);
    }
    const w = this.online ? COURT_W : ctx.w;
    const half = this.paddleW / 2;
    const d = ctx.input.consumeDelta();
    const prevPx = this.paddle.x;
    this.paddle.move(d.dx * w, 0, dt, half + 4, 0, w - half - 4, 0);
    if (this.online) this.paddle.x = clamp(this.paddle.x, half + 4, w - half - 4);
    this.paddleVel = damp(this.paddleVel, (this.paddle.x - prevPx) / dt, 0.04, dt);

    // Зарядка огненного шара при удержании кнопки пера
    if (ctx.pen.button) {
      this.holdCharge += dt;
      if (!this.online) this.boost = damp(this.boost, 1, 0.08, dt);
    } else {
      this.holdCharge = Math.max(0, this.holdCharge - dt * 2.5);
      if (!this.online) this.boost = damp(this.boost, 0, 0.08, dt);
    }

    // Соперник (верхняя ракетка)
    if (this.online) {
      const prevRx = this.rivalX;
      const bound = this.rivalPaddleW / 2 + 4;
      this.rivalX = clamp(damp(prevRx, this.rivalTargetX, 0.025, dt), bound, w - bound);
      if (this.role === 'host') this.rivalVel = damp(this.rivalVel, (this.rivalX - prevRx) / dt, 0.04, dt);
    } else {
      const activeBall = this.balls.find(b => !b.stuck);
      const targetRivalX = activeBall ? activeBall.x : ctx.w / 2;
      this.rivalX = damp(this.rivalX, targetRivalX, 0.09, dt);
    }
  }

  private stepWorld(ctx: SceneContext, dt: number) {
    const { audio } = ctx;
    const { margin, bw, py, py2, topY } = this.geo(ctx);
    const BR = NeonBlocks.BALL_R;
    const PH = NeonBlocks.PADDLE_H;
    const w = this.online ? COURT_W : ctx.w, h = this.online ? COURT_H : ctx.h;
    const px = this.paddle.x, half = this.paddleW / 2, rivalHalf = this.rivalPaddleW / 2;

    // Уровень пройден
    if (this.clearT > 0) {
      this.clearT -= dt;
      if (this.clearT <= 0) { this.level++; this.buildLevel(); }
      else if (this.online) for (const b of this.balls) if (b.stuck) this.dockBall(b);
      return;
    }

    // --- шары ------------------------------------------------------------------
    const baseSp = this.speed();
    for (const b of this.balls) {
      b.px = b.x; b.py = b.y;
      const sp = baseSp * (1 + b.fire * 0.35 + (!this.online && b.owner === 'p1' ? this.boost * 0.4 : 0));
      if (b.stuck) {
        if (this.online) this.dockBall(b);
        else { b.x = b.px = px; b.y = b.py = py - BR - 1; }
        if (b.owner === 'p2' ? this.rivalLaunch === b.id : this.wantLaunch) {
          b.stuck = false;
          const a = (b.owner === 'p2' ? Math.PI / 2 : -Math.PI / 2) + (this.rng() - 0.5) * 0.5;
          b.vx = Math.cos(a) * sp; b.vy = Math.sin(a) * sp;
          audio.bounce(1.2);
        }
        continue;
      }

      // Скорость держим постоянной по модулю
      const cur = Math.hypot(b.vx, b.vy) || 1;
      b.vx = b.vx / cur * sp; b.vy = b.vy / cur * sp;
      if (Math.abs(b.vy) < sp * 0.22) {
        b.vy = (b.vy < 0 ? -1 : 1) * sp * 0.22;
        b.vx = Math.sign(b.vx || 1) * Math.sqrt(sp * sp - b.vy * b.vy);
      }

      this.fireSparks(ctx, b);

      // Подшаги
      const steps = Math.max(1, Math.ceil((sp * dt) / (BR * 0.8)));
      for (let s = 0; s < steps && !b.dead; s++) {
        b.x += b.vx * dt / steps;
        b.y += b.vy * dt / steps;

        if (b.x < BR) { b.x = BR; b.vx = Math.abs(b.vx); audio.bounce(0.9); this.addImpact(1, b.y, PALETTE.seaGlass); }
        if (b.x > w - BR) { b.x = w - BR; b.vx = -Math.abs(b.vx); audio.bounce(0.9); this.addImpact(w - 1, b.y, PALETTE.seaGlass); }

        // Both paddles rebound from their court-facing edge.
        if (b.vy > 0 && b.y + BR >= py && b.y - BR <= py + PH &&
            b.x > px - half - BR && b.x < px + half + BR) {
          if (this.online) this.bounceDuel(ctx, b, 'p1', py, baseSp);
          else this.bounceSolo(ctx, b, py, baseSp);
        }

        if (this.online) {
          const rx = this.rivalX;
          if (b.vy < 0 && b.y - BR <= py2 + PH && b.y + BR >= py2 &&
              b.x > rx - rivalHalf - BR && b.x < rx + rivalHalf + BR) {
            this.bounceDuel(ctx, b, 'p2', py2 + PH, baseSp);
          }
        } else if (b.y < 46 + BR) {
          b.y = 46 + BR;
          b.vy = Math.abs(b.vy);
          this.addImpact(b.x, 45, PALETTE.seaGlass);
          audio.bounce(0.9);
        }

        // Блоки в центре
        for (const k of this.bricks) {
          if (k.hp <= 0) continue;
          const x0 = margin + k.c * bw + 2, y0 = topY + k.r * (NeonBlocks.BRICK_H + 4);
          const x1 = x0 + bw - 4, y1 = y0 + NeonBlocks.BRICK_H;
          const nx = clamp(b.x, x0, x1), ny = clamp(b.y, y0, y1);
          const dx = b.x - nx, dy = b.y - ny;
          if (dx * dx + dy * dy > BR * BR) continue;
          const penX = Math.min(Math.abs(b.x - x0), Math.abs(b.x - x1));
          const penY = Math.min(Math.abs(b.y - y0), Math.abs(b.y - y1));
          const inside = dx === 0 && dy === 0;
          if (k.hp <= 1 && (b.fire > 0 || (!this.online && owns(ctx.save, 'blocks_fire')))) { /* прошивает */ }
          else if (inside ? penX < penY : Math.abs(dx) > Math.abs(dy)) {
            b.vx = (b.x < (x0 + x1) / 2 ? -1 : 1) * Math.abs(b.vx);
          } else {
            b.vy = (b.y < (y0 + y1) / 2 ? -1 : 1) * Math.abs(b.vy);
          }
          this.hitBrick(ctx, k, (x0 + x1) / 2, (y0 + y1) / 2, b.fire, b.owner);
          break;
        }

        if (this.online) {
          if (b.y < 0 || b.y > h) {
            b.dead = true;
            this.concedeGoal(ctx, b.y < 0 ? 'p2' : 'p1');
          }
        } else if (b.y > py + PH + 20) b.dead = true;
      }
      if (this.over) break;
    }

    if (this.over) { this.balls.length = 0; return; }
    compact(this.balls, (b) => !b.dead);
    if (this.balls.length === 0) {
      if (!this.online) {
        this.lives--;
        ctx.input.vibrate(60);
        audio.fail();
        if (this.lives <= 0) { this.over = true; return; }
      }
      this.resetBall(this.nextServe);
    }

    // --- бонусы ----------------------------------------------------------------
    for (const dr of this.drops) {
      const atTop = dr.side === 'p2';
      const y = atTop ? py2 : py;
      const x = atTop ? this.rivalX : px;
      dr.y += (atTop ? -120 : 120) * dt;
      if (atTop ? dr.y < 0 : dr.y > h + (this.online ? 0 : 20)) dr.dead = true;
      else if (dr.y + 9 >= y && dr.y - 9 <= y + PH && Math.abs(dr.x - x) < (atTop ? rivalHalf : half) + 12) {
        dr.dead = true;
        this.applyDrop(ctx, dr.kind, dr.side);
      }
    }
    compact(this.drops, (dr) => !dr.dead);

    // --- уровень пройден? --------------------------------------------------------
    let left = 0;
    for (const k of this.bricks) if (k.hp > 0) left++;
    if (left === 0) {
      this.clearT = 1.2;
      const bonus = 500 + this.level * 100;
      this.award(ctx, 'p1', bonus, 3);
      if (this.online) this.award(ctx, 'p2', bonus, 3);
      this.clearEffect(ctx, bonus);
      this.drops.length = 0;
      this.resetBall(this.nextServe);
    }
  }

  private fireSparks(ctx: SceneContext, b: Ball) {
    if (b.fire > 0) ctx.r.spawn(b.x, b.y, (Math.random() - 0.5) * 40, (Math.random() - 0.5) * 40,
      0.3, 3 + b.fire, this.fireColor(b.owner));
  }

  private bounceSolo(ctx: SceneContext, b: Ball, py: number, baseSp: number) {
    const { r, audio } = ctx;
    b.owner = 'p1';
    b.vy = -Math.abs(b.vy);
    b.vx += clamp(this.paddleVel, -900, 900) * 0.55;
    if (ctx.pen.button || this.holdCharge > 0.25) {
      b.fire = Math.min(3, Math.max(1, Math.floor(this.holdCharge * 2.5) + 1));
      r.popup(b.x, py - 20, b.fire >= 3 ? t('🔥 ОГНЕННЫЙ ШАР МАКС!') : t('⚡ УСКОРЕНИЕ!'), '#4ae8ff', 16);
      ctx.input.vibrate(30);
      r.burst(b.x, py, 14, 180, '#4ae8ff', 0.4);
    } else {
      b.fire = Math.max(0, b.fire - 1);
      ctx.input.vibrate(8);
      r.burst(b.x, py, 5, 90, '#ffffff', 0.25);
    }
    const m = Math.hypot(b.vx, b.vy) || 1;
    const curSp = baseSp * (1 + b.fire * 0.35);
    b.vx = b.vx / m * curSp; b.vy = b.vy / m * curSp;
    if (-b.vy < curSp * 0.42) {
      b.vy = -curSp * 0.42;
      b.vx = Math.sign(b.vx || 1) * Math.sqrt(curSp * curSp - b.vy * b.vy);
    }
    b.y = py - NeonBlocks.BALL_R;
    this.combo = 0;
    this.addImpact(b.x, py, b.fire > 0 ? '#4ae8ff' : '#ff7ab8');
    audio.bounce(1.1 + b.fire * 0.15);
  }

  private bounceDuel(ctx: SceneContext, b: Ball, p: Side, face: number, baseSp: number) {
    const bottom = p === 'p1';
    const dir = bottom ? -1 : 1;
    const ch = bottom ? this.holdCharge > 0.25 : this.rivalCharge;
    b.owner = p;
    b.vx += clamp(bottom ? this.paddleVel : this.rivalVel, -900, 900) * 0.55;
    b.fire = clamp(b.fire + (ch ? 1 : -1), 0, 3);
    const mag = Math.hypot(b.vx, b.vy) || 1;
    const speed = baseSp * (1 + b.fire * 0.35);
    b.vy = dir * Math.max(speed * 0.42, Math.abs(b.vy) / mag * speed);
    b.vx = Math.sign(b.vx || 1) * Math.sqrt(Math.max(0, speed * speed - b.vy * b.vy));
    b.y = face + dir * NeonBlocks.BALL_R;
    this.combo = 0;
    this.emitDuelEffect(ctx, { k: 'bounce', p, x: normalize(b.x, COURT_W), f: b.fire, ch });
  }

  private concedeGoal(ctx: SceneContext, missed: Side) {
    const scorer = missed === 'p1' ? 'p2' : 'p1';
    const left = missed === 'p1' ? --this.lives : --this.rivalLives;
    this.nextServe = missed;
    this.over = left === 0;
    const lead = scorer === 'p1' ? this.score - this.rivalScore : this.rivalScore - this.score;
    // The final goal decides the match even if the defender broke more bricks.
    // Keep Shell's score-based verdict consistent with that result.
    const gain = this.over ? Math.max(600, 1 - lead) : 600;
    this.award(ctx, scorer, gain, 2);
    this.emitDuelEffect(ctx, { k: 'goal', p: scorer, g: gain });
    this.emitDuelEffect(ctx, { k: 'life', p: missed, l: left, lost: true });
  }

  private award(ctx: SceneContext, p: Side, score: number, coins = 0) {
    if (p === 'p1') {
      this.score += score;
      ctx.save.coins += coins;
    } else {
      this.rivalScore += score;
      this.rivalCoins += coins;
    }
  }

  private emitDuelEffect(ctx: SceneContext, effect: DuelEffect) {
    this.playDuelEffect(ctx, effect);
    duel.sendEvent({ ...effect, sd: duel.seed, n: ++this.sendSeq });
  }

  private playDuelEffect(ctx: SceneContext, e: DuelEffect) {
    const { r, audio, input, w, h } = ctx;
    const mine = e.p === this.localSide;
    switch (e.k) {
      case 'brick':
        this.brickEffect(ctx, e.x * COURT_W, this.viewY(e.y * COURT_H), e.hp, e.max, e.f, e.c, e.g, mine);
        break;
      case 'bounce': {
        const x = e.x * COURT_W;
        const face = PADDLE_INSET + NeonBlocks.PADDLE_H;
        const y = this.viewY(e.p === 'p1' ? COURT_H - face : face);
        const color = this.fireColor(e.p);
        audio.bounce(1.1 + e.f * 0.15);
        r.burst(x, y, e.ch ? 14 : 5, e.ch ? 180 : 90, e.ch ? color : '#ffffff', e.ch ? 0.4 : 0.25);
        this.addImpact(x, y, e.f > 0 ? color : mine ? '#ff7ab8' : PALETTE.gold);
        if (mine) {
          input.vibrate(e.ch ? 30 : 8);
          if (e.ch) r.popup(e.x * w, (y - 20) / COURT_H * h,
            e.f >= 3 ? t('🔥 ОГНЕННЫЙ ШАР МАКС!') : t('⚡ УСКОРЕНИЕ!'), color, 16);
        }
        break;
      }
      case 'goal':
        if (mine) {
          audio.win();
          input.vibrate(35);
          r.flash('#7dffb0', 0.2);
          r.popup(w / 2, h * 0.38, t("ГОЛ! СОПЕРНИК −1 ЖИЗНЬ  +{0}", { 0: (e.g) }), '#7dffb0', 20);
        }
        break;
      case 'life':
        if (!mine) break;
        if (e.lost) {
          audio.fail();
          input.vibrate(60);
          r.addShake(e.l === 0 ? 12 : 8);
          r.flash('#ff4060', 0.2);
          r.popup(w / 2, h * 0.62, t('ПРОПУСК! −1 ЖИЗНЬ'), '#ff4060', 20);
        } else this.pickupEffect(ctx, 'life');
        break;
      case 'pickup':
        if (mine) this.pickupEffect(ctx, e.kind);
        break;
    }
  }

  private clearEffect(ctx: SceneContext, bonus: number) {
    this.say(`+${bonus}`, '#7dffb0');
    ctx.audio.win();
    ctx.r.flash('#7dffb0', 0.15);
  }

  private hitBrick(ctx: SceneContext, k: Brick, cx: number, cy: number, fire: number, p: Side) {
    const dmg = fire > 0 ? 2 : 1;
    k.hp -= dmg;
    k.hit = 0.12;
    this.combo++;
    if (fire > 0) {
      // Adjacent tiles are included in the next authoritative health snapshot.
      // всплеск огня по соседним блокам
      for (const adj of this.bricks) {
        if (adj !== k && adj.hp > 0 && Math.abs(adj.c - k.c) <= 1 && Math.abs(adj.r - k.r) <= 1) {
          adj.hp--;
          adj.hit = 0.1;
        }
      }
    }
    const hp = Math.max(0, k.hp);
    const gain = hp > 0 ? 15 : (50 + Math.min(this.combo, 12) * 10) * (fire > 0 ? 2 : 1);
    this.award(ctx, p, gain, hp === 0 && this.combo % 7 === 0 ? 1 : 0);
    if (this.online) {
      this.packedBricks = null;
      this.emitDuelEffect(ctx, { k: 'brick', p, x: normalize(cx, COURT_W), y: normalize(cy, COURT_H),
        hp, max: k.max, f: fire, c: this.combo, g: gain });
    } else this.brickEffect(ctx, cx, cy, hp, k.max, fire, this.combo, gain, true);
    if (hp > 0) return;
    // Бонус выпадает не чаще, чем нужно, чтобы поле не засыпало.
    if (this.drops.length < MAX_DROPS && this.rng() < 0.13) {
      const roll = this.rng();
      const kind: DropKind = roll < 0.4 ? 'wide' : roll < 0.7 ? 'multi' : roll < 0.9 ? 'slow' : 'life';
      this.drops.push({ id: ++this.entityId, x: cx, y: cy, kind, side: p, dead: false });
    }
  }

  private brickEffect(ctx: SceneContext, x: number, y: number, hp: number, max: number, fire: number,
      combo: number, gain: number, mine: boolean) {
    const { r, audio } = ctx;
    if (fire > 0) {
      r.burst(x, y, 18, 240, '#ff7a3c', 0.5, 300);
      r.addShake(4);
    }
    if (hp > 0) { audio.bounce(1.4); return; }
    const color = HP_COLORS[(max - 1) % HP_COLORS.length];
    r.burst(x, y, 12, 200, color, 0.5, 300);
    if (mine && combo >= 2) r.popup(this.online ? x / COURT_W * ctx.w : x,
      this.online ? y / COURT_H * ctx.h : y, `+${gain}`, color, 14);
    audio.bounce(1.6 + Math.min(combo, 10) * 0.08);
    if (mine) ctx.input.vibrate(10);
    r.addShake(2);
  }

  private pickupEffect(ctx: SceneContext, kind: DropKind) {
    const info = DROP_INFO[kind];
    ctx.audio.pickup();
    ctx.input.vibrate(15);
    this.say(info.text, info.color);
  }

  private applyDrop(ctx: SceneContext, kind: DropKind, p: Side) {
    this.award(ctx, p, 50);
    if (kind === 'life') {
      const l = Math.min((p === 'p1' ? this.lives : this.rivalLives) + 1, 5);
      if (p === 'p1') this.lives = l;
      else this.rivalLives = l;
      if (this.online) this.emitDuelEffect(ctx, { k: 'life', p, l, lost: false });
      else this.pickupEffect(ctx, kind);
      return;
    }
    if (this.online) this.emitDuelEffect(ctx, { k: 'pickup', p, kind });
    else this.pickupEffect(ctx, kind);
    if (kind === 'wide') {
      if (p === 'p1') this.wideT = 14;
      else this.rivalWideT = 14;
    } else if (kind === 'slow') this.slowT = 10;
    else {
      const src = this.balls.find(b => !b.stuck);
      if (!src) { this.award(ctx, p, 100); return; }
      const sp = Math.hypot(src.vx, src.vy);
      const base = Math.atan2(src.vy, src.vx);
      for (const da of [-0.5, 0.5]) {
        if (this.balls.length >= MAX_BALLS) break;
        this.balls.push({
          id: ++this.entityId, x: src.x, y: src.y, px: src.x, py: src.y,
          vx: Math.cos(base + da) * sp, vy: Math.sin(base + da) * sp, stuck: false, dead: false,
          owner: src.owner, fire: src.fire,
        });
      }
    }
  }

  private addImpact(x: number, y: number, color: string) {
    if (this.impacts.length >= 10) this.impacts.shift();
    this.impacts.push({ x, y, t: 0.22, color });
  }

  private ensureBg(ctx: SceneContext) {
    const w = ctx.w, h = ctx.h, dpr = ctx.r.dpr;
    const key = `${w}x${h}x${dpr.toFixed(2)}x${this.online ? 1 : 0}`;
    if (this.bgCanvas && this.bgKey === key) return;
    if (!this.bgCanvas) this.bgCanvas = document.createElement('canvas');
    this.bgCanvas.width = Math.max(1, Math.round(w * dpr));
    this.bgCanvas.height = Math.max(1, Math.round(h * dpr));
    this.bgKey = key;
    const g = this.bgCanvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Глубокий оптический фон лайтбокса
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, '#080c1c');
    grad.addColorStop(0.5, '#121834');
    grad.addColorStop(1, '#0b1024');
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);

    // Мягкая подсветка лайтбокса за мозаикой блоков
    const lightY = this.online ? h * 0.5 : h * 0.32;
    const rad = Math.max(w, h) * 0.58;
    const rg = g.createRadialGradient(w * 0.5, lightY, 10, w * 0.5, lightY, rad);
    rg.addColorStop(0, 'rgba(36, 85, 104, 0.34)');
    rg.addColorStop(0.55, 'rgba(26, 16, 56, 0.16)');
    rg.addColorStop(1, 'rgba(8, 12, 28, 0)');
    g.fillStyle = rg;
    g.fillRect(0, 0, w, h);

    // Мозаичная сетка оптического стола
    const startY = this.online ? 0 : 46;
    g.strokeStyle = 'rgba(160, 242, 219, 0.045)';
    g.lineWidth = 1;
    g.beginPath();
    for (let x = 0; x <= w; x += 40) { g.moveTo(x, startY); g.lineTo(x, h); }
    for (let y = startY; y <= h; y += 40) { g.moveTo(0, y); g.lineTo(w, y); }
    g.stroke();

    // Чёткие направляющие границы отскока
    g.fillStyle = 'rgba(160, 242, 219, 0.22)';
    g.fillRect(0, startY, 2, h - startY);
    g.fillRect(w - 2, startY, 2, h - startY);
    if (!this.online) {
      g.fillStyle = 'rgba(235, 242, 234, 0.26)';
      g.fillRect(0, 44, w, 2);
      g.fillStyle = 'rgba(160, 242, 219, 0.1)';
      g.fillRect(0, 46, w, 3);
    }
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    this.ensureBg(ctx);

    r.camera();
    if (this.bgCanvas) g.drawImage(this.bgCanvas, 0, 0, w, h);
    if (this.online) g.scale(w / COURT_W, h / COURT_H);
    const { margin, bw, py, py2, topY } = this.geo(ctx);

    // Огранённые стеклянные блоки мозаики
    for (const k of this.bricks) {
      if (k.hp <= 0) continue;
      const x = margin + k.c * bw + 2;
      const bwid = bw - 4, bh = NeonBlocks.BRICK_H;
      const hostY = topY + k.r * (bh + 4);
      const y = this.role === 'guest' ? this.viewY(hostY + bh) : hostY;
      const color = HP_COLORS[(k.hp - 1) % HP_COLORS.length];
      const flash = k.hit > 0;

      // Тень под стеклом для глубины над лайтбоксом
      g.fillStyle = 'rgba(4, 6, 16, 0.5)';
      g.fillRect(x + 1.5, y + 2.5, bwid, bh);

      // Основная стеклянная плитка
      r.roundRect(x, y, bwid, bh, 3.5, flash ? '#ffffff' : color);

      if (!flash) {
        // Верхняя и левая световые фаски
        g.fillStyle = 'rgba(255, 255, 255, 0.34)';
        g.beginPath();
        g.moveTo(x + 2, y + 1);
        g.lineTo(x + bwid - 2, y + 1);
        g.lineTo(x + bwid - 5, y + 5.5);
        g.lineTo(x + 5, y + 5.5);
        g.closePath();
        g.fill();

        // Нижняя глубокая грань стекла
        g.fillStyle = 'rgba(6, 10, 26, 0.34)';
        g.beginPath();
        g.moveTo(x + 5, y + bh - 5);
        g.lineTo(x + bwid - 5, y + bh - 5);
        g.lineTo(x + bwid - 2, y + bh - 1);
        g.lineTo(x + 2, y + bh - 1);
        g.closePath();
        g.fill();

        // Тонкая диагональная грань блика
        g.strokeStyle = 'rgba(255, 255, 255, 0.28)';
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(x + 6, y + bh - 4);
        g.lineTo(x + 14, y + 4);
        g.stroke();
      } else {
        r.glow(x + bwid / 2, y + bh / 2, bwid * 0.8, '#ffffff', 0.35);
      }

      // Чёткая окантовка плитки
      r.roundRect(x + 0.5, y + 0.5, bwid - 1, bh - 1, 3.5, 'rgba(255, 255, 255, 0.32)', true);

      if (k.max > 1) {
        for (let i = 0; i < k.hp; i++) {
          const px = x + bwid / 2 + (i - (k.hp - 1) / 2) * 7.5;
          const pyc = y + bh / 2 + 0.5;
          r.circle(px, pyc, 2.3, 'rgba(8, 12, 28, 0.78)');
          r.circle(px, pyc, 1.3, PALETTE.vellum);
        }
      }
    }

    // Бонусы — огранённые капсулы
    for (const dr of this.drops) {
      const info = DROP_INFO[dr.kind];
      r.glow(dr.x, dr.y, 24, info.color, 0.42);
      r.roundRect(dr.x - 15, dr.y - 9, 30, 18, 9, 'rgba(12, 18, 38, 0.9)');
      r.roundRect(dr.x - 12, dr.y - 7, 24, 5, 2.5, 'rgba(255, 255, 255, 0.16)');
      r.roundRect(dr.x - 15, dr.y - 9, 30, 18, 9, info.color, true);
      r.text(info.label, dr.x, dr.y + 0.5, 11, info.color, 'center', 800);
    }

    // Импульсы отскока на границах и ракетках
    for (const imp of this.impacts) {
      const k = imp.t / 0.22;
      g.globalAlpha = k * 0.85;
      r.ring(imp.x, imp.y, 4 + (1 - k) * 18, imp.color, 1.8);
    }
    g.globalAlpha = 1;

    r.drawParticles();

    // верхняя ракетка (только в дуэли)
    const half = this.paddleW / 2;
    if (this.online) {
      const rx = this.rivalX, rw = this.rivalPaddleW, rh = rw / 2;
      const color = this.rivalWideT > 0 ? '#5ad2ff' : PALETTE.gold;
      r.glow(rx, py2 + 5, rh * 1.2, color, 0.35);
      r.roundRect(rx - rh, py2 + 2, rw, NeonBlocks.PADDLE_H, 5, 'rgba(4,6,16,0.5)');
      r.roundRect(rx - rh, py2, rw, NeonBlocks.PADDLE_H, 5, color);
      r.roundRect(rx - rh + 4, py2 + 2, rw - 8, 3, 1.5, 'rgba(255,255,255,0.82)');
      if (this.rivalCharge) r.roundRect(rx - rh + 6, py2 + 4, rw - 12, 3, 1.5, '#ff5a36');
    }

    // нижняя ракетка (игрок 1) — оптическая призма
    const px = this.paddle.x;
    const wide = this.wideT > 0;
    const accent = wide ? '#5ad2ff' : '#ff7ab8';
    r.glow(px, py + 5, half * 1.25, accent, 0.35);
    r.roundRect(px - half, py + 2.5, this.paddleW, NeonBlocks.PADDLE_H, 5, 'rgba(4, 6, 16, 0.55)');
    r.roundRect(px - half, py, this.paddleW, NeonBlocks.PADDLE_H, 5, wide ? '#5ad2ff' : PALETTE.vellum);
    r.roundRect(px - half + 3, py + 1.5, this.paddleW - 6, 2.5, 1.2, 'rgba(255, 255, 255, 0.85)');
    r.roundRect(px - half + 4, py + 5.5, this.paddleW - 8, 3, 1.5, accent);
    // Встроенный индикатор заряда огня прямо в ракетке
    if (this.holdCharge > 0.05) {
      const ch = clamp(this.holdCharge / 1.2, 0, 1);
      r.roundRect(px - half + 6, py + 3.5, (this.paddleW - 12) * ch, 3, 1.5, ch >= 1 ? PALETTE.gold : '#4ae8ff');
    }
    if (wide && this.wideT < 3 && Math.sin(this.t * 20) > 0) {
      r.roundRect(px - half, py, this.paddleW, NeonBlocks.PADDLE_H, 5, '#ff7ab8', true);
    }

    // шары
    for (const b of this.balls) {
      const x = b.px + (b.x - b.px) * alpha, y = b.py + (b.y - b.py) * alpha;
      const bRad = NeonBlocks.BALL_R + (b.fire || 0) * 1.8;
      const fireCol = this.fireColor(b.owner);
      const rimCol = b.fire > 0 ? fireCol : (this.slowT > 0 ? '#7dffb0' : '#ff7ab8');

      if (!b.stuck) {
        const sp = Math.hypot(b.vx, b.vy) || 1;
        for (let i = 1; i <= (b.fire > 0 ? 6 : 4); i++) {
          g.globalAlpha = 0.28 - i * 0.04;
          r.circle(x - (b.vx / sp) * i * 6.5, y - (b.vy / sp) * i * 6.5, Math.max(1.2, bRad - i * 0.85), rimCol);
        }
        g.globalAlpha = 1;
      }
      r.glow(x, y, 20 + (b.fire || 0) * 11, rimCol, 0.68);
      r.circle(x, y, bRad, '#ffffff');
      r.ring(x, y, bRad + 0.5, rimCol, b.fire > 0 ? 2 : 1.4);
      r.circle(x - bRad * 0.3, y - bRad * 0.3, Math.max(1.2, bRad * 0.25), PALETTE.vellum);
    }

    r.drawPopups();
    r.restore();

    // ---- HUD -----------------------------------------------------------------
    r.ui();
    r.vignette(0.35);
    r.label(`${Math.floor(this.score)}`, 18, 24, 24, '#ffffff', 'left', 800);
    r.label(`${this.level}`, w / 2, 24, 15, '#ffb3d6', 'center');
    r.ring(w / 2, 23.5, 13, 'rgba(255,179,214,0.6)', 1.5);
    if (this.combo >= (this.online ? 2 : 3)) {
      r.juice(t("комбо ×{0}", { 0: (this.combo) }), w / 2, h * 0.52, 16, '#ff7ab8', clamp(this.combo / 14, 0, 1));
    }

    if (this.online) {
      // Keep the rival's lives clear of Shell's pause and score badge.
      const rivalHudX = w / 4;
      r.label(t('СОПЕРНИК'), rivalHudX, 14, 10, PALETTE.gold, 'center', 800);
      for (let i = 0; i < this.rivalLives; i++) {
        r.label('♥', rivalHudX + (i - (this.rivalLives - 1) / 2) * 16, 28, 14, PALETTE.gold, 'center');
      }

      // Жизни игрока 1 (снизу слева)
      r.label(t('ВЫ'), 18, h - 28, 10, '#ff7ab8', 'left', 800);
      for (let i = 0; i < this.lives; i++) r.label('♥', 18 + i * 16, h - 14, 14, '#ff7ab8', 'left');

      // Индикатор накопления заряда огненного шара
      if (this.holdCharge > 0.05) {
        const chargeRatio = clamp(this.holdCharge / 1.2, 0, 1);
        r.bar(w / 2 - 50, h * 0.72, 100, 6, chargeRatio, chargeRatio >= 1 ? '#ffcc00' : '#4ae8ff');
        r.label(t('🔥 ЗАРЯДКА ОГНЯ'), w / 2, h * 0.72 - 10, 11, '#4ae8ff', 'center', 800);
      }
    } else {
      // Одиночный HUD: жизни справа вверху
      for (let i = 0; i < this.lives; i++) r.label('♥', w - 76 - i * 17, 24, 15, '#ff7ab8', 'right');
    }

    const serve = this.balls[0];
    if (serve?.stuck && serve.owner === this.localSide && this.clearT <= 0 && !this.over) {
      g.globalAlpha = 0.6 + Math.sin(this.t * 5) * 0.4;
      drawGesture(r, 'press', w / 2, h * 0.6, 44, '#ff7ab8', this.t);
      g.globalAlpha = 1;
    }
    if (this.note) {
      g.globalAlpha = clamp(this.note.t * 2.5, 0, 1);
      r.label(this.note.text, w / 2, h * 0.5, 18, this.note.color, 'center', 800);
      g.globalAlpha = 1;
    }
    r.restore();
    this.shell.render(ctx);
  }
}
