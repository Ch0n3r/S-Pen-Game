import { SceneContext, persist } from './Engine';
import { clamp, TAU } from './math';

export type Phase = 'countdown' | 'playing' | 'paused' | 'over';

interface OverInfo { title: string; score: number; note?: string; win?: boolean; }

export interface ShellInfo {
  /** Название игры — показывается на отсчёте и паузе. */
  title: string;
  /** Фирменный цвет игры. */
  color: string;
  /** Короткая шпаргалка по управлению, 2–4 строки. */
  hints: string[];
}

interface Box { x: number; y: number; w: number; h: number; }
const inside = (b: Box, x: number, y: number, pad = 0) =>
  x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;

/**
 * Общая обвязка мини-игры: отсчёт, пауза, кнопка «назад», экран итога.
 *
 * Вынесено из игр по двум причинам. Во-первых, раньше раунд начинался
 * мгновенно — игрок ещё не взял перо, а самолёт уже летел в стену.
 * Во-вторых, выйти из мини-игры было нельзя вообще: оставалось доиграть
 * до проигрыша.
 *
 * Игра вызывает update() первым делом и выходит, если он вернул false:
 * на паузе и отсчёте физика не должна тикать.
 */
export class Shell {
  phase: Phase = 'countdown';
  private countdown = 0;
  private countdownTotal = 3;
  private lastBeep = 0;
  private firstCountdown = true;
  private over: OverInfo | null = null;
  private newRecord = false;
  private coinsAtStart = 0;
  private bound = false;
  private t = 0;
  private overT = 0;

  /** Кнопки держим в полях, чтобы попадание считалось по тем же
   *  координатам, по которым они нарисованы. */
  private pauseBox: Box = { x: 0, y: 0, w: 46, h: 46 };
  private leftBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private rightBox: Box = { x: 0, y: 0, w: 0, h: 0 };

  constructor(
    private sceneName: string,
    private onRestart: () => void,
    private info: ShellInfo
  ) {}

  /** Вызывается из enter() сцены. */
  begin(ctx: SceneContext, seconds = 3) {
    this.phase = 'countdown';
    this.countdown = seconds;
    this.countdownTotal = seconds;
    this.lastBeep = Math.ceil(seconds) + 1;
    this.firstCountdown = true;
    this.over = null;
    this.newRecord = false;
    this.coinsAtStart = ctx.save.coins;
    ctx.r.frozen = false;

    if (!this.bound) {
      this.bound = true;
      ctx.input.onBack(() => {
        if (!this.isActive(ctx)) return false;
        return this.handleBack(ctx);
      });
      ctx.input.onTap((x, y) => {
        if (!this.isActive(ctx)) return false;
        return this.handleTap(ctx, x, y);
      });
      // Долгое удержание паузу не ставит: кнопка стилуса — игровое
      // действие, и «перезарядка» или «форсаж» слишком легко превращались
      // в случайную паузу. Для паузы есть отдельная кнопка на экране.
      ctx.input.onEvent((kind) => {
        if (!this.isActive(ctx)) return;
        // На паузе и на экране итога кнопка стилуса — «продолжить»
        // или «ещё раз»: без неё пришлось бы тянуться пальцем к экрану.
        if (kind === 'button_tap' && (this.phase === 'paused' || this.phase === 'over')) {
          this.handleButton(ctx);
        }
      });
    }
  }

  private isActive(ctx: SceneContext) { return ctx.scene === this.sceneName; }

  /** true — можно считать физику. */
  update(ctx: SceneContext, dt: number): boolean {
    this.t += dt;
    ctx.r.frozen = this.phase === 'paused';

    // Пока раунд не идёт, перемещение пера выбрасываем. Иначе всё, что
    // игрок намахал за отсчёт или паузу, применилось бы одним рывком.
    if (this.phase !== 'playing') ctx.input.consumeDelta();

    if (this.phase === 'countdown') {
      this.countdown -= dt;
      const n = Math.ceil(this.countdown);
      if (n < this.lastBeep && n > 0) { this.lastBeep = n; ctx.audio.beep(false); }
      if (this.countdown <= 0) {
        this.phase = 'playing';
        // Нейтраль берём в момент старта: игрок уже держит перо как ему удобно.
        ctx.input.calibrate();
        ctx.input.consumeDelta();
        ctx.audio.beep(true);
      }
      return false;
    }
    if (this.phase === 'over') this.overT += dt;
    return this.phase === 'playing';
  }

  pause(ctx: SceneContext) {
    if (this.phase !== 'playing' && this.phase !== 'countdown') return;
    this.phase = 'paused';
    ctx.r.frozen = true;
    ctx.audio.tick();
  }

  resume(ctx: SceneContext) {
    if (this.phase !== 'paused') return;
    this.phase = 'countdown';
    this.countdown = 1.5;
    this.countdownTotal = 1.5;
    this.lastBeep = 3;
    this.firstCountdown = false;
    ctx.r.frozen = false;
    ctx.audio.tick();
  }

  /** Раунд окончен. Сцена больше не должна двигать мир. */
  finish(ctx: SceneContext, info: OverInfo) {
    if (this.phase === 'over') return;
    this.phase = 'over';
    this.over = info;
    this.overT = 0;
    const best = ctx.save.best[this.sceneName] ?? 0;
    const score = Math.floor(info.score);
    this.newRecord = score > best && score > 0;
    if (this.newRecord) ctx.save.best[this.sceneName] = score;
    if (this.newRecord || info.win) ctx.audio.win();
    persist(ctx.save);
  }

  private handleBack(ctx: SceneContext): boolean {
    if (this.phase === 'playing') { this.pause(ctx); return true; }
    ctx.go('hub');
    return true;
  }

  /** true — тап ушёл в интерфейс и кнопкой стилуса не считается. */
  private handleTap(ctx: SceneContext, x: number, y: number): boolean {
    const px = x * ctx.w;
    const py = y * ctx.h;

    if (this.phase === 'playing') {
      // Зона попадания щедрее рисунка: на ходу целиться в 46 px неудобно.
      if (inside(this.pauseBox, px, py, 14)) { this.pause(ctx); return true; }
      return false;
    }

    if (this.phase === 'paused' || this.phase === 'over') {
      // Экран итога не принимает нажатия первые полсекунды: иначе палец,
      // которым только что играли, мгновенно жмёт «ещё раз».
      if (this.phase === 'over' && this.overT < 0.45) return true;
      if (inside(this.leftBox, px, py, 8)) {
        if (this.phase === 'paused') this.resume(ctx);
        else this.onRestart();
      } else if (inside(this.rightBox, px, py, 8)) {
        ctx.go('hub');
      }
    }
    return true;
  }

  /** Рисуется поверх игры, последним. */
  render(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    r.ui();
    const w = ctx.w, h = ctx.h;

    if (this.phase === 'playing') {
      const b = this.pauseBox;
      b.x = w - b.w - 12;
      b.y = 12;
      r.panel(b.x, b.y, b.w, b.h, 13, 0.5);
      g.fillStyle = 'rgba(226,236,255,0.92)';
      r.roundRect(b.x + 15, b.y + 13, 5, 20, 2, 'rgba(226,236,255,0.92)');
      r.roundRect(b.x + 26, b.y + 13, 5, 20, 2, 'rgba(226,236,255,0.92)');
      r.restore();
      return;
    }

    if (this.phase === 'countdown') {
      const n = Math.ceil(this.countdown);
      const frac = 1 - (this.countdown % 1);
      r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.5)');

      const hints = this.firstCountdown;
      const cx = w / 2;
      const cy = hints ? h * 0.36 : h / 2;

      r.glow(cx, cy, 120, this.info.color, 0.25);
      g.strokeStyle = 'rgba(255,255,255,0.12)';
      g.lineWidth = 4;
      g.beginPath(); g.arc(cx, cy, 50, 0, TAU); g.stroke();
      g.strokeStyle = this.info.color;
      g.lineCap = 'round';
      const total = 1 - clamp(this.countdown / this.countdownTotal, 0, 1);
      g.beginPath();
      g.arc(cx, cy, 50, -Math.PI / 2, -Math.PI / 2 + TAU * total);
      g.stroke();
      g.lineCap = 'butt';
      r.label(String(Math.max(1, n)), cx, cy + 2, 52 + (1 - frac) * 12, '#ffffff', 'center', 800);

      if (hints) {
        const lines = this.info.hints;
        const pw = Math.min(w - 40, 440);
        const ph = 44 + lines.length * 22;
        const px = cx - pw / 2;
        const py = Math.min(h - ph - 14, cy + 78);
        r.panel(px, py, pw, ph, 14, 0.72);
        r.text(this.info.title, cx, py + 20, 15, this.info.color, 'center', 800);
        lines.forEach((line, i) => {
          r.text(line, cx, py + 46 + i * 22, 13, '#d5e1fb', 'center', 500);
        });
      } else {
        r.text('приготовься', cx, cy + 78, 13, '#9fb2da', 'center');
      }
      r.restore();
      return;
    }

    // ---- пауза и итог: одна раскладка кнопок --------------------------------
    r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.78)');
    r.vignette(0.6);

    const paused = this.phase === 'paused';
    const pw = Math.min(w - 32, 420);
    const ph = Math.min(h - 24, paused ? 230 : 290);
    const px = (w - pw) / 2;
    const py = (h - ph) / 2;
    const cx = w / 2;

    r.glow(cx, py + 20, pw * 0.6, this.info.color, 0.16);
    r.panel(px, py, pw, ph, 20, 0.9);
    g.strokeStyle = this.info.color;
    g.globalAlpha = 0.5;
    g.lineWidth = 2;
    g.stroke();
    g.globalAlpha = 1;

    let y = py + 34;
    r.text(this.info.title, cx, y, 12, this.info.color, 'center', 700);
    y += 30;

    if (paused) {
      r.text('ПАУЗА', cx, y + 4, 32, '#ffffff', 'center', 800);
      y += 40;
      r.text('перо можно опустить — время стоит', cx, y, 12, '#8fa3cc', 'center', 500);
    } else if (this.over) {
      const o = this.over;
      r.text(o.title, cx, y, 24, o.win ? '#7dffb0' : '#ffd166', 'center', 800);
      y += 44;
      const pop = 1 + Math.max(0, 0.35 - this.overT) * 0.9;
      r.text(String(Math.floor(o.score)), cx, y, 44 * pop, '#ffffff', 'center', 800);
      y += 36;
      const best = ctx.save.best[this.sceneName] ?? 0;
      if (this.newRecord) {
        const blink = 0.75 + Math.sin(this.t * 7) * 0.25;
        g.globalAlpha = blink;
        r.text('★ НОВЫЙ РЕКОРД ★', cx, y, 14, '#ffd166', 'center', 800);
        g.globalAlpha = 1;
      } else {
        r.text(`рекорд ${best}`, cx, y, 13, '#7f93b8', 'center');
      }
      y += 22;
      const earned = ctx.save.coins - this.coinsAtStart;
      const note = [o.note, earned > 0 ? `+${earned} монет` : ''].filter(Boolean).join('  ·  ');
      if (note) r.text(note, cx, y, 12, '#a5b6da', 'center', 500);
    }

    const bh = 50;
    const gap = 12;
    const bw = (pw - 40 - gap) / 2;
    const by = py + ph - bh - 30;
    this.leftBox = { x: px + 20, y: by, w: bw, h: bh };
    this.rightBox = { x: px + 20 + bw + gap, y: by, w: bw, h: bh };
    this.button(ctx, this.leftBox, paused ? 'ПРОДОЛЖИТЬ' : 'ЕЩЁ РАЗ', this.info.color, true);
    this.button(ctx, this.rightBox, 'В МЕНЮ', '#8fa5d8', false);

    r.text(`кнопка стилуса — ${paused ? 'продолжить' : 'ещё раз'}  ·  «назад» — в меню`,
      cx, py + ph - 14, 10.5, 'rgba(180,195,225,0.55)', 'center', 500);
    r.restore();
  }

  private button(ctx: SceneContext, b: Box, label: string, color: string, primary: boolean) {
    const { r } = ctx;
    if (primary) {
      r.roundRect(b.x, b.y, b.w, b.h, 14, color);
      r.text(label, b.x + b.w / 2, b.y + b.h / 2 + 1, 15, '#06101c', 'center', 800);
    } else {
      r.roundRect(b.x, b.y, b.w, b.h, 14, 'rgba(22,30,58,0.95)');
      r.roundRect(b.x, b.y, b.w, b.h, 14, color, true);
      r.text(label, b.x + b.w / 2, b.y + b.h / 2 + 1, 15, color, 'center', 800);
    }
  }

  /** Кнопка стилуса на паузе — продолжить, на экране итога — заново. */
  handleButton(ctx: SceneContext) {
    if (this.phase === 'paused') this.resume(ctx);
    else if (this.phase === 'over' && this.overT > 0.45) this.onRestart();
  }
}
