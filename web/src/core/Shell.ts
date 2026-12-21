import { SceneContext, persist } from './Engine';
import { t } from './i18n';
import { AnalyticsEvent, track } from './Analytics';
import { clamp, TAU } from './math';
import { duel } from './Duel';
import { drawGesture, drawHelpRow, GameHelp, helpFor } from './Gestures';
import { ArcadeMode, GAMES, MODE_LABEL, modeOf } from './ArcadeCatalog';

export type Phase = 'countdown' | 'playing' | 'paused' | 'over';

interface OverInfo { title: string; score: number; note?: string; win?: boolean; }

interface Box { x: number; y: number; w: number; h: number; }
const inside = (b: Box, x: number, y: number, pad = 0) =>
  x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;

const INK = '#10283A';
const SEA_GLASS = '#A0F2DB';
const PAPER = '#EBF2EA';
const COPPER = '#FFAE73';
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
  private pauseBox: Box = { x: 0, y: 0, w: 44, h: 44 };
  private leftBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private reviveBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  /** Возродиться можно один раз за раунд. */
  private revived = false;
  private adRequest: ((rewarded: boolean) => void) | null = null;
  private get waitingAd() { return this.adRequest !== null; }
  private adOverdue = false;
  private adNote = 0;
  private pairedMatch: symbol | null = null;
  /** Пауза поставлена потому, что перо перестало отвечать (только режим air). */
  private penQuiet = false;
  private rightBox: Box = { x: 0, y: 0, w: 0, h: 0 };

  private mode: ArcadeMode;
  private info: GameHelp;
  private promptText: string;

  constructor(
    private sceneName: string,
    private onRestart: () => void,
    /** Вернуть игру в строй после проигрыша. Нет — возрождения в этой игре нет. */
    private onRevive?: () => void
  ) {
    this.mode = modeOf(sceneName);
    const cat = GAMES.find(g => g.id === sceneName);
    this.info = helpFor(sceneName, false) ?? {
      title: cat?.title ?? sceneName.toUpperCase(),
      color: cat?.color ?? SEA_GLASS,
      rows: [],
    };
    this.promptText = cat?.prompt ?? '';
  }

  /** Вызывается из enter() сцены. */
  begin(ctx: SceneContext, seconds = 3) {
    // Игры могут вызвать begin после потери связи; сохраняем маркер до ухода в меню.
    if (!this.pairedMatch && duel.connected && duel.activeGame === this.sceneName) {
      this.pairedMatch = duel.activeMatch;
      if (duel.wantStart === this.sceneName) duel.wantStart = '';
    }
    this.mode = modeOf(this.sceneName);
    this.phase = 'countdown';
    this.countdown = seconds;
    this.countdownTotal = seconds;
    this.lastBeep = Math.ceil(seconds) + 1;
    this.firstCountdown = true;
    this.over = null;
    this.newRecord = false;
    this.revived = false;
    this.adRequest = null;
    this.adOverdue = false;
    this.adNote = 0;
    this.penQuiet = false;
    this.coinsAtStart = ctx.save.coins;
    ctx.r.frozen = false;
    this.syncPauseBox(ctx.w);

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
        if (!this.isActive(ctx) || this.sceneName === 'shoal') return;
        // На паузе и на экране итога кнопка стилуса — «продолжить»
        // или «ещё раз»: без неё пришлось бы тянуться пальцем к экрану.
        if (kind === 'button_tap' && (this.phase === 'paused' || this.phase === 'over')) {
          this.handleButton(ctx);
        }
      });
    }
  }

  private isActive(ctx: SceneContext) { return ctx.scene === this.sceneName; }

  private syncPauseBox(w: number) {
    this.pauseBox.w = 44;
    this.pauseBox.h = 44;
    this.pauseBox.x = w - 44 - 12;
    this.pauseBox.y = 12;
  }

  /** Единый расчёт координат карточки паузы/итога и её кнопок. */
  private computeOverlayLayout(w: number, h: number, paused: boolean, revive: boolean) {
    const compact = h <= 360;
    const pw = Math.min(w - 24, 430);
    const ph = Math.min(
      h - 16,
      paused
        ? (this.penQuiet && this.mode === 'air' ? (compact ? 228 : 254) : (compact ? 182 : 210))
        : revive
          ? (compact ? 278 : 344)
          : (compact ? 224 : 280)
    );
    const px = (w - pw) / 2;
    const py = (h - ph) / 2;
    const bh = compact ? 42 : 48;
    const reviveH = compact ? 42 : 48;
    const gap = 10;
    const padX = 18;
    const botPad = compact ? 14 : 18;
    const bw = (pw - padX * 2 - gap) / 2;
    const by = py + ph - bh - botPad;
    const left: Box = { x: px + padX, y: by, w: bw, h: bh };
    const right: Box = { x: px + padX + bw + gap, y: by, w: bw, h: bh };
    const rev: Box = revive
      ? { x: px + padX, y: by - reviveH - 8, w: pw - padX * 2, h: reviveH }
      : { x: 0, y: 0, w: 0, h: 0 };
    return { compact, pw, ph, px, py, bh, left, right, rev };
  }

  /** true — можно считать физику. */
  update(ctx: SceneContext, dt: number): boolean {
    if (this.pairedMatch && (!duel.connected || this.pairedMatch !== duel.activeMatch)) {
      this.leaveScene(ctx);
      return false;
    }
    if (!this.pairedMatch && duel.connected && duel.wantStart) {
      this.leaveScene(ctx);
      return false;
    }
    if (duel.connected && duel.wantRestart === this.sceneName) {
      duel.wantRestart = '';
      this.adRequest = null;
      this.onRestart();
      return false;
    }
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
        // Нейтраль берём только для воздушного режима (air).
        if (this.mode === 'air') ctx.input.calibrate();
        ctx.input.consumeDelta();
        ctx.input.penPing();
        ctx.audio.beep(true);
      }
      return false;
    }
    if (this.phase === 'over') {
      this.overT += dt;
      this.adNote = Math.max(0, this.adNote - dt);
    }
    if (this.phase === 'playing' && duel.connected) duel.reportScore(this.score());
    // В воздушном режиме перо молчит 3с — возможно, разрядилось: пауза и подсказка.
    // В hover и ink режимах тайм-аута нет. В дуэте пилоты MOON COURIER правят
    // только кнопками и могут законно не шевелить перо.
    const idlePauseOk = !(duel.connected && this.sceneName === 'lander');
    if (this.mode === 'air' && idlePauseOk && this.phase === 'playing' && ctx.input.penSilentFor() > 3) {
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
    track(AnalyticsEvent.GAME_OVER, { game: this.sceneName, score, win: !!info.win, new_record: this.newRecord });
    persist(ctx.save);
  }

  private handleBack(ctx: SceneContext): boolean {
    if (this.phase === 'playing') { this.pause(ctx); return true; }
    this.leaveScene(ctx);
    return true;
  }

  /** true — тап ушёл в интерфейс и кнопкой стилуса/штрихом не считается. */
  private handleTap(ctx: SceneContext, x: number, y: number): boolean {
    const px = x * ctx.w;
    const py = y * ctx.h;

    if (this.phase === 'playing') {
      this.syncPauseBox(ctx.w);
      // Зона попадания щедрее рисунка: на ходу целиться в 44 px неудобно.
      if (inside(this.pauseBox, px, py, 14)) { this.pause(ctx); return true; }
      return false;
    }

    if (this.phase === 'paused' || this.phase === 'over') {
      // Экран итога не принимает нажатия первые полсекунды: иначе палец,
      // которым только что играли, мгновенно жмёт «ещё раз».
      if (this.phase === 'over' && this.overT < 0.45) return true;
      if (this.waitingAd && !this.adOverdue) return true;

      if (this.leftBox.w <= 0) {
        const paused = this.phase === 'paused';
        const L = this.computeOverlayLayout(ctx.w, ctx.h, paused, !paused && this.canRevive());
        this.leftBox = L.left;
        this.rightBox = L.right;
        this.reviveBox = L.rev;
      }

      if (this.phase === 'over' && this.canRevive() && inside(this.reviveBox, px, py, 6)) {
        if (!this.waitingAd) this.requestRevive(ctx);
        return true;
      }
      if (inside(this.leftBox, px, py, 8)) {
        if (this.phase === 'paused') this.resume(ctx);
        else this.restartRound();
      } else if (inside(this.rightBox, px, py, 8)) {
        this.leaveScene(ctx);
      }
    }
    return true;
  }

  private leaveScene(ctx: SceneContext) {
    const match = this.pairedMatch;
    this.pairedMatch = null;
    this.adRequest = null;
    if (match && match === duel.activeMatch) duel.reportLeave();
    ctx.go('hub');
  }

  private restartRound() {
    this.adRequest = null;
    track(AnalyticsEvent.RETRY, { game: this.sceneName, revived: this.revived });
    if (this.pairedMatch) {
      if (this.pairedMatch === duel.activeMatch) duel.reportRestart();
    } else {
      this.onRestart();
    }
  }

  private canRevive() { return !!this.onRevive && !this.revived && !this.pairedMatch && !duel.connected; }
  /** Текущий счёт игры — для дуэли. Игры держат его в поле score. */
  score: () => number = () => 0;

  /**
   * Возрождение за рекламу. Если рекламы нет или она не загрузилась —
   * возрождаем просто так; если игрок закрыл ролик досрочно — нет.
   */
  private requestRevive(ctx: SceneContext) {
    this.adOverdue = false;
    this.adNote = 0;
    const finish = (rewarded: boolean) => {
      if (this.adRequest !== finish) return;
      this.adRequest = null;
      track(AnalyticsEvent.AD_RESULT, { game: this.sceneName, placement: 'revive', rewarded });
      if (this.phase !== 'over' || !this.isActive(ctx)) return;
      if (!rewarded) { this.adNote = 4; return; }
      if (!this.canRevive()) return;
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
    };
    this.adRequest = finish;
    track(AnalyticsEvent.AD_REQUEST, { game: this.sceneName, placement: 'revive' });
    ctx.input.showRewarded(finish, () => {
      if (this.adRequest === finish) this.adOverdue = true;
    });
  }

  /** Угловые метки оптического стола вокруг карточки/билета. */
  private drawRegistrationTicks(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, len = 8, alpha = 0.42) {
    g.save();
    g.strokeStyle = PAPER;
    g.globalAlpha = alpha;
    g.lineWidth = 1.25;
    g.beginPath();
    // левый верх
    g.moveTo(x + 4, y + 4 + len); g.lineTo(x + 4, y + 4); g.lineTo(x + 4 + len, y + 4);
    // правый верх
    g.moveTo(x + w - 4 - len, y + 4); g.lineTo(x + w - 4, y + 4); g.lineTo(x + w - 4, y + 4 + len);
    // левый низ
    g.moveTo(x + 4, y + h - 4 - len); g.lineTo(x + 4, y + h - 4); g.lineTo(x + 4 + len, y + h - 4);
    // правый низ
    g.moveTo(x + w - 4 - len, y + h - 4); g.lineTo(x + w - 4, y + h - 4); g.lineTo(x + w - 4, y + h - 4 - len);
    g.stroke();
    g.restore();
  }

  /** Плашка режима (В воздухе / Над экраном / На стекле). */
  private drawModeBadge(ctx: SceneContext, rightX: number, cy: number) {
    const { r } = ctx;
    const g = r.ctx;
    const label = MODE_LABEL[this.mode];
    const bw = r.textWidth(label, 10, 700) + 16;
    const bh = 20;
    const bx = rightX - bw;
    const by = cy - bh / 2;
    r.roundRect(bx, by, bw, bh, 6, 'rgba(36, 85, 104, 0.55)');
    g.strokeStyle = SEA_GLASS;
    g.globalAlpha = 0.4;
    g.lineWidth = 1;
    g.stroke();
    g.globalAlpha = 1;
    r.text(label, bx + bw / 2, cy + 0.5, 10, SEA_GLASS, 'center', 700);
  }

  /** Рисуется поверх игры, последним. */
  render(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    r.ui();
    const w = ctx.w, h = ctx.h;

    if (this.phase === 'playing') {
      this.syncPauseBox(w);
      const b = this.pauseBox;
      r.roundRect(b.x, b.y, b.w, b.h, 12, 'rgba(16, 40, 58, 0.80)');
      g.strokeStyle = 'rgba(160, 242, 219, 0.34)';
      g.lineWidth = 1.25;
      g.stroke();
      // Маленькая акцентная точка режима в углу кнопки
      r.circle(b.x + 7, b.y + 7, 2, this.info.color);
      r.roundRect(b.x + 15, b.y + 13, 4.5, 18, 2, PAPER);
      r.roundRect(b.x + 24.5, b.y + 13, 4.5, 18, 2, PAPER);

      if (duel.connected) {
        // Счёт соперника — компактной плашкой оптического стола слева от кнопки паузы.
        const label = `${duel.peerName}: ${duel.oppScore}${duel.oppDone ? ' ✓' : ''}`;
        const tw = r.textWidth(label, 12, 700) + 20;
        const ahead = this.score() >= duel.oppScore;
        const dc = ahead ? SEA_GLASS : COPPER;
        const dx = b.x - tw - 10;
        const dy = b.y + 8;
        r.roundRect(dx, dy, tw, 28, 10, 'rgba(16, 40, 58, 0.86)');
        g.strokeStyle = dc;
        g.globalAlpha = 0.55;
        g.lineWidth = 1.25;
        g.stroke();
        g.globalAlpha = 1;
        r.text(label, dx + tw / 2, dy + 14.5, 12, dc, 'center', 700);
      }
      r.restore();
      return;
    }

    if (this.phase === 'countdown') {
      const n = Math.ceil(this.countdown);
      const frac = 1 - (this.countdown % 1);
      r.roundRect(0, 0, w, h, 0, 'rgba(8, 20, 30, 0.64)');
      r.vignette(0.45);

      const compact = h <= 360;
      const help = helpFor(this.sceneName, this.pairedMatch !== null) ?? this.info;
      const hasHints = this.firstCountdown && (help.rows.length > 0 || this.promptText.length > 0);
      const cx = w / 2;
      const rad = compact && hasHints ? 36 : 48;
      const cy = hasHints ? (compact ? 58 : Math.min(h * 0.28, 130)) : h / 2;

      r.glow(cx, cy, rad * 2.2, this.info.color, 0.22);
      // Внешний тонкий контур оптической шкалы
      g.strokeStyle = 'rgba(235, 242, 234, 0.16)';
      g.lineWidth = 1;
      g.beginPath(); g.arc(cx, cy, rad + 7, 0, TAU); g.stroke();
      // Дорожка прогресса
      g.strokeStyle = 'rgba(36, 85, 104, 0.72)';
      g.lineWidth = 4;
      g.beginPath(); g.arc(cx, cy, rad, 0, TAU); g.stroke();
      // Активная дуга отсчёта
      g.strokeStyle = this.info.color;
      g.lineWidth = 4.5;
      g.lineCap = 'round';
      const total = 1 - clamp(this.countdown / this.countdownTotal, 0, 1);
      g.beginPath();
      g.arc(cx, cy, rad, -Math.PI / 2, -Math.PI / 2 + TAU * total);
      g.stroke();
      g.lineCap = 'butt';
      r.label(String(Math.max(1, n)), cx, cy + 2, rad * 0.96 + (1 - frac) * 8, PAPER, 'center', 800);

      if (hasHints) {
        // Компактный инструктажный билет: название, режим и анимированные жесты.
        const pw = Math.min(w - 24, 460);
        const headH = 34;
        const icon = compact ? 42 : 50;
        const bodyH = help.rows.length > 0 ? icon * 1.3 + (compact ? 38 : 44) : 56;
        const ph = Math.min(h - (cy + rad + 16) - 10, headH + bodyH);
        const px = cx - pw / 2;
        const py = Math.min(h - ph - 10, cy + rad + 18);

        r.roundRect(px, py, pw, ph, 14, 'rgba(16, 40, 58, 0.92)');
        g.strokeStyle = this.info.color;
        g.globalAlpha = 0.52;
        g.lineWidth = 1.5;
        g.stroke();
        g.globalAlpha = 1;

        // Внутренний тонкий контур и угловые метки
        r.roundRect(px + 4, py + 4, pw - 8, ph - 8, 10, 'rgba(235, 242, 234, 0.12)', true);
        this.drawRegistrationTicks(g, px, py, pw, ph, 7, 0.35);

        // Заголовок билета: игра слева, режим справа
        r.text(this.info.title, px + 14, py + 19, 12.5, PAPER, 'left', 800);
        this.drawModeBadge(ctx, px + pw - 14, py + 19);

        // Разделительная линия
        g.strokeStyle = 'rgba(235, 242, 234, 0.14)';
        g.lineWidth = 1;
        g.beginPath(); g.moveTo(px + 12, py + headH); g.lineTo(px + pw - 12, py + headH); g.stroke();

        if (help.rows.length > 0) {
          const cell = Math.min(130, (pw - 24) / help.rows.length);
          const rowY = py + headH + (ph - headH) * 0.44;
          drawHelpRow(r, help, cx, rowY, this.t, cell, icon);
        } else if (this.promptText) {
          r.text(this.promptText, cx, py + headH + (ph - headH) / 2, 12.5, SEA_GLASS, 'center', 600);
        }
      }
      r.restore();
      return;
    }

    // ---- пауза и итог: единая карточка оптического стола -------------------
    r.roundRect(0, 0, w, h, 0, 'rgba(8, 20, 30, 0.80)');
    r.vignette(0.58);

    const paused = this.phase === 'paused';
    const revive = !paused && this.canRevive();
    const L = this.computeOverlayLayout(w, h, paused, revive);
    const { compact, pw, ph, px, py, bh } = L;
    const cx = w / 2;

    r.glow(cx, py + 24, pw * 0.55, this.info.color, 0.15);
    r.roundRect(px, py, pw, ph, 18, 'rgba(16, 40, 58, 0.94)');
    g.strokeStyle = this.info.color;
    g.globalAlpha = 0.54;
    g.lineWidth = 1.5;
    g.stroke();
    g.globalAlpha = 1;
    r.roundRect(px + 5, py + 5, pw - 10, ph - 10, 14, 'rgba(235, 242, 234, 0.10)', true);
    this.drawRegistrationTicks(g, px, py, pw, ph, 8, 0.38);

    // Верхняя строка карточки: название игры и плашка режима
    const headY = py + (compact ? 22 : 26);
    r.text(this.info.title, px + 18, headY, 12, this.info.color, 'left', 800);
    this.drawModeBadge(ctx, px + pw - 18, headY);

    const divY = py + (compact ? 38 : 44);
    g.strokeStyle = 'rgba(235, 242, 234, 0.12)';
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(px + 14, divY); g.lineTo(px + pw - 14, divY); g.stroke();

    let y = divY + (compact ? 22 : 28);

    if (paused) {
      r.text(t('ПАУЗА'), cx, y + (compact ? 8 : 14), compact ? 26 : 32, PAPER, 'center', 800);
      if (this.mode === 'air' && this.penQuiet) {
        const qw = pw - 36;
        const qx = cx - qw / 2;
        const qy = y + (compact ? 30 : 42);
        const qh = compact ? 42 : 46;
        r.roundRect(qx, qy, qw, qh, 10, 'rgba(255, 174, 115, 0.10)');
        g.strokeStyle = 'rgba(255, 174, 115, 0.45)';
        g.lineWidth = 1;
        g.stroke();
        r.text(t('перо не отвечает — возможно, село'), cx, qy + qh * 0.36, 12, COPPER, 'center', 700);
        r.text(t('вставь его в телефон на минуту'), cx, qy + qh * 0.72, 10.5, 'rgba(235, 242, 234, 0.78)', 'center', 500);
      }
    } else if (this.over) {
      const o = this.over;
      r.text(o.title, cx, y, compact ? 18 : 22, o.win ? SEA_GLASS : COPPER, 'center', 800);
      y += compact ? 32 : 42;
      const pop = 1 + Math.max(0, 0.35 - this.overT) * 0.75;
      r.label(String(Math.floor(o.score)), cx, y, (compact ? 38 : 46) * pop, PAPER, 'center', 800);
      y += compact ? 28 : 34;

      const best = ctx.save.best[this.sceneName] ?? 0;
      if (this.newRecord) {
        const blink = 0.78 + Math.sin(this.t * 7) * 0.22;
        g.globalAlpha = blink;
        r.text(t('★ НОВЫЙ РЕКОРД ★'), cx, y, 13.5, '#ffd166', 'center', 800);
        g.globalAlpha = 1;
      } else {
        r.text(t("рекорд {0}", { 0: (best) }), cx, y, 12.5, 'rgba(235, 242, 234, 0.62)', 'center', 600);
      }
      y += compact ? 18 : 22;

      const earned = ctx.save.coins - this.coinsAtStart;
      const mine = Math.floor(o.score);
      const verdict = !duel.connected ? ''
        : !duel.oppDone ? t("{0} ещё играет: {1}", { 0: (duel.peerName), 1: (duel.oppScore) })
        : mine > duel.oppScore ? t("ПОБЕДА над {0} ({1})", { 0: (duel.peerName), 1: (duel.oppScore) })
        : mine < duel.oppScore ? t("{0} победил: {1}", { 0: (duel.peerName), 1: (duel.oppScore) })
        : t("ничья с {0}", { 0: (duel.peerName) });
      const adWarning = this.waitingAd && this.adOverdue ? t('реклама не отвечает — начните заново')
        : this.adNote > 0 ? t('ролик закрыт раньше времени') : '';
      const note = adWarning
        || [verdict || o.note, earned > 0 ? t("+{0} монет", { 0: (earned) }) : ''].filter(Boolean).join('  ·  ');
      if (note) {
        const nSize = r.textWidth(note, 11.5, 600) > pw - 32 ? 10 : 11.5;
        r.text(note, cx, y, nSize, adWarning ? COPPER : SEA_GLASS, 'center', 600);
      }
    }

    this.leftBox = L.left;
    this.rightBox = L.right;
    this.reviveBox = L.rev;

    if (revive) {
      const rb = this.reviveBox;
      r.glow(rb.x + rb.w / 2, rb.y + rb.h / 2, rb.w * 0.55, COPPER, 0.16 + Math.sin(this.t * 4) * 0.05);
      r.roundRect(rb.x, rb.y, rb.w, rb.h, 12, this.waitingAd ? 'rgba(255, 174, 115, 0.35)' : COPPER);
      g.fillStyle = INK;
      g.beginPath();
      g.moveTo(rb.x + 18, rb.y + rb.h / 2 - 7);
      g.lineTo(rb.x + 30, rb.y + rb.h / 2);
      g.lineTo(rb.x + 18, rb.y + rb.h / 2 + 7);
      g.fill();
      r.text(this.waitingAd ? t('РЕКЛАМА…') : t('ВОЗРОДИТЬСЯ'), rb.x + rb.w / 2 + 6, rb.y + rb.h / 2 - 6, 14, INK, 'center', 800);
      r.text(t('продолжить с этим счётом · за рекламу'), rb.x + rb.w / 2 + 6, rb.y + rb.h / 2 + 10, 9.5, 'rgba(16, 40, 58, 0.80)', 'center', 600);
    }

    this.button(ctx, this.leftBox, paused ? t('ПРОДОЛЖИТЬ') : t('ЕЩЁ РАЗ'), this.info.color, true);
    this.button(ctx, this.rightBox, t('В МЕНЮ'), PAPER, false);

    // В воздушном режиме (air) показываем значок кнопки стилуса, если хватает ширины кнопки.
    if (this.mode === 'air' && this.leftBox.w >= 165) {
      drawGesture(r, 'press', this.leftBox.x + 20, this.leftBox.y + bh / 2 - 2, 22, INK, this.t);
    }
    r.restore();
  }

  private button(ctx: SceneContext, b: Box, label: string, color: string, primary: boolean) {
    const { r } = ctx;
    const g = r.ctx;
    if (primary) {
      r.roundRect(b.x, b.y, b.w, b.h, 12, color);
      r.text(label, b.x + b.w / 2, b.y + b.h / 2 + 1, 14.5, INK, 'center', 800);
    } else {
      r.roundRect(b.x, b.y, b.w, b.h, 12, 'rgba(36, 85, 104, 0.45)');
      g.strokeStyle = 'rgba(235, 242, 234, 0.34)';
      g.lineWidth = 1.5;
      g.stroke();
      r.text(label, b.x + b.w / 2, b.y + b.h / 2 + 1, 14.5, color, 'center', 700);
    }
  }

  /** Кнопка стилуса на паузе — продолжить, на экране итога — заново. */
  handleButton(ctx: SceneContext) {
    if (this.phase === 'paused') this.resume(ctx);
    else if (this.phase === 'over' && this.overT > 0.45 && (!this.waitingAd || this.adOverdue)) this.restartRound();
  }
}
