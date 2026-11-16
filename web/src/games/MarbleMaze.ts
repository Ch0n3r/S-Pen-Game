import { duel } from '../core/Duel';
import { Scene, SceneContext, owns } from '../core/Engine';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { clamp, damp, makeRng, TAU } from '../core/math';

const N = 1, E = 2, S = 4, W = 8;
const DX = [0, 1, 0, -1], DY = [-1, 0, 1, 0];
const BIT = [N, E, S, W], OPP = [S, W, N, E];

interface Star { c: number; r: number; taken: boolean; }
interface Hole { x: number; y: number; }
/** Ворота: отрезок стены, который то закрыт, то открыт. */
interface Gate { x0: number; y0: number; x1: number; y1: number; phase: number; period: number; }
interface CoopButton { id: 'A' | 'B'; c: number; r: number; pressed: boolean; color: string; }
interface LaserGate { id: 'A' | 'B'; x0: number; y0: number; x1: number; y1: number; color: string; }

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
  private p2x = 0.5; private p2y = 0.5;
  private pp2x = 0.5; private pp2y = 0.5;
  private p2vx = 0; private p2vy = 0;
  /** Клетки с грязью: шарик в них вязнет. Индексы клеток. */
  private mud: number[] = [];
  /** Стены + закрытые сейчас ворота — то, обо что бьётся шарик в этом кадре. */
  private solid: number[] = [];
  /** Яму можно объехать, прижавшись к стене: падает только шарик у центра. */
  private static readonly HOLE_FALL = 0.13;

  private bx = 0.5; private by = 0.5;
  private pbx = 0.5; private pby = 0.5;
  private vx = 0; private vy = 0;
  private rollX = 0; private rollY = 0;
  private trail: number[] = [];

  private level = 1;
  private score = 0;
  private timeLeft = 45;
  private starsTaken = 0;
  private state: 'roll' | 'fall' | 'win' = 'roll';
  private stateT = 0;
  private fallX = 0; private fallY = 0;
  private over = false;
  private overT = 0;
  private t = 0;
  private bumpCd = 0;

  private static readonly SIZES = [[7, 4], [9, 5], [11, 6], [13, 7], [15, 8]];
  private static readonly ACCEL = 10;      // клеток/с² при полном наклоне
  private static readonly MAX_SPEED = 6.5; // клеток/с
  private static readonly BALL = 0.24;     // радиус шарика, в клетках
  private static readonly WALL = 0.06;     // полутолщина стены

  private shell = new Shell('maze', () => this.restart(), () => { this.over = false; this.overT = 0; this.timeLeft = 25; });
  private ctxRef: SceneContext | null = null;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 5);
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
    const rng = this.rng;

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
    for (let i = 0; i < cols * rows; i++) if (!onPath[i]) free.push(i);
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
    if (duel.connected) {
      const btnAc = clamp(Math.floor(cols * 0.35), 1, cols - 2);
      const btnBc = clamp(Math.floor(cols * 0.65), 1, cols - 2);
      this.buttons.push({ id: 'A', c: btnAc, r: 0, pressed: false, color: '#5ad2ff' });
      this.buttons.push({ id: 'B', c: btnBc, r: rows - 1, pressed: false, color: '#ffd166' });

      // Дверь A (открывается кнопкой A на пути союзника)
      this.laserGates.push({
        id: 'A',
        x0: clamp(btnAc + 1, 1, cols - 1),
        y0: rows - 1,
        x1: clamp(btnAc + 1, 1, cols - 1),
        y1: rows,
        color: '#5ad2ff',
      });
      // Дверь B (открывается кнопкой B на пути игрока)
      this.laserGates.push({
        id: 'B',
        x0: clamp(btnBc - 1, 1, cols - 1),
        y0: 0,
        x1: clamp(btnBc - 1, 1, cols - 1),
        y1: 1,
        color: '#ffd166',
      });
    }

    this.bridges = owns(this.ctxRef!.save, 'maze_bridge') ? 1 : 0;
    this.placeAtStart();
    this.state = 'roll';
    this.stateT = 0;
  }

  /** Наклон доски [-1;1] по осям — его набирают движением пера. */
  private leverX = 0; private leverY = 0;
  private bridges = 0;
  /** Сколько движения пера (в долях экрана) даёт полный наклон. */
  private static readonly LEVER_GAIN = 4.5;

  /** Закрыты ли ворота сейчас. Открытая фаза — 45% периода, в его конце. */
  private gateClosed(gt: Gate) { return ((this.t + gt.phase) % gt.period) / gt.period < 0.55; }

  private placeAtStart() {
    this.leverX = 0; this.leverY = 0;
    this.bx = this.pbx = 0.5; this.by = this.pby = 0.5;
    this.vx = 0; this.vy = 0;
    this.p2x = this.pp2x = 0.5; this.p2y = this.pp2y = this.rows - 0.5;
    this.p2vx = 0; this.p2vy = 0;
    this.trail.length = 0;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) return;
    const { pen, r, audio } = ctx;
    this.t += dt;
    r.camX = ctx.w / 2; r.camY = ctx.h / 2;

    if (this.over) {
      this.overT += dt;
      if (this.overT > 0.9) {
        this.shell.finish(ctx, {
          title: 'ВРЕМЯ ВЫШЛО', score: this.score,
          note: `уровень ${this.level} · звёзд ${this.starsTaken}`,
        });
      }
      return;
    }

    this.pbx = this.bx; this.pby = this.by;
    this.pp2x = this.p2x; this.pp2y = this.p2y;
    this.bumpCd -= dt;

    // Вне качения движение пера не копим: иначе после ямы доска «прыгнет».
    if (this.state !== 'roll') ctx.input.consumeDelta();

    if (this.state === 'win') {
      this.stateT += dt;
      // шарик втягивается в выход
      this.bx = damp(this.bx, this.cols - 0.5, 0.06, dt);
      this.by = damp(this.by, this.rows - 0.5, 0.06, dt);
      if (this.stateT > 0.9) {
        this.level++;
        this.timeLeft = Math.min(this.timeLeft + 18 + this.level * 3, 99);
        this.buildLevel();
      }
      return;
    }
    if (this.state === 'fall') {
      this.stateT += dt;
      this.bx = damp(this.bx, this.fallX, 0.05, dt);
      this.by = damp(this.by, this.fallY, 0.05, dt);
      if (this.stateT > 0.6) { this.placeAtStart(); this.state = 'roll'; }
      return;
    }

    const before = this.timeLeft;
    this.timeLeft -= dt;
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) audio.beep(false);
    if (this.timeLeft <= 0) { this.timeLeft = 0; this.over = true; audio.fail(); return; }

    // --- физика шарика -------------------------------------------------------
    const brake = pen.button;
    const d = ctx.input.consumeDelta();
    this.leverX += d.dx * MarbleMaze.LEVER_GAIN;
    this.leverY += d.dy * MarbleMaze.LEVER_GAIN;
    const lm = Math.hypot(this.leverX, this.leverY);
    if (lm > 1) { this.leverX /= lm; this.leverY /= lm; }
    if (brake) {
      // тормоз заодно выравнивает доску — удобный способ «обнулить» руку
      const k = Math.exp(-9 * dt);
      this.leverX *= k; this.leverY *= k;
    }
    this.vx += this.leverX * MarbleMaze.ACCEL * dt;
    this.vy += this.leverY * MarbleMaze.ACCEL * dt;
    // Ворота и лазерные двери
    const solid = this.solid;
    solid.length = 0;
    for (let i = 0; i < this.segs.length; i++) solid.push(this.segs[i]);
    for (const gt of this.gates) {
      if (this.gateClosed(gt)) solid.push(gt.x0, gt.y0, gt.x1, gt.y1);
    }

    const lay = this.layout(ctx);

    // Проверка нажатия кнопок шариками и двери (только в мультиплеере)
    if (duel.connected) {
      for (const btn of this.buttons) {
        const p1Dist = Math.hypot(this.bx - (btn.c + 0.5), this.by - (btn.r + 0.5));
        const p2Dist = Math.hypot(this.p2x - (btn.c + 0.5), this.p2y - (btn.r + 0.5));
        const wasPressed = btn.pressed;
        btn.pressed = (p1Dist < 0.44) || (p2Dist < 0.44);
        if (btn.pressed && !wasPressed) {
          audio.pickup();
          ctx.input.vibrate(14);
          r.popup(lay.ox + (btn.c + 0.5) * lay.cs, lay.oy + (btn.r + 0.5) * lay.cs - 16, `ДВЕРЬ ${btn.id} ОТКРЫТА!`, btn.color, 14);
        }
      }

      // Закрытые лазерные двери блокируют проход
      for (const lg of this.laserGates) {
        const btn = this.buttons.find(b => b.id === lg.id);
        if (!btn || !btn.pressed) {
          solid.push(lg.x0, lg.y0, lg.x1, lg.y1);
        }
      }
    }
    const inMud = this.mud.includes(this.idx(clamp(Math.floor(this.bx), 0, this.cols - 1), clamp(Math.floor(this.by), 0, this.rows - 1)));
    const drag = Math.exp(-(brake ? 7 : inMud ? 5.5 : 1.1) * dt);
    this.vx *= drag; this.vy *= drag;
    const sp = Math.hypot(this.vx, this.vy);
    if (sp > MarbleMaze.MAX_SPEED) {
      this.vx = this.vx / sp * MarbleMaze.MAX_SPEED;
      this.vy = this.vy / sp * MarbleMaze.MAX_SPEED;
    }

    // Два подшага: на максимальной скорости шарик не проскочит тонкую стену.
    const R = MarbleMaze.BALL + MarbleMaze.WALL;
    for (let step = 0; step < 2; step++) {
      this.bx += this.vx * dt * 0.5;
      this.by += this.vy * dt * 0.5;
      const segs = solid;
      for (let i = 0; i < segs.length; i += 4) {
        const x0 = segs[i], y0 = segs[i + 1], x1 = segs[i + 2], y1 = segs[i + 3];
        // грубый отсев: стена дальше клетки от шарика
        if (Math.abs((x0 + x1) / 2 - this.bx) > 1.2 || Math.abs((y0 + y1) / 2 - this.by) > 1.2) continue;
        const ex = x1 - x0, ey = y1 - y0;
        const tt = clamp(((this.bx - x0) * ex + (this.by - y0) * ey) / (ex * ex + ey * ey), 0, 1);
        const qx = x0 + ex * tt, qy = y0 + ey * tt;
        const dx = this.bx - qx, dy = this.by - qy;
        const d = Math.hypot(dx, dy);
        if (d >= R || d < 1e-6) continue;
        const nx = dx / d, ny = dy / d;
        this.bx = qx + nx * R;
        this.by = qy + ny * R;
        const vn = this.vx * nx + this.vy * ny;
        if (vn < 0) {
          this.vx -= 1.35 * vn * nx;
          this.vy -= 1.35 * vn * ny;
          if (vn < -2.2 && this.bumpCd <= 0) {
            this.bumpCd = 0.12;
            audio.bounce(0.8 + Math.min(-vn, 6) * 0.08);
            ctx.input.vibrate(8);
          }
        }
      }
    }
    // страховка от вылета за поле при любой численной неприятности
    this.bx = clamp(this.bx, R, this.cols - R);
    this.by = clamp(this.by, R, this.rows - R);

    // --- физика союзного шарика (кооператив) ---------------------------------
    if (duel.connected) {
      this.pp2x = this.p2x; this.pp2y = this.p2y;
      this.p2vx += this.leverX * MarbleMaze.ACCEL * dt;
      this.p2vy += this.leverY * MarbleMaze.ACCEL * dt;
      this.p2vx *= drag; this.p2vy *= drag;
      const p2sp = Math.hypot(this.p2vx, this.p2vy);
      if (p2sp > MarbleMaze.MAX_SPEED) {
        this.p2vx = this.p2vx / p2sp * MarbleMaze.MAX_SPEED;
        this.p2vy = this.p2vy / p2sp * MarbleMaze.MAX_SPEED;
      }
      for (let step = 0; step < 2; step++) {
        this.p2x += this.p2vx * dt * 0.5;
        this.p2y += this.p2vy * dt * 0.5;
        const segs = solid;
        for (let i = 0; i < segs.length; i += 4) {
          const x0 = segs[i], y0 = segs[i + 1], x1 = segs[i + 2], y1 = segs[i + 3];
          if (Math.abs((x0 + x1) / 2 - this.p2x) > 1.2 || Math.abs((y0 + y1) / 2 - this.p2y) > 1.2) continue;
          const ex = x1 - x0, ey = y1 - y0;
          const tt = clamp(((this.p2x - x0) * ex + (this.p2y - y0) * ey) / (ex * ex + ey * ey), 0, 1);
          const qx = x0 + ex * tt, qy = y0 + ey * tt;
          const dx = this.p2x - qx, dy = this.p2y - qy;
          const d = Math.hypot(dx, dy);
          if (d >= R || d < 1e-6) continue;
          const nx = dx / d, ny = dy / d;
          this.p2x = qx + nx * R;
          this.p2y = qy + ny * R;
          const vn = this.p2vx * nx + this.p2vy * ny;
          if (vn < 0) {
            this.p2vx -= 1.35 * vn * nx;
            this.p2vy -= 1.35 * vn * ny;
          }
        }
      }
      this.p2x = clamp(this.p2x, R, this.cols - R);
      this.p2y = clamp(this.p2y, R, this.rows - R);

      // Соударение шариков между собой
      const bdx = this.bx - this.p2x, bdy = this.by - this.p2y;
      const bdist = Math.hypot(bdx, bdy);
      if (bdist < MarbleMaze.BALL * 2 && bdist > 0.001) {
        const bnx = bdx / bdist, bny = bdy / bdist;
        const bpen = MarbleMaze.BALL * 2 - bdist;
        this.bx += bnx * bpen * 0.5; this.by += bny * bpen * 0.5;
        this.p2x -= bnx * bpen * 0.5; this.p2y -= bny * bpen * 0.5;
        this.vx += bnx * 2; this.vy += bny * 2;
        this.p2vx -= bnx * 2; this.p2vy -= bny * 2;
        audio.thud();
      }
    }

    this.rollX += this.vx * dt;
    this.rollY += this.vy * dt;
    this.trail.push(this.bx, this.by);
    if (this.trail.length > 28) this.trail.splice(0, 2);

    // --- звёзды, ямы, выход --------------------------------------------------
    for (const s of this.stars) {
      if (s.taken) continue;
      if (Math.hypot(s.c + 0.5 - this.bx, s.r + 0.5 - this.by) < (owns(ctx.save, 'maze_magnet') ? 1.15 : 0.42)) {
        s.taken = true;
        this.starsTaken++;
        this.score += 100;
        audio.pickup();
        ctx.save.coins += 1;
        const sx = lay.ox + (s.c + 0.5) * lay.cs, sy = lay.oy + (s.r + 0.5) * lay.cs;
        r.popup(sx, sy - 14, '+100', '#ffd166');
        r.burst(sx, sy, 14, 160, '#ffd166', 0.5);
        ctx.input.vibrate(12);
      }
    }
    for (const hl of this.holes) {
      if (hl.x < 0) continue; // яма закрыта мостиком
      if (Math.hypot(hl.x - this.bx, hl.y - this.by) < MarbleMaze.HOLE_FALL) {
        if (this.bridges > 0) {
          // Мостик из магазина: первая яма уровня просто закрывается.
          this.bridges--;
          r.popup(lay.ox + hl.x * lay.cs, lay.oy + hl.y * lay.cs - 16, 'мостик', '#c9a36b');
          audio.pickup();
          hl.x = -99;
          continue;
        }
        this.state = 'fall';
        this.stateT = 0;
        this.fallX = hl.x; this.fallY = hl.y;
        this.timeLeft = Math.max(1, this.timeLeft - 3);
        audio.thud();
        ctx.input.vibrate(40);
        r.popup(lay.ox + hl.x * lay.cs, lay.oy + hl.y * lay.cs - 16, '−3 с', '#ff8080');
        return;
      }
    }
    if (Math.hypot(this.cols - 0.5 - this.bx, this.rows - 0.5 - this.by) < 0.33) {
      this.state = 'win';
      this.stateT = 0;
      const gain = 300 * this.level + Math.floor(this.timeLeft) * 10;
      this.score += gain;
      ctx.save.coins += 3;
      audio.win();
      ctx.input.vibrate(30);
      const ex = lay.ox + (this.cols - 0.5) * lay.cs, ey = lay.oy + (this.rows - 0.5) * lay.cs;
      r.popup(ex, ey - 24, `+${gain}`, '#7dffb0', 18);
      r.burst(ex, ey, 40, 260, '#7dffb0', 0.8);
      r.flash('#7dffb0', 0.15);
    }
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

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const pen = { tiltX: this.leverX, tiltY: this.leverY };
    const g = r.ctx;
    const w = ctx.w;
    r.gradient([[0, '#12100f'], [1, '#261a14']]);

    r.camera();
    const { cs, ox, oy } = this.layout(ctx);
    const bw = cs * this.cols, bh = cs * this.rows;

    // доска: тень, поле, клетки
    r.roundRect(ox - 10 + pen.tiltX * 5, oy - 10 + pen.tiltY * 5 + 6, bw + 20, bh + 20, 14, 'rgba(0,0,0,0.45)');
    const board = g.createLinearGradient(ox, oy, ox + bw, oy + bh);
    board.addColorStop(0, '#3a2a20');
    board.addColorStop(1, '#2a1d16');
    r.roundRect(ox - 10, oy - 10, bw + 20, bh + 20, 14, '#5a4030');
    g.fillStyle = board;
    g.fillRect(ox, oy, bw, bh);
    g.fillStyle = 'rgba(255,255,255,0.025)';
    for (let rr = 0; rr < this.rows; rr++) {
      for (let c = (rr % 2); c < this.cols; c += 2) g.fillRect(ox + c * cs, oy + rr * cs, cs, cs);
    }

    // старт
    r.ring(ox + cs * 0.5, oy + cs * 0.5, cs * 0.34, 'rgba(255,255,255,0.16)', 2);

    // выход
    const ex = ox + (this.cols - 0.5) * cs, ey = oy + (this.rows - 0.5) * cs;
    const pulse = 1 + Math.sin(this.t * 4) * 0.1;
    r.glow(ex, ey, cs * 0.9 * pulse, '#7dffb0', 0.5);
    r.circle(ex, ey, cs * 0.3, '#10301f');
    r.ring(ex, ey, cs * 0.3 * pulse, '#7dffb0', 3);
    r.ring(ex, ey, cs * 0.16, 'rgba(125,255,176,0.6)', 2);

    // ямы
    for (const hl of this.holes) {
      const hx = ox + hl.x * cs, hy = oy + hl.y * cs;
      const grad = g.createRadialGradient(hx, hy + cs * 0.03, cs * 0.04, hx, hy, cs * 0.19);
      grad.addColorStop(0, '#000000');
      grad.addColorStop(0.75, '#0b0705');
      grad.addColorStop(1, '#6a4a36');
      g.fillStyle = grad;
      g.beginPath(); g.arc(hx, hy, cs * 0.19, 0, TAU); g.fill();
    }

    // грязь
    for (const i of this.mud) {
      const mx = ox + (i % this.cols) * cs, my = oy + Math.floor(i / this.cols) * cs;
      r.roundRect(mx + cs * 0.1, my + cs * 0.1, cs * 0.8, cs * 0.8, cs * 0.3, 'rgba(70,46,24,0.75)');
      g.fillStyle = 'rgba(110,78,44,0.6)';
      g.beginPath(); g.ellipse(mx + cs * 0.4, my + cs * 0.45, cs * 0.16, cs * 0.09, 0.3, 0, TAU);
      g.ellipse(mx + cs * 0.64, my + cs * 0.62, cs * 0.1, cs * 0.06, -0.2, 0, TAU); g.fill();
    }

    // звёзды
    for (const s of this.stars) {
      if (s.taken) continue;
      const sx = ox + (s.c + 0.5) * cs, sy = oy + (s.r + 0.5) * cs + Math.sin(this.t * 3 + s.c) * 2;
      r.glow(sx, sy, cs * 0.5, '#ffd166', 0.45);
      g.fillStyle = '#ffd166';
      g.beginPath();
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * TAU - Math.PI / 2 + this.t * 0.8;
        const rad = cs * (k % 2 === 0 ? 0.2 : 0.09);
        g.lineTo(sx + Math.cos(a) * rad, sy + Math.sin(a) * rad);
      }
      g.closePath(); g.fill();
    }

    // энергетические линии, нажимные плиты и лазерные двери (только в мультиплеере)
    if (duel.connected) {
      for (const btn of this.buttons) {
        const gate = this.laserGates.find(lg => lg.id === btn.id);
        if (!gate) continue;
        const bx = ox + (btn.c + 0.5) * cs, by = oy + (btn.r + 0.5) * cs;
        const gx = ox + (gate.x0 + gate.x1) * 0.5 * cs, gy = oy + (gate.y0 + gate.y1) * 0.5 * cs;
        g.strokeStyle = btn.pressed ? btn.color : 'rgba(255,255,255,0.12)';
        g.lineWidth = btn.pressed ? 2.5 : 1.2;
        g.setLineDash([4, 6]);
        g.beginPath(); g.moveTo(bx, by); g.lineTo(gx, gy); g.stroke();
        g.setLineDash([]);
        if (btn.pressed) r.glow((bx + gx) / 2, (by + gy) / 2, 24, btn.color, 0.3);
      }

      // нажимные плиты / кнопки [A] и [B]
      for (const btn of this.buttons) {
        const bx = ox + (btn.c + 0.5) * cs, by = oy + (btn.r + 0.5) * cs;
        const brad = cs * 0.32;
        r.roundRect(bx - brad, by - brad, brad * 2, brad * 2, 6, btn.pressed ? btn.color : 'rgba(30,24,20,0.85)');
        r.roundRect(bx - brad, by - brad, brad * 2, brad * 2, 6, btn.color, true);
        r.glow(bx, by, brad * 1.5, btn.color, btn.pressed ? 0.7 : 0.25);
        r.text(btn.id, bx, by + 1, cs * 0.24, btn.pressed ? '#101524' : btn.color, 'center', 800);
      }

      // лазерные двери союзников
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
          g.strokeStyle = 'rgba(255,255,255,0.2)'; g.lineWidth = cs * 0.03; g.setLineDash([4, 6]);
          g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
          g.setLineDash([]);
        }
        g.lineCap = 'butt';
      }
    }

    // след шарика
    const tr = this.trail;
    for (let i = 0; i + 1 < tr.length; i += 2) {
      const k = i / tr.length;
      g.globalAlpha = k * 0.25;
      r.circle(ox + tr[i] * cs, oy + tr[i + 1] * cs, cs * MarbleMaze.BALL * (0.4 + k * 0.5), '#ff9f6b');
    }
    g.globalAlpha = 1;

    // ворота: закрытые — красная балка; открытые — пунктир, мигающий перед закрытием
    for (const gt of this.gates) {
      const closed = this.gateClosed(gt);
      const ph = ((this.t + gt.phase) % gt.period) / gt.period;
      const x0 = ox + gt.x0 * cs, y0 = oy + gt.y0 * cs, x1 = ox + gt.x1 * cs, y1 = oy + gt.y1 * cs;
      g.lineCap = 'round';
      if (closed) {
        r.glow((x0 + x1) / 2, (y0 + y1) / 2, cs * 0.6, '#ff5a5a', 0.35);
        g.strokeStyle = '#ff5a5a'; g.lineWidth = cs * 0.1;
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

    // стены: тень, тело, блик
    const segs = this.segs;
    const lw = cs * MarbleMaze.WALL * 2;
    g.lineCap = 'round';
    for (const [dx, dy, color, width] of [
      [3, 5, 'rgba(0,0,0,0.4)', lw],
      [0, 0, '#d9c3a0', lw],
      [-0.5, -1, '#fff1d6', lw * 0.35],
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

    r.drawParticles();

    // шарик
    const ix = this.pbx + (this.bx - this.pbx) * alpha, iy = this.pby + (this.by - this.pby) * alpha;
    let scale = 1;
    if (this.state === 'fall') scale = clamp(1 - this.stateT / 0.6, 0, 1);
    if (this.state === 'win') scale = clamp(1 - this.stateT / 0.9, 0.1, 1);
    const px = ox + ix * cs, py = oy + iy * cs;
    const br = cs * MarbleMaze.BALL * scale;
    if (br > 0.5) {
      r.circle(px + 3 + pen.tiltX * 4, py + 5 + pen.tiltY * 4, br, 'rgba(0,0,0,0.4)');
      const ball = g.createRadialGradient(px - br * 0.35, py - br * 0.4, br * 0.1, px, py, br);
      ball.addColorStop(0, '#fff2e0');
      ball.addColorStop(0.35, skinColor(ctx.save, 'ball', '#ffa56b'));
      ball.addColorStop(1, 'rgba(60,20,5,0.9)');
      r.circle(px, py, br, skinColor(ctx.save, 'ball', '#ffa56b'));
      g.fillStyle = ball;
      g.beginPath(); g.arc(px, py, br, 0, TAU); g.fill();
      // полоска на шарике — видно, что он именно катится
      g.save();
      g.beginPath(); g.arc(px, py, br, 0, TAU); g.clip();
      g.strokeStyle = 'rgba(120,40,10,0.5)';
      g.lineWidth = br * 0.28;
      const off = ((this.rollX * cs) % (br * 4) + br * 4) % (br * 4) - br * 2;
      const offY = ((this.rollY * cs) % (br * 4) + br * 4) % (br * 4) - br * 2;
      g.beginPath(); g.moveTo(px + off, py - br); g.lineTo(px + off, py + br); g.stroke();
      g.beginPath(); g.moveTo(px - br, py + offY); g.lineTo(px + br, py + offY); g.stroke();
      g.restore();
    }

    // шарик напарника (золотой) — только в мультиплеере
    if (duel.connected) {
      const ip2x = this.pp2x + (this.p2x - this.pp2x) * alpha;
      const ip2y = this.pp2y + (this.p2y - this.pp2y) * alpha;
      const p2x = ox + ip2x * cs, p2y = oy + ip2y * cs;
      const p2br = cs * MarbleMaze.BALL;
      r.circle(p2x + 3 + pen.tiltX * 4, p2y + 5 + pen.tiltY * 4, p2br, 'rgba(0,0,0,0.4)');
      const p2Grad = g.createRadialGradient(p2x - p2br * 0.35, p2y - p2br * 0.4, p2br * 0.1, p2x, p2y, p2br);
      p2Grad.addColorStop(0, '#fffbe6');
      p2Grad.addColorStop(0.35, '#ffd166');
      p2Grad.addColorStop(1, '#8a5e12');
      r.circle(p2x, p2y, p2br, '#ffd166');
      g.fillStyle = p2Grad;
      g.beginPath(); g.arc(p2x, p2y, p2br, 0, TAU); g.fill();
      r.glow(p2x, p2y, p2br * 1.4, '#ffd166', 0.35);
    }

    r.drawPopups();
    r.restore();

    // ---- HUD ---------------------------------------------------------------
    r.ui();
    r.label(`${Math.floor(this.score)}`, 18, 28, 26, '#ffffff', 'left', 800);
    r.label(`${this.level}`, 18 + r.textWidth(`${Math.floor(this.score)}`, 26, 800) + 26, 29, 13, '#ffc9a6');
    r.ring(18 + r.textWidth(`${Math.floor(this.score)}`, 26, 800) + 26, 28.5, 11, 'rgba(255,201,166,0.6)', 1.5);
    const low = this.timeLeft < 10;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 14, tw, 7, this.timeLeft / 99, low ? '#ff6b6b' : '#ff9f6b', 'rgba(8,12,26,0.55)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 36, low ? 22 : 18, low ? '#ff6b6b' : '#ffffff', 'center', 800);
    const left = this.stars.reduce((n, s) => n + (s.taken ? 0 : 1), 0);
    r.label(`★ ${this.stars.length - left}/${this.stars.length}`, w - 70, 28, 15, '#ffd166', 'right');
    // наклон доски: кружок с точкой — видно, где сейчас «ноль»
    {
      const cx = 34, cy = ctx.h - 34, R = 20;
      r.circle(cx, cy, R, 'rgba(8,12,26,0.6)');
      r.ring(cx, cy, R, 'rgba(255,201,166,0.5)', 1.5);
      g.strokeStyle = 'rgba(255,201,166,0.25)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
      r.circle(cx + this.leverX * (R - 5), cy + this.leverY * (R - 5), 5, ctx.pen.button ? '#ffd166' : '#ff9f6b');
    }
    r.restore();
    this.shell.render(ctx);
  }
}
