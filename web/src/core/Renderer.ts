import { clamp, damp, TAU } from './math';
import { drawIcon, type IconId } from './Icons';
import { PALETTE, FONT_STACK } from './Theme';
import { drawAchievementMedal } from '../art/AchievementMedals';
import { t } from './i18n';

interface Popup {
  x: number; y: number; vy: number;
  life: number; maxLife: number;
  text: string; color: string; size: number;
}

interface Toast {
  title: string; desc: string; icon: IconId; key?: string;
  life: number; maxLife: number;
}

interface Particle {
  x: number; y: number; vx: number; vy: number;
  life: number; maxLife: number; size: number;
  color: string; drag: number; gravity: number; additive: boolean;
}

const FONT = FONT_STACK;

/**
 * Canvas2D-рендерер с камерой, тряской, пулом частиц и аддитивным слоем.
 * Пул фиксированного размера: аркада на телефоне не может позволить себе
 * аллокации по 300 объектов в кадр — GC-паузы видны как фризы.
 */
export class Renderer {
  readonly ctx: CanvasRenderingContext2D;
  /** Логический размер поля. Игры считают всё в этих единицах. */
  width = 0;
  height = 0;
  /** Полный множитель «логический пиксель → пиксель буфера». */
  dpr = 1;
  /** Реальное время с запуска — для анимаций, не влияющих на геймплей. */
  time = 0;
  /** На паузе частицы и всплывающие надписи замирают вместе с миром. */
  frozen = false;

  camX = 0; camY = 0; camZoom = 1; camRot = 0;
  private shake = 0;
  private shakeX = 0; private shakeY = 0;
  private flashAlpha = 0;
  private flashColor = '#fff';

  private pool: Particle[] = [];
  private live = 0;

  // Всплывающие очки: отдельный небольшой пул, рисуется поверх мира.
  private popups: Popup[] = [];
  // Тосты достижений: живут поверх любой сцены, не сбрасываются при переходе.
  private toasts: Toast[] = [];
  private static readonly MAX_POPUPS = 32;
  private static readonly MAX_PARTICLES = 900;
  private static readonly MAX_TOASTS = 3;

  /** Заранее отрисованные мягкие пятна: радиальный градиент на каждый кадр
   *  стоит дорого, а drawImage готового спрайта — почти бесплатно. */
  private glowSprites = new Map<string, HTMLCanvasElement>();
  private vignetteSprite?: HTMLCanvasElement;
  /** Кэш фоновых градиентов: один и тот же градиент не пересоздаётся каждый кадр. */
  private gradients = new Map<string, CanvasGradient>();
  private gradientHeight = 0;

  constructor(private canvas: HTMLCanvasElement) {
    const c = canvas.getContext('2d', { alpha: false });
    if (!c) throw new Error(t('Canvas2D недоступен'));
    this.ctx = c;
    for (let i = 0; i < Renderer.MAX_PARTICLES; i++) {
      this.pool.push({ x: 0, y: 0, vx: 0, vy: 0, life: 0, maxLife: 1, size: 2,
                       color: '#fff', drag: 0, gravity: 0, additive: false });
    }
    this.resizeIfNeeded();
  }

  /**
   * Множитель разрешения буфера. Движок снижает его, если кадры идут
   * медленно: картинка чуть мягче, зато игра не превращается в слайд-шоу.
   */
  quality = 1;

  resizeIfNeeded() {
    // Ограничиваем DPR: на Galaxy Ultra честные 3.0 съедают 40% кадра впустую.
    const dpr = clamp(devicePixelRatio || 1, 1, 2) * this.quality;
    const cw = this.canvas.clientWidth, ch = this.canvas.clientHeight;
    const w = Math.round(cw * dpr);
    const h = Math.round(ch * dpr);
    if (w === this.canvas.width && h === this.canvas.height && this.width > 0) return;
    this.canvas.width = w;
    this.canvas.height = h;
    // Логическое поле не больше «телефонного»: на планшете и десктопе картинка
    // просто увеличивается. Иначе на большом экране текст и машинки
    // становятся крошечными, а дистанции — непроходимо длинными.
    const scale = Math.max(1, Math.min(ch / 420, cw / 720));
    this.dpr = dpr * scale;
    this.width = cw / scale;
    this.height = ch / scale;
    if (this.gradientHeight !== this.height) {
      this.gradientHeight = this.height;
      this.gradients.clear();
    }
  }

  beginFrame(dt: number) {
    const g = this.ctx;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    this.time += dt;

    this.shake = damp(this.shake, 0, 0.09, dt);
    const s = this.shake;
    this.shakeX = (Math.random() * 2 - 1) * s;
    this.shakeY = (Math.random() * 2 - 1) * s;

    this.flashAlpha = damp(this.flashAlpha, 0, 0.06, dt);
    if (this.frozen) return;
    this.updateParticles(dt);

    for (let i = this.toasts.length - 1; i >= 0; i--) {
      this.toasts[i].life -= dt;
      if (this.toasts[i].life <= 0) this.toasts.splice(i, 1);
    }
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      p.life -= dt;
      p.y += p.vy * dt;
      p.vy *= Math.exp(-2.2 * dt);
      if (p.life <= 0) this.popups.splice(i, 1);
    }
  }

  endFrame() {
    if (this.flashAlpha > 0.004) {
      const g = this.ctx;
      g.save();
      g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      g.globalAlpha = this.flashAlpha;
      g.fillStyle = this.flashColor;
      g.fillRect(0, 0, this.width, this.height);
      g.restore();
    }
  }

  /** Сцена сменилась: чужие частицы и надписи в новой не нужны. */
  reset() {
    this.live = 0;
    this.popups.length = 0;
    this.shake = 0;
    this.flashAlpha = 0;
    this.frozen = false;
    this.camX = 0; this.camY = 0; this.camZoom = 1; this.camRot = 0;
  }

  clear(color: string) {
    const g = this.ctx;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.fillStyle = color;
    g.fillRect(0, 0, this.width, this.height);
  }

  /** Вертикальный градиент на весь экран — небо, фон меню. */
  gradient(stops: readonly (readonly [number, string])[]) {
    const g = this.ctx;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    let key = '';
    for (let i = 0; i < stops.length; i++) key += stops[i][0] + ':' + stops[i][1] + '|';
    let grad = this.gradients.get(key);
    if (!grad) {
      grad = g.createLinearGradient(0, 0, 0, this.height);
      for (let i = 0; i < stops.length; i++) grad.addColorStop(stops[i][0], stops[i][1]);
      if (this.gradients.size >= 24) this.gradients.clear();
      this.gradients.set(key, grad);
    }
    g.fillStyle = grad;
    g.fillRect(0, 0, this.width, this.height);
  }

  /** Применяет камеру. Всё, что рисуется между camera()/restore() — в мире. */
  camera() {
    const g = this.ctx;
    g.save();
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.translate(this.width / 2 + this.shakeX, this.height / 2 + this.shakeY);
    g.rotate(this.camRot);
    g.scale(this.camZoom, this.camZoom);
    g.translate(-this.camX, -this.camY);
  }
  restore() { this.ctx.restore(); }

  /** UI-слой: без камеры и тряски — цифры должны оставаться читаемыми. */
  ui() {
    const g = this.ctx;
    g.save();
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
  }

  addShake(amount: number) { this.shake = Math.min(this.shake + amount, 34); }
  flash(color = '#ffffff', a = 0.5) { this.flashColor = color; this.flashAlpha = Math.max(this.flashAlpha, a); }

  // ---------------- частицы ----------------
  spawn(
    x: number, y: number, vx: number, vy: number,
    life: number, size: number, color: string,
    opts: { drag?: number; gravity?: number; additive?: boolean } = {}
  ) {
    if (this.live >= Renderer.MAX_PARTICLES) return;
    const p = this.pool[this.live++];
    p.x = x; p.y = y; p.vx = vx; p.vy = vy;
    p.life = life; p.maxLife = life; p.size = size; p.color = color;
    p.drag = opts.drag ?? 1.6;
    p.gravity = opts.gravity ?? 0;
    p.additive = opts.additive ?? true;
  }

  /** Радиальный взрыв — самый частый эффект во всех мини-играх. */
  burst(x: number, y: number, count: number, speed: number, color: string, life = 0.6, gravity = 0) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * TAU;
      const sp = speed * (0.35 + Math.random() * 0.65);
      this.spawn(x, y, Math.cos(a) * sp, Math.sin(a) * sp,
        life * (0.6 + Math.random() * 0.6), 1.5 + Math.random() * 2.5, color, { gravity });
    }
  }

  private updateParticles(dt: number) {
    for (let i = 0; i < this.live; i++) {
      const p = this.pool[i];
      p.life -= dt;
      if (p.life <= 0) {
        // swap-remove: порядок частиц не важен, зато нет сдвига массива
        this.pool[i] = this.pool[this.live - 1];
        this.pool[this.live - 1] = p;
        this.live--;
        i--;
        continue;
      }
      const d = Math.exp(-p.drag * dt);
      p.vx *= d; p.vy *= d;
      p.vy += p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
  }

  /** Короткий информационный тост (награда за оценку и т.п.). */
  infoToast(title: string, desc: string, icon: IconId = 'coin') {
    if (this.toasts.length >= Renderer.MAX_TOASTS) this.toasts.shift();
    this.toasts.push({ title, desc, icon, life: 3.4, maxLife: 3.4 });
  }

  /** Тост о новом достижении. */
  achievementToast(def: { title: string; desc: string; icon: IconId; key?: string }) {
    if (this.toasts.length >= Renderer.MAX_TOASTS) this.toasts.shift();
    this.toasts.push({
      title: def.title, desc: def.desc, icon: def.icon, key: def.key,
      life: 3.4, maxLife: 3.4,
    });
  }

  /** Отрисовка тостов в экранном слое. Вызывается после сцены. */
  drawToasts() {
    if (this.toasts.length === 0) return;
    const g = this.ctx;
    g.save();
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    const w = Math.min(this.width - 24, 400);
    const x = (this.width - w) / 2;
    const h = 62;
    for (let i = 0; i < this.toasts.length; i++) {
      const tt = this.toasts[i];
      const age = tt.maxLife - tt.life;
      const appear = Math.min(1, age / 0.28);
      const leave = Math.min(1, tt.life / 0.35);
      const k = Math.min(appear, leave);
      const ease = 1 - (1 - appear) * (1 - appear);
      const y = 12 + i * (h + 8) - (1 - ease) * (h + 16);
      g.globalAlpha = k;
      this.glow(x + 33, y + h / 2, 44, PALETTE.seaGlass, 0.16);
      this.roundRect(x, y, w, h, 16, PALETTE.plate);
      g.strokeStyle = 'rgba(160,242,219,0.55)';
      g.lineWidth = 1.4;
      g.stroke();
      this.roundRect(x + 5, y + 5, w - 10, h - 10, 12, 'rgba(235,242,234,0.10)', true);
      // слева — медаль достижения
      if (tt.key) {
        drawAchievementMedal(this, tt.key, x + 33, y + h / 2, 19, true, this.time);
      } else {
        this.roundRect(x + 11, y + 11, 42, 42, 12, 'rgba(160,242,219,0.16)');
        drawIcon(this, tt.icon, x + 32, y + 32, 11, PALETTE.seaGlass);
      }
      this.text(tt.title, x + 64, y + 22, 13.5, PALETTE.vellum, 'left', 800);
      this.text(tt.desc, x + 64, y + 41, 10.5, PALETTE.muted, 'left', 500);
    }
    g.restore();
  }

  /** Всплывающая надпись — «+250» над сбитой целью. */
  popup(x: number, y: number, text: string, color = '#ffd166', size = 15) {
    if (this.popups.length >= Renderer.MAX_POPUPS) this.popups.shift();
    this.popups.push({ x, y, vy: -60, life: 0.9, maxLife: 0.9, text, color, size });
  }

  /**
   * Всплывающие надписи. Позиции — мировые, но рисуются они в экранном
   * слое: текст под вращающейся и масштабируемой камерой заставляет
   * растеризатор каждый кадр заново готовить глифы.
   */
  drawPopups() {
    const g = this.ctx;
    g.save();
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    const c = Math.cos(this.camRot), s = Math.sin(this.camRot);
    for (const p of this.popups) {
      const t = p.life / p.maxLife;
      const dx = (p.x - this.camX) * this.camZoom, dy = (p.y - this.camY) * this.camZoom;
      const sx = this.width / 2 + this.shakeX + dx * c - dy * s;
      const sy = this.height / 2 + this.shakeY + dx * s + dy * c;
      g.globalAlpha = Math.min(1, t * 1.8);
      g.font = `800 ${Math.round(p.size * (1 + (1 - t) * 0.15))}px ${FONT}`;
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(5,8,20,0.75)';
      g.strokeText(p.text, sx, sy);
      g.fillStyle = p.color;
      g.fillText(p.text, sx, sy);
    }
    g.restore();
  }

  /** Рисуется внутри camera(). Дым и пыль — обычным смешением, искры — аддитивно. */
  drawParticles() {
    const g = this.ctx;
    const prev = g.globalCompositeOperation;
    for (let pass = 0; pass < 2; pass++) {
      const additive = pass === 1;
      g.globalCompositeOperation = additive ? 'lighter' : 'source-over';
      for (let i = 0; i < this.live; i++) {
        const p = this.pool[i];
        if (p.additive !== additive) continue;
        const t = p.life / p.maxLife;
        const s = p.size * (0.4 + t * 0.6);
        if (additive) {
          g.globalAlpha = t * t;
          g.fillStyle = p.color;
          g.fillRect(p.x - s * 0.5, p.y - s * 0.5, s, s);
          if (s > 2.2) {
            g.globalAlpha = t * t * 0.35;
            g.drawImage(this.glowSprite(p.color), p.x - s * 2.5, p.y - s * 2.5, s * 5, s * 5);
          }
        } else {
          g.globalAlpha = t * 0.6;
          g.fillStyle = p.color;
          g.beginPath();
          g.arc(p.x, p.y, s * (1.6 - t * 0.6), 0, TAU);
          g.fill();
        }
      }
    }
    g.globalAlpha = 1;
    g.globalCompositeOperation = prev;
  }

  // ---------------- свечение ----------------
  private glowSprite(color: string): HTMLCanvasElement {
    let s = this.glowSprites.get(color);
    if (s) return s;
    s = document.createElement('canvas');
    s.width = s.height = 64;
    const c = s.getContext('2d')!;
    const grad = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, color);
    grad.addColorStop(0.35, color);
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    c.globalAlpha = 0.9;
    c.fillStyle = grad;
    c.fillRect(0, 0, 64, 64);
    // второй проход размывает жёсткое ядро
    c.globalCompositeOperation = 'destination-in';
    const fade = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    fade.addColorStop(0, 'rgba(0,0,0,1)');
    fade.addColorStop(1, 'rgba(0,0,0,0)');
    c.fillStyle = fade;
    c.fillRect(0, 0, 64, 64);
    this.glowSprites.set(color, s);
    return s;
  }

  /** Мягкое аддитивное пятно света. radius — видимый радиус. */
  glow(x: number, y: number, radius: number, color: string, alpha = 1) {
    if (alpha <= 0.003 || radius <= 0) return;
    const g = this.ctx;
    const prevOp = g.globalCompositeOperation;
    const prevA = g.globalAlpha;
    g.globalCompositeOperation = 'lighter';
    g.globalAlpha = prevA * clamp(alpha, 0, 1);
    g.drawImage(this.glowSprite(color), x - radius, y - radius, radius * 2, radius * 2);
    g.globalAlpha = prevA;
    g.globalCompositeOperation = prevOp;
  }

  /** Затемнение краёв. Вызывать из UI-слоя. */
  vignette(strength = 0.55) {
    if (!this.vignetteSprite) {
      const s = document.createElement('canvas');
      s.width = 128; s.height = 72;
      const c = s.getContext('2d')!;
      c.translate(64, 36);
      c.scale(1, 72 / 128);
      const grad = c.createRadialGradient(0, 0, 30, 0, 0, 76);
      grad.addColorStop(0, 'rgba(0,0,0,0)');
      grad.addColorStop(1, 'rgba(0,0,0,1)');
      c.fillStyle = grad;
      c.fillRect(-64, -64, 128, 128);
      this.vignetteSprite = s;
    }
    const g = this.ctx;
    const prevA = g.globalAlpha;
    g.globalAlpha = strength;
    g.drawImage(this.vignetteSprite, 0, 0, this.width, this.height);
    g.globalAlpha = prevA;
  }

  // ---------------- удобные примитивы ----------------
  text(s: string, x: number, y: number, size = 16, color = '#e8f0ff',
       align: CanvasTextAlign = 'left', weight = 600) {
    const g = this.ctx;
    g.fillStyle = color;
    g.font = `${weight} ${size}px ${FONT}`;
    g.textAlign = align;
    g.textBaseline = 'middle';
    g.fillText(s, x, y);
  }

  /** Текст с тёмной обводкой — читается поверх любой сцены. */
  label(s: string, x: number, y: number, size = 16, color = '#ffffff',
        align: CanvasTextAlign = 'left', weight = 700) {
    const g = this.ctx;
    g.font = `${weight} ${size}px ${FONT}`;
    g.textAlign = align;
    g.textBaseline = 'middle';
    g.lineJoin = 'round';
    g.lineWidth = Math.max(2.5, size * 0.2);
    g.strokeStyle = 'rgba(4,7,18,0.7)';
    g.strokeText(s, x, y);
    g.fillStyle = color;
    g.fillText(s, x, y);
  }

  /**
   * «Сочная» надпись: пульсирует и светится тем сильнее, чем выше heat [0;1].
   * Для серий, комбо и набегающих очков — чтобы успех был виден боковым зрением.
   */
  juice(s: string, x: number, y: number, size: number, color: string, heat = 0.5,
        align: CanvasTextAlign = 'center') {
    const h = clamp(heat, 0, 1);
    const k = 1 + (0.06 + h * 0.14) * Math.sin(this.time * (9 + h * 9));
    this.glow(x, y, size * (1.6 + h * 1.6), color, 0.25 + h * 0.35);
    this.label(s, x, y, size * (1 + h * 0.35) * k, color, align, 800);
  }

  textWidth(s: string, size = 16, weight = 600) {
    const g = this.ctx;
    g.font = `${weight} ${size}px ${FONT}`;
    return g.measureText(s).width;
  }

  circle(x: number, y: number, r: number, color: string) {
    const g = this.ctx;
    g.beginPath();
    g.arc(x, y, r, 0, TAU);
    g.fillStyle = color;
    g.fill();
  }

  ring(x: number, y: number, r: number, color: string, lineWidth = 2) {
    const g = this.ctx;
    g.beginPath();
    g.arc(x, y, r, 0, TAU);
    g.strokeStyle = color;
    g.lineWidth = lineWidth;
    g.stroke();
  }

  roundRect(x: number, y: number, w: number, h: number, r: number, color: string, stroke = false) {
    const g = this.ctx;
    if (w <= 0 || h <= 0) return;
    r = Math.min(r, w / 2, h / 2);
    g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r);
    g.arcTo(x, y, x + w, y, r);
    g.closePath();
    if (stroke) { g.strokeStyle = color; g.lineWidth = 2; g.stroke(); }
    else { g.fillStyle = color; g.fill(); }
  }

  /** Полупрозрачная плашка HUD. */
  panel(x: number, y: number, w: number, h: number, radius = 12, alpha = 0.55) {
    this.roundRect(x, y, w, h, Math.max(radius, 10), `rgba(16,40,58,${Math.max(alpha, 0.62)})`);
    const g = this.ctx;
    g.strokeStyle = 'rgba(160,242,219,0.24)';
    g.lineWidth = 1;
    g.stroke();
  }

  /** Шкала с подложкой: здоровье, топливо, перегрев. */
  bar(x: number, y: number, w: number, h: number, frac: number, color: string,
      bg = 'rgba(255,255,255,0.14)') {
    this.roundRect(x, y, w, h, h / 2, bg);
    const f = clamp(frac, 0, 1);
    if (f > 0.01) this.roundRect(x, y, Math.max(h, w * f), h, h / 2, color);
  }
}
