import { Scene, SceneContext, owns } from '../core/Engine';
import { drawGesture } from '../core/Gestures';
import { Shell } from '../core/Shell';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, damp, makeRng } from '../core/math';

interface Brick { c: number; r: number; hp: number; max: number; hit: number; }
interface Ball { x: number; y: number; px: number; py: number; vx: number; vy: number; stuck: boolean; dead: boolean; }
type DropKind = 'wide' | 'multi' | 'life' | 'slow';
interface Drop { x: number; y: number; kind: DropKind; dead: boolean; }

const DROP_INFO: Record<DropKind, { color: string; label: string; text: string }> = {
  wide:  { color: '#5ad2ff', label: '↔', text: 'ШИРОКАЯ РАКЕТКА' },
  multi: { color: '#ffd166', label: '●●', text: 'ТРИ ШАРА' },
  life:  { color: '#ff7ab8', label: '♥', text: '+1 ЖИЗНЬ' },
  slow:  { color: '#7dffb0', label: '∿', text: 'ЗАМЕДЛЕНИЕ' },
};
const HP_COLORS = ['#5ad2ff', '#ffd166', '#ff7ab8'];

/**
 * NEON BLOCKS — ракетка, шар и стена блоков.
 *
 * Управление:
 *   перо влево/вправо — ракетка идёт за пером один к одному
 *   нажатие кнопки    — запустить шар с ракетки
 *   удержание кнопки  — шар летит быстрее
 *
 * Шар отскакивает от ракетки как от движущейся стенки: куда и как быстро
 * она шла в момент удара — туда его и «подрезает». Неподвижная ракетка
 * отражает шар зеркально.
 *
 * Ракетка управляется каналом дельт, а не наклоном: наклон самоцентрируется,
 * и ракетка уезжала бы в центр каждый раз, когда рука замирает.
 */
export class NeonBlocks implements Scene {
  name = 'blocks';

  private rng = makeRng(1);
  private bricks: Brick[] = [];
  private balls: Ball[] = [];
  private drops: Drop[] = [];
  private paddle = new PointerCursor();
  private paddleW = 96;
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

  private static readonly COLS = 10;
  private static readonly TOP = 58;
  private static readonly BRICK_H = 18;
  private static readonly BALL_R = 6;
  private static readonly PADDLE_H = 10;

  private onEvent = (kind: string) => {
    if (this.ctxRef?.scene !== 'blocks' || this.shell.phase !== 'playing') return;
    if (kind === 'button_down') this.wantLaunch = true;
  };

  private shell = new Shell('blocks', () => this.restart(), () => { this.over = false; this.overT = 0; this.lives = 1; this.resetBall(); });
  private ctxRef: SceneContext | null = null;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 9);
    this.lives = owns(ctx.save, 'blocks_life') ? 4 : 3; this.level = 1; this.score = 0; this.combo = 0;
    this.over = false; this.overT = 0; this.note = null;
    this.paddle.reset(ctx.w / 2, 0);
    this.paddleVel = 0; this.boost = 0;
    if (!this.bound) { ctx.input.onEvent(this.onEvent); this.bound = true; }
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.buildLevel();
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private buildLevel() {
    this.bricks.length = 0;
    this.drops.length = 0;
    this.wideT = 0; this.slowT = 0; this.clearT = 0;
    const cols = NeonBlocks.COLS;
    const rows = Math.min(4 + Math.floor(this.level / 2), 7);
    const pattern = (this.level - 1) % 5;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const m = Math.min(c, cols - 1 - c); // симметрия относительно центра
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
    this.resetBall();
  }

  private resetBall() {
    this.balls.length = 0;
    this.balls.push({ x: 0, y: 0, px: 0, py: 0, vx: 0, vy: 0, stuck: true, dead: false });
    this.combo = 0;
  }

  private speed() { return (300 + Math.min(this.level - 1, 8) * 18) * (this.slowT > 0 ? 0.7 : 1); }

  private geo(ctx: SceneContext) {
    const margin = 14;
    const bw = (ctx.w - margin * 2) / NeonBlocks.COLS;
    return { margin, bw, py: ctx.h - 30 };
  }

  private say(text: string, color: string) { this.note = { text, color, t: 1.4 }; }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) { this.wantLaunch = false; return; }
    const { r, audio } = ctx;
    this.t += dt;
    r.camX = ctx.w / 2; r.camY = ctx.h / 2;

    if (this.over) {
      this.overT += dt;
      if (this.overT > 0.9) {
        this.shell.finish(ctx, { title: 'ШАРЫ КОНЧИЛИСЬ', score: this.score, note: `уровень ${this.level}` });
      }
      return;
    }

    const { margin, bw, py } = this.geo(ctx);
    const BR = NeonBlocks.BALL_R;

    // --- ракетка -------------------------------------------------------------
    this.wideT = Math.max(0, this.wideT - dt);
    this.slowT = Math.max(0, this.slowT - dt);
    const wideBase = owns(ctx.save, 'blocks_wide');
    this.paddleW = damp(this.paddleW, this.wideT > 0 ? (wideBase ? 178 : 150) : (wideBase ? 120 : 96), 0.08, dt);
    const half = this.paddleW / 2;
    const d = ctx.input.consumeDelta();
    const prevPx = this.paddle.x;
    this.paddle.move(d.dx * ctx.w, 0, dt, half + 4, 0, ctx.w - half - 4, 0);
    const px = this.paddle.x;
    this.paddleVel = damp(this.paddleVel, (px - prevPx) / dt, 0.04, dt);
    // Удержание кнопки разгоняет шар: быстрее проходишь уровень, труднее ловить.
    this.boost = damp(this.boost, ctx.pen.button ? 1 : 0, 0.08, dt);

    if (this.note) { this.note.t -= dt; if (this.note.t <= 0) this.note = null; }
    for (const b of this.bricks) b.hit = Math.max(0, b.hit - dt);

    // Уровень пройден: короткая пауза — и следующая стена.
    if (this.clearT > 0) {
      this.clearT -= dt;
      if (this.clearT <= 0) { this.level++; this.buildLevel(); }
      this.wantLaunch = false;
      return;
    }

    // --- шары ------------------------------------------------------------------
    const sp = this.speed() * (1 + this.boost * 0.7);
    for (const b of this.balls) {
      b.px = b.x; b.py = b.y;
      if (b.stuck) {
        b.x = px; b.y = py - BR - 1;
        b.px = b.x; b.py = b.y;
        if (this.wantLaunch) {
          b.stuck = false;
          const a = -Math.PI / 2 + (this.rng() - 0.5) * 0.5;
          b.vx = Math.cos(a) * sp; b.vy = Math.sin(a) * sp;
          audio.bounce(1.2);
        }
        continue;
      }
      // Скорость держим постоянной по модулю (бонус и уровень её меняют).
      const cur = Math.hypot(b.vx, b.vy) || 1;
      b.vx = b.vx / cur * sp; b.vy = b.vy / cur * sp;
      // Почти горизонтальный шар летал бы от стены к стене вечно.
      if (Math.abs(b.vy) < sp * 0.22) {
        b.vy = (b.vy < 0 ? -1 : 1) * sp * 0.22;
        b.vx = Math.sign(b.vx || 1) * Math.sqrt(sp * sp - b.vy * b.vy);
      }

      // Подшаги: за один шаг шар не должен пролетать больше своего радиуса.
      const steps = Math.max(1, Math.ceil((sp * dt) / (BR * 0.8)));
      for (let s = 0; s < steps && !b.dead; s++) {
        b.x += b.vx * dt / steps;
        b.y += b.vy * dt / steps;

        if (b.x < BR) { b.x = BR; b.vx = Math.abs(b.vx); audio.bounce(0.9); }
        if (b.x > ctx.w - BR) { b.x = ctx.w - BR; b.vx = -Math.abs(b.vx); audio.bounce(0.9); }
        if (b.y < 46 + BR) { b.y = 46 + BR; b.vy = Math.abs(b.vy); audio.bounce(0.9); }

        // ракетка
        if (b.vy > 0 && b.y + BR >= py && b.y - BR <= py + NeonBlocks.PADDLE_H &&
            b.x > px - half - BR && b.x < px + half + BR) {
          // Зеркальный отскок плюс подрезка скоростью ракетки.
          b.vy = -Math.abs(b.vy);
          b.vx += clamp(this.paddleVel, -900, 900) * 0.55;
          const m = Math.hypot(b.vx, b.vy) || 1;
          b.vx = b.vx / m * sp; b.vy = b.vy / m * sp;
          // не положе ~25° к горизонту, иначе шар уходит в бесконечный зигзаг
          if (-b.vy < sp * 0.42) {
            b.vy = -sp * 0.42;
            b.vx = Math.sign(b.vx || 1) * Math.sqrt(sp * sp - b.vy * b.vy);
          }
          b.y = py - BR;
          this.combo = 0;
          audio.bounce(1.1);
          ctx.input.vibrate(8);
          r.burst(b.x, py, 5, 90, '#ffffff', 0.25);
        }

        // блоки: берём ближайшее пересечение и отражаем по оси меньшего входа
        for (const k of this.bricks) {
          if (k.hp <= 0) continue;
          const x0 = margin + k.c * bw + 2, y0 = NeonBlocks.TOP + k.r * (NeonBlocks.BRICK_H + 4);
          const x1 = x0 + bw - 4, y1 = y0 + NeonBlocks.BRICK_H;
          const nx = clamp(b.x, x0, x1), ny = clamp(b.y, y0, y1);
          const dx = b.x - nx, dy = b.y - ny;
          if (dx * dx + dy * dy > BR * BR) continue;
          const penX = Math.min(Math.abs(b.x - x0), Math.abs(b.x - x1));
          const penY = Math.min(Math.abs(b.y - y0), Math.abs(b.y - y1));
          const inside = dx === 0 && dy === 0;
          // Огненный шар из магазина прошивает блок, который и так рассыпался бы.
          if (k.hp <= 1 && owns(ctx.save, 'blocks_fire')) { /* летит дальше */ }
          else if (inside ? penX < penY : Math.abs(dx) > Math.abs(dy)) {
            b.vx = (b.x < (x0 + x1) / 2 ? -1 : 1) * Math.abs(b.vx);
          } else {
            b.vy = (b.y < (y0 + y1) / 2 ? -1 : 1) * Math.abs(b.vy);
          }
          this.hitBrick(ctx, k, (x0 + x1) / 2, (y0 + y1) / 2);
          break;
        }

        if (b.y > ctx.h + 20) b.dead = true;
      }
    }
    this.wantLaunch = false;
    compact(this.balls, (b) => !b.dead);

    if (this.balls.length === 0) {
      this.lives--;
      audio.fail();
      ctx.input.vibrate(60);
      r.addShake(8);
      r.flash('#ff4060', 0.18);
      if (this.lives <= 0) { this.over = true; return; }
      this.resetBall();
    }

    // --- бонусы ----------------------------------------------------------------
    for (const dr of this.drops) {
      dr.y += 120 * dt;
      if (dr.y > ctx.h + 20) dr.dead = true;
      else if (dr.y + 9 >= py && dr.y - 9 <= py + NeonBlocks.PADDLE_H && Math.abs(dr.x - px) < half + 12) {
        dr.dead = true;
        this.applyDrop(ctx, dr.kind);
      }
    }
    compact(this.drops, (dr) => !dr.dead);

    // --- уровень пройден? --------------------------------------------------------
    let left = 0;
    for (const k of this.bricks) if (k.hp > 0) left++;
    if (left === 0) {
      this.clearT = 1.2;
      const bonus = 500 + this.level * 100;
      this.score += bonus;
      ctx.save.coins += 3;
      this.say(`+${bonus}`, '#7dffb0');
      audio.win();
      r.flash('#7dffb0', 0.15);
      this.drops.length = 0;
      this.resetBall();
    }
  }

  private hitBrick(ctx: SceneContext, k: Brick, cx: number, cy: number) {
    const { r, audio } = ctx;
    k.hp--;
    k.hit = 0.12;
    this.combo++;
    if (k.hp > 0) { audio.bounce(1.4); this.score += 10; return; }
    const gain = 50 + Math.min(this.combo, 12) * 10;
    this.score += gain;
    const color = HP_COLORS[(k.max - 1) % HP_COLORS.length];
    r.burst(cx, cy, 12, 200, color, 0.5, 300);
    if (this.combo >= 3) r.popup(cx, cy, `+${gain}`, color, 13);
    audio.bounce(1.6 + Math.min(this.combo, 10) * 0.08);
    ctx.input.vibrate(10);
    r.addShake(2);
    if (this.combo % 8 === 0) ctx.save.coins += 1;
    // Бонус выпадает не чаще, чем нужно, чтобы поле не засыпало.
    if (this.drops.length < 2 && this.rng() < 0.13) {
      const roll = this.rng();
      const kind: DropKind = roll < 0.4 ? 'wide' : roll < 0.7 ? 'multi' : roll < 0.9 ? 'slow' : 'life';
      this.drops.push({ x: cx, y: cy, kind, dead: false });
    }
  }

  private applyDrop(ctx: SceneContext, kind: DropKind) {
    const info = DROP_INFO[kind];
    ctx.audio.pickup();
    ctx.input.vibrate(15);
    this.score += 50;
    this.say(info.text, info.color);
    if (kind === 'wide') this.wideT = 14;
    else if (kind === 'slow') this.slowT = 10;
    else if (kind === 'life') this.lives = Math.min(this.lives + 1, 5);
    else {
      const src = this.balls.find(b => !b.stuck);
      if (!src) { this.score += 100; return; }
      const sp = Math.hypot(src.vx, src.vy);
      const base = Math.atan2(src.vy, src.vx);
      for (const da of [-0.5, 0.5]) {
        if (this.balls.length >= 6) break;
        this.balls.push({
          x: src.x, y: src.y, px: src.x, py: src.y,
          vx: Math.cos(base + da) * sp, vy: Math.sin(base + da) * sp, stuck: false, dead: false,
        });
      }
    }
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.gradient([[0, '#0a0620'], [1, '#1a0a2e']]);

    r.camera();
    const { margin, bw, py } = this.geo(ctx);

    // сетка-перспектива на фоне
    g.strokeStyle = 'rgba(255,122,184,0.07)';
    g.lineWidth = 1;
    g.beginPath();
    for (let x = 0; x <= w; x += 40) { g.moveTo(x, 46); g.lineTo(x, h); }
    const sh = (this.t * 20) % 40;
    for (let y = 46 + sh; y <= h; y += 40) { g.moveTo(0, y); g.lineTo(w, y); }
    g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.08)';
    g.fillRect(0, 44, w, 2);

    // блоки
    for (const k of this.bricks) {
      if (k.hp <= 0) continue;
      const x = margin + k.c * bw + 2, y = NeonBlocks.TOP + k.r * (NeonBlocks.BRICK_H + 4);
      const bwid = bw - 4, bh = NeonBlocks.BRICK_H;
      const color = HP_COLORS[(k.hp - 1) % HP_COLORS.length];
      r.glow(x + bwid / 2, y + bh / 2, bwid * 0.75, color, 0.16);
      r.roundRect(x, y, bwid, bh, 4, k.hit > 0 ? '#ffffff' : color);
      r.roundRect(x + 2, y + 2, bwid - 4, bh * 0.35, 2, 'rgba(255,255,255,0.28)');
      r.roundRect(x + 2, y + bh - 5, bwid - 4, 3, 1.5, 'rgba(0,0,0,0.22)');
      if (k.max > 1) {
        for (let i = 0; i < k.hp; i++) r.circle(x + bwid / 2 + (i - (k.hp - 1) / 2) * 7, y + bh / 2 + 1, 1.8, 'rgba(10,6,32,0.7)');
      }
    }

    // бонусы
    for (const dr of this.drops) {
      const info = DROP_INFO[dr.kind];
      r.glow(dr.x, dr.y, 26, info.color, 0.5);
      r.roundRect(dr.x - 15, dr.y - 9, 30, 18, 9, '#140a26');
      r.roundRect(dr.x - 15, dr.y - 9, 30, 18, 9, info.color, true);
      r.text(info.label, dr.x, dr.y + 0.5, 11, info.color, 'center', 800);
    }

    r.drawParticles();

    // ракетка
    const px = this.paddle.x, half = this.paddleW / 2;
    const pc = this.wideT > 0 ? '#5ad2ff' : '#ffffff';
    r.glow(px, py + 5, half * 1.3, this.wideT > 0 ? '#5ad2ff' : '#ff7ab8', 0.4);
    r.roundRect(px - half, py, this.paddleW, NeonBlocks.PADDLE_H, 5, pc);
    r.roundRect(px - half + 4, py + 6, this.paddleW - 8, 3, 1.5, 'rgba(255,122,184,0.9)');
    if (this.wideT > 0 && this.wideT < 3 && Math.sin(this.t * 20) > 0) {
      r.roundRect(px - half, py, this.paddleW, NeonBlocks.PADDLE_H, 5, '#ff7ab8', true);
    }

    // шары
    for (const b of this.balls) {
      const x = b.px + (b.x - b.px) * alpha, y = b.py + (b.y - b.py) * alpha;
      if (!b.stuck) {
        const sp = Math.hypot(b.vx, b.vy) || 1;
        for (let i = 1; i <= 4; i++) {
          g.globalAlpha = 0.22 - i * 0.045;
          r.circle(x - (b.vx / sp) * i * 6, y - (b.vy / sp) * i * 6, NeonBlocks.BALL_R - i * 0.8, '#ff7ab8');
        }
        g.globalAlpha = 1;
      }
      r.glow(x, y, 20, this.slowT > 0 ? '#7dffb0' : '#ff7ab8', 0.7);
      r.circle(x, y, NeonBlocks.BALL_R, '#ffffff');
    }

    r.drawPopups();
    r.restore();

    // ---- HUD -----------------------------------------------------------------
    r.ui();
    r.vignette(0.35);
    r.label(`${Math.floor(this.score)}`, 18, 24, 24, '#ffffff', 'left', 800);
    r.label(`${this.level}`, w / 2, 24, 15, '#ffb3d6', 'center');
    r.ring(w / 2, 23.5, 13, 'rgba(255,179,214,0.6)', 1.5);
    if (this.combo >= 3) r.juice(`комбо ×${this.combo}`, w / 2, h * 0.52, 16, '#ff7ab8', clamp(this.combo / 14, 0, 1));
    for (let i = 0; i < this.lives; i++) r.label('♥', w - 76 - i * 17, 24, 15, '#ff7ab8', 'right');

    if (this.balls.length > 0 && this.balls[0].stuck && this.clearT <= 0 && !this.over) {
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
