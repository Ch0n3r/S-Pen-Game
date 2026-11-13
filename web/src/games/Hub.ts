import { Scene, SceneContext, persist } from '../core/Engine';
import { clamp, damp, makeRng, TAU } from '../core/math';

type G = CanvasRenderingContext2D;

interface Card {
  id: string; title: string; subtitle: string; color: string;
  /** Процедурная иллюстрация в области w×h с центром в нуле. */
  art(g: G, w: number, h: number, t: number, color: string): void;
}

/**
 * HUB — выбор мини-игры наклоном пера.
 *
 * Карусель: наклон влево/вправо листает, кнопка стилуса запускает.
 *
 * Запуска «по задержке» здесь намеренно нет: он срабатывал сам, стоило
 * наклону замереть около нуля, — то есть ровно тогда, когда управление
 * не работает. Игра стартовала без ведома игрока.
 *
 * Дополнительно всё управляется касанием: тап по карточке выбирает её,
 * по выбранной — запускает. Это запасной путь, если наклон отказал:
 * без него до экрана настройки и диагностики просто не добраться.
 */
export class Hub implements Scene {
  name = 'hub';

  private cards: Card[] = [
    { id: 'sky',    title: 'SKY DRIFTER',  subtitle: 'наклон — курс, кнопка — форсаж',     color: '#5ad2ff', art: artSky },
    { id: 'race',   title: 'TILT RACER',   subtitle: 'перо — руль и газ, кнопка — ручник', color: '#7dffb0', art: artRace },
    { id: 'hunt',   title: 'BIRD HUNT',    subtitle: 'перо — прицел, кнопка — выстрел',    color: '#ffd166', art: artHunt },
    { id: 'runes',  title: 'INK RUNES',    subtitle: 'зажми кнопку и рисуй руну',          color: '#b388ff', art: artRunes },
    { id: 'maze',   title: 'MARBLE MAZE',  subtitle: 'наклон катит шарик к выходу',        color: '#ff9f6b', art: artMaze },
    { id: 'blocks', title: 'NEON BLOCKS',  subtitle: 'перо — ракетка, кнопка — запуск',    color: '#ff7ab8', art: artBlocks },
    { id: 'lander', title: 'MOON COURIER', subtitle: 'наклон — крен, кнопка — тяга',       color: '#c9d6ff', art: artLander },
    { id: 'calibrate', title: 'НАСТРОЙКА', subtitle: 'отклик пера, звук, диагностика',     color: '#8fa5d8', art: artSettings },
  ];

  private index = 0;
  private offset = 0;      // сглаженная позиция карусели
  private navCooldown = 0;
  private t = 0;
  private sinceEnter = 0;
  private launching = 0;
  private pendingLaunch: string | null = null;
  private ctxRef: SceneContext | null = null;
  private stars: { x: number; y: number; z: number; tw: number }[] = [];

  private onEvent = (kind: string) => {
    if (!this.active || this.pendingLaunch) return;
    // Отпускание кнопки, зажатой ещё в игре, запуском не считается.
    if (kind === 'button_tap' && this.sinceEnter > 0.3) this.launch();
  };

  private onTap = (x: number, _y: number): boolean => {
    if (!this.active) return false;
    if (this.pendingLaunch) return true;
    const ctx = this.ctxRef;
    if (!ctx) return true;
    // Какая карточка под пальцем: обратное преобразование раскладки.
    const { cw, step } = this.layout(ctx);
    const d = (x * ctx.w - ctx.w / 2) / step;
    const target = Math.round(this.offset + d);
    const local = (x * ctx.w - ctx.w / 2) - (target - this.offset) * step;
    if (target === this.index && Math.abs(local) < cw / 2) this.launch();
    else this.select(clamp(target, 0, this.cards.length - 1), ctx);
    return true;
  };

  private bound = false;
  /** Ввод слушается глобально, поэтому сверяемся с активной сценой:
   *  иначе кнопка стилуса в игре запускала бы карточку из меню. */
  private active = false;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.active = true;
    this.navCooldown = 0.25;
    this.sinceEnter = 0;
    this.launching = 0;
    this.pendingLaunch = null;
    this.index = clamp(ctx.save.hubIndex ?? 0, 0, this.cards.length - 1);
    this.offset = this.index;
    if (!this.bound) {
      ctx.input.onEvent(this.onEvent);
      ctx.input.onTap(this.onTap);
      this.bound = true;
      const rng = makeRng(9);
      for (let i = 0; i < 90; i++) {
        this.stars.push({ x: rng(), y: rng(), z: 0.2 + rng() * 0.8, tw: rng() * TAU });
      }
    }
    ctx.input.calibrate();
  }

  exit() { this.active = false; }

  private layout(ctx: SceneContext) {
    const cw = Math.min(250, ctx.w * 0.42);
    const ch = Math.min(cw * 0.78, ctx.h * 0.56);
    return { cw, ch, step: cw * 0.86 };
  }

  private select(i: number, ctx: SceneContext) {
    if (i === this.index) return;
    this.index = i;
    ctx.save.hubIndex = i;
    ctx.audio.tick();
    ctx.input.vibrate(8);
  }

  private launch() {
    const ctx = this.ctxRef;
    if (!ctx) return;
    this.pendingLaunch = this.cards[this.index].id;
    this.launching = 0.32;
    ctx.audio.pickup();
    ctx.input.vibrate(18);
    persist(ctx.save);
  }

  update(ctx: SceneContext, dt: number) {
    const { pen, r } = ctx;
    this.ctxRef = ctx;
    this.t += dt;
    this.sinceEnter += dt;

    if (this.pendingLaunch) {
      this.launching -= dt;
      r.camZoom = damp(r.camZoom, 1.5, 0.12, dt);
      if (this.launching <= 0) {
        const id = this.pendingLaunch;
        this.pendingLaunch = null;
        this.active = false;
        ctx.go(id);
      }
      return;
    }

    // листание: нужен уверенный наклон, чтобы карусель не «дребезжала»
    this.navCooldown -= dt;
    if (this.navCooldown <= 0 && Math.abs(pen.tiltX) > 0.45) {
      this.select(clamp(this.index + Math.sign(pen.tiltX), 0, this.cards.length - 1), ctx);
      // Сильный наклон листает быстрее — до дальней карточки не надо ждать.
      this.navCooldown = Math.abs(pen.tiltX) > 0.85 ? 0.2 : 0.34;
    }

    this.offset = damp(this.offset, this.index, 0.08, dt);
    r.camZoom = damp(r.camZoom, 1, 0.3, dt);
    r.camX = 0; r.camY = 0;
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r, pen } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const sel = this.cards[this.index];

    r.gradient([[0, '#070a1c'], [0.6, '#0c1230'], [1, '#141038']]);
    r.ui();
    // Подсветка фона цветом выбранной игры
    r.glow(w / 2, h * 0.52, Math.max(w, h) * 0.55, sel.color, 0.1);
    // Звёзды с параллаксом от наклона — сразу видно, что ввод живой
    for (const s of this.stars) {
      const sx = ((s.x * w - pen.tiltX * 30 * s.z - this.offset * 14 * s.z) % w + w) % w;
      const sy = ((s.y * h - pen.tiltY * 30 * s.z) % h + h) % h;
      g.globalAlpha = (0.25 + 0.55 * s.z) * (0.7 + 0.3 * Math.sin(this.t * 1.7 + s.tw));
      g.fillStyle = '#cfe0ff';
      g.fillRect(sx, sy, 1 + s.z, 1 + s.z);
    }
    g.globalAlpha = 1;
    r.restore();

    r.camera();
    g.translate(-w / 2, -h / 2);

    const { cw, ch, step } = this.layout(ctx);
    const cyy = h * 0.52;

    // Рисуем от дальних к ближней, чтобы выбранная карточка была сверху.
    const order = this.cards.map((_, i) => i)
      .sort((a, b) => Math.abs(b - this.offset) - Math.abs(a - this.offset));
    for (const i of order) {
      const c = this.cards[i];
      const d = i - this.offset;
      if (Math.abs(d) > 2.6) continue;
      const x = w / 2 + d * step;
      const scale = clamp(1 - Math.abs(d) * 0.2, 0.5, 1);
      const alpha = clamp(1 - Math.abs(d) * 0.45, 0.1, 1);
      const focus = clamp(1 - Math.abs(d), 0, 1);

      g.save();
      g.translate(x, cyy + Math.abs(d) * 6);
      g.scale(scale, scale);
      g.globalAlpha = alpha;

      if (focus > 0.05) r.glow(0, 0, cw * 0.95, c.color, 0.22 * focus);
      r.roundRect(-cw / 2, -ch / 2, cw, ch, 18, '#111833');
      // иллюстрация
      const artH = ch * 0.6;
      g.save();
      g.beginPath();
      g.rect(-cw / 2 + 2, -ch / 2 + 2, cw - 4, artH);
      g.clip();
      g.translate(0, -ch / 2 + artH / 2 + 2);
      const tint = g.createLinearGradient(0, -artH / 2, 0, artH / 2);
      tint.addColorStop(0, 'rgba(255,255,255,0.07)');
      tint.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = tint;
      g.fillRect(-cw / 2, -artH / 2, cw, artH);
      c.art(g, cw, artH, this.t, c.color);
      g.restore();

      g.globalAlpha = alpha * (0.35 + 0.65 * focus);
      g.lineWidth = 2;
      r.roundRect(-cw / 2, -ch / 2, cw, ch, 18, c.color, true);
      g.globalAlpha = alpha;

      r.text(c.title, 0, ch / 2 - ch * 0.26, Math.min(19, cw * 0.08), '#ffffff', 'center', 800);
      r.text(c.subtitle, 0, ch / 2 - ch * 0.11, Math.min(11, cw * 0.046), 'rgba(200,215,245,0.8)', 'center', 500);
      const best = ctx.save.best[c.id] ?? 0;
      if (best > 0) {
        const label = `★ ${best}`;
        const bw = r.textWidth(label, 11, 700) + 16;
        r.roundRect(cw / 2 - bw - 8, -ch / 2 + 8, bw, 20, 10, 'rgba(6,9,22,0.7)');
        r.text(label, cw / 2 - 8 - bw / 2, -ch / 2 + 18.5, 11, c.color, 'center', 700);
      }
      g.restore();
    }
    g.globalAlpha = 1;
    r.restore();

    // ---- UI ----------------------------------------------------------------
    r.ui();
    r.text('S PEN ARCADE', w / 2, 30, 22, '#ffffff', 'center', 800);
    const src = pen.source === 'native' ? 'S Pen (SDK)'
              : pen.source === 'pointer' ? 'стилус (PointerEvent)'
              : pen.source === 'gyro' ? 'гироскоп телефона'
              : 'мышь + пробел';
    r.text(`ввод: ${src}`, w / 2, 52, 11, '#7f93b8', 'center', 500);

    // монеты
    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 13, 700) + 34;
    r.panel(w - cwid - 14, 16, cwid, 26, 13, 0.5);
    r.circle(w - cwid - 14 + 14, 29, 6, '#ffd166');
    r.text(coins, w - 24, 29.5, 13, '#ffd166', 'right', 700);

    // точки-индикатор
    const dots = this.cards.length;
    const dy = cyy + ch / 2 + 22;
    for (let i = 0; i < dots; i++) {
      const on = i === this.index;
      r.circle(w / 2 + (i - (dots - 1) / 2) * 14, dy, on ? 4 : 2.5,
        on ? sel.color : 'rgba(170,190,235,0.35)');
    }

    // стрелки по краям — подсказка, что карусель листается
    g.fillStyle = 'rgba(200,215,245,0.35)';
    const bob = Math.sin(this.t * 3) * 3;
    if (this.index > 0) {
      g.beginPath(); g.moveTo(16 - bob, cyy); g.lineTo(28 - bob, cyy - 12); g.lineTo(28 - bob, cyy + 12); g.fill();
    }
    if (this.index < dots - 1) {
      g.beginPath(); g.moveTo(w - 16 + bob, cyy); g.lineTo(w - 28 + bob, cyy - 12); g.lineTo(w - 28 + bob, cyy + 12); g.fill();
    }

    r.text('наклон или тап по карточке — выбрать  ·  кнопка стилуса или тап по выбранной — играть',
      w / 2, h - 16, 10.5, 'rgba(180,195,225,0.6)', 'center', 500);
    // Живой индикатор наклона: если управление не работает, это видно сразу,
    // без захода в настройку.
    const ix = 26, iy = 30;
    r.ring(ix, iy, 13, 'rgba(150,180,235,0.35)', 1.5);
    const live = Math.hypot(pen.tiltX, pen.tiltY) > 0.02;
    r.circle(ix + pen.tiltX * 11, iy + pen.tiltY * 11, 3.5, live ? '#7dffb0' : '#ff8080');
    r.vignette(0.45);
    r.restore();
  }
}

/** Скруглённый прямоугольник без ctx.roundRect: его нет в старых WebView. */
function rr(g: G, x: number, y: number, w: number, h: number, r: number) {
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

// ---------------------------------------------------------------------------
// Иллюстрации карточек. Каждая рисуется в прямоугольнике w×h с центром в нуле.
// ---------------------------------------------------------------------------

function artSky(g: G, w: number, h: number, t: number, color: string) {
  g.fillStyle = 'rgba(40,62,130,0.9)';
  for (const side of [-1, 1]) {
    g.beginPath();
    g.moveTo(-w / 2, side * h);
    for (let i = 0; i <= 16; i++) {
      const x = -w / 2 + (i / 16) * w;
      g.lineTo(x, side * (h * 0.32 + Math.sin(i * 0.9 + t * 1.5 + side) * h * 0.09));
    }
    g.lineTo(w / 2, side * h);
    g.fill();
  }
  g.strokeStyle = '#ffd166';
  g.lineWidth = 2.5;
  g.beginPath(); g.ellipse(w * 0.22, Math.sin(t * 1.5) * 3, 5, h * 0.17, 0, 0, TAU); g.stroke();
  g.save();
  g.translate(-w * 0.14, Math.sin(t * 2) * h * 0.06);
  g.rotate(Math.cos(t * 2) * 0.12);
  g.fillStyle = color;
  g.globalAlpha *= 0.5;
  g.beginPath(); g.moveTo(-14, -3); g.lineTo(-44, 0); g.lineTo(-14, 3); g.fill();
  g.globalAlpha /= 0.5;
  g.fillStyle = '#eef5ff';
  g.beginPath(); g.moveTo(24, 0); g.lineTo(-14, -11); g.lineTo(-7, 0); g.lineTo(-14, 11); g.closePath(); g.fill();
  g.restore();
}

function artRace(g: G, w: number, h: number, t: number, color: string) {
  g.strokeStyle = '#2b2e38';
  g.lineWidth = h * 0.42;
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(-w * 0.6, h * 0.3);
  g.bezierCurveTo(-w * 0.1, h * 0.4, w * 0.05, -h * 0.5, w * 0.6, -h * 0.25);
  g.stroke();
  g.strokeStyle = 'rgba(255,255,255,0.35)';
  g.lineWidth = 2;
  g.setLineDash([10, 12]);
  g.lineDashOffset = -t * 40;
  g.beginPath();
  g.moveTo(-w * 0.6, h * 0.3);
  g.bezierCurveTo(-w * 0.1, h * 0.4, w * 0.05, -h * 0.5, w * 0.6, -h * 0.25);
  g.stroke();
  g.setLineDash([]);
  g.lineCap = 'butt';
  g.save();
  g.translate(-w * 0.02, h * 0.02);
  g.rotate(-0.75 + Math.sin(t * 2.2) * 0.12);
  g.fillStyle = '#14161c';
  g.fillRect(-15, -13, 9, 4); g.fillRect(-15, 9, 9, 4); g.fillRect(7, -13, 9, 4); g.fillRect(7, 9, 9, 4);
  g.fillStyle = color;
  g.beginPath(); rr(g, -19, -10, 38, 20, 5); g.fill();
  g.fillStyle = '#10213a';
  g.beginPath(); rr(g, -4, -7, 12, 14, 3); g.fill();
  g.restore();
}

function artHunt(g: G, w: number, h: number, t: number, color: string) {
  g.fillStyle = 'rgba(30,70,50,0.9)';
  g.beginPath();
  g.moveTo(-w / 2, h / 2);
  for (let i = 0; i <= 12; i++) g.lineTo(-w / 2 + (i / 12) * w, h * 0.34 - Math.sin(i * 1.3) * h * 0.07);
  g.lineTo(w / 2, h / 2);
  g.fill();
  const bx = Math.sin(t * 0.9) * w * 0.2, by = -h * 0.08 + Math.cos(t * 1.4) * h * 0.06;
  const wing = Math.sin(t * 9);
  g.fillStyle = '#e6ecff';
  g.beginPath(); g.ellipse(bx, by, 13, 7, 0, 0, TAU); g.fill();
  g.beginPath(); g.moveTo(bx - 4, by); g.lineTo(bx - 14, by - 16 * wing); g.lineTo(bx + 6, by); g.fill();
  g.beginPath(); g.arc(bx + 12, by - 3, 5, 0, TAU); g.fill();
  g.strokeStyle = color;
  g.lineWidth = 2;
  const cx = bx + 8 + Math.sin(t * 1.9) * 9, cy = by + Math.cos(t * 2.3) * 7;
  g.beginPath(); g.arc(cx, cy, 15, 0, TAU); g.stroke();
  for (let k = 0; k < 4; k++) {
    const a = k * Math.PI / 2;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * 9, cy + Math.sin(a) * 9);
    g.lineTo(cx + Math.cos(a) * 21, cy + Math.sin(a) * 21);
    g.stroke();
  }
}

function artRunes(g: G, _w: number, h: number, t: number, color: string) {
  const R = h * 0.36;
  g.strokeStyle = 'rgba(179,136,255,0.3)';
  g.lineWidth = 1.5;
  g.beginPath(); g.arc(0, 0, R * 1.15, 0, TAU); g.stroke();
  g.setLineDash([4, 7]);
  g.lineDashOffset = t * 12;
  g.beginPath(); g.arc(0, 0, R * 0.9, 0, TAU); g.stroke();
  g.setLineDash([]);
  // руна рисуется на глазах, по кругу
  const prog = (t * 0.45) % 1.3;
  g.strokeStyle = color;
  g.lineWidth = 3.5;
  g.lineJoin = 'round'; g.lineCap = 'round';
  g.shadowColor = color; g.shadowBlur = 12;
  const pts = [[0, -R * 0.75], [R * 0.7, R * 0.55], [-R * 0.7, R * 0.55], [0, -R * 0.75]];
  g.beginPath();
  g.moveTo(pts[0][0], pts[0][1]);
  const total = Math.min(1, prog) * 3;
  for (let i = 0; i < 3; i++) {
    const f = clamp(total - i, 0, 1);
    if (f <= 0) break;
    g.lineTo(pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f);
  }
  g.stroke();
  g.shadowBlur = 0;
  g.lineCap = 'butt';
}

function artMaze(g: G, _w: number, h: number, t: number, color: string) {
  const s = h * 0.2;
  g.strokeStyle = 'rgba(210,225,255,0.75)';
  g.lineWidth = 3;
  g.lineCap = 'round';
  const walls = [[-3, -2, 3, -2], [-3, 2, 3, 2], [-3, -2, -3, 2], [3, -2, 3, 1], [-2, -1, 0, -1], [-1, 0, -1, 2],
    [1, -2, 1, 0], [0, 1, 2, 1], [2, -1, 2, 0], [-2, 0, -2, 1]];
  g.beginPath();
  for (const [a, b, c, d] of walls) { g.moveTo(a * s, b * s); g.lineTo(c * s, d * s); }
  g.stroke();
  g.lineCap = 'butt';
  const bx = -2.5 * s + (Math.sin(t * 1.3) * 0.5 + 0.5) * s * 1.0;
  const by = -1.5 * s + (Math.cos(t * 1.7) * 0.5 + 0.5) * s * 0.4;
  g.fillStyle = color;
  g.shadowColor = color; g.shadowBlur = 10;
  g.beginPath(); g.arc(bx, by, s * 0.3, 0, TAU); g.fill();
  g.shadowBlur = 0;
  g.fillStyle = '#7dffb0';
  g.beginPath(); g.arc(2.5 * s, 1.5 * s, s * 0.22 * (1 + Math.sin(t * 4) * 0.15), 0, TAU); g.fill();
}

function artBlocks(g: G, w: number, h: number, t: number, color: string) {
  const cols = 6, bw = w * 0.11, bh = h * 0.11;
  const hues = [color, '#ffd166', '#5ad2ff'];
  for (let row = 0; row < 3; row++) {
    for (let c = 0; c < cols; c++) {
      if ((row * 7 + c * 3) % 8 === 0) continue;
      g.fillStyle = hues[row];
      g.beginPath();
      rr(g, (c - cols / 2) * (bw + 4) + 2, -h * 0.42 + row * (bh + 4), bw, bh, 3);
      g.fill();
    }
  }
  const px = Math.sin(t * 1.4) * w * 0.2;
  g.fillStyle = '#eef5ff';
  g.beginPath(); rr(g, px - w * 0.11, h * 0.36, w * 0.22, 6, 3); g.fill();
  const k = (t * 0.8) % 2;
  const f = k < 1 ? k : 2 - k;
  g.fillStyle = '#ffffff';
  g.shadowColor = color; g.shadowBlur = 10;
  g.beginPath(); g.arc(px * (1 - f) + w * 0.1 * f, h * 0.32 - f * h * 0.38, 4.5, 0, TAU); g.fill();
  g.shadowBlur = 0;
}

function artLander(g: G, w: number, h: number, t: number, color: string) {
  g.fillStyle = 'rgba(70,78,110,0.95)';
  g.beginPath();
  g.moveTo(-w / 2, h / 2);
  const ys = [0.3, 0.2, 0.36, 0.36, 0.36, 0.16, 0.28, 0.1, 0.3];
  ys.forEach((y, i) => g.lineTo(-w / 2 + (i / (ys.length - 1)) * w, h * y));
  g.lineTo(w / 2, h / 2);
  g.fill();
  g.fillStyle = '#7dffb0';
  g.fillRect(-w * 0.25, h * 0.36 - 2, w * 0.25, 3);
  g.save();
  g.translate(-w * 0.12 + Math.sin(t) * 6, -h * 0.08 + Math.sin(t * 1.3) * h * 0.08);
  g.rotate(Math.sin(t * 1.1) * 0.15);
  g.fillStyle = '#ffb347';
  g.beginPath(); g.moveTo(-5, 9); g.lineTo(0, 18 + Math.sin(t * 30) * 4); g.lineTo(5, 9); g.fill();
  g.strokeStyle = color; g.lineWidth = 2;
  g.beginPath(); g.moveTo(-7, 6); g.lineTo(-13, 14); g.moveTo(7, 6); g.lineTo(13, 14); g.stroke();
  g.fillStyle = color;
  g.beginPath(); rr(g, -10, -9, 20, 17, 5); g.fill();
  g.fillStyle = '#18233f';
  g.beginPath(); g.arc(0, -2, 4.5, 0, TAU); g.fill();
  g.restore();
}

function artSettings(g: G, w: number, h: number, t: number, color: string) {
  g.lineCap = 'round';
  for (let i = 0; i < 3; i++) {
    const y = (i - 1) * h * 0.24;
    g.strokeStyle = 'rgba(160,180,225,0.3)';
    g.lineWidth = 4;
    g.beginPath(); g.moveTo(-w * 0.28, y); g.lineTo(w * 0.28, y); g.stroke();
    const k = Math.sin(t * (0.8 + i * 0.3) + i * 2) * 0.5 + 0.5;
    g.strokeStyle = color;
    g.beginPath(); g.moveTo(-w * 0.28, y); g.lineTo(-w * 0.28 + k * w * 0.56, y); g.stroke();
    g.fillStyle = '#ffffff';
    g.beginPath(); g.arc(-w * 0.28 + k * w * 0.56, y, 6, 0, TAU); g.fill();
  }
  g.lineCap = 'butt';
}
