import { ArcadeMode, GAMES, MODE_LABEL } from '../core/ArcadeCatalog';
import { supportsAirGames } from '../core/DeviceSupport';
import { AnalyticsEvent, track } from '../core/Analytics';
import { t } from '../core/i18n';
import { drawGun } from '../core/GunArt';
import { Scene, SceneContext, gameUnlocked, persist, unlockGame } from '../core/Engine';
import { GAME_PRICES } from '../core/version';
import { duel } from '../core/Duel';
import { drawIcon, IconId } from '../core/Icons';
import { drawGesture, drawHelpRow, helpFor } from '../core/Gestures';
import { buyOrEquip, Item, itemsOf } from '../core/Shop';
import { clamp, damp, lerp, makeRng, TAU } from '../core/math';
import { PALETTE, drawButton, drawChip, drawInkUnderline, drawPlate, drawScrim } from '../core/Theme';
import {
  RATING_REWARD_COINS, claimRatingReward, dismissRatingPrompt, drawRatingDialog,
  ratingHit, ratingPromptDue, type RatingDialogBoxes,
} from '../core/Rating';

type G = CanvasRenderingContext2D;

interface Card {
  id: string;
  title: string;
  color: string;
  mode: ArcadeMode;
  prompt: string;
  /** Процедурная иллюстрация в области w×h с центром в нуле. */
  art(g: G, w: number, h: number, t: number, color: string): void;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ModeTab extends Box {
  mode: ArcadeMode;
  label: string;
  firstIdx: number;
}

const MODES: readonly ArcadeMode[] = ['air', 'hover', 'ink'];
const visibleGames = () => GAMES.filter(g => g.mode !== 'air' || supportsAirGames());

const INK_BG = PALETTE.ink;
const PETROL = PALETTE.petrol;
const SEA_GLASS = PALETTE.seaGlass;
const PAPER_WHITE = PALETTE.vellum;
const APRICOT = PALETTE.copper;

const ART: Record<string, (g: G, w: number, h: number, t: number, color: string) => void> = {
  sky: artSky,
  race: artRace,
  hunt: artHunt,
  runes: artRunes,
  maze: artMaze,
  blocks: artBlocks,
  lander: artLander,
  shoal: artShoal,
  echo: artEcho,
  inlay: artInlay,
  regatta: artRegatta,
};

function hit(b: Box, px: number, py: number, pad = 0): boolean {
  return px >= b.x - pad && px <= b.x + b.w + pad && py >= b.y - pad && py <= b.y + b.h + pad;
}

/**
 * HUB — оптический печатный стол с картриджами мини-игр и нижним ярусом магазина.
 */
export class Hub implements Scene {
  name = 'hub';

  private cards: Card[] = visibleGames().map(def => ({
    id: def.id,
    title: def.title,
    color: def.color,
    mode: def.mode,
    get prompt() { return def.prompt; },
    art: ART[def.id] ?? artSky,
  }));

  private order: number[] = visibleGames().map((_, i) => i);
  private index = 0;
  private scroll = 0;
  private offset = 0;
  private idle = 0;
  private t = 0;
  private sinceEnter = 0;
  private launching = 0;
  private pendingLaunch: { game: string; match: symbol | null } | null = null;
  private helpOpen = false;
  private duelOpen = false;
  private duelNote = '';
  /** Окно авто-предложения оценить игру в Google Play. */
  private ratingOpen = false;
  private ratingBoxes: RatingDialogBoxes | null = null;
  private ctxRef: SceneContext | null = null;
  private motes: { x: number; y: number; z: number; tw: number }[] = [];

  private bgCache?: HTMLCanvasElement;
  private bgW = 0;
  private bgH = 0;

  // магазин выбранной игры
  private shopOpen = false;
  private shopK = 0;
  private items: Item[] = [];
  private itemIndex = 0;
  private itemPos = 0;
  private vLever = 0;
  private holdT = 0;
  private shake = 0;
  private flash = 0;

  // палец / перо по стеклу
  private dragging = false;
  private dragX0 = 0;
  private dragY0 = 0;
  private dragScroll0 = 0;
  private dragMoved = 0;
  private dragLastX = 0;
  private dragVel = 0;
  private dragLastT = 0;
  private dragAxis: '' | 'x' | 'y' = '';

  private static readonly HOLD = 0.5;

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

  private onEvent = (kind: string) => {
    if (!this.active || this.pendingLaunch) return;
    if (this.ratingOpen) return;
    if (kind !== 'button_tap' || this.sinceEnter < 0.3) return;
    if (this.helpOpen) { this.helpOpen = false; return; }
    if (this.duelOpen) { this.duelOpen = false; return; }
    if (this.shopOpen) this.buy();
    else this.launch();
  };

  private onTap = (): boolean => this.active;

  private onPointer = (kind: 'down' | 'move' | 'up' | 'cancel', x: number, y: number) => {
    const ctx = this.ctxRef;
    if (!this.active || !ctx || this.pendingLaunch) return;
    if (this.ratingOpen) {
      if (kind === 'down') this.tapRating(ctx, x * ctx.w, y * ctx.h);
      return;
    }
    if (kind === 'cancel') {
      this.dragging = false;
      this.dragAxis = '';
      return;
    }
    const { cw, step } = this.layout(ctx);
    const now = performance.now();
    if (kind === 'down') {
      this.dragging = true;
      this.dragX0 = this.dragLastX = x;
      this.dragY0 = y;
      this.dragScroll0 = this.scroll;
      this.dragMoved = 0;
      this.dragVel = 0;
      this.dragLastT = now;
      this.dragAxis = '';
      return;
    }
    if (!this.dragging) return;
    const dxp = (x - this.dragX0) * ctx.w;
    const dyp = (y - this.dragY0) * ctx.h;
    if (kind === 'move') {
      this.dragMoved = Math.max(this.dragMoved, Math.hypot(dxp, dyp));
      if (this.helpOpen || this.duelOpen) return;
      if (!this.dragAxis && this.dragMoved > 10) {
        this.dragAxis = Math.abs(dxp) > Math.abs(dyp) ? 'x' : 'y';
      }
      if (this.dragAxis === 'x' && !this.shopOpen) {
        this.scroll = clamp(this.dragScroll0 - dxp / step, -0.4, this.cards.length - 0.6);
        this.idle = 0;
      }
      const dtm = Math.max(1, now - this.dragLastT);
      this.dragVel = this.dragVel * 0.6 + (((x - this.dragLastX) * ctx.w) / dtm) * 0.4;
      this.dragLastX = x;
      this.dragLastT = now;
      return;
    }

    // up
    this.dragging = false;
    const px = x * ctx.w;
    const py = y * ctx.h;
    if (this.dragMoved <= 12) {
      if (this.helpOpen) { this.helpOpen = false; return; }
      if (this.duelOpen) { this.tapDuel(ctx, px, py); return; }

      const btns = this.topButtons(ctx);
      if (hit(btns.back, px, py, 4)) {
        if (this.shopOpen) this.setShop(false);
        else ctx.go('title');
        return;
      }
      if (hit(btns.help, px, py, 4)) {
        this.helpOpen = true;
        ctx.audio.tick();
        return;
      }
      if (hit(btns.duel, px, py, 4)) {
        this.duelOpen = true;
        this.duelNote = duel.available ? '' : t('Игра вдвоём работает в приложении на телефоне');
        if (duel.available && duel.state === 'off') duel.search();
        ctx.audio.tick();
        return;
      }

      if (!this.shopOpen) {
        for (const tab of this.modeTabs(ctx)) {
          if (hit(tab, px, py, 3)) {
            if (tab.firstIdx >= 0) {
              this.select(tab.firstIdx, ctx);
              this.scroll = this.index;
            }
            return;
          }
        }
      }

      if (this.shopOpen) {
        const g = this.shopGeo(ctx);
        const fr0 = this.frame(ctx);
        if (py < g.top - 8) {
          if (Math.abs(px - ctx.w / 2) < fr0.cw / 2 + 10) this.setShop(false);
          return;
        }
        if (py > g.top + g.chh) return;
        const i = Math.floor((px - g.x0) / (g.cw + g.gap));
        if (i < 0 || i >= this.items.length) return;
        if (px - g.x0 - i * (g.cw + g.gap) > g.cw) return;
        if (i === this.itemIndex) this.buy();
        else { this.itemIndex = i; this.itemPos = i; ctx.audio.tick(); }
        return;
      }

      const pill = this.shopPillBox(ctx);
      if (pill && hit(pill, px, py, 8)) {
        this.setShop(true);
        return;
      }

      const { cyy, ch } = this.frame(ctx);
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
      return;
    }

    if (this.helpOpen || this.duelOpen) return;

    if (this.dragAxis === 'y') {
      if (dyp < -40 && !this.shopOpen && this.items.length > 0) this.setShop(true);
      else if (dyp > 40 && this.shopOpen) this.setShop(false);
    } else if (!this.shopOpen) {
      const fling = clamp(-this.dragVel * 0.35, -1.2, 1.2);
      this.select(clamp(Math.round(this.scroll + fling), 0, this.cards.length - 1), ctx);
      this.scroll = this.index;
    }
  };

  private bound = false;
  private active = false;

  enter(ctx: SceneContext, payload?: unknown) {
    this.ctxRef = ctx;
    this.active = true;
    this.sinceEnter = 0;
    this.launching = 0;
    this.pendingLaunch = null;
    this.helpOpen = false;
    this.duelOpen = false;
    this.ratingOpen = false;
    this.ratingBoxes = null;
    this.dragging = false;
    this.index = clamp(ctx.save.hubIndex ?? 0, 0, this.cards.length - 1);
    this.scroll = this.offset = this.index;
    this.shopOpen = false;
    this.shopK = 0;
    this.vLever = 0;
    this.holdT = 0;
    this.items = itemsOf(this.cards[this.index].id);

    if (!this.bound) {
      ctx.input.onEvent(this.onEvent);
      ctx.input.onTap(this.onTap);
      ctx.input.onPointer(this.onPointer);
      ctx.input.onBack(() => {
        if (!this.active) return false;
        if (this.ratingOpen && this.ctxRef) {
          dismissRatingPrompt(this.ctxRef.save);
          persist(this.ctxRef.save);
          this.ratingOpen = false;
        }
        else if (this.helpOpen) this.helpOpen = false;
        else if (this.duelOpen) this.duelOpen = false;
        else if (this.shopOpen) this.setShop(false);
        else this.ctxRef?.go('title');
        return true;
      });
      this.bound = true;
      const rng = makeRng(9);
      for (let i = 0; i < 44; i++) {
        this.motes.push({ x: rng(), y: rng(), z: 0.25 + rng() * 0.75, tw: rng() * TAU });
      }
    }
    ctx.input.calibrate();
    ctx.input.consumeNav();

    if (payload === 'shop') {
      if (this.items.length > 0) {
        this.setShop(true);
      } else {
        const firstWithShop = this.cards.findIndex(c => itemsOf(c.id).length > 0);
        if (firstWithShop >= 0) {
          this.index = firstWithShop;
          this.scroll = this.offset = firstWithShop;
          ctx.save.hubIndex = firstWithShop;
          this.items = itemsOf(this.cards[firstWithShop].id);
          this.setShop(true);
        }
      }
    }
  }

  exit(ctx: SceneContext) {
    this.active = false;
    if (duel.activeMatch && (this.pendingLaunch?.match === duel.activeMatch || duel.wantStart)) duel.reportLeave();
    this.pendingLaunch = null;
    this.launching = 0;
    persist(ctx.save);
  }

  private layout(ctx: SceneContext) {
    const narrow = ctx.w < 520;
    const compactH = ctx.h < 360;
    const topH = narrow ? 82 : 48;
    const botH = compactH ? 58 : 74;
    const availH = Math.max(120, ctx.h - topH - botH);
    const ch = narrow
      ? clamp(Math.min(ctx.w * 0.74, 276) * 0.80, 140, availH * 0.68)
      : clamp(availH * 0.90, 112, 224);
    const cw = narrow
      ? Math.min(276, ctx.w * 0.74)
      : Math.min(280, ch * 1.34, ctx.w * 0.42);
    const baseCyy = topH + availH * (narrow ? 0.46 : 0.5);
    return { cw, ch, step: cw * 0.87, topH, botH, baseCyy, narrow, compactH };
  }

  private frame(ctx: SceneContext) {
    const { cw, ch, baseCyy, compactH } = this.layout(ctx);
    const k = this.shopK;
    const endScale = compactH ? 0.42 : 0.5;
    const scale = lerp(1, endScale, k);
    const topPad = compactH ? 18 : 24;
    return {
      cyy: lerp(baseCyy, topPad + ch * endScale * 0.5, k),
      ch: ch * scale,
      cw: cw * scale,
      scale,
    };
  }

  private topButtons(ctx: SceneContext): { back: Box; help: Box; duel: Box } {
    const y = ctx.h < 360 ? 10 : 12;
    const h = 32;
    return {
      back: { x: 12, y, w: 32, h },
      help: { x: 50, y, w: 32, h },
      duel: { x: 88, y, w: 42, h },
    };
  }

  private modeTabs(ctx: SceneContext): ModeTab[] {
    const modes = MODES.filter(m => this.cards.some(c => c.mode === m));
    const narrow = ctx.w < 520;
    const r = ctx.r;
    const fs = narrow ? 11 : 11.5;
    const padX = narrow ? 16 : 18;
    const gap = 6;
    const h = 26;
    const y = narrow ? 50 : (ctx.h < 360 ? 13 : 15);
    const widths = modes.map(m => Math.ceil(r.textWidth(MODE_LABEL[m], fs, 700) + padX));
    const total = widths.reduce((a, b) => a + b, 0) + gap * (modes.length - 1);
    let x = (ctx.w - total) / 2;
    if (!narrow) {
      const minX = 142;
      const maxRight = ctx.w - 104;
      if (x < minX) x = minX;
      if (x + total > maxRight) x = Math.max(minX, maxRight - total);
    }
    const tabs: ModeTab[] = [];
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[i];
      tabs.push({
        mode,
        label: MODE_LABEL[mode],
        firstIdx: this.cards.findIndex(c => c.mode === mode),
        x,
        y,
        w: widths[i],
        h,
      });
      x += widths[i] + gap;
    }
    return tabs;
  }

  private shopPillBox(ctx: SceneContext): (Box & { cx: number; cy: number }) | null {
    if (!this.items.length) return null;
    const fr = this.frame(ctx);
    const { compactH } = this.layout(ctx);
    const w = 78;
    const h = 24;
    const cx = ctx.w / 2;
    const cy = fr.cyy + fr.ch / 2 + (compactH ? 38 : 42);
    return { x: cx - w / 2, y: cy - h / 2, w, h, cx, cy };
  }

  private shopGeo(ctx: SceneContext) {
    const n = Math.max(1, this.items.length);
    const narrow = ctx.w < 520;
    const compactH = ctx.h < 360;
    const gap = narrow ? 6 : 8;
    const pad = narrow ? 10 : 14;
    const { ch } = this.layout(ctx);
    const endScale = compactH ? 0.42 : 0.5;
    const top = (compactH ? 18 : 24) + ch * endScale + (compactH ? 26 : 32);
    const cw = Math.min(180, (ctx.w - pad * 2 - gap * (n - 1)) / n);
    const chh = Math.min(ctx.h - top - 10, 210);
    return { top, gap, cw, chh, x0: (ctx.w - (cw * n + gap * (n - 1))) / 2 };
  }

  private setShop(open: boolean) {
    const ctx = this.ctxRef;
    if (!ctx || open === this.shopOpen) return;
    this.items = itemsOf(this.cards[this.index].id);
    if (open && !this.items.length) return;
    this.shopOpen = open;
    this.vLever = 0;
    this.holdT = 0;
    this.itemIndex = 0;
    this.itemPos = 0;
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
    if (res === 'bought') { this.flash = 0.5; ctx.audio.win(); ctx.input.vibrate(25); track(AnalyticsEvent.PURCHASE, { item: it.id, price: it.price, currency: 'coins' }); }
    else if (res === 'equipped') ctx.audio.tick();
    persist(ctx.save);
  }

  private select(i: number, ctx: SceneContext) {
    if (i === this.index) return;
    this.index = i;
    track(AnalyticsEvent.GAME_SELECT, { game: this.cards[i]?.id });
    ctx.save.hubIndex = i;
    this.items = itemsOf(this.cards[i].id);
    this.holdT = 0;
    ctx.audio.tick();
    ctx.input.vibrate(8);
  }

  private duelGeo(ctx: SceneContext) {
    const pw = Math.min(ctx.w - 32, 430);
    const ph = Math.min(ctx.h - 24, 300);
    return { px: (ctx.w - pw) / 2, py: (ctx.h - ph) / 2, pw, ph, rowH: 40, top: (ctx.h - ph) / 2 + 74 };
  }

  private tapDuel(ctx: SceneContext, x: number, y: number) {
    const g = this.duelGeo(ctx);
    if (x < g.px || x > g.px + g.pw || y < g.py || y > g.py + g.ph) { this.duelOpen = false; return; }
    const btnY = g.py + g.ph - 54;
    if (duel.incoming) {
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
    drawScrim(r, w, h, 1);
    drawPlate(r, g.px, g.py, g.pw, g.ph, { radius: 20, accent: PALETTE.seaGlass });
    r.text(t('ИГРА ВДВОЁМ'), w / 2, g.py + 28, 16, SEA_GLASS, 'center', 800);
    drawInkUnderline(r, w / 2 - 40, g.py + 38, 80, this.t, SEA_GLASS, 0.7);
    r.text(t("ты — {0} · живая игра вдвоём на одном поле в любой мини-игре", { 0: (duel.myName) }), w / 2, g.py + 50, 10.5, '#9ec3d4', 'center', 500);
    const btnY = g.py + g.ph - 54;
    const button = (x: number, bw: number, label: string, color: string, primary: boolean) => {
      r.roundRect(x, btnY, bw, 40, 12, primary ? color : 'rgba(18,46,64,0.95)');
      if (!primary) r.roundRect(x, btnY, bw, 40, 12, color, true);
      r.text(label, x + bw / 2, btnY + 21, 13.5, primary ? '#091a26' : color, 'center', 800);
    };
    if (this.duelNote || duel.error) {
      r.text(this.duelNote || t("не получилось: {0}", { 0: (duel.error) }), w / 2, h / 2, 12.5, APRICOT, 'center', 600);
      return;
    }
    if (duel.incoming) {
      r.text(t("{0} зовёт играть", { 0: (duel.incoming.name) }), w / 2, h / 2 - 10, 16, PAPER_WHITE, 'center', 800);
      button(g.px + 20, g.pw / 2 - 28, t('ПРИНЯТЬ'), SEA_GLASS, true);
      button(w / 2 + 8, g.pw / 2 - 28, t('НЕТ'), '#8ab4c9', false);
      return;
    }
    if (duel.connected) {
      r.text(t("соперник: {0}", { 0: (duel.peerName) }), w / 2, h / 2 - 22, 17, PAPER_WHITE, 'center', 800);
      r.text(t('запусти любую игру — она откроется у обоих'), w / 2, h / 2 + 4, 12, '#9ec3d4', 'center', 500);
      button(g.px + 20, g.pw - 40, t('ОТКЛЮЧИТЬСЯ'), PALETTE.coral, false);
      return;
    }
    if (!duel.peers.length) {
      const dots = '.'.repeat(1 + (Math.floor(this.t * 2) % 3));
      r.text(t("ищу телефоны рядом{0}", { 0: (dots) }), w / 2, h / 2, 14, PAPER_WHITE, 'center', 600);
      r.text(t('на втором телефоне тоже открой «игру вдвоём»'), w / 2, h / 2 + 22, 11, '#8ab4c9', 'center', 500);
      return;
    }
    duel.peers.slice(0, 4).forEach((p, i) => {
      const y = g.top + i * g.rowH;
      const waiting = duel.pending === p.id;
      r.roundRect(g.px + 16, y + 3, g.pw - 32, g.rowH - 6, 10, waiting ? 'rgba(160,242,219,0.18)' : 'rgba(235,242,234,0.06)');
      r.circle(g.px + 36, y + g.rowH / 2, 5, SEA_GLASS);
      r.text(p.name, g.px + 52, y + g.rowH / 2, 14, PAPER_WHITE, 'left', 700);
      r.text(waiting ? t('ждём ответа…') : t('пригласить'), g.px + g.pw - 30, y + g.rowH / 2, 11.5, waiting ? SEA_GLASS : '#8ab4c9', 'right', 600);
    });
  }

  private launch() {
    track(AnalyticsEvent.GAME_START, { game: this.cards[this.index]?.id });
    const ctx = this.ctxRef;
    if (!ctx) return;
    const id = this.cards[this.index].id;
    if (!gameUnlocked(ctx.save, id)) {
      if (unlockGame(ctx.save, id)) { this.flash = 0.5; ctx.audio.win(); ctx.input.vibrate(25); persist(ctx.save); }
      else { this.shake = 0.35; ctx.audio.fail(); ctx.input.vibrate(40); }
      return;
    }
    if (duel.connected) { duel.startRound(id, true); return; }
    this.animateLaunch(ctx, id, null);
  }

  private animateLaunch(ctx: SceneContext, game: string, match: symbol | null) {
    this.pendingLaunch = { game, match };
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

    const pending = this.pendingLaunch;
    if (pending && (pending.match ? pending.match !== duel.activeMatch || !duel.connected : duel.connected)) {
      this.pendingLaunch = null;
      this.launching = 0;
    }

    if (duel.connected && duel.wantStart && duel.activeMatch) {
      const i = this.cards.findIndex(c => c.id === duel.wantStart);
      duel.wantStart = '';
      if (i >= 0) {
        this.duelOpen = false;
        this.helpOpen = false;
        this.ratingOpen = false;
        if (this.shopOpen) this.setShop(false);
        this.select(i, ctx);
        this.scroll = i;
        this.animateLaunch(ctx, this.cards[i].id, duel.activeMatch);
      } else {
        duel.reportLeave();
      }
    }

    if (this.pendingLaunch) {
      this.launching -= dt;
      r.camZoom = damp(r.camZoom, 1.5, 0.12, dt);
      if (this.launching <= 0) {
        const { game } = this.pendingLaunch;
        this.pendingLaunch = null;
        this.active = false;
        ctx.go(game);
      }
      return;
    }

    if (duel.incoming) this.duelOpen = true;

    if (!this.ratingOpen && !this.helpOpen && !this.duelOpen && !this.shopOpen
      && this.sinceEnter > 0.4 && ratingPromptDue(ctx.save)) {
      this.ratingOpen = true;
      ctx.audio.tick();
    }
    if (this.ratingOpen) {
      const nav = ctx.input.consumeNav();
      nav.dx = 0; nav.dy = 0;
      this.offset = damp(this.offset, this.scroll, 0.045, dt);
      r.camZoom = damp(r.camZoom, 1, 0.3, dt);
      return;
    }

    const d = ctx.input.consumeNav();
    if (this.duelOpen || this.helpOpen) { d.dx = 0; d.dy = 0; }
    if (!this.dragging && !this.helpOpen && !this.duelOpen) {
      this.vLever = clamp(this.vLever + d.dy * 3, -1, 1) * Math.exp(-0.7 * dt);
      const want = this.shopOpen ? this.vLever < -0.72 : this.vLever > 0.72 && this.items.length > 0;
      this.holdT = want ? this.holdT + dt : Math.max(0, this.holdT - dt * 3);
      if (!this.shopOpen && Math.abs(d.dx) > 0.0012 && Math.abs(d.dx) > Math.abs(d.dy)) this.holdT = 0;
      if (this.holdT >= Hub.HOLD) this.setShop(!this.shopOpen);

      const moving = Math.abs(d.dx) > 0.0006;
      if (this.shopOpen) {
        if (moving) { this.itemPos = clamp(this.itemPos + d.dx * 9, 0, this.items.length - 1); this.idle = 0; }
        else { this.idle += dt; if (this.idle > 0.16) this.itemPos = damp(this.itemPos, Math.round(this.itemPos), 0.08, dt); }
        const i = Math.round(this.itemPos);
        if (i !== this.itemIndex) { this.itemIndex = i; ctx.audio.tick(); }
      } else {
        if (moving) { this.scroll = clamp(this.scroll + d.dx * 5.5, -0.4, this.cards.length - 0.6); this.idle = 0; }
        else this.idle += dt;
        this.select(clamp(Math.round(this.scroll), 0, this.cards.length - 1), ctx);
        if (this.idle > 0.16) this.scroll = damp(this.scroll, this.index, 0.06, dt);
      }
    }

    this.offset = damp(this.offset, this.scroll, 0.045, dt);
    r.camZoom = damp(r.camZoom, 1, 0.3, dt);
    r.camX = 0;
    r.camY = 0;
  }

  private ensureBg(w: number, h: number): HTMLCanvasElement {
    const cw = Math.max(1, Math.round(w));
    const ch = Math.max(1, Math.round(h));
    if (this.bgCache && this.bgW === cw && this.bgH === ch) return this.bgCache;
    this.bgW = cw;
    this.bgH = ch;
    const c = this.bgCache ?? document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    this.bgCache = c;
    const g = c.getContext('2d')!;

    // Основа: прусский тёмно-синий + петроль
    const grad = g.createLinearGradient(0, 0, 0, ch);
    grad.addColorStop(0, '#0C202E');
    grad.addColorStop(0.52, INK_BG);
    grad.addColorStop(1, '#0A1A26');
    g.fillStyle = grad;
    g.fillRect(0, 0, cw, ch);

    // Тонкая чертёжная сетка печатного стола
    g.strokeStyle = 'rgba(36, 85, 104, 0.24)';
    g.lineWidth = 1;
    const step = 36;
    g.beginPath();
    for (let x = (cw * 0.5) % step; x < cw; x += step) {
      g.moveTo(x, 0);
      g.lineTo(x, ch);
    }
    for (let y = (ch * 0.5) % step; y < ch; y += step) {
      g.moveTo(0, y);
      g.lineTo(cw, y);
    }
    g.stroke();

    // Угловые приводные метки печатного стола
    g.strokeStyle = 'rgba(160, 242, 219, 0.16)';
    g.lineWidth = 1.2;
    const m = 16;
    g.beginPath();
    g.moveTo(m, m + 12); g.lineTo(m, m); g.lineTo(m + 12, m);
    g.moveTo(cw - m - 12, m); g.lineTo(cw - m, m); g.lineTo(cw - m, m + 12);
    g.moveTo(m, ch - m - 12); g.lineTo(m, ch - m); g.lineTo(m + 12, ch - m);
    g.moveTo(cw - m - 12, ch - m); g.lineTo(cw - m, ch - m); g.lineTo(cw - m, ch - m - 12);
    g.stroke();

    return c;
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w;
    const h = ctx.h;
    const sel = this.cards[this.index];
    const k = this.shopK;

    // ---- Фон печатного стола (кэш + живые контуры) -------------------------
    r.ui();
    g.drawImage(this.ensureBg(w, h), 0, 0, w, h);
    r.glow(w / 2, h * 0.48, Math.max(w, h) * 0.52, sel.color, 0.13);

    // Стопка тонких световых контуров S Pen
    for (let layer = 0; layer < 4; layer++) {
      g.strokeStyle = layer % 2 === 0 ? 'rgba(160, 242, 219, 0.08)' : 'rgba(36, 85, 104, 0.22)';
      g.lineWidth = 1;
      g.beginPath();
      const baseY = h * (0.28 + layer * 0.16) - k * 34;
      for (let i = 0; i <= 20; i++) {
        const px = (i / 20) * w;
        const py = baseY + Math.sin(i * 0.45 + this.offset * 0.7 + layer * 1.1 + this.t * 0.35) * (10 + layer * 4);
        if (i === 0) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.stroke();
    }

    // Лёгкие оптические пылинки
    for (const s of this.motes) {
      const sx = ((s.x * w - this.offset * 20 * s.z) % w + w) % w;
      const sy = ((s.y * h - k * 50 * s.z) % h + h) % h;
      g.globalAlpha = (0.16 + 0.35 * s.z) * (0.65 + 0.35 * Math.sin(this.t * 1.5 + s.tw));
      g.fillStyle = PAPER_WHITE;
      g.fillRect(sx, sy, 1 + s.z * 0.8, 1 + s.z * 0.8);
    }
    g.globalAlpha = 1;
    r.restore();

    // ---- Карусель картриджей -----------------------------------------------
    r.camera();
    g.translate(-w / 2, -h / 2);

    const { cw, ch, step, compactH } = this.layout(ctx);
    const fr = this.frame(ctx);
    const cyy = fr.cyy;

    this.order.sort((a, b) => Math.abs(b - this.offset) - Math.abs(a - this.offset));
    for (const i of this.order) {
      const c = this.cards[i];
      const d = i - this.offset;
      if (Math.abs(d) > 2.55) continue;
      const x = w / 2 + d * step * fr.scale;
      const scale = clamp(1 - Math.abs(d) * 0.2, 0.5, 1) * fr.scale;
      const focus = clamp(1 - Math.abs(d), 0, 1);
      const alpha = clamp(1 - Math.abs(d) * 0.42, 0.12, 1) * lerp(1, focus * 0.9 + 0.1, k);

      g.save();
      g.translate(x, cyy + Math.abs(d) * 6 * (1 - k));
      g.scale(scale, scale);
      g.globalAlpha = alpha;

      // Тень картриджа для разделения планов
      r.roundRect(-cw / 2 + 2, -ch / 2 + 6, cw, ch, 16, 'rgba(4, 10, 16, 0.48)');
      if (focus > 0.05) r.glow(0, 0, cw * 0.85, c.color, 0.18 * focus);

      // Корпус картриджа (эмаль / бумага)
      r.roundRect(-cw / 2, -ch / 2, cw, ch, 16, '#122C3F');

      // Почти полноразмерная область иллюстрации
      const footerH = Math.max(28, Math.min(36, ch * 0.19));
      const artH = ch - footerH - 4;
      g.save();
      g.beginPath();
      rr(g, -cw / 2 + 3, -ch / 2 + 3, cw - 6, artH, 13);
      g.clip();
      g.translate(0, -ch / 2 + 3 + artH / 2);

      const bgGrad = g.createLinearGradient(0, -artH / 2, 0, artH / 2);
      bgGrad.addColorStop(0, '#16384E');
      bgGrad.addColorStop(1, '#0E2434');
      g.fillStyle = bgGrad;
      g.fillRect(-cw / 2, -artH / 2, cw, artH);

      c.art(g, cw - 6, artH, this.t, c.color);
      g.restore();

      // Нижняя эмалевая плашка названия на картридже
      const fy = ch / 2 - footerH - 1;
      g.strokeStyle = 'rgba(235, 242, 234, 0.14)';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(-cw / 2 + 10, fy);
      g.lineTo(cw / 2 - 10, fy);
      g.stroke();

      // Номер картриджа слева
      const numStr = i < 9 ? `0${i + 1}` : `${i + 1}`;
      r.text(numStr, -cw / 2 + 12, fy + footerH / 2, 10, 'rgba(160, 242, 219, 0.55)', 'left', 700);
      // Название по центру (адаптивный кегль под длинные английские названия)
      let titleFs = Math.min(16, cw * 0.068);
      const maxTitleW = cw - 54;
      const tw = r.textWidth(c.title, titleFs, 800);
      if (tw > maxTitleW && tw > 0) titleFs = Math.max(10.5, titleFs * (maxTitleW / tw));
      r.text(c.title, 8, fy + footerH / 2, titleFs, PAPER_WHITE, 'center', 800);
      if (focus > 0.5) {
        const half = Math.min(cw * 0.22, 48);
        drawInkUnderline(r, -half, fy + footerH / 2 + titleFs * 0.62, half * 2, this.t, c.color, 0.55);
      }
      // Внешняя рамка картриджа
      g.globalAlpha = alpha * (0.35 + 0.65 * focus);
      g.lineWidth = focus > 0.6 ? 2 : 1.5;
      r.roundRect(-cw / 2, -ch / 2, cw, ch, 16, focus > 0.35 ? c.color : PETROL, true);
      g.globalAlpha = alpha;

      // Замок и цена на закрытой игре
      if (!gameUnlocked(ctx.save, c.id)) {
        r.roundRect(-cw / 2 + 3, -ch / 2 + 3, cw - 6, artH, 13, 'rgba(10, 24, 36, 0.78)');
        r.roundRect(-11, -ch * 0.18, 22, 18, 4, APRICOT);
        g.strokeStyle = APRICOT;
        g.lineWidth = 3.5;
        g.beginPath();
        g.arc(0, -ch * 0.18, 7, Math.PI, 0);
        g.stroke();
        const price = `${GAME_PRICES[c.id] ?? 0}`;
        r.circle(-r.textWidth(price, 14, 800) / 2 - 6, ch * 0.04, 5.5, APRICOT);
        r.text(price, 6, ch * 0.045, 14, APRICOT, 'center', 800);
      }

      // Лучший счёт
      const best = ctx.save.best[c.id] ?? 0;
      if (best > 0) {
        const label = `★ ${best}`;
        const bw = r.textWidth(label, 10.5, 700) + 14;
        r.roundRect(cw / 2 - bw - 8, -ch / 2 + 8, bw, 19, 9.5, 'rgba(10, 24, 36, 0.78)');
        r.text(label, cw / 2 - 8 - bw / 2, -ch / 2 + 18, 10.5, c.color, 'center', 700);
      }
      g.restore();
    }
    g.globalAlpha = 1;

    // ---- Ярлык магазина под карточкой (скрыт, если товаров нет) -----------
    const pill = this.shopPillBox(ctx);
    if (pill) {
      const hold = clamp(this.holdT / Hub.HOLD, 0, 1);
      const bob = Math.sin(this.t * 4) * 2 * (this.shopOpen ? -1 : 1);
      r.roundRect(pill.x, pill.y, pill.w, pill.h, pill.h / 2, 'rgba(16, 40, 58, 0.92)');
      r.roundRect(pill.x, pill.y, pill.w, pill.h, pill.h / 2, sel.color, true);
      const dir = lerp(1, -1, k);
      g.strokeStyle = PAPER_WHITE;
      g.lineWidth = 2.4;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      g.moveTo(pill.cx - 21, pill.cy - 3.5 * dir + bob);
      g.lineTo(pill.cx - 14, pill.cy + 3.5 * dir + bob);
      g.lineTo(pill.cx - 7, pill.cy - 3.5 * dir + bob);
      g.stroke();
      g.lineCap = 'butt';
      r.circle(pill.cx + 14, pill.cy, 7, APRICOT);
      r.ring(pill.cx + 14, pill.cy, 4.2, '#8c5319', 1.4);
      if (hold > 0.02) {
        g.strokeStyle = APRICOT;
        g.lineWidth = 2.8;
        g.beginPath();
        g.arc(pill.cx + 14, pill.cy, 10.5, -Math.PI / 2, -Math.PI / 2 + TAU * hold);
        g.stroke();
      }
    }

    if (k > 0.01) this.drawShop(ctx, k);
    r.restore();

    // ---- UI-слой -----------------------------------------------------------
    r.ui();

    // Описание и режим управления выбранной игры
    if (k < 0.98) {
      g.globalAlpha = 1 - k;
      const modeText = MODE_LABEL[sel.mode];
      const promptText = sel.prompt || '';
      const infoY = fr.cyy + fr.ch / 2 + (compactH ? 14 : 17);
      const modeFs = 10.5;
      const promptFs = ctx.w < 380 ? 11 : 12;
      const modeW = r.textWidth(modeText, modeFs, 700) + 14;
      const promptW = r.textWidth(promptText, promptFs, 600);
      const maxPromptW = ctx.w - 24;

      if (modeW + 8 + promptW <= maxPromptW) {
        const totalW = modeW + 8 + promptW;
        const sx0 = w / 2 - totalW / 2;
        drawChip(r, sx0, infoY - 9, modeW, 18, modeText, { color: sel.color, fontSize: modeFs, stroke: true });
        r.text(promptText, sx0 + modeW + 8, infoY, promptFs, PALETTE.vellum, 'left', 600);
      } else {
        drawChip(r, w / 2 - modeW / 2, infoY - 9, modeW, 18, modeText, { color: sel.color, fontSize: modeFs, stroke: true });
        r.text(promptText, w / 2, infoY + 17, promptFs - 0.5, PAPER_WHITE, 'center', 600);
      }

      // Точки-индикатор (все 11 игр)
      const dots = this.cards.length;
      const dy = h - (compactH ? 9 : 13);
      for (let i = 0; i < dots; i++) {
        const on = i === this.index;
        r.circle(
          w / 2 + (i - (dots - 1) / 2) * 13,
          dy,
          on ? 4 : 2.4,
          on ? sel.color : 'rgba(235, 242, 234, 0.28)'
        );
      }
      g.globalAlpha = 1;
    }

    // 3 кнопки переключения групп: В воздухе / Над экраном / На стекле
    if (k < 0.95) {
      g.globalAlpha = 1 - k;
      const tabs = this.modeTabs(ctx);
      const activeMode = sel.mode;
      for (const tab of tabs) {
        const on = tab.mode === activeMode;
        drawButton(r, tab.x, tab.y, tab.w, tab.h, tab.label, {
          tone: on ? 'primary' : 'ghost',
          radius: 13,
          fontSize: ctx.w < 520 ? 11 : 11.5,
          accent: PALETTE.seaGlass,
        });
      }
      g.globalAlpha = 1;
    }

    // Верхние утилитарные кнопки — только значки, без плашек-подложек.
    const btns = this.topButtons(ctx);
    r.text('‹', btns.back.x + btns.back.w / 2 - 1, btns.back.y + btns.back.h / 2 - 1, 22, PAPER_WHITE, 'center', 700);

    r.text('?', btns.help.x + btns.help.w / 2, btns.help.y + btns.help.h / 2 + 0.5, 17, PAPER_WHITE, 'center', 800);

    const dc = duel.connected ? SEA_GLASS : PAPER_WHITE;
    const dcx = btns.duel.x + btns.duel.w / 2;
    const dcy = btns.duel.y + btns.duel.h / 2;
    for (const dx of [-6.5, 6.5]) {
      r.circle(dcx + dx, dcy - 4, 3.8, dc);
      r.roundRect(dcx + dx - 5.5, dcy + 1.5, 11, 8, 4, dc);
    }
    if (duel.connected) {
      r.text(duel.peerName, btns.duel.x, btns.duel.y + btns.duel.h + 10, 10, SEA_GLASS, 'left', 700);
    }

    // Монеты справа
    const coins = `${ctx.save.coins}`;
    const cwid = r.textWidth(coins, 13, 700) + 32;
    const sx = this.shake > 0 ? Math.sin(this.t * 60) * 5 * (this.shake / 0.35) : 0;
    const cy = btns.back.y + 3;
    r.circle(w - cwid - 12 + 13 + sx, cy + 13, 5.5, APRICOT);
    r.text(coins, w - 22 + sx, cy + 13.5, 13, this.shake > 0 ? '#ff8080' : APRICOT, 'right', 700);

    r.vignette(0.38);

    if (this.helpOpen) this.drawHelp(ctx, sel);
    if (this.duelOpen) this.drawDuel(ctx);
    if (this.ratingOpen) this.ratingBoxes = drawRatingDialog(r, w, h, this.t);
    r.restore();
  }

  private drawShop(ctx: SceneContext, k: number) {
    const { r } = ctx;
    const g = r.ctx;
    const geo = this.shopGeo(ctx);
    const slide = (1 - k) * (ctx.h - geo.top + 20);
    this.items.forEach((it, i) => {
      const x = geo.x0 + i * (geo.cw + geo.gap);
      const y = geo.top + slide;
      const cw = geo.cw;
      const chh = geo.chh;
      const sel = i === this.itemIndex;
      const owned = ctx.save.owned.includes(it.id);
      const worn = !!it.slot && ctx.save.equip[it.slot] === it.id;

      g.globalAlpha = k;
      if (sel) r.glow(x + cw / 2, y + chh / 2, cw * 0.9, it.color, 0.2 + this.flash * 0.6);
      r.roundRect(x, y, cw, chh, 14, sel ? '#16384E' : PALETTE.ink);
      g.globalAlpha = k * (sel ? 1 : 0.35);
      g.lineWidth = sel ? 2.5 : 1.5;
      r.roundRect(x, y, cw, chh, 14, it.color, true);
      g.globalAlpha = k;

      const is = Math.min(cw * 0.2, chh * 0.16);
      drawItemIcon(ctx, it, x + cw / 2, y + chh * 0.27, is);
      r.text(it.title, x + cw / 2, y + chh * 0.52, Math.min(13.5, cw * 0.095), PAPER_WHITE, 'center', 700);

      const parts = it.note.split(' · ');
      const fs = Math.min(9.5, cw * 0.066);
      if (parts.length === 2) {
        r.text('+ ' + parts[0], x + cw / 2, y + chh * 0.52 + 15, fs, SEA_GLASS, 'center', 600);
        r.text('− ' + parts[1], x + cw / 2, y + chh * 0.52 + 28, fs, APRICOT, 'center', 600);
      } else {
        r.text(it.note, x + cw / 2, y + chh * 0.52 + 16, fs, '#9ec3d4', 'center', 500);
      }

      const pw = cw * 0.74;
      const ph = Math.min(24, chh * 0.15);
      const px = x + (cw - pw) / 2;
      const py = y + chh - ph - 10;
      if (!owned) {
        const can = ctx.save.coins >= it.price;
        r.roundRect(px, py, pw, ph, ph / 2, can ? APRICOT : 'rgba(235,242,234,0.1)');
        r.text(`${it.price}`, x + cw / 2 + 6, py + ph / 2 + 0.5, 12.5, can ? '#1d1204' : '#8ab4c9', 'center', 800);
        r.circle(x + cw / 2 - r.textWidth(`${it.price}`, 12.5, 800) / 2 - 4, py + ph / 2, 4, can ? '#1d1204' : '#8ab4c9');
      } else {
        const on = worn || !it.slot;
        const label = it.slot ? (worn ? t('надето') : t('надеть')) : t('куплено');
        r.roundRect(px, py, pw, ph, ph / 2, on ? 'rgba(160,242,219,0.2)' : 'rgba(235,242,234,0.1)');
        r.text(label, x + cw / 2, py + ph / 2 + 0.5, 11.5, on ? SEA_GLASS : PAPER_WHITE, 'center', 700);
      }
    });
    g.globalAlpha = 1;
  }

  private drawHelp(ctx: SceneContext, sel: Card) {
    const { r } = ctx;
    const w = ctx.w;
    const h = ctx.h;
    drawScrim(r, w, h, 1);
    const pw = Math.min(w - 32, 470);
    const ph = Math.min(h - 24, 300);
    const px = (w - pw) / 2;
    const py = (h - ph) / 2;
    drawPlate(r, px, py, pw, ph, { radius: 20, accent: sel.color });

    if (this.shopOpen) {
      r.text(t('МАГАЗИН'), w / 2, py + 30, 16, sel.color, 'center', 800);
      drawInkUnderline(r, w / 2 - 34, py + 40, 68, this.t, sel.color, 0.7);
      const items: ['moveX' | 'press' | 'moveY', string][] = [
        ['moveX', t('выбрать')],
        ['press', t('купить · надеть')],
        ['moveY', t('держи вверх — назад')],
      ];
      items.forEach(([gk, label], i) => {
        const x = w / 2 + (i - 1) * Math.min(140, (pw - 30) / 3);
        r.roundRect(x - 42, py + ph / 2 - 52, 84, 84, 14, 'rgba(235,242,234,0.06)');
        drawGesture(r, gk, x, py + ph / 2 - 10, 62, sel.color, this.t + i);
        r.text(label, x, py + ph / 2 + 48, 11.5, PAPER_WHITE, 'center', 600);
      });
      return;
    }

    r.text(sel.title, w / 2, py + 28, 16, sel.color, 'center', 800);
    drawInkUnderline(r, w / 2 - 34, py + 38, 68, this.t, sel.color, 0.7);
    const help = helpFor(sel.id, duel.connected);
    if (help) {
      drawHelpRow(r, help, w / 2, py + ph * 0.44, this.t, Math.min(130, (pw - 30) / help.rows.length), 62);
    } else {
      r.text(MODE_LABEL[sel.mode], w / 2, py + ph * 0.36, 13, SEA_GLASS, 'center', 700);
      r.text(sel.prompt || '', w / 2, py + ph * 0.50, 13.5, PAPER_WHITE, 'center', 600);
    }

    if (sel.id === 'shoal') {
      r.text(t('Коснись карточки, чтобы начать'), w / 2, py + ph - 32, 12, '#9ec3d4', 'center', 600);
      return;
    }
    const row: ['moveX' | 'press' | 'moveY', string][] = this.items.length > 0
      ? [['moveX', t('листать')], ['press', t('играть')], ['moveY', t('держи вниз — магазин')]]
      : [['moveX', t('листать')], ['press', t('играть')]];
    const span = Math.min(150, (pw - 24) / row.length);
    row.forEach(([gk, label], i) => {
      const x = w / 2 + (i - (row.length - 1) / 2) * span;
      drawGesture(r, gk, x - 44, py + ph - 32, 28, '#9ec3d4', this.t + i);
      r.text(label, x - 24, py + ph - 31, 10.5, '#9ec3d4', 'left', 600);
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
    g.beginPath();
    g.moveTo(x + s, y);
    g.lineTo(x - s * 0.7, y - s * 0.55);
    g.lineTo(x - s * 0.35, y);
    g.lineTo(x - s * 0.7, y + s * 0.55);
    g.closePath();
    g.fill();
  } else if (it.slot === 'car') {
    r.roundRect(x - s * 0.95, y - s * 0.5, s * 1.9, s, s * 0.25, col);
    r.roundRect(x - s * 0.2, y - s * 0.36, s * 0.6, s * 0.72, s * 0.14, INK_BG);
  } else if (it.slot === 'ball') {
    const grad = g.createRadialGradient(x - s * 0.3, y - s * 0.3, s * 0.1, x, y, s * 0.8);
    grad.addColorStop(0, '#ffffff');
    grad.addColorStop(0.4, col);
    grad.addColorStop(1, 'rgba(0,0,0,0.55)');
    r.circle(x, y, s * 0.8, col);
    g.fillStyle = grad;
    g.beginPath();
    g.arc(x, y, s * 0.8, 0, TAU);
    g.fill();
  } else if (it.slot === 'weapon') {
    const k = (s * 4.2) / 150;
    g.save();
    g.translate(x - s * 1.0, y - s * 0.05);
    g.scale(k, k);
    drawGun(g, it.id, 0.4, false);
    g.restore();
  } else if (it.slot === 'lure') {
    r.ring(x, y, s * 1.05, col, 2);
    r.circle(x, y, s * 0.45, col);
    r.circle(x, y, s * 0.2, PAPER_WHITE);
  } else if (it.slot === 'boat') {
    g.fillStyle = PAPER_WHITE;
    g.beginPath();
    g.moveTo(x - s * 1.05, y + s * 0.25);
    g.lineTo(x + s * 1.05, y + s * 0.25);
    g.lineTo(x + s * 0.65, y + s * 0.72);
    g.lineTo(x - s * 0.65, y + s * 0.72);
    g.closePath();
    g.fill();
    g.fillStyle = col;
    g.beginPath();
    g.moveTo(x - s * 0.58, y + s * 0.22);
    g.lineTo(x, y - s * 0.92);
    g.lineTo(x + s * 0.58, y + s * 0.22);
    g.closePath();
    g.fill();
  } else {
    r.circle(x, y, s * 1.15, 'rgba(10, 24, 36, 0.75)');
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
// Иллюстрации картриджей. Рисуются в прямоугольнике w×h с центром в (0, 0).
// ---------------------------------------------------------------------------

function artSky(g: G, w: number, h: number, t: number, color: string) {
  // Рельеф каньона с топографическими контурами
  for (const side of [-1, 1]) {
    g.fillStyle = 'rgba(20, 52, 74, 0.92)';
    g.beginPath();
    g.moveTo(-w / 2, side * h * 0.6);
    for (let i = 0; i <= 14; i++) {
      const x = -w / 2 + (i / 14) * w;
      g.lineTo(x, side * (h * 0.30 + Math.sin(i * 0.85 + t * 1.4 + side) * h * 0.08));
    }
    g.lineTo(w / 2, side * h * 0.6);
    g.fill();

    g.strokeStyle = 'rgba(160, 242, 219, 0.25)';
    g.lineWidth = 1.2;
    g.beginPath();
    for (let i = 0; i <= 14; i++) {
      const x = -w / 2 + (i / 14) * w;
      const y = side * (h * 0.30 + Math.sin(i * 0.85 + t * 1.4 + side) * h * 0.08);
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
  }

  // Кольцо-ворота
  g.strokeStyle = APRICOT;
  g.lineWidth = 2.8;
  g.beginPath();
  g.ellipse(w * 0.22, Math.sin(t * 1.5) * 4, 6, h * 0.17, 0, 0, TAU);
  g.stroke();

  // Бумажный планёр + шлейф
  g.save();
  g.translate(-w * 0.14, Math.sin(t * 2) * h * 0.06);
  g.rotate(Math.cos(t * 2) * 0.1);
  g.fillStyle = color;
  g.globalAlpha *= 0.45;
  g.beginPath();
  g.moveTo(-14, -4);
  g.lineTo(-48, -1);
  g.lineTo(-14, 4);
  g.fill();
  g.globalAlpha /= 0.45;

  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.moveTo(26, 0);
  g.lineTo(-15, -12);
  g.lineTo(-7, 0);
  g.lineTo(-15, 12);
  g.closePath();
  g.fill();
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(26, 0);
  g.lineTo(-7, 0);
  g.lineTo(-15, 12);
  g.closePath();
  g.fill();
  g.restore();
}

function artRace(g: G, w: number, h: number, t: number, color: string) {
  // Полотно трассы с бордюром
  g.strokeStyle = 'rgba(255, 174, 115, 0.35)';
  g.lineWidth = h * 0.46;
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(-w * 0.6, h * 0.3);
  g.bezierCurveTo(-w * 0.1, h * 0.4, w * 0.05, -h * 0.5, w * 0.6, -h * 0.25);
  g.stroke();

  g.strokeStyle = '#192F40';
  g.lineWidth = h * 0.40;
  g.stroke();

  g.strokeStyle = 'rgba(235, 242, 234, 0.5)';
  g.lineWidth = 2;
  g.setLineDash([10, 12]);
  g.lineDashOffset = -t * 42;
  g.beginPath();
  g.moveTo(-w * 0.6, h * 0.3);
  g.bezierCurveTo(-w * 0.1, h * 0.4, w * 0.05, -h * 0.5, w * 0.6, -h * 0.25);
  g.stroke();
  g.setLineDash([]);
  g.lineCap = 'butt';

  // Болид
  g.save();
  g.translate(-w * 0.02, h * 0.02);
  g.rotate(-0.75 + Math.sin(t * 2.2) * 0.12);
  g.fillStyle = '#091822';
  g.fillRect(-16, -13.5, 9, 4.5);
  g.fillRect(-16, 9, 9, 4.5);
  g.fillRect(7, -13.5, 9, 4.5);
  g.fillRect(7, 9, 9, 4.5);
  g.fillStyle = color;
  g.beginPath();
  rr(g, -20, -10, 40, 20, 6);
  g.fill();
  g.fillStyle = INK_BG;
  g.beginPath();
  rr(g, -4, -7, 13, 14, 3);
  g.fill();
  g.fillStyle = PAPER_WHITE;
  g.fillRect(-20, -9, 3, 18);
  g.restore();
}

function artHunt(g: G, w: number, h: number, t: number, color: string) {
  // Дальние холмы
  g.fillStyle = 'rgba(26, 66, 74, 0.9)';
  g.beginPath();
  g.moveTo(-w / 2, h / 2);
  for (let i = 0; i <= 12; i++) {
    g.lineTo(-w / 2 + (i / 12) * w, h * 0.34 - Math.sin(i * 1.2) * h * 0.07);
  }
  g.lineTo(w / 2, h / 2);
  g.fill();

  const bx = Math.sin(t * 0.9) * w * 0.2;
  const by = -h * 0.08 + Math.cos(t * 1.4) * h * 0.06;
  const wing = Math.sin(t * 9);
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.ellipse(bx, by, 13, 6.5, 0, 0, TAU);
  g.fill();
  g.beginPath();
  g.moveTo(bx - 4, by);
  g.lineTo(bx - 15, by - 17 * wing);
  g.lineTo(bx + 6, by);
  g.fill();
  g.beginPath();
  g.arc(bx + 12, by - 3, 4.8, 0, TAU);
  g.fill();

  // Оптический прицел
  const cx = bx + 8 + Math.sin(t * 1.9) * 9;
  const cy = by + Math.cos(t * 2.3) * 7;
  g.strokeStyle = color;
  g.lineWidth = 2;
  g.beginPath();
  g.arc(cx, cy, 15, 0, TAU);
  g.stroke();
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * 9, cy + Math.sin(a) * 9);
    g.lineTo(cx + Math.cos(a) * 21, cy + Math.sin(a) * 21);
    g.stroke();
  }
}

function artRunes(g: G, _w: number, h: number, t: number, color: string) {
  const R = h * 0.37;
  g.strokeStyle = 'rgba(179, 136, 255, 0.28)';
  g.lineWidth = 1.5;
  g.beginPath();
  g.arc(0, 0, R * 1.15, 0, TAU);
  g.stroke();
  g.setLineDash([4, 7]);
  g.lineDashOffset = t * 12;
  g.beginPath();
  g.arc(0, 0, R * 0.9, 0, TAU);
  g.stroke();
  g.setLineDash([]);

  const prog = (t * 0.45) % 1.3;
  const pts = [[0, -R * 0.76], [R * 0.7, R * 0.54], [-R * 0.7, R * 0.54], [0, -R * 0.76]];
  const total = Math.min(1, prog) * 3;
  g.lineJoin = 'round';
  g.lineCap = 'round';

  // Внешний светящийся штрих и яркое ядро без shadowBlur
  for (const [lw, col] of [[7, 'rgba(179,136,255,0.28)'], [3.2, color], [1.4, PAPER_WHITE]] as const) {
    g.strokeStyle = col;
    g.lineWidth = lw;
    g.beginPath();
    g.moveTo(pts[0][0], pts[0][1]);
    for (let i = 0; i < 3; i++) {
      const f = clamp(total - i, 0, 1);
      if (f <= 0) break;
      g.lineTo(pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f);
    }
    g.stroke();
  }
  g.lineCap = 'butt';
}

function artMaze(g: G, _w: number, h: number, t: number, color: string) {
  const s = h * 0.2;
  const walls = [
    [-3, -2, 3, -2], [-3, 2, 3, 2], [-3, -2, -3, 2], [3, -2, 3, 1],
    [-2, -1, 0, -1], [-1, 0, -1, 2], [1, -2, 1, 0], [0, 1, 2, 1],
    [2, -1, 2, 0], [-2, 0, -2, 1],
  ];
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(10, 24, 36, 0.85)';
  g.lineWidth = 5;
  g.beginPath();
  for (const [a, b, c, d] of walls) { g.moveTo(a * s, b * s); g.lineTo(c * s, d * s); }
  g.stroke();

  g.strokeStyle = 'rgba(235, 242, 234, 0.78)';
  g.lineWidth = 2.4;
  g.beginPath();
  for (const [a, b, c, d] of walls) { g.moveTo(a * s, b * s); g.lineTo(c * s, d * s); }
  g.stroke();
  g.lineCap = 'butt';

  const bx = -2.5 * s + (Math.sin(t * 1.3) * 0.5 + 0.5) * s;
  const by = -1.5 * s + (Math.cos(t * 1.7) * 0.5 + 0.5) * s * 0.4;
  g.fillStyle = color;
  g.beginPath();
  g.arc(bx, by, s * 0.32, 0, TAU);
  g.fill();
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.arc(bx - s * 0.1, by - s * 0.1, s * 0.09, 0, TAU);
  g.fill();

  g.fillStyle = SEA_GLASS;
  g.beginPath();
  g.arc(2.5 * s, 1.5 * s, s * 0.24 * (1 + Math.sin(t * 4) * 0.12), 0, TAU);
  g.fill();
}

function artBlocks(g: G, w: number, h: number, t: number, color: string) {
  const cols = 6;
  const bw = w * 0.115;
  const bh = h * 0.115;
  const hues = [color, APRICOT, SEA_GLASS];
  for (let row = 0; row < 3; row++) {
    for (let c = 0; c < cols; c++) {
      if ((row * 7 + c * 3) % 8 === 0) continue;
      const bx = (c - cols / 2) * (bw + 4) + 2;
      const by = -h * 0.41 + row * (bh + 4);
      g.fillStyle = hues[row];
      g.beginPath();
      rr(g, bx, by, bw, bh, 3);
      g.fill();
      g.fillStyle = 'rgba(255,255,255,0.25)';
      g.fillRect(bx + 2, by + 1.5, bw - 4, 2);
    }
  }
  const px = Math.sin(t * 1.4) * w * 0.2;
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  rr(g, px - w * 0.12, h * 0.34, w * 0.24, 6.5, 3.2);
  g.fill();

  const k = (t * 0.8) % 2;
  const f = k < 1 ? k : 2 - k;
  const ballX = px * (1 - f) + w * 0.1 * f;
  const ballY = h * 0.3 - f * h * 0.38;
  g.fillStyle = 'rgba(255, 122, 184, 0.35)';
  g.beginPath();
  g.arc(ballX, ballY, 8, 0, TAU);
  g.fill();
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.arc(ballX, ballY, 4.5, 0, TAU);
  g.fill();
}

function artLander(g: G, w: number, h: number, t: number, color: string) {
  g.fillStyle = 'rgba(36, 85, 104, 0.9)';
  g.beginPath();
  g.moveTo(-w / 2, h / 2);
  const ys = [0.3, 0.2, 0.36, 0.36, 0.36, 0.16, 0.28, 0.1, 0.3];
  ys.forEach((y, i) => g.lineTo(-w / 2 + (i / (ys.length - 1)) * w, h * y));
  g.lineTo(w / 2, h / 2);
  g.fill();

  // Посадочная площадка
  g.fillStyle = SEA_GLASS;
  g.fillRect(-w * 0.26, h * 0.36 - 2, w * 0.26, 3.5);

  g.save();
  g.translate(-w * 0.12 + Math.sin(t) * 6, -h * 0.08 + Math.sin(t * 1.3) * h * 0.08);
  g.rotate(Math.sin(t * 1.1) * 0.14);
  g.fillStyle = APRICOT;
  g.beginPath();
  g.moveTo(-5, 9);
  g.lineTo(0, 18 + Math.sin(t * 30) * 4);
  g.lineTo(5, 9);
  g.fill();
  g.strokeStyle = color;
  g.lineWidth = 2.2;
  g.beginPath();
  g.moveTo(-7, 6);
  g.lineTo(-13, 14);
  g.moveTo(7, 6);
  g.lineTo(13, 14);
  g.stroke();
  g.fillStyle = color;
  g.beginPath();
  rr(g, -10, -9, 20, 17, 5);
  g.fill();
  g.fillStyle = INK_BG;
  g.beginPath();
  g.arc(0, -2, 4.5, 0, TAU);
  g.fill();
  g.restore();
}

/** Световой рой: косяк светящихся мальков вокруг приманки-пера и бухта-убежище. */
function artShoal(g: G, w: number, h: number, t: number, color: string) {
  // Убежище справа
  g.strokeStyle = 'rgba(160, 242, 219, 0.35)';
  g.lineWidth = 2;
  g.setLineDash([5, 5]);
  g.beginPath();
  g.arc(w * 0.28, -h * 0.04, h * 0.28, 0, TAU);
  g.stroke();
  g.setLineDash([]);

  // Приманка-огонёк
  const lx = -w * 0.04 + Math.cos(t * 1.2) * w * 0.08;
  const ly = Math.sin(t * 1.6) * h * 0.12;
  g.strokeStyle = 'rgba(160, 242, 219, 0.3)';
  g.lineWidth = 1.4;
  for (let r = 1; r <= 2; r++) {
    const rad = ((t * 18 + r * 12) % 28) + 6;
    g.beginPath();
    g.arc(lx, ly, rad, 0, TAU);
    g.stroke();
  }
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.arc(lx, ly, 4.5, 0, TAU);
  g.fill();

  // Косяк рыбок
  const fish = [
    [-0.28, -0.18, 0.2], [-0.22, 0.14, -0.3], [-0.14, -0.05, 0.05],
    [-0.32, 0.02, 0.1], [0.06, 0.2, -0.5],
  ];
  for (let i = 0; i < fish.length; i++) {
    const [fx0, fy0, ang0] = fish[i];
    const fx = fx0 * w + Math.sin(t * 1.5 + i) * 6;
    const fy = fy0 * h + Math.cos(t * 1.9 + i * 1.3) * 5;
    const ang = Math.atan2(ly - fy, lx - fx) * 0.65 + ang0 * 0.35;
    const wag = Math.sin(t * 9 + i * 1.7) * 3;
    g.save();
    g.translate(fx, fy);
    g.rotate(ang);
    g.fillStyle = i % 2 === 0 ? color : PAPER_WHITE;
    g.beginPath();
    g.ellipse(0, 0, 9, 3.8, 0, 0, TAU);
    g.fill();
    g.beginPath();
    g.moveTo(-7, 0);
    g.lineTo(-14, -4 + wag * 0.4);
    g.lineTo(-14, 4 + wag * 0.4);
    g.closePath();
    g.fill();
    g.restore();
  }
}

/** Эхолокатор: веер сонара и проявляющийся спиральный аммонит. */
function artEcho(g: G, w: number, h: number, t: number, color: string) {
  // Слои грунта
  g.strokeStyle = 'rgba(36, 85, 104, 0.55)';
  g.lineWidth = 1.2;
  for (let k = -1; k <= 1; k++) {
    g.beginPath();
    g.moveTo(-w * 0.48, h * (0.24 + k * 0.09));
    g.quadraticCurveTo(0, h * (0.16 + k * 0.09), w * 0.48, h * (0.26 + k * 0.09));
    g.stroke();
  }

  // Спираль окаменелости справа
  const fx = w * 0.14;
  const fy = -h * 0.03;
  g.save();
  g.translate(fx, fy);
  g.strokeStyle = APRICOT;
  g.lineWidth = 2.4;
  g.beginPath();
  for (let i = 0; i <= 36; i++) {
    const a = i * 0.34;
    const rad = 2.5 + i * 0.68;
    const px = Math.cos(a) * rad;
    const py = Math.sin(a) * rad;
    if (i === 0) g.moveTo(px, py);
    else g.lineTo(px, py);
  }
  g.stroke();
  g.restore();

  // Импульсы эхолота слева
  const sx = -w * 0.24;
  const sy = h * 0.06;
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.arc(sx, sy, 3.5, 0, TAU);
  g.fill();

  g.strokeStyle = color;
  for (let i = 0; i < 3; i++) {
    const prog = (t * 0.65 + i / 3) % 1;
    const rad = 10 + prog * w * 0.46;
    g.globalAlpha = (1 - prog) * 0.85;
    g.lineWidth = 2.2;
    g.beginPath();
    g.arc(sx, sy, rad, -0.55, 0.42);
    g.stroke();
  }
  g.globalAlpha = 1;
}

/** Кинцуги: фарфоровая чаша с ветвящейся золотой трещиной. */
function artInlay(g: G, w: number, h: number, t: number, color: string) {
  const R = Math.min(w * 0.34, h * 0.4);
  // Фарфоровый диск
  g.fillStyle = PALETTE.vellum;
  g.beginPath();
  g.arc(0, 0, R, 0, TAU);
  g.fill();
  g.strokeStyle = PETROL;
  g.lineWidth = 3;
  g.beginPath();
  g.arc(0, 0, R * 0.84, 0, TAU);
  g.stroke();

  // Тёмная трещина + золотой шов поверх
  const crack = [
    [-R * 0.68, -R * 0.25],
    [-R * 0.2, -R * 0.05],
    [R * 0.05, R * 0.16],
    [R * 0.56, R * 0.38],
  ];
  const branch = [[-R * 0.2, -R * 0.05], [R * 0.25, -R * 0.52]];

  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.strokeStyle = INK_BG;
  g.lineWidth = 4.2;
  g.beginPath();
  crack.forEach(([x, y], i) => (i === 0 ? g.moveTo(x, y) : g.lineTo(x, y)));
  g.moveTo(branch[0][0], branch[0][1]);
  g.lineTo(branch[1][0], branch[1][1]);
  g.stroke();

  const prog = (t * 0.55) % 1.25;
  const segs = Math.min(1, prog) * 3;
  g.strokeStyle = color;
  g.lineWidth = 3;
  g.beginPath();
  g.moveTo(crack[0][0], crack[0][1]);
  let tipX = crack[0][0];
  let tipY = crack[0][1];
  for (let i = 0; i < 3; i++) {
    const f = clamp(segs - i, 0, 1);
    if (f <= 0) break;
    tipX = crack[i][0] + (crack[i + 1][0] - crack[i][0]) * f;
    tipY = crack[i][1] + (crack[i + 1][1] - crack[i][1]) * f;
    g.lineTo(tipX, tipY);
  }
  g.stroke();
  g.fillStyle = '#ffffff';
  g.beginPath();
  g.arc(tipX, tipY, 3.2, 0, TAU);
  g.fill();
  g.lineCap = 'butt';
}

/** Бумажная регата: оригами-лодочка, буйки и штрихи ветра на воде. */
function artRegatta(g: G, w: number, h: number, t: number, color: string) {
  // Контурные волны воды
  g.strokeStyle = 'rgba(158, 216, 255, 0.25)';
  g.lineWidth = 1.4;
  for (let row = -1; row <= 1; row++) {
    g.beginPath();
    for (let i = 0; i <= 16; i++) {
      const x = -w * 0.48 + (i / 16) * w * 0.96;
      const y = row * h * 0.22 + Math.sin(i * 0.7 - t * 2.2 + row) * 4;
      if (i === 0) g.moveTo(x, y);
      else g.lineTo(x, y);
    }
    g.stroke();
  }

  // Буйки курса
  for (const [bx, by] of [[w * 0.24, -h * 0.16], [w * 0.3, h * 0.18]]) {
    g.strokeStyle = color;
    g.lineWidth = 2;
    g.beginPath();
    g.arc(bx, by, 7, 0, TAU);
    g.stroke();
    g.fillStyle = color;
    g.beginPath();
    g.arc(bx, by, 2.8, 0, TAU);
    g.fill();
  }

  // Попутные штрихи ветра
  g.strokeStyle = SEA_GLASS;
  g.lineWidth = 2;
  g.lineCap = 'round';
  const windShift = (t * 28) % 24;
  for (const wy of [-10, 4]) {
    g.beginPath();
    g.moveTo(-w * 0.38 + windShift * 0.4, wy);
    g.quadraticCurveTo(-w * 0.24 + windShift * 0.4, wy - 7, -w * 0.12 + windShift * 0.4, wy);
    g.stroke();
  }
  g.lineCap = 'butt';

  // Бумажный кораблик
  g.save();
  g.translate(-w * 0.02, Math.sin(t * 2.1) * 4);
  g.rotate(-0.12 + Math.cos(t * 1.8) * 0.06);
  g.fillStyle = PAPER_WHITE;
  g.beginPath();
  g.moveTo(-18, 4);
  g.lineTo(18, 4);
  g.lineTo(12, 13);
  g.lineTo(-12, 13);
  g.closePath();
  g.fill();
  g.beginPath();
  g.moveTo(-10, 4);
  g.lineTo(0, -16);
  g.lineTo(10, 4);
  g.closePath();
  g.fill();
  g.fillStyle = color;
  g.beginPath();
  g.moveTo(0, -16);
  g.lineTo(10, 4);
  g.lineTo(0, 4);
  g.closePath();
  g.fill();
  g.restore();
}
