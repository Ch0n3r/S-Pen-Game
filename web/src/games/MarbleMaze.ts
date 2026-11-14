import { Scene, SceneContext, owns } from '../core/Engine';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { clamp, damp, makeRng, TAU } from '../core/math';

const N = 1, E = 2, S = 4, W = 8;
const DX = [0, 1, 0, -1], DY = [-1, 0, 1, 0];
const BIT = [N, E, S, W], OPP = [S, W, N, E];

interface Star { c: number; r: number; taken: boolean; }
interface Hole { x: number; y: number; }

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

  private placeAtStart() {
    this.leverX = 0; this.leverY = 0;
    this.bx = this.pbx = 0.5; this.by = this.pby = 0.5;
    this.vx = 0; this.vy = 0;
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
    const drag = Math.exp(-(brake ? 7 : 1.1) * dt);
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
      const segs = this.segs;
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

    this.rollX += this.vx * dt;
    this.rollY += this.vy * dt;
    this.trail.push(this.bx, this.by);
    if (this.trail.length > 28) this.trail.splice(0, 2);

    // --- звёзды, ямы, выход --------------------------------------------------
    const lay = this.layout(ctx);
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
      if (Math.hypot(hl.x - this.bx, hl.y - this.by) < 0.2) {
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
      const grad = g.createRadialGradient(hx, hy + cs * 0.04, cs * 0.05, hx, hy, cs * 0.25);
      grad.addColorStop(0, '#000000');
      grad.addColorStop(0.75, '#0b0705');
      grad.addColorStop(1, '#6a4a36');
      g.fillStyle = grad;
      g.beginPath(); g.arc(hx, hy, cs * 0.25, 0, TAU); g.fill();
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

    // след шарика
    const tr = this.trail;
    for (let i = 0; i + 1 < tr.length; i += 2) {
      const k = i / tr.length;
      g.globalAlpha = k * 0.25;
      r.circle(ox + tr[i] * cs, oy + tr[i + 1] * cs, cs * MarbleMaze.BALL * (0.4 + k * 0.5), '#ff9f6b');
    }
    g.globalAlpha = 1;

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
