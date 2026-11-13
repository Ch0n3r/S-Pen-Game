import { Scene, SceneContext, persist } from '../core/Engine';
import { ITEMS, Item } from '../core/Shop';
import { clamp, damp, TAU } from '../core/math';

/**
 * МАГАЗИН — монеты из мини-игр меняются на постоянные усиления и облики.
 *
 * Перо двигает выбор по сетке, кнопка покупает (купленный облик — надевает
 * или снимает). Пальцем: тап выбирает, второй тап по выбранному — покупает.
 */
export class Shop implements Scene {
  name = 'shop';

  private index = 0;
  private posX = 0; private posY = 0;
  private sinceEnter = 0;
  private shake = 0;
  private flash = 0;
  private t = 0;
  private bound = false;
  private ctxRef: SceneContext | null = null;

  private static readonly COLS = 5;

  private geo(ctx: SceneContext) {
    const cols = Shop.COLS, rows = Math.ceil(ITEMS.length / cols);
    const top = 58, gap = 8;
    const cw = (ctx.w - 28 - gap * (cols - 1)) / cols;
    const chh = Math.min((ctx.h - top - 12 - gap * (rows - 1)) / rows, cw * 1.05);
    return { cols, rows, top, gap, cw, chh, x0: 14 };
  }

  private act(ctx: SceneContext) {
    const it = ITEMS[this.index];
    const save = ctx.save;
    if (!save.owned.includes(it.id)) {
      if (save.coins < it.price) {
        this.shake = 0.35;
        ctx.audio.fail();
        ctx.input.vibrate(40);
        return;
      }
      save.coins -= it.price;
      save.owned.push(it.id);
      if (it.slot) save.equip[it.slot] = it.id;
      this.flash = 0.5;
      ctx.audio.win();
      ctx.input.vibrate(25);
    } else if (it.slot) {
      // Купленный облик: надеть или вернуть стандартный.
      if (save.equip[it.slot] === it.id) delete save.equip[it.slot];
      else save.equip[it.slot] = it.id;
      ctx.audio.tick();
    }
    persist(save);
  }

  private onTap = (nx: number, ny: number): boolean => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name) return false;
    const px = nx * ctx.w, py = ny * ctx.h;
    if (px < 56 && py < 52) { ctx.go('hub'); return true; }
    const { cols, top, gap, cw, chh, x0 } = this.geo(ctx);
    const c = Math.floor((px - x0) / (cw + gap)), r = Math.floor((py - top) / (chh + gap));
    const i = r * cols + c;
    if (c < 0 || c >= cols || r < 0 || i >= ITEMS.length) return true;
    if (i === this.index) this.act(ctx);
    else { this.index = i; this.posX = c; this.posY = r; ctx.audio.tick(); }
    return true;
  };

  private onEvent = (kind: string) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name || this.sinceEnter < 0.3) return;
    if (kind === 'button_tap') this.act(ctx);
  };

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    if (!this.bound) {
      ctx.input.onTap(this.onTap);
      ctx.input.onEvent(this.onEvent);
      ctx.input.onBack(() => {
        if (this.ctxRef?.scene !== this.name) return false;
        this.ctxRef.go('hub');
        return true;
      });
      this.bound = true;
    }
    this.index = 0; this.posX = 0; this.posY = 0;
    this.sinceEnter = 0; this.shake = 0; this.flash = 0;
    ctx.input.consumeNav();
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    this.sinceEnter += dt;
    this.t += dt;
    this.shake = Math.max(0, this.shake - dt);
    this.flash = Math.max(0, this.flash - dt);
    const { cols, rows } = this.geo(ctx);
    const nav = ctx.input.consumeNav();
    this.posX = clamp(this.posX + nav.dx * 10, 0, cols - 1);
    this.posY = clamp(this.posY + nav.dy * 6, 0, rows - 1);
    const i = Math.min(ITEMS.length - 1, Math.round(this.posY) * cols + Math.round(this.posX));
    if (i !== this.index) { this.index = i; ctx.audio.tick(); }
    // Рука замерла — дробная позиция подтягивается к клетке, чтобы следующий
    // сдвиг начинался с её центра.
    if (Math.abs(nav.dx) + Math.abs(nav.dy) < 0.0006) {
      this.posX = damp(this.posX, Math.round(this.posX), 0.1, dt);
      this.posY = damp(this.posY, Math.round(this.posY), 0.1, dt);
    }
  }

  private icon(ctx: SceneContext, it: Item, x: number, y: number, s: number) {
    const { r } = ctx;
    const g = r.ctx;
    const col = it.color ?? '#ffffff';
    r.glow(x, y, s * 1.3, col, 0.3);
    if (it.slot === 'plane') {
      g.fillStyle = col;
      g.beginPath(); g.moveTo(x + s, y); g.lineTo(x - s * 0.7, y - s * 0.55); g.lineTo(x - s * 0.35, y); g.lineTo(x - s * 0.7, y + s * 0.55); g.closePath(); g.fill();
    } else if (it.slot === 'car') {
      r.roundRect(x - s * 0.95, y - s * 0.5, s * 1.9, s, s * 0.25, col);
      r.roundRect(x - s * 0.2, y - s * 0.36, s * 0.6, s * 0.72, s * 0.14, '#101a30');
    } else if (it.slot === 'ball') {
      const grad = g.createRadialGradient(x - s * 0.3, y - s * 0.3, s * 0.1, x, y, s * 0.8);
      grad.addColorStop(0, '#ffffff'); grad.addColorStop(0.4, col); grad.addColorStop(1, 'rgba(0,0,0,0.55)');
      r.circle(x, y, s * 0.8, col);
      g.fillStyle = grad; g.beginPath(); g.arc(x, y, s * 0.8, 0, TAU); g.fill();
    } else {
      r.ring(x, y, s * 0.85, col, 2.5);
      r.text(it.symbol ?? '★', x, y + 1, (it.symbol ?? '').length > 1 ? s * 0.62 : s * 0.95, col, 'center', 800);
    }
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w;
    r.gradient([[0, '#0b0a1e'], [1, '#1c1430']]);
    r.ui();

    r.panel(14, 12, 34, 34, 17, 0.5);
    r.text('‹', 30, 28, 22, '#cfe0ff', 'center', 700);
    r.text('МАГАЗИН', 62, 30, 19, '#ffffff', 'left', 800);

    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 15, 800) + 40;
    const sx = this.shake > 0 ? Math.sin(this.t * 60) * 5 * (this.shake / 0.35) : 0;
    r.panel(w - cwid - 14 + sx, 14, cwid, 30, 15, 0.6);
    r.circle(w - cwid - 14 + 16 + sx, 29, 7, '#ffd166');
    r.text(coins, w - 26 + sx, 29.5, 15, this.shake > 0 ? '#ff8080' : '#ffd166', 'right', 800);

    const { cols, top, gap, cw, chh, x0 } = this.geo(ctx);
    ITEMS.forEach((it, i) => {
      const c = i % cols, row = Math.floor(i / cols);
      const x = x0 + c * (cw + gap), y = top + row * (chh + gap);
      const sel = i === this.index;
      const owned = ctx.save.owned.includes(it.id);
      const worn = !!it.slot && ctx.save.equip[it.slot] === it.id;
      const col = it.color ?? '#ffffff';

      if (sel) r.glow(x + cw / 2, y + chh / 2, cw * 0.9, col, 0.22 + this.flash * 0.6);
      r.roundRect(x, y, cw, chh, 14, sel ? '#1a2145' : '#12172f');
      g.globalAlpha = sel ? 1 : 0.3;
      g.lineWidth = 2;
      r.roundRect(x, y, cw, chh, 14, col, true);
      g.globalAlpha = 1;

      const is = Math.min(cw, chh) * 0.19;
      this.icon(ctx, it, x + cw / 2, y + chh * 0.3, is);
      r.text(it.title, x + cw / 2, y + chh * 0.56, Math.min(13, cw * 0.1), '#ffffff', 'center', 700);
      r.text(it.tag, x + cw / 2, y + chh * 0.69, Math.min(9, cw * 0.07), '#8fa3cc', 'center', 600);

      // плашка внизу карточки: цена либо состояние
      const pw = cw * 0.72, ph = Math.min(22, chh * 0.17);
      const px = x + (cw - pw) / 2, py = y + chh - ph - 8;
      if (!owned) {
        const can = ctx.save.coins >= it.price;
        r.roundRect(px, py, pw, ph, ph / 2, can ? '#ffd166' : 'rgba(255,255,255,0.1)');
        r.text(`${it.price}`, x + cw / 2 + 6, py + ph / 2 + 0.5, 12, can ? '#231a04' : '#8fa3cc', 'center', 800);
        r.circle(x + cw / 2 - r.textWidth(`${it.price}`, 12, 800) / 2 - 4, py + ph / 2, 4, can ? '#231a04' : '#8fa3cc');
      } else {
        const label = it.slot ? (worn ? 'надето' : 'надеть') : 'куплено';
        r.roundRect(px, py, pw, ph, ph / 2, worn || !it.slot ? 'rgba(53,201,138,0.22)' : 'rgba(255,255,255,0.1)');
        r.text(label, x + cw / 2, py + ph / 2 + 0.5, 11, worn || !it.slot ? '#7dffb0' : '#cfe0ff', 'center', 700);
      }
    });
    r.restore();
  }
}
