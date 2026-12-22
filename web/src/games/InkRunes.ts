import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { Scene, SceneContext, owns } from '../core/Engine';
import { Shell } from '../core/Shell';
import { buildRuneRecognizer, buildRuneTemplates, Pt } from '../core/GestureRecognizer';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, damp, lerp, makeRng, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

type FoeType = 'imp' | 'knight' | 'bat' | 'golem' | 'frost' | 'shaman' | 'boss';

/** Стихия урона. У каждого врага своя слабость и своя неуязвимость. */
type Elem = 'fire' | 'ice' | 'elec' | 'air' | 'steam';
const ELEM: Record<Elem, { name: string; color: string; symbol: string }> = {
  fire:  { get name() { return t('огонь'); },  color: '#ff8a4a', symbol: '▲' },
  ice:   { get name() { return t('лёд'); },    color: '#8fe0ff', symbol: '✱' },
  elec:  { get name() { return t('молния'); }, color: '#d8c8ff', symbol: 'ϟ' },
  air:   { get name() { return t('вихрь'); },  color: '#b388ff', symbol: '◎' },
  steam: { get name() { return t('пар'); },    color: '#f2f6ff', symbol: '≋' },
};
/** Данные отрисовки: гостю не нужны скорость, маршрут или таймеры ИИ. */
interface FoeView extends Pt {
  id: number;
  px: number; py: number;
  tx: number; ty: number;
  r: number; hp: number; maxHp: number; type: FoeType;
  frozen: number; burn: number; wob: number; hurt: number;
  /** Оберег шамана и босса и оглушение после его сбития. */
  ward: Elem | null; stun: number;
}
interface Foe extends FoeView {
  speed: number; alive: boolean;
  /** Метка «уже задет этим заклинанием» — для цепной молнии. */
  mark: number;
  /** Номер точки маршрута, к которой идёт пеший враг; -1 — летит напрямик. */
  wp: number;
  /** Таймеры босса: призыв и огненный шар. */
  t1: number; t2: number;
  /** Чтобы «иммунитет» и «×2» не сыпались каждый кадр. */
  msgT: number;
}
interface BoltView extends Pt { id: number; px: number; py: number; tx: number; ty: number; }
interface Bolt { id: number; x: number; y: number; vx: number; vy: number; life: number; }
interface CursorView extends Pt { px: number; py: number; tx: number; ty: number; drawing: boolean; }

type Rune = 'fire' | 'ice' | 'shield' | 'chain' | 'vortex';
const RUNES: Rune[] = ['fire', 'ice', 'chain', 'vortex', 'shield'];

const RUNE_INFO: Record<Rune, { name: string; color: string; cost: number; cd: number }> = {
  fire:   { get name() { return t('ОГОНЬ'); },   color: '#ff8a4a', cost: 20, cd: 0.4 },
  ice:    { get name() { return t('ЛЁД'); },     color: '#8fe0ff', cost: 18, cd: 0.8 },
  chain:  { get name() { return t('МОЛНИЯ'); },  color: '#c8b6ff', cost: 24, cd: 1.0 },
  vortex: { get name() { return t('ВОРОНКА'); }, color: '#b388ff', cost: 34, cd: 5.0 },
  shield: { get name() { return t('ЩИТ'); },     color: '#7dd6ff', cost: 26, cd: 3.0 },
};

/**
 * Комбо: две разные руны подряд (в любом порядке, не дольше WINDOW секунд
 * между ними) дают третье, бесплатное заклинание. Открываются по волнам.
 */
type ComboId = 'steam' | 'ring' | 'shatter' | 'storm' | 'wall' | 'tornado';
interface Combo { id: ComboId; a: Rune; b: Rune; name: string; color: string; wave: number; }
const COMBOS: Combo[] = [
  { id: 'steam',   a: 'fire',   b: 'ice',    get name() { return t('ПАРОВОЙ ВЗРЫВ'); },   color: '#e8f4ff', wave: 2 },
  { id: 'ring',    a: 'fire',   b: 'shield', get name() { return t('ОГНЕННОЕ КОЛЬЦО'); }, color: '#ffb347', wave: 3 },
  { id: 'shatter', a: 'ice',    b: 'chain',  get name() { return t('ЛЕДЯНОЙ РАЗРЯД'); },  color: '#bfeaff', wave: 4 },
  { id: 'storm',   a: 'fire',   b: 'chain',  get name() { return t('ОГНЕННАЯ ГРОЗА'); },  color: PALETTE.gold, wave: 6 },
  { id: 'wall',    a: 'ice',    b: 'shield', get name() { return t('ЛЕДЯНАЯ СТЕНА'); },   color: '#9fdcff', wave: 7 },
  { id: 'tornado', a: 'fire',   b: 'vortex', get name() { return t('ОГНЕННЫЙ СМЕРЧ'); },  color: '#ff7a3c', wave: 8 },
];
const COMBO_WINDOW = 5;

/** Локация: сменяется каждые пять волн, после босса. */
const HALLS = [
  { get name() { return t('ПОДЗЕМЕЛЬЕ'); },    sky: ['#0a0718', '#171034', '#2a1640'], arch: '#0d0920', col: ['#1d1538', '#161030'], cap: ['#2a2050', '#201844'],
    floor: ['#1a1236', '#1e153c', '#221842', '#261b48', '#2b1f50'], wall: '#3a2e62', wallTop: '#5a4a8c', torch: '#ff9a3c' },
  { get name() { return t('ЛЕДЯНОЙ ГРОТ'); },  sky: ['#04101c', '#0c2a40', '#1a4a66'], arch: '#06141f', col: ['#16384e', '#102c40'], cap: ['#22506c', '#1a4058'],
    floor: ['#0e2a3c', '#123246', '#163a50', '#1a425a', '#1e4a64'], wall: '#2c6484', wallTop: '#7cc4e4', torch: '#8fe0ff' },
  { get name() { return t('ОГНЕННЫЙ ХРАМ'); }, sky: ['#160604', '#3a100a', '#6a2410'], arch: '#120403', col: ['#3a140e', '#2c0e0a'], cap: ['#541e14', '#421810'],
    floor: ['#2a0e0a', '#32120c', '#3a160e', '#421a10', '#4a1e12'], wall: '#6a2a1a', wallTop: '#c8603a', torch: PALETTE.gold },
] as const;

/** Тройное комбо лечения: щит, лёд и воронка подряд в любом порядке. */
const HEAL_RUNES: Rune[] = ['shield', 'ice', 'vortex'];
const HEAL_WAVE = 4;
const HEAL_WINDOW = 10;

/**
 * Бестиарий. weak — стихия, от которой урон вдвое; immune — та, что не берёт
 * вовсе. Огненного беса бесполезно жечь, голема — бить током, а рыцаря в
 * латах не утащить вихрем.
 */
const FOE: Record<FoeType, { r: number; pts: number; dmg: number; weak: Elem | null; immune: Elem | null }> = {
  imp:    { r: 14, pts: 60,   dmg: 7,  weak: 'ice',   immune: 'fire' },
  bat:    { r: 17, pts: 120,  dmg: 10, weak: 'air',   immune: null },
  knight: { r: 20, pts: 140,  dmg: 12, weak: 'elec',  immune: 'air' },
  golem:  { r: 28, pts: 260,  dmg: 22, weak: 'steam', immune: 'elec' },
  frost:  { r: 16, pts: 150,  dmg: 12, weak: 'fire',  immune: 'ice' },
  shaman: { r: 24, pts: 700,  dmg: 30, weak: null,    immune: null },
  boss:   { r: 44, pts: 2000, dmg: 60, weak: null,    immune: null },
};

/** Короткоживущий рисованный эффект заклинания. */
interface Fx { kind: 'ring' | 'bolt'; x: number; y: number; t: number; life: number; radius: number; color: string; pts: number[]; }

type Player = 1 | 2;
interface Spellbook {
  mana: number;
  cooldowns: Record<Rune, number>;
  /** Первая половина обычного комбо, со временем до истечения. */
  lastCast: { rune: Rune; t: number } | null;
  /** Последние личные руны для тройного комбо лечения. */
  history: { rune: Rune; t: number }[];
}
const newSpellbook = (): Spellbook => ({
  mana: 100, cooldowns: { fire: 0, ice: 0, shield: 0, chain: 0, vortex: 0 }, lastCast: null, history: [],
});

interface CoopRound {
  role: Player;
  seed: number;
  sent: number;
  lastSentAt: number;
  seenState: number;
  seenEvent: number;
  cursor: CursorView | null;
  partnerRune: Rune | null;
  pendingCast: { player: Player; rune: Rune; at: number } | null;
  coins: number;
  foes: FoeView[];
  foesBack: FoeView[];
  bolts: BoltView[];
  boltsBack: BoltView[];
}

const FUSION_WINDOW = 4;
const FUSIONS = {
  steam: { get name() { return t('⚡ КООП: ПАРОВОЙ СВЕРХВЗРЫВ!'); }, color: '#e8f4ff' },
  storm: { get name() { return t('⚡ КООП: ГРОЗОВОЙ ВИХРЬ!'); }, color: '#d8c8ff' },
  resonance: { get name() { return t('⚡ КООП: РЕЗОНАНС СТИХИЙ!'); }, color: PALETTE.gold },
} as const;
type Fusion = keyof typeof FUSIONS;

const FOE_TYPES: readonly FoeType[] = ['imp', 'knight', 'bat', 'golem', 'frost', 'shaman', 'boss'];
const WARDS: readonly Elem[] = ['fire', 'ice', 'elec', 'air', 'steam'];
// Ограничиваем только призыв босса в коопе, чтобы все враги влезали в каждый снимок (<1.5 КБ).
const COOP_FOE_LIMIT = 40;
const COOP_EASE_HALF = 0.035;
// [id, type, x, y, hp/1000, flags]: лёд, огонь, оглушение, вспышка | оберег | фаза анимации.
type FoePacket = [id: number, type: number, x: number, y: number, health: number, flags: number];
type BoltPacket = [id: number, x: number, y: number];
type FxPacket = [x: number, y: number, radius: number, life: number, color: string, ...points: number[]];
type VortexPacket = [x: number, y: number, time: number, fire: boolean];
const wirePos = (p: number, size: number) => Math.round(clamp(p / Math.max(1, size), 0, 1) * 1000) / 1000;
const inRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const count = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number => inRange(v, 0, max) && Number.isSafeInteger(v);
const isList = (v: unknown): v is unknown[] => Array.isArray(v);
const isRune = (v: unknown): v is Rune => RUNES.some(r => r === v);
const isVortexPacket = (v: unknown): v is VortexPacket => isList(v) && v.length === 4
  && inRange(v[0], 0, 1) && inRange(v[1], 0, 1) && inRange(v[2], 0, 30) && typeof v[3] === 'boolean';

/**
 * INK RUNES — «пишем» заклинания пером в воздухе.
 *
 * Управление:
 *   удерживай кнопку стилуса и веди перо — курсор оставляет чернильный след
 *   отпусти кнопку — след распознаётся как руна и кастуется заклинание
 *   без кнопки — курсор просто двигается
 *
 * Заклинание бьёт туда, где руна НАРИСОВАНА (в центр росчерка), а не туда,
 * где перо оказалось в конце: рисуй руну прямо поверх врагов.
 */
export class InkRunes implements Scene {
  name = 'runes';

  private rec = buildRuneRecognizer();
  /** Контуры рун для подсказки в HUD, приведённые к квадрату [-1;1]. */
  private glyphs: Record<Rune, Pt[]>;
  private rng = makeRng(77);

  private cursor = new PointerCursor();
  private drawing = false;
  private stroke: Pt[] = [];
  /** Последний росчерк догорает на экране — видно, что именно распозналось. */
  private ghost: Pt[] = [];
  private ghostT = 0;
  private ghostColor = '#8fd6ff';

  private bgCanvas: HTMLCanvasElement | null = null;
  private bgKey = '';
  private foes: Foe[] = [];
  private bolts: Bolt[] = [];
  private fx: Fx[] = [];
  private nextFoeId = 1;
  private nextBoltId = 1;
  private hp = 100;
  private maxHp = 100;
  private shield = 0;
  private score = 0;
  private wave = 0;
  private waveDelay = 1.5;
  private over = false;
  private overTimer = 0;
  private t = 0;
  private kills = 0;
  private stamp = 0;

  private message: { text: string; color: string; t: number } | null = null;
  private vortexTimer = 0;
  private vortexX = 0;
  private vortexY = 0;
  private vortexFire = false;
  /** Огненное кольцо вокруг ядра, сек. */
  private fireRing = 0;
  private unlocked: ComboId[] = [];
  private unlockFlash = 0;
  /** Очередь врагов волны: они выходят группами, а не всей толпой сразу. */
  private queue: { type: FoeType; x: number; at: number }[] = [];
  private waveClock = 0;
  private books = [newSpellbook(), newSpellbook()] as const;
  private coop: CoopRound | null = null;
  private healCd = 0;
  private coopFusionT = 0;
  private coopFusionName = '';

  /** Во сколько ширин экрана превращается единичная дельта пера. */
  private static readonly CURSOR_GAIN = 1.0;
  /** Ниже — «руна не распознана». Подобрано прогоном по зашумлённым росчеркам:
   *  верные руны набирают 0.75–0.95. */
  private static readonly MIN_SCORE = 0.72;

  private onEvent = (kind: string) => {
    if (this.over || this.ctxRef?.scene !== 'runes') return;
    if (this.shell.phase !== 'playing') return;
    if (kind === 'button_down' && !this.drawing) this.beginStroke();
  };
  private bound = false;
  private shell = new Shell('runes', () => this.restart(), () => this.revive());
  private ctxRef: SceneContext | null = null;

  constructor() {
    const t = buildRuneTemplates();
    const norm = (pts: Pt[]) => pts.map(p => ({ x: (p.x - 50) / 45, y: (p.y - 50) / 45 }));
    this.glyphs = {
      fire: norm(t.fire), ice: norm(t.ice), shield: norm(t.shield),
      chain: norm(t.chain), vortex: norm(t.vortex),
    };
  }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
    duel.on(this.onDuel);
  }

  exit() {
    duel.off(this.onDuel);
    this.coop = null;
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.coop = duel.connected ? {
      role: duel.isHost ? 1 : 2, seed: duel.seed, sent: 0, lastSentAt: -Infinity,
      seenState: 0, seenEvent: 0, cursor: null, partnerRune: null, pendingCast: null, coins: 0,
      foes: [], foesBack: [], bolts: [], boltsBack: [],
    } : null;
    this.nextFoeId = 1; this.nextBoltId = 1;
    this.coopFusionT = 0; this.coopFusionName = '';
    this.rng = makeRng(this.coop?.seed ?? ((Date.now() & 0xffff) | 3));

    this.cursor.reset(ctx.w / 2, ctx.h * 0.4);
    this.drawing = false; this.stroke.length = 0;
    this.ghost.length = 0; this.ghostT = 0;
    this.foes.length = 0; this.fx.length = 0; this.bolts.length = 0;
    this.maxHp = owns(ctx.save, 'runes_core') ? 130 : 100;
    this.hp = this.maxHp; this.shield = 0;
    this.score = 0; this.wave = 0; this.waveDelay = 1.0; this.kills = 0;
    this.over = false; this.overTimer = 0; this.message = null;
    this.vortexTimer = 0; this.vortexFire = false; this.fireRing = 0;
    this.unlocked = []; this.unlockFlash = 0;
    this.queue = []; this.waveClock = 0; this.healCd = 0;
    this.books = [newSpellbook(), newSpellbook()];

    if (!this.bound) { ctx.input.onEvent(this.onEvent); this.bound = true; }
    // Эти игры рисуются прямо в экранных координатах, поэтому камеру ставим
    // в центр вида — тогда camera() даёт тождественное преобразование и
    // при этом продолжает работать тряска.
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private core(ctx: SceneContext) { return { x: ctx.w / 2, y: this.coop ? ctx.h * 0.89 : ctx.h - 62 }; }

  private say(text: string, color: string, t = 1.3) { this.message = { text, color, t }; }

  private beginStroke() {
    this.drawing = true;
    this.stroke.length = 0;
    this.stroke.push({ x: this.cursor.x, y: this.cursor.y });
  }

  private endStroke(ctx: SceneContext) {
    this.drawing = false;
    const pts = this.stroke;
    // Росчерк остаётся на экране ещё полсекунды.
    this.ghost = pts.slice();
    this.ghostT = 0.5;
    this.ghostColor = '#8fd6ff';
    this.stroke = [];

    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    // Короткий тычок — не руна, а случайное нажатие: молча игнорируем.
    if (pts.length < 8 || len < 60) { this.ghostT = 0; return; }

    const match = this.rec.recognize(pts);
    if (!match || match.score < InkRunes.MIN_SCORE || !isRune(match.name)) {
      this.ghostColor = '#ff7070';
      this.say(t('руна не распознана'), '#ff8080');
      ctx.audio.fail();
      return;
    }
    let cx = 0, cy = 0;
    for (const p of pts) { cx += p.x; cy += p.y; }
    const x = cx / pts.length, y = cy / pts.length;
    if (this.coop?.role === 2) {
      this.sendCoopEvent({ k: 'cast', r: match.name, x: wirePos(x, ctx.w), y: wirePos(y, ctx.h) });
    } else {
      this.cast(ctx, match.name, x, y);
    }
  }

  private findCombo(a: Rune, b: Rune): Combo | null {
    for (const c of COMBOS) {
      if (!this.unlocked.includes(c.id)) continue;
      if ((c.a === a && c.b === b) || (c.a === b && c.b === a)) return c;
    }
    return null;
  }

  private cast(ctx: SceneContext, rune: Rune, x: number, y: number, player: Player = 1) {
    const book = this.books[player - 1];
    const info = RUNE_INFO[rune];
    const reason = book.cooldowns[rune] > 0 ? 'cd' : book.mana < info.cost ? 'mana' : null;
    if (reason) {
      if (player === 2) this.sendCoopEvent({ k: 'reject', r: rune, why: reason });
      else this.castBlocked(ctx, rune, reason);
      return;
    }
    book.mana -= info.cost;
    book.cooldowns[rune] = info.cd;
    const firstFx = this.fx.length;
    if (player === 1) {
      this.ghostColor = info.color;
      this.say(info.name, info.color);
      ctx.input.vibrate(35);
    } else if (this.coop) {
      this.coop.partnerRune = rune;
      ctx.r.popup(x, y - 20, t("СОЮЗНИК: {0}", { 0: (info.name) }), info.color, 14);
    }
    ctx.audio.cast();
    const { r } = ctx;

    switch (rune) {
      case 'fire': {
        // Огненный шар: урон по площади + горение
        this.blast(ctx, x, y, 140, 48, 'fire', (f) => { f.burn = 3; });
        r.burst(x, y, 46, 420, '#ff7a3c', 0.8);
        r.burst(x, y, 16, 200, '#ffe08a', 0.5);
        this.addFx('ring', x, y, 140, info.color, 0.4);
        r.addShake(10);
        r.flash('#ff9a5c', 0.18);
        ctx.audio.explode();
        break;
      }
      case 'ice': {
        // Ледяная волна: заморозка всех вокруг точки
        this.blast(ctx, x, y, 200, 12, 'ice', (f) => { f.frozen = 3; r.burst(f.x, f.y, 8, 120, '#9fe8ff', 0.5); }, true);
        this.addFx('ring', x, y, 200, info.color, 0.5);
        r.flash('#9fe8ff', 0.12);
        break;
      }
      case 'shield': {
        this.shield = Math.min(this.shield + 60, 100);
        const c = this.core(ctx);
        this.addFx('ring', c.x, c.y, 90, info.color, 0.5);
        r.flash('#7dd6ff', 0.15);
        break;
      }
      case 'chain': {
        if (!this.lightning(ctx, x, y, 6, 40, info.color)) this.say(t('молнии не в кого бить'), PALETTE.gold);
        break;
      }
      case 'vortex': {
        // Воронка: тянет всех к точке и наносит урон со временем
        this.vortexTimer = 2.6;
        this.vortexX = x;
        this.vortexY = y;
        this.vortexFire = false;
        break;
      }
    }

    // Вторая руна комбо? Тогда поверх неё срабатывает третье заклинание.
    const prev = book.lastCast;
    const combo = prev && prev.rune !== rune ? this.findCombo(prev.rune, rune) : null;
    if (combo) {
      book.lastCast = null;
      this.combo(ctx, combo, x, y, player);
    } else {
      book.lastCast = { rune, t: COMBO_WINDOW };
    }

    // Лечение: три нужные руны подряд. Сложно собрать в бою — зато чинит ядро.
    this.rememberRune(book, rune);
    const history = book.history;
    const healed = this.wave >= HEAL_WAVE && this.healCd <= 0 && history.length === 3
      && this.t - history[0].t < HEAL_WINDOW
      && HEAL_RUNES.every(h => history.some(entry => entry.rune === h));
    if (healed) {
      history.length = 0;
      this.healCd = 18;
      this.hp = Math.min(this.maxHp, this.hp + 35);
      const c = this.core(ctx);
      this.addFx('ring', c.x, c.y, 120, '#7dffb0', 0.8);
      r.burst(c.x, c.y, 40, 240, '#7dffb0', 0.9);
      r.flash('#7dffb0', 0.25);
      this.say(t('ИСЦЕЛЕНИЕ +35'), '#7dffb0', 2);
      ctx.audio.win();
    }

    if (this.coop?.role === 1) {
      // Передаём и реальные дуги молнии: гость не угадывает попадания по своим снимкам.
      const effects: FxPacket[] = [];
      for (let i = firstFx; i < this.fx.length; i++) {
        const f = this.fx[i];
        const packet: FxPacket = [wirePos(f.x, ctx.w), wirePos(f.y, ctx.h), f.radius, f.life, f.color];
        for (let j = 0; j < f.pts.length; j++) packet.push(wirePos(f.pts[j], j % 2 === 0 ? ctx.w : ctx.h));
        effects.push(packet);
      }
      this.sendCoopEvent({ k: 'cast', r: rune, p: player, x: wirePos(x, ctx.w), y: wirePos(y, ctx.h),
        co: combo ? COMBOS.indexOf(combo) : -1, hl: healed, fx: effects });
      this.fuse(ctx, this.coop, player, rune, x, y);
    }
  }

  private rememberRune(book: Spellbook, rune: Rune) {
    book.history.push({ rune, t: this.t });
    if (book.history.length > 3) book.history.shift();
  }

  private castBlocked(ctx: SceneContext, rune: Rune, why: 'cd' | 'mana' | 'wait') {
    const { name } = RUNE_INFO[rune];
    if (why === 'mana') {
      this.say(t("{0}: мало маны", { 0: (name) }), '#6b9cff');
      ctx.audio.fail();
    } else {
      this.say(why === 'cd' ? t("{0}: ещё заряжается", { 0: (name) }) : t('Ведущий не готов'), PALETTE.gold);
      ctx.audio.tick();
    }
  }

  private fuse(ctx: SceneContext, coop: CoopRound, player: Player, rune: Rune, x: number, y: number) {
    const prev = coop.pendingCast;
    if (!prev || prev.player === player || this.t - prev.at > FUSION_WINDOW) {
      coop.pendingCast = { player, rune, at: this.t };
      return;
    }
    // Обе руны израсходованы: одна и та же руна не запускает несколько слияний.
    coop.pendingCast = null;
    const pair = (a: Rune, b: Rune) => (prev.rune === a && rune === b) || (prev.rune === b && rune === a);
    const fusion = pair('fire', 'ice') ? 'steam' : pair('vortex', 'chain') ? 'storm' : 'resonance';
    for (const f of this.foes) {
      if (!f.alive || f.hp <= 0) continue;
      if (fusion === 'steam') {
        this.hurt(f, 65, 'steam', true);
        f.stun = Math.max(f.stun, 3);
      } else if (fusion === 'storm') this.hurt(f, 55, 'elec', true);
      else if (Math.hypot(f.x - x, f.y - y) <= 160) this.hurt(f, 35, 'fire', true);
    }
    this.score += 400;
    this.awardCoins(ctx, 2);
    this.showFusion(ctx, fusion, x, y);
    this.sendCoopEvent({ k: 'fusion', f: fusion, x: wirePos(x, ctx.w), y: wirePos(y, ctx.h) });
  }

  private showFusion(ctx: SceneContext, fusion: Fusion, x: number, y: number) {
    const { r, audio } = ctx;
    const { name, color } = FUSIONS[fusion];
    if (fusion === 'steam') {
      r.burst(x, y, 34, 380, color, 0.8, 450);
      r.addShake(12);
      audio.explode();
    } else if (fusion === 'storm') {
      r.burst(x, y, 30, 350, color, 0.7);
      r.addShake(10);
      audio.bounce(1.8);
    } else r.burst(x, y, 20, 240, color, 0.5);
    this.coopFusionT = 2;
    this.coopFusionName = name;
    r.popup(ctx.w / 2, ctx.h * 0.4, name, PALETTE.gold, 22);
  }

  private awardCoins(ctx: SceneContext, coins: number) {
    ctx.save.coins += coins;
    if (this.coop) this.coop.coins += coins;
  }

  private sendCoopEvent(event: Record<string, unknown>) {
    const coop = this.coop;
    if (coop && duel.connected && coop.seed === duel.seed) duel.sendEvent({ ...event, sd: coop.seed, n: ++coop.sent });
  }

  private sendCoopState(ctx: SceneContext) {
    const coop = this.coop;
    if (!coop || !duel.connected || coop.seed !== duel.seed) return;
    const minMs = coop.role === 1 ? 55 : 50;
    // Не собираем массивы боя на тех кадрах, которые всё равно отбросит Duel.
    if (performance.now() - coop.lastSentAt < minMs) return;
    const cursor = {
      cx: wirePos(this.cursor.x, ctx.w), cy: wirePos(this.cursor.y, ctx.h), dr: this.drawing && !this.over,
      sd: coop.seed, n: ++coop.sent,
    };
    if (coop.role === 2) {
      duel.sendState(cursor, 50);
    } else {
      const foes = this.foes.map((f): FoePacket => {
        const flags = (f.frozen > 0 ? 1 : 0) | (f.burn > 0 ? 2 : 0) | (f.stun > 0 ? 4 : 0) | (f.hurt > 0.03 ? 8 : 0)
          | ((f.ward ? WARDS.indexOf(f.ward) + 1 : 0) << 4) | (Math.floor(f.wob / TAU * 8) << 7);
        return [f.id, FOE_TYPES.indexOf(f.type), wirePos(f.x, ctx.w), wirePos(f.y, ctx.h),
          Math.round(clamp(f.hp / f.maxHp, 0, 1) * 1000), flags];
      });
      const book = this.books[1];
      duel.sendState({
        ...cursor, hp: Math.max(0, this.hp), mh: this.maxHp, sh: this.shield, wv: this.wave,
        kl: this.kills, sc: this.score, ov: this.over, foes,
        bolts: this.bolts.map((b): BoltPacket => [b.id, wirePos(b.x, ctx.w), wirePos(b.y, ctx.h)]),
        mp: Math.round(book.mana * 10) / 10, cd: RUNES.map(r => Math.ceil(book.cooldowns[r] * 20) / 20),
        cn: coop.coins, uc: this.unlocked.length, hc: Math.ceil(this.healCd * 10) / 10,
        fr: Math.max(0, Math.round(this.fireRing * 10) / 10),
        vr: this.vortexTimer > 0
          ? [wirePos(this.vortexX, ctx.w), wirePos(this.vortexY, ctx.h), Math.ceil(this.vortexTimer * 10) / 10, this.vortexFire]
          : null,
      }, 55);
    }
    coop.lastSentAt = performance.now();
  }

  private onDuel = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef, coop = this.coop;
    if (!ctx || !coop || !duel.connected || ctx.scene !== this.name || m.game !== this.name
        || coop.seed !== duel.seed || m.sd !== coop.seed || !count(m.n) || m.n === 0) return;
    if (m.t === 'state') {
      const { cx, cy, dr } = m;
      if (m.n <= coop.seenState || !inRange(cx, 0, 1) || !inRange(cy, 0, 1) || typeof dr !== 'boolean') return;
      if (coop.role === 2 && !this.applyCoopWorld(ctx, coop, m)) return;
      coop.seenState = m.n;
      if (coop.cursor) {
        coop.cursor.tx = cx;
        coop.cursor.ty = cy;
        coop.cursor.drawing = dr;
        if (this.shell.phase === 'countdown') {
          coop.cursor.x = cx; coop.cursor.y = cy;
          coop.cursor.px = cx; coop.cursor.py = cy;
        }
      } else {
        coop.cursor = { x: cx, y: cy, px: cx, py: cy, tx: cx, ty: cy, drawing: dr };
      }
      return;
    }
    // Снимки и события могут прийти в разном порядке и не вытесняют друг друга.
    if (m.t !== 'evt' || m.n <= coop.seenEvent) return;
    if (coop.role === 1) {
      const { r, x, y } = m;
      if (m.k !== 'cast' || m.p !== undefined || !isRune(r) || !inRange(x, 0, 1) || !inRange(y, 0, 1)) return;
      coop.seenEvent = m.n;
      if (this.over) return;
      if (this.shell.phase === 'playing') this.cast(ctx, r, x * ctx.w, y * ctx.h, 2);
      else this.sendCoopEvent({ k: 'reject', r, why: 'wait' });
    } else if (this.shell.phase !== 'over' && this.receiveCoopEvent(ctx, coop, m)) {
      coop.seenEvent = m.n;
    }
  };

  private applyCoopWorld(ctx: SceneContext, coop: CoopRound, m: Record<string, unknown>): boolean {
    const { hp, mh, sh, wv, kl, sc, ov, mp, cd, cn, uc, hc, fr, vr } = m;
    if (!inRange(mh, 1, 130) || !inRange(hp, 0, mh) || !inRange(sh, 0, 100) || !count(wv)
        || !count(kl) || !count(sc) || typeof ov !== 'boolean' || !inRange(mp, 0, 100)
        || !isList(cd) || cd.length !== RUNES.length || !count(cn) || cn < coop.coins
        || !count(uc, COMBOS.length) || !inRange(hc, 0, 18) || !inRange(fr, 0, 7)) return false;
    if (!cd.every((value, i): value is number => inRange(value, 0, RUNE_INFO[RUNES[i]].cd))) return false;
    if (vr !== null && !isVortexPacket(vr)) return false;
    if (!isList(m.foes) || m.foes.length > COOP_FOE_LIMIT || !isList(m.bolts) || m.bolts.length > 4) return false;

    for (const row of m.foes) {
      if (!isList(row) || row.length !== 6) return false;
      const [id, kind, x, y, health, flags] = row;
      if (!count(id) || id === 0 || !count(kind, FOE_TYPES.length - 1) || !inRange(x, 0, 1) || !inRange(y, 0, 1)
          || !count(health, 1000) || !count(flags, 1023)) return false;
      if (((flags >> 4) & 7) > WARDS.length) return false;
    }
    for (const row of m.bolts) {
      if (!isList(row) || row.length !== 3) return false;
      if (!count(row[0]) || row[0] === 0 || !inRange(row[1], 0, 1) || !inRange(row[2], 0, 1)) return false;
    }
    if (this.shell.phase === 'playing') {
      if (ov && !this.over) {
        const c = this.core(ctx);
        ctx.r.burst(c.x, c.y, 60, 420, PALETTE.gold, 1);
        ctx.audio.fail();
      } else if (hp < this.hp || sh < this.shield) {
        ctx.r.addShake(hp < this.hp ? 12 : 5);
        if (hp < this.hp) ctx.r.flash('#ff4040', 0.22);
      }
    }
    this.hp = hp; this.maxHp = mh; this.shield = sh;
    this.wave = wv; this.kills = kl; this.score = sc; this.over = ov;
    const snap = this.shell.phase === 'countdown';
    const nextFoes = coop.foesBack;
    nextFoes.length = 0;
    for (const row of m.foes as FoePacket[]) {
      const [id, kind, x, y, health, flags] = row;
      const type = FOE_TYPES[kind];
      const ward = (flags >> 4) & 7;
      let view: FoeView | null = null;
      for (let i = 0; i < coop.foes.length; i++) {
        if (coop.foes[i].id === id) { view = coop.foes[i]; break; }
      }
      if (view) {
        view.tx = x; view.ty = y;
        view.type = type; view.r = FOE[type].r;
        view.hp = health; view.maxHp = 1000;
        view.frozen = flags & 1; view.burn = flags & 2; view.stun = flags & 4;
        view.hurt = (flags & 8) ? 0.12 : 0;
        view.ward = WARDS[ward - 1] ?? null;
        view.wob = (flags >> 7) * TAU / 8;
        if (snap) { view.x = x; view.y = y; view.px = x; view.py = y; }
      } else {
        view = {
          id, x, y, px: x, py: y, tx: x, ty: y,
          type, r: FOE[type].r, hp: health, maxHp: 1000,
          frozen: flags & 1, burn: flags & 2, stun: flags & 4,
          hurt: (flags & 8) ? 0.12 : 0,
          ward: WARDS[ward - 1] ?? null,
          wob: (flags >> 7) * TAU / 8,
        };
      }
      nextFoes.push(view);
    }
    coop.foesBack = coop.foes;
    coop.foes = nextFoes;
    coop.foesBack.length = 0;

    const nextBolts = coop.boltsBack;
    nextBolts.length = 0;
    for (const row of m.bolts as BoltPacket[]) {
      const [id, x, y] = row;
      let view: BoltView | null = null;
      for (let i = 0; i < coop.bolts.length; i++) {
        if (coop.bolts[i].id === id) { view = coop.bolts[i]; break; }
      }
      if (view) {
        view.tx = x; view.ty = y;
        if (snap) { view.x = x; view.y = y; view.px = x; view.py = y; }
      } else {
        view = { id, x, y, px: x, py: y, tx: x, ty: y };
      }
      nextBolts.push(view);
    }
    coop.boltsBack = coop.bolts;
    coop.bolts = nextBolts;
    coop.boltsBack.length = 0;
    ctx.save.coins += cn - coop.coins;
    coop.coins = cn;
    if (uc !== this.unlocked.length) {
      this.unlocked = COMBOS.slice(0, uc).map(c => c.id);
      this.unlockFlash = 4;
      const unlocked = COMBOS[uc - 1];
      if (unlocked && this.shell.phase === 'playing') {
        this.say(t("НОВОЕ КОМБО · {0}", { 0: (unlocked.name) }), unlocked.color, 2.6);
        ctx.audio.win();
      }
    }
    const book = this.books[1];
    book.mana = mp;
    for (let i = 0; i < RUNES.length; i++) book.cooldowns[RUNES[i]] = cd[i];
    this.healCd = hc; this.fireRing = fr;
    if (vr === null) this.vortexTimer = 0;
    else {
      // В гостевой копии центр воронки хранится в долях экрана, как и враги.
      [this.vortexX, this.vortexY, this.vortexTimer, this.vortexFire] = vr;
    }
    return true;
  }

  private receiveCoopEvent(ctx: SceneContext, coop: CoopRound, m: Record<string, unknown>): boolean {
    const playing = this.shell.phase === 'playing';
    if (m.k === 'wave') {
      if (!count(m.wv) || m.wv < this.wave) return false;
      if (playing) this.showWave(m.wv);
      return true;
    }
    if (m.k === 'reject') {
      if (!isRune(m.r) || (m.why !== 'cd' && m.why !== 'mana' && m.why !== 'wait')) return false;
      if (playing && !this.over) this.castBlocked(ctx, m.r, m.why);
      return true;
    }
    const { x, y } = m;
    if (!inRange(x, 0, 1) || !inRange(y, 0, 1)) return false;
    const px = x * ctx.w, py = y * ctx.h;
    if (m.k === 'fusion') {
      if (m.f !== 'steam' && m.f !== 'storm' && m.f !== 'resonance') return false;
      if (playing) this.showFusion(ctx, m.f, px, py);
      return true;
    }
    const { r: rune, p, co, hl, fx } = m;
    if (m.k !== 'cast' || !isRune(rune) || (p !== 1 && p !== 2) || (co !== -1 && !count(co, COMBOS.length - 1))
        || typeof hl !== 'boolean' || !isList(fx) || fx.length > 10) return false;
    const effects: Fx[] = [];
    for (const row of fx) {
      if (!isList(row) || row.length < 5 || row.length > 21 || row.length % 2 !== 1) return false;
      const [fxX, fxY, radius, life, color] = row;
      if (!inRange(fxX, 0, 1) || !inRange(fxY, 0, 1) || !inRange(radius, 0, 300) || !inRange(life, 0.1, 1)
          || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) return false;
      const pts: number[] = [];
      for (let j = 5; j < row.length; j++) {
        const value = row[j];
        if (!inRange(value, 0, 1)) return false;
        pts.push(value * (j % 2 === 1 ? ctx.w : ctx.h));
      }
      effects.push({ kind: radius > 0 ? 'ring' : 'bolt', x: fxX * ctx.w, y: fxY * ctx.h,
        radius, t: life, life, color, pts });
    }

    const info = RUNE_INFO[rune], combo = co === -1 ? null : COMBOS[co];
    if (p === 1) coop.partnerRune = rune;
    else {
      const book = this.books[1];
      book.lastCast = combo ? null : { rune, t: COMBO_WINDOW };
      if (hl) book.history.length = 0;
      else this.rememberRune(book, rune);
    }
    if (!playing) return true;
    this.fx.push(...effects);
    if (p === 2) {
      this.ghostColor = info.color;
      ctx.input.vibrate(combo ? 60 : 35);
      this.say(info.name, info.color);
    } else ctx.r.popup(px, py - 20, t("СОЮЗНИК: {0}", { 0: (info.name) }), info.color, 14);
    const center = rune === 'shield' ? this.core(ctx) : { x: px, y: py };
    ctx.r.burst(center.x, center.y, rune === 'fire' ? 30 : 14, 220, info.color, 0.55);
    ctx.r.flash(combo?.color ?? info.color, 0.15);
    ctx.audio.cast();
    if (rune === 'fire') { ctx.r.addShake(10); ctx.audio.explode(); }
    if (rune === 'chain' && effects.length) ctx.audio.shot();
    if (combo) { this.say(t("КОМБО · {0}", { 0: (combo.name) }), combo.color, 1.8); ctx.audio.win(); }
    if (hl) { this.say(t('ИСЦЕЛЕНИЕ +35'), '#7dffb0', 2); ctx.audio.win(); }
    return true;
  }

  private showWave(wave: number) {
    if (wave <= 1) return;
    if (wave % 5 === 1) this.say(HALLS[this.hall(wave)].name, '#ffffff', 2.4);
    else this.say(wave % 5 === 0 ? t('АРХИДЕМОН') : t("ВОЛНА {0}", { 0: (wave) }), '#ffffff', 1.6);
  }

  /** Урон по площади с линейным спадом; each — добавка для каждого задетого. */
  private blast(_ctx: SceneContext, x: number, y: number, radius: number, dmg: number, elem: Elem,
                each?: (f: Foe) => void, flat = false, combo = false) {
    for (const f of this.foes) {
      if (!f.alive) continue;
      const d = Math.hypot(f.x - x, f.y - y);
      if (d > radius + f.r) continue;
      this.hurt(f, flat ? dmg : dmg * (1 - clamp(d / (radius * 1.6), 0, 0.7)), elem, combo);
      if (this.affects(f, elem)) each?.(f);
    }
  }

  /** Цепная молния от точки. Возвращает false, если бить некого. */
  private lightning(ctx: SceneContext, x: number, y: number, jumps: number, dmg: number, color: string, combo = false): boolean {
    const stamp = ++this.stamp;
    let sx = x, sy = y;
    let range = 420;
    const pts: number[] = [x, y];
    for (let jump = 0; jump < jumps; jump++) {
      let best: Foe | null = null;
      let bestD = range;
      for (const f of this.foes) {
        if (!f.alive || f.mark === stamp) continue;
        const d = Math.hypot(f.x - sx, f.y - sy);
        if (d < bestD) { bestD = d; best = f; }
      }
      if (!best) break;
      best.mark = stamp;
      this.hurt(best, Math.max(12, dmg - jump * 4), 'elec', combo);
      ctx.r.burst(best.x, best.y, 8, 160, '#e0d6ff', 0.3);
      pts.push(best.x, best.y);
      sx = best.x; sy = best.y;
      range = 260;
    }
    if (pts.length <= 2) return false;
    const b = this.addFx('bolt', x, y, 0, color, 0.28);
    b.pts = pts;
    ctx.r.addShake(7);
    ctx.audio.shot();
    return true;
  }

  private combo(ctx: SceneContext, c: Combo, x: number, y: number, player: Player) {
    const { r } = ctx;
    const core = this.core(ctx);
    this.say(t("КОМБО · {0}", { 0: (c.name) }), c.color, 1.8);
    this.score += 50;
    r.flash(c.color, 0.22);
    ctx.audio.win();
    if (player === 1) ctx.input.vibrate(60);
    switch (c.id) {
      case 'steam':
        // Огонь по льду — взрыв пара втрое шире огненного шара.
        this.blast(ctx, x, y, 250, 75, 'steam', (f) => { f.frozen = 0; }, false, true);
        this.addFx('ring', x, y, 250, '#ffffff', 0.6);
        for (let i = 0; i < 50; i++) {
          const a = this.rng() * TAU, sp = 80 + this.rng() * 320;
          r.spawn(x, y, Math.cos(a) * sp, Math.sin(a) * sp - 60, 1.1, 7, '#dfe9f5', { additive: false, drag: 1.8 });
        }
        r.addShake(16);
        break;
      case 'ring':
        // Кольцо огня держится вокруг ядра и жжёт всех, кто подошёл.
        this.fireRing = 7;
        // сам взмах кольца — комбо-удар огнём по всем, кто уже внутри
        this.blast(ctx, core.x, core.y, 170, 40, 'fire', (f) => { f.burn = 3; }, true, true);
        this.addFx('ring', core.x, core.y, 170, c.color, 0.6);
        break;
      case 'shatter': {
        // Замороженные раскалываются; если таких нет — бьёт обычной цепью.
        let n = 0;
        for (const f of this.foes) {
          if (!f.alive || f.frozen <= 0) continue;
          n++;
          f.frozen = 0;
          this.hurt(f, 95, 'ice', true);
          r.burst(f.x, f.y, 22, 300, '#cfefff', 0.6);
        }
        if (n === 0) this.lightning(ctx, x, y, 4, 34, c.color, true);
        else r.addShake(12);
        break;
      }
      case 'storm': {
        // Молнии с неба по восьми случайным врагам, каждый загорается.
        let n = 0;
        for (const f of this.foes) {
          if (!f.alive || n >= 8) continue;
          n++;
          this.hurt(f, 48, 'elec', true);
          if (this.affects(f, 'fire')) f.burn = 3;
          const b = this.addFx('bolt', f.x, 0, 0, c.color, 0.35);
          b.pts = [f.x + (this.rng() - 0.5) * 80, -20, f.x, f.y];
          r.burst(f.x, f.y, 10, 200, PALETTE.gold, 0.4);
        }
        r.addShake(14);
        ctx.audio.explode();
        break;
      }
      case 'wall':
        // Всё, что рядом с ядром, вмерзает и отлетает назад.
        for (const f of this.foes) {
          if (!f.alive) continue;
          const dx = f.x - core.x, dy = f.y - core.y;
          const d = Math.hypot(dx, dy) || 1;
          if (d > 300) continue;
          this.hurt(f, 20, 'ice', true);
          if (this.affects(f, 'ice')) f.frozen = 4.5;
          if (f.type !== 'boss') { f.x += (dx / d) * 70; f.y += (dy / d) * 70; }
          r.burst(f.x, f.y, 8, 120, '#9fe8ff', 0.5);
        }
        this.shield = Math.min(100, this.shield + 30);
        this.addFx('ring', core.x, core.y, 300, c.color, 0.7);
        break;
      case 'tornado':
        // Воронка загорается: держит дольше и жжёт вдвое сильнее.
        if (this.vortexTimer <= 0) { this.vortexX = x; this.vortexY = y; }
        this.vortexTimer = Math.max(this.vortexTimer, 0) + 2.4;
        this.vortexFire = true;
        this.blast(ctx, this.vortexX, this.vortexY, 300, 45, 'air', undefined, true, true);
        break;
    }
  }

  private addFx(kind: Fx['kind'], x: number, y: number, radius: number, color: string, life: number): Fx {
    const f: Fx = { kind, x, y, t: life, life, radius, color, pts: [] };
    this.fx.push(f);
    return f;
  }

  /**
   * Урон с учётом стихии. combo — удар пришёл от комбо-заклинания: только
   * такие пробивают оберег босса. silent — урон «по тикам» (горение, вихрь),
   * без надписей.
   */
  private hurt(f: Foe, dmg: number, elem: Elem, combo = false, silent = false) {
    const info = FOE[f.type];
    const r = this.ctxRef?.r;
    let mult = 1;
    if (info.immune === elem) mult = 0;
    else if (info.weak === elem) mult = 2;
    if (f.ward) {
      // Оберег: всё, кроме нужной стихии, почти не проходит. Боссу нужна
      // именно комбо-атака этой стихии, шаману хватит и простой руны.
      const breaks = f.ward === elem && (f.type !== 'boss' || combo);
      if (breaks) {
        mult = 3;
        f.stun = f.type === 'boss' ? 3.5 : 5;
        f.ward = null;
        r?.burst(f.x, f.y, 30, 320, ELEM[elem].color, 0.7);
        r?.popup(f.x, f.y - f.r - 26, t('ОБЕРЕГ СБИТ'), ELEM[elem].color, 16);
        this.ctxRef?.audio.explode();
      } else if (f.stun <= 0) mult *= f.type === 'boss' ? 0.35 : 0.15;
    }
    if (f.stun > 0) mult *= 1.5;
    if (!silent && f.msgT <= 0 && r) {
      if (mult === 0) { r.popup(f.x, f.y - f.r - 14, t('иммунитет'), '#9aa6c8', 11); f.msgT = 0.8; }
      else if (info.weak === elem) { r.popup(f.x, f.y - f.r - 14, '×2', ELEM[elem].color, 15); f.msgT = 0.5; }
      else if (f.ward && f.stun <= 0) { r.popup(f.x, f.y - f.r - 14, t("нужен {0}", { 0: (ELEM[f.ward].name) }), ELEM[f.ward].color, 11); f.msgT = 1; }
    }
    f.hp -= dmg * mult;
    if (mult > 0) f.hurt = silent ? Math.max(f.hurt, 0.04) : 0.15;
  }

  /** Можно ли поджечь/заморозить: неуязвимых к стихии её эффекты не берут. */
  private affects(f: Foe, elem: Elem) { return FOE[f.type].immune !== elem; }

  /** Какими стихиями сейчас может быть оберег: теми, что игроку доступны. */
  private wardPool(boss: boolean): Elem[] {
    if (!boss) return ['fire', 'ice', 'elec', 'air'];
    const pool: Elem[] = [];
    const add = (e: Elem) => { if (!pool.includes(e)) pool.push(e); };
    for (const c of COMBOS) {
      if (!this.unlocked.includes(c.id)) continue;
      if (c.id === 'steam') add('steam');
      if (c.id === 'ring') add('fire');
      if (c.id === 'shatter' || c.id === 'wall') add('ice');
      if (c.id === 'storm') add('elec');
      if (c.id === 'tornado') add('air');
    }
    return pool.length ? pool : ['steam'];
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    const playing = this.shell.update(ctx, dt);
    const role = this.coop?.role;
    if (!playing) {
      // Пауза посреди росчерка: бросаем его, иначе по возвращении
      // «дорисуется» мусор.
      if (this.drawing) { this.drawing = false; this.stroke.length = 0; }
      if (role === 2 && this.over && this.shell.phase !== 'over') this.finishRound(ctx, dt);
      if (role && this.shell.phase !== 'over') this.sendCoopState(ctx);
      return;
    }
    const { pen, r } = ctx;
    this.t += dt;

    if (this.over) {
      this.finishRound(ctx, dt);
      if (role) { this.easeCoop(dt); this.sendCoopState(ctx); }
      return;
    }

    // --- курсор ---------------------------------------------------------------
    //
    // Прямое перемещение: на сколько повернул перо — на столько уехал курсор.
    const d = ctx.input.consumeDelta();
    if (pen.hover && pen.hoverDistance < 0.5 && pen.source === 'native') {
      // Перо у экрана — ведём курсор прямо под кончик.
      this.cursor.follow(pen.hoverX * ctx.w, pen.hoverY * ctx.h, dt);
    } else {
      this.cursor.move(d.dx * ctx.w * InkRunes.CURSOR_GAIN, d.dy * ctx.h * InkRunes.CURSOR_GAIN, dt,
        10, 10, ctx.w - 10, ctx.h - 10);
    }
    const cx = this.cursor.x, cy = this.cursor.y;

    // Начало росчерка ловим событием (быстрые нажатия не теряются между
    // кадрами), конец — по состоянию кнопки.
    if (pen.button && !this.prevButton && !this.drawing) this.beginStroke();
    if (!pen.button && this.drawing) this.endStroke(ctx);
    this.prevButton = pen.button;

    if (this.drawing) {
      const last = this.stroke[this.stroke.length - 1];
      // Пропускаем точки ближе 3 px: дубли портят ресемплинг $1.
      if (!last || Math.hypot(cx - last.x, cy - last.y) > 3) {
        this.stroke.push({ x: cx, y: cy });
        if (this.rng() < 0.5) r.spawn(cx, cy, (this.rng() - 0.5) * 30, (this.rng() - 0.5) * 30, 0.5, 2.5, '#8fd6ff');
      }
      // Защита от бесконечного росчерка
      if (this.stroke.length > 420) this.endStroke(ctx);
    }
    if (this.ghostT > 0) this.ghostT -= dt;

    if (role === 2) this.tickBook(this.books[1], dt, null);
    else {
      this.tickBook(this.books[0], dt, owns(ctx.save, 'perk_mana') ? 12 : 9);
      if (role === 1) this.tickBook(this.books[1], dt, 9);
    }

    if (this.message) { this.message.t -= dt; if (this.message.t <= 0) this.message = null; }
    this.unlockFlash = Math.max(0, this.unlockFlash - dt);
    for (const f of this.fx) f.t -= dt;
    compact(this.fx, (f) => f.t > 0);

    if (this.coopFusionT > 0) this.coopFusionT -= dt;

    if (role !== 2) this.updateWorld(ctx, dt);
    if (role) { this.easeCoop(dt); this.sendCoopState(ctx); }
    r.camX = ctx.w / 2; r.camY = ctx.h / 2;
  }

  private easeCoop(dt: number) {
    const coop = this.coop;
    if (!coop) return;
    const c = coop.cursor;
    if (c) {
      c.px = c.x; c.py = c.y;
      c.x = damp(c.x, c.tx, COOP_EASE_HALF, dt);
      c.y = damp(c.y, c.ty, COOP_EASE_HALF, dt);
    }
    if (coop.role !== 2) return;
    for (const f of coop.foes) {
      f.px = f.x; f.py = f.y;
      f.x = damp(f.x, f.tx, COOP_EASE_HALF, dt);
      f.y = damp(f.y, f.ty, COOP_EASE_HALF, dt);
    }
    for (const b of coop.bolts) {
      b.px = b.x; b.py = b.y;
      b.x = damp(b.x, b.tx, COOP_EASE_HALF, dt);
      b.y = damp(b.y, b.ty, COOP_EASE_HALF, dt);
    }
  }

  private tickBook(book: Spellbook, dt: number, manaRate: number | null) {
    if (manaRate !== null) {
      for (const k of RUNES) book.cooldowns[k] = Math.max(0, book.cooldowns[k] - dt);
      book.mana = Math.min(100, book.mana + dt * manaRate);
    }
    if (book.lastCast) { book.lastCast.t -= dt; if (book.lastCast.t <= 0) book.lastCast = null; }
  }

  private finishRound(ctx: SceneContext, dt: number) {
    this.overTimer += dt;
    if (this.overTimer > 1.2) {
      this.shell.finish(ctx, {
        get title() { return t('ЯДРО ПАЛО'); },
        score: this.score,
        note: t("волна {0} · повержено {1}", { 0: (this.wave), 1: (this.kills) }),
      });
    }
  }

  /** В коопе бой тикает лишь у ведущего; гость управляет пером и рисует снимки. */
  private updateWorld(ctx: SceneContext, dt: number) {
    const { r, audio } = ctx;
    this.waveDelay -= dt;
    this.healCd = Math.max(0, this.healCd - dt);
    // группы волны выходят по расписанию
    this.waveClock += dt;
    while (this.queue.length && this.queue[0].at <= this.waveClock) {
      const q = this.queue.shift()!;
      this.addFoe(ctx, q.type, q.x, -40);
    }
    if (this.waveDelay <= 0 && this.foes.length === 0 && this.queue.length === 0) {
      this.wave++;
      this.spawnWave(ctx);
      this.waveDelay = 2.0;
      this.books[0].mana = Math.min(100, this.books[0].mana + 25);
      if (this.coop) this.books[1].mana = Math.min(100, this.books[1].mana + 25);
      if (this.wave > 1 && this.wave % 5 !== 1) this.score += 100;
      this.showWave(this.wave);
      if (this.coop) this.sendCoopEvent({ k: 'wave', wv: this.wave });
      // Новое комбо открывается вместе с волной.
      for (const c of COMBOS) {
        // «Знаток рун» из магазина открывает каждое комбо на две волны раньше.
        const at = Math.max(1, c.wave - (owns(ctx.save, 'runes_sage') ? 2 : 0));
        if (at <= this.wave && !this.unlocked.includes(c.id)) {
          this.unlocked.push(c.id);
          this.unlockFlash = 4;
          this.say(t("НОВОЕ КОМБО · {0}", { 0: (c.name) }), c.color, 2.6);
          audio.win();
        }
      }
    }

    const core = this.core(ctx);

    // --- воронка ---------------------------------------------------------------
    if (this.vortexTimer > 0) {
      this.vortexTimer -= dt;
      const dps = this.vortexFire ? 55 : 26;
      for (const f of this.foes) {
        if (!f.alive) continue;
        const dx = this.vortexX - f.x, dy = this.vortexY - f.y;
        const dist = Math.hypot(dx, dy) || 1;
        if (dist < 300) {
          // тяжёлых (рыцарь в латах, шаман под оберегом, босс) вихрь не утащит
          if (this.affects(f, 'air') && f.type !== 'boss' && !(f.ward && f.stun <= 0)) {
            const pull = Math.min(dist, 240 * dt);
            f.x += (dx / dist) * pull;
            f.y += (dy / dist) * pull;
          }
          this.hurt(f, dps * dt, 'air', false, true);
          if (this.vortexFire && this.affects(f, 'fire')) f.burn = Math.max(f.burn, 1);
        }
      }
      for (let i = 0; i < 3; i++) {
        const a = this.rng() * TAU;
        const rr = 40 + this.rng() * 240;
        r.spawn(this.vortexX + Math.cos(a) * rr, this.vortexY + Math.sin(a) * rr,
          -Math.cos(a) * 240 - Math.sin(a) * 120, -Math.sin(a) * 240 + Math.cos(a) * 120, 0.5, 3,
          this.vortexFire ? '#ff8a3c' : '#b388ff');
      }
    }

    // --- огненное кольцо ---------------------------------------------------------
    if (this.fireRing > 0) {
      this.fireRing -= dt;
      for (const f of this.foes) {
        if (!f.alive) continue;
        if (Math.hypot(f.x - core.x, f.y - core.y) < 170 + f.r) {
          this.hurt(f, 32 * dt, 'fire', false, true);
          if (this.affects(f, 'fire')) f.burn = Math.max(f.burn, 0.6);
        }
      }
      const a = this.rng() * TAU;
      r.spawn(core.x + Math.cos(a) * 170, core.y + Math.sin(a) * 170 * 0.6, 0, -90, 0.5, 4, '#ff9a3c');
    }

    // --- огненные шары босса --------------------------------------------------------
    for (const b of this.bolts) {
      b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
      r.spawn(b.x, b.y, (this.rng() - 0.5) * 30, (this.rng() - 0.5) * 30, 0.35, 4, '#ff7a3c');
      if (Math.hypot(b.x - core.x, b.y - core.y) < 34) {
        b.life = 0;
        this.hitCore(ctx, 14, b.x, b.y);
      }
    }
    compact(this.bolts, (b) => b.life > 0);

    // --- враги ------------------------------------------------------------------
    for (const f of this.foes) {
      if (!f.alive) continue;
      f.hurt = Math.max(0, f.hurt - dt);
      f.msgT = Math.max(0, f.msgT - dt);
      if (f.stun > 0) {
        f.stun -= dt;
        // оглушение прошло — оберег возвращается, уже другой стихии
        if (f.stun <= 0 && (f.type === 'boss' || f.type === 'shaman')) {
          const pool = this.wardPool(f.type === 'boss');
          f.ward = pool[Math.floor(this.rng() * pool.length)];
        }
      }

      if (f.burn > 0) {
        f.burn -= dt; this.hurt(f, 14 * dt, 'fire', false, true);
        if (this.rng() < 0.4) r.spawn(f.x + (this.rng() - 0.5) * f.r, f.y, (this.rng() - 0.5) * 40, -70, 0.4, 3, '#ff9a4a');
      }
      const boss = f.type === 'boss';
      // Босса лёд только притормаживает.
      const slow = f.stun > 0 ? 0 : f.frozen > 0 ? (boss ? 0.55 : 0.2) : 1;
      if (f.frozen > 0) f.frozen -= dt;
      // В воронке враг к ядру не идёт — она его держит.
      const held = !boss && this.affects(f, 'air') && !(f.ward && f.stun <= 0)
        && this.vortexTimer > 0 && Math.hypot(this.vortexX - f.x, this.vortexY - f.y) < 300;

      const dx = core.x - f.x, dy = core.y - f.y;
      const dist = Math.hypot(dx, dy) || 1;

      if (boss) {
        // Архидемон подходит на дистанцию и осаждает ядро: призывает бесов
        // и мечет огненные шары. Чем меньше у него здоровья, тем чаще.
        const rage = 1 + (1 - f.hp / f.maxHp);
        if (dist > 210) { f.x += (dx / dist) * f.speed * slow * dt; f.y += (dy / dist) * f.speed * slow * dt; }
        else f.x += Math.sin(this.t * 0.7) * 30 * slow * dt;
        f.t1 -= dt * rage * slow; f.t2 -= dt * rage * slow;
        if (f.t1 <= 0) {
          f.t1 = 4.2;
          if (!this.coop || this.foes.length + 2 <= COOP_FOE_LIMIT) {
            for (const s of [-1, 1]) this.addFoe(ctx, 'imp', f.x + s * 50, f.y + 10);
            r.burst(f.x, f.y, 16, 200, '#ff5a6b', 0.5);
          }
        }
        if (f.t2 <= 0) {
          f.t2 = 5;
          const sp = 190;
          this.bolts.push({ id: this.nextBoltId++, x: f.x, y: f.y + 10, vx: (dx / dist) * sp, vy: (dy / dist) * sp, life: 4 });
          audio.shot();
        }
      } else if (!held) {
        // Пешие идут по коридорам лабиринта от точки к точке; летуны — напрямик.
        const path = this.path(ctx);
        let tx = core.x, ty = core.y;
        if (f.wp >= 0 && f.wp < path.length) {
          tx = path[f.wp].x; ty = path[f.wp].y;
          if (Math.hypot(tx - f.x, ty - f.y) < 12) f.wp++;
        }
        const mx = tx - f.x, my = ty - f.y;
        const md = Math.hypot(mx, my) || 1;
        f.x += (mx / md) * f.speed * slow * dt;
        f.y += (my / md) * f.speed * slow * dt;
        if (f.type === 'bat') f.x += Math.sin(this.t * 3 + f.wob) * 70 * slow * dt;
        if (f.type === 'shaman' && slow > 0) {
          // шаман лечит свиту вокруг себя — его стоит выбить первым
          for (const o of this.foes) {
            if (o === f || !o.alive || o.hp >= o.maxHp) continue;
            if (Math.hypot(o.x - f.x, o.y - f.y) < 150) o.hp = Math.min(o.maxHp, o.hp + 9 * dt);
          }
        }
      }

      if (f.hp <= 0) {
        f.alive = false;
        this.kills++;
        const gain = FOE[f.type].pts;
        this.score += gain;
        r.popup(f.x, f.y - f.r - 6, `+${gain}`, boss ? PALETTE.gold : '#ffb86b', boss ? 22 : 15);
        this.awardCoins(ctx, boss ? 8 : 1);
        r.burst(f.x, f.y, boss ? 70 : 18, boss ? 460 : 260, '#ffb86b', boss ? 1.1 : 0.6);
        if (boss) {
          r.addShake(22); r.flash(PALETTE.gold, 0.3); audio.explode();
          this.books[0].mana = 100;
          if (this.coop) this.books[1].mana = 100;
        } else audio.hit();
        continue;
      }

      if (!boss && dist < 40 + f.r * 0.5) {
        f.alive = false;
        this.hitCore(ctx, FOE[f.type].dmg, f.x, f.y);
      }
    }
    compact(this.foes, (f) => f.alive);
  }

  private hitCore(ctx: SceneContext, dmg: number, x: number, y: number) {
    const { r, audio } = ctx;
    const core = this.core(ctx);
    const absorbed = Math.min(this.shield, dmg);
    this.shield -= absorbed;
    this.hp -= dmg - absorbed;
    r.burst(x, y, 14, 220, absorbed >= dmg ? '#7dd6ff' : '#ff6060', 0.5);
    r.addShake(absorbed >= dmg ? 5 : 12);
    if (absorbed < dmg) r.flash('#ff4040', 0.22);
    audio.explode();
    ctx.input.vibrate(60);
    if (this.hp <= 0 && !this.over) {
      this.hp = 0; this.over = true; audio.fail();
      r.burst(core.x, core.y, 60, 420, PALETTE.gold, 1);
    }
  }

  private prevButton = false;

  /** Возрождение: ядро с половиной здоровья, враги у самого ядра отброшены. */
  private revive() {
    const ctx = this.ctxRef;
    if (!ctx || duel.connected) return;
    this.over = false; this.overTimer = 0;
    this.hp = Math.round(this.maxHp * 0.5);
    this.shield = 60; this.books[0].mana = 100;
    const core = this.core(ctx);
    for (const f of this.foes) {
      const dx = f.x - core.x, dy = f.y - core.y;
      const d = Math.hypot(dx, dy) || 1;
      if (d < 260 && f.type !== 'boss') { f.x += (dx / d) * (260 - d); f.y += (dy / d) * (260 - d); f.frozen = 2; }
    }
    this.bolts.length = 0;
    this.drawing = false; this.stroke.length = 0;
  }

  private addFoe(ctx: SceneContext, type: FoeType, x: number, y: number) {
    const w = this.wave;
    const hp = type === 'golem' ? 140 + w * 12
             : type === 'imp' ? 24 + w
             : type === 'bat' ? 40 + w * 4
             : type === 'boss' ? 520 + w * 70
             : type === 'shaman' ? 240 + w * 28
             : type === 'frost' ? 46 + w * 5
             : 50 + w * 5;
    const sx = clamp(x, 24, ctx.w - 24);
    this.foes.push({
      id: this.nextFoeId++,
      x: sx, y, px: sx, py: y, tx: sx, ty: y,
      r: FOE[type].r, hp, maxHp: hp,
      speed: type === 'imp' ? 46 + w * 1.6
           : type === 'golem' ? 22 + w * 0.4
           : type === 'boss' ? 16
           : type === 'shaman' ? 20
           : type === 'bat' ? 36 + w * 1.1
           : 34 + w * 1.1,
      type, frozen: 0, burn: 0, alive: true, wob: this.rng() * TAU, hurt: 0, mark: 0, t1: 3, t2: 4.5,
      ward: null, stun: 0, msgT: 0,
      wp: type === 'knight' || type === 'golem' || type === 'shaman' ? 0 : -1,
    });
    if (type === 'boss' || type === 'shaman') {
      const pool = this.wardPool(type === 'boss');
      this.foes[this.foes.length - 1].ward = pool[Math.floor(this.rng() * pool.length)];
    }
  }

  /** Номер локации: каждые пять волн — следующая. */
  private hall(wave = this.wave) { return Math.floor(Math.max(0, wave - 1) / 5) % HALLS.length; }

  /** Зеркалим лабиринт в нечётных локациях — вход с другой стороны. */
  private mirror() { return this.hall() % 2 === 1; }

  /** Маршрут пеших врагов: змейка между двумя стенами. */
  private pathBuf: { x: number; y: number }[] = [];
  private path(ctx: SceneContext) {
    const w = ctx.w, h = ctx.h, m = this.mirror();
    const X = (u: number) => (m ? 1 - u : u) * w;
    const pts: [number, number][] = [[0.14, 0.2], [0.86, 0.2], [0.86, 0.475], [0.26, 0.475], [0.26, 0.73]];
    const buf = this.pathBuf;
    for (let i = 0; i < pts.length; i++) {
      if (!buf[i]) buf[i] = { x: 0, y: 0 };
      buf[i].x = X(pts[i][0]); buf[i].y = pts[i][1] * h;
    }
    buf.length = pts.length;
    return buf;
  }

  /** Стены лабиринта: отрезки [x0, x1, y] в долях экрана. */
  private wallsOf(): [number, number, number][] {
    const m = this.mirror();
    const f = (a: number, b: number, y: number): [number, number, number] => m ? [1 - b, 1 - a, y] : [a, b, y];
    return [f(0, 0.74, 0.335), f(0.38, 1, 0.605)];
  }

  private spawnWave(ctx: SceneContext) {
    this.queue = [];
    this.waveClock = 0;
    const entry = (this.mirror() ? 0.86 : 0.14) * ctx.w;
    if (this.wave % 5 === 0) {
      // Каждая пятая волна — Архидемон со свитой.
      this.addFoe(ctx, 'boss', ctx.w / 2, -70);
      for (let i = 0; i < 4; i++) this.queue.push({ type: 'imp', x: ctx.w * (0.15 + i * 0.23), at: 1 + i * 1.5 });
      return;
    }
    // За две волны до босса приходит шаман с оберегом.
    if (this.wave % 5 === 3) this.queue.push({ type: 'shaman', x: entry, at: 6 });
    const n = Math.min(3 + Math.floor(this.wave * 1.3), 14);
    // Группы по три-четыре врага с передышкой между ними.
    const groupSize = 3 + (this.wave > 4 ? 1 : 0);
    for (let i = 0; i < n; i++) {
      const roll = this.rng();
      const type: FoeType =
        this.wave > 3 && roll < 0.16 ? 'golem'
        : roll < 0.4 ? 'imp'
        : roll < 0.6 ? 'bat'
        : this.wave > 1 && roll < 0.78 ? 'frost'
        : 'knight';
      const walker = type === 'knight' || type === 'golem';
      const group = Math.floor(i / groupSize);
      this.queue.push({
        type,
        // пешие входят в лабиринт через ворота, летуны — откуда угодно сверху
        x: walker ? entry + (this.rng() - 0.5) * 40 : ctx.w * (0.12 + this.rng() * 0.76),
        at: group * 5.5 + (i % groupSize) * 0.9,
      });
    }
    this.queue.sort((a, b) => a.at - b.at);
  }

  // ===========================================================================
  // Отрисовка
  // ===========================================================================

  private ensureBg(ctx: SceneContext, hallIdx: number) {
    const w = ctx.w, h = ctx.h, dpr = ctx.r.dpr;
    const mir = this.mirror() ? 1 : 0;
    const key = `${w}x${h}x${dpr.toFixed(2)}x${hallIdx}x${mir}x${this.coop ? 1 : 0}`;
    if (this.bgCanvas && this.bgKey === key) return;
    if (!this.bgCanvas) this.bgCanvas = document.createElement('canvas');
    this.bgCanvas.width = Math.max(1, Math.round(w * dpr));
    this.bgCanvas.height = Math.max(1, Math.round(h * dpr));
    this.bgKey = key;
    const g = this.bgCanvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    const hall = HALLS[hallIdx];
    const core = this.core(ctx);

    // Небо / свод скрипториума
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, hall.sky[0]);
    grad.addColorStop(0.55, hall.sky[1]);
    grad.addColorStop(1, hall.sky[2]);
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);

    // Тонкая гравировка оптической сетки скрипториума
    g.strokeStyle = 'rgba(160, 242, 219, 0.045)';
    g.lineWidth = 1;
    g.beginPath();
    const step = 48;
    for (let x = (w % step) * 0.5; x < w; x += step) {
      g.moveTo(x, 0); g.lineTo(x, h);
    }
    for (let y = (h % step) * 0.5; y < h; y += step) {
      g.moveTo(0, y); g.lineTo(w, y);
    }
    g.stroke();

    // Арка в глубине с резным контуром
    g.fillStyle = hall.arch;
    g.beginPath();
    g.moveTo(0, 0); g.lineTo(w, 0); g.lineTo(w, h * 0.2);
    g.quadraticCurveTo(w / 2, -h * 0.12, 0, h * 0.2);
    g.fill();
    g.strokeStyle = 'rgba(235, 242, 234, 0.08)';
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(0, h * 0.2);
    g.quadraticCurveTo(w / 2, -h * 0.12, w, h * 0.2);
    g.stroke();

    // Колонны и кронштейны факелов
    for (const side of [-1, 1]) {
      for (let k = 0; k < 2; k++) {
        const px = w / 2 + side * (w * 0.47 - k * w * 0.11);
        const top = h * (0.02 + k * 0.05), bot = h * (0.74 - k * 0.2), pw = 22 - k * 7;
        g.fillStyle = hall.col[k];
        g.fillRect(px - pw / 2, top, pw, bot - top);
        // Каннелюры
        g.fillStyle = 'rgba(0,0,0,0.22)';
        g.fillRect(px - pw * 0.22, top + 7, 1.5, bot - top - 15);
        g.fillRect(px + pw * 0.18, top + 7, 1.5, bot - top - 15);
        g.fillStyle = hall.cap[k];
        g.fillRect(px - pw / 2 - 4, bot - 8, pw + 8, 8);
        g.fillRect(px - pw / 2 - 4, top, pw + 8, 7);
        g.fillStyle = 'rgba(235,242,234,0.12)';
        g.fillRect(px - pw / 2 - 4, top, pw + 8, 1.5);
        const fy = top + (bot - top) * 0.42;
        g.fillStyle = '#3a2a1a';
        g.fillRect(px - 2.5, fy + 5, 5, 11);
      }
    }

    // Пол: каменные кольца, радиальные швы и гравированная астролябия
    g.save();
    g.translate(core.x, core.y);
    g.scale(1, 0.42);
    for (const [rad, fill] of [[620, hall.floor[0]], [470, hall.floor[1]], [330, hall.floor[2]], [210, hall.floor[3]], [120, hall.floor[4]]] as const) {
      g.fillStyle = fill;
      g.beginPath(); g.arc(0, 0, rad, 0, TAU); g.fill();
    }
    g.strokeStyle = 'rgba(8,5,20,0.55)';
    g.lineWidth = 3;
    for (const rad of [120, 210, 330, 470]) { g.beginPath(); g.arc(0, 0, rad, 0, TAU); g.stroke(); }
    g.beginPath();
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * TAU + 0.1;
      g.moveTo(Math.cos(a) * 120, Math.sin(a) * 120);
      g.lineTo(Math.cos(a) * 620, Math.sin(a) * 620);
    }
    g.stroke();
    // Гравированные деления на внешнем кольце
    g.strokeStyle = 'rgba(235, 242, 234, 0.1)';
    g.lineWidth = 1.5;
    g.beginPath();
    g.arc(0, 0, 250, 0, TAU);
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * TAU;
      const r0 = k % 2 === 0 ? 238 : 244;
      g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0);
      g.lineTo(Math.cos(a) * 254, Math.sin(a) * 254);
    }
    g.stroke();
    g.restore();

    // Стены лабиринта (резные каменные уступы)
    for (const [a, b, y] of this.wallsOf()) {
      const x0 = a * w, x1 = b * w, wy = y * h;
      g.fillStyle = 'rgba(0,0,0,0.38)';
      g.fillRect(x0, wy + 6, x1 - x0, 12);
      g.fillStyle = hall.wall;
      g.fillRect(x0, wy - 9, x1 - x0, 18);
      g.fillStyle = hall.wallTop;
      g.fillRect(x0, wy - 9, x1 - x0, 5);
      g.fillStyle = 'rgba(235,242,234,0.18)';
      g.fillRect(x0, wy - 9, x1 - x0, 1.5);
      g.fillStyle = 'rgba(0,0,0,0.28)';
      for (let x = x0 + 24; x < x1 - 6; x += 34) g.fillRect(x, wy - 4, 2, 13);
    }
    // Ворота входа пеших
    {
      const ex = (mir ? 0.86 : 0.14) * w;
      g.fillStyle = hall.wall;
      g.fillRect(ex - 34, 0, 8, h * 0.1); g.fillRect(ex + 26, 0, 8, h * 0.1);
      g.fillStyle = hall.wallTop;
      g.fillRect(ex - 38, h * 0.1 - 4, 16, 5); g.fillRect(ex + 22, h * 0.1 - 4, 16, 5);
    }
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const coop = this.coop, guest = coop?.role === 2;
    const a = clamp(alpha, 0, 1);
    const hallIdx = this.hall();
    const hall = HALLS[hallIdx];
    this.ensureBg(ctx, hallIdx);

    r.camera();
    const core = this.core(ctx);
    if (this.bgCanvas) g.drawImage(this.bgCanvas, 0, 0, w, h);

    // Живые факелы на колоннах
    for (const side of [-1, 1]) {
      for (let k = 0; k < 2; k++) {
        const px = w / 2 + side * (w * 0.47 - k * w * 0.11);
        const top = h * (0.02 + k * 0.05), bot = h * (0.74 - k * 0.2);
        const fy = top + (bot - top) * 0.42;
        const fl = 1 + Math.sin(this.t * 11 + k * 3 + side) * 0.18;
        r.glow(px, fy, (56 - k * 18) * fl, hall.torch, 0.48);
        g.fillStyle = hall.torch;
        g.beginPath(); g.moveTo(px - 4, fy + 5); g.quadraticCurveTo(px, fy - 14 * fl, px + 4, fy + 5); g.fill();
      }
    }

    // Вращающийся рунный круг вокруг ядра
    g.save();
    g.translate(core.x, core.y);
    g.scale(1, 0.42);
    g.rotate(this.t * 0.08);
    g.setLineDash([14, 22]);
    g.strokeStyle = 'rgba(179,136,255,0.45)';
    g.lineWidth = 2.5;
    g.beginPath(); g.arc(0, 0, 165, 0, TAU); g.stroke();
    g.setLineDash([]);
    g.restore();
    // огненное кольцо
    if (this.fireRing > 0) {
      const k = clamp(this.fireRing, 0, 1);
      g.save();
      g.translate(core.x, core.y);
      g.scale(1, 0.6);
      g.globalAlpha = k;
      g.strokeStyle = '#ff9a3c'; g.lineWidth = 6 + Math.sin(this.t * 14) * 2;
      g.beginPath(); g.arc(0, 0, 170, 0, TAU); g.stroke();
      g.strokeStyle = '#ffe08a'; g.lineWidth = 2;
      g.beginPath(); g.arc(0, 0, 170, 0, TAU); g.stroke();
      g.restore();
      r.glow(core.x, core.y, 230, '#ff7a3c', 0.25 * k);
    }

    // ---- ядро на постаменте ---------------------------------------------------
    const urgency = 1 - this.hp / this.maxHp;
    const pulse = 1 + Math.sin(this.t * (2 + urgency * 6)) * (0.04 + urgency * 0.1);
    const coreColor = urgency > 0.6 ? '#ff8a5c' : PALETTE.gold;
    g.fillStyle = '#3a2c5c';
    g.beginPath(); g.moveTo(core.x - 30, core.y + 34); g.lineTo(core.x + 30, core.y + 34); g.lineTo(core.x + 20, core.y + 14); g.lineTo(core.x - 20, core.y + 14); g.fill();
    g.fillStyle = '#4b3a72';
    g.fillRect(core.x - 24, core.y + 10, 48, 6);
    r.glow(core.x, core.y - 6, 110 * pulse, coreColor, 0.55);
    g.save();
    g.translate(core.x, core.y - 8 + Math.sin(this.t * 2) * 3);
    // кристалл: вытянутый ромб с гранями
    const cw = 17 * pulse, chh = 28 * pulse;
    g.fillStyle = coreColor;
    g.beginPath(); g.moveTo(0, -chh); g.lineTo(cw, 0); g.lineTo(0, chh * 0.7); g.lineTo(-cw, 0); g.closePath(); g.fill();
    g.fillStyle = 'rgba(255,255,255,0.55)';
    g.beginPath(); g.moveTo(0, -chh); g.lineTo(cw * 0.25, 0); g.lineTo(-cw, 0); g.closePath(); g.fill();
    g.fillStyle = 'rgba(0,0,0,0.18)';
    g.beginPath(); g.moveTo(cw, 0); g.lineTo(0, chh * 0.7); g.lineTo(cw * 0.25, 0); g.closePath(); g.fill();
    g.restore();
    if (this.shield > 0) {
      g.globalAlpha = 0.35 + (this.shield / 100) * 0.55;
      r.ring(core.x, core.y - 6, 46 * pulse, '#7dd6ff', 3.5);
      g.globalAlpha = 1;
      r.glow(core.x, core.y - 6, 76, '#7dd6ff', 0.25);
    }

    if (this.vortexTimer > 0) {
      const k = clamp(this.vortexTimer / 2.6, 0, 1);
      const vc = this.vortexFire ? '#ff7a3c' : '#b388ff';
      const vx = guest ? this.vortexX * w : this.vortexX;
      const vy = guest ? this.vortexY * h : this.vortexY;
      r.glow(vx, vy, 160, vc, 0.35 * k);
      g.strokeStyle = vc;
      g.globalAlpha = 0.6 * k;
      g.lineWidth = 2.5;
      for (let i = 0; i < 3; i++) {
        const a0 = this.t * 5 + i * (TAU / 3);
        g.beginPath();
        for (let s = 0; s <= 24; s++) {
          const tt = s / 24;
          const rad = 300 * tt * k + 8;
          const a = a0 + tt * 3.2;
          const px = vx + Math.cos(a) * rad, py = vy + Math.sin(a) * rad;
          s === 0 ? g.moveTo(px, py) : g.lineTo(px, py);
        }
        g.stroke();
      }
      g.globalAlpha = 1;
    }

    {
      const ex = (this.mirror() ? 0.86 : 0.14) * w;
      r.glow(ex, h * 0.03, 50, hall.torch, 0.35);
    }

    // враги: дальние раньше, ближние поверх
    const foes = guest ? coop.foes : this.foes;
    foes.sort((a, b) => a.y - b.y);
    for (const f of foes) {
      const fx = guest ? lerp(f.px, f.x, a) * w : f.x;
      const fy = guest ? lerp(f.py, f.y, a) * h : f.y;
      this.drawFoe(ctx, f, fx, fy);
    }

    for (const b of guest ? coop.bolts : this.bolts) {
      let { x, y } = b;
      if ('px' in b) {
        x = lerp(b.px, x, a) * w;
        y = lerp(b.py, y, a) * h;
      }
      r.glow(x, y, 34, '#ff7a3c', 0.9);
      r.circle(x, y, 8, '#ffe08a');
    }

    // эффекты заклинаний
    for (const f of this.fx) {
      const k = f.t / f.life;
      if (f.kind === 'ring') {
        g.globalAlpha = k;
        r.ring(f.x, f.y, f.radius * (1 - k * k), f.color, 2 + k * 6);
        g.globalAlpha = 1;
        r.glow(f.x, f.y, f.radius * 1.2, f.color, 0.35 * k);
      } else {
        g.lineJoin = 'round';
        for (const [lw, a, col] of [[9, 0.25, f.color], [2.5, 1, '#ffffff']] as const) {
          g.globalAlpha = a * k;
          g.strokeStyle = col;
          g.lineWidth = lw;
          g.beginPath();
          for (let i = 0; i + 3 < f.pts.length; i += 2) {
            const x0 = f.pts[i], y0 = f.pts[i + 1], x1 = f.pts[i + 2], y1 = f.pts[i + 3];
            const segs = Math.max(3, Math.floor(Math.hypot(x1 - x0, y1 - y0) / 22));
            g.moveTo(x0, y0);
            for (let s = 1; s <= segs; s++) {
              const tt = s / segs;
              const jit = s === segs ? 0 : 9;
              g.lineTo(x0 + (x1 - x0) * tt + Math.sin(i * 7 + s * 13 + Math.floor(this.t * 40)) * jit,
                       y0 + (y1 - y0) * tt + Math.cos(i * 5 + s * 17 + Math.floor(this.t * 40)) * jit);
            }
          }
          g.stroke();
        }
        g.globalAlpha = 1;
      }
    }

    r.drawParticles();

    // чернильный след: текущий росчерк и догорающий прошлый
    if (this.ghostT > 0 && this.ghost.length > 1) {
      this.drawStroke(g, this.ghost, this.ghostColor, this.ghostT / 0.5, false);
    }
    if (this.stroke.length > 1) this.drawStroke(g, this.stroke, '#8fd6ff', 1, true);

    // курсор союзного мага (только в дуэли)
    const partner = coop?.cursor;
    if (partner) {
      const px = lerp(partner.px, partner.x, a) * w, py = lerp(partner.py, partner.y, a) * h;
      r.glow(px, py, partner.drawing ? 34 : 26, '#c8b6ff', partner.drawing ? 0.85 : 0.6);
      r.ring(px, py, partner.drawing ? 10 : 7, '#d8c8ff', 2);
      r.circle(px, py, 2.5, '#ffffff');
      r.label(t('СОЮЗНИК'), px, py - 18, 9, '#c8b6ff', 'center', 800);
      const rune = coop?.partnerRune;
      if (rune) {
        const info = RUNE_INFO[rune];
        r.label(info.name, px, py - 29, 9, info.color, 'center', 800);
      }
    }

    // курсор пера — оптический наконечник S Pen
    const cx = this.cursor.x, cy = this.cursor.y;
    r.glow(cx, cy, this.drawing ? 28 : 16, this.drawing ? PALETTE.seaGlass : '#8fd6ff', this.drawing ? 0.75 : 0.35);
    r.ring(cx, cy, this.drawing ? 9 : 6.5, this.drawing ? PALETTE.seaGlass : 'rgba(235,242,234,0.85)', 1.8);
    if (this.drawing) r.ring(cx, cy, 4.5, PALETTE.vellum, 1.2);
    r.circle(cx, cy, 1.8, PALETTE.vellum);

    r.drawPopups();
    r.restore();

    this.hud(ctx);
  }

  private drawStroke(g: CanvasRenderingContext2D, pts: Pt[], color: string, alpha: number, active: boolean) {
    g.lineJoin = 'round';
    g.lineCap = 'round';
    // 1. Внешнее свечение чернил
    g.globalCompositeOperation = 'lighter';
    g.globalAlpha = 0.22 * alpha;
    g.strokeStyle = color;
    g.lineWidth = 13;
    g.beginPath();
    g.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
    g.stroke();

    // 2. Основной чернильный контур
    g.globalAlpha = 0.95 * alpha;
    g.lineWidth = 4.6;
    g.stroke();

    // 3. Яркая сердцевина пера для мгновенной читаемости поверх врагов и фона
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = 0.85 * alpha;
    g.strokeStyle = PALETTE.vellum;
    g.lineWidth = 1.6;
    g.stroke();

    // Начальная точка печати
    g.globalAlpha = 0.9 * alpha;
    g.fillStyle = color;
    g.beginPath(); g.arc(pts[0].x, pts[0].y, 3.2, 0, TAU); g.fill();
    if (active) {
      const last = pts[pts.length - 1];
      g.fillStyle = PALETTE.vellum;
      g.beginPath(); g.arc(last.x, last.y, 2.6, 0, TAU); g.fill();
    }
    g.globalAlpha = 1;
    g.lineCap = 'butt';
  }

  private drawFoe(ctx: SceneContext, f: FoeView, x: number, y: number) {
    const { r } = ctx;
    const g = r.ctx;
    const frozen = f.frozen > 0;
    const R = f.r;
    const walk = frozen ? 0 : Math.sin(this.t * 8 + f.wob);
    const bob = f.type === 'bat' || f.type === 'boss' || f.type === 'frost' ? (frozen ? 0 : Math.sin(this.t * 5 + f.wob) * 3) : Math.abs(walk) * -2;
    const flying = f.type === 'bat' || f.type === 'imp' || f.type === 'boss' || f.type === 'frost';

    // тень на полу
    g.fillStyle = 'rgba(0,0,0,0.35)';
    g.beginPath(); g.ellipse(x, y + R * (flying ? 1.5 : 1.05), R * 0.9, R * 0.3, 0, 0, TAU); g.fill();
    if (f.burn > 0) r.glow(x, y, R * 2.4, '#ff7a3c', 0.35);

    g.save();
    g.translate(x, y + bob);
    switch (f.type) {
      case 'imp': {
        const flap = frozen ? 0.2 : Math.sin(this.t * 18 + f.wob);
        // крылья
        g.fillStyle = '#7a1f2e';
        for (const s of [-1, 1]) {
          g.beginPath();
          g.moveTo(s * R * 0.5, -R * 0.1);
          g.lineTo(s * R * 1.7, -R * (0.5 + flap * 0.7));
          g.lineTo(s * R * 1.25, R * 0.1);
          g.lineTo(s * R * 1.5, R * 0.45);
          g.lineTo(s * R * 0.6, R * 0.35);
          g.fill();
        }
        // хвост
        g.strokeStyle = '#b23040'; g.lineWidth = 2.5; g.lineCap = 'round';
        g.beginPath(); g.moveTo(0, R * 0.7); g.quadraticCurveTo(R * 0.9, R * 1.2, R * 0.7 + walk * 2, R * 1.7); g.stroke();
        g.lineCap = 'butt';
        // тело и голова
        g.fillStyle = '#d94452';
        g.beginPath(); g.ellipse(0, R * 0.25, R * 0.62, R * 0.72, 0, 0, TAU); g.fill();
        g.beginPath(); g.arc(0, -R * 0.45, R * 0.62, 0, TAU); g.fill();
        g.fillStyle = '#f0a0a8';
        g.beginPath(); g.ellipse(0, R * 0.35, R * 0.36, R * 0.42, 0, 0, TAU); g.fill();
        // рога
        g.fillStyle = '#f4e3c0';
        for (const s of [-1, 1]) {
          g.beginPath(); g.moveTo(s * R * 0.28, -R * 0.9); g.lineTo(s * R * 0.72, -R * 1.5); g.lineTo(s * R * 0.58, -R * 0.75); g.fill();
        }
        // глаза и пасть
        g.fillStyle = '#ffe14a';
        g.beginPath(); g.ellipse(-R * 0.25, -R * 0.5, R * 0.17, R * 0.12, 0.4, 0, TAU); g.ellipse(R * 0.25, -R * 0.5, R * 0.17, R * 0.12, -0.4, 0, TAU); g.fill();
        g.fillStyle = '#2a0810';
        g.beginPath(); g.arc(0, -R * 0.2, R * 0.2, 0, Math.PI); g.fill();
        break;
      }
      case 'bat': {
        const flap = frozen ? 0.3 : Math.sin(this.t * 14 + f.wob);
        g.fillStyle = '#3d2a66';
        for (const s of [-1, 1]) {
          const tipY = -R * (0.3 + flap * 0.9);
          g.beginPath();
          g.moveTo(s * R * 0.4, -R * 0.2);
          g.lineTo(s * R * 2.0, tipY);
          g.quadraticCurveTo(s * R * 1.7, tipY + R * 0.5, s * R * 1.45, tipY + R * 0.9);
          g.quadraticCurveTo(s * R * 1.2, tipY + R * 0.55, s * R * 0.95, R * 0.55);
          g.quadraticCurveTo(s * R * 0.7, R * 0.3, s * R * 0.4, R * 0.5);
          g.fill();
          g.strokeStyle = '#6a4fa0'; g.lineWidth = 1.5;
          g.beginPath(); g.moveTo(s * R * 0.4, -R * 0.2); g.lineTo(s * R * 2.0, tipY); g.stroke();
        }
        // тело, уши
        g.fillStyle = '#56408c';
        g.beginPath(); g.ellipse(0, R * 0.1, R * 0.6, R * 0.8, 0, 0, TAU); g.fill();
        for (const s of [-1, 1]) {
          g.beginPath(); g.moveTo(s * R * 0.15, -R * 0.55); g.lineTo(s * R * 0.55, -R * 1.35); g.lineTo(s * R * 0.6, -R * 0.35); g.fill();
        }
        g.fillStyle = '#ff5a6b';
        g.beginPath(); g.arc(-R * 0.24, -R * 0.2, R * 0.13, 0, TAU); g.arc(R * 0.24, -R * 0.2, R * 0.13, 0, TAU); g.fill();
        g.fillStyle = '#ffffff';
        g.beginPath(); g.moveTo(-R * 0.14, R * 0.12); g.lineTo(-R * 0.07, R * 0.36); g.lineTo(0, R * 0.12);
        g.lineTo(R * 0.07, R * 0.36); g.lineTo(R * 0.14, R * 0.12); g.fill();
        break;
      }
      case 'knight': {
        // ноги
        g.fillStyle = '#2b3350';
        g.fillRect(-R * 0.42, R * 0.5, R * 0.32, R * (0.5 + walk * 0.12));
        g.fillRect(R * 0.1, R * 0.5, R * 0.32, R * (0.5 - walk * 0.12));
        // меч
        g.save();
        g.translate(R * 0.85, R * 0.05);
        g.rotate(0.25 + walk * 0.15);
        g.fillStyle = '#dfe6f5'; g.fillRect(-1.6, -R * 1.5, 3.2, R * 1.4);
        g.fillStyle = '#c9a23a'; g.fillRect(-R * 0.26, -R * 0.14, R * 0.52, R * 0.12);
        g.restore();
        // торс
        g.fillStyle = '#56628c';
        g.beginPath(); g.moveTo(-R * 0.62, -R * 0.2); g.lineTo(R * 0.62, -R * 0.2); g.lineTo(R * 0.48, R * 0.6); g.lineTo(-R * 0.48, R * 0.6); g.fill();
        g.fillStyle = '#7584b4';
        g.fillRect(-R * 0.62, -R * 0.2, R * 1.24, R * 0.2);
        // щит
        g.fillStyle = '#8c2f3a';
        g.beginPath(); g.moveTo(-R * 1.2, -R * 0.25); g.lineTo(-R * 0.35, -R * 0.25); g.lineTo(-R * 0.35, R * 0.3);
        g.quadraticCurveTo(-R * 0.78, R * 0.85, -R * 1.2, R * 0.3); g.fill();
        g.strokeStyle = '#e0c56a'; g.lineWidth = 1.8; g.stroke();
        g.fillStyle = '#e0c56a';
        g.fillRect(-R * 0.82, -R * 0.12, R * 0.1, R * 0.55); g.fillRect(-R * 1.0, R * 0.06, R * 0.46, R * 0.1);
        // шлем
        g.fillStyle = '#8a97c4';
        g.beginPath(); g.arc(0, -R * 0.62, R * 0.5, Math.PI, 0); g.lineTo(R * 0.5, -R * 0.2); g.lineTo(-R * 0.5, -R * 0.2); g.fill();
        g.fillStyle = '#12162a';
        g.fillRect(-R * 0.36, -R * 0.66, R * 0.72, R * 0.16);
        g.fillStyle = '#ff5a4a';
        g.fillRect(-R * 0.26, -R * 0.63, R * 0.16, R * 0.09); g.fillRect(R * 0.1, -R * 0.63, R * 0.16, R * 0.09);
        // плюмаж
        g.fillStyle = '#d9434f';
        g.beginPath(); g.moveTo(0, -R * 1.1); g.quadraticCurveTo(R * 0.6, -R * 1.6, R * 0.35 + walk * 1.5, -R * 0.95); g.lineTo(0, -R * 0.98); g.fill();
        break;
      }
      case 'golem': {
        const sw = walk * 0.2;
        // руки
        g.fillStyle = '#5c5a6e';
        for (const s of [-1, 1]) {
          g.save();
          g.translate(s * R * 0.95, -R * 0.35);
          g.rotate(s * (0.15 + sw * s));
          g.fillRect(-R * 0.24, 0, R * 0.48, R * 0.95);
          g.fillStyle = '#7b7890';
          g.fillRect(-R * 0.3, R * 0.8, R * 0.6, R * 0.36);
          g.restore();
          g.fillStyle = '#5c5a6e';
        }
        // ноги
        g.fillRect(-R * 0.6, R * 0.55, R * 0.46, R * 0.5);
        g.fillRect(R * 0.14, R * 0.55, R * 0.46, R * 0.5);
        // корпус из блоков
        g.fillStyle = '#75728a';
        g.beginPath(); g.moveTo(-R * 0.8, -R * 0.6); g.lineTo(R * 0.8, -R * 0.6); g.lineTo(R * 0.68, R * 0.62); g.lineTo(-R * 0.68, R * 0.62); g.fill();
        g.fillStyle = '#8d8aa4';
        g.fillRect(-R * 0.8, -R * 0.6, R * 1.6, R * 0.22);
        g.strokeStyle = '#3d3b4e'; g.lineWidth = 1.6;
        g.beginPath(); g.moveTo(-R * 0.5, -R * 0.38); g.lineTo(-R * 0.2, R * 0.05); g.lineTo(-R * 0.45, R * 0.4);
        g.moveTo(R * 0.55, -R * 0.2); g.lineTo(R * 0.3, R * 0.25); g.stroke();
        // руна в груди
        const glow = frozen ? '#9fdcff' : '#ffb347';
        r.glow(0, R * 0.02, R * 0.7, glow, 0.8);
        g.strokeStyle = glow; g.lineWidth = 2.2;
        g.beginPath(); g.arc(0, R * 0.02, R * 0.22, 0, TAU);
        g.moveTo(0, -R * 0.2); g.lineTo(0, R * 0.24); g.stroke();
        // голова
        g.fillStyle = '#8d8aa4';
        g.fillRect(-R * 0.36, -R * 1.08, R * 0.72, R * 0.5);
        g.fillStyle = glow;
        g.fillRect(-R * 0.24, -R * 0.9, R * 0.16, R * 0.1); g.fillRect(R * 0.08, -R * 0.9, R * 0.16, R * 0.1);
        break;
      }
      case 'frost': {
        // ледяной дух: парящий кристалл с осколками вокруг
        r.glow(0, 0, R * 1.8, '#8fe0ff', 0.45);
        g.fillStyle = '#bfeeff';
        g.beginPath(); g.moveTo(0, -R * 1.3); g.lineTo(R * 0.75, -R * 0.1); g.lineTo(R * 0.35, R * 1.0); g.lineTo(-R * 0.35, R * 1.0); g.lineTo(-R * 0.75, -R * 0.1); g.closePath(); g.fill();
        g.fillStyle = '#6fc4ee';
        g.beginPath(); g.moveTo(0, -R * 1.3); g.lineTo(R * 0.75, -R * 0.1); g.lineTo(0, R * 0.2); g.closePath(); g.fill();
        g.fillStyle = '#e8fbff';
        g.beginPath(); g.moveTo(0, -R * 1.3); g.lineTo(0, R * 0.2); g.lineTo(-R * 0.75, -R * 0.1); g.closePath(); g.fill();
        for (let k = 0; k < 3; k++) {
          const a = this.t * 2 + f.wob + k * (TAU / 3);
          const sx = Math.cos(a) * R * 1.35, sy = Math.sin(a) * R * 0.5 + R * 0.1;
          g.fillStyle = '#d6f6ff';
          g.beginPath(); g.moveTo(sx, sy - R * 0.3); g.lineTo(sx + R * 0.16, sy); g.lineTo(sx, sy + R * 0.3); g.lineTo(sx - R * 0.16, sy); g.fill();
        }
        g.fillStyle = '#1b3a5c';
        g.beginPath(); g.arc(-R * 0.22, -R * 0.25, R * 0.1, 0, TAU); g.arc(R * 0.22, -R * 0.25, R * 0.1, 0, TAU); g.fill();
        break;
      }
      case 'shaman': {
        // шаман: балахон, рогатая маска, посох с шаром стихии оберега
        const wc = f.ward ? ELEM[f.ward].color : '#8a8fa8';
        g.fillStyle = '#2f2a4a';
        g.beginPath(); g.moveTo(-R * 0.75, R * 1.05); g.lineTo(-R * 0.5, -R * 0.4); g.lineTo(R * 0.5, -R * 0.4); g.lineTo(R * 0.75, R * 1.05); g.closePath(); g.fill();
        g.fillStyle = '#4a4274';
        g.beginPath(); g.moveTo(-R * 0.3, R * 1.05); g.lineTo(-R * 0.14, -R * 0.2); g.lineTo(R * 0.14, -R * 0.2); g.lineTo(R * 0.3, R * 1.05); g.fill();
        // маска
        g.fillStyle = '#e8dcc0';
        g.beginPath(); g.ellipse(0, -R * 0.75, R * 0.42, R * 0.5, 0, 0, TAU); g.fill();
        g.fillStyle = '#2a1c1c';
        g.beginPath(); g.ellipse(-R * 0.17, -R * 0.82, R * 0.1, R * 0.14, 0.3, 0, TAU); g.ellipse(R * 0.17, -R * 0.82, R * 0.1, R * 0.14, -0.3, 0, TAU); g.fill();
        g.fillRect(-R * 0.12, -R * 0.52, R * 0.24, R * 0.05);
        g.fillStyle = '#c9b48a';
        for (const s of [-1, 1]) { g.beginPath(); g.moveTo(s * R * 0.3, -R * 1.1); g.lineTo(s * R * 0.7, -R * 1.7); g.lineTo(s * R * 0.42, -R * 0.95); g.fill(); }
        // посох
        g.strokeStyle = '#7a5a3a'; g.lineWidth = 3;
        g.beginPath(); g.moveTo(R * 0.95, R * 1.05); g.lineTo(R * 0.95, -R * 1.2); g.stroke();
        r.glow(R * 0.95, -R * 1.4, R * 0.9, wc, 0.8);
        r.circle(R * 0.95, -R * 1.4, R * 0.24, wc);
        break;
      }
      case 'boss': {
        const flap = Math.sin(this.t * 4 + f.wob);
        r.glow(0, 0, R * 2.6, '#ff3a4a', 0.3);
        // крылья
        g.fillStyle = '#3a0c18';
        for (const s of [-1, 1]) {
          g.beginPath();
          g.moveTo(s * R * 0.5, -R * 0.4);
          g.lineTo(s * R * 2.3, -R * (1.1 + flap * 0.3));
          g.lineTo(s * R * 2.0, -R * 0.2);
          g.lineTo(s * R * 2.4, R * 0.5);
          g.lineTo(s * R * 1.6, R * 0.3);
          g.lineTo(s * R * 1.5, R * 0.9);
          g.lineTo(s * R * 0.6, R * 0.5);
          g.fill();
        }
        // тело
        g.fillStyle = '#7a1622';
        g.beginPath(); g.moveTo(-R * 0.85, -R * 0.5); g.lineTo(R * 0.85, -R * 0.5); g.lineTo(R * 0.6, R * 1.0); g.lineTo(-R * 0.6, R * 1.0); g.fill();
        g.fillStyle = '#a02434';
        g.beginPath(); g.ellipse(0, R * 0.2, R * 0.5, R * 0.6, 0, 0, TAU); g.fill();
        // когтистые лапы
        g.fillStyle = '#5a0f1a';
        for (const s of [-1, 1]) {
          g.beginPath(); g.moveTo(s * R * 0.85, -R * 0.4); g.lineTo(s * R * 1.25, R * 0.35 + flap * 4); g.lineTo(s * R * 0.95, R * 0.45); g.lineTo(s * R * 0.7, -R * 0.1); g.fill();
        }
        // голова и рога
        g.fillStyle = '#8c1c2a';
        g.beginPath(); g.arc(0, -R * 0.8, R * 0.52, 0, TAU); g.fill();
        g.fillStyle = '#efe0c0';
        for (const s of [-1, 1]) {
          g.beginPath();
          g.moveTo(s * R * 0.3, -R * 1.15);
          g.quadraticCurveTo(s * R * 1.1, -R * 1.5, s * R * 0.95, -R * 2.05);
          g.quadraticCurveTo(s * R * 0.7, -R * 1.45, s * R * 0.48, -R * 1.0);
          g.fill();
        }
        // глаза и пасть горят
        const eye = frozen ? '#9fdcff' : PALETTE.gold;
        r.glow(0, -R * 0.8, R * 0.7, eye, 0.5);
        g.fillStyle = eye;
        g.beginPath(); g.moveTo(-R * 0.36, -R * 0.95); g.lineTo(-R * 0.08, -R * 0.82); g.lineTo(-R * 0.34, -R * 0.76); g.fill();
        g.beginPath(); g.moveTo(R * 0.36, -R * 0.95); g.lineTo(R * 0.08, -R * 0.82); g.lineTo(R * 0.34, -R * 0.76); g.fill();
        g.beginPath(); g.moveTo(-R * 0.26, -R * 0.56); g.lineTo(-R * 0.13, -R * 0.46); g.lineTo(0, -R * 0.56); g.lineTo(R * 0.13, -R * 0.46); g.lineTo(R * 0.26, -R * 0.56); g.lineTo(R * 0.14, -R * 0.38); g.lineTo(-R * 0.14, -R * 0.38); g.fill();
        break;
      }
    }

    // лёд поверх: полупрозрачный панцирь и иглы; вспышка попадания
    if (frozen) {
      g.fillStyle = 'rgba(160,225,255,0.38)';
      g.beginPath(); g.arc(0, 0, R * 1.15, 0, TAU); g.fill();
      g.strokeStyle = 'rgba(225,246,255,0.9)'; g.lineWidth = 2;
      g.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * TAU;
        g.moveTo(Math.cos(a) * (R * 1.15), Math.sin(a) * (R * 1.15));
        g.lineTo(Math.cos(a) * (R * 1.15 + 7), Math.sin(a) * (R * 1.15 + 7));
      }
      g.stroke();
    }
    if (f.ward && f.stun <= 0) {
      // оберег: пузырь цвета стихии, которой его можно сбить
      const wc = ELEM[f.ward].color;
      g.strokeStyle = wc; g.lineWidth = 2.5;
      g.globalAlpha = 0.55 + Math.sin(this.t * 5) * 0.2;
      g.beginPath(); g.arc(0, -R * 0.15, R * (f.type === 'boss' ? 2.0 : 1.75), 0, TAU); g.stroke();
      g.globalAlpha = 0.1;
      g.fillStyle = wc; g.fill();
      g.globalAlpha = 1;
    }
    if (f.stun > 0) {
      // оглушён: звёздочки по кругу над головой
      g.fillStyle = PALETTE.gold;
      for (let k = 0; k < 3; k++) {
        const a = this.t * 6 + k * (TAU / 3);
        g.beginPath(); g.arc(Math.cos(a) * R * 0.7, -R * 1.5 + Math.sin(a) * R * 0.2, 2.5, 0, TAU); g.fill();
      }
    }
    if (f.hurt > 0.03) {
      g.globalAlpha = clamp(f.hurt * 5, 0, 0.7);
      g.fillStyle = '#ffffff';
      g.beginPath(); g.arc(0, 0, R * 1.1, 0, TAU); g.fill();
      g.globalAlpha = 1;
    }
    g.restore();

    // Значок над врагом: чем его бить. У обычных — слабость, у шамана и
    // босса — стихия, которой сбивается оберег.
    const hint = f.ward && f.stun <= 0 ? f.ward : FOE[f.type].weak;
    if (hint) {
      const e = ELEM[hint];
      const hy = y - R * (f.type === 'boss' ? 2.5 : f.type === 'knight' || f.type === 'shaman' ? 2.25 : 1.95) - 6;
      r.circle(x, hy, f.ward ? 9 : 6.5, 'rgba(8,10,26,0.8)');
      r.ring(x, hy, f.ward ? 9 : 6.5, e.color, 1.5);
      r.text(e.symbol, x, hy + 0.5, f.ward ? 11 : 8, e.color, 'center', 800);
    }
    if (f.type !== 'boss' && f.hp < f.maxHp) {
      r.bar(x - R, y - R * (f.type === 'knight' ? 1.9 : 1.6) - 6, R * 2, 3.5, f.hp / f.maxHp, '#7dffb0', 'rgba(0,0,0,0.55)');
    }
  }

  /** Маленький контур руны — для подсказок и списка комбо. */
  private glyph(g: CanvasRenderingContext2D, rn: Rune, x: number, y: number, s: number, color: string, lw = 2, engraved = false) {
    const pts = this.glyphs[rn];
    g.lineJoin = 'round'; g.lineCap = 'round';
    g.beginPath();
    for (let k = 0; k < pts.length; k++) {
      const px = x + pts[k].x * s, py = y + pts[k].y * s;
      k === 0 ? g.moveTo(px, py) : g.lineTo(px, py);
    }
    if (engraved) {
      g.strokeStyle = 'rgba(4, 8, 18, 0.72)';
      g.lineWidth = lw + 2.4;
      g.stroke();
    }
    g.strokeStyle = color;
    g.lineWidth = lw;
    g.stroke();
    g.lineCap = 'butt';
  }

  private hud(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const coop = this.coop;
    const book = this.books[coop?.role === 2 ? 1 : 0];
    r.ui();
    r.vignette(0.45);

    r.panel(12, 12, 176, this.shield > 0 ? 54 : 42, 10, 0.5);
    r.bar(40, 20, 140, 9, this.hp / this.maxHp, this.hp < 30 ? '#ff5050' : '#ff7676');
    r.text('♥', 20, 25, 13, '#ff7676');
    r.bar(40, 35, 140, 8, book.mana / 100, '#6b9cff');
    r.text('✦', 20, 39.5, 12, '#6b9cff');
    if (this.shield > 0) {
      r.bar(40, 49, 140, 6, this.shield / 100, '#7dd6ff');
      r.text('◈', 20, 52.5, 11, '#7dd6ff');
    }
    r.label(`${Math.floor(this.score)}`, w - 70, 28, 26, '#ffffff', 'right', 800);
    r.label(t("волна {0}", { 0: (Math.max(1, this.wave)) }), w - 70, 50, 12, '#c0b4e6', 'right');

    // полоса здоровья босса
    const boss = (coop?.role === 2 ? coop.foes : this.foes).find(f => f.type === 'boss');
    if (boss) {
      const bw = Math.min(320, w * 0.38);
      const need = boss.ward && boss.stun <= 0 ? t(" · бей комбо: {0}", { 0: (ELEM[boss.ward].name) }) : boss.stun > 0 ? t(' · оглушён!') : '';
      r.label(t("АРХИДЕМОН{0}", { 0: (need) }), w / 2, 20, 11, boss.ward && boss.stun <= 0 ? ELEM[boss.ward].color : '#ff9aa5', 'center', 800);
      r.bar(w / 2 - bw / 2, 29, bw, 9, boss.hp / boss.maxHp, '#ff4d5e', 'rgba(8,12,26,0.6)');
    }

    // руны столбиком слева: тактильные гравированные таблички скрипториума
    const top = this.shield > 0 ? 74 : 62;
    const cell = Math.min(54, (h - top - 10) / RUNES.length - 5);
    RUNES.forEach((rn, i) => {
      const info = RUNE_INFO[rn];
      const x = 12;
      const y0 = top + i * (cell + 5);
      const cd = book.cooldowns[rn];
      const ready = cd <= 0 && book.mana >= info.cost;
      const first = book.lastCast?.rune === rn;

      // Основа таблички: тёмный сланец с фаской
      r.roundRect(x, y0, cell, cell, 9, '#0b1626');
      r.roundRect(x + 1, y0 + 1, cell - 2, cell - 2, 8, first ? info.color : 'rgba(160, 242, 219, 0.16)', true);
      if (first) {
        r.roundRect(x - 1.5, y0 - 1.5, cell + 3, cell + 3, 10.5, info.color, true);
      }

      g.globalAlpha = ready ? 1 : 0.4;
      const gx = x + cell / 2, gy = y0 + cell * 0.41, s = cell * 0.26;
      this.glyph(g, rn, gx, gy, s, info.color, 2.3, true);

      // Начальная точка и стрелка направления росчерка для читаемости
      const pts = this.glyphs[rn];
      const sx = gx + pts[0].x * s, sy = gy + pts[0].y * s;
      if (pts.length > 1) {
        const dx = (pts[1].x - pts[0].x) * s;
        const dy = (pts[1].y - pts[0].y) * s;
        const dl = Math.hypot(dx, dy) || 1;
        const ux = dx / dl, uy = dy / dl;
        const ax = sx + ux * 6.5, ay = sy + uy * 6.5;
        g.strokeStyle = PALETTE.vellum;
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(ax - ux * 3 - uy * 2.3, ay - uy * 3 + ux * 2.3);
        g.lineTo(ax, ay);
        g.lineTo(ax - ux * 3 + uy * 2.3, ay - uy * 3 - ux * 2.3);
        g.stroke();
      }
      r.circle(sx, sy, 2.8, PALETTE.vellum);
      r.circle(sx, sy, 1.4, info.color);

      r.text(info.name, gx, y0 + cell - 9, Math.min(9.5, cell * 0.17), ready ? PALETTE.vellum : info.color, 'center', 700);
      g.globalAlpha = 1;

      if (cd > 0) {
        const ratio = clamp(cd / info.cd, 0, 1);
        r.roundRect(x + 2, y0 + cell - 4, (cell - 4) * ratio, 2.5, 1.2, info.color);
      }
    });

    // комбо столбиком справа: открытые — парой рун, следующее — с номером волны
    const rowH = 25, colW = Math.min(150, Math.max(118, Math.floor(w * 0.34)));
    const cx0 = w - colW - 12;
    let cy = 74;
    for (const c of COMBOS) {
      const open = this.unlocked.includes(c.id);
      if (!open && c.wave > this.wave + 2) continue;
      if (cy + rowH > h - 8) break;
      const armed = open && !!book.lastCast && (book.lastCast.rune === c.a || book.lastCast.rune === c.b);
      const fresh = open && this.unlockFlash > 0 && this.unlocked[this.unlocked.length - 1] === c.id;
      r.roundRect(cx0, cy, colW, rowH - 3, 7, armed ? 'rgba(18, 36, 56, 0.9)' : 'rgba(11, 22, 38, 0.72)');
      r.roundRect(cx0, cy, colW, rowH - 3, 7, (armed || fresh) ? c.color : 'rgba(160, 242, 219, 0.14)', true);
      if (fresh) {
        g.globalAlpha = 0.5 + Math.sin(this.t * 10) * 0.5;
        r.roundRect(cx0 - 1, cy - 1, colW + 2, rowH - 1, 8, c.color, true);
        g.globalAlpha = 1;
      }
      if (open) {
        this.glyph(g, c.a, cx0 + 13, cy + 11, 6.2, RUNE_INFO[c.a].color, 1.6, true);
        r.text('+', cx0 + 25, cy + 11, 9.5, '#8fa3cc', 'center', 700);
        this.glyph(g, c.b, cx0 + 37, cy + 11, 6.2, RUNE_INFO[c.b].color, 1.6, true);
        r.text(c.name, cx0 + 50, cy + 11.5, colW < 136 ? 7.8 : 8.5, armed ? PALETTE.vellum : c.color, 'left', 700);
      } else {
        r.text(t("🔒 комбо · волна {0}", { 0: (c.wave) }), cx0 + 10, cy + 11.5, 8.8, '#7a8cb2', 'left', 600);
      }
      cy += rowH;
    }

    // тройное комбо лечения — отдельной строкой под остальными
    if (this.wave >= HEAL_WAVE - 1 && cy + rowH <= h - 8) {
      const open = this.wave >= HEAL_WAVE;
      const ready = open && this.healCd <= 0;
      r.roundRect(cx0, cy, colW, rowH - 3, 7, 'rgba(11, 22, 38, 0.72)');
      r.roundRect(cx0, cy, colW, rowH - 3, 7, ready ? 'rgba(125, 255, 176, 0.32)' : 'rgba(160, 242, 219, 0.14)', true);
      if (open) {
        HEAL_RUNES.forEach((rn, i) => {
          const done = book.history.some(x => x.rune === rn && this.t - x.t < HEAL_WINDOW);
          g.globalAlpha = ready ? 1 : 0.35;
          this.glyph(g, rn, cx0 + 12 + i * 17, cy + 11, 5.8, done ? '#7dffb0' : RUNE_INFO[rn].color, 1.6, true);
        });
        g.globalAlpha = 1;
        r.text(ready ? t('ИСЦЕЛЕНИЕ') : t("лечение {0} с", { 0: (Math.ceil(this.healCd)) }), cx0 + 64, cy + 11.5, colW < 136 ? 7.8 : 8.5, ready ? '#7dffb0' : '#7a8cb2', 'left', 700);
      } else {
        r.text(t("🔒 лечение · волна {0}", { 0: (HEAL_WAVE) }), cx0 + 10, cy + 11.5, 8.8, '#7a8cb2', 'left', 600);
      }
    }

    // окно комбо: первая руна уже есть, ждём вторую
    if (book.lastCast && this.unlocked.length > 0) {
      const info = RUNE_INFO[book.lastCast.rune];
      const k = book.lastCast.t / COMBO_WINDOW;
      const bx = w / 2, by = boss ? 58 : 34;
      r.circle(bx, by, 15, 'rgba(8,12,26,0.7)');
      this.glyph(g, book.lastCast.rune, bx, by, 8, info.color, 1.8);
      g.strokeStyle = info.color; g.lineWidth = 2.5;
      g.beginPath(); g.arc(bx, by, 15, -Math.PI / 2, -Math.PI / 2 + TAU * k); g.stroke();
    }

    if (coop && this.coopFusionT > 0 && this.coopFusionName) {
      r.label(this.coopFusionName, w / 2, boss ? 130 : 110, 16, PALETTE.gold, 'center', 800);
    }

    if (this.message) {
      g.globalAlpha = clamp(this.message.t * 2.5, 0, 1);
      r.label(this.message.text, w / 2, boss ? 100 : 84, 20, this.message.color, 'center', 800);
      g.globalAlpha = 1;
    }

    r.restore();
    this.shell.render(ctx);
  }
}
