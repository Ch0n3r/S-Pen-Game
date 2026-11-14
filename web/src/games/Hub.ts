import { Scene, SceneContext, gameUnlocked, persist, unlockGame } from '../core/Engine';
import { GAME_PRICES } from '../core/version';
import { duel } from '../core/Duel';
import { drawIcon, IconId } from '../core/Icons';
import { drawGesture, drawHelpRow, HELP } from '../core/Gestures';
import { buyOrEquip, Item, itemsOf } from '../core/Shop';
import { clamp, damp, lerp, makeRng, TAU } from '../core/math';

type G = CanvasRenderingContext2D;

interface Card {
  id: string; title: string; color: string;
  /** Процедурная иллюстрация в области w×h с центром в нуле. */
  art(g: G, w: number, h: number, t: number, color: string): void;
}

/**
 * HUB — карусель мини-игр, под каждой — её магазин.
 *
 * Перо листает карусель как указатель: повёл вправо — поехала, остановил
 * руку — доехала до ближайшей карточки. Кнопка стилуса запускает игру.
 *
 * Магазин игры — «этажом ниже». Чтобы спуститься, перо нужно опустить вниз
 * и ПОДЕРЖАТЬ полсекунды: короткий нырок при листании вбок туда не уводит.
 * Обратно — так же, вверх. В магазине перо выбирает товар, кнопка покупает
 * (купленное со слотом — надевает или снимает).
 *
 * Пальцем: свайп вбок листает, тап по карточке запускает, свайп вверх или
 * тап по стрелке под карточкой открывает магазин, свайп вниз — закрывает.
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
  /** Открыта панель «игра вдвоём». */
  private duelOpen = false;
  private duelNote = '';
  private ctxRef: SceneContext | null = null;
  private stars: { x: number; y: number; z: number; tw: number }[] = [];

  // магазин выбранной игры
  private shopOpen = false;
  private shopK = 0;
  private items: Item[] = [];
  private itemIndex = 0;
  private itemPos = 0;
  /** Виртуальный вертикальный «рычаг»: куда и насколько опущено перо. */
  private vLever = 0;
  private holdT = 0;
  private shake = 0;
  private flash = 0;

  // палец
  private dragging = false;
  private dragX0 = 0; private dragY0 = 0; private dragScroll0 = 0; private dragMoved = 0;
  private dragLastX = 0; private dragVel = 0; private dragLastT = 0;
  private dragAxis: '' | 'x' | 'y' = '';

  private static readonly HOLD = 0.5;

  private onEvent = (kind: string) => {
    if (!this.active || this.pendingLaunch) return;
    // Отпускание кнопки, зажатой ещё в игре, запуском не считается.
    if (kind !== 'button_tap' || this.sinceEnter < 0.3) return;
    if (this.helpOpen) this.helpOpen = false;
    else if (this.shopOpen) this.buy();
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
      this.dragX0 = this.dragLastX = x; this.dragY0 = y; this.dragScroll0 = this.scroll;
      this.dragMoved = 0; this.dragVel = 0; this.dragLastT = now; this.dragAxis = '';
      return;
    }
    if (!this.dragging) return;
    const dxp = (x - this.dragX0) * ctx.w, dyp = (y - this.dragY0) * ctx.h;
    if (kind === 'move') {
      this.dragMoved = Math.max(this.dragMoved, Math.hypot(dxp, dyp));
      // Ось жеста выбирается один раз: свайп вбок не должен открывать магазин.
      if (!this.dragAxis && this.dragMoved > 10) this.dragAxis = Math.abs(dxp) > Math.abs(dyp) ? 'x' : 'y';
      if (this.dragAxis === 'x' && !this.helpOpen && !this.shopOpen) {
        this.scroll = clamp(this.dragScroll0 - dxp / step, -0.4, this.cards.length - 0.6);
        this.idle = 0;
      }
      const dtm = Math.max(1, now - this.dragLastT);
      this.dragVel = this.dragVel * 0.6 + (((x - this.dragLastX) * ctx.w) / dtm) * 0.4;
      this.dragLastX = x; this.dragLastT = now;
      return;
    }
    // up
    this.dragging = false;
    const px = x * ctx.w, py = y * ctx.h;
    if (this.dragMoved <= 10) {
      // Это был тап.
      if (this.helpOpen) { this.helpOpen = false; return; }
      if (this.duelOpen) { this.tapDuel(ctx, px, py); return; }
      // Верхняя полоса — только кнопки. Промах мимо кнопки не делает ничего.
      if (py < 62) {
        if (px < 54) { if (this.shopOpen) this.setShop(false); else ctx.go('title'); }
        else if (px < 100) { this.helpOpen = true; ctx.audio.tick(); }
        else if (px < 148) {
          this.duelOpen = true;
          this.duelNote = duel.available ? '' : 'Игра вдвоём работает в приложении на телефоне';
          if (duel.available && duel.state === 'off') duel.search();
          ctx.audio.tick();
        }
        else if (px > ctx.w - 120) this.setShop(!this.shopOpen);
        return;
      }
      if (this.shopOpen) {
        const g = this.shopGeo(ctx);
        const fr0 = this.frame(ctx);
        // тап по самой карточке игры или по стрелке под ней — закрыть магазин
        if (py < g.top - 8) {
          if (Math.abs(px - ctx.w / 2) < fr0.cw / 2 + 10) this.setShop(false);
          return;
        }
        if (py > g.top + g.chh) return;
        const i = Math.floor((px - g.x0) / (g.cw + g.gap));
        if (i < 0 || i >= this.items.length) return;
        if (px - g.x0 - i * (g.cw + g.gap) > g.cw) return; // попал в зазор между карточками
        if (i === this.itemIndex) this.buy();
        else { this.itemIndex = i; this.itemPos = i; ctx.audio.tick(); }
        return;
      }
      const { cyy, ch } = this.frame(ctx);
      // стрелка-ярлык магазина под карточкой
      if (Math.abs(px - ctx.w / 2) < 60 && py > cyy + ch / 2 + 2 && py < cyy + ch / 2 + 46) { this.setShop(true); return; }
      // Карточки: тап засчитывается, только если попал в саму карточку.
      if (Math.abs(py - cyy) > ch / 2) return;
      const d = (px - ctx.w / 2) / step;
      const target = Math.round(this.offset + d);
      if (target < 0 || target >= this.cards.length) return;
      const local = (px - ctx.w / 2) - (target - this.offset) * step;
      const scale = clamp(1 - Math.abs(target - this.offset) * 0.2, 0.5, 1);
      if (Math.abs(local) > (cw / 2) * scale) return;
      if (target === this.index) this.launch();
      else this.select(target, ctx);
      this.scroll = this.index;
    } else if (this.dragAxis === 'y') {
      // вертикальный свайп: вверх — в магазин, вниз — обратно
      if (dyp < -40 && !this.shopOpen) this.setShop(true);
      else if (dyp > 40 && this.shopOpen) this.setShop(false);
    } else if (!this.shopOpen) {
      // Свайп вбок: быстрый бросок перелистывает на карточку дальше.
      const fling = clamp(-this.dragVel * 0.35, -1.2, 1.2);
      this.select(clamp(Math.round(this.scroll + fling), 0, this.cards.length - 1), ctx);
      this.scroll = this.index;
    }
  };

  private bound = false;
  /** Ввод слушается глобально, поэтому сверяемся с активной сценой:
   *  иначе кнопка стилуса в игре запускала бы карточку из меню. */
  private active = false;

  enter(ctx: SceneContext, payload?: unknown) {
    this.ctxRef = ctx;
    this.active = true;
    this.sinceEnter = 0;
    this.launching = 0;
    this.pendingLaunch = null;
    this.helpOpen = false;
    this.duelOpen = false;
    this.dragging = false;
    this.index = clamp(ctx.save.hubIndex ?? 0, 0, this.cards.length - 1);
    this.scroll = this.offset = this.index;
    this.shopOpen = false; this.shopK = 0; this.vLever = 0; this.holdT = 0;
    this.items = itemsOf(this.cards[this.index].id);
    if (!this.bound) {
      ctx.input.onEvent(this.onEvent);
      ctx.input.onTap(this.onTap);
      ctx.input.onPointer(this.onPointer);
      ctx.input.onBack(() => {
        if (!this.active) return false;
        if (this.helpOpen) this.helpOpen = false;
        else if (this.duelOpen) this.duelOpen = false;
        else if (this.shopOpen) this.setShop(false);
        else this.ctxRef?.go('title');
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
    // С главного экрана кнопка «магазин» ведёт сразу на нижний этаж.
    if (payload === 'shop') this.setShop(true);
  }

  exit(ctx: SceneContext) { this.active = false; persist(ctx.save); }

  private layout(ctx: SceneContext) {
    const cw = Math.min(250, ctx.w * 0.42);
    const ch = Math.min(cw * 0.78, ctx.h * 0.56);
    return { cw, ch, step: cw * 0.86 };
  }

  /** Где сейчас стоит карусель с учётом выезда магазина. */
  private frame(ctx: SceneContext) {
    const { cw, ch } = this.layout(ctx);
    const k = this.shopK;
    const scale = lerp(1, 0.5, k);
    return { cyy: lerp(ctx.h * 0.5, 30 + ch * 0.25, k), ch: ch * scale, cw: cw * scale, scale };
  }

  private shopGeo(ctx: SceneContext) {
    const n = Math.max(1, this.items.length);
    const gap = 8;
    const { ch } = this.layout(ctx);
    const top = 30 + ch * 0.5 + 34;
    const cw = Math.min(180, (ctx.w - 28 - gap * (n - 1)) / n);
    const chh = Math.min(ctx.h - top - 12, 210);
    return { top, gap, cw, chh, x0: (ctx.w - (cw * n + gap * (n - 1))) / 2 };
  }

  private setShop(open: boolean) {
    const ctx = this.ctxRef;
    if (!ctx || open === this.shopOpen) return;
    this.items = itemsOf(this.cards[this.index].id);
    if (open && !this.items.length) return;
    this.shopOpen = open;
    this.vLever = 0; this.holdT = 0;
    this.itemIndex = 0; this.itemPos = 0;
    this.scroll = this.index;
    ctx.audio.pickup();
    ctx.input.vibrate(14);
  }

  private buy() {
    const ctx = this.ctxRef;
    const it = this.items[this.itemIndex];
    if (!ctx || !it) return;
    const res = buyOrEquip(ctx.save, it);
    if (res === 'poor') { this.shake = 0.35; ctx.audio.fail(); ctx.input.vibrate(40); return; }
    if (res === 'bought') { this.flash = 0.5; ctx.audio.win(); ctx.input.vibrate(25); }
    else if (res === 'equipped') ctx.audio.tick();
    persist(ctx.save);
  }

  private select(i: number, ctx: SceneContext) {
    if (i === this.index) return;
    this.index = i;
    ctx.save.hubIndex = i;
    this.items = itemsOf(this.cards[i].id);
    // Перелистнул на другую игру — отсчёт входа в магазин начинается заново.
    this.holdT = 0;
    ctx.audio.tick();
    ctx.input.vibrate(8);
  }

  /** Раскладка панели «вдвоём»: общая для отрисовки и попаданий. */
  private duelGeo(ctx: SceneContext) {
    const pw = Math.min(ctx.w - 32, 430), ph = Math.min(ctx.h - 24, 300);
    return { px: (ctx.w - pw) / 2, py: (ctx.h - ph) / 2, pw, ph, rowH: 40, top: (ctx.h - ph) / 2 + 74 };
  }

  private tapDuel(ctx: SceneContext, x: number, y: number) {
    const g = this.duelGeo(ctx);
    if (x < g.px || x > g.px + g.pw || y < g.py || y > g.py + g.ph) { this.duelOpen = false; return; }
    const btnY = g.py + g.ph - 54;
    if (duel.incoming) {
      // приглашение: слева «принять», справа «нет»
      if (y > btnY) duel.answer(x < ctx.w / 2);
      return;
    }
    if (duel.connected) {
      if (y > btnY) duel.stop();
      return;
    }
    if (!duel.available) return;
    if (duel.state === 'off') { duel.search(); return; }
    const i = Math.floor((y - g.top) / g.rowH);
    if (i >= 0 && i < duel.peers.length && !duel.pending) { duel.invite(duel.peers[i]); ctx.audio.tick(); }
  }

  private drawDuel(ctx: SceneContext) {
    const { r } = ctx;
    const w = ctx.w, h = ctx.h;
    const g = this.duelGeo(ctx);
    r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.8)');
    r.panel(g.px, g.py, g.pw, g.ph, 20, 0.96);
    r.roundRect(g.px, g.py, g.pw, g.ph, 20, '#7dffb0', true);
    r.text('ИГРА ВДВОЁМ', w / 2, g.py + 28, 16, '#7dffb0', 'center', 800);
    r.text(`ты — ${duel.myName} · дуэль по очкам в любой мини-игре`, w / 2, g.py + 50, 10.5, '#9db0d6', 'center', 500);
    const btnY = g.py + g.ph - 54;
    const button = (x: number, bw: number, label: string, color: string, primary: boolean) => {
      r.roundRect(x, btnY, bw, 40, 12, primary ? color : 'rgba(22,30,58,0.95)');
      if (!primary) r.roundRect(x, btnY, bw, 40, 12, color, true);
      r.text(label, x + bw / 2, btnY + 21, 13.5, primary ? '#06101c' : color, 'center', 800);
    };
    if (this.duelNote || duel.error) {
      r.text(this.duelNote || `не получилось: ${duel.error}`, w / 2, h / 2, 12.5, '#ffd9a0', 'center', 600);
      return;
    }
    if (duel.incoming) {
      r.text(`${duel.incoming.name} зовёт играть`, w / 2, h / 2 - 10, 16, '#ffffff', 'center', 800);
      button(g.px + 20, g.pw / 2 - 28, 'ПРИНЯТЬ', '#7dffb0', true);
      button(w / 2 + 8, g.pw / 2 - 28, 'НЕТ', '#8fa5d8', false);
      return;
    }
    if (duel.connected) {
      r.text(`соперник: ${duel.peerName}`, w / 2, h / 2 - 22, 17, '#ffffff', 'center', 800);
      r.text('запусти любую игру — она откроется у обоих', w / 2, h / 2 + 4, 12, '#9db0d6', 'center', 500);
      button(g.px + 20, g.pw - 40, 'ОТКЛЮЧИТЬСЯ', '#ff8a8a', false);
      return;
    }
    if (!duel.peers.length) {
      const dots = '.'.repeat(1 + (Math.floor(this.t * 2) % 3));
      r.text(`ищу телефоны рядом${dots}`, w / 2, h / 2, 14, '#cfe0ff', 'center', 600);
      r.text('на втором телефоне тоже открой «игру вдвоём»', w / 2, h / 2 + 22, 11, '#8fa3cc', 'center', 500);
      return;
    }
    duel.peers.slice(0, 4).forEach((p, i) => {
      const y = g.top + i * g.rowH;
      const waiting = duel.pending === p.id;
      r.roundRect(g.px + 16, y + 3, g.pw - 32, g.rowH - 6, 10, waiting ? 'rgba(125,255,176,0.18)' : 'rgba(255,255,255,0.06)');
      r.circle(g.px + 36, y + g.rowH / 2, 5, '#7dffb0');
      r.text(p.name, g.px + 52, y + g.rowH / 2, 14, '#ffffff', 'left', 700);
      r.text(waiting ? 'ждём ответа…' : 'пригласить', g.px + g.pw - 30, y + g.rowH / 2, 11.5, waiting ? '#7dffb0' : '#8fa3cc', 'right', 600);
    });
  }

  private launch(remote = false) {
    const ctx = this.ctxRef;
    if (!ctx) return;
    const id = this.cards[this.index].id;
    if (!gameUnlocked(ctx.save, id)) {
      // Закрытая игра: кнопка не запускает, а покупает её за монеты.
      if (unlockGame(ctx.save, id)) { this.flash = 0.5; ctx.audio.win(); ctx.input.vibrate(25); persist(ctx.save); }
      else { this.shake = 0.35; ctx.audio.fail(); ctx.input.vibrate(40); }
      return;
    }
    // В дуэли игра запускается у обоих: зовём соперника в ту же игру.
    if (duel.connected) duel.startRound(id, !remote);
    this.pendingLaunch = id;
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
    this.shake = Math.max(0, this.shake - dt);
    this.flash = Math.max(0, this.flash - dt);
    this.shopK = damp(this.shopK, this.shopOpen ? 1 : 0, 0.07, dt);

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

    // Входящее приглашение само открывает панель; запуск игры соперником —
    // запускает её и здесь.
    if (duel.incoming) this.duelOpen = true;
    if (duel.wantStart) {
      const i = this.cards.findIndex(c => c.id === duel.wantStart);
      duel.wantStart = '';
      if (i >= 0) {
        this.duelOpen = false; this.helpOpen = false;
        if (this.shopOpen) this.setShop(false);
        this.select(i, ctx);
        this.scroll = i;
        this.launch(true);
        return;
      }
    }
    const d = ctx.input.consumeNav();
    if (this.duelOpen) { d.dx = 0; d.dy = 0; }
    if (!this.dragging && !this.helpOpen) {
      // Вертикаль: рычаг копит смещение пера и медленно отпускает его.
      // Опускать нужно заметно: лёгкий нырок пера при листании не в счёт.
      this.vLever = clamp(this.vLever + d.dy * 3, -1, 1) * Math.exp(-0.7 * dt);
      const want = this.shopOpen ? this.vLever < -0.72 : this.vLever > 0.72 && this.items.length > 0;
      this.holdT = want ? this.holdT + dt : Math.max(0, this.holdT - dt * 3);
      // Пока перо идёт вбок, отсчёт не копится — листание важнее.
      if (!this.shopOpen && Math.abs(d.dx) > 0.0012 && Math.abs(d.dx) > Math.abs(d.dy)) this.holdT = 0;
      if (this.holdT >= Hub.HOLD) this.setShop(!this.shopOpen);

      const moving = Math.abs(d.dx) > 0.0006;
      if (this.shopOpen) {
        // в магазине перо выбирает товар
        if (moving) { this.itemPos = clamp(this.itemPos + d.dx * 9, 0, this.items.length - 1); this.idle = 0; }
        else { this.idle += dt; if (this.idle > 0.16) this.itemPos = damp(this.itemPos, Math.round(this.itemPos), 0.08, dt); }
        const i = Math.round(this.itemPos);
        if (i !== this.itemIndex) { this.itemIndex = i; ctx.audio.tick(); }
      } else {
        // Перо ведёт карусель напрямую; замерло — карусель доезжает до карточки.
        if (moving) { this.scroll = clamp(this.scroll + d.dx * 5.5, -0.4, this.cards.length - 0.6); this.idle = 0; }
        else this.idle += dt;
        this.select(clamp(Math.round(this.scroll), 0, this.cards.length - 1), ctx);
        if (this.idle > 0.16) this.scroll = damp(this.scroll, this.index, 0.06, dt);
      }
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
    const k = this.shopK;

    r.gradient([[0, '#070a1c'], [0.6, '#0c1230'], [1, '#141038']]);
    r.ui();
    // Подсветка фона цветом выбранной игры
    r.glow(w / 2, h * 0.52, Math.max(w, h) * 0.55, sel.color, 0.1);
    for (const s of this.stars) {
      const sx = ((s.x * w - this.offset * 22 * s.z) % w + w) % w;
      const sy = ((s.y * h - k * 60 * s.z) % h + h) % h;
      g.globalAlpha = (0.25 + 0.55 * s.z) * (0.7 + 0.3 * Math.sin(this.t * 1.7 + s.tw));
      g.fillStyle = '#cfe0ff';
      g.fillRect(sx, sy, 1 + s.z, 1 + s.z);
    }
    g.globalAlpha = 1;
    r.restore();

    r.camera();
    g.translate(-w / 2, -h / 2);

    const { cw, ch, step } = this.layout(ctx);
    const fr = this.frame(ctx);
    const cyy = fr.cyy;

    // Рисуем от дальних к ближней, чтобы выбранная карточка была сверху.
    const order = this.cards.map((_, i) => i)
      .sort((a, b) => Math.abs(b - this.offset) - Math.abs(a - this.offset));
    for (const i of order) {
      const c = this.cards[i];
      const d = i - this.offset;
      if (Math.abs(d) > 2.6) continue;
      const x = w / 2 + d * step * fr.scale;
      const scale = clamp(1 - Math.abs(d) * 0.2, 0.5, 1) * fr.scale;
      const focus = clamp(1 - Math.abs(d), 0, 1);
      // в магазине соседние карточки гаснут: выбор игры на это время закрыт
      const alpha = clamp(1 - Math.abs(d) * 0.45, 0.1, 1) * lerp(1, focus * 0.9 + 0.1, k);

      g.save();
      g.translate(x, cyy + Math.abs(d) * 6 * (1 - k));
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
      if (!gameUnlocked(ctx.save, c.id)) {
        // замок и цена поверх иллюстрации
        r.roundRect(-cw / 2 + 2, -ch / 2 + 2, cw - 4, artH, 16, 'rgba(6,9,22,0.72)');
        r.roundRect(-11, -ch * 0.2, 22, 18, 4, '#ffd166');
        g.strokeStyle = '#ffd166'; g.lineWidth = 3.5;
        g.beginPath(); g.arc(0, -ch * 0.2, 7, Math.PI, 0); g.stroke();
        const price = `${GAME_PRICES[c.id] ?? 0}`;
        r.circle(-r.textWidth(price, 15, 800) / 2 - 6, ch * 0.04, 6, '#ffd166');
        r.text(price, 6, ch * 0.045, 15, '#ffd166', 'center', 800);
      }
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

    // ---- ярлык магазина под карточкой: стрелка, монета, кольцо удержания ------
    {
      const ay = cyy + fr.ch / 2 + 22;
      const hold = clamp(this.holdT / Hub.HOLD, 0, 1);
      const bob = Math.sin(this.t * 4) * 2.5 * (this.shopOpen ? -1 : 1);
      g.globalAlpha = this.items.length ? 1 : 0.25;
      r.roundRect(w / 2 - 38, ay - 14, 76, 28, 14, 'rgba(14,20,46,0.9)');
      g.strokeStyle = sel.color; g.lineWidth = 1.5; g.globalAlpha *= 0.6; g.stroke(); g.globalAlpha /= 0.6;
      // стрелка
      const dir = lerp(1, -1, k);
      g.strokeStyle = '#ffffff'; g.lineWidth = 2.6; g.lineCap = 'round'; g.lineJoin = 'round';
      g.beginPath();
      g.moveTo(w / 2 - 22, ay - 4 * dir + bob); g.lineTo(w / 2 - 14, ay + 4 * dir + bob); g.lineTo(w / 2 - 6, ay - 4 * dir + bob);
      g.stroke();
      g.lineCap = 'butt';
      // монета
      r.circle(w / 2 + 14, ay, 8, '#ffd166');
      r.ring(w / 2 + 14, ay, 5, '#b8861e', 1.5);
      if (hold > 0.02) {
        g.strokeStyle = '#ffd166'; g.lineWidth = 3;
        g.beginPath(); g.arc(w / 2 + 14, ay, 12, -Math.PI / 2, -Math.PI / 2 + TAU * hold); g.stroke();
      }
      g.globalAlpha = 1;
    }

    // ---- магазин: ряд товаров выезжает снизу --------------------------------------
    if (k > 0.01) this.drawShop(ctx, k);
    r.restore();

    // ---- UI ----------------------------------------------------------------
    r.ui();
    g.globalAlpha = 1 - k;
    r.text('ВЫБЕРИ ИГРУ', w / 2, 32, 16, '#cfe0ff', 'center', 800);
    // точки-индикатор
    const dots = this.cards.length;
    const dy = Math.min(h - 14, h * 0.5 + ch / 2 + 50);
    for (let i = 0; i < dots; i++) {
      const on = i === this.index;
      r.circle(w / 2 + (i - (dots - 1) / 2) * 14, dy, on ? 4 : 2.5,
        on ? sel.color : 'rgba(170,190,235,0.35)');
    }
    g.globalAlpha = 1;

    r.panel(14, 14, 34, 34, 17, 0.5);
    r.text('‹', 30, 30, 22, '#cfe0ff', 'center', 700);
    r.panel(56, 14, 34, 34, 17, 0.5);
    r.text('?', 73, 32, 17, '#cfe0ff', 'center', 800);
    // «вдвоём»: два силуэта; зелёные, когда соперник подключён
    r.panel(98, 14, 44, 34, 17, 0.5);
    const dc = duel.connected ? '#7dffb0' : '#cfe0ff';
    for (const dx of [-7, 7]) {
      r.circle(120 + dx, 26, 4.2, dc);
      r.roundRect(120 + dx - 6, 32, 12, 9, 5, dc);
    }
    if (duel.connected) r.text(duel.peerName, 150, 32, 11, '#7dffb0', 'left', 700);

    // монеты
    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 13, 700) + 34;
    const sx = this.shake > 0 ? Math.sin(this.t * 60) * 5 * (this.shake / 0.35) : 0;
    r.panel(w - cwid - 14 + sx, 18, cwid, 26, 13, 0.5);
    r.circle(w - cwid - 14 + 14 + sx, 31, 6, '#ffd166');
    r.text(coins, w - 24 + sx, 31.5, 13, this.shake > 0 ? '#ff8080' : '#ffd166', 'right', 700);
    r.vignette(0.45);

    if (this.helpOpen) this.drawHelp(ctx, sel);
    if (this.duelOpen) this.drawDuel(ctx);
    r.restore();
  }

  private drawShop(ctx: SceneContext, k: number) {
    const { r } = ctx;
    const g = r.ctx;
    const geo = this.shopGeo(ctx);
    const slide = (1 - k) * (ctx.h - geo.top + 20);
    this.items.forEach((it, i) => {
      const x = geo.x0 + i * (geo.cw + geo.gap), y = geo.top + slide;
      const cw = geo.cw, chh = geo.chh;
      const sel = i === this.itemIndex;
      const owned = ctx.save.owned.includes(it.id);
      const worn = !!it.slot && ctx.save.equip[it.slot] === it.id;

      g.globalAlpha = k;
      if (sel) r.glow(x + cw / 2, y + chh / 2, cw * 0.9, it.color, 0.22 + this.flash * 0.6);
      r.roundRect(x, y, cw, chh, 14, sel ? '#1a2145' : '#12172f');
      g.globalAlpha = k * (sel ? 1 : 0.3);
      g.lineWidth = sel ? 2.5 : 2;
      r.roundRect(x, y, cw, chh, 14, it.color, true);
      g.globalAlpha = k;

      const is = Math.min(cw * 0.2, chh * 0.16);
      drawItemIcon(ctx, it, x + cw / 2, y + chh * 0.27, is);
      r.text(it.title, x + cw / 2, y + chh * 0.52, Math.min(13.5, cw * 0.095), '#ffffff', 'center', 700);
      r.text(it.note, x + cw / 2, y + chh * 0.52 + 16, Math.min(9.5, cw * 0.066), '#9db0d6', 'center', 500);

      // плашка внизу карточки: цена либо состояние
      const pw = cw * 0.74, ph = Math.min(24, chh * 0.15);
      const px = x + (cw - pw) / 2, py = y + chh - ph - 10;
      if (!owned) {
        const can = ctx.save.coins >= it.price;
        r.roundRect(px, py, pw, ph, ph / 2, can ? '#ffd166' : 'rgba(255,255,255,0.1)');
        r.text(`${it.price}`, x + cw / 2 + 6, py + ph / 2 + 0.5, 12.5, can ? '#231a04' : '#8fa3cc', 'center', 800);
        r.circle(x + cw / 2 - r.textWidth(`${it.price}`, 12.5, 800) / 2 - 4, py + ph / 2, 4, can ? '#231a04' : '#8fa3cc');
      } else {
        const on = worn || !it.slot;
        const label = it.slot ? (worn ? 'надето' : 'надеть') : 'куплено';
        r.roundRect(px, py, pw, ph, ph / 2, on ? 'rgba(53,201,138,0.22)' : 'rgba(255,255,255,0.1)');
        r.text(label, x + cw / 2, py + ph / 2 + 0.5, 11.5, on ? '#7dffb0' : '#cfe0ff', 'center', 700);
      }
    });
    g.globalAlpha = 1;
  }

  private drawHelp(ctx: SceneContext, sel: Card) {
    const { r } = ctx;
    const w = ctx.w, h = ctx.h;
    r.roundRect(0, 0, w, h, 0, 'rgba(5,7,16,0.8)');
    const pw = Math.min(w - 32, 470), ph = Math.min(h - 24, 300);
    const px = (w - pw) / 2, py = (h - ph) / 2;
    r.panel(px, py, pw, ph, 20, 0.95);
    r.roundRect(px, py, pw, ph, 20, sel.color, true);
    if (this.shopOpen) {
      // справка по магазину: перо выбирает, кнопка покупает, вверх — назад
      r.text('МАГАЗИН', w / 2, py + 30, 16, sel.color, 'center', 800);
      const items: ['moveX' | 'press' | 'moveY', string][] = [['moveX', 'выбрать'], ['press', 'купить · надеть'], ['moveY', 'держи вверх — назад']];
      items.forEach(([gk, label], i) => {
        const x = w / 2 + (i - 1) * Math.min(140, (pw - 30) / 3);
        r.roundRect(x - 42, py + ph / 2 - 52, 84, 84, 14, 'rgba(255,255,255,0.06)');
        drawGesture(r, gk, x, py + ph / 2 - 10, 62, sel.color, this.t + i);
        r.text(label, x, py + ph / 2 + 48, 11.5, '#d5e1fb', 'center', 600);
      });
      return;
    }
    r.text(sel.title, w / 2, py + 30, 16, sel.color, 'center', 800);
    const help = HELP[sel.id];
    if (help) drawHelpRow(r, help, w / 2, py + ph * 0.42, this.t, Math.min(130, (pw - 30) / help.rows.length), 62);
    // общие жесты меню — мелкой строкой внизу
    const row: ['moveX' | 'press' | 'moveY', string][] = [['moveX', 'листать'], ['press', 'играть'], ['moveY', 'держи вниз — магазин']];
    row.forEach(([gk, label], i) => {
      const x = w / 2 + (i - 1) * Math.min(150, (pw - 20) / 3);
      drawGesture(r, gk, x - 46, py + ph - 34, 30, '#9db0d6', this.t + i);
      r.text(label, x - 26, py + ph - 33, 10.5, '#9db0d6', 'left', 600);
    });
  }
}

/** Значок товара: облик рисуется предметом, усиление — символом в кольце. */
function drawItemIcon(ctx: SceneContext, it: Item, x: number, y: number, s: number) {
  const { r } = ctx;
  const g = r.ctx;
  const col = it.color;
  r.glow(x, y, s * 1.5, col, 0.3);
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
  } else if (it.slot === 'weapon') {
    // ружьё в профиль: приклад, ствольная коробка, ствол(ы)
    g.fillStyle = '#6b4a30';
    g.beginPath(); g.moveTo(x - s * 1.2, y + s * 0.1); g.lineTo(x - s * 0.4, y - s * 0.15); g.lineTo(x - s * 0.4, y + s * 0.25); g.lineTo(x - s * 1.2, y + s * 0.6); g.fill();
    g.fillStyle = '#2a2f40';
    g.fillRect(x - s * 0.4, y - s * 0.2, s * 0.7, s * 0.42);
    g.fillStyle = col;
    const barrels = it.id === 'gun_double' ? 2 : 1;
    for (let b = 0; b < barrels; b++) g.fillRect(x + s * 0.3, y - s * 0.2 + b * s * 0.2, it.id === 'gun_rifle' ? s * 1.15 : s * 0.9, s * 0.15);
    if (it.id === 'gun_smg') g.fillRect(x - s * 0.05, y + s * 0.2, s * 0.22, s * 0.5);
    if (it.id === 'gun_mini') {
      // связка стволов и короб с лентой
      for (let b = -1; b <= 1; b++) g.fillRect(x + s * 0.3, y - s * 0.06 + b * s * 0.16, s * 1.0, s * 0.1);
      g.fillRect(x + s * 1.2, y - s * 0.26, s * 0.12, s * 0.5);
      g.fillStyle = '#3a4468'; g.fillRect(x - s * 0.3, y + s * 0.2, s * 0.5, s * 0.45);
    }
  } else {
    r.circle(x, y, s * 1.15, 'rgba(8,12,28,0.7)');
    r.ring(x, y, s * 1.15, col, 2);
    drawIcon(r, it.symbol as IconId, x, y, s * 0.7, col);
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

