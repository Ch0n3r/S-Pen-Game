import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { angleLerp, clamp, damp, makeRng, segmentHitsCircle, TAU } from '../core/math';

interface Buoy {
  x: number;
  y: number;
  r: number;
  order: number;
  passed: boolean;
  pulse: number;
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
const MIN_IMPULSE = 145;
const MAX_IMPULSE = 420;
const MAX_SPEED = 470;
const WATER_DRAG = 1.32;

const COL_INK = '#10283A';
const COL_PETROL = '#245568';
const COL_SEAGLASS = '#A0F2DB';
const COL_PAPER = '#EBF2EA';
const COL_APRICOT = '#FFAE73';
const COL_ACCENT = '#FF9C82';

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
  private rng = makeRng(42);

  private shell = new Shell(
    'regatta',
    () => this.restart(),
    () => this.revive(),
  );

  // Лодка
  private bx = 160;
  private by = 200;
  private pbx = 160;
  private pby = 200;
  private vx = 0;
  private vy = 0;
  private angle = 0;
  private bank = 0;
  private wakeAccum = 0;

  // Течение (начиная со 2 этапа)
  private curX = 0;
  private curY = 0;

  // Курс и счёт
  private buoys: Buoy[] = [];
  private nextBuoy = 0;
  private stage = 1;
  private score = 0;
  private buoysCleared = 0;
  private streak = 0;
  private streakTimer = 0;
  private timeLeft = 40;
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
  private strokePtsX = new Float32Array(MAX_STROKE_PTS);
  private strokePtsY = new Float32Array(MAX_STROKE_PTS);
  private strokeCount = 0;
  private catchMissT = 0;

  // Предвыделенные пулы эффектов
  private ripples: Ripple[] = [];
  private rippleCount = 0;
  private gusts: Gust[] = [];
  private gustCount = 0;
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
      this.gusts.push({ x0: 0, y0: 0, x1: 0, y1: 0, life: 0, maxLife: 0.6, strength: 0.5, pressure: 0.5 });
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
  }

  exit(_ctx: SceneContext) {
    this.clearGesture();
    this.unsubStroke?.();
    this.unsubStroke = null;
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
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 11);

    this.stage = 1;
    this.score = 0;
    this.buoysCleared = 0;
    this.streak = 0;
    this.streakTimer = 0;
    this.timeLeft = 40;
    this.hasMoved = false;
    this.stageBannerT = 0;
    this.over = false;
    this.overT = 0;
    this.t = 0;
    this.catchMissT = 0;

    this.rippleCount = 0;
    this.gustCount = 0;
    this.clearGesture();

    this.bx = clamp(ctx.w * 0.24, 64, ctx.w - 64);
    this.by = clamp(ctx.h * 0.54, 86, ctx.h - 56);
    this.pbx = this.bx;
    this.pby = this.by;
    this.vx = 0;
    this.vy = 0;
    this.angle = -0.15;
    this.bank = 0;
    this.wakeAccum = 0;
    this.curX = 0;
    this.curY = 0;

    for (let i = 0; i < MAX_MOTES; i++) {
      this.motes[i].x = this.rng() * ctx.w;
      this.motes[i].y = this.rng() * ctx.h;
    }

    this.generateCourse(ctx.w, ctx.h);

    ctx.r.camX = ctx.w / 2;
    ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1;
    ctx.r.camRot = 0;

    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private revive() {
    this.over = false;
    this.overT = 0;
    this.timeLeft = 20;
    this.hasMoved = false;
    this.clearGesture();
  }

  private pondBounds(w: number, h: number) {
    return {
      left: 26,
      right: Math.max(120, w - 26),
      top: 54,
      bottom: Math.max(140, h - 26),
    };
  }

  private generateCourse(w: number, h: number) {
    const count = Math.min(6, 3 + this.stage);
    const padX = Math.min(58, w * 0.14);
    const left = Math.max(46, padX);
    const right = Math.max(left + 60, w - padX);
    const top = 74;
    const bottom = Math.max(top + 80, h - 48);

    this.buoys.length = 0;
    this.nextBuoy = 0;

    // На 2+ этапах появляется мягкое течение пруда
    if (this.stage >= 2) {
      const ca = this.rng() * TAU;
      const cs = Math.min(22, 10 + this.stage * 2.5);
      this.curX = Math.cos(ca) * cs;
      this.curY = Math.sin(ca) * cs;
    } else {
      this.curX = 0;
      this.curY = 0;
    }

    const minSep = Math.min(82, Math.min(right - left, bottom - top) * 0.34);
    const maxStep = Math.max(150, Math.hypot(right - left, bottom - top) * 0.52);

    let prevX = this.bx;
    let prevY = this.by;

    for (let i = 0; i < count; i++) {
      let bestX = (left + right) * 0.5;
      let bestY = (top + bottom) * 0.5;
      let bestScore = -1;

      for (let attempt = 0; attempt < 48; attempt++) {
        const cx = left + this.rng() * (right - left);
        const cy = top + this.rng() * (bottom - top);

        const dBoat = Math.hypot(cx - this.bx, cy - this.by);
        if (i === 0 && dBoat < 92) continue;
        if (dBoat < 64) continue;

        const dPrev = Math.hypot(cx - prevX, cy - prevY);
        if (dPrev < minSep || dPrev > maxStep) continue;

        let nearest = dBoat;
        let overlaps = false;
        for (let j = 0; j < this.buoys.length; j++) {
          const d = Math.hypot(cx - this.buoys[j].x, cy - this.buoys[j].y);
          if (d < minSep) { overlaps = true; break; }
          if (d < nearest) nearest = d;
        }
        if (overlaps) continue;

        // Предпочитаем хорошо разнесённые точки, не прижатые к самым краям
        const edgeMargin = Math.min(cx - left, right - cx, cy - top, bottom - cy);
        const candidateScore = nearest + edgeMargin * 0.4;
        if (candidateScore > bestScore) {
          bestScore = candidateScore;
          bestX = cx;
          bestY = cy;
        }
      }

      // Надёжный запасной вариант, если поле очень узкое
      if (bestScore < 0) {
        const angle = (i / count) * TAU + 0.5;
        bestX = clamp((left + right) * 0.5 + Math.cos(angle) * (right - left) * 0.32, left, right);
        bestY = clamp((top + bottom) * 0.5 + Math.sin(angle) * (bottom - top) * 0.32, top, bottom);
      }

      this.buoys.push({
        x: bestX,
        y: bestY,
        r: 18,
        order: i + 1,
        passed: false,
        pulse: i * 0.9,
      });
      prevX = bestX;
      prevY = bestY;
    }

    // Повернём нос кораблика примерно к первому буйку для читаемого старта
    if (this.buoys.length > 0 && !this.hasMoved) {
      this.angle = Math.atan2(this.buoys[0].y - this.by, this.buoys[0].x - this.bx);
    }
  }

  private handleStroke(
    ctx: SceneContext,
    kind: 'down' | 'move' | 'up' | 'cancel',
    nx: number,
    ny: number,
    pressure: number,
  ) {
    if (ctx.scene !== this.name || this.shell.phase !== 'playing' || this.over) {
      this.clearGesture();
      return;
    }

    const px = clamp(nx, 0, 1) * ctx.w;
    const py = clamp(ny, 0, 1) * ctx.h;

    if (kind === 'cancel') {
      this.clearGesture();
      return;
    }

    if (kind === 'down') {
      // Зона кнопки паузы в правом верхнем углу не должна порождать ветер
      if (px >= ctx.w - 74 && py <= 74) return;

      const distToBoat = Math.hypot(px - this.bx, py - this.by);
      if (distToBoat > CATCH_RADIUS) {
        this.catchMissT = 0.38;
        return;
      }

      this.strokeActive = true;
      this.strokeStartX = px;
      this.strokeStartY = py;
      this.strokeEndX = px;
      this.strokeEndY = py;
      this.strokePressure = clamp(pressure, 0, 1);
      this.strokeCount = 1;
      this.strokePtsX[0] = px;
      this.strokePtsY[0] = py;
      return;
    }

    if (!this.strokeActive) return;

    if (kind === 'move') {
      this.strokeEndX = px;
      this.strokeEndY = py;
      this.strokePressure = clamp(pressure, 0, 1);
      const lastIdx = this.strokeCount - 1;
      const dx = px - this.strokePtsX[lastIdx];
      const dy = py - this.strokePtsY[lastIdx];
      if (dx * dx + dy * dy >= 25) {
        if (this.strokeCount < MAX_STROKE_PTS) {
          this.strokePtsX[this.strokeCount] = px;
          this.strokePtsY[this.strokeCount] = py;
          this.strokeCount++;
        } else {
          this.strokePtsX[MAX_STROKE_PTS - 1] = px;
          this.strokePtsY[MAX_STROKE_PTS - 1] = py;
        }
      }
      return;
    }

    if (kind === 'up') {
      this.strokeEndX = px;
      this.strokeEndY = py;
      const dx = this.strokeEndX - this.strokeStartX;
      const dy = this.strokeEndY - this.strokeStartY;
      const dist = Math.hypot(dx, dy);
      const p = this.strokePressure;
      const sx = this.strokeStartX;
      const sy = this.strokeStartY;
      const ex = this.strokeEndX;
      const ey = this.strokeEndY;

      this.clearGesture();

      // Нулевое/крошечное нажатие на месте не должно создавать ветер
      if (dist < MIN_FLICK_DIST) return;

      const dirX = dx / dist;
      const dirY = dy / dist;
      const strength = clamp((dist - MIN_FLICK_DIST) / (MAX_FLICK_DIST - MIN_FLICK_DIST), 0.14, 1);
      const impulse = MIN_IMPULSE + strength * (MAX_IMPULSE - MIN_IMPULSE);

      this.vx += dirX * impulse;
      this.vy += dirY * impulse;
      const spd = Math.hypot(this.vx, this.vy);
      if (spd > MAX_SPEED) {
        this.vx = (this.vx / spd) * MAX_SPEED;
        this.vy = (this.vy / spd) * MAX_SPEED;
      }

      this.hasMoved = true;

      this.spawnGust(sx, sy, ex, ey, strength, p);
      this.spawnRipple(this.bx, this.by, 38 + strength * 22, COL_PAPER);
      for (let i = 0; i < 8; i++) {
        const f = 0.2 + (i / 8) * 0.7;
        const px0 = sx + dx * f + (Math.random() - 0.5) * 14;
        const py0 = sy + dy * f + (Math.random() - 0.5) * 14;
        const v = (90 + strength * 160) * (0.6 + Math.random() * 0.5);
        ctx.r.spawn(px0, py0, dirX * v, dirY * v, 0.35 + Math.random() * 0.25, 2 + strength * 1.5, i % 2 === 0 ? COL_SEAGLASS : COL_PAPER, { drag: 2.8 });
      }
      ctx.audio.boost();
    }
  }

  private spawnRipple(x: number, y: number, maxR: number, color: string) {
    const idx = this.rippleCount;
    this.rippleCount = (this.rippleCount + 1) % MAX_RIPPLES;
    const rp = this.ripples[idx];
    rp.x = x;
    rp.y = y;
    rp.r = 6;
    rp.maxR = maxR;
    rp.life = 0.75;
    rp.maxLife = 0.75;
    rp.color = color;
  }
  private spawnGust(x0: number, y0: number, x1: number, y1: number, strength: number, pressure: number) {
    const idx = this.gustCount;
    this.gustCount = (this.gustCount + 1) % MAX_GUSTS;
    const g = this.gusts[idx];
    g.x0 = x0;
    g.y0 = y0;
    g.x1 = x1;
    g.y1 = y1;
    g.life = 0.65;
    g.maxLife = 0.65;
    g.strength = strength;
    g.pressure = pressure;
  }

  update(ctx: SceneContext, dt: number) {
    const playing = this.shell.update(ctx, dt);
    if (!playing) {
      this.clearGesture();
      return;
    }

    this.t += dt;
    if (this.catchMissT > 0) this.catchMissT = Math.max(0, this.catchMissT - dt);
    if (this.stageBannerT > 0) this.stageBannerT = Math.max(0, this.stageBannerT - dt);

    if (this.over) {
      this.overT += dt;
      if (this.overT > 0.75) {
        this.shell.finish(ctx, {
          title: 'РЕГАТА ЗАВЕРШЕНА',
          score: this.score,
          note: `этап ${this.stage} · буйков ${this.buoysCleared}`,
        });
      }
      return;
    }

    // Нельзя проиграть до первого корректного порыва ветра
    if (this.hasMoved) {
      this.timeLeft = Math.max(0, this.timeLeft - dt);
      if (this.timeLeft <= 0) {
        this.over = true;
        this.overT = 0;
        this.clearGesture();
        ctx.audio.fail();
        return;
      }
    }

    if (this.streakTimer > 0) {
      this.streakTimer -= dt;
      if (this.streakTimer <= 0) this.streak = 0;
    }

    // Физика лодки: течение + гидродинамическое сопротивление
    this.pbx = this.bx;
    this.pby = this.by;

    if (this.hasMoved) {
      this.vx += this.curX * dt;
      this.vy += this.curY * dt;
    }

    const drag = Math.exp(-WATER_DRAG * dt);
    this.vx *= drag;
    this.vy *= drag;
    if (Math.hypot(this.vx, this.vy) < 2) {
      this.vx = 0;
      this.vy = 0;
    }

    this.bx += this.vx * dt;
    this.by += this.vy * dt;

    // Мягкие берега пруда
    const bounds = this.pondBounds(ctx.w, ctx.h);
    let bounced = false;
    if (this.bx < bounds.left + BOAT_R) {
      this.bx = bounds.left + BOAT_R;
      this.vx = Math.abs(this.vx) * 0.45;
      bounced = true;
    } else if (this.bx > bounds.right - BOAT_R) {
      this.bx = bounds.right - BOAT_R;
      this.vx = -Math.abs(this.vx) * 0.45;
      bounced = true;
    }
    if (this.by < bounds.top + BOAT_R) {
      this.by = bounds.top + BOAT_R;
      this.vy = Math.abs(this.vy) * 0.45;
      bounced = true;
    } else if (this.by > bounds.bottom - BOAT_R) {
      this.by = bounds.bottom - BOAT_R;
      this.vy = -Math.abs(this.vy) * 0.45;
      bounced = true;
    }
    if (bounced) {
      this.spawnRipple(this.bx, this.by, 34, COL_SEAGLASS);
      ctx.audio.bounce(0.75);
    }

    // Поворот и крен бумажного кораблика
    const speed = Math.hypot(this.vx, this.vy);
    if (speed > 12) {
      const targetAngle = Math.atan2(this.vy, this.vx);
      const prevAngle = this.angle;
      this.angle = angleLerp(this.angle, targetAngle, 1 - Math.exp(-9 * dt));
      const turnRate = clamp((this.angle - prevAngle) * 18, -1, 1);
      this.bank = damp(this.bank, turnRate * 0.28, 0.1, dt);

      this.wakeAccum += speed * dt;
      if (this.wakeAccum >= 26) {
        this.wakeAccum = 0;
        this.spawnRipple(
          this.bx - Math.cos(this.angle) * 12,
          this.by - Math.sin(this.angle) * 12,
          24 + Math.min(18, speed * 0.04),
          COL_SEAGLASS,
        );
      }
    } else {
      this.bank = damp(this.bank, 0, 0.12, dt);
    }

    // Проверка прохождения очередного буйка (с непрерывным сегментом)
    const target = this.buoys[this.nextBuoy];
    if (target && !target.passed) {
      const hitR = target.r + BOAT_R + 4;
      if (segmentHitsCircle(this.pbx, this.pby, this.bx, this.by, target.x, target.y, hitR)) {
        target.passed = true;
        this.buoysCleared++;
        this.streak = Math.min(5, this.streak + 1);
        this.streakTimer = 4.2;

        const gain = 100 + this.stage * 25 + (this.streak > 1 ? (this.streak - 1) * 50 : 0);
        this.score += gain;
        ctx.save.coins += 1;
        this.timeLeft = Math.min(55, this.timeLeft + 3.5);

        this.spawnRipple(target.x, target.y, 58, COL_ACCENT);
        ctx.r.burst(target.x, target.y, 14, 170, COL_SEAGLASS, 0.55);
        ctx.r.popup(
          target.x,
          target.y - 20,
          this.streak > 1 ? `+${gain} ×${this.streak}` : `+${gain}`,
          this.streak >= 3 ? COL_APRICOT : COL_SEAGLASS,
          this.streak >= 3 ? 17 : 15,
        );
        ctx.audio.pickup();
        ctx.input.vibrate(14);

        this.nextBuoy++;
        if (this.nextBuoy >= this.buoys.length) {
          // Этап пройден!
          this.stage++;
          const stageBonus = 250 + this.stage * 50;
          this.score += stageBonus;
          ctx.save.coins += 3;
          this.timeLeft = Math.min(55, this.timeLeft + 10);
          this.stageBannerT = 1.6;
          ctx.r.flash(COL_SEAGLASS, 0.15);
          ctx.r.popup(ctx.w * 0.5, ctx.h * 0.36, `ЭТАП ${this.stage}  +${stageBonus}`, COL_PAPER, 20);
          ctx.audio.win();
          this.generateCourse(ctx.w, ctx.h);
        }
      }
    }

    // Обновление волн на воде
    for (let i = 0; i < this.rippleCount; i++) {
      const rp = this.ripples[i];
      rp.life -= dt;
      if (rp.life <= 0) {
        this.ripples[i] = this.ripples[this.rippleCount - 1];
        this.ripples[this.rippleCount - 1] = rp;
        this.rippleCount--;
        i--;
        continue;
      }
      const prog = 1 - rp.life / rp.maxLife;
      rp.r = 6 + (rp.maxR - 6) * (1 - (1 - prog) * (1 - prog));
    }

    // Обновление следов ветра
    for (let i = 0; i < this.gustCount; i++) {
      const g = this.gusts[i];
      g.life -= dt;
      if (g.life <= 0) {
        this.gusts[i] = this.gusts[this.gustCount - 1];
        this.gusts[this.gustCount - 1] = g;
        this.gustCount--;
        i--;
      }
    }

    // Дрейф водных пылинок (показывают направление течения)
    for (let i = 0; i < MAX_MOTES; i++) {
      const m = this.motes[i];
      m.x += (this.curX * 0.85 + Math.sin(this.t * 0.9 + m.phase) * 4) * dt;
      m.y += (this.curY * 0.85 + Math.cos(this.t * 0.8 + m.phase) * 3) * dt;
      if (m.x < 0) m.x += ctx.w;
      if (m.x > ctx.w) m.x -= ctx.w;
      if (m.y < 0) m.y += ctx.h;
      if (m.y > ctx.h) m.y -= ctx.h;
    }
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


  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w;
    const h = ctx.h;

    const pond = this.ensurePondCache(w, h, r.dpr);
    r.ui();
    g.drawImage(pond, 0, 0, w, h);
    r.restore();

    r.camera();

    // Дрейфующие водные пылинки
    g.fillStyle = 'rgba(160, 242, 219, 0.28)';
    for (let i = 0; i < MAX_MOTES; i++) {
      const m = this.motes[i];
      g.beginPath();
      g.arc(m.x, m.y, m.size, 0, TAU);
      g.fill();
    }

    // Волны и кильватерная рябь
    for (let i = 0; i < this.rippleCount; i++) {
      const rp = this.ripples[i];
      const a = clamp(rp.life / rp.maxLife, 0, 1);
      g.globalAlpha = a * 0.55;
      g.strokeStyle = rp.color;
      g.lineWidth = 1.5 + a;
      g.beginPath();
      g.arc(rp.x, rp.y, rp.r, 0, TAU);
      g.stroke();
    }
    g.globalAlpha = 1;

    const bx = this.pbx + (this.bx - this.pbx) * alpha;
    const by = this.pby + (this.by - this.pby) * alpha;

    // Направляющий пунктир от лодки к текущему буйку (едва заметный, помогает глазу)
    const target = this.buoys[this.nextBuoy];
    if (target) {
      g.save();
      g.strokeStyle = 'rgba(255, 156, 130, 0.22)';
      g.lineWidth = 1.5;
      g.setLineDash([5, 9]);
      g.lineDashOffset = -this.t * 28;
      g.beginPath();
      g.moveTo(bx, by);
      g.lineTo(target.x, target.y);
      g.stroke();
      g.restore();
    }

    // Буйки (сначала пройденные и будущие, затем активный поверх)
    for (let i = 0; i < this.buoys.length; i++) {
      if (i === this.nextBuoy) continue;
      this.drawBuoy(r, this.buoys[i], false);
    }
    if (target) this.drawBuoy(r, target, true);

    // Зона захвата ветра вокруг лодки
    const surf = ctx.input.surface;
    const hoverInWorldX = surf.x * w;
    const hoverInWorldY = surf.y * h;
    const hoveringNear =
      surf.phase === 'hover' &&
      Math.hypot(hoverInWorldX - bx, hoverInWorldY - by) <= CATCH_RADIUS;

    g.save();
    const catchAlpha = this.strokeActive
      ? 0.65
      : this.catchMissT > 0
        ? 0.55 + Math.sin(this.t * 28) * 0.25
        : hoveringNear
          ? 0.52
          : !this.hasMoved
            ? 0.36 + Math.sin(this.t * 3.5) * 0.1
            : 0.2;
    g.strokeStyle = this.strokeActive
      ? COL_ACCENT
      : hoveringNear
        ? COL_APRICOT
        : COL_SEAGLASS;
    g.globalAlpha = catchAlpha;
    g.lineWidth = this.strokeActive || hoveringNear ? 2 : 1.25;
    g.setLineDash([7, 7]);
    g.lineDashOffset = -this.t * 14;
    g.beginPath();
    g.arc(bx, by, CATCH_RADIUS, 0, TAU);
    g.stroke();
    g.restore();

    // Прошедшие порывы ветра
    for (let i = 0; i < this.gustCount; i++) {
      const gu = this.gusts[i];
      const a = clamp(gu.life / gu.maxLife, 0, 1);
      this.drawWindRibbon(g, gu.x0, gu.y0, gu.x1, gu.y1, gu.strength, gu.pressure, a * 0.85, false);
    }

    // Активный росчерк ветра (пока перо касается стекла)
    if (this.strokeActive) {
      const dx = this.strokeEndX - this.strokeStartX;
      const dy = this.strokeEndY - this.strokeStartY;
      const dist = Math.hypot(dx, dy);
      const strength = dist >= MIN_FLICK_DIST
        ? clamp((dist - MIN_FLICK_DIST) / (MAX_FLICK_DIST - MIN_FLICK_DIST), 0.14, 1)
        : 0;
      this.drawWindStrokeTrail(g, strength, this.strokePressure);
    }

    // Бумажный кораблик с гранями сгибов
    this.drawPaperBoat(r, bx, by);

    // Эффект наведения пера (ТОЛЬКО при phase === 'hover', никогда не создаёт ветер)
    if (surf.phase === 'hover' && !this.strokeActive && this.shell.phase === 'playing') {
      r.ring(
        hoverInWorldX,
        hoverInWorldY,
        hoveringNear ? 12 : 9,
        hoveringNear ? 'rgba(255, 174, 115, 0.78)' : 'rgba(160, 242, 219, 0.45)',
        1.5,
      );
    }

    r.drawParticles();
    r.restore();

    r.drawPopups();
    this.renderHud(ctx);
    this.shell.render(ctx);
  }

  private drawBuoy(r: SceneContext['r'], b: Buoy, active: boolean) {
    const g = r.ctx;
    g.save();
    g.translate(b.x, b.y);

    if (b.passed) {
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

  private drawPaperBoat(r: SceneContext['r'], x: number, y: number) {
    const g = r.ctx;
    const speed = Math.hypot(this.vx, this.vy);

    g.save();
    g.translate(x, y);
    g.rotate(this.angle);

    // Тень на воде
    g.fillStyle = 'rgba(7, 21, 32, 0.45)';
    g.beginPath();
    g.moveTo(22, 4);
    g.lineTo(-14, -12);
    g.lineTo(-10, 4);
    g.lineTo(-14, 15);
    g.closePath();
    g.fill();

    // Лёгкий крен при повороте
    const scaleY = 1 - Math.abs(this.bank) * 0.25;
    g.scale(1, scaleY);

    // Левый борт корпуса (чуть темнее для объёма сгиба)
    g.fillStyle = '#D5E2DA';
    g.beginPath();
    g.moveTo(21, 0);
    g.lineTo(-15, -12);
    g.lineTo(-10, 0);
    g.closePath();
    g.fill();

    // Правый борт корпуса (белая калька)
    g.fillStyle = COL_PAPER;
    g.beginPath();
    g.moveTo(21, 0);
    g.lineTo(-10, 0);
    g.lineTo(-15, 12);
    g.closePath();
    g.fill();

    // Внутренний сгиб лодочки
    g.fillStyle = '#A9C2BC';
    g.beginPath();
    g.moveTo(12, 0);
    g.lineTo(-10, -5);
    g.lineTo(-7, 0);
    g.lineTo(-10, 5);
    g.closePath();
    g.fill();

    // Центральный треугольный парус-грань
    g.fillStyle = '#FFFFFF';
    g.beginPath();
    g.moveTo(9, 0);
    g.lineTo(-5, -8);
    g.lineTo(-4, 0);
    g.closePath();
    g.fill();

    g.fillStyle = '#FFD7C4';
    g.beginPath();
    g.moveTo(9, 0);
    g.lineTo(-4, 0);
    g.lineTo(-5, 8);
    g.closePath();
    g.fill();

    // Чёткие линии сгибов бумаги
    g.strokeStyle = 'rgba(16, 40, 58, 0.35)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(21, 0);
    g.lineTo(-10, 0);
    g.moveTo(21, 0);
    g.lineTo(-15, -12);
    g.lineTo(-10, 0);
    g.lineTo(-15, 12);
    g.closePath();
    g.stroke();

    // Вымпел на носу, колеблется от скорости
    const flutter = Math.sin(this.t * (8 + speed * 0.04)) * Math.min(4, 1 + speed * 0.012);
    g.fillStyle = COL_ACCENT;
    g.beginPath();
    g.moveTo(9, 0);
    g.lineTo(2, -2.5 + flutter * 0.4);
    g.lineTo(3, 1.5 + flutter * 0.4);
    g.closePath();
    g.fill();

    g.restore();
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
      g.strokeStyle = COL_SEAGLASS;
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
      g.strokeStyle = preview ? COL_APRICOT : COL_SEAGLASS;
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
    const { r } = ctx;
    const w = ctx.w;
    const h = ctx.h;

    r.ui();

    // Левая верхняя плашка: счёт и прогресс по буйкам
    const leftW = Math.min(168, Math.max(122, w * 0.42));
    r.panel(12, 12, leftW, 42, 12, 0.65);
    r.text(String(this.score), 22, 27, 18, COL_PAPER, 'left', 800);
    r.text(
      `ЭТАП ${this.stage} · ${Math.min(this.nextBuoy + 1, this.buoys.length)}/${this.buoys.length}`,
      22,
      43,
      10.5,
      COL_SEAGLASS,
      'left',
      600,
    );

    // Верхняя центральная плашка: таймер регаты (не сдвигается под кнопку паузы)
    const timerW = w < 420 ? 78 : 92;
    const minX = 12 + leftW + 8;
    const maxX = Math.max(minX, w - 74 - timerW - 8);
    const timerX = clamp(w * 0.5 - timerW * 0.5, minX, maxX);
    const urgent = this.hasMoved && this.timeLeft < 8;
    r.panel(timerX, 12, timerW, 38, 12, 0.65);
    r.text(
      `${this.timeLeft.toFixed(1)}с`,
      timerX + timerW * 0.5,
      27,
      16,
      urgent ? COL_ACCENT : COL_PAPER,
      'center',
      800,
    );
    r.bar(timerX + 10, 42, timerW - 20, 4, this.timeLeft / 40, urgent ? COL_ACCENT : COL_SEAGLASS);

    // Подсказка до первого хода
    if (!this.hasMoved && this.shell.phase === 'playing') {
      const msg = 'Проведи ветер от лодки к бую 1';
      const pw = Math.min(w - 28, r.textWidth(msg, 12.5, 600) + 28);
      r.panel((w - pw) * 0.5, h - 46, pw, 32, 12, 0.72);
      r.text(msg, w * 0.5, h - 30, 12.5, COL_PAPER, 'center', 600);
    }

    if (this.stageBannerT > 0) {
      const a = clamp(this.stageBannerT, 0, 1);
      r.ctx.globalAlpha = a;
      r.label(`ЭТАП ${this.stage}`, w * 0.5, h * 0.24, 24, COL_SEAGLASS, 'center', 800);
      r.ctx.globalAlpha = 1;
    }

    r.restore();
  }
}
