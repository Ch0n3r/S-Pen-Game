import { achievementProgress } from '../core/Achievements';
import { requestLeaderboard, showNativeLeaderboard, hasLeaderboards, type LeaderboardData } from '../core/Leaderboards';
import { drawIcon as drawItemIcon } from '../core/Icons';
import { Scene, SceneContext, applySettings, persist } from '../core/Engine';
import { t, getLang, setLang } from '../core/i18n';
import { AnalyticsEvent, track } from '../core/Analytics';
import { duel } from '../core/Duel';
import { ArcadeMode, GAMES, MODE_LABEL } from '../core/ArcadeCatalog';
import { drawCabinetPlate } from '../art/CabinetPlate';
import { DONATE_URL, VERSION } from '../core/version';
import { clamp, damp, TAU } from '../core/math';

type Panel = 'settings' | 'records' | 'achievements' | 'leaders' | 'about' | 'donate' | null;
type G = CanvasRenderingContext2D;
interface Box { x: number; y: number; w: number; h: number; }
const hit = (b: Box, x: number, y: number, pad = 6) =>
  x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;

type SliderKey = 'pointerSpeed' | 'smoothing';
const SLIDERS: { key: SliderKey; label: string; min: number; max: number }[] = [
  { key: 'pointerSpeed', get label() { return t('Чувствительность'); }, min: 0.4, max: 2.5 },
  { key: 'smoothing', get label() { return t('Сглаживание'); }, min: 0, max: 1 },
];
const TOGGLES: { key: 'music' | 'sound' | 'haptics'; label: string }[] = [
  { key: 'music', get label() { return t('Музыка'); } },
  { key: 'sound', get label() { return t('Звуки'); } },
  { key: 'haptics', get label() { return t('Вибрация'); } },
];

const MODES: readonly ArcadeMode[] = ['air', 'hover', 'ink'];

const INK_BG = '#10283A';
const INK_DEEP = '#0B1D2B';
const SEA_GLASS = '#A0F2DB';
const PAPER_WHITE = '#EBF2EA';
const APRICOT = '#FFAE73';
const MUTED = '#8DB3C2';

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
    ctx.save[sl.key] = Math.round((sl.min + f * (sl.max - sl.min)) * 20) / 20;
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
          this.say(t('Открываем RuStore...'));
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
        if (kind === 'button_tap' && !this.panel) this.play(c);
      });
      ctx.input.onBack(() => {
        if (this.ctxRef?.scene !== this.name) return false;
        if (this.panel) { this.panel = null; return true; }
        return false; // с главного экрана «назад» закрывает приложение
      });
      this.bound = true;
    }
    this.sinceEnter = 0;
    this.panel = null; this.panelK = 0; this.dragSlider = -1; this.leaving = 0;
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
    r.roundRect(coinX, coinY, cwid, 26, 13, 'rgba(11, 29, 43, 0.86)');
    g.strokeStyle = 'rgba(160, 242, 219, 0.28)';
    g.lineWidth = 1;
    g.stroke();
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
    g.font = `800 ${titleSize}px "Inter", "Segoe UI", system-ui, sans-serif`;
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

    // Кнопка «Играть»
    const playW = Math.min(leftW, compact ? 220 : 246);
    const playH = compact ? 44 : 50;
    const playY = Math.min(line2Y + titleSize / 2 + (compact ? 15 : 20), h - playH - (compact ? 74 : 86));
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
    g.font = `800 ${titleSize}px "Inter", "Segoe UI", system-ui, sans-serif`;
    g.textAlign = 'left';
    g.textBaseline = 'middle';
    g.fillStyle = PAPER_WHITE;
    g.fillText('S PEN', padX, line1Y);
    g.fillStyle = SEA_GLASS;
    g.fillText('ARCADE', padX + 14, line2Y);
    g.restore();

    const plateY = line2Y + titleSize * 0.68 + 12;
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
    r.circle(cx, cy, size / 2, 'rgba(11, 29, 43, 0.85)');
    r.ring(cx, cy, size / 2, 'rgba(160, 242, 219, 0.3)', 1.2);
    const muted = ic.id === 'sound' && !(ctx.save.sound || ctx.save.music);
    drawIcon(g, muted ? 'mute' : ic.id, cx, cy, size * 0.26, PAPER_WHITE);
    r.text(ic.label, cx, cy + size / 2 + 11, 10, MUTED, 'center', 600);
  }

  private drawPanel(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const k = this.panelK;
    r.roundRect(0, 0, w, h, 0, `rgba(7, 17, 26, ${0.8 * k})`);
    const which = this.panel;
    if (!which) return;

    const pw = Math.min(w - 24, which === 'records' || which === 'achievements' || which === 'leaders' ? 560 : 480);
    const ph = Math.min(h - 16, which === 'records' ? 390 : (which === 'achievements' || which === 'leaders') ? 620 : 330);
    const px = (w - pw) / 2;
    const py = (h - ph) / 2 + (1 - k) * 24;
    this.panelBox = { x: px, y: py, w: pw, h: ph };

    g.globalAlpha = k;
    r.roundRect(px, py, pw, ph, 18, 'rgba(16, 40, 58, 0.97)');
    g.strokeStyle = 'rgba(160, 242, 219, 0.42)';
    g.lineWidth = 1.4;
    g.stroke();

    const title = which === 'settings' ? t('НАСТРОЙКИ')
      : which === 'records' ? t('РЕКОРДЫ · 11 ИГР')
      : which === 'achievements' ? t('ДОСТИЖЕНИЯ')
      : which === 'leaders' ? t('ЛИДЕРЫ')
      : which === 'donate' ? t('ПОДДЕРЖАТЬ АВТОРА')
      : t('ОБ ИГРЕ');
    r.text(title, px + 22, py + 28, 16, PAPER_WHITE, 'left', 800);

    this.closeBox = { x: px + pw - 46, y: py + 10, w: 36, h: 36 };
    r.circle(px + pw - 28, py + 28, 15, 'rgba(255, 255, 255, 0.08)');
    g.strokeStyle = PAPER_WHITE; g.lineWidth = 2.1; g.lineCap = 'round';
    g.beginPath();
    g.moveTo(px + pw - 34, py + 22); g.lineTo(px + pw - 22, py + 34);
    g.moveTo(px + pw - 22, py + 22); g.lineTo(px + pw - 34, py + 34);
    g.stroke();
    g.lineCap = 'butt';

    const top = py + 52;
    const bodyH = ph - 52 - 14;

    if (which === 'leaders') {
      const game = GAMES[clamp(this.leaderGame, 0, GAMES.length - 1)];
      const arrowW = 34, arrowH = 34;
      const cy = py + 82;
      this.leaderPrevBox = { x: px + 12, y: cy - arrowH / 2, w: arrowW, h: arrowH };
      this.leaderNextBox = { x: px + pw - 12 - arrowW, y: cy - arrowH / 2, w: arrowW, h: arrowH };
      r.roundRect(this.leaderPrevBox.x, this.leaderPrevBox.y, arrowW, arrowH, 10, 'rgba(255,255,255,0.07)');
      r.roundRect(this.leaderNextBox.x, this.leaderNextBox.y, arrowW, arrowH, 10, 'rgba(255,255,255,0.07)');
      drawIcon(g, 'prev', this.leaderPrevBox.x + arrowW / 2, cy, 6, SEA_GLASS);
      drawIcon(g, 'next', this.leaderNextBox.x + arrowW / 2, cy, 6, SEA_GLASS);
      r.text(game.title, px + pw / 2, cy - 4, 14, PAPER_WHITE, 'center', 800);
      r.text(t(MODE_LABEL[game.mode]), px + pw / 2, cy + 12, 10, MUTED, 'center', 600);
      const listTop = py + 108;
      const hasNative = hasLeaderboards();
      const btnH = hasNative ? 36 : 0;
      const listBottom = py + ph - (hasNative ? btnH + 14 : 10);
      if (this.leaderLoading) {
        r.text(t('Загрузка…'), px + pw / 2, (listTop + listBottom) / 2, 13, MUTED, 'center', 600);
      } else if (!this.leaderData || !this.leaderData.ok) {
        const err = this.leaderData?.error;
        const msg = err === 'unavailable' ? t('Таблица лидеров недоступна') : t('Не удалось загрузить таблицу лидеров');
        r.text(msg, px + pw / 2, (listTop + listBottom) / 2 - 8, 12.5, PAPER_WHITE, 'center', 600);
        const sub = err === 'unavailable' ? t('Впишите ID таблиц лидеров в Play Console') : t('Проверьте вход в Google Play Игры');
        r.text(sub, px + pw / 2, (listTop + listBottom) / 2 + 12, 10.5, MUTED, 'center', 500);
      } else {
        const rows = this.leaderData.rows;
        const own = this.leaderData.own;
        const rowH = Math.min(36, Math.max(24, (listBottom - listTop - 66) / Math.max(1, Math.min(10, rows.length))));
        const headerY = listTop;
        r.text(t('Место'), px + 30, headerY, 9.5, MUTED, 'left', 700);
        r.text(t('Игрок'), px + 72, headerY, 9.5, MUTED, 'left', 700);
        r.text(t('Очки'), px + pw - 24, headerY, 9.5, MUTED, 'right', 700);
        if (rows.length === 0) {
          r.text(t('Пока нет результатов'), px + pw / 2, headerY + 40, 12, MUTED, 'center', 600);
        }
        rows.slice(0, 10).forEach((row, i) => {
          const y = headerY + 12 + i * rowH;
          const cyRow = y + rowH / 2;
          const highlight = own !== null && (row.rank === own.rank || (row.rank <= 0 && row.name === own.name));
          r.roundRect(px + 12, y, pw - 24, rowH - 3, Math.min(10, rowH / 2.5), highlight ? 'rgba(160, 242, 219, 0.15)' : 'rgba(255,255,255,0.04)');
          r.text(row.rank > 0 ? `${row.rank}` : '—', px + 30, cyRow, 11.5, highlight ? SEA_GLASS : PAPER_WHITE, 'left', 800);
          let name = row.name;
          const maxName = pw - 24 - 60 - 110;
          while (name.length > 2 && r.textWidth(name, 11.5, 600) > maxName) name = name.slice(0, -1);
          if (name !== row.name) name += '…';
          r.text(name, px + 72, cyRow, 11.5, PAPER_WHITE, 'left', 600);
          r.text(row.displayScore, px + pw - 24, cyRow, 12, APRICOT, 'right', 800);
        });
        const ownY = listBottom - 48;
        r.roundRect(px + 12, ownY, pw - 24, 42, 12, 'rgba(160, 242, 219, 0.09)');
        if (own) {
          r.text(t('Вы'), px + 30, ownY + 21, 11.5, SEA_GLASS, 'left', 800);
          r.text(own.rank > 0 ? `${own.rank}` : '—', px + 72, ownY + 21, 12, PAPER_WHITE, 'left', 800);
          r.text(own.displayScore, px + pw - 24, ownY + 21, 12.5, APRICOT, 'right', 800);
        } else {
          r.text(t('Вы'), px + 30, ownY + 21, 11.5, SEA_GLASS, 'left', 800);
          r.text(t('Нет результата'), px + 72, ownY + 21, 11.5, MUTED, 'left', 600);
        }
      }
      if (hasNative) {
        const bw = Math.min(pw - 44, 290);
        this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - btnH - 12, w: bw, h: btnH };
        r.roundRect(this.actionBox.x, this.actionBox.y, bw, btnH, btnH / 2, SEA_GLASS);
        drawIcon(g, 'records', this.actionBox.x + 24, this.actionBox.y + btnH / 2, 8.5, INK_DEEP);
        r.text(t('ОТКРЫТЬ В GOOGLE PLAY'), this.actionBox.x + bw / 2 + 10, this.actionBox.y + btnH / 2 + 1, 11, INK_DEEP, 'center', 800);
      } else {
        this.actionBox = { x: -1, y: -1, w: 0, h: 0 };
      }
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
    } else if (which === 'achievements') {
      const hasAchievements = ctx.input.hasAchievements;
      const list = achievementProgress(ctx.save);
      const done = list.filter((p) => p.unlocked).length;
      r.text(t('Открыто {0} из {1}', { 0: done, 1: list.length }), px + 22, py + 48, 11, MUTED, 'left', 600);
      if (hasAchievements) {
        const bw = Math.min(pw - 44, 250), bh = 34;
        this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - bh - 10, w: bw, h: bh };
        r.roundRect(this.actionBox.x, this.actionBox.y, bw, bh, bh / 2, SEA_GLASS);
        drawIcon(g, 'records', this.actionBox.x + 22, this.actionBox.y + bh / 2, 7.5, INK_DEEP);
        r.text(t('GOOGLE PLAY'), this.actionBox.x + bw / 2 + 9, this.actionBox.y + bh / 2 + 1, 11, INK_DEEP, 'center', 800);
      } else {
        this.actionBox = { x: -1, y: -1, w: 0, h: 0 };
      }
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
      const top = py + 58;
      const bottom = py + ph - (hasAchievements ? 52 : 8);
      const rowH = Math.max(26, (bottom - top) / list.length);
      const descSize = rowH >= 34 ? 9.5 : 8;
      const titleSize = rowH >= 34 ? 11.5 : 10;
      list.forEach((p, i) => {
        const y = top + i * rowH + 1;
        const rh = rowH - 3;
        const cy = y + rh / 2;
        const col = p.unlocked ? SEA_GLASS : '#5e7e8c';
        r.roundRect(px + 12, y, pw - 24, rh, Math.min(11, rh / 2.5), p.unlocked ? 'rgba(160, 242, 219, 0.12)' : 'rgba(255, 255, 255, 0.04)');
        r.circle(px + 32, cy, Math.min(13, rh * 0.34), p.unlocked ? 'rgba(160, 242, 219, 0.2)' : 'rgba(255, 255, 255, 0.06)');
        drawItemIcon(r, p.def.icon, px + 32, cy, Math.min(9, rh * 0.25), col);
        r.text(p.def.title, px + 52, cy - (rowH >= 34 ? 5 : 0) + 0.5, titleSize, p.unlocked ? PAPER_WHITE : '#a9c1cc', 'left', 700);
        if (rowH >= 34) {
          const maxW = pw - 24 - 60 - 74;
          let desc = p.def.desc;
          if (r.textWidth(desc, descSize, 500) > maxW) {
            while (desc.length > 4 && r.textWidth(desc + '…', descSize, 500) > maxW) desc = desc.slice(0, -1);
            desc += '…';
          }
          r.text(desc, px + 52, cy + 8, descSize, MUTED, 'left', 500);
        }
        const barW = Math.min(52, pw * 0.14), barX = px + pw - 20 - barW, barY = cy - 2;
        if (p.unlocked) {
          g.strokeStyle = SEA_GLASS; g.lineWidth = 2.2; g.lineCap = 'round'; g.lineJoin = 'round';
          g.beginPath(); g.moveTo(barX + barW * 0.2, cy); g.lineTo(barX + barW * 0.45, cy + barW * 0.2); g.lineTo(barX + barW * 0.82, cy - barW * 0.22); g.stroke();
          g.lineCap = 'butt';
        } else {
          r.roundRect(barX, barY, barW, 4, 2, 'rgba(255, 255, 255, 0.12)');
          const f = clamp(p.value / p.target, 0, 1);
          if (f > 0.01) r.roundRect(barX, barY, Math.max(4, barW * f), 4, 2, APRICOT);
          r.text(`${p.value}/${p.target}`, barX + barW / 2, cy + 9, 8.5, MUTED, 'center', 600);
        }
      });
    } else if (which === 'settings') {
      const rowCount = SLIDERS.length + TOGGLES.length + 1;
      const rh = Math.min(58, bodyH / rowCount);
      this.rowBoxes = [];
      SLIDERS.forEach((sl, i) => {
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        const v = ctx.save[sl.key];
        const f = clamp((v - sl.min) / (sl.max - sl.min), 0, 1);
        const cy = b.y + rh / 2;
        r.text(sl.label, b.x + 16, cy - 11, 13.5, PAPER_WHITE, 'left', 600);
        r.text(`${Math.round(v * 100)}%`, b.x + b.w - 16, cy - 11, 13, SEA_GLASS, 'right', 700);
        const tx = b.x + 16, tw = b.w - 32, ty = cy + 11;
        r.roundRect(tx, ty - 3.5, tw, 7, 3.5, 'rgba(255,255,255,0.14)');
        r.roundRect(tx, ty - 3.5, Math.max(7, tw * f), 7, 3.5, SEA_GLASS);
        if (this.dragSlider === i) r.glow(tx + tw * f, ty, 22, SEA_GLASS, 0.7);
        r.circle(tx + tw * f, ty, this.dragSlider === i ? 11 : 9, PAPER_WHITE);
      });
      TOGGLES.forEach(({ key, label }, j) => {
        const i = SLIDERS.length + j;
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        const cy = b.y + rh / 2;
        r.text(label, b.x + 16, cy, 14.5, PAPER_WHITE, 'left', 600);
        drawSwitch(r, b.x + b.w - 16 - 52, cy, ctx.save[key]);
      });
      {
        const i = SLIDERS.length + TOGGLES.length;
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        const cy = b.y + rh / 2;
        const ru = getLang() === 'ru';
        r.text(t('Язык'), b.x + 16, cy, 14.5, PAPER_WHITE, 'left', 600);
        const pillW = 46, pillH = 24;
        const x0 = b.x + b.w - 16 - pillW * 2 - 4;
        r.roundRect(x0, cy - pillH / 2, pillW, pillH, pillH / 2, ru ? SEA_GLASS : 'rgba(255,255,255,0.10)');
        r.roundRect(x0 + pillW + 4, cy - pillH / 2, pillW, pillH, pillH / 2, ru ? 'rgba(255,255,255,0.10)' : SEA_GLASS);
        r.text('РУС', x0 + pillW / 2, cy, 11.5, ru ? INK_DEEP : MUTED, 'center', 800);
        r.text('ENG', x0 + pillW + 4 + pillW / 2, cy, 11.5, ru ? MUTED : INK_DEEP, 'center', 800);
      }
    } else if (which === 'records') {
      const hasAchievements = ctx.input.hasAchievements;
      const btnH = 36;
      const listH = bodyH - (hasAchievements ? btnH + 14 : 0);
      const twoCols = pw >= 440;

      if (twoCols) {
        const cw = (pw - 44) / 2;
        // Левая колонка: «В воздухе» (7 игр)
        const airGames = GAMES.filter(gm => gm.mode === 'air');
        const airX = px + 18;
        r.text(MODE_LABEL.air.toUpperCase(), airX + 4, top + 8, 10, SEA_GLASS, 'left', 800);
        const airRowH = Math.min(28, (listH - 20) / Math.max(1, airGames.length));
        airGames.forEach((gm, idx) => {
          const y = top + 20 + idx * airRowH + airRowH / 2;
          const best = ctx.save.best[gm.id] ?? 0;
          r.circle(airX + 6, y, 4, gm.color);
          r.text(gm.title, airX + 16, y, 11.5, PAPER_WHITE, 'left', 600);
          r.text(best > 0 ? `${best}` : '—', airX + cw - 6, y, 12.5, best > 0 ? APRICOT : '#5e7e8c', 'right', 800);
        });

        // Правая колонка: «Над экраном» и «На стекле»
        const rightX = px + 26 + cw;
        let ry = top;
        const rightModes: ArcadeMode[] = ['hover', 'ink'];
        rightModes.forEach((m) => {
          const list = GAMES.filter(gm => gm.mode === m);
          r.text(MODE_LABEL[m].toUpperCase(), rightX + 4, ry + 8, 10, SEA_GLASS, 'left', 800);
          ry += 20;
          const rowH = Math.min(28, (listH - 54) / 4);
          list.forEach((gm) => {
            const y = ry + rowH / 2;
            const best = ctx.save.best[gm.id] ?? 0;
            r.circle(rightX + 6, y, 4, gm.color);
            r.text(gm.title, rightX + 16, y, 11.5, PAPER_WHITE, 'left', 600);
            r.text(best > 0 ? `${best}` : '—', rightX + cw - 6, y, 12.5, best > 0 ? APRICOT : '#5e7e8c', 'right', 800);
            ry += rowH;
          });
          ry += 12;
        });
      } else {
        // Одна колонка для узких/портретных экранов
        let ry = top;
        const totalRows = GAMES.length;
        const headerSpan = MODES.length * 22;
        const rowH = Math.min(28, (listH - headerSpan) / Math.max(1, totalRows));
        MODES.forEach((m) => {
          const list = GAMES.filter(gm => gm.mode === m);
          r.text(MODE_LABEL[m].toUpperCase(), px + 20, ry + 9, 10, SEA_GLASS, 'left', 800);
          ry += 20;
          list.forEach((gm) => {
            const y = ry + rowH / 2;
            const best = ctx.save.best[gm.id] ?? 0;
            r.circle(px + 24, y, 4, gm.color);
            r.text(gm.title, px + 36, y, 12, PAPER_WHITE, 'left', 600);
            r.text(best > 0 ? `${best}` : '—', px + pw - 22, y, 12.5, best > 0 ? APRICOT : '#5e7e8c', 'right', 800);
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
        r.roundRect(this.actionBox.x, this.actionBox.y, bw, btnH, btnH / 2, 'rgba(160, 242, 219, 0.16)');
        g.strokeStyle = SEA_GLASS; g.lineWidth = 1; g.stroke();
        r.text(t('ДОСТИЖЕНИЯ'), this.actionBox.x + bw / 2, by + btnH / 2 + 1, 11.5, SEA_GLASS, 'center', 800);
        this.leaderBox = { x: px + 18 + bw + gap, y: by, w: bw, h: btnH };
        r.roundRect(this.leaderBox.x, this.leaderBox.y, bw, btnH, btnH / 2, SEA_GLASS);
        r.text(t('ЛИДЕРЫ'), this.leaderBox.x + bw / 2, by + btnH / 2 + 1, 11.5, INK_DEEP, 'center', 800);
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
        r.text(line, px + 22, top + 6 + i * 20, i === 0 ? 13.5 : 12, i === 0 ? APRICOT : PAPER_WHITE, 'left', i === 0 ? 700 : 500);
      });
      const bw = Math.min(pw - 44, 270), bh = 40;
      this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - bh - 14, w: bw, h: bh };
      r.roundRect(this.actionBox.x, this.actionBox.y, bw, bh, bh / 2, APRICOT);
      drawIcon(g, 'donate', this.actionBox.x + 26, this.actionBox.y + bh / 2, 8.5, INK_DEEP);
      r.text(t('ПОДДЕРЖАТЬ'), this.actionBox.x + bw / 2 + 10, this.actionBox.y + bh / 2 + 1, 13.5, INK_DEEP, 'center', 800);
    } else {
      const x = px + 22;
      const line = clamp((ph - 120) / 9, 16, 21);
      r.text(t("Версия {0}", { 0: (VERSION) }), px + pw - 58, py + 28, 12, MUTED, 'right', 500);
      r.text(t('11 мини-игр для S Pen'), x, top + 5, 21, SEA_GLASS, 'left', 750);

      const bodyY = top + 5 + line * 1.5;
      r.text(t('Рисуй руны прямо в воздухе.'), x, bodyY, 15, PAPER_WHITE, 'left', 500);
      r.text(t('Веди стаю рыб, не касаясь экрана.'), x, bodyY + line, 15, PAPER_WHITE, 'left', 500);
      r.text(t('Чини фарфор штрихами по стеклу.'), x, bodyY + line * 2, 15, PAPER_WHITE, 'left', 500);

      r.text(t('Играй один или позови друга на гонку.'), x, bodyY + line * 3.5, 14, PAPER_WHITE, 'left', 500);
      r.text(t('Для двоих — два телефона рядом.'), x, bodyY + line * 4.5, 14, PAPER_WHITE, 'left', 500);

      r.text(t('Музыка семи игр и меню: Kevin MacLeod'), x, py + ph - 84, 11.5, MUTED, 'left', 500);
      r.text(t('incompetech.com · CC BY 4.0 · Записи сокращены.'), x, py + ph - 68, 11.5, MUTED, 'left', 500);

      const btnW = Math.min(180, (pw - 52) / 2), btnH = 38;
      this.reviewBox = { x: px + 20, y: py + ph - btnH - 14, w: btnW, h: btnH };
      r.roundRect(this.reviewBox.x, this.reviewBox.y, btnW, btnH, 12, 'rgba(160, 242, 219, 0.14)');
      g.strokeStyle = SEA_GLASS; g.lineWidth = 1; g.stroke();
      r.text(t('ОЦЕНИТЬ В RUSTORE'), this.reviewBox.x + btnW / 2, this.reviewBox.y + btnH / 2 + 1, 11, SEA_GLASS, 'center', 700);

      this.actionBox = { x: px + pw - 20 - btnW, y: py + ph - btnH - 14, w: btnW, h: btnH };
      r.roundRect(this.actionBox.x, this.actionBox.y, btnW, btnH, 12, 'rgba(255, 255, 255, 0.06)');
      r.text('FPS', this.actionBox.x + 16, this.actionBox.y + btnH / 2 + 1, 12, PAPER_WHITE, 'left', 600);
      drawSwitch(r, this.actionBox.x + btnW - 56, this.actionBox.y + btnH / 2, ctx.save.showFps);
    }
    g.globalAlpha = 1;
  }
}

function drawSwitch(r: SceneContext['r'], x: number, cy: number, on: boolean) {
  const sw = 50, sh = 26;
  r.roundRect(x, cy - sh / 2, sw, sh, sh / 2, on ? SEA_GLASS : 'rgba(255, 255, 255, 0.16)');
  r.circle(on ? x + sw - sh / 2 : x + sh / 2, cy, sh / 2 - 3, on ? INK_DEEP : PAPER_WHITE);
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
