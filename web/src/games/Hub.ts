import { Scene, SceneContext, persist } from '../core/Engine';
import { drawGesture, drawHelpRow, HELP } from '../core/Gestures';
import { clamp, damp, makeRng, TAU } from '../core/math';

type G = CanvasRenderingContext2D;

interface Card {
  id: string; title: string; color: string;
  /** Процедурная иллюстрация в области w×h с центром в нуле. */
  art(g: G, w: number, h: number, t: number, color: string): void;
}

/**
 * HUB — карусель мини-игр.
 *
 * Перо листает её как указатель: повёл вправо — карусель поехала, остановил
 * руку — доехала до ближайшей карточки. Раньше листание шло по наклону,
 * а он сам утекает к нулю: приходилось «дёргать» пером на каждую карточку.
 * Кнопка стилуса запускает выбранную игру.
 *
 * Пальцем — как в обычном меню: свайп листает, тап по карточке запускает
 * (по соседней — выбирает её). «?» открывает управление выбранной игры
 * в картинках.
 */
export class Hub implements Scene {
  name = 'hub';

  private cards: Card[] = [
    { id: 'sky',    title: 'SKY DRIFTER',  color: '#5ad2ff', art: artSky },
    { id: 'race',   title: 'TILT RACER',   color: '#7dffb0', art: artRace },
    { id: 'hunt',   title: 'BIRD HUNT',    color: '#ffd166', art: artHunt },
    { id: 'runes',  title: 'INK RUNES',    color: '#b388ff', art: artRunes },
    { id: 'maze',   title: 'MARBLE MAZE',  color: '#ff9f6b', art: artMaze },
    { id: 'blocks', title: 'NEON BLOCKS',  color: '#ff7ab8', art: artBlocks },
    { id: 'lander', title: 'MOON COURIER', color: '#c9d6ff', art: artLander },
    { id: 'shop',   title: 'МАГАЗИН',      color: '#ffd166', art: artShop },
    { id: 'calibrate', title: 'НАСТРОЙКИ', color: '#8fa5d8', art: artSettings },
  ];

  private index = 0;
  /** Положение карусели в карточках (дробное, пока её ведут). */
  private scroll = 0;
  private offset = 0;      // сглаженная позиция для отрисовки
  private idle = 0;
  private t = 0;
  private sinceEnter = 0;
  private launching = 0;
  private pendingLaunch: string | null = null;
  private helpOpen = false;
  private ctxRef: SceneContext | null = null;
  private stars: { x: number; y: number; z: number; tw: number }[] = [];

  // свайп пальцем
  private dragging = false;
  private dragX0 = 0; private dragScroll0 = 0; private dragMoved = 0;
  private dragLastX = 0; private dragVel = 0; private dragLastT = 0;

  private onEvent = (kind: string) => {
    if (!this.active || this.pendingLaunch) return;
    // Отпускание кнопки, зажатой ещё в игре, запуском не считается.
    if (kind !== 'button_tap' || this.sinceEnter < 0.3) return;
    if (this.helpOpen) this.helpOpen = false;
    else this.launch();
  };

  /** Тапы целиком обрабатывает onPointer; здесь только «это интерфейс». */
  private onTap = (): boolean => this.active;

  private onPointer = (kind: 'down' | 'move' | 'up', x: number, y: number) => {
    const ctx = this.ctxRef;
    if (!this.active || !ctx || this.pendingLaunch) return;
    const { cw, step } = this.layout(ctx);
    const now = performance.now();
    if (kind === 'down') {
      this.dragging = true;
      this.dragX0 = this.dragLastX = x; this.dragScroll0 = this.scroll;
      this.dragMoved = 0; this.dragVel = 0; this.dragLastT = now;
      return;
    }
    if (!this.dragging) return;
    if (kind === 'move') {
      this.dragMoved = Math.max(this.dragMoved, Math.abs(x - this.dragX0) * ctx.w);
      if (this.dragMoved > 8 && !this.helpOpen) {
        this.scroll = clamp(this.dragScroll0 - ((x - this.dragX0) * ctx.w) / step, -0.4, this.cards.length - 0.6);
        this.idle = 0;
      }
      const dtm = Math.max(1, now - this.dragLastT);
      this.dragVel = this.dragVel * 0.6 + (((x - this.dragLastX) * ctx.w) / dtm) * 0.4;
      this.dragLastX = x; this.dragLastT = now;
      return;
    }
    // up
    this.dragging = false;
    if (this.dragMoved <= 8) {
      // Это был тап.
      const px = x * ctx.w, py = y * ctx.h;
      if (this.helpOpen) { this.helpOpen = false; return; }
      if (px < 60 && py < 60) { this.helpOpen = true; ctx.audio.tick(); return; }
      const d = (px - ctx.w / 2) / step;
      const target = Math.round(this.offset + d);
      const local = (px - ctx.w / 2) - (target - this.offset) * step;
      if (target === this.index && Math.abs(local) < cw / 2) this.launch();
      else this.select(clamp(target, 0, this.cards.length - 1), ctx);
      this.scroll = this.index;
    } else {
      // Свайп: быстрый бросок перелистывает на карточку дальше.
      const fling = clamp(-this.dragVel * 0.35, -1.2, 1.2);
      this.select(clamp(Math.round(this.scroll + fling), 0, this.cards.length - 1), ctx);
      this.scroll = this.index;
    }
  };

  private bound = false;
  /** Ввод слушается глобально, поэтому сверяемся с активной сценой:
   *  иначе кнопка стилуса в игре запускала бы карточку из меню. */
  private active = false;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.active = true;
    this.sinceEnter = 0;
    this.launching = 0;
    this.pendingLaunch = null;
    this.helpOpen = false;
    this.dragging = false;
    this.index = clamp(ctx.save.hubIndex ?? 0, 0, this.cards.length - 1);
    this.scroll = this.offset = this.index;
    if (!this.bound) {
      ctx.input.onEvent(this.onEvent);
      ctx.input.onTap(this.onTap);
      ctx.input.onPointer(this.onPointer);
      ctx.input.onBack(() => {
        if (!this.active || !this.helpOpen) return false;
        this.helpOpen = false;
        return true;
      });
      this.bound = true;
      const rng = makeRng(9);
      for (let i = 0; i < 90; i++) {
        this.stars.push({ x: rng(), y: rng(), z: 0.2 + rng() * 0.8, tw: rng() * TAU });
      }
    }
    ctx.input.calibrate();
    ctx.input.consumeNav();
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
    const { r } = ctx;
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

    // Перо ведёт карусель напрямую; замерло — карусель доезжает до карточки.
    const d = ctx.input.consumeNav();
    if (!this.dragging && !this.helpOpen) {
      if (Math.abs(d.dx) > 0.0006) {
        this.scroll = clamp(this.scroll + d.dx * 7, -0.4, this.cards.length - 0.6);
        this.idle = 0;
      } else {
        this.idle += dt;
      }
      this.select(clamp(Math.round(this.scroll), 0, this.cards.length - 1), ctx);
      if (this.idle > 0.16) this.scroll = damp(this.scroll, this.index, 0.06, dt);
    }

    this.offset = damp(this.offset, this.scroll, 0.045, dt);
    r.camZoom = damp(r.camZoom, 1, 0.3, dt);
    r.camX = 0; r.camY = 0;
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const sel = this.cards[this.index];

    r.gradient([[0, '#070a1c'], [0.6, '#0c1230'], [1, '#141038']]);
    r.ui();
    // Подсветка фона цветом выбранной игры
    r.glow(w / 2, h * 0.52, Math.max(w, h) * 0.55, sel.color, 0.1);
    for (const s of this.stars) {
      const sx = ((s.x * w - this.offset * 22 * s.z) % w + w) % w;
      g.globalAlpha = (0.25 + 0.55 * s.z) * (0.7 + 0.3 * Math.sin(this.t * 1.7 + s.tw));
      g.fillStyle = '#cfe0ff';
      g.fillRect(sx, s.y * h, 1 + s.z, 1 + s.z);
    }
    g.globalAlpha = 1;
    r.restore();

    r.camera();
    g.translate(-w / 2, -h / 2);

    const { cw, ch, step } = this.layout(ctx);
    const cyy = h * 0.53;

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
      const artH = ch * 0.72;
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

      r.text(c.title, 0, ch / 2 - ch * 0.14, Math.min(19, cw * 0.08), '#ffffff', 'center', 800);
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
    r.text('S PEN ARCADE', w / 2, 32, 22, '#ffffff', 'center', 800);

    // «?» — управление выбранной игры
    r.panel(14, 14, 34, 34, 17, 0.5);
    r.text('?', 31, 32, 17, '#cfe0ff', 'center', 800);

    // монеты
    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 13, 700) + 34;
    r.panel(w - cwid - 14, 18, cwid, 26, 13, 0.5);
    r.circle(w - cwid - 14 + 14, 31, 6, '#ffd166');
    r.text(coins, w - 24, 31.5, 13, '#ffd166', 'right', 700);

    // точки-индикатор
    const dots = this.cards.length;
    const dy = Math.min(h - 16, cyy + ch / 2 + 24);
    for (let i = 0; i < dots; i++) {
      const on = i === this.index;
      r.circle(w / 2 + (i - (dots - 1) / 2) * 14, dy, on ? 4 : 2.5,
        on ? sel.color : 'rgba(170,190,235,0.35)');
    }
    r.vignette(0.45);

    if (this.helpOpen) this.drawHelp(ctx, sel);
    r.restore();
  }

  private drawHelp(ctx: SceneContext, sel: Card) {
    const { r } = ctx;
    const w = ctx.w, h = ctx.h;
    r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.8)');
    const help = HELP[sel.id];
    const pw = Math.min(w - 32, 440), ph = Math.min(h - 24, 250);
    const px = (w - pw) / 2, py = (h - ph) / 2;
    r.panel(px, py, pw, ph, 20, 0.95);
    r.roundRect(px, py, pw, ph, 20, sel.color, true);
    r.text(sel.title, w / 2, py + 30, 16, sel.color, 'center', 800);
    if (help) {
      drawHelpRow(r, help, w / 2, py + ph / 2 - 6, this.t, Math.min(120, (pw - 30) / help.rows.length), 62);
    } else {
      // Меню, магазин, настройки: перо листает, кнопка выбирает.
      const cy = py + ph / 2 - 6;
      const items: ['moveX' | 'press', string][] = [['moveX', 'листать'], ['press', 'выбрать']];
      items.forEach(([gk, label], i) => {
        const x = w / 2 + (i - 0.5) * 130;
        r.roundRect(x - 40, cy - 40, 80, 80, 12, 'rgba(255,255,255,0.06)');
        drawGesture(r, gk, x, cy, 62, sel.color, this.t + i);
        r.text(label, x, cy + 54, 12, '#d5e1fb', 'center', 600);
      });
    }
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

function artShop(g: G, w: number, h: number, t: number, color: string) {
  for (let i = 0; i < 3; i++) {
    const x = (i - 1) * w * 0.2, y = h * 0.1 - i * h * 0.12 + Math.sin(t * 2 + i) * 3;
    g.fillStyle = '#b8861e';
    g.beginPath(); g.ellipse(x, y + 4, w * 0.085, w * 0.03, 0, 0, TAU); g.fill();
    g.fillStyle = color;
    g.beginPath(); g.ellipse(x, y, w * 0.085, w * 0.03, 0, 0, TAU); g.fill();
    g.fillStyle = '#fff3c4';
    g.beginPath(); g.ellipse(x - w * 0.02, y - 1, w * 0.03, w * 0.008, 0, 0, TAU); g.fill();
  }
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
