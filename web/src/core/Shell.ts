import { SceneContext, persist } from './Engine';
import { clamp, TAU } from './math';
import { duel } from './Duel';
import { drawGesture, drawHelpRow, GameHelp, HELP } from './Gestures';

export type Phase = 'countdown' | 'playing' | 'paused' | 'over';

interface OverInfo { title: string; score: number; note?: string; win?: boolean; }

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
  private reviveBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  /** Возродиться можно один раз за раунд. */
  private revived = false;
  private waitingAd = false;
  /** Пауза поставлена потому, что перо перестало отвечать. */
  private penQuiet = false;
  private rightBox: Box = { x: 0, y: 0, w: 0, h: 0 };

  constructor(
    private sceneName: string,
    private onRestart: () => void,
    /** Вернуть игру в строй после проигрыша. Нет — возрождения в этой игре нет. */
    private onRevive?: () => void
  ) {
    this.info = HELP[sceneName] ?? { title: sceneName.toUpperCase(), color: '#5ad2ff', rows: [] };
  }
  private info: GameHelp;

  /** Вызывается из enter() сцены. */
  begin(ctx: SceneContext, seconds = 3) {
    this.phase = 'countdown';
    this.countdown = seconds;
    this.countdownTotal = seconds;
    this.lastBeep = Math.ceil(seconds) + 1;
    this.firstCountdown = true;
    this.over = null;
    this.newRecord = false;
    this.revived = false;
    this.waitingAd = false;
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
    // На паузе и экране итога музыка уходит на задний план.
    ctx.audio.musicLevel(this.phase === 'paused' ? 0.25 : this.phase === 'over' ? 0.45 : 1);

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
        ctx.input.penPing();
        ctx.audio.beep(true);
      }
      return false;
    }
    if (this.phase === 'over') this.overT += dt;
    if (this.phase === 'playing' && duel.connected) duel.reportScore(this.liveScore());
    // Перо молчит десять секунд посреди раунда — скорее всего, разрядилось.
    // Процент заряда SDK не отдаёт, так что судим по тишине: пауза и подсказка.
    if (this.phase === 'playing' && ctx.input.penSilentFor() > 10) {
      this.penQuiet = true;
      this.pause(ctx);
    }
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
    this.penQuiet = false;
    ctx.input.penPing();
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
    duel.reportDone(score);
    if (score > 0) ctx.input.submitScore(this.sceneName, score);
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
      if (this.waitingAd) return true;
      if (this.phase === 'over' && this.canRevive() && inside(this.reviveBox, px, py, 6)) {
        this.requestRevive(ctx);
        return true;
      }
      if (inside(this.leftBox, px, py, 8)) {
        if (this.phase === 'paused') this.resume(ctx);
        else this.onRestart();
      } else if (inside(this.rightBox, px, py, 8)) {
        ctx.go('hub');
      }
    }
    return true;
  }

  private canRevive() { return !!this.onRevive && !this.revived && !duel.connected; }

  /** Текущий счёт игры — для дуэли. Игры держат его в поле score. */
  score: () => number = () => 0;
  private liveScore() { return this.score(); }

  /**
   * Возрождение за рекламу. Если рекламы нет или она не загрузилась —
   * возрождаем просто так; если игрок закрыл ролик досрочно — нет.
   */
  private requestRevive(ctx: SceneContext) {
    this.waitingAd = true;
    ctx.input.showRewarded((rewarded) => {
      this.waitingAd = false;
      if (!rewarded || this.phase !== 'over' || !this.isActive(ctx)) return;
      this.revived = true;
      this.over = null;
      this.phase = 'countdown';
      this.countdown = 2;
      this.countdownTotal = 2;
      this.lastBeep = 3;
      this.firstCountdown = false;
      ctx.r.frozen = false;
      this.onRevive?.();
      ctx.audio.win();
    });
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
      if (duel.connected) {
        // счёт соперника — маленькой плашкой, чтобы видеть, кто впереди
        const label = `${duel.peerName}: ${duel.oppScore}${duel.oppDone ? ' ✓' : ''}`;
        const tw = r.textWidth(label, 12, 700) + 22;
        const ahead = this.liveScore() >= duel.oppScore;
        r.panel(w - tw - 66, 62, tw, 24, 12, 0.6);
        r.text(label, w - 66 - tw / 2, 74.5, 12, ahead ? '#7dffb0' : '#ff9a9a', 'center', 700);
      }
      r.restore();
      return;
    }

    if (this.phase === 'countdown') {
      const n = Math.ceil(this.countdown);
      const frac = 1 - (this.countdown % 1);
      r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.5)');

      const hints = this.firstCountdown;
      const cx = w / 2;
      const cy = hints ? h * 0.33 : h / 2;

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

      if (hints && this.info.rows.length) {
        // Шпаргалка картинками: жест пером и одно слово, без абзацев текста.
        const cell = Math.min(118, (w - 40) / this.info.rows.length);
        const pw = Math.min(w - 24, this.info.rows.length * cell + 28);
        const ph = 118;
        const px = cx - pw / 2;
        const py = Math.min(h - ph - 10, cy + 66);
        r.panel(px, py, pw, ph, 16, 0.78);
        drawHelpRow(r, this.info, cx, py + 46, this.t, cell, 54);
      }
      r.restore();
      return;
    }

    // ---- пауза и итог: одна раскладка кнопок --------------------------------
    r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.78)');
    r.vignette(0.6);

    const paused = this.phase === 'paused';
    const pw = Math.min(w - 32, 420);
    const revive = !paused && this.canRevive();
    const ph = Math.min(h - 24, paused ? (this.penQuiet ? 236 : 200) : revive ? 332 : 276);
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
      r.text('ПАУЗА', cx, y + 14, 32, '#ffffff', 'center', 800);
      if (this.penQuiet) {
        r.text('перо не отвечает — возможно, село', cx, y + 46, 12.5, '#ffb38a', 'center', 700);
        r.text('вставь его в телефон на минуту', cx, y + 63, 11, '#c9a48f', 'center', 500);
      }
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
      const mine = Math.floor(o.score);
      const verdict = !duel.connected ? ''
        : !duel.oppDone ? `${duel.peerName} ещё играет: ${duel.oppScore}`
        : mine > duel.oppScore ? `ПОБЕДА над ${duel.peerName} (${duel.oppScore})`
        : mine < duel.oppScore ? `${duel.peerName} победил: ${duel.oppScore}`
        : `ничья с ${duel.peerName}`;
      const note = [verdict || o.note, earned > 0 ? `+${earned} монет` : ''].filter(Boolean).join('  ·  ');
      if (note) r.text(note, cx, y, 12, '#a5b6da', 'center', 500);
    }

    const bh = 50;
    const gap = 12;
    const bw = (pw - 40 - gap) / 2;
    const by = py + ph - bh - 20;
    this.leftBox = { x: px + 20, y: by, w: bw, h: bh };
    this.rightBox = { x: px + 20 + bw + gap, y: by, w: bw, h: bh };
    if (revive) {
      // «Возродиться» — над основными кнопками, золотая: это шанс продолжить счёт.
      const rb = { x: px + 20, y: by - bh - 8, w: pw - 40, h: bh - 4 };
      this.reviveBox = rb;
      r.glow(rb.x + rb.w / 2, rb.y + rb.h / 2, rb.w * 0.6, '#ffd166', 0.18 + Math.sin(this.t * 4) * 0.06);
      r.roundRect(rb.x, rb.y, rb.w, rb.h, 14, this.waitingAd ? 'rgba(255,209,102,0.35)' : '#ffd166');
      g.fillStyle = '#231a04';
      g.beginPath(); g.moveTo(rb.x + 22, rb.y + rb.h / 2 - 8); g.lineTo(rb.x + 36, rb.y + rb.h / 2); g.lineTo(rb.x + 22, rb.y + rb.h / 2 + 8); g.fill();
      r.text(this.waitingAd ? 'РЕКЛАМА…' : 'ВОЗРОДИТЬСЯ', rb.x + rb.w / 2, rb.y + rb.h / 2 - 5, 14.5, '#231a04', 'center', 800);
      r.text('продолжить с этим счётом · за рекламу', rb.x + rb.w / 2, rb.y + rb.h / 2 + 11, 9.5, '#4a3a10', 'center', 600);
    }
    this.button(ctx, this.leftBox, paused ? 'ПРОДОЛЖИТЬ' : 'ЕЩЁ РАЗ', this.info.color, true);
    this.button(ctx, this.rightBox, 'В МЕНЮ', '#8fa5d8', false);

    // Кнопка стилуса жмёт основную кнопку — подсказка значком, без текста.
    drawGesture(r, 'press', this.leftBox.x + 22, this.leftBox.y + bh / 2 - 2, 26, '#06101c', this.t);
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
    else if (this.phase === 'over' && this.overT > 0.45 && !this.waitingAd) this.onRestart();
  }
}
