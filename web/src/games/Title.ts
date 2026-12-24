import { achievementProgress } from '../core/Achievements';
import { requestLeaderboard, showNativeLeaderboard, hasLeaderboards, type LeaderboardData } from '../core/Leaderboards';
import { Scene, SceneContext, applySettings, persist } from '../core/Engine';
import { t, getLang, setLang } from '../core/i18n';
import { AnalyticsEvent, track } from '../core/Analytics';
import { duel } from '../core/Duel';
import { ArcadeMode, GAMES, MODE_LABEL } from '../core/ArcadeCatalog';
import { supportsAirGames } from '../core/DeviceSupport';
import { drawCabinetPlate } from '../art/CabinetPlate';
import { drawAchievementMedal } from '../art/AchievementMedals';
import {
  PALETTE, TYPE, font, drawPlate, drawButton, drawChip, drawCloseButton, drawToggle,
  drawSlider, drawScrim, drawScaleTicks, drawInkUnderline, drawProgressBar, drawCheckSeal, rrPath,
} from '../core/Theme';
import { DONATE_URL, VERSION } from '../core/version';
import {
  RATING_REWARD_COINS, claimRatingReward, dismissRatingPrompt, drawRatingDialog,
  ratingHit, ratingPromptDue, type RatingDialogBoxes,
} from '../core/Rating';
import { clamp, damp, TAU } from '../core/math';

type Panel = 'settings' | 'records' | 'achievements' | 'leaders' | 'about' | 'donate' | null;
type G = CanvasRenderingContext2D;
interface Box { x: number; y: number; w: number; h: number; }
const hit = (b: Box, x: number, y: number, pad = 6) =>
  x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;

type SliderKey = 'pointerSpeed' | 'smoothing' | 'vibrateStrength';
const SLIDERS: { key: SliderKey; label: string; min: number; max: number }[] = [
  { key: 'pointerSpeed', get label() { return t('Чувствительность'); }, min: 0.4, max: 2.5 },
  { key: 'smoothing', get label() { return t('Сглаживание'); }, min: 0, max: 1 },
  { key: 'vibrateStrength', get label() { return t('Сила вибрации'); }, min: 0, max: 100 },
];
const TOGGLES: { key: 'music' | 'sound' | 'haptics'; label: string }[] = [
  { key: 'music', get label() { return t('Музыка'); } },
  { key: 'sound', get label() { return t('Звуки'); } },
  { key: 'haptics', get label() { return t('Вибрация'); } },
];

const ALL_MODES: readonly ArcadeMode[] = ['air', 'hover', 'ink'];
const visibleGames = () => GAMES.filter(gm => gm.mode !== 'air' || supportsAirGames());
const visibleModes = (): ArcadeMode[] => ALL_MODES.filter(m => visibleGames().some(g => g.mode === m));

const INK_BG = PALETTE.ink;
const INK_DEEP = PALETTE.inkDeep;
const SEA_GLASS = PALETTE.seaGlass;
const PAPER_WHITE = PALETTE.vellum;
const APRICOT = PALETTE.copper;
const MUTED = PALETTE.muted;

/**
 * ГЛАВНЫЙ ЭКРАН.
 *
 * Титульная обложка оптического стола: асимметричный набор S Pen / Arcade,
 * гравированная пластина справа, кнопка «Играть», ряд действий и баланс монет.
 * Кнопка стилуса или Space/Enter запускают игру.
 */
export class Title implements Scene {
  name = 'title';

  private t = 0;
  private sinceEnter = 0;
  private panel: Panel = null;
  private panelK = 0;
  private dragSlider = -1;
  private note = '';
  private noteT = 0;
  private bound = false;
  private ctxRef: SceneContext | null = null;
  private leaving = 0;
  private coinTaps = 0;
  private coinTapAt = 0;

  private playBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private coinBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private icons: { id: string; label: string; box: Box }[] = [
    { id: 'settings', get label() { return t('настройки'); }, box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'records', get label() { return t('рекорды'); }, box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'donate', get label() { return t('поддержать'); }, box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'sound', get label() { return t('звук'); }, box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'about', get label() { return t('об игре'); }, box: { x: 0, y: 0, w: 0, h: 0 } },
  ];
  private panelBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private closeBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private rowBoxes: Box[] = [];
  private actionBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private reviewBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private leaderBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private leaderPrevBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private leaderNextBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private leaderGame = 0;
  private leaderLoading = false;
  private leaderData: LeaderboardData | null = null;
  private leaderSeq = 0;
  /** Окно авто-предложения оценить игру (показывается один раз). */
  private ratingOpen = false;
  private ratingBoxes: RatingDialogBoxes | null = null;

  private openLeaders(ctx: SceneContext) {
    this.panel = 'leaders';
    ctx.audio.tick();
    this.fetchLeaderboard();
  }

  private fetchLeaderboard() {
    const game = GAMES[clamp(this.leaderGame, 0, GAMES.length - 1)]?.id;
    if (!game) return;
    const seq = ++this.leaderSeq;
    this.leaderData = null;
    if (!hasLeaderboards()) {
      this.leaderLoading = false;
      this.leaderData = { ok: false, game, rows: [], own: null, error: 'unavailable' };
      return;
    }
    this.leaderLoading = true;
    requestLeaderboard(game, (data) => {
      if (seq !== this.leaderSeq) return;
      this.leaderLoading = false;
      this.leaderData = data;
    });
  }

  private say(text: string) { this.note = text; this.noteT = 2.6; }

  private tapRating(ctx: SceneContext, px: number, py: number) {
    const b = this.ratingBoxes;
    if (!b) return;
    if (ratingHit(b.rate, px, py)) {
      ctx.input.requestReview();
      this.ratingOpen = false;
      if (claimRatingReward(ctx.save)) {
        persist(ctx.save);
        ctx.audio.win();
        ctx.r.infoToast(t('+{0} монет', { 0: RATING_REWARD_COINS }), t('Спасибо за оценку!'));
      }
    } else if (ratingHit(b.later, px, py)) {
      dismissRatingPrompt(ctx.save);
      persist(ctx.save);
      this.ratingOpen = false;
      ctx.audio.tick();
    }
  }

  private play(ctx: SceneContext) {
    if (this.leaving > 0) return;
    this.leaving = 0.28;
    ctx.audio.pickup();
    ctx.input.vibrate(18);
  }

  private setSlider(ctx: SceneContext, i: number, px: number) {
    const b = this.rowBoxes[i];
    if (!b) return;
    const f = clamp((px - (b.x + 16)) / (b.w - 32), 0, 1);
    const sl = SLIDERS[i];
    const raw = sl.min + f * (sl.max - sl.min);
    ctx.save[sl.key] = sl.key === 'vibrateStrength' ? Math.round(raw) : Math.round(raw * 20) / 20;
    // одна чувствительность на оба канала: наклон и указатель
    if (sl.key === 'pointerSpeed') ctx.save.sensitivity = ctx.save.pointerSpeed;
    applySettings(ctx);
  }

  private toggle(ctx: SceneContext, key: 'sound' | 'music' | 'haptics' | 'showFps') {
    ctx.save[key] = !ctx.save[key];
    applySettings(ctx);
    persist(ctx.save);
    ctx.audio.tick();
    ctx.input.vibrate(15);
  }

  private onPointer = (kind: 'down' | 'move' | 'up' | 'cancel', nx: number, ny: number) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name || this.leaving > 0) return;
    const px = nx * ctx.w, py = ny * ctx.h;

    if (this.ratingOpen) {
      if (kind === 'down') this.tapRating(ctx, px, py);
      return;
    }

    if (kind === 'cancel') {
      if (this.dragSlider >= 0) { this.dragSlider = -1; persist(ctx.save); }
      return;
    }
    if (kind === 'move') {
      if (this.dragSlider >= 0) this.setSlider(ctx, this.dragSlider, px);
      return;
    }
    if (kind === 'up') {
      if (this.dragSlider >= 0) { this.dragSlider = -1; persist(ctx.save); ctx.audio.tick(); }
      return;
    }

    // ---- нажатие -------------------------------------------------------------
    if (this.panel) {
      if (hit(this.closeBox, px, py, 10) || !hit(this.panelBox, px, py, 0)) {
        this.panel = null;
        ctx.audio.tick();
        return;
      }
      if (this.panel === 'settings') {
        for (let i = 0; i < this.rowBoxes.length; i++) {
          if (!hit(this.rowBoxes[i], px, py, 0)) continue;
          if (i < SLIDERS.length) { this.dragSlider = i; this.setSlider(ctx, i, px); }
          else if (i < SLIDERS.length + TOGGLES.length) this.toggle(ctx, TOGGLES[i - SLIDERS.length].key);
          else {
            ctx.save.lang = getLang() === 'ru' ? 'en' : 'ru';
            setLang(ctx.save.lang);
            track(AnalyticsEvent.LANGUAGE_CHANGE, { lang: ctx.save.lang });
            ctx.audio.tick();
            persist(ctx.save);
          }
        }
      } else if (this.panel === 'records') {
        if (hit(this.actionBox, px, py)) { this.panel = 'achievements'; ctx.audio.tick(); }
        else if (hit(this.leaderBox, px, py)) { track(AnalyticsEvent.LEADERBOARD_OPEN, { game: GAMES[this.leaderGame]?.id }); this.openLeaders(ctx); }
      } else if (this.panel === 'leaders') {
        if (hit(this.leaderPrevBox, px, py)) {
          this.leaderGame = (this.leaderGame + GAMES.length - 1) % GAMES.length;
          ctx.audio.tick();
          this.fetchLeaderboard();
        } else if (hit(this.leaderNextBox, px, py)) {
          this.leaderGame = (this.leaderGame + 1) % GAMES.length;
          ctx.audio.tick();
          this.fetchLeaderboard();
        } else if (hit(this.actionBox, px, py) && hasLeaderboards()) {
          const game = GAMES[this.leaderGame]?.id;
          if (game && !showNativeLeaderboard(game)) this.say(t('Таблица лидеров недоступна'));
        }
      } else if (this.panel === 'achievements') {
        if (ctx.input.hasAchievements && hit(this.actionBox, px, py) && !ctx.input.showAchievements()) {
          this.say(t('Достижения Google Play недоступны'));
        }
      } else if (this.panel === 'about') {
        if (hit(this.actionBox, px, py)) this.toggle(ctx, 'showFps');
        else if (hit(this.reviewBox, px, py)) {
          ctx.input.requestReview();
          this.say(t('Открываем Google Play...'));
        }
      } else if (this.panel === 'donate') {
        if (hit(this.actionBox, px, py)) {
          if (DONATE_URL) ctx.input.openUrl(DONATE_URL);
          else this.say(t('Спасибо! Ссылка для поддержки появится позже'));
          this.panel = null;
        }
      }
      return;
    }

    // Десять быстрых тапов по балансу — безлимит монет (для тестов).
    if (hit(this.coinBox, px, py, 10)) {
      const now = performance.now();
      this.coinTaps = now - this.coinTapAt < 1500 ? this.coinTaps + 1 : 1;
      this.coinTapAt = now;
      if (this.coinTaps >= 10) {
        this.coinTaps = 0;
        ctx.save.coins = 999999;
        persist(ctx.save);
        ctx.audio.win();
        this.say(t('Монеты: безлимит'));
      }
      return;
    }
    if (hit(this.playBox, px, py)) { this.play(ctx); return; }
    for (const ic of this.icons) {
      if (!hit(ic.box, px, py, 4)) continue;
      ctx.audio.tick();
      if (ic.id === 'donate') {
        this.panel = 'donate';
      } else if (ic.id === 'sound') {
        // быстрый выключатель: глушит и музыку, и звуки разом
        const on = !(ctx.save.sound || ctx.save.music);
        ctx.save.sound = on; ctx.save.music = on;
        applySettings(ctx); persist(ctx.save);
      } else {
        this.panel = ic.id as Panel;
      }
      return;
    }
  };

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    if (!this.bound) {
      ctx.input.onTap(() => this.ctxRef?.scene === this.name);
      ctx.input.onPointer(this.onPointer);
      ctx.input.onEvent((kind) => {
        const c = this.ctxRef;
        if (!c || c.scene !== this.name || this.sinceEnter < 0.3) return;
        if (kind === 'button_tap' && !this.panel && !this.ratingOpen) this.play(c);
      });
      ctx.input.onBack(() => {
        if (this.ctxRef?.scene !== this.name) return false;
        if (this.ratingOpen && this.ctxRef) {
          dismissRatingPrompt(this.ctxRef.save);
          persist(this.ctxRef.save);
          this.ratingOpen = false;
          return true;
        }
        if (this.panel) { this.panel = null; return true; }
        return false; // с главного экрана «назад» закрывает приложение
      });
      this.bound = true;
    }
    this.sinceEnter = 0;
    this.panel = null; this.panelK = 0; this.dragSlider = -1; this.leaving = 0;
    this.ratingOpen = false; this.ratingBoxes = null;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (duel.connected && duel.activeMatch && duel.wantStart) {
      ctx.go('hub'); // Hub consumes the committed start on its next update.
      return;
    }
    this.t += dt;
    this.sinceEnter += dt;
    this.noteT = Math.max(0, this.noteT - dt);
    this.panelK = damp(this.panelK, this.panel ? 1 : 0, 0.05, dt);
    if (!this.ratingOpen && !this.panel && this.leaving <= 0 && this.sinceEnter > 0.5
      && ratingPromptDue(ctx.save)) {
      this.ratingOpen = true;
      ctx.audio.tick();
    }
    ctx.input.consumeDelta();
    ctx.input.consumeNav();

    if (this.leaving > 0) {
      this.leaving -= dt;
      ctx.r.camZoom = damp(ctx.r.camZoom, 1.32, 0.1, dt);
      if (this.leaving <= 0) ctx.go('hub');
    }
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const portrait = w < h || w < 520;

    r.gradient([[0, INK_DEEP], [0.58, INK_BG], [1, '#153447']]);
    this.drawTableBackdrop(g, w, h);

    r.camera();
    g.translate(-w / 2 + r.camX, -h / 2 + r.camY);
    r.camX = 0; r.camY = 0;

    // Баланс монет в правом верхнем углу
    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 13, 700) + 34;
    const coinX = w - cwid - (portrait ? 16 : 20);
    const coinY = portrait ? 14 : 12;
    this.coinBox = { x: coinX, y: coinY, w: cwid, h: 26 };
    r.circle(coinX + 13, coinY + 13, 5.5, APRICOT);
    r.text(coins, coinX + cwid - 11, coinY + 13.5, 13, APRICOT, 'right', 700);

    if (portrait) {
      this.renderPortrait(ctx, g, w, h);
    } else {
      this.renderLandscape(ctx, g, w, h);
    }

    r.restore();

    r.ui();
    r.vignette(0.38);
    if (this.panelK > 0.01) this.drawPanel(ctx);
    if (this.ratingOpen) this.ratingBoxes = drawRatingDialog(r, w, h, this.t);
    if (this.noteT > 0) {
      g.globalAlpha = clamp(this.noteT * 2, 0, 1);
      const tw = r.textWidth(this.note, 12, 600) + 30;
      r.roundRect(w / 2 - tw / 2, h - 44, tw, 30, 15, 'rgba(11, 29, 43, 0.96)');
      g.strokeStyle = 'rgba(160, 242, 219, 0.35)';
      g.lineWidth = 1;
      g.stroke();
      r.text(this.note, w / 2, h - 28.5, 12, APRICOT, 'center', 600);
      g.globalAlpha = 1;
    }
    r.restore();
  }

  private drawTableBackdrop(g: G, w: number, h: number) {
    g.save();
    // Тонкая сетка оптического стола
    const step = 48;
    g.strokeStyle = 'rgba(160, 242, 219, 0.045)';
    g.lineWidth = 1;
    g.beginPath();
    for (let x = step; x < w; x += step) {
      g.moveTo(x, 0); g.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      g.moveTo(0, y); g.lineTo(w, y);
    }
    g.stroke();

    // Изолинии светового контура — спокойное дыхание без ярких вспышек
    const segs = 18;
    for (let k = 0; k < 4; k++) {
      const baseY = h * (0.24 + k * 0.18);
      g.strokeStyle = k % 2 === 0 ? 'rgba(160, 242, 219, 0.08)' : 'rgba(36, 85, 104, 0.32)';
      g.lineWidth = 1.2;
      g.beginPath();
      for (let i = 0; i <= segs; i++) {
        const fx = i / segs;
        const x = fx * w;
        const y = baseY + Math.sin(fx * 4.2 + this.t * 0.45 + k * 1.1) * (10 + k * 3);
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
    }

    // Приводные метки углов листа кальки
    g.strokeStyle = 'rgba(235, 242, 234, 0.16)';
    g.lineWidth = 1;
    const m = 10, arm = 12;
    g.beginPath();
    g.moveTo(m, m + arm); g.lineTo(m, m); g.lineTo(m + arm, m);
    g.moveTo(m, h - m - arm); g.lineTo(m, h - m); g.lineTo(m + arm, h - m);
    g.moveTo(w - m - arm, h - m); g.lineTo(w - m, h - m); g.lineTo(w - m, h - m - arm);
    g.stroke();
    g.restore();
  }

  private renderLandscape(ctx: SceneContext, g: G, w: number, h: number) {
    const { r } = ctx;
    const compact = h < 350 || w < 700;
    const padX = compact ? 22 : 34;
    const plateX = Math.round(w * (compact ? 0.55 : 0.53));
    const plateY = 46;
    const plateW = w - plateX - (compact ? 18 : 26);
    const plateH = h - plateY - (compact ? 16 : 22);

    this.drawPlateFrame(ctx.r, g, plateX, plateY, plateW, plateH);
    drawCabinetPlate(g, plateX, plateY, plateW, plateH, this.t);

    const leftW = plateX - padX - 18;
    const topY = compact ? 22 : 34;

    // Надзаголовок
    r.text(t('ОПТИЧЕСКИЙ СТОЛ · 11 ИГР'), padX, topY, compact ? 10 : 11, SEA_GLASS, 'left', 700);

    // Асимметричный заголовок S Pen / Arcade
    const titleSize = compact ? 33 : Math.min(46, Math.round(h * 0.115));
    const line1Y = topY + (compact ? 30 : 38);
    const line2Y = line1Y + titleSize * 0.96;

    g.save();
    g.font = font(titleSize, 800);
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillStyle = PAPER_WHITE;
    g.fillText('S PEN', padX, line1Y);
    const penW = g.measureText('S PEN').width;
    g.fillStyle = APRICOT;
    g.fillRect(padX + penW + 10, line1Y - 2, Math.max(18, leftW - penW - 18), 2.5);

    g.fillStyle = SEA_GLASS;
    g.fillText('ARCADE', padX + (compact ? 12 : 18), line2Y);
    g.restore();
    // Фирменный штрих пера и шкала прибора под заголовком
    drawInkUnderline(r, padX + (compact ? 14 : 20), line2Y + titleSize * 0.58, Math.min(leftW * 0.68, 190), this.t, SEA_GLASS, 0.9);
    drawScaleTicks(r, padX + (compact ? 14 : 20), line2Y + titleSize * 0.58 + 8, Math.min(leftW * 0.68, 190), 18, this.t, SEA_GLASS);

    // Кнопка «Играть»
    const playW = Math.min(leftW, compact ? 220 : 246);
    const playH = compact ? 44 : 50;
    const playY = Math.min(line2Y + titleSize / 2 + (compact ? 24 : 30), h - playH - (compact ? 74 : 86));
    this.drawPlayButton(ctx, g, padX, playY, playW, playH);

    // Ряд действий
    const n = this.icons.length;
    const iconSize = compact ? 36 : 42;
    const gap = Math.min(compact ? 58 : 68, (leftW - iconSize) / Math.max(1, n - 1));
    const iconY = Math.min(playY + playH + (compact ? 32 : 38), h - 28);
    this.icons.forEach((ic, i) => {
      const cx = padX + iconSize / 2 + i * gap;
      this.drawActionIcon(ctx, g, ic, cx, iconY, iconSize);
    });
  }

  private renderPortrait(ctx: SceneContext, g: G, w: number, h: number) {
    const { r } = ctx;
    const padX = 20;
    const innerW = w - padX * 2;

    r.text(t('ОПТИЧЕСКИЙ СТОЛ · 11 ИГР'), padX, 26, 10, SEA_GLASS, 'left', 700);
    const titleSize = Math.min(36, Math.round(w * 0.095));
    const line1Y = 58;
    const line2Y = line1Y + titleSize * 0.94;

    g.save();
    g.font = font(titleSize, 800);
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillStyle = PAPER_WHITE;
    g.fillText('S PEN', padX, line1Y);
    g.fillStyle = SEA_GLASS;
    g.fillText('ARCADE', padX + 14, line2Y);
    g.restore();
    drawInkUnderline(r, padX + 16, line2Y + titleSize * 0.58, Math.min(innerW * 0.56, 170), this.t, SEA_GLASS, 0.9);
    drawScaleTicks(r, padX + 16, line2Y + titleSize * 0.58 + 8, Math.min(innerW * 0.56, 170), 18, this.t, SEA_GLASS);

    const plateY = line2Y + titleSize * 0.68 + 20;
    const bottomReserve = 228;
    const plateH = clamp(h - plateY - bottomReserve, 140, 270);
    this.drawPlateFrame(ctx.r, g, padX, plateY, innerW, plateH);
    drawCabinetPlate(g, padX, plateY, innerW, plateH, this.t);

    const playW = Math.min(250, innerW);
    const playH = 50;
    const playY = plateY + plateH + 20;
    this.drawPlayButton(ctx, g, (w - playW) / 2, playY, playW, playH);

    const n = this.icons.length;
    const iconSize = 40;
    const gap = Math.min(66, (innerW - iconSize) / Math.max(1, n - 1));
    const totalSpan = (n - 1) * gap;
    const iconY = Math.min(playY + playH + 40, h - 30);
    this.icons.forEach((ic, i) => {
      const cx = w / 2 - totalSpan / 2 + i * gap;
      this.drawActionIcon(ctx, g, ic, cx, iconY, iconSize);
    });
  }

  private drawPlateFrame(r: SceneContext['r'], g: G, x: number, y: number, w: number, h: number) {
    r.roundRect(x, y, w, h, 14, 'rgba(11, 29, 43, 0.56)');
    g.strokeStyle = 'rgba(160, 242, 219, 0.22)';
    g.lineWidth = 1;
    g.stroke();
  }

  private drawPlayButton(ctx: SceneContext, g: G, x: number, y: number, w: number, h: number) {
    const { r } = ctx;
    const pulse = 1 + Math.sin(this.t * 2.6) * 0.015;
    this.playBox = { x, y, w, h };

    g.save();
    g.translate(x + w / 2, y + h / 2);
    g.scale(pulse, pulse);
    r.glow(0, 0, w * 0.55, APRICOT, 0.22);
    r.roundRect(-w / 2, -h / 2, w, h, h / 2, APRICOT);
    g.strokeStyle = 'rgba(235, 242, 234, 0.65)';
    g.lineWidth = 1.2;
    g.stroke();

    // Треугольник запуска
    const triX = -w * 0.26;
    const triS = h * 0.19;
    g.fillStyle = INK_DEEP;
    g.beginPath();
    g.moveTo(triX, -triS);
    g.lineTo(triX + triS * 1.55, 0);
    g.lineTo(triX, triS);
    g.closePath();
    g.fill();

    r.text(t('ИГРАТЬ'), w * 0.05, 1, Math.round(h * 0.36), INK_DEEP, 'center', 800);
    g.restore();
  }

  private drawActionIcon(ctx: SceneContext, g: G, ic: { id: string; label: string; box: Box }, cx: number, cy: number, size: number) {
    const { r } = ctx;
    ic.box = { x: cx - size / 2, y: cy - size / 2, w: size, h: size + 18 };
    // Только значок, без круглой подложки-плашки.
    const muted = ic.id === 'sound' && !(ctx.save.sound || ctx.save.music);
    drawIcon(g, muted ? 'mute' : ic.id, cx, cy, size * 0.3, PAPER_WHITE);
    r.text(ic.label, cx, cy + size / 2 + 11, 10, MUTED, 'center', 600);
  }

  private drawPanel(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const k = this.panelK;
    const which = this.panel;
    drawScrim(r, w, h, 0.84 * k);
    if (!which) return;

    const wide = which === 'records' || which === 'achievements' || which === 'leaders';
    const pw = Math.min(w - 24, wide ? 580 : 490);
    const ph = Math.min(h - 16, (which === 'records' || which === 'settings') ? 396 : (which === 'achievements' || which === 'leaders') ? 640 : 336);
    const px = (w - pw) / 2;
    const py = (h - ph) / 2 + (1 - k) * 24;
    this.panelBox = { x: px, y: py, w: pw, h: ph };

    g.save();
    g.globalAlpha = k;
    drawPlate(r, px, py, pw, ph, {
      radius: 20,
      fill: 'rgba(13, 33, 48, 0.97)',
      accent: SEA_GLASS,
      accentAlpha: 0.42,
      glow: true,
      glowY: 30,
    });

    const title = which === 'settings' ? t('НАСТРОЙКИ')
      : which === 'records' ? t('РЕКОРДЫ · 11 ИГР')
      : which === 'achievements' ? t('ДОСТИЖЕНИЯ')
      : which === 'leaders' ? t('ЛИДЕРЫ')
      : which === 'donate' ? t('ПОДДЕРЖАТЬ АВТОРА')
      : t('ОБ ИГРЕ');
    r.text(title, px + 24, py + 29, TYPE.title.size, PAPER_WHITE, 'left', TYPE.title.weight);
    drawInkUnderline(r, px + 24, py + 42, Math.min(140, pw * 0.34), this.t, SEA_GLASS, 0.9);

    this.closeBox = { x: px + pw - 48, y: py + 11, w: 38, h: 38 };
    drawCloseButton(r, px + pw - 29, py + 30, 15);

    const top = py + 58;
    const bodyH = ph - 58 - 14;

    if (which === 'leaders') {
      const game = GAMES[clamp(this.leaderGame, 0, GAMES.length - 1)];
      const arrowW = 36, arrowH = 36;
      const cy = py + 86;
      this.leaderPrevBox = { x: px + 16, y: cy - arrowH / 2, w: arrowW, h: arrowH };
      this.leaderNextBox = { x: px + pw - 16 - arrowW, y: cy - arrowH / 2, w: arrowW, h: arrowH };
      drawButton(r, this.leaderPrevBox.x, this.leaderPrevBox.y, arrowW, arrowH, '', {
        tone: 'ghost', radius: 12, fontSize: 0, plate: false,
        icon: (gg, x, y, col, size) => drawIcon(gg, 'prev', x, y, size * 0.42, col),
      });
      drawButton(r, this.leaderNextBox.x, this.leaderNextBox.y, arrowW, arrowH, '', {
        tone: 'ghost', radius: 12, fontSize: 0, plate: false,
        icon: (gg, x, y, col, size) => drawIcon(gg, 'next', x, y, size * 0.42, col),
      });
      r.text(game.title, px + pw / 2, cy - 7, 15, PAPER_WHITE, 'center', 800);
      const modeLabel = t(MODE_LABEL[game.mode]);
      const chipW = r.textWidth(modeLabel, 9.5, 700) + 20;
      drawChip(r, px + pw / 2 - chipW / 2, cy + 5, chipW, 18, modeLabel, {
        color: game.color, fill: 'rgba(36, 85, 104, 0.55)', fontSize: 9.5,
      });
      drawInkUnderline(r, px + pw / 2 - 34, cy + 33, 68, this.t, game.color, 0.6);

      const listTop = py + 124;
      const hasNative = hasLeaderboards();
      const btnH = hasNative ? 38 : 0;
      const listBottom = py + ph - (hasNative ? btnH + 16 : 12);
      const centerY = (listTop + listBottom) / 2;

      if (this.leaderLoading) {
        const cx0 = px + pw / 2, cy0 = centerY - 8;
        for (let i = 0; i < 3; i++) {
          const ph2 = (this.t * 1.6 + i * 0.3) % 1;
          const wave = Math.sin(ph2 * Math.PI);
          r.circle(cx0 + (i - 1) * 16, cy0, 3 + wave * 2.6, `rgba(160, 242, 219, ${(0.3 + 0.55 * wave).toFixed(2)})`);
        }
        r.text(t('Загрузка…'), cx0, cy0 + 26, 12.5, MUTED, 'center', 600);
      } else if (!this.leaderData || !this.leaderData.ok) {
        const err = this.leaderData?.error;
        const msg = err === 'unavailable' ? t('Таблица лидеров недоступна') : t('Не удалось загрузить таблицу лидеров');
        const sub = err === 'unavailable' ? t('Впишите ID таблиц лидеров в Play Console') : t('Проверьте вход в Google Play Игры');
        r.circle(px + pw / 2, centerY - 36, 21, 'rgba(160, 242, 219, 0.08)');
        r.ring(px + pw / 2, centerY - 36, 21, 'rgba(160, 242, 219, 0.3)', 1.2);
        drawIcon(g, 'records', px + pw / 2, centerY - 36, 8, SEA_GLASS);
        r.text(msg, px + pw / 2, centerY, 13, PAPER_WHITE, 'center', 700);
        r.text(sub, px + pw / 2, centerY + 20, 10.5, MUTED, 'center', 500);
      } else {
        const rows = this.leaderData.rows;
        const own = this.leaderData.own;
        const ownH = 42;
        const ownY = listBottom - ownH;
        const listAreaBottom = ownY - 8;
        const listAreaH = listAreaBottom - listTop;

        const showPodium = rows.length >= 3 && listAreaH >= 240;
        if (showPodium) this.drawPodium(r, px, pw, listTop, rows.slice(0, 3), own);

        const restTop = showPodium ? listTop + 114 : listTop;
        r.text(t('Место'), px + 30, restTop + 6, 9.5, MUTED, 'left', 700);
        r.text(t('Игрок'), px + 78, restTop + 6, 9.5, MUTED, 'left', 700);
        r.text(t('Очки'), px + pw - 26, restTop + 6, 9.5, MUTED, 'right', 700);

        const rowsTop = restTop + 16;
        const rest = rows.slice(showPodium ? 3 : 0, 10);
        if (rows.length === 0) {
          r.text(t('Пока нет результатов'), px + pw / 2, rowsTop + 34, 12.5, MUTED, 'center', 600);
        }
        const avail = listAreaBottom - rowsTop;
        if (rest.length > 0 && avail > 12) {
          const rowH = Math.min(36, Math.max(18, avail / rest.length));
          rest.forEach((row, i) => {
            const y = rowsTop + i * rowH;
            const rh = rowH - 3;
            const cyRow = y + rh / 2;
            const highlight = own !== null && (row.rank === own.rank || (row.rank <= 0 && row.name === own.name));
            r.roundRect(px + 16, y, pw - 32, rh, Math.min(11, rh / 2.4), highlight ? 'rgba(160, 242, 219, 0.15)' : 'rgba(255,255,255,0.04)');
            r.text(row.rank > 0 ? `${row.rank}` : '—', px + 30, cyRow, 11.5, highlight ? SEA_GLASS : PAPER_WHITE, 'left', 800);
            const name = fitText(r, row.name, 11.5, 600, pw - 32 - 62 - 108);
            r.text(name, px + 78, cyRow, 11.5, PAPER_WHITE, 'left', 600);
            r.text(row.displayScore, px + pw - 26, cyRow, 12, APRICOT, 'right', 800);
          });
        }

        // Строка «Вы»: своя позиция всегда на виду
        r.roundRect(px + 16, ownY, pw - 32, ownH, 13, 'rgba(160, 242, 219, 0.10)');
        g.strokeStyle = 'rgba(160, 242, 219, 0.38)';
        g.lineWidth = 1.2;
        g.stroke();
        r.roundRect(px + 16, ownY + 8, 3, ownH - 16, 1.5, SEA_GLASS);
        const ownCy = ownY + ownH / 2 + 0.5;
        r.text(t('Вы'), px + 32, ownCy, 12, SEA_GLASS, 'left', 800);
        if (own) {
          r.text(own.rank > 0 ? `${own.rank}` : '—', px + 78, ownCy, 12.5, PAPER_WHITE, 'left', 800);
          const nm = fitText(r, own.name, 12, 600, Math.max(40, pw - 246));
          r.text(nm, px + 120, ownCy, 12, PAPER_WHITE, 'left', 600);
          r.text(own.displayScore, px + pw - 26, ownCy, 13, APRICOT, 'right', 800);
        } else {
          r.text(t('Нет результата'), px + 78, ownCy, 11.5, MUTED, 'left', 600);
        }
      }
      if (hasNative) {
        const bw = Math.min(pw - 48, 300);
        this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - btnH - 12, w: bw, h: btnH };
        drawButton(r, this.actionBox.x, this.actionBox.y, bw, btnH, t('ОТКРЫТЬ В GOOGLE PLAY'), {
          tone: 'primary', accent: SEA_GLASS, fontSize: 11,
          icon: (gg, x, y, col, size) => drawIcon(gg, 'records', x, y, size * 0.5, col),
        });
      } else {
        this.actionBox = { x: -1, y: -1, w: 0, h: 0 };
      }
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
    } else if (which === 'achievements') {
      const hasAchievements = ctx.input.hasAchievements;
      const list = achievementProgress(ctx.save);
      const done = list.filter((p) => p.unlocked).length;
      const total = Math.max(1, list.length);

      // Сводка: счётчик и шкала прогресса
      const sumY = py + 56;
      r.text(t('Открыто {0} из {1}', { 0: done, 1: total }), px + 24, sumY + 6, 11.5, MUTED, 'left', 600);
      r.text(`${Math.round((done / total) * 100)}%`, px + pw - 24, sumY + 6, 11.5, SEA_GLASS, 'right', 800);
      drawProgressBar(r, px + 24, sumY + 17, pw - 48, 5, done / total, SEA_GLASS);

      const btnH = 36;
      if (hasAchievements) {
        const bw = Math.min(pw - 48, 260);
        this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - btnH - 12, w: bw, h: btnH };
        drawButton(r, this.actionBox.x, this.actionBox.y, bw, btnH, t('GOOGLE PLAY'), {
          tone: 'secondary', accent: SEA_GLASS, fontSize: 11,
          icon: (gg, x, y, col, size) => drawIcon(gg, 'records', x, y, size * 0.5, col),
        });
      } else {
        this.actionBox = { x: -1, y: -1, w: 0, h: 0 };
      }
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };

      const listTop = sumY + 32;
      const listBottom = py + ph - (hasAchievements ? btnH + 20 : 10);
      const rowH = Math.max(22, (listBottom - listTop) / list.length);

      list.forEach((p, i) => {
        const y = listTop + i * rowH + 1.5;
        const rh = rowH - 3;
        const cy = y + rh / 2;
        const detailed = rowH >= 42;
        const medR = Math.max(8, Math.min(18, rh * 0.34));
        const mx = px + 24 + medR;

        rrPath(g, px + 14, y, pw - 28, rh, Math.min(14, rh / 2.4));
        g.fillStyle = p.unlocked ? 'rgba(160, 242, 219, 0.10)' : 'rgba(255, 255, 255, 0.035)';
        g.fill();
        g.strokeStyle = p.unlocked ? 'rgba(160, 242, 219, 0.30)' : 'rgba(235, 242, 234, 0.09)';
        g.lineWidth = 1;
        g.stroke();

        drawAchievementMedal(r, p.def.key, mx, cy, medR, p.unlocked, this.t + i * 0.6);

        const textX = mx + medR + 12;
        const rightBlock = detailed ? 74 : 46;
        const maxW = Math.max(40, px + pw - 24 - rightBlock - textX);
        const title = fitText(r, p.def.title, detailed ? 12.5 : 10.5, 700, maxW);
        r.text(title, textX, detailed ? cy - 8.5 : cy + 0.5, detailed ? 12.5 : 10.5, p.unlocked ? PAPER_WHITE : '#a9c1cc', 'left', 700);
        if (detailed) {
          const desc = fitText(r, p.def.desc, 9.5, 500, maxW);
          r.text(desc, textX, cy + 8.5, 9.5, MUTED, 'left', 500);
        }

        if (p.unlocked) {
          drawCheckSeal(r, px + pw - 24 - 9, cy, detailed ? 9 : 7, SEA_GLASS);
        } else {
          const f = clamp(p.value / Math.max(1, p.target), 0, 1);
          const barW = detailed ? 64 : 42;
          const barX = px + pw - 24 - barW;
          r.text(`${p.value}/${p.target}`, px + pw - 24, cy - (detailed ? 9 : 0.5), 9.5, APRICOT, 'right', 700);
          if (detailed) drawProgressBar(r, barX, cy + 4, barW, 4.5, f, APRICOT);
        }
      });
    } else if (which === 'settings') {
      const rowCount = SLIDERS.length + TOGGLES.length + 1;
      const rh = Math.min(60, bodyH / rowCount);
      this.rowBoxes = [];
      const rowBg = (b: Box) => {
        r.roundRect(b.x, b.y + 2, b.w, b.h - 4, 12, 'rgba(235, 242, 234, 0.035)');
      };
      SLIDERS.forEach((sl, i) => {
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        rowBg(b);
        const v = ctx.save[sl.key];
        const f = clamp((v - sl.min) / (sl.max - sl.min), 0, 1);
        const cy = b.y + rh / 2;
        r.text(sl.label, b.x + 16, cy - 12, 13, PAPER_WHITE, 'left', 600);
        drawChip(r, b.x + b.w - 16 - 52, cy - 24, 52, 20,
          sl.key === 'vibrateStrength' ? `${Math.round(v)}%` : `${Math.round(v * 100)}%`, {
          color: SEA_GLASS, fill: 'rgba(160, 242, 219, 0.12)', fontSize: 10.5,
        });
        drawSlider(r, b.x + 16, cy + 12, b.w - 32, f, SEA_GLASS, this.dragSlider === i);
      });
      TOGGLES.forEach(({ key, label }, j) => {
        const i = SLIDERS.length + j;
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        rowBg(b);
        const cy = b.y + rh / 2;
        r.text(label, b.x + 16, cy, 14, PAPER_WHITE, 'left', 600);
        drawToggle(r, b.x + b.w - 16 - 50, cy, ctx.save[key], SEA_GLASS);
      });
      {
        const i = SLIDERS.length + TOGGLES.length;
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        rowBg(b);
        const cy = b.y + rh / 2;
        const ru = getLang() === 'ru';
        r.text(t('Язык'), b.x + 16, cy, 14, PAPER_WHITE, 'left', 600);
        const pillW = 48, pillH = 26;
        const x0 = b.x + b.w - 16 - pillW * 2 - 6;
        drawButton(r, x0, cy - pillH / 2, pillW, pillH, 'РУС', {
          tone: ru ? 'primary' : 'ghost', accent: SEA_GLASS, fontSize: 10.5, radius: pillH / 2, glow: false,
        });
        drawButton(r, x0 + pillW + 6, cy - pillH / 2, pillW, pillH, 'ENG', {
          tone: ru ? 'ghost' : 'primary', accent: SEA_GLASS, fontSize: 10.5, radius: pillH / 2, glow: false,
        });
      }
    } else if (which === 'records') {
      const hasAchievements = ctx.input.hasAchievements;
      const btnH = 36;
      const listH = bodyH - (hasAchievements ? btnH + 14 : 0);
      const twoCols = pw >= 440;

      const modeHeader = (label: string, x: number, y: number) => {
        r.roundRect(x, y - 5, 3, 10, 1.5, SEA_GLASS);
        r.text(label, x + 9, y, 10, SEA_GLASS, 'left', 800);
      };

      if (twoCols) {
        const cw = (pw - 44) / 2;
        // Левая колонка: «В воздухе» (только если модель с S Pen + гироскопом)
        const airGames = visibleGames().filter(gm => gm.mode === 'air');
        const airX = px + 18;
        if (airGames.length) {
          modeHeader(MODE_LABEL.air.toUpperCase(), airX + 4, top + 8);
          const airRowH = Math.min(28, (listH - 22) / Math.max(1, airGames.length));
          airGames.forEach((gm, idx) => {
            const y = top + 22 + idx * airRowH + airRowH / 2;
            const best = ctx.save.best[gm.id] ?? 0;
            r.circle(airX + 6, y, 4, gm.color);
            r.text(gm.title, airX + 16, y, 11.5, PAPER_WHITE, 'left', 600);
            r.text(best > 0 ? `${best}` : '—', airX + cw - 6, y, 12.5, best > 0 ? APRICOT : PALETTE.mutedDim, 'right', 800);
          });
        }

        // Правая колонка: «Над экраном» и «На стекле»
        const rightX = px + 26 + cw;
        let ry = top;
        const rightModes: ArcadeMode[] = ['hover', 'ink'];
        rightModes.forEach((m) => {
          const list = visibleGames().filter(gm => gm.mode === m);
          if (!list.length) return;
          modeHeader(MODE_LABEL[m].toUpperCase(), rightX + 4, ry + 8);
          ry += 22;
          const rowH = Math.min(28, (listH - 58) / 4);
          list.forEach((gm) => {
            const y = ry + rowH / 2;
            const best = ctx.save.best[gm.id] ?? 0;
            r.circle(rightX + 6, y, 4, gm.color);
            r.text(gm.title, rightX + 16, y, 11.5, PAPER_WHITE, 'left', 600);
            r.text(best > 0 ? `${best}` : '—', rightX + cw - 6, y, 12.5, best > 0 ? APRICOT : PALETTE.mutedDim, 'right', 800);
            ry += rowH;
          });
          ry += 12;
        });
      } else {
        // Одна колонка для узких/портретных экранов
        let ry = top;
        const games = visibleGames();
        const modes = visibleModes();
        const totalRows = games.length;
        const headerSpan = modes.length * 22;
        const rowH = Math.min(28, (listH - headerSpan) / Math.max(1, totalRows));
        modes.forEach((m) => {
          const list = games.filter(gm => gm.mode === m);
          modeHeader(MODE_LABEL[m].toUpperCase(), px + 20, ry + 9);
          ry += 22;
          list.forEach((gm) => {
            const y = ry + rowH / 2;
            const best = ctx.save.best[gm.id] ?? 0;
            r.circle(px + 24, y, 4, gm.color);
            r.text(gm.title, px + 36, y, 12, PAPER_WHITE, 'left', 600);
            r.text(best > 0 ? `${best}` : '—', px + pw - 22, y, 12.5, best > 0 ? APRICOT : PALETTE.mutedDim, 'right', 800);
            ry += rowH;
          });
          ry += 4;
        });
      }

      {
        const gap = 8;
        const bw = (pw - 36 - gap) / 2;
        const by = py + ph - btnH - 12;
        this.actionBox = { x: px + 18, y: by, w: bw, h: btnH };
        drawButton(r, this.actionBox.x, this.actionBox.y, bw, btnH, t('ДОСТИЖЕНИЯ'), {
          tone: 'secondary', accent: SEA_GLASS, fontSize: 11.5,
        });
        this.leaderBox = { x: px + 18 + bw + gap, y: by, w: bw, h: btnH };
        drawButton(r, this.leaderBox.x, this.leaderBox.y, bw, btnH, t('ЛИДЕРЫ'), {
          tone: 'primary', accent: SEA_GLASS, fontSize: 11.5,
        });
      }
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
    } else if (which === 'donate') {
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
      const lines = [
        t('ПОДДЕРЖАТЬ РАЗРАБОТКУ'),
        '',
        t('S Pen Arcade создана независимым разработчиком.'),
        t('Если вам нравятся мини-игры со стилусом,'),
        t('вы можете поддержать автора через СБП / Ozon Банк.'),
        '',
        t('Каждый донат помогает развивать режимы'),
        t('и добавлять новые мини-игры. Спасибо!'),
      ];
      lines.forEach((line, i) => {
        r.text(line, px + 24, top + 8 + i * 20, i === 0 ? 13.5 : 12, i === 0 ? APRICOT : PAPER_WHITE, 'left', i === 0 ? 700 : 500);
      });
      if (lines[0]) drawInkUnderline(r, px + 24, top + 22, 112, this.t, APRICOT, 0.85);
      const bw = Math.min(pw - 48, 280), bh = 42;
      this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - bh - 14, w: bw, h: bh };
      drawButton(r, this.actionBox.x, this.actionBox.y, bw, bh, t('ПОДДЕРЖАТЬ'), {
        tone: 'primary', accent: APRICOT, fontSize: 13.5,
        icon: (gg, x, y, col, size) => drawIcon(gg, 'donate', x, y, size * 0.5, col),
      });
    } else {
      const x = px + 24;
      const line = clamp((ph - 120) / 9, 16, 21);
      r.text(t('Версия {0}', { 0: (VERSION) }), px + pw - 58, py + 29, 12, MUTED, 'right', 500);
      r.text(t('11 мини-игр для S Pen'), x, top + 6, 20, SEA_GLASS, 'left', 800);
      drawInkUnderline(r, x, top + 22, Math.min(150, pw * 0.4), this.t, SEA_GLASS, 0.85);

      const bodyY = top + 6 + line * 1.7;
      r.text(t('Рисуй руны прямо в воздухе.'), x, bodyY, 14.5, PAPER_WHITE, 'left', 500);
      r.text(t('Веди стаю рыб, не касаясь экрана.'), x, bodyY + line, 14.5, PAPER_WHITE, 'left', 500);
      r.text(t('Чини фарфор штрихами по стеклу.'), x, bodyY + line * 2, 14.5, PAPER_WHITE, 'left', 500);

      r.text(t('Играй один или позови друга на гонку.'), x, bodyY + line * 3.5, 13.5, PAPER_WHITE, 'left', 500);
      r.text(t('Для двоих — два телефона рядом.'), x, bodyY + line * 4.5, 13.5, PAPER_WHITE, 'left', 500);

      r.text(t('Музыка семи игр и меню: Kevin MacLeod'), x, py + ph - 86, 11, MUTED, 'left', 500);
      r.text(t('incompetech.com · CC BY 4.0 · Записи сокращены.'), x, py + ph - 70, 11, MUTED, 'left', 500);

      const btnW = Math.min(180, (pw - 52) / 2), btnH = 38;
      this.reviewBox = { x: px + 20, y: py + ph - btnH - 14, w: btnW, h: btnH };
      drawButton(r, this.reviewBox.x, this.reviewBox.y, btnW, btnH, t('ОЦЕНИТЬ В GOOGLE PLAY'), {
        tone: 'secondary', accent: SEA_GLASS, fontSize: 10.5, radius: 12,
      });

      this.actionBox = { x: px + pw - 20 - btnW, y: py + ph - btnH - 14, w: btnW, h: btnH };
      drawButton(r, this.actionBox.x, this.actionBox.y, btnW, btnH, '', {
        tone: 'ghost', radius: 12, fontSize: 0,
      });
      r.text('FPS', this.actionBox.x + 16, this.actionBox.y + btnH / 2 + 1, 12, PAPER_WHITE, 'left', 600);
      drawToggle(r, this.actionBox.x + btnW - 16 - 50, this.actionBox.y + btnH / 2, ctx.save.showFps, SEA_GLASS);
    }
    g.restore();
  }

  /** Пьедестал топ-3: 2-е место слева, 1-е в центре, 3-е справа. */
  private drawPodium(
    r: SceneContext['r'],
    px: number, pw: number, top: number,
    rows: LeaderboardData['rows'],
    own: LeaderboardData['own'],
  ) {
    const g = r.ctx;
    const gap = 10;
    const colW = (pw - 36 - gap * 2) / 3;
    const baseY = top + 106;
    const cols = [
      { x: px + 18, row: rows[1], bh: 44, color: SEA_GLASS, fill: 'rgba(160, 242, 219, 0.12)', rank: 2 },
      { x: px + 18 + colW + gap, row: rows[0], bh: 60, color: PALETTE.gold, fill: 'rgba(255, 209, 102, 0.14)', rank: 1 },
      { x: px + 18 + (colW + gap) * 2, row: rows[2], bh: 32, color: APRICOT, fill: 'rgba(255, 174, 115, 0.12)', rank: 3 },
    ];
    for (const c of cols) {
      const row = c.row;
      if (!row) continue;
      const cx = c.x + colW / 2;
      const mine = own !== null && (row.rank === own.rank || (row.rank <= 0 && row.name === own.name));

      // Аватар-буква
      if (c.rank === 1) r.glow(cx, top + 16, 26, PALETTE.gold, 0.32);
      r.circle(cx, top + 16, 14, c.fill);
      r.ring(cx, top + 16, 14, c.color, 1.6);
      const initial = (row.name.trim()[0] ?? '?').toUpperCase();
      r.text(initial, cx, top + 16.5, 12.5, c.color, 'center', 800);
      if (c.rank === 1) {
        r.circle(cx + 11, top + 4, 2.2, PALETTE.gold);
      }
      if (mine) r.ring(cx, top + 16, 17.5, PALETTE.seaGlass, 1);

      r.text(fitText(r, row.name, 10.5, 600, colW - 6), cx, top + 39, 10.5, PAPER_WHITE, 'center', 600);

      const py0 = baseY - c.bh;
      rrPath(g, c.x, py0, colW, c.bh, 10);
      g.fillStyle = c.fill;
      g.fill();
      g.save();
      g.strokeStyle = c.color;
      g.globalAlpha *= 0.55;
      g.lineWidth = 1.2;
      g.stroke();
      g.restore();
      r.roundRect(c.x + 8, py0 + 1.5, colW - 16, 2, 1, c.color);
      const numSize = c.rank === 1 ? 21 : 15;
      r.text(`${c.rank}`, cx, py0 + (c.rank === 1 ? 21 : 15), numSize, c.color, 'center', 800);
      r.text(row.displayScore, cx, py0 + (c.rank === 1 ? 43 : 29), c.rank === 1 ? 12 : 10.5, PAPER_WHITE, 'center', 800);
    }
  }
}

/** Обрезает строку многоточием по ширине в пикселях. */
function fitText(r: SceneContext['r'], s: string, size: number, weight: number, maxW: number): string {
  if (maxW <= 0) return '';
  if (r.textWidth(s, size, weight) <= maxW) return s;
  let out = s;
  while (out.length > 1 && r.textWidth(out + '…', size, weight) > maxW) out = out.slice(0, -1);
  return out + '…';
}

/** Значки круглых кнопок. s — «радиус» значка. */
function drawIcon(g: G, id: string, x: number, y: number, s: number, color: string) {
  g.save();
  g.translate(x, y);
  g.fillStyle = color; g.strokeStyle = color;
  g.lineWidth = Math.max(1.6, s * 0.22); g.lineCap = 'round'; g.lineJoin = 'round';
  switch (id) {
    case 'prev': {
      g.beginPath(); g.moveTo(s * 0.5, -s * 0.8); g.lineTo(-s * 0.5, 0); g.lineTo(s * 0.5, s * 0.8); g.stroke();
      break;
    }
    case 'next': {
      g.beginPath(); g.moveTo(-s * 0.5, -s * 0.8); g.lineTo(s * 0.5, 0); g.lineTo(-s * 0.5, s * 0.8); g.stroke();
      break;
    }
    case 'settings': {
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        g.beginPath(); g.moveTo(Math.cos(a) * s * 0.75, Math.sin(a) * s * 0.75); g.lineTo(Math.cos(a) * s * 1.15, Math.sin(a) * s * 1.15); g.stroke();
      }
      g.beginPath(); g.arc(0, 0, s * 0.62, 0, TAU); g.stroke();
      break;
    }
    case 'records': {
      g.beginPath();
      g.moveTo(-s * 0.7, -s); g.lineTo(s * 0.7, -s); g.lineTo(s * 0.5, s * 0.05);
      g.quadraticCurveTo(0, s * 0.55, -s * 0.5, s * 0.05); g.closePath(); g.fill();
      g.fillRect(-s * 0.12, s * 0.3, s * 0.24, s * 0.4);
      g.fillRect(-s * 0.55, s * 0.7, s * 1.1, s * 0.26);
      g.beginPath(); g.arc(-s * 0.72, -s * 0.5, s * 0.34, Math.PI * 0.5, Math.PI * 1.5); g.stroke();
      g.beginPath(); g.arc(s * 0.72, -s * 0.5, s * 0.34, -Math.PI * 0.5, Math.PI * 0.5); g.stroke();
      break;
    }
    case 'donate': {
      g.fillStyle = color;
      g.beginPath();
      g.moveTo(0, s * 0.95);
      g.bezierCurveTo(-s * 1.5, -s * 0.1, -s * 0.8, -s * 1.2, 0, -s * 0.45);
      g.bezierCurveTo(s * 0.8, -s * 1.2, s * 1.5, -s * 0.1, 0, s * 0.95);
      g.fill();
      break;
    }
    case 'sound':
    case 'mute': {
      g.beginPath();
      g.moveTo(-s, -s * 0.35); g.lineTo(-s * 0.45, -s * 0.35); g.lineTo(s * 0.1, -s * 0.9);
      g.lineTo(s * 0.1, s * 0.9); g.lineTo(-s * 0.45, s * 0.35); g.lineTo(-s, s * 0.35); g.closePath(); g.fill();
      if (id === 'sound') {
        g.beginPath(); g.arc(s * 0.15, 0, s * 0.55, -0.9, 0.9); g.stroke();
        g.beginPath(); g.arc(s * 0.15, 0, s * 0.98, -0.9, 0.9); g.stroke();
      } else {
        g.strokeStyle = APRICOT;
        g.beginPath(); g.moveTo(s * 0.45, -s * 0.4); g.lineTo(s * 1.15, s * 0.4);
        g.moveTo(s * 1.15, -s * 0.4); g.lineTo(s * 0.45, s * 0.4); g.stroke();
      }
      break;
    }
    case 'about': {
      g.beginPath(); g.arc(0, -s * 0.72, s * 0.2, 0, TAU); g.fill();
      g.lineWidth = s * 0.36;
      g.beginPath(); g.moveTo(0, -s * 0.2); g.lineTo(0, s * 0.9); g.stroke();
      break;
    }
  }
  g.restore();
}
