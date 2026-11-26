import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { clamp, lerp, makeRng, TAU } from '../core/math';

interface NormPt {
  x: number;
  y: number;
  s: number;
}

interface Seam {
  pts: NormPt[];
  totalS: number;
  sealedS: number;
  done: boolean;
  /** Давление пера на запечатанных отрезках — влияет только на толщину и блеск золота. */
  pressures: number[];
}

interface PlateSpec {
  motif: number;
  rimColor: string;
  cobaltDark: string;
  cobaltMid: string;
  cobaltLight: string;
  seams: Seam[];
}

interface Layout {
  w: number;
  h: number;
  cx: number;
  cy: number;
  r: number;
}

const ROUND_TIME = 90;
const SUBSTEP_PX = 6;
const TRACK_TOLERANCE_PX = 24;
const REACQUIRE_RADIUS_PX = 30;
const OFF_TRACK_LIMIT_PX = 36;
const TINY_STROKE_PX = 4;
const MAX_FORWARD_STEP_PX = 28;
const MAX_BACK_STEP_PX = 16;

const PALETTE = {
  bgTop: '#0E2231',
  bgBot: '#143245',
  tableMat: '#112A3B',
  tableRim: '#245568',
  seaGlass: '#A0F2DB',
  paper: '#EBF2EA',
  gold: '#F2C278',
  goldBright: '#FFE7AE',
  goldCore: '#FFF8DF',
  lacquer: '#472914',
  apricot: '#FFAE73',
  coral: '#FF7D7D',
  ivoryLight: '#F7F2E8',
  ivoryMid: '#EAE2D3',
  ivoryEdge: '#CFC4AE',
  crackCore: '#0E2231',
  crackChip: '#C7BCA6',
};

/**
 * КИНЦУГИ — тактильная реставрация фарфора золотом.
 *
 * Правила:
 * - Взаимодействие только через контактное перо/стилус/мышь (`onStroke`),
 *   наведение (hover) ничего не чинит и не нажимает.
 * - Трещины проходятся последовательно от золотой стартовой точки;
 *   перепрыгнуть разрыв или срезать путь редкими точками нельзя.
 * - Отрыв пера и возврат на линию сохраняют прогресс; выход за линию
 *   мягко прерывает штрих без обнуления шва.
 */
export class Inlay implements Scene {
  name = 'inlay';

  private shell = new Shell('inlay', () => {
    if (this.ctxRef) this.resetRun(this.ctxRef);
  });

  private ctxRef: SceneContext | null = null;
  private unsubStroke: (() => void) | null = null;

  private score = 0;
  private timeLeft = ROUND_TIME;
  private stage = 1;
  private activeSeamIdx = 0;
  private plateClearT = 0;
  private combo = 0;
  private mistakes = 0;
  private totalPlates = 0;
  private totalSeams = 0;

  private plate!: PlateSpec;

  // Состояние активного штриха
  private strokeActive = false;
  private lastX = 0;
  private lastY = 0;
  private strokeDist = 0;
  private offTrackDist = 0;
  private currentPressure = 0.55;

  // Визуальная обратная связь
  private hintText = 'Ведите перо от золотой точки по трещине';
  private hintColor = PALETTE.paper;
  private hintTimer = 0;
  private slipFxT = 0;
  private slipFxX = 0;
  private slipFxY = 0;
  private frontierPulseT = 0;
  private seamFlashT = 0;

  // Кэш статичного стола и фарфоровой тарелки (перерисовывается только при смене стадии или размера)
  private cacheCanvas: HTMLCanvasElement | null = null;
  private cacheKey = '';

  constructor() {
    this.shell.score = () => Math.floor(this.score);
  }

  enter(ctx: SceneContext): void {
    this.ctxRef = ctx;
    this.unsubStroke?.();
    this.unsubStroke = ctx.input.onStroke((kind, x, y, pressure) => {
      this.handleStroke(ctx, kind, x, y, pressure);
    });
    this.resetRun(ctx);
  }

  exit(_ctx: SceneContext): void {
    this.unsubStroke?.();
    this.unsubStroke = null;
    this.clearActiveStroke();
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext): void {
    this.clearActiveStroke();
    this.shell.pause(ctx);
  }

  private resetRun(ctx: SceneContext): void {
    this.score = 0;
    this.timeLeft = ROUND_TIME;
    this.stage = 1;
    this.combo = 0;
    this.mistakes = 0;
    this.totalPlates = 0;
    this.totalSeams = 0;
    this.plateClearT = 0;
    this.slipFxT = 0;
    this.frontierPulseT = 0;
    this.seamFlashT = 0;
    this.clearActiveStroke();
    this.loadStage(1);
    this.setHint('Ведите перо от золотой точки по трещине', PALETTE.paper, 0);
    this.shell.begin(ctx, 3);
  }

  private clearActiveStroke(): void {
    this.strokeActive = false;
    this.strokeDist = 0;
    this.offTrackDist = 0;
  }

  private setHint(text: string, color = PALETTE.paper, duration = 2.2): void {
    this.hintText = text;
    this.hintColor = color;
    this.hintTimer = duration;
  }

  private layout(w: number, h: number): Layout {
    // Верхний левый край: счёт/время, верхний правый: кнопка паузы Shell (76x76), низ: подсказка.
    const topPad = h < 420 ? 58 : 72;
    const botPad = h < 420 ? 36 : 46;
    const sidePad = w < 420 ? 16 : 24;
    const safeW = Math.max(120, w - sidePad * 2);
    const safeH = Math.max(120, h - topPad - botPad);
    const r = clamp(Math.min(safeW, safeH) * 0.46, 72, 210);
    const cx = w * 0.5;
    const cy = topPad + safeH * 0.5;
    return { w, h, cx, cy, r };
  }

  private loadStage(stageNum: number): void {
    this.stage = stageNum;
    this.activeSeamIdx = 0;
    this.plate = buildPlate(stageNum);
    this.cacheKey = '';
  }

  update(ctx: SceneContext, dt: number): void {
    const playing = this.shell.update(ctx, dt);
    if (!playing) {
      this.clearActiveStroke();
      return;
    }
    if (this.slipFxT > 0) this.slipFxT = Math.max(0, this.slipFxT - dt);
    if (this.frontierPulseT > 0) this.frontierPulseT = Math.max(0, this.frontierPulseT - dt);
    if (this.seamFlashT > 0) this.seamFlashT = Math.max(0, this.seamFlashT - dt);
    if (this.hintTimer > 0) {
      this.hintTimer -= dt;
      if (this.hintTimer <= 0) {
        this.setHint('Ведите перо от золотой точки по трещине', PALETTE.paper, 0);
      }
    }

    if (this.plateClearT > 0) {
      this.plateClearT -= dt;
      if (this.plateClearT <= 0) {
        this.loadStage(this.stage + 1);
        this.setHint(`Чаша ${this.stage}: соедините разломы`, PALETTE.seaGlass, 2.2);
      }
      return;
    }

    this.timeLeft = Math.max(0, this.timeLeft - dt);
    if (this.timeLeft <= 0) {
      this.clearActiveStroke();
      ctx.audio.fail();
      const note = `чаш: ${this.totalPlates} · швов: ${this.totalSeams} · срывов: ${this.mistakes}`;
      this.shell.finish(ctx, {
        title: this.totalPlates > 0 ? 'РЕСТАВРАЦИЯ ЗАВЕРШЕНА' : 'ВРЕМЯ ВЫШЛО',
        score: Math.floor(this.score),
        note,
        win: this.totalPlates >= 3,
      });
    }
  }

  private handleStroke(
    ctx: SceneContext,
    kind: 'down' | 'move' | 'up' | 'cancel',
    nx: number,
    ny: number,
    pressure: number
  ): void {
    if (this.shell.phase !== 'playing' || this.plateClearT > 0) {
      if (kind === 'cancel' || kind === 'up') this.clearActiveStroke();
      return;
    }

    const px = nx * ctx.w;
    const py = ny * ctx.h;
    const lay = this.layout(ctx.w, ctx.h);
    const seam = this.plate.seams[this.activeSeamIdx];
    if (!seam || seam.done) {
      this.clearActiveStroke();
      return;
    }

    this.currentPressure = clamp(pressure > 0 ? pressure : 0.55, 0.2, 1.0);

    if (kind === 'cancel') {
      this.clearActiveStroke();
      return;
    }

    if (kind === 'up') {
      if (this.strokeActive && this.strokeDist < TINY_STROKE_PX) {
        this.frontierPulseT = 0.55;
      }
      this.clearActiveStroke();
      return;
    }

    if (kind === 'down') {
      const fPt = seamPointAt(seam, seam.sealedS);
      const fx = lay.cx + fPt.x * lay.r;
      const fy = lay.cy + fPt.y * lay.r;
      const dist = Math.hypot(px - fx, py - fy);
      if (dist <= REACQUIRE_RADIUS_PX) {
        this.strokeActive = true;
        this.lastX = px;
        this.lastY = py;
        this.strokeDist = 0;
        this.offTrackDist = 0;
        ctx.audio.tick();
      } else {
        this.clearActiveStroke();
        this.frontierPulseT = 0.75;
        this.slipFxX = px;
        this.slipFxY = py;
        this.slipFxT = 0.35;
        this.setHint('Начните от пульсирующей золотой точки', PALETTE.apricot, 1.6);
      }
      return;
    }

    // kind === 'move'
    if (!this.strokeActive) return;

    const dx = px - this.lastX;
    const dy = py - this.lastY;
    const stepLen = Math.hypot(dx, dy);
    if (stepLen < 0.5) return;

    const steps = Math.max(1, Math.ceil(stepLen / SUBSTEP_PX));
    const subLen = stepLen / steps;
    const tolNorm = TRACK_TOLERANCE_PX / lay.r;
    const maxForwardNorm = MAX_FORWARD_STEP_PX / lay.r;
    const maxBackNorm = MAX_BACK_STEP_PX / lay.r;

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const sx = this.lastX + dx * t;
      const sy = this.lastY + dy * t;
      const u = (sx - lay.cx) / lay.r;
      const v = (sy - lay.cy) / lay.r;

      const sMin = Math.max(0, seam.sealedS - maxBackNorm);
      const sMax = Math.min(seam.totalS, seam.sealedS + maxForwardNorm);
      const match = closestOnSeamWindow(seam, u, v, sMin, sMax);

      if (match.dist <= tolNorm) {
        this.offTrackDist = 0;
        this.strokeDist += subLen;
        if (match.s > seam.sealedS) {
          const prevS = seam.sealedS;
          seam.sealedS = match.s;
          markPressure(seam, prevS, match.s, this.currentPressure);

          const gainedS = match.s - prevS;
          this.score += gainedS * 120;

          if (Math.random() < 0.35) {
            const gpt = seamPointAt(seam, seam.sealedS);
            ctx.r.spawn(
              lay.cx + gpt.x * lay.r,
              lay.cy + gpt.y * lay.r,
              (Math.random() - 0.5) * 45,
              (Math.random() - 0.5) * 45 - 15,
              0.35,
              1.6 + this.currentPressure * 1.4,
              PALETTE.goldBright
            );
          }
        }

        if (seam.sealedS >= seam.totalS - 0.035) {
          this.completeSeam(ctx, lay, seam);
          break;
        }
      } else {
        this.offTrackDist += subLen;
        if (this.offTrackDist > OFF_TRACK_LIMIT_PX) {
          this.mistakes++;
          this.combo = 0;
          this.clearActiveStroke();
          this.slipFxX = sx;
          this.slipFxY = sy;
          this.slipFxT = 0.45;
          this.frontierPulseT = 0.8;
          ctx.audio.bounce(0.65);
          this.setHint('Соскользнули! Вернитесь к золотой точке', PALETTE.coral, 1.8);
          break;
        }
      }
    }

    this.lastX = px;
    this.lastY = py;
  }

  private completeSeam(ctx: SceneContext, lay: Layout, seam: Seam): void {
    seam.sealedS = seam.totalS;
    seam.done = true;
    markPressure(seam, Math.max(0, seam.totalS - 0.08), seam.totalS, this.currentPressure);
    this.clearActiveStroke();

    this.totalSeams++;
    this.combo++;
    const endPt = seamPointAt(seam, seam.totalS);
    const ex = lay.cx + endPt.x * lay.r;
    const ey = lay.cy + endPt.y * lay.r;

    const seamBonus = 150 + this.stage * 40 + Math.min(this.combo, 5) * 25;
    this.score += seamBonus;
    ctx.save.coins += 1;
    this.seamFlashT = 0.45;

    ctx.r.burst(ex, ey, 18, 170, PALETTE.goldBright, 0.55);
    ctx.r.popup(ex, ey - 16, `+${seamBonus}`, PALETTE.goldBright, 16);
    ctx.input.vibrate(18);

    const nextIdx = this.plate.seams.findIndex((s) => !s.done);
    if (nextIdx >= 0) {
      this.activeSeamIdx = nextIdx;
      ctx.audio.pickup();
      this.frontierPulseT = 0.9;
      this.setHint(`Шов скреплён! Переходите к шву ${nextIdx + 1}`, PALETTE.seaGlass, 2.0);
    } else {
      // Вся чаша восстановлена!
      this.totalPlates++;
      const plateBonus = 300 + this.stage * 80;
      const coinGain = 2 + Math.min(3, Math.floor(this.stage / 2));
      this.score += plateBonus;
      ctx.save.coins += coinGain;
      this.timeLeft = Math.min(ROUND_TIME + 15, this.timeLeft + 14);
      this.plateClearT = 1.15;

      ctx.audio.cast();
      ctx.input.vibrate(32);
      ctx.r.flash(PALETTE.goldBright, 0.18);
      ctx.r.burst(lay.cx, lay.cy, 36, 260, PALETTE.gold, 0.8);
      ctx.r.popup(lay.cx, lay.cy - lay.r * 0.25, `ЧАША СПАСЕНА +${plateBonus}`, PALETTE.goldBright, 19);
      ctx.r.popup(lay.cx, lay.cy + 14, `+14 сек · +${coinGain} монет`, PALETTE.seaGlass, 13);
      this.setHint('Идеальный кинцуги! Готовим следующую чашу…', PALETTE.goldBright, 1.3);
    }
  }

  render(ctx: SceneContext, _alpha: number): void {
    const { r } = ctx;
    const g = r.ctx;
    const lay = this.layout(ctx.w, ctx.h);

    this.ensurePlateCache(lay, r.dpr);

    r.ui();
    if (this.cacheCanvas) {
      g.drawImage(this.cacheCanvas, 0, 0, lay.w, lay.h);
    } else {
      r.clear(PALETTE.bgTop);
    }

    // Рисуем все швы (сначала неактивные/выполненные, затем активный поверх)
    for (let i = 0; i < this.plate.seams.length; i++) {
      if (i === this.activeSeamIdx) continue;
      this.drawSeam(ctx, lay, this.plate.seams[i], i, false);
    }
    const active = this.plate.seams[this.activeSeamIdx];
    if (active) {
      this.drawSeam(ctx, lay, active, this.activeSeamIdx, true);
    }

    // Эффект завершения шва или чаши — мягкое золотое сияние поверх
    if (this.seamFlashT > 0) {
      r.glow(lay.cx, lay.cy, lay.r * 0.95, PALETTE.gold, 0.16 * (this.seamFlashT / 0.45));
    }
    if (this.plateClearT > 0) {
      const k = Math.sin((1 - this.plateClearT / 1.15) * Math.PI);
      r.glow(lay.cx, lay.cy, lay.r * 1.15, PALETTE.goldBright, 0.24 * k);
    }

    // Эффект промаха / соскальзывания
    if (this.slipFxT > 0) {
      const t = this.slipFxT / 0.45;
      g.save();
      g.strokeStyle = PALETTE.coral;
      g.globalAlpha = t * 0.85;
      g.lineWidth = 2.5;
      g.beginPath();
      g.arc(this.slipFxX, this.slipFxY, 10 + (1 - t) * 18, 0, TAU);
      g.stroke();
      g.restore();
    }

    // Неинтерактивный маркер наведения стилуса (показывается только при hover, ничего не чинит)
    if (this.shell.phase === 'playing' && ctx.input.surface.phase === 'hover') {
      const hx = ctx.input.surface.x * ctx.w;
      const hy = ctx.input.surface.y * ctx.h;
      g.save();
      g.strokeStyle = PALETTE.seaGlass;
      g.globalAlpha = 0.5;
      g.lineWidth = 1.5;
      g.beginPath();
      g.arc(hx, hy, 7, 0, TAU);
      g.stroke();
      g.restore();
    }

    // Частицы и всплывающие очки
    r.camX = lay.w / 2;
    r.camY = lay.h / 2;
    r.camZoom = 1;
    r.camRot = 0;
    r.camera();
    r.drawParticles();
    r.restore();
    r.drawPopups();

    this.drawHud(ctx, lay);
    r.restore();

    this.shell.render(ctx);
  }

  private drawSeam(ctx: SceneContext, lay: Layout, seam: Seam, idx: number, isActive: boolean): void {
    const g = ctx.r.ctx;
    const { cx, cy, r } = lay;
    const pts = seam.pts;
    if (pts.length < 2) return;

    // 1. Незапечатанная трещина (темная щель + скол эмали)
    if (seam.sealedS < seam.totalS) {
      g.save();
      g.lineCap = 'round';
      g.lineJoin = 'round';

      // Светлый скол по краям трещины
      g.strokeStyle = PALETTE.crackChip;
      g.globalAlpha = isActive ? 0.9 : 0.45;
      g.lineWidth = isActive ? 7.5 : 5.5;
      tracePolyline(g, pts, cx, cy, r, seam.sealedS, seam.totalS);
      g.stroke();

      // Глубокий разлом
      g.strokeStyle = PALETTE.crackCore;
      g.globalAlpha = isActive ? 0.95 : 0.65;
      g.lineWidth = isActive ? 3.8 : 2.6;
      tracePolyline(g, pts, cx, cy, r, seam.sealedS, seam.totalS);
      g.stroke();

      // Анимация направления: бегущие золотистые штрихи по активной трещине
      if (isActive && !seam.done) {
        const dashPhase = (ctx.r.time * 42) % 24;
        g.strokeStyle = PALETTE.goldBright;
        g.globalAlpha = 0.55;
        g.lineWidth = 2;
        g.setLineDash([4, 20]);
        g.lineDashOffset = -dashPhase;
        tracePolyline(g, pts, cx, cy, r, seam.sealedS, seam.totalS);
        g.stroke();
        g.setLineDash([]);
      }
      g.restore();
    }

    // 2. Запечатанная часть: тёмный уруси-грунт + золото с толщиной от давления пера
    if (seam.sealedS > 0.001) {
      g.save();
      g.lineCap = 'round';
      g.lineJoin = 'round';

      // Подложка лака уруси
      g.strokeStyle = PALETTE.lacquer;
      g.lineWidth = 8.2;
      tracePolyline(g, pts, cx, cy, r, 0, seam.sealedS);
      g.stroke();

      // Золото по сегментам (толщина модулируется сохранённым давлением пера)
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (a.s >= seam.sealedS) break;
        const p = seam.pressures[i] ?? 0.55;
        const segEndS = Math.min(b.s, seam.sealedS);
        const frac = b.s > a.s ? clamp((segEndS - a.s) / (b.s - a.s), 0, 1) : 1;
        const bx = lerp(a.x, b.x, frac);
        const by = lerp(a.y, b.y, frac);

        const wGold = 3.2 + p * 3.8;
        g.strokeStyle = PALETTE.gold;
        g.lineWidth = wGold;
        g.beginPath();
        g.moveTo(cx + a.x * r, cy + a.y * r);
        g.lineTo(cx + bx * r, cy + by * r);
        g.stroke();

        g.strokeStyle = PALETTE.goldBright;
        g.lineWidth = wGold * 0.45;
        g.beginPath();
        g.moveTo(cx + a.x * r, cy + a.y * r);
        g.lineTo(cx + bx * r, cy + by * r);
        g.stroke();
      }
      g.restore();
    }

    // 3. Маркер старта / текущей точки шва
    if (!seam.done && this.plateClearT <= 0) {
      const fPt = seamPointAt(seam, seam.sealedS);
      const fx = cx + fPt.x * r;
      const fy = cy + fPt.y * r;

      if (isActive) {
        const pulse = 0.5 + 0.5 * Math.sin(ctx.r.time * 5.2);
        const extra = this.frontierPulseT > 0 ? Math.sin(this.frontierPulseT * Math.PI * 3) * 6 : 0;
        const ringR = (this.strokeActive ? 11 : 13 + pulse * 3) + Math.abs(extra);

        ctx.r.glow(fx, fy, ringR * 2.1, this.strokeActive ? PALETTE.goldBright : PALETTE.gold, 0.35);

        g.save();
        g.strokeStyle = this.strokeActive ? PALETTE.goldCore : PALETTE.goldBright;
        g.lineWidth = 2.4;
        g.beginPath();
        g.arc(fx, fy, ringR, 0, TAU);
        g.stroke();

        g.fillStyle = this.strokeActive ? PALETTE.goldCore : PALETTE.gold;
        g.beginPath();
        g.arc(fx, fy, 5, 0, TAU);
        g.fill();

        // Стрелка направления вдоль трещины
        const nextPt = seamPointAt(seam, Math.min(seam.totalS, seam.sealedS + 0.08));
        const ang = Math.atan2(nextPt.y - fPt.y, nextPt.x - fPt.x);
        const ax = fx + Math.cos(ang) * (ringR + 9);
        const ay = fy + Math.sin(ang) * (ringR + 9);
        g.translate(ax, ay);
        g.rotate(ang);
        g.fillStyle = PALETTE.goldBright;
        g.beginPath();
        g.moveTo(5, 0);
        g.lineTo(-4, -4.5);
        g.lineTo(-4, 4.5);
        g.closePath();
        g.fill();
        g.restore();
      } else {
        // Неактивный будущий шов: компактная метка номера очереди
        g.save();
        g.fillStyle = PALETTE.bgTop;
        g.strokeStyle = PALETTE.tableRim;
        g.lineWidth = 1.6;
        g.beginPath();
        g.arc(fx, fy, 10, 0, TAU);
        g.fill();
        g.stroke();
        ctx.r.text(String(idx + 1), fx, fy + 0.5, 11, PALETTE.paper, 'center', 700);
        g.restore();
      }
    }
  }

  private drawHud(ctx: SceneContext, lay: Layout): void {
    const { r } = ctx;
    const w = lay.w;
    const h = lay.h;
    const compact = w < 440 || h < 360;

    // Левая верхняя плашка: Счёт + Монеты + Чаша/Шов
    const scoreStr = String(Math.floor(this.score));
    const seamInfo = `ЧАША ${this.stage} · ШОВ ${Math.min(this.activeSeamIdx + 1, this.plate.seams.length)}/${this.plate.seams.length}`;
    const leftW = compact ? 152 : 186;
    const leftH = compact ? 42 : 48;
    r.panel(12, 12, leftW, leftH, 13, 0.72);
    r.text(scoreStr, 24, compact ? 27 : 29, compact ? 17 : 20, PALETTE.goldBright, 'left', 800);
    r.text(seamInfo, 24, compact ? 44 : 48, compact ? 9.5 : 10.5, PALETTE.seaGlass, 'left', 700);

    // Монеты справа в левой плашке
    const coinStr = String(ctx.save.coins);
    r.circle(12 + leftW - 14 - r.textWidth(coinStr, 12, 700) - 8, compact ? 26 : 28, 4.5, PALETTE.gold);
    r.text(coinStr, 12 + leftW - 12, compact ? 27 : 29, 12, PALETTE.paper, 'right', 700);

    // Таймер (держится левее правого края с паузой: w - 76)
    const sec = Math.ceil(this.timeLeft);
    const mm = Math.floor(sec / 60);
    const ss = String(sec % 60).padStart(2, '0');
    const timeStr = `${mm}:${ss}`;
    const low = this.timeLeft <= 15;
    const tw = compact ? 66 : 78;
    const th = compact ? 34 : 38;
    const tx = Math.min(w - 76 - tw, Math.max(12 + leftW + 10, w * 0.5 - tw * 0.5));
    r.panel(tx, 12, tw, th, 12, 0.72);
    r.text(
      timeStr,
      tx + tw * 0.5,
      12 + th * 0.5 + 1,
      compact ? 15 : 17,
      low ? PALETTE.coral : PALETTE.paper,
      'center',
      800
    );

    // Нижняя строка цели/подсказки
    const hintSize = compact ? 11.5 : 13;
    const hw = Math.min(w - 24, Math.max(220, r.textWidth(this.hintText, hintSize, 600) + 30));
    const hh = compact ? 26 : 30;
    const hx = (w - hw) * 0.5;
    const hy = h - hh - 8;
    r.panel(hx, hy, hw, hh, 13, 0.68);
    r.text(this.hintText, w * 0.5, hy + hh * 0.5 + 0.5, hintSize, this.hintColor, 'center', 600);
  }

  private ensurePlateCache(lay: Layout, dpr: number): void {
    const key = `${this.stage}:${lay.w.toFixed(1)}:${lay.h.toFixed(1)}:${dpr.toFixed(2)}`;
    if (this.cacheKey === key && this.cacheCanvas) return;
    this.cacheKey = key;

    if (!this.cacheCanvas) this.cacheCanvas = document.createElement('canvas');
    const c = this.cacheCanvas;
    c.width = Math.max(1, Math.round(lay.w * dpr));
    c.height = Math.max(1, Math.round(lay.h * dpr));
    const g = c.getContext('2d');
    if (!g) return;

    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderStaticTableAndPlate(g, lay, this.plate);
  }
}

// ---------------- генерация чаши и трещин ----------------

function buildPlate(stage: number): PlateSpec {
  const rng = makeRng(1337 + stage * 7919);
  const motif = (stage - 1) % 4;
  const seamCount = stage === 1 ? 1 : stage <= 3 ? 2 : 3;

  const seams: Seam[] = [];
  const baseAngles = seamCount === 1
    ? [-0.35]
    : seamCount === 2
      ? [-0.55, 1.35]
      : [-0.65, 1.15, 2.75];

  for (let i = 0; i < seamCount; i++) {
    const a0 = baseAngles[i] + (rng() - 0.5) * 0.35;
    const pts = generateCrackPath(rng, a0, stage, i, seamCount);
    let totalS = 0;
    pts[0].s = 0;
    for (let k = 1; k < pts.length; k++) {
      totalS += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
      pts[k].s = totalS;
    }
    seams.push({
      pts,
      totalS,
      sealedS: 0,
      done: false,
      pressures: new Array(Math.max(1, pts.length - 1)).fill(0.55),
    });
  }

  return {
    motif,
    rimColor: '#1E4C80',
    cobaltDark: '#173E6B',
    cobaltMid: '#2D67A8',
    cobaltLight: '#639CD9',
    seams,
  };
}

function generateCrackPath(
  rng: () => number,
  angle: number,
  stage: number,
  idx: number,
  total: number
): NormPt[] {
  // Строим 5–6 опорных узлов от края чаши (r ≈ 0.76) к противоположной стороне или центру
  const anchors: { x: number; y: number }[] = [];
  const rStart = 0.74;
  const x0 = Math.cos(angle) * rStart;
  const y0 = Math.sin(angle) * rStart;

  const spanAngle = angle + Math.PI + (rng() - 0.5) * (total === 1 ? 0.5 : 0.7);
  const rEnd = total === 1 ? 0.72 : idx === 0 ? 0.68 : 0.62;
  const x1 = Math.cos(spanAngle) * rEnd;
  const y1 = Math.sin(spanAngle) * rEnd;

  const nodes = 5 + Math.min(2, Math.floor(stage / 3));
  const nx = -(y1 - y0);
  const ny = x1 - x0;
  const nLen = Math.hypot(nx, ny) || 1;
  const ux = nx / nLen;
  const uy = ny / nLen;

  const waveAmp = 0.12 + Math.min(0.14, stage * 0.018);
  const sideBias = (idx % 2 === 0 ? 1 : -1) * (total > 1 ? 0.14 : 0);

  for (let i = 0; i <= nodes; i++) {
    const t = i / nodes;
    const bx = lerp(x0, x1, t);
    const by = lerp(y0, y1, t);
    const env = Math.sin(t * Math.PI);
    const jag = (rng() - 0.5) * 2 * waveAmp * env + sideBias * env;
    let px = bx + ux * jag;
    let py = by + uy * jag;
    const rad = Math.hypot(px, py);
    if (rad > 0.77) {
      px = (px / rad) * 0.77;
      py = (py / rad) * 0.77;
    }
    anchors.push({ x: px, y: py });
  }

  // Сглаженная дискретизация (Catmull-Rom) для ровной линии трещины
  const out: NormPt[] = [];
  const sub = 8;
  for (let i = 0; i < anchors.length - 1; i++) {
    const p0 = anchors[Math.max(0, i - 1)];
    const p1 = anchors[i];
    const p2 = anchors[i + 1];
    const p3 = anchors[Math.min(anchors.length - 1, i + 2)];
    for (let j = 0; j < sub; j++) {
      const t = j / sub;
      out.push({
        x: catmull(p0.x, p1.x, p2.x, p3.x, t),
        y: catmull(p0.y, p1.y, p2.y, p3.y, t),
        s: 0,
      });
    }
  }
  const last = anchors[anchors.length - 1];
  out.push({ x: last.x, y: last.y, s: 0 });
  return out;
}

function catmull(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    2 * p1 +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

function seamPointAt(seam: Seam, s: number): { x: number; y: number } {
  const pts = seam.pts;
  if (s <= 0) return pts[0];
  if (s >= seam.totalS) return pts[pts.length - 1];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (s <= b.s) {
      const t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
      return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
    }
  }
  return pts[pts.length - 1];
}

function closestOnSeamWindow(
  seam: Seam,
  u: number,
  v: number,
  sMin: number,
  sMax: number
): { s: number; dist: number } {
  const pts = seam.pts;
  let bestDist = Infinity;
  let bestS = sMin;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (b.s < sMin || a.s > sMax) continue;

    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const len2 = abx * abx + aby * aby;
    let t = len2 > 1e-8 ? ((u - a.x) * abx + (v - a.y) * aby) / len2 : 0;
    t = clamp(t, 0, 1);
    let s = lerp(a.s, b.s, t);
    if (s < sMin) {
      s = sMin;
      t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
    } else if (s > sMax) {
      s = sMax;
      t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 1;
    }
    const px = lerp(a.x, b.x, t);
    const py = lerp(a.y, b.y, t);
    const d = Math.hypot(u - px, v - py);
    if (d < bestDist) {
      bestDist = d;
      bestS = s;
    }
  }

  return { s: bestS, dist: bestDist };
}

function markPressure(seam: Seam, s0: number, s1: number, pressure: number): void {
  const pts = seam.pts;
  for (let i = 0; i < pts.length - 1; i++) {
    if (pts[i + 1].s >= s0 && pts[i].s <= s1) {
      seam.pressures[i] = lerp(seam.pressures[i], pressure, 0.7);
    }
  }
}

function tracePolyline(
  g: CanvasRenderingContext2D,
  pts: NormPt[],
  cx: number,
  cy: number,
  r: number,
  sStart: number,
  sEnd: number
): void {
  if (sEnd <= sStart) return;
  g.beginPath();
  let started = false;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (b.s < sStart || a.s > sEnd) continue;
    const segLen = b.s - a.s;
    const t0 = segLen > 1e-6 ? clamp((sStart - a.s) / segLen, 0, 1) : 0;
    const t1 = segLen > 1e-6 ? clamp((sEnd - a.s) / segLen, 0, 1) : 1;
    const x0 = cx + lerp(a.x, b.x, t0) * r;
    const y0 = cy + lerp(a.y, b.y, t0) * r;
    const x1 = cx + lerp(a.x, b.x, t1) * r;
    const y1 = cy + lerp(a.y, b.y, t1) * r;
    if (!started) {
      g.moveTo(x0, y0);
      started = true;
    }
    g.lineTo(x1, y1);
  }
}

// ---------------- статическая отрисовка стола и фарфора ----------------

function renderStaticTableAndPlate(g: CanvasRenderingContext2D, lay: Layout, plate: PlateSpec): void {
  const { w, h, cx, cy, r } = lay;

  // 1. Фон оптического стола
  const bg = g.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, PALETTE.bgTop);
  bg.addColorStop(1, PALETTE.bgBot);
  g.fillStyle = bg;
  g.fillRect(0, 0, w, h);

  // Тонкая чертёжная сетка стола
  g.save();
  g.strokeStyle = PALETTE.seaGlass;
  g.globalAlpha = 0.055;
  g.lineWidth = 1;
  const step = 32;
  g.beginPath();
  for (let x = (cx % step); x < w; x += step) {
    g.moveTo(x, 0); g.lineTo(x, h);
  }
  for (let y = (cy % step); y < h; y += step) {
    g.moveTo(0, y); g.lineTo(w, y);
  }
  g.stroke();

  // Подложка реставрационного коврика
  g.globalAlpha = 1;
  g.fillStyle = PALETTE.tableMat;
  g.strokeStyle = PALETTE.tableRim;
  g.lineWidth = 2;
  g.beginPath();
  g.arc(cx, cy, r * 1.12, 0, TAU);
  g.fill();
  g.stroke();
  g.restore();

  // 2. Тень под фарфоровой чашей
  g.save();
  const sh = g.createRadialGradient(cx, cy + r * 0.06, r * 0.5, cx, cy + r * 0.06, r * 1.08);
  sh.addColorStop(0, 'rgba(4,10,18,0.55)');
  sh.addColorStop(1, 'rgba(4,10,18,0)');
  g.fillStyle = sh;
  g.beginPath();
  g.arc(cx, cy + r * 0.06, r * 1.08, 0, TAU);
  g.fill();
  g.restore();

  // 3. Корпус чаши (слоновая кость + объёмная глазурь)
  g.save();
  const bodyGrad = g.createRadialGradient(cx - r * 0.22, cy - r * 0.22, r * 0.1, cx, cy, r);
  bodyGrad.addColorStop(0, PALETTE.ivoryLight);
  bodyGrad.addColorStop(0.7, PALETTE.ivoryMid);
  bodyGrad.addColorStop(0.95, PALETTE.ivoryEdge);
  bodyGrad.addColorStop(1, '#B5A88F');
  g.fillStyle = bodyGrad;
  g.beginPath();
  g.arc(cx, cy, r, 0, TAU);
  g.fill();

  // Внутреннее углубление чаши
  const wellGrad = g.createRadialGradient(cx + r * 0.12, cy + r * 0.14, r * 0.1, cx, cy, r * 0.68);
  wellGrad.addColorStop(0, '#FBF8F1');
  wellGrad.addColorStop(0.85, '#EDE5D6');
  wellGrad.addColorStop(1, '#D7CEBC');
  g.fillStyle = wellGrad;
  g.beginPath();
  g.arc(cx, cy, r * 0.68, 0, TAU);
  g.fill();

  // Кобальтовый узор внутри чаши
  g.beginPath();
  g.arc(cx, cy, r * 0.96, 0, TAU);
  g.clip();
  drawCobaltMotif(g, cx, cy, r, plate);

  // Деликатный блик глазури
  g.globalAlpha = 0.22;
  g.fillStyle = '#FFFFFF';
  g.beginPath();
  g.ellipse(cx - r * 0.34, cy - r * 0.34, r * 0.22, r * 0.09, -0.7, 0, TAU);
  g.fill();
  g.restore();
}

function drawCobaltMotif(
  g: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  plate: PlateSpec
): void {
  g.save();
  // Ободковые кольца кобальта
  g.strokeStyle = plate.cobaltDark;
  g.lineWidth = r * 0.026;
  g.beginPath();
  g.arc(cx, cy, r * 0.92, 0, TAU);
  g.stroke();

  g.strokeStyle = plate.cobaltMid;
  g.lineWidth = r * 0.012;
  g.beginPath();
  g.arc(cx, cy, r * 0.72, 0, TAU);
  g.stroke();

  // Орнамент борта
  const petals = plate.motif === 1 ? 16 : 12;
  g.strokeStyle = plate.cobaltMid;
  g.fillStyle = plate.cobaltLight;
  g.lineWidth = r * 0.012;

  for (let i = 0; i < petals; i++) {
    const a = (i / petals) * TAU;
    const px = cx + Math.cos(a) * r * 0.82;
    const py = cy + Math.sin(a) * r * 0.82;

    if (plate.motif === 0) {
      // Волны
      g.beginPath();
      g.arc(px, py, r * 0.08, a + Math.PI * 0.5, a + Math.PI * 1.5);
      g.stroke();
    } else if (plate.motif === 1) {
      // Лепестки лотоса
      g.save();
      g.translate(px, py);
      g.rotate(a);
      g.globalAlpha = 0.35;
      g.beginPath();
      g.ellipse(0, 0, r * 0.055, r * 0.026, 0, 0, TAU);
      g.fill();
      g.globalAlpha = 0.85;
      g.stroke();
      g.restore();
    } else if (plate.motif === 2) {
      // Геометрический меандр
      g.save();
      g.translate(px, py);
      g.rotate(a);
      g.strokeRect(-r * 0.03, -r * 0.045, r * 0.06, r * 0.09);
      g.restore();
    } else {
      // Капли и точки
      g.globalAlpha = 0.75;
      g.beginPath();
      g.arc(px, py, r * 0.024, 0, TAU);
      g.fill();
    }
  }

  // Центральный медальон
  g.globalAlpha = 0.75;
  g.strokeStyle = plate.cobaltDark;
  g.lineWidth = r * 0.014;
  g.beginPath();
  g.arc(cx, cy, r * 0.24, 0, TAU);
  g.stroke();

  g.fillStyle = plate.cobaltMid;
  const centerPetals = plate.motif === 2 ? 6 : 8;
  for (let i = 0; i < centerPetals; i++) {
    const a = (i / centerPetals) * TAU;
    g.save();
    g.translate(cx + Math.cos(a) * r * 0.13, cy + Math.sin(a) * r * 0.13);
    g.rotate(a);
    g.globalAlpha = 0.28;
    g.beginPath();
    g.ellipse(0, 0, r * 0.07, r * 0.028, 0, 0, TAU);
    g.fill();
    g.restore();
  }

  g.globalAlpha = 0.85;
  g.fillStyle = plate.cobaltDark;
  g.beginPath();
  g.arc(cx, cy, r * 0.036, 0, TAU);
  g.fill();
  g.restore();
}
