import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { Scene, SceneContext, owns } from '../core/Engine';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { clamp, damp, makeRng, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

const N = 1, E = 2, S = 4, W = 8;
const DX = [0, 1, 0, -1], DY = [-1, 0, 1, 0];
const BIT = [N, E, S, W], OPP = [S, W, N, E];

interface Star { c: number; r: number; taken: boolean; }
interface Hole { x: number; y: number; }
/** Ворота: отрезок стены, который то закрыт, то открыт. */
interface Gate { x0: number; y0: number; x1: number; y1: number; phase: number; period: number; }
interface CoopButton { id: 'A' | 'B'; c: number; r: number; pressed: boolean; color: string; }
interface LaserGate { id: 'A' | 'B'; x0: number; y0: number; x1: number; y1: number; color: string; }

type Pilot = 1 | 2;
type Motion = 'roll' | 'fall' | 'win';
type Pose = [x: number, y: number, vx: number, vy: number]; // Position normalized to board dimensions; velocity in cells/s.
// Motion is 0 when rolling, 1 + elapsed when falling, and -(1 + elapsed) when winning.
type BoardTick = [seed: number, clock: number, plates: number, bridge: number, p1Motion: number, p2Motion: number];
type MazeEvent = 'star' | 'fall' | 'win' | 'bridge';
class Marble {
  x = 0.5; y = 0.5; vx = 0; vy = 0;
  px = 0.5; py = 0.5;
  tx = 0.5; ty = 0.5;
  motion: Motion = 'roll';
  elapsed = 0;
  fallX = 0; fallY = 0;
}
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPose = (v: unknown): v is Pose => Array.isArray(v) && v.length === 4 && v.every(finite)
  && v[0] >= 0 && v[0] <= 1 && v[1] >= 0 && v[1] <= 1 && Math.abs(v[2]) <= 20 && Math.abs(v[3]) <= 20;
const isBoardTick = (v: unknown): v is BoardTick => Array.isArray(v) && v.length === 6 && v.every(finite);
const milli = (v: number) => Math.round(v * 1000) / 1000;

/**
 * MARBLE MAZE — шарик в лабиринте, который «наклоняют» пером.
 *
 * Управление:
 *   движение пера   — наклоняет доску, и наклон ОСТАЁТСЯ там, куда его поставили
 *   кнопка стилуса  — тормоз; пока она зажата, доска возвращается в горизонт
 *
 * Доска наклоняется каналом дельт, а не каналом наклона: тот сам утекает
 * к нулю, и чтобы шарик катился дальше, руку приходилось выворачивать всё
 * сильнее. Теперь повернул перо — доска наклонилась и так стоит.
 *
 * Лабиринт целиком помещается на экран и растёт от уровня к уровню.
 * Вся физика считается в «клетках», а не в пикселях: поворот экрана или
 * другой размер окна не меняют ни скорость шарика, ни сложность.
 */
export class MarbleMaze implements Scene {
  name = 'maze';

  private rng = makeRng(1);
  private cols = 7; private rows = 4;
  /** Отрезки стен в клеточных координатах: x0,y0,x1,y1 подряд. */
  private segs: number[] = [];
  private stars: Star[] = [];
  private holes: Hole[] = [];
  private gates: Gate[] = [];
  private buttons: CoopButton[] = [];
  private laserGates: LaserGate[] = [];
  /** Клетки с грязью: шарик в них вязнет. Индексы клеток. */
  private mud: number[] = [];
  /** Стены + закрытые сейчас ворота — то, обо что бьётся шарик в этом кадре. */
  private solid: number[] = [];
  /** Яму можно объехать, прижавшись к стене: падает только шарик у центра. */
  private static readonly HOLE_FALL = 0.13;

  private p1 = new Marble();
  private p2 = new Marble();
  private bridgedHole = -1;
  private duelSeed = 0;
  private guestInput = { lx: 0, ly: 0, br: false, at: -Infinity };
  private ownInput = { lx: 0, ly: 0, br: false };
  private hostClock = -Infinity;
  private eventSeq = 0;
  private lastEvent = 0;
  private snapshot: { p1: Pose; p2: Pose; lv: number; tm: number; sc: number; st: number[]; bt: BoardTick } = {
    p1: [0, 0, 0, 0], p2: [0, 0, 0, 0], lv: 1, tm: 0, sc: 0,
    st: [0], // Cumulative star count, followed by the indices taken on this level.
    bt: [0, 0, 0, -1, 0, 0],
  };
  private rollX = 0; private rollY = 0;
  private trail: number[] = [];

  private level = 1;
  private score = 0;
  private timeLeft = 45;
  private starsTaken = 0;
  private over = false;
  private overT = 0;
  private t = 0;
  private bumpCd = 0;

  private static readonly SIZES = [[7, 4], [9, 5], [11, 6], [13, 7], [15, 8]];
  private static readonly ACCEL = 10;      // клеток/с² при полном наклоне
  private static readonly MAX_SPEED = 6.5; // клеток/с
  private static readonly BALL = 0.24;     // радиус шарика, в клетках
  private static readonly WALL = 0.06;     // полутолщина стены
  private static readonly FALL_S = 0.6;
  private static readonly WIN_S = 0.9;

  private shell = new Shell('maze', () => this.restart(), () => { this.over = false; this.overT = 0; this.timeLeft = 25; });
  private boardCache: HTMLCanvasElement | null = null;
  private boardKey = '';
  private holeSprite: HTMLCanvasElement | null = null;
  private holeSpriteSize = 0;
  private marbleShade: HTMLCanvasElement | null = null;
  private ctxRef: SceneContext | null = null;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
    if (duel.connected) duel.on(this.onDuelMessage);
  }

  exit() {
    duel.off(this.onDuelMessage);
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 5);
    this.duelSeed = duel.connected ? duel.seed : 0;
    if (duel.connected) this.t = 0;
    this.hostClock = this.guestInput.at = -Infinity;
    this.eventSeq = this.lastEvent = 0;
    this.level = 1; this.score = 0; this.starsTaken = 0;
    this.timeLeft = owns(ctx.save, 'maze_time') ? 55 : 45;
    this.over = false; this.overT = 0;
    this.buildLevel();
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private idx(c: number, r: number) { return r * this.cols + c; }

  private buildLevel() {
    const size = MarbleMaze.SIZES[Math.min(this.level - 1, MarbleMaze.SIZES.length - 1)];
    const cols = this.cols = size[0], rows = this.rows = size[1];
    const walls = new Uint8Array(cols * rows).fill(N | E | S | W);
    // Each co-op level derives from the shared seed, even if the guest skips a snapshot.
    const paired = duel.connected;
    const rng = paired ? makeRng(this.duelSeed ^ Math.imul(this.level, 0x9e3779b9)) : this.rng;
    const btnAc = clamp(Math.floor(cols * 0.35), 1, cols - 2);
    const btnBc = clamp(Math.floor(cols * 0.65), 1, cols - 2);
    this.boardKey = '';

    // Обход в глубину с явным стеком: классический «идеальный» лабиринт.
    const seen = new Uint8Array(cols * rows);
    const stack: number[] = [0];
    seen[0] = 1;
    while (stack.length) {
      const cur = stack[stack.length - 1];
      const c = cur % cols, r = (cur - c) / cols;
      const opts: number[] = [];
      for (let d = 0; d < 4; d++) {
        const nc = c + DX[d], nr = r + DY[d];
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows || seen[this.idx(nc, nr)]) continue;
        opts.push(d);
      }
      if (!opts.length) { stack.pop(); continue; }
      const d = opts[Math.floor(rng() * opts.length)];
      const ni = this.idx(c + DX[d], r + DY[d]);
      walls[cur] &= ~BIT[d];
      walls[ni] &= ~OPP[d];
      seen[ni] = 1;
      stack.push(ni);
    }
    // Немного петель: в идеальном лабиринте одна ошибка стоит слишком дорого.
    const extra = Math.floor(cols * rows * 0.08);
    for (let k = 0; k < extra; k++) {
      const c = Math.floor(rng() * (cols - 1)), r = Math.floor(rng() * (rows - 1));
      const d = rng() < 0.5 ? 1 : 2;
      walls[this.idx(c, r)] &= ~BIT[d];
      walls[this.idx(c + DX[d], r + DY[d])] &= ~OPP[d];
    }

    // Отрезки стен: северная и западная у каждой клетки + внешняя рамка.
    const segs: number[] = [];
    this.segs = segs;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const w = walls[this.idx(c, r)];
        if (w & N) segs.push(c, r, c + 1, r);
        if (w & W) segs.push(c, r, c, r + 1);
        if (c === cols - 1) segs.push(c + 1, r, c + 1, r + 1);
        if (r === rows - 1) segs.push(c, r + 1, c + 1, r + 1);
      }
    }

    // Кратчайший путь старт → выход (поиск в ширину): на нём ям не будет.
    const prev = new Int32Array(cols * rows).fill(-1);
    const queue = [0];
    prev[0] = 0;
    for (let q = 0; q < queue.length; q++) {
      const cur = queue[q];
      const c = cur % cols, r = (cur - c) / cols;
      for (let d = 0; d < 4; d++) {
        if (walls[cur] & BIT[d]) continue;
        const ni = this.idx(c + DX[d], r + DY[d]);
        if (prev[ni] >= 0) continue;
        prev[ni] = cur;
        queue.push(ni);
      }
    }
    const onPath = new Uint8Array(cols * rows);
    for (let cur = cols * rows - 1; cur !== 0; cur = prev[cur]) onPath[cur] = 1;
    onPath[0] = 1;

    // Звёзды и ямы — только в стороне от главного пути.
    const free: number[] = [];
    for (let i = 0; i < cols * rows; i++) {
      if (onPath[i]) continue;
      // P2's spawn and the pressure plates must not double as holes.
      if (paired && (i === this.idx(0, rows - 1) || i === btnAc || i === this.idx(btnBc, rows - 1))) continue;
      free.push(i);
    }
    for (let i = free.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = free[i]; free[i] = free[j]; free[j] = tmp;
    }
    this.stars = [];
    this.holes = [];
    const starCount = Math.min(free.length, 2 + this.level);
    for (let k = 0; k < starCount; k++) {
      const i = free[k];
      this.stars.push({ c: i % cols, r: Math.floor(i / cols), taken: false });
    }
    const holeCount = Math.min(free.length - starCount, this.level < 2 ? 0 : this.level + 1);
    for (let k = 0; k < holeCount; k++) {
      const i = free[starCount + k];
      this.holes.push({ x: (i % cols) + 0.5, y: Math.floor(i / cols) + 0.5 });
    }

    // Ворота — со второго уровня: закрывают открытые проходы по таймеру.
    this.gates = [];
    const gateCount = this.level < 2 ? 0 : Math.min(this.level, 5);
    for (let tries = 0; tries < 60 && this.gates.length < gateCount; tries++) {
      const c = Math.floor(rng() * cols), r = Math.floor(rng() * rows);
      if (c + r < 2 || (c >= cols - 2 && r >= rows - 2)) continue; // не у старта и не у выхода
      const w = walls[this.idx(c, r)];
      const east = !(w & E) && c < cols - 1, south = !(w & S) && r < rows - 1;
      if (!east && !south) continue;
      const g: Gate = (east && (!south || rng() < 0.5))
        ? { x0: c + 1, y0: r, x1: c + 1, y1: r + 1, phase: rng() * 4, period: 3.6 + rng() * 1.6 }
        : { x0: c, y0: r + 1, x1: c + 1, y1: r + 1, phase: rng() * 4, period: 3.6 + rng() * 1.6 };
      if (this.gates.some(o => o.x0 === g.x0 && o.y0 === g.y0 && o.x1 === g.x1)) continue;
      this.gates.push(g);
    }
    // Грязь — с третьего уровня, в случайных клетках.
    this.mud = [];
    const mudCount = this.level < 3 ? 0 : Math.min(this.level - 1, 5);
    for (let tries = 0; tries < 40 && this.mud.length < mudCount; tries++) {
      const i = Math.floor(rng() * cols * rows);
      if (i === 0 || i === cols * rows - 1 || this.mud.includes(i)) continue;
      this.mud.push(i);
    }

    // Кооперативные кнопки и двери (только в мультиплеере)
    this.buttons = [];
    this.laserGates = [];
    if (paired) {
      const a: CoopButton = { id: 'A', c: btnAc, r: 0, pressed: false, color: '#5ad2ff' };
      const b: CoopButton = { id: 'B', c: btnBc, r: rows - 1, pressed: false, color: PALETTE.gold };
      this.buttons.push(a, b);
      this.addLaserGate(a, btnAc + 1, rows - 0.5);
      this.addLaserGate(b, btnBc - 1, 0.5);
    }

    this.bridgedHole = -1;
    this.resetMarble(this.p1);
    this.resetMarble(this.p2);
    this.leverX = this.leverY = 0;
    this.guestInput.at = -Infinity;
  }

  private addLaserGate(btn: CoopButton, x: number, y: number) {
    // Replace an interior wall with an optional shortcut: it cannot cut off either plate or the exit.
    let best = -1, distance = Infinity;
    const segs = this.segs;
    for (let i = 0; i < segs.length; i += 4) {
      const x0 = segs[i], y0 = segs[i + 1], x1 = segs[i + 2], y1 = segs[i + 3];
      if (x0 === x1 ? x0 === 0 || x0 === this.cols : y0 === 0 || y0 === this.rows) continue;
      const d = Math.hypot((x0 + x1) / 2 - x, (y0 + y1) / 2 - y);
      if (d < distance) { best = i; distance = d; }
    }
    if (best < 0) return;
    const [x0, y0, x1, y1] = segs.splice(best, 4);
    this.laserGates.push({ id: btn.id, x0, y0, x1, y1, color: btn.color });
  }

  /** Наклон доски [-1;1] по осям — его набирают движением пера. */
  private leverX = 0; private leverY = 0;
  /** Сколько движения пера (в долях экрана) даёт полный наклон. */
  private static readonly LEVER_GAIN = 4.5;

  private gatePhase(gt: Gate) {
    const clock = duel.connected && !duel.isHost ? Math.max(0, this.hostClock) : this.t;
    return ((clock + gt.phase) % gt.period) / gt.period;
  }

  private resetMarble(ball: Marble) {
    ball.x = ball.px = ball.tx = 0.5;
    ball.y = ball.py = ball.ty = ball === this.p1 ? 0.5 : this.rows - 0.5;
    ball.vx = ball.vy = 0;
    ball.motion = 'roll';
    ball.elapsed = 0;
    if (ball === this.p1) this.trail.length = 0;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) return;
    this.t += dt;
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    const paired = duel.connected;
    const guest = paired && !duel.isHost;

    if (this.over) {
      if (paired && !guest) this.sendBoard();
      this.overT += dt;
      if (this.overT > 0.9) {
        this.shell.finish(ctx, {
          title: t('ВРЕМЯ ВЫШЛО'), score: this.score,
          note: t("уровень {0} · звёзд {1}", { 0: (this.level), 1: (this.starsTaken) }),
        });
      }
      return;
    }

    const { p1, p2 } = this;
    p1.px = p1.x; p1.py = p1.y;
    p2.px = p2.x; p2.py = p2.y;
    if (guest) {
      if (p2.motion === 'roll' && p1.motion !== 'win') this.readLever(ctx, dt);
      else { ctx.input.consumeDelta(); this.leverX = this.leverY = 0; }
      const input = this.ownInput;
      input.lx = milli(this.leverX); input.ly = milli(this.leverY); input.br = ctx.pen.button;
      duel.sendState(input, 45);
      // The guest smooths snapshots but never predicts collisions, scores, or gates.
      p1.x = damp(p1.x, p1.tx, 0.032, dt); p1.y = damp(p1.y, p1.ty, 0.032, dt);
      p2.x = damp(p2.x, p2.tx, 0.032, dt); p2.y = damp(p2.y, p2.ty, 0.032, dt);
      if (p1.motion === 'roll' && p2.motion !== 'win') this.recordRoll(dt);
      return;
    }

    this.simulate(ctx, dt, paired);
    if (paired) this.sendBoard();
  }

  private readLever(ctx: SceneContext, dt: number) {
    const d = ctx.input.consumeDelta();
    this.leverX += d.dx * MarbleMaze.LEVER_GAIN;
    this.leverY += d.dy * MarbleMaze.LEVER_GAIN;
    const m = Math.hypot(this.leverX, this.leverY);
    if (m > 1) { this.leverX /= m; this.leverY /= m; }
    if (ctx.pen.button) {
      const k = Math.exp(-9 * dt);
      this.leverX *= k; this.leverY *= k;
    }
  }

  private simulate(ctx: SceneContext, dt: number, paired: boolean) {
    const { p1, p2 } = this;
    this.bumpCd -= dt;
    const winner = p1.motion === 'win' ? p1 : paired && p2.motion === 'win' ? p2 : null;
    if (winner) {
      ctx.input.consumeDelta();
      winner.elapsed += dt;
      winner.x = damp(winner.x, this.cols - 0.5, 0.06, dt);
      winner.y = damp(winner.y, this.rows - 0.5, 0.06, dt);
      if (winner.elapsed > MarbleMaze.WIN_S) {
        this.level++;
        this.timeLeft = Math.min(this.timeLeft + 18 + this.level * 3, 99);
        this.buildLevel();
      }
      return;
    }

    const rolling1 = this.advanceFall(p1, dt);
    const rolling2 = paired && this.advanceFall(p2, dt);
    if (!rolling1) {
      ctx.input.consumeDelta();
      if (!paired) return;
    }
    const before = this.timeLeft;
    this.timeLeft = Math.max(0, before - dt);
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) ctx.audio.beep(false);
    if (this.timeLeft === 0) { this.over = true; ctx.audio.fail(); return; }

    this.prepareWalls(ctx, paired, rolling1, rolling2);
    if (rolling1) {
      this.readLever(ctx, dt);
      this.accelerate(p1, this.leverX, this.leverY, ctx.pen.button, dt);
    }
    if (rolling2) {
      const { lx, ly, br, at } = this.guestInput;
      const fresh = performance.now() - at < 300;
      this.accelerate(p2, fresh ? lx : 0, fresh ? ly : 0, fresh && br, dt);
    }

    // Both marbles advance together over two substeps so they cannot pass through one another.
    for (let step = 0; step < 2; step++) {
      if (rolling1) {
        p1.x += p1.vx * dt * 0.5; p1.y += p1.vy * dt * 0.5;
        this.resolveWalls(ctx, p1);
      }
      if (rolling2) {
        p2.x += p2.vx * dt * 0.5; p2.y += p2.vy * dt * 0.5;
        this.resolveWalls(ctx, p2);
        if (rolling1) this.collideMarbles(ctx);
      }
    }
    if (rolling1) this.recordRoll(dt);

    const reach = owns(ctx.save, 'maze_magnet') ? 1.15 : 0.42;
    for (let i = 0; i < this.stars.length; i++) {
      const s = this.stars[i];
      if (s.taken) continue;
      const x = s.c + 0.5, y = s.r + 0.5;
      const by = rolling1 && Math.hypot(x - p1.x, y - p1.y) < reach ? 1
        : rolling2 && Math.hypot(x - p2.x, y - p2.y) < 0.42 ? 2 : 0;
      if (!by) continue;
      s.taken = true;
      this.starsTaken++;
      this.score += 100;
      this.announce(ctx, 'star', by, i);
    }
    if (rolling1) this.checkHoles(ctx, p1, 1);
    if (rolling2) this.checkHoles(ctx, p2, 2);

    const ex = this.cols - 0.5, ey = this.rows - 0.5;
    const by = rolling1 && p1.motion === 'roll' && Math.hypot(ex - p1.x, ey - p1.y) < 0.33 ? 1
      : rolling2 && p2.motion === 'roll' && Math.hypot(ex - p2.x, ey - p2.y) < 0.33 ? 2 : 0;
    if (!by) return;
    const ball = by === 1 ? p1 : p2;
    ball.motion = 'win';
    ball.elapsed = 0;
    ball.vx = ball.vy = 0;
    const gain = 300 * this.level + Math.floor(this.timeLeft) * 10;
    this.score += gain;
    this.announce(ctx, 'win', by, -1, gain);
  }

  private advanceFall(ball: Marble, dt: number) {
    if (ball.motion !== 'fall') return true;
    ball.elapsed += dt;
    ball.x = damp(ball.x, ball.fallX, 0.05, dt);
    ball.y = damp(ball.y, ball.fallY, 0.05, dt);
    if (ball.elapsed > MarbleMaze.FALL_S) {
      this.resetMarble(ball);
      if (ball === this.p1) this.leverX = this.leverY = 0;
      else this.guestInput.at = -Infinity;
    }
    return false;
  }

  private prepareWalls(ctx: SceneContext, paired: boolean, rolling1: boolean, rolling2: boolean) {
    const { solid, p1, p2 } = this;
    solid.length = 0;
    for (let i = 0; i < this.segs.length; i++) solid.push(this.segs[i]);
    for (const gt of this.gates) {
      if (this.gatePhase(gt) < 0.55) solid.push(gt.x0, gt.y0, gt.x1, gt.y1);
    }
    if (!paired) return;

    for (const btn of this.buttons) {
      const x = btn.c + 0.5, y = btn.r + 0.5;
      const pressed = (rolling1 && Math.hypot(p1.x - x, p1.y - y) < 0.44)
        || (rolling2 && Math.hypot(p2.x - x, p2.y - y) < 0.44);
      if (pressed && !btn.pressed) this.plateFx(ctx, btn);
      btn.pressed = pressed;
    }
    for (const lg of this.laserGates) {
      if (!this.buttons.find(b => b.id === lg.id)?.pressed) solid.push(lg.x0, lg.y0, lg.x1, lg.y1);
    }
  }

  private plateFx(ctx: SceneContext, btn: CoopButton) {
    const { cs, ox, oy } = this.layout(ctx);
    ctx.audio.pickup();
    ctx.input.vibrate(14);
    ctx.r.popup(ox + (btn.c + 0.5) * cs, oy + (btn.r + 0.5) * cs - 16, t("ДВЕРЬ {0} ОТКРЫТА!", { 0: (btn.id) }), btn.color, 14);
  }

  private accelerate(ball: Marble, lx: number, ly: number, brake: boolean, dt: number) {
    const c = clamp(Math.floor(ball.x), 0, this.cols - 1), row = clamp(Math.floor(ball.y), 0, this.rows - 1);
    const inMud = this.mud.includes(this.idx(c, row));
    const drag = Math.exp(-(brake ? 7 : inMud ? 5.5 : 1.1) * dt);
    ball.vx = (ball.vx + lx * MarbleMaze.ACCEL * dt) * drag;
    ball.vy = (ball.vy + ly * MarbleMaze.ACCEL * dt) * drag;
    const sp = Math.hypot(ball.vx, ball.vy);
    if (sp > MarbleMaze.MAX_SPEED) {
      const k = MarbleMaze.MAX_SPEED / sp;
      ball.vx *= k; ball.vy *= k;
    }
  }

  private resolveWalls(ctx: SceneContext, ball: Marble) {
    const segs = this.solid;
    const radius = MarbleMaze.BALL + MarbleMaze.WALL;
    for (let i = 0; i < segs.length; i += 4) {
      const x0 = segs[i], y0 = segs[i + 1], x1 = segs[i + 2], y1 = segs[i + 3];
      if (Math.abs((x0 + x1) / 2 - ball.x) > 1.2 || Math.abs((y0 + y1) / 2 - ball.y) > 1.2) continue;
      const ex = x1 - x0, ey = y1 - y0;
      const t = clamp(((ball.x - x0) * ex + (ball.y - y0) * ey) / (ex * ex + ey * ey), 0, 1);
      const qx = x0 + ex * t, qy = y0 + ey * t;
      const dx = ball.x - qx, dy = ball.y - qy;
      const d = Math.hypot(dx, dy);
      if (d >= radius || d < 1e-6) continue;
      const nx = dx / d, ny = dy / d;
      ball.x = qx + nx * radius;
      ball.y = qy + ny * radius;
      const vn = ball.vx * nx + ball.vy * ny;
      if (vn >= 0) continue;
      ball.vx -= 1.35 * vn * nx;
      ball.vy -= 1.35 * vn * ny;
      if (ball === this.p1 && vn < -2.2 && this.bumpCd <= 0) {
        this.bumpCd = 0.12;
        ctx.audio.bounce(0.8 + Math.min(-vn, 6) * 0.08);
        ctx.input.vibrate(8);
      }
    }
    ball.x = clamp(ball.x, radius, this.cols - radius);
    ball.y = clamp(ball.y, radius, this.rows - radius);
  }

  private collideMarbles(ctx: SceneContext) {
    const { p1, p2 } = this;
    const dx = p1.x - p2.x, dy = p1.y - p2.y;
    const d = Math.hypot(dx, dy);
    const separation = MarbleMaze.BALL * 2;
    if (d >= separation) return;
    const nx = d > 1e-6 ? dx / d : 1, ny = d > 1e-6 ? dy / d : 0;
    const push = (separation - d) / 2;
    p1.x += nx * push; p1.y += ny * push;
    p2.x -= nx * push; p2.y -= ny * push;
    const approach = (p1.vx - p2.vx) * nx + (p1.vy - p2.vy) * ny;
    if (approach < 0) {
      const impulse = -0.75 * approach;
      p1.vx += nx * impulse; p1.vy += ny * impulse;
      p2.vx -= nx * impulse; p2.vy -= ny * impulse;
      if (approach < -1.4 && this.bumpCd <= 0) { this.bumpCd = 0.12; ctx.audio.thud(); }
    }
    this.resolveWalls(ctx, p1);
    this.resolveWalls(ctx, p2);
  }

  private recordRoll(dt: number) {
    const { x, y, vx, vy } = this.p1;
    this.rollX += vx * dt; this.rollY += vy * dt;
    this.trail.push(x, y);
    if (this.trail.length > 28) this.trail.splice(0, 2);
  }

  private checkHoles(ctx: SceneContext, ball: Marble, by: Pilot) {
    for (let i = 0; i < this.holes.length; i++) {
      const hole = this.holes[i];
      if (i === this.bridgedHole || Math.hypot(hole.x - ball.x, hole.y - ball.y) >= MarbleMaze.HOLE_FALL) continue;
      if (this.bridgedHole < 0 && owns(ctx.save, 'maze_bridge')) {
        this.bridgedHole = i;
        this.announce(ctx, 'bridge', by, i);
        continue;
      }
      ball.motion = 'fall';
      ball.elapsed = 0;
      ball.vx = ball.vy = 0;
      ball.fallX = hole.x; ball.fallY = hole.y;
      this.timeLeft = Math.max(1, this.timeLeft - 3);
      this.announce(ctx, 'fall', by, i);
      return;
    }
  }

  private announce(ctx: SceneContext, e: MazeEvent, by: Pilot, i: number, gain = 0) {
    this.playEvent(ctx, e, by, i, gain);
    if (duel.connected) duel.sendEvent({ e, by, i, gain, lv: this.level, seed: this.duelSeed, seq: ++this.eventSeq });
  }

  private playEvent(ctx: SceneContext, e: MazeEvent, by: Pilot, i: number, gain: number) {
    const { r, audio, input } = ctx;
    const { cs, ox, oy } = this.layout(ctx);
    const local = !duel.connected || by === (duel.isHost ? 1 : 2);
    if (e === 'star') {
      const s = this.stars[i];
      const x = ox + (s.c + 0.5) * cs, y = oy + (s.r + 0.5) * cs;
      ctx.save.coins++;
      audio.pickup();
      r.popup(x, y - 14, '+100', PALETTE.gold);
      r.burst(x, y, 14, 160, PALETTE.gold, 0.5);
      if (local) input.vibrate(12);
    } else if (e === 'win') {
      const x = ox + (this.cols - 0.5) * cs, y = oy + (this.rows - 0.5) * cs;
      ctx.save.coins += 3;
      audio.win();
      if (local) input.vibrate(30);
      r.popup(x, y - 24, `+${gain}`, '#7dffb0', 18);
      r.burst(x, y, 40, 260, '#7dffb0', 0.8);
      r.flash('#7dffb0', 0.15);
    } else {
      const hole = this.holes[i];
      const x = ox + hole.x * cs, y = oy + hole.y * cs;
      if (e === 'bridge') {
        r.popup(x, y - 16, t('мостик'), '#c9a36b');
        audio.pickup();
      } else {
        audio.thud();
        if (local) input.vibrate(40);
        r.popup(x, y - 16, t('−3 с'), '#ff8080');
      }
    }
  }

  private sendBoard() {
    const packet = this.snapshot;
    const { bt, st } = packet;
    packet.lv = this.level;
    packet.tm = milli(this.timeLeft);
    packet.sc = this.score;
    st.length = 1;
    st[0] = this.starsTaken;
    for (let i = 0; i < this.stars.length; i++) if (this.stars[i].taken) st.push(i);
    bt[0] = this.duelSeed;
    bt[1] = milli(this.t);
    bt[2] = 0;
    for (let i = 0; i < this.buttons.length; i++) if (this.buttons[i].pressed) bt[2] |= 1 << i;
    bt[3] = this.bridgedHole;
    for (let i = 0; i < 2; i++) {
      const ball = i === 0 ? this.p1 : this.p2;
      const pose = i === 0 ? packet.p1 : packet.p2;
      pose[0] = milli(ball.x / this.cols); pose[1] = milli(ball.y / this.rows);
      pose[2] = milli(ball.vx); pose[3] = milli(ball.vy);
      bt[4 + i] = ball.motion === 'roll' ? 0 : (ball.motion === 'fall' ? 1 : -1) * milli(1 + ball.elapsed);
    }
    duel.sendState(packet, 50);
  }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    if (!ctx || !duel.connected || m.game !== this.name || this.duelSeed !== duel.seed) return;
    if (duel.isHost) {
      const { lx, ly, br } = m;
      if (m.t !== 'state' || !finite(lx) || !finite(ly) || typeof br !== 'boolean' || Math.abs(lx) > 1 || Math.abs(ly) > 1) return;
      const mag = Math.max(1, Math.hypot(lx, ly));
      this.guestInput.lx = lx / mag;
      this.guestInput.ly = ly / mag;
      this.guestInput.br = br;
      this.guestInput.at = performance.now();
      return;
    }
    if (m.t === 'state') this.receiveBoard(ctx, m);
    if (m.t === 'evt') this.receiveEvent(ctx, m);
  };

  private receiveBoard(ctx: SceneContext, m: Record<string, unknown>) {
    const { p1, p2, lv, tm, sc, st, bt } = m;
    if (!isPose(p1) || !isPose(p2) || !isBoardTick(bt) || !finite(lv) || !Number.isSafeInteger(lv) || lv < this.level
      || !finite(tm) || tm < 0 || tm > 99 || !finite(sc) || !Number.isSafeInteger(sc) || sc < this.score
      || !Array.isArray(st) || st.length < 1 || st.length > 121
      || !st.every((i: unknown): i is number => finite(i) && Number.isSafeInteger(i) && i >= 0)) return;
    const [seed, clock, plates, bridge, motion1, motion2] = bt;
    if (seed !== this.duelSeed || clock < 0 || clock <= this.hostClock
      || !Number.isInteger(plates) || plates < 0 || plates > 3 || !Number.isInteger(bridge) || bridge < -1 || bridge >= 120
      || Math.min(motion1, motion2) < -(1 + MarbleMaze.WIN_S) || Math.max(motion1, motion2) > 1 + MarbleMaze.FALL_S
      || (motion1 !== 0 && Math.abs(motion1) < 1) || (motion2 !== 0 && Math.abs(motion2) < 1)) return;

    const snap = this.hostClock === -Infinity || lv !== this.level || tm === 0;
    if (lv > this.level) { this.level = lv; this.buildLevel(); }
    this.hostClock = clock;
    if (tm <= 5 && Math.ceil(tm) !== Math.ceil(this.timeLeft) && this.shell.phase === 'playing') ctx.audio.beep(false);
    this.timeLeft = tm;
    if (tm === 0 && !this.over) { this.over = true; ctx.audio.fail(); }
    this.score = sc;
    this.starsTaken = st[0];
    for (let i = 1; i < st.length; i++) {
      const star = this.stars[st[i]];
      if (star) star.taken = true;
    }
    if (bridge >= 0 && this.holes[bridge]) this.bridgedHole = bridge;
    for (let i = 0; i < this.buttons.length; i++) {
      const btn = this.buttons[i];
      const pressed = (plates & (1 << i)) !== 0;
      if (pressed && !btn.pressed) this.plateFx(ctx, btn);
      btn.pressed = pressed;
    }
    this.applyPose(this.p1, p1, motion1, snap);
    this.applyPose(this.p2, p2, motion2, snap);
  }

  private applyPose(ball: Marble, pose: Pose, phase: number, snap: boolean) {
    const motion = phase === 0 ? 'roll' : phase > 0 ? 'fall' : 'win';
    ball.tx = pose[0] * this.cols; ball.ty = pose[1] * this.rows;
    const respawn = ball.motion === 'fall' && motion === 'roll';
    if (snap || respawn || Math.hypot(ball.tx - ball.x, ball.ty - ball.y) > 1.25) {
      ball.x = ball.px = ball.tx; ball.y = ball.py = ball.ty;
      if (ball === this.p1) this.trail.length = 0;
    }
    if (ball === this.p2 && (respawn || motion !== 'roll')) this.leverX = this.leverY = 0;
    ball.vx = pose[2]; ball.vy = pose[3];
    ball.motion = motion;
    ball.elapsed = phase === 0 ? 0 : Math.abs(phase) - 1;
  }

  private receiveEvent(ctx: SceneContext, m: Record<string, unknown>) {
    const { e, by, i, gain, lv, seq } = m;
    if (m.seed !== this.duelSeed || !finite(lv) || !Number.isSafeInteger(lv) || lv < this.level
      || !finite(seq) || !Number.isSafeInteger(seq) || seq <= this.lastEvent || (by !== 1 && by !== 2)
      || !finite(i) || !Number.isInteger(i) || !finite(gain) || gain < 0
      || (e !== 'star' && e !== 'fall' && e !== 'win' && e !== 'bridge')) return;
    if (e === 'win' ? i !== -1 || gain <= 0 : i < 0 || i >= 120) return;
    if (lv > this.level) { this.level = lv; this.buildLevel(); }
    if (e === 'star') {
      const star = this.stars[i];
      if (!star) return;
      star.taken = true;
    } else if (e !== 'win') {
      if (!this.holes[i]) return;
      if (e === 'bridge') this.bridgedHole = i;
    }
    this.lastEvent = seq;
    this.playEvent(ctx, e, by, i, gain);
  }

  private marbleScale(ball: Marble) {
    if (ball.motion === 'fall') return clamp(1 - ball.elapsed / MarbleMaze.FALL_S, 0, 1);
    if (ball.motion === 'win') return clamp(1 - ball.elapsed / MarbleMaze.WIN_S, 0.1, 1);
    return 1;
  }

  private layout(ctx: SceneContext) {
    const top = 56, pad = 14;
    const cs = Math.min((ctx.w - pad * 2) / this.cols, (ctx.h - top - pad) / this.rows);
    return {
      cs,
      ox: (ctx.w - cs * this.cols) / 2,
      oy: top + (ctx.h - top - pad - cs * this.rows) / 2,
    };
  }

  private getMarbleShade(): HTMLCanvasElement {
    if (this.marbleShade) return this.marbleShade;
    const S = 96, c = S / 2;
    const cv = document.createElement('canvas');
    cv.width = cv.height = S;
    const g = cv.getContext('2d')!;
    // Limb darkening for spherical volume
    const limb = g.createRadialGradient(c * 0.82, c * 0.78, c * 0.15, c, c, c);
    limb.addColorStop(0, 'rgba(255,255,255,0.16)');
    limb.addColorStop(0.52, 'rgba(0,0,0,0)');
    limb.addColorStop(0.84, 'rgba(6,14,24,0.42)');
    limb.addColorStop(1, 'rgba(4,10,18,0.82)');
    g.fillStyle = limb;
    g.beginPath(); g.arc(c, c, c, 0, TAU); g.fill();
    // Glancing top-left specular crescent
    g.save();
    g.beginPath(); g.arc(c, c, c - 1, 0, TAU); g.clip();
    g.fillStyle = 'rgba(255,250,240,0.62)';
    g.beginPath();
    g.ellipse(c * 0.68, c * 0.62, c * 0.28, c * 0.14, -0.65, 0, TAU);
    g.fill();
    g.fillStyle = 'rgba(255,255,255,0.92)';
    g.beginPath();
    g.ellipse(c * 0.62, c * 0.56, c * 0.11, c * 0.055, -0.65, 0, TAU);
    g.fill();
    // Secondary glancing rim bounce light on lower-right
    g.strokeStyle = 'rgba(160,242,219,0.42)';
    g.lineWidth = 3.2;
    g.lineCap = 'round';
    g.beginPath();
    g.arc(c, c, c * 0.86, 0.25, 1.35);
    g.stroke();
    g.restore();
    this.marbleShade = cv;
    return cv;
  }

  private getHoleSprite(cs: number): HTMLCanvasElement {
    const sz = Math.max(16, Math.ceil(cs * 0.56));
    if (this.holeSprite && this.holeSpriteSize === sz) return this.holeSprite;
    const S = sz * 2;
    const cv = document.createElement('canvas');
    cv.width = cv.height = S;
    const g = cv.getContext('2d')!;
    g.scale(2, 2);
    const c = sz / 2;
    const rHole = cs * 0.19;
    // Hazard collar
    g.strokeStyle = 'rgba(255,140,105,0.45)';
    g.lineWidth = Math.max(1.2, cs * 0.025);
    g.beginPath(); g.arc(c, c, rHole + cs * 0.035, 0, TAU); g.stroke();
    // Concave bevel: top-left shadow, bottom-right catchlight
    g.strokeStyle = 'rgba(165,205,220,0.34)';
    g.lineWidth = Math.max(1.5, cs * 0.03);
    g.beginPath(); g.arc(c, c, rHole + 0.5, -0.2, Math.PI * 0.72); g.stroke();
    // Deep cavity gradient
    const grad = g.createRadialGradient(c, c + cs * 0.025, cs * 0.03, c, c, rHole);
    grad.addColorStop(0, '#020407');
    grad.addColorStop(0.68, '#081018');
    grad.addColorStop(0.92, '#13222d');
    grad.addColorStop(1, '#1e3545');
    g.fillStyle = grad;
    g.beginPath(); g.arc(c, c, rHole, 0, TAU); g.fill();
    // Inner depth ring
    g.strokeStyle = 'rgba(0,0,0,0.65)';
    g.lineWidth = Math.max(1, cs * 0.02);
    g.beginPath(); g.arc(c, c, rHole * 0.7, 0, TAU); g.stroke();
    this.holeSprite = cv;
    this.holeSpriteSize = sz;
    return cv;
  }

  private ensureBoardCache(ctx: SceneContext, cs: number, ox: number, oy: number) {
    const w = ctx.w, h = ctx.h;
    const key = `${this.level}:${this.cols}x${this.rows}:${Math.round(cs * 10)}:${Math.round(ox * 10)}:${Math.round(oy * 10)}:${Math.round(w)}x${Math.round(h)}:${this.segs.length}`;
    if (this.boardCache && this.boardKey === key) return this.boardCache;
    const scale = 2;
    const cv = this.boardCache ?? document.createElement('canvas');
    cv.width = Math.max(2, Math.ceil(w * scale));
    cv.height = Math.max(2, Math.ceil(h * scale));
    const g = cv.getContext('2d')!;
    g.setTransform(scale, 0, 0, scale, 0, 0);

    // 1. Optical print table backdrop
    const bg = g.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#0c1c28');
    bg.addColorStop(1, '#132b3c');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);

    // Subtle drafting grid on table
    g.strokeStyle = 'rgba(160,242,219,0.035)';
    g.lineWidth = 1;
    g.beginPath();
    const step = 36;
    for (let gx = (ox % step); gx < w; gx += step) { g.moveTo(gx, 0); g.lineTo(gx, h); }
    for (let gy = (oy % step); gy < h; gy += step) { g.moveTo(0, gy); g.lineTo(w, gy); }
    g.stroke();

    const bw = cs * this.cols, bh = cs * this.rows;
    const fx = ox - 12, fy = oy - 12, fw = bw + 24, fh = bh + 24, fr = 15;

    // 2. Machined outer board frame with bevel
    const frameGrad = g.createLinearGradient(fx, fy, fx + fw, fy + fh);
    frameGrad.addColorStop(0, '#4d372a');
    frameGrad.addColorStop(0.5, '#38271e');
    frameGrad.addColorStop(1, '#261a14');
    const roundPath = (x: number, y: number, rw: number, rh: number, rad: number) => {
      const rr = Math.min(rad, rw / 2, rh / 2);
      g.beginPath();
      g.moveTo(x + rr, y);
      g.arcTo(x + rw, y, x + rw, y + rh, rr);
      g.arcTo(x + rw, y + rh, x, y + rh, rr);
      g.arcTo(x, y + rh, x, y, rr);
      g.arcTo(x, y, x + rw, y, rr);
      g.closePath();
    };
    g.fillStyle = frameGrad;
    roundPath(fx, fy, fw, fh, fr);
    g.fill();

    // Outer bevel highlight (top-left) & dark chamfer (bottom-right)
    g.strokeStyle = 'rgba(235,242,234,0.22)';
    g.lineWidth = 1.5;
    roundPath(fx + 1, fy + 1, fw - 2, fh - 2, fr - 1);
    g.stroke();
    g.strokeStyle = 'rgba(0,0,0,0.45)';
    g.lineWidth = 2;
    roundPath(fx, fy, fw, fh, fr);
    g.stroke();

    // Corner brass/copper alignment screws
    for (const [sx, sy] of [
      [fx + 7, fy + 7], [fx + fw - 7, fy + 7],
      [fx + 7, fy + fh - 7], [fx + fw - 7, fy + fh - 7],
    ]) {
      g.fillStyle = '#1b120d';
      g.beginPath(); g.arc(sx, sy, 3.3, 0, TAU); g.fill();
      g.fillStyle = '#c88c5c';
      g.beginPath(); g.arc(sx, sy, 2.3, 0, TAU); g.fill();
      g.strokeStyle = '#3b2416';
      g.lineWidth = 0.9;
      g.beginPath(); g.moveTo(sx - 1.5, sy - 1); g.lineTo(sx + 1.5, sy + 1); g.stroke();
    }

    // 3. Recessed playing surface
    const floorGrad = g.createLinearGradient(ox, oy, ox + bw, oy + bh);
    floorGrad.addColorStop(0, '#182d3a');
    floorGrad.addColorStop(1, '#12232e');
    g.fillStyle = floorGrad;
    g.fillRect(ox, oy, bw, bh);

    // Alternating inlaid tiles for distinct cell & safe-path readability
    g.fillStyle = 'rgba(160,242,219,0.032)';
    for (let rr = 0; rr < this.rows; rr++) {
      for (let c = (rr % 2); c < this.cols; c += 2) {
        g.fillRect(ox + c * cs, oy + rr * cs, cs, cs);
      }
    }

    // Subtle milled tile seams & center registration dots
    g.strokeStyle = 'rgba(235,242,234,0.045)';
    g.lineWidth = 1;
    g.beginPath();
    for (let c = 1; c < this.cols; c++) { g.moveTo(ox + c * cs, oy); g.lineTo(ox + c * cs, oy + bh); }
    for (let rr = 1; rr < this.rows; rr++) { g.moveTo(ox, oy + rr * cs); g.lineTo(ox + bw, oy + rr * cs); }
    g.stroke();

    g.fillStyle = 'rgba(160,242,219,0.07)';
    for (let rr = 0; rr < this.rows; rr++) {
      for (let c = 0; c < this.cols; c++) {
        g.fillRect(ox + (c + 0.5) * cs - 1, oy + (rr + 0.5) * cs - 1, 2, 2);
      }
    }

    // Inner recessed lip shadow (top & left walls cast shadow onto recessed floor)
    g.fillStyle = 'rgba(0,0,0,0.38)';
    g.fillRect(ox, oy, bw, 4);
    g.fillRect(ox, oy, 4, bh);
    g.strokeStyle = 'rgba(255,174,115,0.22)';
    g.lineWidth = 1;
    g.strokeRect(ox - 0.5, oy - 0.5, bw + 1, bh + 1);

    // Start pad reticle
    {
      const sx = ox + cs * 0.5, sy = oy + cs * 0.5;
      g.strokeStyle = 'rgba(160,242,219,0.28)';
      g.lineWidth = 1.6;
      g.beginPath(); g.arc(sx, sy, cs * 0.32, 0, TAU); g.stroke();
      g.strokeStyle = 'rgba(255,174,115,0.32)';
      g.lineWidth = 1.2;
      g.beginPath(); g.arc(sx, sy, cs * 0.2, 0, TAU); g.stroke();
    }

    // 4. Walls with multi-pass bevel & relief
    const segs = this.segs;
    const lw = cs * MarbleMaze.WALL * 2;
    g.lineCap = 'round';
    for (const [dx, dy, color, width] of [
      [2.8, 4.2, 'rgba(0,0,0,0.48)', lw + 1],
      [0.7, 1.0, '#6c5643', lw],
      [0, 0, '#dfd0b8', lw * 0.92],
      [-0.7, -1.0, '#fff7e8', lw * 0.34],
    ] as const) {
      g.strokeStyle = color;
      g.lineWidth = width;
      g.beginPath();
      for (let i = 0; i < segs.length; i += 4) {
        g.moveTo(ox + segs[i] * cs + dx, oy + segs[i + 1] * cs + dy);
        g.lineTo(ox + segs[i + 2] * cs + dx, oy + segs[i + 3] * cs + dy);
      }
      g.stroke();
    }
    g.lineCap = 'butt';

    this.boardCache = cv;
    this.boardKey = key;
    return cv;
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const pen = { tiltX: this.leverX, tiltY: this.leverY };
    const g = r.ctx;
    const w = ctx.w;
    const guest = duel.connected && !duel.isHost;

    r.camera();
    const { cs, ox, oy } = this.layout(ctx);
    const bw = cs * this.cols, bh = cs * this.rows;

    // Cached backdrop + tactile beveled board + walls
    const boardCv = this.ensureBoardCache(ctx, cs, ox, oy);
    g.drawImage(boardCv, 0, 0, w, ctx.h);
    // Dynamic board drop-shadow shift with tilt
    g.strokeStyle = 'rgba(0,0,0,0.34)';
    g.lineWidth = 6;
    const rr = Math.min(15, (bw + 24) / 2, (bh + 24) / 2);
    const sx0 = ox - 12 + pen.tiltX * 5, sy0 = oy - 12 + pen.tiltY * 5 + 5;
    const sw = bw + 24, sh = bh + 24;
    g.beginPath();
    g.moveTo(sx0 + rr, sy0);
    g.arcTo(sx0 + sw, sy0, sx0 + sw, sy0 + sh, rr);
    g.arcTo(sx0 + sw, sy0 + sh, sx0, sy0 + sh, rr);
    g.arcTo(sx0, sy0 + sh, sx0, sy0, rr);
    g.arcTo(sx0, sy0, sx0 + sw, sy0, rr);
    g.closePath();
    g.stroke();

    // Finish socket (precision sea-glass aperture)
    const ex = ox + (this.cols - 0.5) * cs, ey = oy + (this.rows - 0.5) * cs;
    const pulse = 1 + Math.sin(this.t * 4) * 0.08;
    r.glow(ex, ey, cs * 0.85 * pulse, PALETTE.seaGlass, 0.45);
    r.circle(ex, ey, cs * 0.32, '#0a221d');
    r.ring(ex, ey, cs * 0.32, 'rgba(160,242,219,0.35)', 2);
    r.ring(ex, ey, cs * 0.28 * pulse, '#7dffb0', 2.5);
    r.ring(ex, ey, cs * 0.14, 'rgba(235,242,234,0.65)', 1.5);

    // Cavities (cached sprite, skip bridged holes)
    const holeSp = this.getHoleSprite(cs);
    const holeHalf = this.holeSpriteSize * 0.5;
    for (let i = 0; i < this.holes.length; i++) {
      if (i === this.bridgedHole) continue;
      const hl = this.holes[i];
      const hx = ox + hl.x * cs, hy = oy + hl.y * cs;
      g.drawImage(holeSp, hx - holeHalf, hy - holeHalf, this.holeSpriteSize, this.holeSpriteSize);
    }

    // Mud / resin pools
    for (const i of this.mud) {
      const mx = ox + (i % this.cols) * cs, my = oy + Math.floor(i / this.cols) * cs;
      r.roundRect(mx + cs * 0.1, my + cs * 0.1, cs * 0.8, cs * 0.8, cs * 0.28, 'rgba(68,42,20,0.85)');
      r.roundRect(mx + cs * 0.1, my + cs * 0.1, cs * 0.8, cs * 0.8, cs * 0.28, 'rgba(255,174,115,0.22)', true);
      g.fillStyle = 'rgba(128,88,48,0.55)';
      g.beginPath(); g.ellipse(mx + cs * 0.4, my + cs * 0.44, cs * 0.16, cs * 0.09, 0.3, 0, TAU);
      g.ellipse(mx + cs * 0.64, my + cs * 0.62, cs * 0.1, cs * 0.06, -0.2, 0, TAU); g.fill();
    }

    // Stars
    for (const s of this.stars) {
      if (s.taken) continue;
      const sx = ox + (s.c + 0.5) * cs, sy = oy + (s.r + 0.5) * cs + Math.sin(this.t * 3 + s.c) * 2;
      r.glow(sx, sy, cs * 0.48, PALETTE.gold, 0.42);
      g.fillStyle = PALETTE.gold;
      g.beginPath();
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * TAU - Math.PI / 2 + this.t * 0.8;
        const rad = cs * (k % 2 === 0 ? 0.2 : 0.09);
        g.lineTo(sx + Math.cos(a) * rad, sy + Math.sin(a) * rad);
      }
      g.closePath(); g.fill();
      r.circle(sx, sy, cs * 0.055, '#fff7d6');
    }

    // Coop energy lines, buttons & laser gates
    if (duel.connected) {
      for (const btn of this.buttons) {
        const gate = this.laserGates.find(lg => lg.id === btn.id);
        if (!gate) continue;
        const bx = ox + (btn.c + 0.5) * cs, by = oy + (btn.r + 0.5) * cs;
        const gx = ox + (gate.x0 + gate.x1) * 0.5 * cs, gy = oy + (gate.y0 + gate.y1) * 0.5 * cs;
        g.strokeStyle = btn.pressed ? btn.color : 'rgba(255,255,255,0.14)';
        g.lineWidth = btn.pressed ? 2.5 : 1.2;
        g.setLineDash([4, 6]);
        g.beginPath(); g.moveTo(bx, by); g.lineTo(gx, gy); g.stroke();
        g.setLineDash([]);
        if (btn.pressed) r.glow((bx + gx) / 2, (by + gy) / 2, 24, btn.color, 0.3);
      }

      for (const btn of this.buttons) {
        const bx = ox + (btn.c + 0.5) * cs, by = oy + (btn.r + 0.5) * cs;
        const brad = cs * 0.32;
        r.roundRect(bx - brad, by - brad, brad * 2, brad * 2, 6, btn.pressed ? btn.color : 'rgba(18,30,40,0.9)');
        r.roundRect(bx - brad, by - brad, brad * 2, brad * 2, 6, btn.color, true);
        r.glow(bx, by, brad * 1.5, btn.color, btn.pressed ? 0.7 : 0.25);
        r.text(btn.id, bx, by + 1, cs * 0.24, btn.pressed ? '#101524' : btn.color, 'center', 800);
      }

      for (const lg of this.laserGates) {
        const btn = this.buttons.find(b => b.id === lg.id);
        const open = btn?.pressed ?? false;
        const x0 = ox + lg.x0 * cs, y0 = oy + lg.y0 * cs, x1 = ox + lg.x1 * cs, y1 = oy + lg.y1 * cs;
        g.lineCap = 'round';
        if (!open) {
          r.glow((x0 + x1) / 2, (y0 + y1) / 2, cs * 0.8, lg.color, 0.7);
          g.strokeStyle = lg.color; g.lineWidth = cs * 0.12;
          g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
          g.strokeStyle = '#ffffff'; g.lineWidth = cs * 0.04;
          g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
        } else {
          g.strokeStyle = 'rgba(255,255,255,0.22)'; g.lineWidth = cs * 0.03; g.setLineDash([4, 6]);
          g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
          g.setLineDash([]);
        }
        g.lineCap = 'butt';
      }
    }

    // Marble trail
    const tr = this.trail;
    for (let i = 0; i + 1 < tr.length; i += 2) {
      const k = i / tr.length;
      g.globalAlpha = k * 0.22;
      r.circle(ox + tr[i] * cs, oy + tr[i + 1] * cs, cs * MarbleMaze.BALL * (0.35 + k * 0.45), PALETTE.copper);
    }
    g.globalAlpha = 1;

    // Timed gates
    for (const gt of this.gates) {
      const ph = this.gatePhase(gt);
      const closed = ph < 0.55;
      const x0 = ox + gt.x0 * cs, y0 = oy + gt.y0 * cs, x1 = ox + gt.x1 * cs, y1 = oy + gt.y1 * cs;
      g.lineCap = 'round';
      if (closed) {
        r.glow((x0 + x1) / 2, (y0 + y1) / 2, cs * 0.55, '#ff5a5a', 0.35);
        g.strokeStyle = '#ff5a5a'; g.lineWidth = cs * 0.1;
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
        g.strokeStyle = 'rgba(255,230,230,0.6)'; g.lineWidth = cs * 0.03;
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
      } else {
        const warn = ph > 0.86 && Math.sin(this.t * 22) > 0;
        g.strokeStyle = warn ? '#ff5a5a' : 'rgba(255,120,120,0.35)';
        g.lineWidth = cs * 0.04; g.setLineDash([cs * 0.08, cs * 0.1]);
        g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
        g.setLineDash([]);
      }
      g.lineCap = 'butt';
    }

    r.drawParticles();

    // Player marble with cached glancing light
    const { p1, p2 } = this;
    const ix = p1.px + (p1.x - p1.px) * alpha, iy = p1.py + (p1.y - p1.py) * alpha;
    const px = ox + ix * cs, py = oy + iy * cs;
    const br = cs * MarbleMaze.BALL * this.marbleScale(p1);
    if (br > 0.5) {
      const shade = this.getMarbleShade();
      r.circle(px + 3 + pen.tiltX * 5, py + 5 + pen.tiltY * 5, br, 'rgba(0,0,0,0.44)');
      r.circle(px, py, br, guest ? '#ffa56b' : skinColor(ctx.save, 'ball', '#ffa56b'));
      // Rolling meridian bands
      g.save();
      g.beginPath(); g.arc(px, py, br, 0, TAU); g.clip();
      g.strokeStyle = 'rgba(18,24,34,0.34)';
      g.lineWidth = br * 0.24;
      const off = ((this.rollX * cs) % (br * 4) + br * 4) % (br * 4) - br * 2;
      const offY = ((this.rollY * cs) % (br * 4) + br * 4) % (br * 4) - br * 2;
      g.beginPath(); g.moveTo(px + off, py - br); g.lineTo(px + off, py + br); g.stroke();
      g.beginPath(); g.moveTo(px - br, py + offY); g.lineTo(px + br, py + offY); g.stroke();
      g.restore();
      g.drawImage(shade, px - br, py - br, br * 2, br * 2);
      // Tilt-reactive glancing glint
      r.circle(px - br * (0.32 - pen.tiltX * 0.12), py - br * (0.34 - pen.tiltY * 0.12), Math.max(1.2, br * 0.13), 'rgba(255,255,255,0.85)');
    }

    // Partner marble (multiplayer)
    const p2br = cs * MarbleMaze.BALL * this.marbleScale(p2);
    if (duel.connected && p2br > 0.5) {
      const ip2x = p2.px + (p2.x - p2.px) * alpha;
      const ip2y = p2.py + (p2.y - p2.py) * alpha;
      const p2x = ox + ip2x * cs, p2y = oy + ip2y * cs;
      const shade = this.getMarbleShade();
      r.circle(p2x + 3 + pen.tiltX * 5, p2y + 5 + pen.tiltY * 5, p2br, 'rgba(0,0,0,0.44)');
      r.circle(p2x, p2y, p2br, PALETTE.gold);
      g.drawImage(shade, p2x - p2br, p2y - p2br, p2br * 2, p2br * 2);
      r.glow(p2x, p2y, p2br * 1.4, PALETTE.gold, 0.35);
    }

    r.drawPopups();
    r.restore();

    // ---- HUD ---------------------------------------------------------------
    r.ui();
    r.label(`${Math.floor(this.score)}`, 18, 28, 26, PALETTE.vellum, 'left', 800);
    r.label(`${this.level}`, 18 + r.textWidth(`${Math.floor(this.score)}`, 26, 800) + 26, 29, 13, PALETTE.copper);
    r.ring(18 + r.textWidth(`${Math.floor(this.score)}`, 26, 800) + 26, 28.5, 11, 'rgba(255,174,115,0.65)', 1.5);
    const low = this.timeLeft < 10;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 14, tw, 7, this.timeLeft / 99, low ? '#ff6b6b' : PALETTE.copper, 'rgba(8,12,26,0.55)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 36, low ? 22 : 18, low ? '#ff6b6b' : PALETTE.vellum, 'center', 800);
    const left = this.stars.reduce((n, s) => n + (s.taken ? 0 : 1), 0);
    r.label(`★ ${this.stars.length - left}/${this.stars.length}`, w - 70, 28, 15, PALETTE.gold, 'right');
    // Spirit-level inclinometer
    {
      const cx = 34, cy = ctx.h - 34, R = 20;
      r.circle(cx, cy, R, 'rgba(16,40,58,0.72)');
      r.ring(cx, cy, R, 'rgba(255,174,115,0.55)', 1.5);
      r.ring(cx, cy, R * 0.45, 'rgba(160,242,219,0.22)', 1);
      g.strokeStyle = 'rgba(235,242,234,0.22)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
      r.circle(cx + this.leverX * (R - 5), cy + this.leverY * (R - 5), 5, ctx.pen.button ? PALETTE.gold : PALETTE.copper);
      if (duel.connected) r.label(guest ? 'P2' : 'P1', cx + R + 8, cy, 12, guest ? PALETTE.gold : PALETTE.copper, 'left', 800);
    }
    r.restore();
    this.shell.render(ctx);
  }
}
