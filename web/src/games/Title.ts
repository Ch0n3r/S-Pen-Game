import { Scene, SceneContext, applySettings, persist } from '../core/Engine';
import { HELP } from '../core/Gestures';
import { DONATE_URL, VERSION } from '../core/version';
import { clamp, damp, makeRng, TAU } from '../core/math';

type Panel = 'settings' | 'records' | 'about' | 'donate' | null;
type G = CanvasRenderingContext2D;
interface Box { x: number; y: number; w: number; h: number; }
const hit = (b: Box, x: number, y: number, pad = 6) =>
  x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;

type SliderKey = 'pointerSpeed' | 'smoothing';
const SLIDERS: { key: SliderKey; label: string; min: number; max: number }[] = [
  { key: 'pointerSpeed', label: 'Чувствительность', min: 0.4, max: 2.5 },
  { key: 'smoothing', label: 'Сглаживание', min: 0, max: 1 },
];
const TOGGLES: { key: 'music' | 'sound' | 'haptics'; label: string }[] = [
  { key: 'music', label: 'Музыка' },
  { key: 'sound', label: 'Звуки' },
  { key: 'haptics', label: 'Вибрация' },
];

/**
 * ГЛАВНЫЙ ЭКРАН.
 *
 * Анимированная заставка, «Играть» и ряд круглых кнопок: настройки, рекорды
 * (и таблицы лидеров Google Play Игр), магазин, звук, «об игре».
 * Всё здесь рассчитано на палец; кнопка стилуса делает одно — «Играть».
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
  private stars: { x: number; y: number; z: number; tw: number }[] = [];
  private trail: number[] = [];
  private leaving = 0;
  private coinTaps = 0;
  private coinTapAt = 0;

  private playBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private icons: { id: string; label: string; box: Box }[] = [
    { id: 'settings', label: 'настройки', box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'records', label: 'лидеры', box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'donate', label: 'поддержать', box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'sound', label: 'звук', box: { x: 0, y: 0, w: 0, h: 0 } },
    { id: 'about', label: 'об игре', box: { x: 0, y: 0, w: 0, h: 0 } },
  ];
  private panelBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private closeBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private rowBoxes: Box[] = [];
  private actionBox: Box = { x: 0, y: 0, w: 0, h: 0 };
  private reviewBox: Box = { x: 0, y: 0, w: 0, h: 0 };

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

  private onPointer = (kind: 'down' | 'move' | 'up', nx: number, ny: number) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name || this.leaving > 0) return;
    const px = nx * ctx.w, py = ny * ctx.h;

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
      if (hit(this.closeBox, px, py, 10) || !hit(this.panelBox, px, py, 0)) { this.panel = null; ctx.audio.tick(); return; }
      if (this.panel === 'settings') {
        for (let i = 0; i < this.rowBoxes.length; i++) {
          if (!hit(this.rowBoxes[i], px, py, 0)) continue;
          if (i < SLIDERS.length) { this.dragSlider = i; this.setSlider(ctx, i, px); }
          else this.toggle(ctx, TOGGLES[i - SLIDERS.length].key);
        }
      } else if (this.panel === 'records') {
        if (hit(this.actionBox, px, py)) {
          if (!ctx.input.showLeaderboards()) this.say('Таблицы появятся после публикации в Google Play');
        }
      } else if (this.panel === 'about') {
        if (hit(this.actionBox, px, py)) this.toggle(ctx, 'showFps');
        else if (hit(this.reviewBox, px, py)) {
          ctx.input.requestReview();
          this.say('Открываем RuStore...');
        }
      } else if (this.panel === 'donate') {
        if (hit(this.actionBox, px, py)) {
          if (DONATE_URL) ctx.input.openUrl(DONATE_URL);
          else this.say('Спасибо! Ссылка для поддержки появится позже');
          this.panel = null;
        }
      }
      return;
    }

    // Десять быстрых тапов по балансу — безлимит монет (для тестов).
    if (px > ctx.w - 130 && py < 50) {
      const now = performance.now();
      this.coinTaps = now - this.coinTapAt < 1500 ? this.coinTaps + 1 : 1;
      this.coinTapAt = now;
      if (this.coinTaps >= 10) {
        this.coinTaps = 0;
        ctx.save.coins = 999999;
        persist(ctx.save);
        ctx.audio.win();
        this.say('Монеты: безлимит');
      }
      return;
    }
    if (hit(this.playBox, px, py)) { this.play(ctx); return; }
    for (const ic of this.icons) {
      if (!hit(ic.box, px, py, 4)) continue;
      ctx.audio.tick();
      if (ic.id === 'donate') {
        this.panel = 'donate';
      }
      else if (ic.id === 'sound') {
        // быстрый выключатель: глушит и музыку, и звуки разом
        const on = !(ctx.save.sound || ctx.save.music);
        ctx.save.sound = on; ctx.save.music = on;
        applySettings(ctx); persist(ctx.save);
      }
      else this.panel = ic.id as Panel;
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
      const rng = makeRng(21);
      for (let i = 0; i < 110; i++) this.stars.push({ x: rng(), y: rng(), z: 0.2 + rng() * 0.8, tw: rng() * TAU });
    }
    this.sinceEnter = 0;
    this.panel = null; this.panelK = 0; this.dragSlider = -1; this.leaving = 0;
    this.trail.length = 0;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    this.t += dt;
    this.sinceEnter += dt;
    this.noteT = Math.max(0, this.noteT - dt);
    this.panelK = damp(this.panelK, this.panel ? 1 : 0, 0.05, dt);
    ctx.input.consumeDelta();
    ctx.input.consumeNav();

    // перо-«комета» чертит петлю за логотипом
    const a = this.t * 0.9;
    this.trail.push(ctx.w * (0.5 + Math.sin(a) * 0.36), ctx.h * (0.36 + Math.sin(a * 2) * 0.17));
    if (this.trail.length > 150) this.trail.splice(0, 2);

    if (this.leaving > 0) {
      this.leaving -= dt;
      ctx.r.camZoom = damp(ctx.r.camZoom, 1.4, 0.1, dt);
      if (this.leaving <= 0) ctx.go('hub');
    }
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;

    r.gradient([[0, '#060818'], [0.55, '#10163c'], [1, '#2a1250']]);
    r.ui();
    for (const s of this.stars) {
      g.globalAlpha = (0.2 + 0.6 * s.z) * (0.65 + 0.35 * Math.sin(this.t * 1.5 + s.tw));
      g.fillStyle = '#d6e2ff';
      g.fillRect(((s.x * w + this.t * 4 * s.z) % w + w) % w, s.y * h, 1 + s.z, 1 + s.z);
    }
    g.globalAlpha = 1;
    r.restore();

    r.camera();
    g.translate(-w / 2 + r.camX, -h / 2 + r.camY);
    r.camX = 0; r.camY = 0;

    // светящийся росчерк и перо на его конце
    const tr = this.trail;
    if (tr.length >= 4) {
      g.lineCap = 'round'; g.lineJoin = 'round';
      for (let i = 2; i < tr.length; i += 2) {
        const k = i / tr.length;
        g.globalAlpha = k * 0.75;
        g.strokeStyle = k > 0.66 ? '#5ad2ff' : k > 0.33 ? '#b388ff' : '#ff7ab8';
        g.lineWidth = 1 + k * 7;
        g.beginPath(); g.moveTo(tr[i - 2], tr[i - 1]); g.lineTo(tr[i], tr[i + 1]); g.stroke();
      }
      g.globalAlpha = 1; g.lineCap = 'butt';
      const hx = tr[tr.length - 2], hy = tr[tr.length - 1];
      r.glow(hx, hy, 46, '#5ad2ff', 0.8);
      g.save();
      g.translate(hx, hy);
      g.rotate(0.6);
      g.fillStyle = '#eef4ff';
      g.beginPath(); g.moveTo(0, 0); g.lineTo(-4, -9); g.lineTo(-4, -46); g.lineTo(4, -46); g.lineTo(4, -9); g.closePath(); g.fill();
      g.fillStyle = '#5ad2ff'; g.fillRect(-2, -30, 4, 9);
      g.fillStyle = '#20284a';
      g.beginPath(); g.moveTo(0, 0); g.lineTo(-2.2, -5); g.lineTo(2.2, -5); g.closePath(); g.fill();
      g.restore();
    }

    // логотип
    const ly = h * 0.29;
    const ls = Math.min(58, w * 0.085, h * 0.16);
    r.glow(w / 2, ly, ls * 4.2, '#5ad2ff', 0.22);
    g.font = `800 ${ls}px "Inter", "Segoe UI", system-ui, sans-serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = ls * 0.16; g.strokeStyle = 'rgba(8,10,30,0.85)';
    g.strokeText('S PEN ARCADE', w / 2, ly);
    const lg = g.createLinearGradient(0, ly - ls / 2, 0, ly + ls / 2);
    lg.addColorStop(0, '#ffffff'); lg.addColorStop(0.55, '#bfe9ff'); lg.addColorStop(1, '#7aa8ff');
    g.fillStyle = lg;
    g.fillText('S PEN ARCADE', w / 2, ly);

    g.globalAlpha = 0.6 + Math.sin(this.t * 3) * 0.4;
    r.text('ПРИГОТОВЬТЕ СТИЛУС', w / 2, ly + ls * 0.82, Math.min(14, ls * 0.28), '#bcd0ff', 'center', 700);
    g.globalAlpha = 1;

    // «Играть»
    const pw = Math.min(250, w * 0.5), ph = Math.min(62, h * 0.16);
    const pulse = 1 + Math.sin(this.t * 3) * 0.025;
    const py = h * 0.6;
    this.playBox = { x: w / 2 - pw / 2, y: py - ph / 2, w: pw, h: ph };
    g.save();
    g.translate(w / 2, py);
    g.scale(pulse, pulse);
    r.glow(0, 0, pw * 0.8, '#5ad2ff', 0.35);
    const bg = g.createLinearGradient(0, -ph / 2, 0, ph / 2);
    bg.addColorStop(0, '#8fe3ff'); bg.addColorStop(1, '#3aa8f0');
    r.roundRect(-pw / 2, -ph / 2, pw, ph, ph / 2, '#3aa8f0');
    g.fillStyle = bg; g.fill();
    r.roundRect(-pw / 2 + 6, -ph / 2 + 5, pw - 12, ph * 0.38, ph * 0.2, 'rgba(255,255,255,0.28)');
    g.fillStyle = '#06203a';
    g.beginPath(); g.moveTo(-pw * 0.27, -ph * 0.2); g.lineTo(-pw * 0.27 + ph * 0.34, 0); g.lineTo(-pw * 0.27, ph * 0.2); g.fill();
    r.text('ИГРАТЬ', pw * 0.04, 1, ph * 0.36, '#06203a', 'center', 800);
    g.restore();

    // круглые кнопки
    const n = this.icons.length;
    const is = Math.min(46, h * 0.115);
    const gap = Math.min(92, (w - 40) / n);
    const iy = h - is * 0.5 - 30;
    this.icons.forEach((ic, i) => {
      const cx = w / 2 + (i - (n - 1) / 2) * gap;
      ic.box = { x: cx - is / 2, y: iy - is / 2, w: is, h: is + 18 };
      r.circle(cx, iy, is / 2, 'rgba(14,20,46,0.85)');
      r.ring(cx, iy, is / 2, 'rgba(150,180,235,0.35)', 1.5);
      drawIcon(g, ic.id === 'sound' && !(ctx.save.sound || ctx.save.music) ? 'mute' : ic.id, cx, iy, is * 0.26, '#dbe6ff');
      r.text(ic.label, cx, iy + is / 2 + 11, 10, '#9db0d6', 'center', 600);
    });

    // монеты и версия
    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 13, 700) + 34;
    r.panel(w - cwid - 14, 14, cwid, 26, 13, 0.5);
    r.circle(w - cwid, 27, 6, '#ffd166');
    r.text(coins, w - 24, 27.5, 13, '#ffd166', 'right', 700);
    r.restore();

    r.ui();
    r.vignette(0.5);
    if (this.panelK > 0.01) this.drawPanel(ctx);
    if (this.noteT > 0) {
      g.globalAlpha = clamp(this.noteT * 2, 0, 1);
      const tw = r.textWidth(this.note, 12, 600) + 30;
      r.roundRect(w / 2 - tw / 2, h - 44, tw, 30, 15, 'rgba(8,12,26,0.95)');
      r.text(this.note, w / 2, h - 28.5, 12, '#ffd9a0', 'center', 600);
      g.globalAlpha = 1;
    }
    r.restore();
  }

  private drawPanel(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const k = this.panelK;
    r.roundRect(0, 0, w, h, 0, `rgba(4,6,16,${0.78 * k})`);
    const which = this.panel;
    if (!which) return;

    const pw = Math.min(w - 28, 470), ph = Math.min(h - 20, 330);
    const px = (w - pw) / 2, py = (h - ph) / 2 + (1 - k) * 24;
    this.panelBox = { x: px, y: py, w: pw, h: ph };
    g.globalAlpha = k;
    r.panel(px, py, pw, ph, 20, 0.97);
    g.strokeStyle = 'rgba(90,210,255,0.5)'; g.lineWidth = 1.5; g.stroke();

    const title = which === 'settings' ? 'НАСТРОЙКИ' : which === 'records' ? 'РЕКОРДЫ' : which === 'donate' ? 'ПОДДЕРЖАТЬ АВТОРА' : 'ОБ ИГРЕ';
    r.text(title, px + 24, py + 30, 17, '#ffffff', 'left', 800);
    this.closeBox = { x: px + pw - 46, y: py + 12, w: 34, h: 34 };
    r.circle(px + pw - 29, py + 29, 15, 'rgba(255,255,255,0.08)');
    g.strokeStyle = '#cfe0ff'; g.lineWidth = 2.2; g.lineCap = 'round';
    g.beginPath(); g.moveTo(px + pw - 35, py + 23); g.lineTo(px + pw - 23, py + 35);
    g.moveTo(px + pw - 23, py + 23); g.lineTo(px + pw - 35, py + 35); g.stroke();
    g.lineCap = 'butt';

    const top = py + 58;
    const bodyH = ph - 58 - 14;

    if (which === 'settings') {
      const rh = Math.min(62, bodyH / (SLIDERS.length + TOGGLES.length));
      this.rowBoxes = [];
      SLIDERS.forEach((sl, i) => {
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        const v = ctx.save[sl.key];
        const f = clamp((v - sl.min) / (sl.max - sl.min), 0, 1);
        const cy = b.y + rh / 2;
        r.text(sl.label, b.x + 16, cy - 11, 13.5, '#dbe6ff', 'left', 600);
        r.text(`${Math.round(v * 100)}%`, b.x + b.w - 16, cy - 11, 13, '#5ad2ff', 'right', 700);
        const tx = b.x + 16, tw = b.w - 32, ty = cy + 11;
        r.roundRect(tx, ty - 3.5, tw, 7, 3.5, 'rgba(255,255,255,0.14)');
        r.roundRect(tx, ty - 3.5, Math.max(7, tw * f), 7, 3.5, '#5ad2ff');
        if (this.dragSlider === i) r.glow(tx + tw * f, ty, 22, '#5ad2ff', 0.7);
        r.circle(tx + tw * f, ty, this.dragSlider === i ? 11 : 9, '#ffffff');
      });
      TOGGLES.forEach(({ key, label }, j) => {
        const i = SLIDERS.length + j;
        const b = { x: px + 14, y: top + i * rh, w: pw - 28, h: rh };
        this.rowBoxes.push(b);
        const cy = b.y + rh / 2;
        r.text(label, b.x + 16, cy, 14.5, '#dbe6ff', 'left', 600);
        drawSwitch(r, b.x + b.w - 16 - 52, cy, ctx.save[key]);
      });
    } else if (which === 'records') {
      const ids = Object.keys(HELP);
      const cols = 2, rows = Math.ceil(ids.length / cols);
      const native = ctx.input.hasLeaderboards;
      const listH = bodyH - (native ? 54 : 0);
      const rh = Math.min(34, listH / rows);
      ids.forEach((id, i) => {
        const c = i % cols, row = Math.floor(i / cols);
        const cw = (pw - 40) / cols;
        const x = px + 20 + c * cw, y = top + row * rh + rh / 2;
        const best = ctx.save.best[id] ?? 0;
        r.circle(x + 6, y, 4, HELP[id].color);
        r.text(HELP[id].title, x + 18, y, 12, '#cfe0ff', 'left', 600);
        r.text(best > 0 ? `${best}` : '—', x + cw - 18, y, 13, best > 0 ? '#ffffff' : '#5c6c92', 'right', 800);
      });
      if (native) {
        const bw = Math.min(pw - 48, 300), bh = 40;
        this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - bh - 16, w: bw, h: bh };
        r.roundRect(this.actionBox.x, this.actionBox.y, bw, bh, bh / 2, '#35c98a');
        drawIcon(g, 'records', this.actionBox.x + 26, this.actionBox.y + bh / 2, 9, '#04261a');
        r.text('GOOGLE PLAY ИГРЫ', this.actionBox.x + bw / 2 + 10, this.actionBox.y + bh / 2 + 1, 13.5, '#04261a', 'center', 800);
      } else {
        this.actionBox = { x: -1, y: -1, w: 0, h: 0 };
      }
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
    } else if (which === 'donate') {
      this.reviewBox = { x: -1, y: -1, w: 0, h: 0 };
      const lines = [
        'ПОДДЕРЖАТЬ РАЗРАБОТКУ',
        '',
        'S Pen Arcade создана независимым разработчиком.',
        'Если вам нравятся мини-игры с управлением стилусом в воздухе,',
        'вы можете поддержать автора любой суммой через СБП / Ozon Банк.',
        '',
        'Каждый донат помогает дальнейшему развитию игры,',
        'добавлению новых режимов и мини-игр со стилусом.',
        'Огромное спасибо за вашу поддержку!',
      ];
      lines.forEach((line, i) => {
        r.text(line, px + 24, top + 4 + i * 19, i === 0 ? 14 : 12.5, i === 0 ? '#ff7ab8' : '#b7c6e8', 'left', i === 0 ? 700 : 500);
      });
      const bw = Math.min(pw - 48, 280), bh = 42;
      this.actionBox = { x: px + (pw - bw) / 2, y: py + ph - bh - 16, w: bw, h: bh };
      r.roundRect(this.actionBox.x, this.actionBox.y, bw, bh, bh / 2, '#ff4d88');
      drawIcon(g, 'donate', this.actionBox.x + 28, this.actionBox.y + bh / 2, 9, '#ffffff');
      r.text('ПЕРЕЙТИ К ОПЛАТЕ', this.actionBox.x + bw / 2 + 10, this.actionBox.y + bh / 2 + 1, 13.5, '#ffffff', 'center', 800);
    } else {
      const lines = [
        `S Pen Arcade · версия ${VERSION}`,
        '',
        'Семь мини-игр, которыми управляют стилусом в воздухе.',
        'Игра не собирает личные данные: рекорды и настройки',
        'хранятся на устройстве и в облаке Google Play Игр.',
        '',
        'Музыка: Kevin MacLeod (incompetech.com, CC-BY 4.0).',
      ];
      lines.forEach((line, i) => {
        r.text(line, px + 24, top + 4 + i * 19, i === 0 ? 14 : 12.5, i === 0 ? '#ffffff' : '#b7c6e8', 'left', i === 0 ? 700 : 500);
      });

      // диагностика рекламы
      let ads = '';
      try { ads = window.AdsNative?.status?.() ?? ''; } catch { ads = ''; }
      if (ads) r.text(`реклама: ${ads}`.slice(0, 70), px + 24, py + ph - 68, 10, '#8fa3cc', 'left', 500);

      // кнопка оценки в RuStore
      const btnW = Math.min(180, (pw - 52) / 2), btnH = 38;
      this.reviewBox = { x: px + 20, y: py + ph - btnH - 16, w: btnW, h: btnH };
      r.roundRect(this.reviewBox.x, this.reviewBox.y, btnW, btnH, 12, 'rgba(90,210,255,0.18)');
      g.strokeStyle = '#5ad2ff'; g.lineWidth = 1; g.stroke();
      r.text('ОЦЕНИТЬ В RUSTORE', this.reviewBox.x + btnW / 2, this.reviewBox.y + btnH / 2 + 1, 11.5, '#5ad2ff', 'center', 700);

      // счётчик кадров
      this.actionBox = { x: px + pw - 20 - btnW, y: py + ph - btnH - 16, w: btnW, h: btnH };
      r.roundRect(this.actionBox.x, this.actionBox.y, btnW, btnH, 12, 'rgba(255,255,255,0.06)');
      r.text('FPS', this.actionBox.x + 18, this.actionBox.y + btnH / 2 + 1, 12, '#cfe0ff', 'left', 600);
      drawSwitch(r, this.actionBox.x + btnW - 56, this.actionBox.y + btnH / 2, ctx.save.showFps);
    }
    g.globalAlpha = 1;
  }
}

function drawSwitch(r: SceneContext['r'], x: number, cy: number, on: boolean) {
  const sw = 52, sh = 28;
  r.roundRect(x, cy - sh / 2, sw, sh, sh / 2, on ? '#35c98a' : 'rgba(255,255,255,0.16)');
  r.circle(on ? x + sw - sh / 2 : x + sh / 2, cy, sh / 2 - 3, '#ffffff');
}

/** Значки круглых кнопок. s — «радиус» значка. */
function drawIcon(g: G, id: string, x: number, y: number, s: number, color: string) {
  g.save();
  g.translate(x, y);
  g.fillStyle = color; g.strokeStyle = color;
  g.lineWidth = Math.max(1.6, s * 0.22); g.lineCap = 'round'; g.lineJoin = 'round';
  switch (id) {
    case 'settings': {
      // шестерёнка: зубцы по кругу и отверстие
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        g.beginPath(); g.moveTo(Math.cos(a) * s * 0.75, Math.sin(a) * s * 0.75); g.lineTo(Math.cos(a) * s * 1.15, Math.sin(a) * s * 1.15); g.stroke();
      }
      g.beginPath(); g.arc(0, 0, s * 0.62, 0, TAU); g.stroke();
      break;
    }
    case 'records': {
      // кубок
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
      // сердце
      g.fillStyle = '#ff7ab8';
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
        g.strokeStyle = '#ff6b6b';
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
