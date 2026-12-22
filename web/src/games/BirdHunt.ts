import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { drawGun, gunLen } from '../core/GunArt';
import { Scene, SceneContext, owns } from '../core/Engine';
import { equipped } from '../core/Shop';
import { drawIcon, IconId } from '../core/Icons';
import { Shell } from '../core/Shell';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, damp, lerp, makeRng, SpatialHash, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

type Player = 'p1' | 'p2';
type Role = 'solo' | 'host' | 'guest';
type BossKind = 0 | 1 | 2;
const WEAPONS = ['', 'gun_double', 'gun_rifle', 'gun_smg', 'gun_mini'] as const;
type Weapon = typeof WEAPONS[number];
const isWeapon = (v: unknown): v is Weapon => WEAPONS.some(w => w === v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numbers = (v: unknown, len: number): v is number[] => Array.isArray(v) && v.length === len && v.every(finite);
const unit = (v: unknown): v is number => finite(v) && v >= 0 && v <= 1;
const packed = (v: number, span: number) => Math.round(v / span * 1000);
const netAim = (v: number, span: number) => clamp(packed(v, span) / 1000, 0, 1);
const isBirdKind = (v: unknown): v is Bird['kind'] => finite(v) && Number.isInteger(v) && v >= 0 && v <= 5;

const BOSS_ATTACKS = [
  { first: 5.5, interval: 7, windup: 2.1, hits: 3, color: PALETTE.gold, get name() { return t('Вожак'); }, get hint() { return t('Сорви сигнал к пикированию'); } },
  { first: 5, interval: 7, windup: 2.1, hits: 3, color: '#c6b5ff', get name() { return t('Крикун'); }, get hint() { return t('Сорви крик: патроны и +5 с'); } },
  { first: 6, interval: 7, windup: 1.25, hits: 1, color: '#ff9873', get name() { return t('Бомбардир'); }, get hint() { return t('Сбей бомбу или прерви бросок'); } },
] as const;
const CUES = ['charge', 'rally', 'broken', 'refill', 'scream', 'drop', 'airburst', 'jam', 'raid', 'splash'] as const;
type WorldCue = typeof CUES[number];
const isCue = (v: unknown): v is WorldCue => CUES.some(cue => cue === v);
const BLOOD = ['#8f0d16', '#b8121f', '#d9202b'];
const PEER_INK = PALETTE.seaGlass;
const FALL_GRAVITY = 900;
const SHOCK_LENGTH = 0.65;
const GUN_DROP = 26;
// Close targets must remain ahead of the muzzle, especially a bomb nearing the gun.
const muzzleLength = (weapon: string, distance: number) => Math.min(gunLen(weapon) * 1.9, Math.max(8, distance - 18));

const CRIT = 1, VOLLEY = 2, COUNTER = 4, EXPLOSIVE = 8, CHAIN = 16;
interface Impact {
  p: Player; x: number; y: number; kind: Bird['kind']; r: number;
  flags: number; armor: number; gain: number; raid: Bird['raid'];
}

interface Bomb { x: number; y: number; vx: number; vy: number; alive: boolean; }

/** Earliest contact on a pellet's movement segment, including starts inside a target. */
function contact(p: Pellet, x: number, y: number, radius: number) {
  const dx = p.x - p.px, dy = p.y - p.py, fx = p.px - x, fy = p.py - y;
  const c = fx * fx + fy * fy - radius * radius;
  if (c <= 0) return 0;
  const a = dx * dx + dy * dy, b = fx * dx + fy * dy;
  const d = b * b - a * c;
  if (a <= 0 || b >= 0 || d < 0) return Infinity;
  const t = (-b - Math.sqrt(d)) / a;
  return t <= 1 ? t : Infinity;
}

interface Bird {
  x: number; y: number; r: number;
  vx: number; vy: number;
  flap: number; hp: number; maxHp: number; kind: 0 | 1 | 2 | 3 | 4 | 5; // 0 обычная, 1 быстрая, 2 жирная, 3 золотая, 4 босс, 5 броненосец
  armor?: number;
  lastHitBy?: Player;
  lastHitT?: number;
  alive: boolean; panic: number; panicX?: number; panicY?: number;
  /** Птица уже показалась на экране. До этого она «за кулисами» и не может
   *  считаться улетевшей. */
  entered: boolean;
  /** Подбитая птица ещё падает — рисуем, но в неё уже не попасть. */
  falling: boolean; spin: number; hurt: number;
  /** Налёт на поле: 0 — нет, 1 — пикирует за зерном, 2 — уносит зерно. */
  raid: 0 | 1 | 2; tx: number;
}
/** Один выстрел: каких птиц он уже задел. Дробь не прошивает стаю насквозь —
 *  выстрел достаёт одну птицу (с улучшением «пробивная» — больше). */
interface Shot { birds: Bird[]; player: Player; ax: number; ay: number; mods: Mods; }
interface Pellet { x: number; y: number; px: number; py: number; vx: number; vy: number; life: number; shot: Shot; }

/** То, что меняют улучшения. */
interface Mods {
  pellets: number; spread: number; reload: number; mag: number;
  pierce: number; auto: boolean; explosive: boolean; scoreMul: number; slow: number;
  /** Урон одной дробины/пули. */
  dmg: number;
  /** Пуля не гаснет на первой птице, а летит дальше (винтовка). */
  through: boolean;
  /** Минимальная пауза между выстрелами, сек. */
  rate: number;
  crit: number; coinBonus: number; hitPad: number;
  /** Один раз вернуть 30 секунд, когда время вышло. */
  secondWind: boolean;
  /** Какое оружие в руках: от него зависят вид, звук и рисунок патронов. */
  weapon: string;
  /** Урон по дальней цели (доля от полного): у дробовика падает сильнее всех. */
  farDmg: number;
  /** Насколько мимо прицела ещё полный урон и как быстро он спадает дальше. */
  aimTol: number; aimRange: number;
  /** Увод ствола за выстрел при стрельбе очередью и его потолок. */
  bloom: number; bloomMax: number;
  /** Сила отдачи: подброс прицела. */
  kick: number;
  /** Оружие бьёт пулями, а не дробью: один снаряд, яркий трассер. */
  bullet: boolean;
}
interface Upgrade {
  id: string; title: string; /** ключ значка */ symbol: IconId; tier: number; max: number;
  apply(m: Mods, game: BirdHunt): void;
}

/** Редкость улучшения: от голубого «обычного» до золотого «легендарного». */
const TIERS = [
  { get name() { return t('ОБЫЧНОЕ'); },     color: '#7fd4ff', weight: 50 },
  { get name() { return t('НЕОБЫЧНОЕ'); },   color: '#4a7dff', weight: 28 },
  { get name() { return t('РЕДКОЕ'); },      color: '#b388ff', weight: 14 },
  { get name() { return t('ЭПИЧЕСКОЕ'); },   color: '#ff5a5a', weight: 6 },
  { get name() { return t('ЛЕГЕНДАРНОЕ'); }, color: PALETTE.gold, weight: 2 },
] as const;

const UPGRADES: Upgrade[] = [
  // обычные
  { id: 'pellets', get title() { return t('Картечь +2'); }, symbol: 'pellets', tier: 0, max: 4, apply: (m) => { m.pellets += 2; } },
  { id: 'mag', get title() { return t('Магазин +2'); }, symbol: 'mag', tier: 0, max: 3, apply: (m) => { m.mag += 2; } },
  { id: 'reload', get title() { return t('Быстрая зарядка'); }, symbol: 'reload', tier: 0, max: 3, apply: (m) => { m.reload *= 0.78; } },
  { id: 'choke', get title() { return t('Кучность'); }, symbol: 'choke', tier: 0, max: 2, apply: (m) => { m.spread *= 0.7; m.bloomMax *= 0.6; m.aimRange *= 1.3; } },
  { id: 'range', get title() { return t('Дальнобойность'); }, symbol: 'pierce', tier: 1, max: 2, apply: (m) => { m.farDmg = Math.min(1, m.farDmg + (1 - m.farDmg) * 0.5); } },
  { id: 'time', get title() { return t('+10 секунд'); }, symbol: 'time', tier: 0, max: 99, apply: (_m, g) => { g.addTime(10); } },
  // необычные
  { id: 'rate', get title() { return t('Скорострельность'); }, symbol: 'rate', tier: 1, max: 3, apply: (m) => { m.rate *= 0.8; } },
  { id: 'bigshot', get title() { return t('Крупная дробь'); }, symbol: 'bigshot', tier: 1, max: 2, apply: (m) => { m.hitPad += 4; } },
  { id: 'greed', get title() { return t('Трофеи: +1 монета'); }, symbol: 'coin', tier: 1, max: 2, apply: (m) => { m.coinBonus += 1; } },
  // редкие
  { id: 'pierce', get title() { return t('Пробивная: +1 птица'); }, symbol: 'pierce', tier: 2, max: 3, apply: (m) => { m.pierce += 1; } },
  { id: 'slow', get title() { return t('Сонные птицы'); }, symbol: 'slow', tier: 2, max: 2, apply: (m) => { m.slow *= 0.8; } },
  { id: 'crit', get title() { return t('Меткий глаз: крит 25%'); }, symbol: 'crit', tier: 2, max: 2, apply: (m) => { m.crit += 0.25; } },
  // эпические
  { id: 'explosive', get title() { return t('Разрывная дробь'); }, symbol: 'explosive', tier: 3, max: 1, apply: (m) => { m.explosive = true; } },
  { id: 'auto', get title() { return t('Автомат'); }, symbol: 'auto', tier: 3, max: 1, apply: (m) => { m.auto = true; m.mag += 4; m.rate = Math.min(m.rate, 0.16); } },
  { id: 'dmg', get title() { return t('Тяжёлый заряд: урон +50%'); }, symbol: 'dmg', tier: 3, max: 2, apply: (m) => { m.dmg *= 1.5; } },
  // легендарные
  { id: 'double', get title() { return t('Очки ×2'); }, symbol: 'double', tier: 4, max: 1, apply: (m) => { m.scoreMul *= 2; } },
  { id: 'wind', get title() { return t('Второе дыхание: +30 с'); }, symbol: 'wind', tier: 4, max: 1, apply: (m) => { m.secondWind = true; } },
];

const KINDS = [
  { body: '#2b3550', wing: '#1b2238', belly: '#56658f', pts: 100, name: '' },
  { body: '#7a3fa0', wing: '#4d2470', belly: '#b07fd0', pts: 180, get name() { return t('стриж'); } },
  { body: '#8a5a2b', wing: '#5c3a18', belly: '#d9a35c', pts: 260, get name() { return t('гусь'); } },
  { body: '#ffcf3a', wing: '#e09a12', belly: '#fff2b0', pts: 500, get name() { return t('золотая'); } },
  { body: '#5a1420', wing: '#2e0a12', belly: '#b03a48', pts: 1500, get name() { return t('босс'); } },
  { body: '#3a4a5e', wing: '#202a36', belly: '#7f94ab', pts: 450, get name() { return t('броненосец'); } },
] as const;

/**
 * BIRD HUNT — стрельба пером.
 *
 * Управление:
 *   перо               — ведёт прицел напрямую, как ствол
 *   нажатие кнопки     — выстрел дробью (сразу по нажатию, а не по отпусканию)
 *   удержание кнопки   — перезарядка; пустой магазин заряжается сам
 *
 * Между волнами — передышка. Набрал очередной порог очков — после волны
 * дают выбрать одно из трёх улучшений. Сбил золотую птицу — выбор из редких.
 *   перо у экрана      — снайперский режим: прицел прыгает под кончик пера
 *
 * Стая ведёт себя по правилам boids + паника от выстрела, а дробь летит
 * с конечной скоростью, поэтому по быстрым птицам нужно брать упреждение.
 */
export class BirdHunt implements Scene {
  name = 'hunt';

  private rng = makeRng(42);
  private birds: Bird[] = [];
  private pellets: Pellet[] = [];
  private hash = new SpatialHash<Bird>(72);

  private aim = new PointerCursor();
  private room: Role = 'solo';
  // Both views project the host's arena onto their own canvas, independently of aspect ratio.
  private arenaW = 1;
  private arenaH = 1;
  private roundSeed = 0;
  private ax = 0;
  private ay = 0;
  private outgoing = 0;
  private lastPeerAim = -1;
  private lastPeerShot = -1;
  private lastSnapshot = -1;
  private snapshotAt = 0;
  private lastPeerEvent = -1;
  private snapshotClock = 0;
  private hostPhase = 0; // 0 waiting/paused, 1 playing, 2 between waves, 3 choosing, 4 finished
  private roundCoins = 0;
  private upgradeLog = '';
  private peer = { ready: false, ax: 0.5, ay: 0.42, tx: 0.5, ty: 0.42, muzzle: 0, kick: 0, recoil: 0, spin: 0, heat: 0 };
  private peerMods = BirdHunt.baseMods();
  private recoil = 0;
  /** Отдача — визуальный подброс прицела, сам затухает. */
  private kick = 0;

  private ammo = 6;
  private maxAmmo = 6;
  private mods: Mods = BirdHunt.baseMods();
  private taken: Record<string, number> = {};
  /** Передышка между волнами, сек. Время раунда на ней стоит. */
  private intermission = 0;
  private choosing: { options: Upgrade[]; rare: boolean; t: number } | null = null;
  private usedWind = false;
  private nextUpgradeAt = 1200;
  private prevUpgradeAt = 0;
  /** Цена следующего улучшения в очках; растёт после каждого. */
  private upgradeStep = 1200;
  private boss: Bird | null = null;
  private minionT = 0;
  private raidT = 6;
  private bossKind: BossKind = 0;
  private abilT = 0;
  private windupT = 0;
  private windupHits = 0;
  private bossStagger = 0;
  private shockT = 0;
  private poops: Bomb[] = [];
  /** Ружьё заклинило, сек. */
  private jamT = 0;
  private bombTarget: Player = 'p1';
  /** Раскрутка стволов минигана. */
  private spin = 0;
  /** Раскрутка минигана 0..1: стреляет только раскрученным. */
  private spinUp = 0;
  /** Увод ствола от очереди. */
  private heat = 0;
  private grain = 0;       // сколько зерна унесли за раунд
  private upgradesDue = 0;
  private rareDue = 0;
  private fireCd = 0;

  /** Стартовые параметры зависят от оружия, надетого в магазине. */
  private static baseMods(weapon = ''): Mods {
    // Пистолет — стартовое оружие: точный и быстро заряжается, но слабый.
    const m: Mods = { pellets: 1, spread: 0.012, reload: 0.9, mag: 7, pierce: 0, auto: false,
      explosive: false, scoreMul: 1, slow: 1, dmg: 1, through: true,
      rate: 0.38, crit: 0, coinBonus: 0, hitPad: 0, secondWind: false, weapon, bullet: true,
      farDmg: 0.6, aimTol: 30, aimRange: 150, bloom: 0, bloomMax: 0, kick: 12 };
    if (weapon === 'gun_double') {
      // + залп накрывает стаю и рвёт вблизи; − всего два патрона, вдали почти
      //   не бьёт, и целиться надо точно: в стороне от прицела урон тает.
      Object.assign(m, { pellets: 9, spread: 0.085, mag: 2, reload: 1.1, rate: 0.3, dmg: 1, pierce: 2,
        through: false, bullet: false, farDmg: 0.2, aimTol: 12, aimRange: 70, kick: 30 });
    } else if (weapon === 'gun_rifle') {
      // + убойная пуля на любую дальность, шьёт троих, криты; − медленная, сильная отдача.
      Object.assign(m, { spread: 0, mag: 4, reload: 1.3, rate: 0.7, dmg: 8, pierce: 2, crit: 0.2,
        farDmg: 1, kick: 34 });
    } else if (weapon === 'gun_smg') {
      // + очередь и большой магазин; − ствол уводит, вдали слабее.
      Object.assign(m, { spread: 0.02, mag: 24, reload: 1.3, rate: 0.11, dmg: 1.6, auto: true,
        farDmg: 0.65, bloom: 0.012, bloomMax: 0.07, kick: 5 });
    } else if (weapon === 'gun_mini') {
      // + шквал, лента на 120, пуля шьёт двоих; − раскрутка, разброс, долгая зарядка.
      Object.assign(m, { spread: 0.04, mag: 120, reload: 2.6, rate: 0.045, dmg: 1.5, pierce: 1, auto: true,
        farDmg: 0.75, bloom: 0.004, bloomMax: 0.035, kick: 3 });
    }
    return m;
  }
  addTime(sec: number) { this.timeLeft = Math.min(this.timeLeft + sec, 90); }
  private reloading = 0;
  private emptyTimer = 0;
  private holdTime = 0;
  private score = 0;
  private streak = 0;
  private misses = 0;
  private kills = 0;
  private wave = 1;
  private waveTimer = 0;
  private waveBanner = 0;
  private timeLeft = 60;
  private over = false;
  private overTimer = 0;
  private t = 0;
  private hitMark = 0;

  /**
   * Во сколько ширин экрана превращается единичная дельта пера.
   *
   * Прицел ведут как ствол пушки: перо — относительный указатель, а не
   * рычаг скорости. Инерции и возврата к центру здесь быть не должно,
   * иначе невозможно навестись на точку и удержать её.
   */
  private static readonly AIM_GAIN = 1.0;
  private static readonly PELLET_SPEED = 2600;
  /** Щедрость попадания: в воздухе пером целиться труднее, чем мышью. */
  private static readonly HIT_PAD = 5;

  private onEvent = (kind: string) => {
    if (this.over || this.ctxRef?.scene !== 'hunt') return;
    if (this.shell.phase !== 'playing') return;
    // Стреляем по НАЖАТИЮ. Раньше выстрел шёл по отпусканию кнопки —
    // до полусекунды задержки, за которую птица улетала из прицела.
    if (kind !== 'button_down') return;
    if (this.choosing) { if (this.choosing.t > 0.4) this.pick(this.hovered()); }
    else this.wantShot = true;
  };
  private wantShot = false;
  private bound = false;
  private onTap = (x: number, _y: number): boolean => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== 'hunt' || this.shell.phase !== 'playing' || !this.choosing) return false;
    if (this.choosing.t > 0.3) this.pick(clamp(Math.floor(x * 3), 0, this.choosing.options.length - 1));
    return true;
  };

  /** Какая карточка под прицелом. */
  private hovered() {
    const n = this.choosing?.options.length ?? 1;
    return clamp(Math.floor((this.aim.x / this.arenaW) * n), 0, n - 1);
  }

  /** rare — награда за золотую птицу или вожака: только редкие и выше. */
  private openChoice(rare: boolean) {
    const pool = UPGRADES.filter(u => (this.taken[u.id] ?? 0) < u.max && (!rare || u.tier >= 2)
      && (this.canUpgrade(u, this.mods) || (this.peer.ready && this.canUpgrade(u, this.peerMods))));
    if (!pool.length) return false;
    // Три разных варианта; чем реже улучшение, тем меньше шанс его увидеть.
    const picks: Upgrade[] = [];
    while (picks.length < 3 && pool.length) {
      let total = 0;
      for (const u of pool) total += TIERS[u.tier].weight;
      let roll = this.rng() * total;
      let i = 0;
      for (; i < pool.length - 1; i++) { roll -= TIERS[pool[i].tier].weight; if (roll <= 0) break; }
      picks.push(pool[i]);
      pool.splice(i, 1);
    }
    picks.sort((x, y) => x.tier - y.tier);
    pool.length = 0;
    pool.push(...picks);
    this.choosing = { options: pool.slice(0, 3), rare, t: 0 };
    this.ctxRef?.audio.win();
    return true;
  }

  private pick(i: number) {
    const ch = this.choosing;
    const ctx = this.ctxRef;
    if (!ch || !ctx) return;
    const u = ch.options[i];
    if (!u) return;
    this.taken[u.id] = (this.taken[u.id] ?? 0) + 1;
    this.upgradeLog += String.fromCharCode(97 + UPGRADES.indexOf(u));
    if (u.id === 'time') u.apply(this.mods, this);
    this.mods = this.modsFromLog(this.mods.weapon, this.upgradeLog);
    this.peerMods = this.modsFromLog(this.peerMods.weapon, this.upgradeLog);
    this.maxAmmo = this.mods.mag;
    this.refill();
    this.choosing = null;
    this.wantShot = false;
    ctx.audio.pickup();
    ctx.input.vibrate(25, 0.55);
    ctx.r.flash(TIERS[u.tier].color, 0.2);
  }

  private canUpgrade(u: Upgrade, m: Mods) {
    switch (u.id) {
      case 'auto': return !m.auto;
      case 'pellets':
      case 'bigshot': return !m.bullet;
      case 'choke': return m.weapon !== '' && m.weapon !== 'gun_rifle';
      case 'range': return m.farDmg < 1;
      default: return true;
    }
  }

  private modsFromLog(weapon: string, log: string) {
    const mods = BirdHunt.baseMods(weapon);
    for (let i = 0; i < log.length; i++) {
      const u = UPGRADES[log.charCodeAt(i) - 97];
      if (u && u.id !== 'time' && this.canUpgrade(u, mods)) u.apply(mods, this);
    }
    return mods;
  }

  private refill() {
    this.ammo = this.maxAmmo;
    this.reloading = 0;
    this.emptyTimer = 0;
  }
  private muzzle = 0;
  private clouds: { x: number; y: number; s: number; v: number }[] = [];
  private bgCanvas: HTMLCanvasElement | null = null;
  private bgW = 0;
  private bgH = 0;
  private bgFlock: { x: number; y: number; s: number; sp: number; ph: number }[] = [];
  private glints: { x: number; y: number; len: number; ph: number; sp: number }[] = [];
  private reeds: { x: number; h: number; lean: number; cattail: boolean; ph: number; layer: 0 | 1 }[] = [];
  private motes: { x: number; y: number; ph: number; sp: number; r: number }[] = [];
  private shell = new Shell('hunt', () => this.restart(), () => { this.over = false; this.overTimer = 0; this.timeLeft = 25; this.wantShot = false; });
  private ctxRef: SceneContext | null = null;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    duel.on(this.onDuel);
    this.restart();
  }

  exit() {
    duel.off(this.onDuel);
    this.ctxRef = null;
    this.wantShot = false;
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.room = duel.connected ? (duel.isHost ? 'host' : 'guest') : 'solo';
    this.roundSeed = duel.seed;
    this.arenaW = Math.max(1, ctx.w); this.arenaH = Math.max(1, ctx.h);
    this.rng = makeRng(this.room === 'solo' ? (Date.now() & 0xffff) | 1 : this.roundSeed);
    this.birds.length = 0; this.pellets.length = 0;
    this.aim.reset(this.arenaW / 2, this.arenaH * 0.42);
    this.ax = this.aim.x; this.ay = this.aim.y;
    this.recoil = 0; this.kick = 0; this.muzzle = 0; this.hitMark = 0;
    this.outgoing = 0; this.lastPeerAim = -1; this.lastPeerShot = -1;
    this.lastPeerEvent = -1;
    this.lastSnapshot = -1; this.snapshotAt = 0; this.snapshotClock = 1 / 18;
    this.hostPhase = 0; this.roundCoins = 0; this.upgradeLog = '';
    this.peer = { ready: false, ax: 0.5, ay: 0.42, tx: 0.5, ty: 0.42, muzzle: 0, kick: 0, recoil: 0, spin: 0, heat: 0 };
    this.peerMods = BirdHunt.baseMods();
    this.clouds.length = 0;
    for (let i = 0; i < 7; i++) {
      this.clouds.push({
        x: this.rng() * 1.2 - 0.1, y: 0.06 + this.rng() * 0.36,
        s: 0.5 + this.rng(), v: 0.004 + this.rng() * 0.01,
      });
    }
    this.initMarsh();
    this.mods = BirdHunt.baseMods(equipped(ctx.save, 'weapon')); this.taken = {};
    this.t = 0; this.heat = 0; this.spinUp = 0; this.spin = 0;
    this.poops.length = 0; this.jamT = 0; this.bossKind = 0; this.bombTarget = 'p1';
    this.windupT = 0; this.windupHits = 0; this.abilT = 0; this.bossStagger = 0; this.shockT = 0;
    this.maxAmmo = this.mods.mag;
    this.intermission = 0; this.choosing = null; this.fireCd = 0; this.usedWind = false;
    this.nextUpgradeAt = 1200; this.prevUpgradeAt = 0; this.upgradeStep = 1200;
    this.upgradesDue = 0; this.rareDue = 0; this.boss = null; this.minionT = 0;
    this.raidT = 6; this.grain = 0;
    this.ammo = this.maxAmmo; this.reloading = 0; this.emptyTimer = 0; this.holdTime = 0;
    this.score = 0; this.streak = 0; this.misses = 0; this.kills = 0;
    this.wave = 1; this.waveTimer = 0; this.waveBanner = 1.6;
    this.timeLeft = owns(ctx.save, 'hunt_time') ? 70 : 60;
    this.over = false; this.overTimer = 0;
    this.wantShot = false;

    if (!this.bound) { ctx.input.onEvent(this.onEvent); ctx.input.onTap(this.onTap); this.bound = true; }
    // Эти игры рисуются прямо в экранных координатах, поэтому камеру ставим
    // в центр вида — тогда camera() даёт тождественное преобразование и
    // при этом продолжает работать тряска.
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    if (this.room !== 'guest') this.spawnWave();
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  private event(data: Record<string, unknown>) {
    if (this.room !== 'solo') duel.sendEvent({ ...data, seed: this.roundSeed, n: ++this.outgoing });
  }

  private acceptPeer(ax: number, ay: number, wpn: Weapon) {
    if (!this.peer.ready) {
      this.peer.ax = ax;
      this.peer.ay = ay;
    }
    this.peer.ready = true;
    this.peer.tx = ax;
    this.peer.ty = ay;
    if (wpn !== this.peerMods.weapon) this.peerMods = this.modsFromLog(wpn, this.upgradeLog);
  }

  private sendSnapshot(dt: number) {
    this.snapshotClock += dt;
    if (this.snapshotClock < 1 / 18) return;
    this.snapshotClock %= 1 / 18;
    const w = this.arenaW, h = this.arenaH;
    const phase = this.over ? 4 : this.shell.phase !== 'playing' ? 0 : this.choosing ? 3 : this.intermission > 0 ? 2 : 1;
    duel.sendState({
      k: 'flock', seed: this.roundSeed, n: ++this.outgoing, w, h, u: this.upgradeLog,
      ax: netAim(this.ax, w), ay: netAim(this.ay, h), wpn: this.mods.weapon,
      hud: [phase, this.wave, Math.round(this.timeLeft * 100), this.score, this.streak, this.kills, this.misses,
        this.grain, this.nextUpgradeAt, this.prevUpgradeAt, this.roundCoins, this.bossKind,
        Math.round(this.windupT * 100), this.windupHits, Math.round(this.shockT * 100), Math.round(this.jamT * 100)],
      // Signed thousandths let birds enter/leave either edge of the host arena.
      f: this.birds.map(b => [b.kind, packed(b.x, w), packed(b.y, h), Math.round(b.vx), Math.round(b.vy),
        Math.round(b.flap % TAU * 100), Math.round(b.hp * 10), b.maxHp, b.r,
        b.raid | (b.falling ? 4 : 0) | (b.hurt > 0 ? 8 : 0), b.armor ?? 0,
        b.falling ? Math.round(b.spin * 100) : packed(b.tx, w)]),
      b: this.poops.map(p => [packed(p.x, w), packed(p.y, h), Math.round(p.vx), Math.round(p.vy)]),
    }, 45);
  }

  private receiveSnapshot(ctx: SceneContext, m: Record<string, unknown>, n: number) {
    const { w, h, f, b, hud, u, ax, ay, wpn } = m;
    if (n <= this.lastSnapshot || !finite(w) || !finite(h) || w < 1 || h < 1 || !unit(ax) || !unit(ay) || !isWeapon(wpn)
      || typeof u !== 'string' || !/^[a-z]{0,200}$/.test(u) || !Array.isArray(f) || f.length > 14
      || !Array.isArray(b) || b.length > 1 || !numbers(hud, 16)) return;
    const [phase, wave, time, score, streak, kills, misses, grain, nextAt, prevAt, coins,
      bossKind, windup, hits, shock, jam] = hud;
    if (!Number.isInteger(phase) || phase < 0 || phase > 4 || wave < this.wave || coins < this.roundCoins
      || (bossKind !== 0 && bossKind !== 1 && bossKind !== 2)) return;

    const birds: Bird[] = [];
    for (const row of f) {
      if (!numbers(row, 12)) return;
      const [kind, x, y, vx, vy, flap, hp, maxHp, r, flags, armor, extra] = row;
      const raid = flags & 3, falling = (flags & 4) !== 0;
      if (!isBirdKind(kind) || raid === 3 || r <= 0 || maxHp <= 0) return;
      birds.push({ kind, x: x * w / 1000, y: y * h / 1000, vx, vy, flap: flap / 100,
        hp: hp / 10, maxHp, r, armor, alive: !falling, falling, entered: true, panic: 0,
        raid: raid === 1 || raid === 2 ? raid : 0, hurt: flags & 8 ? 0.15 : 0,
        spin: falling ? extra / 100 : 0, tx: falling ? 0 : extra * w / 1000 });
    }
    const bombs: Bomb[] = [];
    for (const row of b) {
      if (!numbers(row, 4)) return;
      bombs.push({ x: row[0] * w / 1000, y: row[1] * h / 1000, vx: row[2], vy: row[3], alive: true });
    }

    this.lastSnapshot = n;
    this.snapshotAt = performance.now();
    if (w !== this.arenaW || h !== this.arenaH) {
      this.aim.reset(this.aim.x * w / this.arenaW, this.aim.y * h / this.arenaH);
      this.arenaW = w; this.arenaH = h;
      this.ax = this.aim.x; this.ay = this.aim.y;
    }
    this.birds = birds;
    this.poops = bombs;
    this.boss = birds.find(bird => bird.alive && bird.kind === 4) ?? null;
    if ((phase === 2 || phase === 3) && this.hostPhase === 1) this.startReload(ctx);
    this.hostPhase = phase;
    if (wave !== this.wave) this.waveBanner = 1.6;
    if (time > 0 && time <= 500 && Math.ceil(time / 100) < Math.ceil(this.timeLeft)) ctx.audio.beep(false);
    this.wave = wave; this.score = score; this.streak = streak; this.timeLeft = time / 100;
    this.kills = kills; this.misses = misses; this.grain = grain;
    this.nextUpgradeAt = nextAt; this.prevUpgradeAt = prevAt;
    ctx.save.coins += coins - this.roundCoins;
    this.roundCoins = coins;
    this.bossKind = bossKind; this.windupT = windup / 100; this.windupHits = hits;
    this.shockT = shock / 100; this.jamT = jam / 100;
    if (u !== this.upgradeLog) {
      this.upgradeLog = u;
      this.mods = this.modsFromLog(this.mods.weapon, u);
      this.peerMods = this.modsFromLog(wpn, u);
      this.maxAmmo = this.mods.mag;
      this.refill();
      ctx.audio.pickup();
    }
    this.acceptPeer(ax, ay, wpn);
    if (phase === 4 && !this.over) { this.over = true; ctx.audio.fail(); }
  }

  private onDuel = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    const { t, k, n, ax, ay, wpn } = m;
    if (!ctx || ctx.scene !== this.name || !duel.connected || this.room === 'solo' || m.game !== this.name
      || m.seed !== this.roundSeed || this.roundSeed !== duel.seed || !finite(n) || !Number.isSafeInteger(n)) return;
    if (this.room === 'host') {
      if (!unit(ax) || !unit(ay) || !isWeapon(wpn)) return;
      if (t === 'state' && k === 'aim' && n > this.lastPeerAim) {
        this.lastPeerAim = n;
        this.acceptPeer(ax, ay, wpn);
      } else if (t === 'evt' && k === 'shot' && n > this.lastPeerShot) {
        this.lastPeerShot = n;
        if (this.shell.phase !== 'playing' || this.over || this.choosing || this.intermission > 0 || this.jamT > 0) return;
        if (n > this.lastPeerAim) { this.lastPeerAim = n; this.acceptPeer(ax, ay, wpn); }
        const mods = this.peerMods.weapon === wpn ? this.peerMods : this.modsFromLog(wpn, this.upgradeLog);
        this.authoritativeShot(ctx, 'p2', ax * this.arenaW, ay * this.arenaH, mods, this.peer.heat);
        this.peer.heat = Math.min(mods.bloomMax, this.peer.heat + mods.bloom);
      }
      return;
    }

    if (t === 'state' && k === 'flock') { this.receiveSnapshot(ctx, m, n); return; }
    if (t !== 'evt' || this.lastSnapshot < 0 || n <= this.lastPeerEvent) return;
    const { p, x, y, info } = m;
    if (k === 'fire' && (p === 'p1' || p === 'p2') && unit(ax) && unit(ay) && isWeapon(wpn) && numbers(info, 4)) {
      const [seed, pellets, spread, heat] = info;
      if (!Number.isInteger(pellets) || pellets < 1 || pellets > 17 || spread < 0 || spread > 0.1 || heat < 0 || heat > 0.1) return;
      const mods = p === 'p1' ? this.peerMods : this.mods;
      const sx = ax * this.arenaW, sy = ay * this.arenaH;
      const gear = mods.weapon === wpn ? mods : this.modsFromLog(wpn, this.upgradeLog);
      this.launchShot(p, sx, sy, gear, seed, pellets, spread, heat);
      if (p === 'p1') {
        if (n > this.lastSnapshot) this.acceptPeer(ax, ay, wpn);
        this.showShot(ctx, p, sx, sy, gear);
      }
    } else if ((k === 'hit' || k === 'kill') && (p === 'p1' || p === 'p2') && finite(x) && finite(y) && numbers(info, 6)) {
      const [kind, r, flags, armor, gain, raid] = info;
      if (!isBirdKind(kind) || r <= 0 || (raid !== 0 && raid !== 1 && raid !== 2)) return;
      this.showImpact(ctx, { p, x: x * this.arenaW / 1000, y: y * this.arenaH / 1000, kind, r, flags, armor, gain, raid });
    } else if (k === 'cue' && isCue(m.cue) && finite(x) && finite(y)) {
      this.showCue(ctx, m.cue, x * this.arenaW / 1000, y * this.arenaH / 1000);
    } else if (k === 'wave' && finite(m.wave) && Number.isInteger(m.wave)) {
      if (m.wave > this.wave) { this.wave = m.wave; this.waveBanner = 1.6; }
    } else return;
    this.lastPeerEvent = n;
  };

  private initMarsh() {
    const mrng = makeRng(2026);
    this.bgFlock.length = 0;
    for (let i = 0; i < 6; i++) {
      this.bgFlock.push({
        x: 0.1 + i * 0.032 + mrng() * 0.012,
        y: 0.22 + Math.abs(i - 2.5) * 0.018 + mrng() * 0.01,
        s: 0.75 + mrng() * 0.35,
        sp: 0.008 + mrng() * 0.003,
        ph: mrng() * TAU,
      });
    }
    this.glints.length = 0;
    for (let i = 0; i < 24; i++) {
      const nearSun = i < 14;
      this.glints.push({
        x: nearSun ? 0.62 + (mrng() - 0.5) * 0.24 : 0.06 + mrng() * 0.88,
        y: 0.745 + mrng() * 0.16,
        len: nearSun ? 10 + mrng() * 24 : 7 + mrng() * 16,
        ph: mrng() * TAU,
        sp: 1.6 + mrng() * 2.2,
      });
    }
    this.reeds.length = 0;
    for (let i = 0; i < 68; i++) {
      const u = i / 67;
      // Гуще по краям, ниже и реже в центре у ствола
      const edge = Math.abs(u - 0.5) * 2;
      const layer: 0 | 1 = i % 3 === 0 ? 1 : 0;
      this.reeds.push({
        x: u + (mrng() - 0.5) * 0.018,
        h: (layer === 1 ? 26 : 18) + edge * 22 + mrng() * 14,
        lean: (mrng() - 0.5) * 8,
        cattail: mrng() < (edge > 0.35 ? 0.34 : 0.12),
        ph: mrng() * TAU,
        layer,
      });
    }
    this.motes.length = 0;
    for (let i = 0; i < 12; i++) {
      this.motes.push({
        x: 0.06 + mrng() * 0.88,
        y: 0.76 + mrng() * 0.16,
        ph: mrng() * TAU,
        sp: 0.9 + mrng() * 1.1,
        r: 1.1 + mrng() * 1.1,
      });
    }
  }

  private ensureMarshBackdrop(w: number, h: number) {
    if (this.bgCanvas && this.bgW === w && this.bgH === h) return;
    if (!this.bgCanvas) this.bgCanvas = document.createElement('canvas');
    this.bgCanvas.width = Math.max(1, Math.round(w));
    this.bgCanvas.height = Math.max(1, Math.round(h));
    this.bgW = w;
    this.bgH = h;
    const g = this.bgCanvas.getContext('2d');
    if (!g) return;

    const srng = makeRng(7331);
    const horizonY = h * 0.725;
    const sunX = w * 0.76;
    const sunY = h * 0.635;

    // 1. Атмосферное небо рассветных плавней: глубокий прусский верх -> чистая бирюза -> тёплый горизонт
    const sky = g.createLinearGradient(0, 0, 0, horizonY + 12);
    sky.addColorStop(0, PALETTE.ink);
    sky.addColorStop(0.28, '#1E465A');
    sky.addColorStop(0.56, '#3E7282');
    sky.addColorStop(0.8, '#9AB6AA');
    sky.addColorStop(0.93, '#E3AC72');
    sky.addColorStop(1, '#F3CD92');
    g.fillStyle = sky;
    g.fillRect(0, 0, w, horizonY + 14);

    // 2. Низкое солнце и мягкое свечение без попиксельного шума
    const sunGlow = g.createRadialGradient(sunX, sunY, 8, sunX, sunY, Math.max(w, h) * 0.36);
    sunGlow.addColorStop(0, 'rgba(255, 246, 214, 0.92)');
    sunGlow.addColorStop(0.16, 'rgba(255, 214, 150, 0.52)');
    sunGlow.addColorStop(0.45, 'rgba(255, 174, 115, 0.18)');
    sunGlow.addColorStop(1, 'rgba(255, 174, 115, 0)');
    g.fillStyle = sunGlow;
    g.fillRect(0, 0, w, horizonY + 30);

    // Мягкие рассветные лучи
    g.save();
    g.translate(sunX, sunY);
    for (let i = 0; i < 5; i++) {
      const ang = -Math.PI * 0.85 + i * 0.24;
      const len = Math.max(w, h) * 0.48;
      const ray = g.createLinearGradient(0, 0, Math.cos(ang) * len, Math.sin(ang) * len);
      ray.addColorStop(0, 'rgba(255, 232, 184, 0.12)');
      ray.addColorStop(1, 'rgba(255, 232, 184, 0)');
      g.fillStyle = ray;
      g.beginPath();
      g.moveTo(0, 0);
      g.lineTo(Math.cos(ang - 0.06) * len, Math.sin(ang - 0.06) * len);
      g.lineTo(Math.cos(ang + 0.06) * len, Math.sin(ang + 0.06) * len);
      g.closePath();
      g.fill();
    }
    g.restore();

    // Солнечный диск
    g.fillStyle = '#FFF3D4';
    g.beginPath();
    g.arc(sunX, sunY, Math.min(24, Math.max(16, w * 0.032)), 0, TAU);
    g.fill();

    // 3. Дальний туманный гребень плавней
    g.fillStyle = '#5B7C8B';
    g.beginPath();
    g.moveTo(0, horizonY + 12);
    for (let x = 0; x <= w + 18; x += 18) {
      const ridge = horizonY - 18 - Math.sin(x * 0.0065 + 0.9) * 14 - Math.sin(x * 0.017 + 2.1) * 6;
      g.lineTo(x, ridge);
    }
    g.lineTo(w, horizonY + 12);
    g.closePath();
    g.fill();

    // 4. Средний план: разнородные силуэты ив, ольхи и сосен на островах
    const treeBase = horizonY - 2;
    g.fillStyle = '#2B4C59';
    g.beginPath();
    g.moveTo(0, horizonY + 14);
    for (let x = -10; x <= w + 20; x += 14) {
      const u = x / Math.max(1, w);
      const island = Math.sin(u * 9.5 + 0.6) * 5 + Math.sin(u * 21) * 2.5;
      g.lineTo(x, treeBase - 4 + island);
    }
    g.lineTo(w, horizonY + 14);
    g.closePath();
    g.fill();

    // Органичные кроны деревьев и кустарника
    for (let x = 8; x < w; x += 18 + srng() * 14) {
      const u = x / Math.max(1, w);
      const base = treeBase + Math.sin(u * 9.5 + 0.6) * 5;
      const kindRoll = srng();
      g.fillStyle = kindRoll < 0.5 ? '#264653' : '#2E5260';
      if (kindRoll < 0.55) {
        // Плакучая ива / ольха
        const rw = 10 + srng() * 12;
        const rh = 11 + srng() * 12;
        g.beginPath();
        g.ellipse(x, base - rh * 0.55, rw, rh * 0.65, 0, 0, TAU);
        g.ellipse(x - rw * 0.45, base - rh * 0.35, rw * 0.6, rh * 0.45, 0, 0, TAU);
        g.ellipse(x + rw * 0.45, base - rh * 0.35, rw * 0.6, rh * 0.45, 0, 0, TAU);
        g.fill();
      } else if (kindRoll < 0.85) {
        // Высокая болотная сосна / ель с неровной кроной
        const th = 22 + srng() * 16;
        const tw = 6 + srng() * 4;
        g.beginPath();
        g.moveTo(x - tw, base);
        g.lineTo(x - tw * 0.55, base - th * 0.48);
        g.lineTo(x - tw * 0.8, base - th * 0.44);
        g.lineTo(x, base - th);
        g.lineTo(x + tw * 0.8, base - th * 0.44);
        g.lineTo(x + tw * 0.55, base - th * 0.48);
        g.lineTo(x + tw, base);
        g.closePath();
        g.fill();
      } else {
        // Низкий кустарник
        g.beginPath();
        g.ellipse(x, base - 4, 14 + srng() * 8, 6 + srng() * 4, 0, Math.PI, TAU);
        g.fill();
      }
    }

    // 5. Водная гладь плавней
    const water = g.createLinearGradient(0, horizonY, 0, h);
    water.addColorStop(0, '#5E7B7F');
    water.addColorStop(0.22, '#2B5361');
    water.addColorStop(0.6, '#183746');
    water.addColorStop(1, '#102532');
    g.fillStyle = water;
    g.fillRect(0, horizonY, w, h - horizonY);

    // Тёплая солнечная дорожка на воде
    const sunWater = g.createRadialGradient(sunX, horizonY + 8, 4, sunX, horizonY + 30, w * 0.24);
    sunWater.addColorStop(0, 'rgba(255, 224, 160, 0.52)');
    sunWater.addColorStop(0.45, 'rgba(240, 178, 110, 0.2)');
    sunWater.addColorStop(1, 'rgba(240, 178, 110, 0)');
    g.fillStyle = sunWater;
    g.fillRect(0, horizonY, w, h - horizonY);

    // Отражения дальних островов и полоса утреннего тумана у кромки
    g.fillStyle = 'rgba(22, 46, 58, 0.38)';
    for (let x = 0; x < w; x += 24) {
      const rw = 14 + srng() * 20;
      const ry = horizonY + 4 + srng() * 12;
      g.fillRect(x, ry, rw, 2 + srng() * 2.5);
    }
    const mist = g.createLinearGradient(0, horizonY - 10, 0, horizonY + 14);
    mist.addColorStop(0, 'rgba(218, 236, 228, 0)');
    mist.addColorStop(0.5, 'rgba(218, 236, 228, 0.22)');
    mist.addColorStop(1, 'rgba(218, 236, 228, 0)');
    g.fillStyle = mist;
    g.fillRect(0, horizonY - 10, w, 24);

    // Дальняя полоска камыша у кромки воды
    g.strokeStyle = '#1D3944';
    g.lineWidth = 1.4;
    g.beginPath();
    for (let x = 4; x < w; x += 7 + srng() * 7) {
      const rh = 6 + srng() * 11;
      g.moveTo(x, horizonY + 4);
      g.lineTo(x + (srng() - 0.5) * 4, horizonY + 4 - rh);
    }
    g.stroke();
  }
  private spawnWave() {
    // Каждая пятая волна — босс: он один, но зовёт подмогу.
    if (this.room === 'host') this.event({ k: 'wave', wave: this.wave });
    if (this.wave % 5 === 0) { this.spawnBoss(); return; }
    const w = this.arenaW, h = this.arenaH;
    const count = Math.min(3 + this.wave * 2, 14);
    // С каждыми тремя волнами птицы крепче на одно попадание.
    const tough = Math.floor((this.wave - 1) / 3);
    const fromLeft = this.rng() < 0.5;
    const baseY = lerp(h * 0.18, h * 0.5, this.rng());
    // Раз в четыре волны в стае летит золотая птица — за неё редкое улучшение.
    const gold = this.wave % 4 === 3 ? Math.floor(this.rng() * count) : -1;
    const isCoop = this.room === 'host';
    for (let i = 0; i < count; i++) {
      const kind: 0 | 1 | 2 | 3 | 4 | 5 = i === gold ? 3
        : (isCoop && this.rng() < 0.22 && this.wave > 1) ? 5 // бронированный ворон только в коопе
        : this.rng() < 0.15 && this.wave > 2 ? 2
        : this.rng() < 0.25 + this.wave * 0.03 ? 1 : 0;
      const speed = kind === 3 ? 330 : kind === 5 ? 190 + this.wave * 10 : kind === 1 ? 250 + this.wave * 12 : kind === 2 ? 105 : 150 + this.wave * 8;
      // Стая входит клином: птицы растянуты за краем экрана и влетают по очереди.
      const back = 40 + i * 34 + this.rng() * 20;
      const hp = kind === 5 ? 2 + tough : kind === 2 ? 3 + tough * 2 : kind === 3 ? 2 : 1 + tough;
      this.birds.push({
        x: fromLeft ? -back : w + back,
        y: clamp(baseY + (this.rng() * 2 - 1) * h * 0.2, h * 0.1, h * 0.68),
        r: kind === 5 ? 20 : kind === 2 ? 24 : kind === 1 || kind === 3 ? 13 : 16,
        vx: fromLeft ? speed : -speed,
        vy: (this.rng() * 2 - 1) * 30,
        flap: this.rng() * TAU,
        hp,
        maxHp: hp,
        armor: kind === 5 ? (2 + Math.floor(this.wave / 3)) : 0,
        kind,
        alive: true,
        panic: 0,
        entered: false,
        falling: false, spin: 0, hurt: 0, raid: 0, tx: 0,
      });
    }
  }

  private spawnBoss() {
    const hp = 70 + this.wave * 12;
    const kind = (Math.floor(this.wave / 5) - 1) % 3;
    this.bossKind = kind === 1 ? 1 : kind === 2 ? 2 : 0;
    this.abilT = BOSS_ATTACKS[this.bossKind].first;
    this.windupT = 0; this.windupHits = 0; this.bossStagger = 0;
    this.poops.length = 0;
    const b: Bird = {
      x: -70, y: this.arenaH * 0.28, r: 44, vx: 110, vy: 0, flap: 0, hp, maxHp: hp, kind: 4,
      alive: true, panic: 0, entered: false, falling: false, spin: 0, hurt: 0, raid: 0, tx: 0,
    };
    this.birds.push(b);
    this.boss = b;
    this.minionT = 2.5;
  }

  private gunX(player: Player) {
    return this.arenaW * (this.room === 'solo' ? 0.5 : player === 'p1' ? 0.33 : 0.67);
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!duel.connected) {
      if (this.room === 'guest') { this.restart(); return; }
      if (this.room === 'host') { this.room = 'solo'; this.peer.ready = false; }
    }
    const playing = this.shell.update(ctx, dt);
    if (!playing) this.wantShot = false;
    else if (this.over) {
      this.overTimer += dt;
      if (this.overTimer > 1) this.shell.finish(ctx, {
        get title() { return t('ОХОТА ОКОНЧЕНА'); }, score: this.score,
        note: t("сбито {0} · упущено {1} · зерна унесли {2}", { 0: (this.kills), 1: (this.misses), 2: (this.grain) }),
      });
    } else {
      this.t += dt;
      this.updateAim(ctx, dt);
      this.updateVisuals(dt);
      if (this.room === 'guest') {
        this.updateGun(ctx, dt, this.hostPhase === 1);
        this.updatePellets(ctx, dt);
      } else this.updateAuthority(ctx, dt);
    }
    if (this.room === 'host') this.sendSnapshot(dt);
    else if (this.room === 'guest' && !this.over) {
      this.snapshotClock += dt;
      if (this.snapshotClock >= 0.045) {
        this.snapshotClock = 0;
        duel.sendState({ k: 'aim', seed: this.roundSeed, n: ++this.outgoing,
          ax: netAim(this.ax, this.arenaW), ay: netAim(this.ay, this.arenaH), wpn: this.mods.weapon }, 45);
      }
    }
  }

  private updateAim(ctx: SceneContext, dt: number) {
    const { pen } = ctx;
    const w = this.arenaW, h = this.arenaH;
    const d = ctx.input.consumeDelta();
    if (pen.hover && pen.hoverDistance < 0.45 && pen.source === 'native') {
      this.aim.follow(pen.hoverX * w, pen.hoverY * h, dt);
    } else {
      this.aim.move(d.dx * w * BirdHunt.AIM_GAIN, d.dy * h * BirdHunt.AIM_GAIN, dt, 16, 16, w - 16, h - 44);
    }
    // Pressure waves perturb the actual shot, not the underlying pen position.
    const charge = this.bossKind === 1 && this.windupT > 0 ? 1 - this.windupT / BOSS_ATTACKS[1].windup : 0;
    const shake = charge > 0 ? 2 + 9 * charge : this.shockT * 18;
    this.ax = clamp(this.aim.x + Math.sin(this.t * 46) * shake, 0, w);
    this.ay = clamp(this.aim.y + Math.cos(this.t * 63) * shake * 0.6, 0, h);
  }

  private updateVisuals(dt: number) {
    this.kick = damp(this.kick, 0, 0.07, dt);
    this.recoil = damp(this.recoil, 0, 0.08, dt);
    this.muzzle = damp(this.muzzle, 0, 0.04, dt);
    if (this.peer.ready) {
      this.peer.ax = damp(this.peer.ax, this.peer.tx, 0.03, dt);
      this.peer.ay = damp(this.peer.ay, this.peer.ty, 0.03, dt);
    }
    this.peer.kick = damp(this.peer.kick, 0, 0.07, dt);
    this.peer.recoil = damp(this.peer.recoil, 0, 0.08, dt);
    this.peer.muzzle = damp(this.peer.muzzle, 0, 0.04, dt);
    if (this.peerMods.weapon === 'gun_mini') this.peer.spin += dt * (2 + this.peer.muzzle * 60);
    this.peer.heat = Math.max(0, this.peer.heat - dt * 0.12);
    this.shockT = Math.max(0, this.shockT - dt);
    this.hitMark = Math.max(0, this.hitMark - dt);
    this.waveBanner = Math.max(0, this.waveBanner - dt);
    for (const c of this.clouds) {
      c.x += c.v * dt;
      if (c.x > 1.25) c.x = -0.25;
    }
  }

  private updateGun(ctx: SceneContext, dt: number, canShoot: boolean) {
    const held = ctx.pen.button;
    this.holdTime = held ? this.holdTime + dt : 0;
    this.fireCd -= dt;
    if (this.reloading > 0) {
      this.reloading -= dt;
      if (this.reloading <= 0) { this.refill(); ctx.audio.pickup(); ctx.input.vibrate(10, 0.35); }
    } else {
      if (!this.mods.auto && this.holdTime > 0.45) this.startReload(ctx);
      if (this.ammo === 0) {
        this.emptyTimer += dt;
        if (this.emptyTimer > 0.25) this.startReload(ctx);
      }
    }
    if (canShoot && (this.wantShot || (this.mods.auto && held)) && this.reloading <= 0 && this.fireCd <= 0
      && this.jamT <= 0 && (this.mods.weapon !== 'gun_mini' || this.spinUp >= 1)) {
      if (this.ammo > 0) this.fire(ctx);
      else if (this.wantShot) this.startReload(ctx);
    }
    this.wantShot = false;
    this.spinUp = clamp(this.spinUp + (held && this.reloading <= 0 ? dt / 0.5 : -dt / 0.6), 0, 1);
    if (this.mods.weapon === 'gun_mini') this.spin += dt * (2 + this.spinUp * 30);
    this.heat = Math.max(0, this.heat - dt * 0.12);
  }

  private updateAuthority(ctx: SceneContext, dt: number) {
    if (this.choosing) this.choosing.t += dt;
    const active = this.intermission <= 0 && !this.choosing;
    const before = this.timeLeft;
    if (active) this.timeLeft -= dt;
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) ctx.audio.beep(false);
    if (this.timeLeft <= 0) {
      if (this.mods.secondWind && !this.usedWind) {
        this.usedWind = true;
        this.timeLeft = 30;
        ctx.r.flash(PALETTE.gold, 0.35);
        ctx.r.popup(this.arenaW / 2, this.arenaH * 0.3, t('ВТОРОЕ ДЫХАНИЕ'), PALETTE.gold, 22);
        ctx.audio.win();
      } else { this.timeLeft = 0; this.over = true; ctx.audio.fail(); return; }
    }

    this.jamT = Math.max(0, this.jamT - dt);
    this.updateGun(ctx, dt, active);
    if (active && !(this.boss?.alive && this.bossKind === 0)) {
      this.raidT -= dt;
      if (this.raidT <= 0) {
        this.raidT = Math.max(2.8, 7 - this.wave * 0.35) + this.rng() * 2;
        const pool = this.birds.filter(b => b.alive && b.entered && b.kind !== 4 && b.raid === 0);
        if (pool.length) {
          const b = pool[Math.floor(this.rng() * pool.length)];
          b.raid = 1;
          b.tx = clamp(b.x + (this.rng() - 0.5) * 240, 60, this.arenaW - 60);
          ctx.audio.tick();
        }
      }
    }
    this.updateFlock(ctx, dt);
    for (const b of this.poops) { b.x += b.vx * dt; b.y += b.vy * dt; }
    this.updatePellets(ctx, dt);
    for (const b of this.poops) {
      if (b.alive && b.y >= this.arenaH - 40) {
        b.alive = false;
        this.emitCue(ctx, 'jam', b.x, b.y);
      }
    }
    compact(this.poops, b => b.alive);
    compact(this.birds, b => b.alive || b.falling);
    if (active && this.boss?.alive) this.updateBoss(ctx, this.boss, dt);
    this.updateWaves(ctx, dt);
  }

  private updateWaves(ctx: SceneContext, dt: number) {
    if (this.intermission > 0) {
      if (this.choosing) return;
      if (this.rareDue > 0) { this.rareDue--; if (!this.openChoice(true)) this.addTime(10); }
      else if (this.upgradesDue > 0) { this.upgradesDue--; if (!this.openChoice(false)) this.addTime(10); }
      else {
        this.intermission -= dt;
        if (this.intermission <= 0) {
          // The retreat is over; no stragglers carry into the next shared wave.
          for (const b of this.birds) if (b.alive) { this.misses++; this.streak = 0; }
          this.birds.length = 0;
          this.wave++;
          this.waveTimer = 0;
          this.waveBanner = 1.6;
          this.spawnWave();
        }
      }
      return;
    }
    this.waveTimer += dt;
    if (this.boss?.alive || (this.waveTimer <= 14 && this.birds.some(b => b.alive))) return;
    for (const b of this.birds) if (b.alive) { b.entered = true; b.panic = 1; }
    this.intermission = 3;
    this.addTime(5);
    while (this.score >= this.nextUpgradeAt) {
      this.upgradesDue++;
      this.prevUpgradeAt = this.nextUpgradeAt;
      this.upgradeStep = Math.round(this.upgradeStep * 1.45 / 50) * 50;
      this.nextUpgradeAt += this.upgradeStep;
    }
    this.startReload(ctx);
  }

  private callMinions(boss: Bird) {
    for (const dir of [-1, 1]) {
      if (this.birds.length >= 7) break;
      this.birds.push({
        x: boss.x, y: boss.y + 20, r: 14, vx: dir * 190, vy: 60, flap: 0,
        hp: 1, maxHp: 1, kind: 1, alive: true, entered: true, panic: 0, falling: false, spin: 0, hurt: 0, raid: 0, tx: 0,
      });
    }
  }

  private updateBoss(ctx: SceneContext, boss: Bird, dt: number) {
    const attack = BOSS_ATTACKS[this.bossKind];
    this.bossStagger = Math.max(0, this.bossStagger - dt);
    if (this.bossKind === 0) {
      this.minionT -= dt;
      if (this.minionT <= 0 && this.birds.length < 7) { this.minionT = 3.8; this.callMinions(boss); }
    }
    // The wind-up is the end of the cooldown, so an uninterrupted Bomber drops at 6s, 13s, 20s, ...
    this.abilT -= dt;
    if (this.abilT > 0) {
      if (this.abilT <= attack.windup) {
        if (this.windupT <= 0) this.emitCue(ctx, 'charge', boss.x, boss.y);
        this.windupT = this.abilT;
      }
      return;
    }

    this.abilT += attack.interval;
    this.windupT = 0; this.windupHits = 0;
    if (this.bossKind === 0) {
      if (!this.birds.some(b => b.alive && b !== boss && b.raid === 0)) this.callMinions(boss);
      for (const b of this.birds) if (b.alive && b !== boss && b.raid === 0) {
        b.raid = 1;
        b.tx = clamp(b.x + (this.rng() - 0.5) * 280, 60, this.arenaW - 60);
      }
      this.emitCue(ctx, 'rally', boss.x, boss.y);
    } else if (this.bossKind === 1) {
      this.emitCue(ctx, 'scream', boss.x, boss.y);
    } else {
      const x = boss.x, y = boss.y + 30, travel = 2.3;
      this.poops.push({ x, y, vx: (this.gunX(this.bombTarget) - x) / travel,
        vy: (this.arenaH - 40 - y) / travel, alive: true });
      if (this.peer.ready) this.bombTarget = this.bombTarget === 'p1' ? 'p2' : 'p1';
      this.emitCue(ctx, 'drop', x, y);
    }
  }

  private startReload(ctx: SceneContext) {
    if (this.reloading > 0 || this.ammo >= this.maxAmmo) return;
    this.reloading = this.mods.reload;
    this.emptyTimer = 0;
    ctx.audio.tick();
  }

  private get localPlayer(): Player { return this.room === 'guest' ? 'p2' : 'p1'; }

  private fire(ctx: SceneContext) {
    this.ammo--;
    this.emptyTimer = 0;
    this.fireCd = this.mods.rate;
    const p = this.localPlayer, w = this.arenaW, h = this.arenaH;
    const ax = this.room === 'solo' ? this.ax : netAim(this.ax, w) * w;
    const ay = this.room === 'solo' ? this.ay : netAim(this.ay, h) * h;
    if (this.room === 'guest') {
      this.showShot(ctx, p, ax, ay, this.mods);
      this.event({ k: 'shot', ax: netAim(ax, w), ay: netAim(ay, h), wpn: this.mods.weapon });
    } else {
      this.authoritativeShot(ctx, p, ax, ay, this.mods, this.heat);
      this.heat = Math.min(this.mods.bloomMax, this.heat + this.mods.bloom);
    }
  }

  private authoritativeShot(ctx: SceneContext, p: Player, ax: number, ay: number, mods: Mods, heat: number) {
    const seed = Math.floor(this.rng() * 0x100000000);
    this.launchShot(p, ax, ay, mods, seed, mods.pellets, mods.spread, heat);
    this.showShot(ctx, p, ax, ay, mods);
    if (this.room === 'host') this.event({ k: 'fire', p, ax: netAim(ax, this.arenaW), ay: netAim(ay, this.arenaH), wpn: mods.weapon,
      info: [seed, mods.pellets, mods.spread, heat] });
    for (const b of this.birds) {
      if (!b.alive) continue;
      const panic = 1 - Math.hypot(b.x - ax, b.y - ay) / 240;
      if (panic > 0 && panic >= b.panic) { b.panic = panic; b.panicX = ax; b.panicY = ay; }
    }
  }

  private launchShot(player: Player, ax: number, ay: number, mods: Mods, seed: number, count: number, spread: number, heat: number) {
    const x = this.gunX(player), y = this.arenaH + GUN_DROP;
    const len = Math.hypot(ax - x, ay - y) || 1;
    const dx = (ax - x) / len, dy = (ay - y) / len;
    const muzzle = muzzleLength(mods.weapon, len);
    const ox = x + dx * muzzle, oy = y + dy * muzzle;
    const shot: Shot = { birds: [], player, ax, ay, mods };
    const rng = makeRng(seed);
    for (let i = 0; i < count; i++) {
      const a = (rng() + rng() - 1) * (i === 0 && !mods.bullet ? heat : spread + heat);
      const ca = Math.cos(a), sa = Math.sin(a);
      this.pellets.push({ x: ox, y: oy, px: ox, py: oy, life: 0.5, shot,
        vx: (dx * ca - dy * sa) * BirdHunt.PELLET_SPEED, vy: (dy * ca + dx * sa) * BirdHunt.PELLET_SPEED });
    }
  }

  private showShot(ctx: SceneContext, p: Player, ax: number, ay: number, mods: Mods) {
    const light = mods.bullet && mods.auto;
    const kick = -mods.kick, muzzle = light ? 0.5 : 1, recoil = light ? 0.35 : 1;
    if (p === this.localPlayer) {
      this.kick = kick; this.muzzle = muzzle; this.recoil = recoil;
      ctx.r.addShake(light ? 1.5 : 5);
      // Вибрация повторяет темп оружия: очередь строчит короткими тиками,
      // тяжёлое ружьё отвечает редким плотным толчком.
      const cadence = mods.rate;
      const fast = clamp(1 - (cadence - 0.045) / 0.4, 0, 1);
      ctx.input.vibrate(Math.round(lerp(27, 9, fast)), lerp(0.95, 0.42, fast));
    } else {
      this.peer.kick = kick; this.peer.muzzle = muzzle; this.peer.recoil = recoil;
    }
    const x = this.gunX(p), y = this.arenaH + GUN_DROP;
    const len = Math.hypot(ax - x, ay - y) || 1;
    const frac = muzzleLength(mods.weapon, len) / len;
    ctx.r.burst(lerp(x, ax, frac), lerp(y, ay, frac), 8, 240, '#ffe2a8', 0.2);
    ctx.audio.gun(mods.weapon);
  }

  private updatePellets(ctx: SceneContext, dt: number) {
    for (const p of this.pellets) {
      p.px = p.x; p.py = p.y;
      p.x += p.vx * dt; p.y += p.vy * dt; p.life -= dt;
      // The guest replays the tracers, never the collisions.
      if (p.life > 0 && this.room !== 'guest') this.resolvePellet(ctx, p);
    }
    compact(this.pellets, p => p.life > 0 && p.y > -60 && p.x > -60 && p.x < this.arenaW + 60);
  }

  private resolvePellet(ctx: SceneContext, p: Pellet) {
    const { shot } = p, { mods } = shot;
    let bird: Bird | undefined, bomb: Bomb | undefined, nearest = Infinity;
    for (const b of this.birds) {
      if (!b.alive || (mods.through && shot.birds.includes(b))) continue;
      const pad = BirdHunt.HIT_PAD + mods.hitPad;
      let t = contact(p, b.x, b.y, b.r + pad);
      if (b === this.boss && this.windupT > 0) {
        const s = b.r / 16;
        t = Math.min(t, contact(p, b.x + (b.vx >= 0 ? 14 : -14) * s, b.y - 10 * s, 11 * s + pad));
      }
      if (t < nearest) { bird = b; nearest = t; }
    }
    for (const b of this.poops) {
      if (!b.alive) continue;
      const t = contact(p, b.x, b.y, 15);
      if (t <= nearest && t <= 1) { bomb = b; nearest = t; }
    }
    if (bomb) {
      bomb.alive = false; p.life = 0;
      this.score += 120;
      if (this.boss?.alive) {
        this.bossStagger = Math.max(this.bossStagger, 1.1);
        this.boss.hurt = 0.25;
      }
      this.emitCue(ctx, 'airburst', bomb.x, bomb.y);
    } else if (bird) {
      const first = !shot.birds.includes(bird);
      if (!first || shot.birds.length < 1 + mods.pierce) {
        if (first) shot.birds.push(bird);
        this.damage(ctx, bird, shot, first);
      }
      if (!mods.through || shot.birds.length >= 1 + mods.pierce) p.life = 0;
    }
  }

  private earnCoins(ctx: SceneContext, amount: number) {
    this.roundCoins += amount;
    ctx.save.coins += amount;
  }

  private damage(ctx: SceneContext, b: Bird, shot: Shot, first: boolean, chained = false) {
    const { player, ax, ay, mods } = shot;
    // Only distinct direct shots count for a volley or for breaking a wind-up, not each pellet.
    const volley = first && this.room === 'host' && b.lastHitBy !== undefined && b.lastHitBy !== player
      && this.t - (b.lastHitT ?? -Infinity) <= 0.8;
    if (first) { b.lastHitBy = player; b.lastHitT = this.t; }
    if (volley) { this.score += 500; this.earnCoins(ctx, 2); }

    const counter = first && b === this.boss && this.windupT > 0;
    let broken = false;
    if (counter) {
      this.score += 150;
      this.bossStagger = Math.max(this.bossStagger, 0.22);
      this.windupHits++;
      const attack = BOSS_ATTACKS[this.bossKind];
      if (this.windupHits >= attack.hits) {
        broken = true;
        this.windupT = 0; this.windupHits = 0; this.abilT = attack.interval;
        this.bossStagger = Math.max(this.bossStagger, 1);
      }
    }

    const armor = Math.min(b.armor ?? 0, volley ? 2 : 1);
    const crit = armor === 0 && !chained && this.rng() < mods.crit;
    b.hurt = 0.15;
    b.panic = 1; b.panicX = ax; b.panicY = ay;
    if (armor > 0) b.armor = (b.armor ?? 0) - armor;
    else {
      const off = Math.max(0, Math.hypot(b.x - ax, b.y - ay) - b.r);
      const far = clamp((Math.hypot(b.x - this.gunX(player), b.y - this.arenaH) / this.arenaH - 0.45) / 0.6, 0, 1);
      const falloff = clamp(1 - (off - mods.aimTol) / mods.aimRange, 0.2, 1) * lerp(1, mods.farDmg, far);
      const base = chained ? 1 : mods.dmg * (crit ? 2 : 1) * falloff;
      b.hp -= (base + (counter ? 4 : 0)) * (volley ? 2 : 1);
    }

    const dead = b.hp <= 0;
    const explosive = dead && mods.explosive && b.kind !== 4;
    let gain = 0;
    if (dead) {
      b.alive = false; b.falling = !explosive;
      b.spin = (this.rng() - 0.5) * 14; b.vx *= 0.4; b.vy = -120;
      this.streak++; this.kills++;
      gain = Math.round(KINDS[b.kind].pts * (1 + Math.min(this.streak, 10) * 0.15) * mods.scoreMul);
      this.score += gain;
      this.earnCoins(ctx, 1 + mods.coinBonus + (b.kind === 4 ? 5 : 0));
      if (b.raid === 2) this.addTime(3);
      if (b.kind === 3 || b.kind === 4) this.rareDue++;
      if (b === this.boss) {
        this.boss = null;
        this.windupT = 0; this.windupHits = 0;
        this.addTime(15);
      }
    }

    const chain = dead && mods.explosive && !chained;
    const flags = (crit ? CRIT : 0) | (volley ? VOLLEY : 0) | (counter ? COUNTER : 0)
      | (explosive ? EXPLOSIVE : 0) | (chain ? CHAIN : 0);
    this.showImpact(ctx, { p: player, x: b.x, y: b.y, kind: b.kind, r: b.r, flags, armor, gain, raid: b.raid });
    if (this.room === 'host') this.event({ k: dead ? 'kill' : 'hit', p: player,
      x: packed(b.x, this.arenaW), y: packed(b.y, this.arenaH), info: [b.kind, b.r, flags, armor, gain, b.raid] });

    if (broken) {
      if (this.bossKind === 1) this.addTime(5);
      this.emitCue(ctx, this.bossKind === 1 ? 'refill' : 'broken', b.x, b.y);
    }
    if (chain) for (const o of this.birds) {
      if (o.alive && Math.hypot(o.x - b.x, o.y - b.y) < 85) this.damage(ctx, o, shot, false, true);
    }
  }

  private showImpact(ctx: SceneContext, hit: Impact) {
    const { r, audio } = ctx;
    const { x, y, r: radius, kind, flags, armor, gain, raid, p } = hit;
    const kill = gain > 0;
    const drops = kill ? (kind === 4 ? 30 + Math.floor(Math.random() * 7) : 20 + Math.floor(Math.random() * 9))
      : 10 + Math.floor(Math.random() * 5);
    const speed = kill ? (kind === 4 ? 460 : 340) : 230;
    // Heavy, opaque reds in the foreground, with a fast upward spray and falling drops.
    for (let i = 0; i < drops; i++) {
      const a = -Math.PI * (0.5 + (Math.random() - 0.5) * (kill ? 1.7 : 1.25));
      const v = speed * (0.24 + Math.random() * 0.76);
      r.spawn(x + (Math.random() - 0.5) * radius * 0.45, y + (Math.random() - 0.5) * radius * 0.35,
        Math.cos(a) * v, Math.sin(a) * v, 0.38 + Math.random() * (kill ? 0.53 : 0.35),
        1.4 + Math.random() * (kill ? 3.8 : 2.2), BLOOD[i % BLOOD.length],
        { drag: 1 + Math.random() * 0.8, gravity: 560 + Math.random() * 160, additive: false });
    }
    if (p === this.localPlayer) { this.hitMark = 0.18; if (kill) ctx.input.vibrate(30, kind === 4 ? 1 : 0.8); }
    audio.hit();
    if (flags & VOLLEY) {
      r.burst(x, y, 20, 260, PALETTE.gold, 0.55);
      r.popup(x, y + radius + 22, t('Кооп-залп ×2 · +500'), PALETTE.gold, 16);
    }
    if (flags & COUNTER) {
      const col = BOSS_ATTACKS[this.bossKind].color;
      r.burst(x, y, 10, 185, col, 0.38);
      r.popup(x, y + radius + 4, t('Контрудар +150'), col, 15);
    } else if (flags & CRIT) r.popup(x, y - radius - 25, t('Крит'), '#ff8080', 13);
    if (armor > 0) {
      r.burst(x, y, 10, 160, '#aab4c8', 0.35);
      r.popup(x, y - radius - 18, t("Броня −{0}", { 0: (armor) }), '#aab4c8', 13);
    } else r.burst(x, y, 5, 110, KINDS[kind].belly, 0.5, 160);
    if (!kill) return;

    r.popup(x, y - radius - 10, `+${gain}`, this.streak >= 3 ? PALETTE.gold : '#ffffff', kind === 2 ? 18 : 15);
    if (raid) r.popup(x, y - radius - 29, raid === 2 ? t('Зерно спасено +3 с') : t('Налёт сорван'), '#7dffb0', 13);
    r.burst(x, y, 14, 200, '#fff0d0', 0.4, 300);
    if (flags & EXPLOSIVE) {
      r.burst(x, y, 16, 380, KINDS[kind].wing, 0.75, 620);
      r.addShake(4);
    }
    if (flags & CHAIN) r.burst(x, y, 22, 320, '#ff9f43', 0.5);
    if (kind === 4) {
      r.addShake(18); r.flash('#ff6b6b', 0.3); r.burst(x, y, 40, 420, '#ff8a6b', 0.9, 200);
      audio.explode();
    } else if (kind === 3) {
      r.flash(PALETTE.gold, 0.25); r.burst(x, y, 30, 300, PALETTE.gold, 0.9, 200);
      audio.win();
    }
  }

  private emitCue(ctx: SceneContext, cue: WorldCue, x: number, y: number) {
    this.showCue(ctx, cue, x, y);
    if (this.room === 'host') this.event({ k: 'cue', cue, x: packed(x, this.arenaW), y: packed(y, this.arenaH) });
  }

  private showCue(ctx: SceneContext, cue: WorldCue, x: number, y: number) {
    const { r, audio } = ctx;
    switch (cue) {
      case 'charge': audio.beep(false); break;
      case 'drop': audio.tick(); break;
      case 'rally':
        r.popup(x, y - 65, t('Стая пикирует!'), PALETTE.gold, 17);
        r.burst(x, y, 20, 240, PALETTE.gold, 0.4); audio.thud();
        break;
      case 'broken':
        r.popup(x, y - 65, t('Атака сорвана'), '#7dffb0', 16);
        r.burst(x, y, 18, 200, '#7dffb0', 0.5); audio.pickup();
        break;
      case 'refill':
        this.refill();
        r.popup(x, y - 65, t('Крик сорван · боезапас и +5 с'), '#7dffb0', 16);
        r.burst(x, y, 26, 240, PALETTE.gold, 0.6, 240); audio.pickup();
        break;
      case 'scream':
        this.ammo = 0; this.reloading = 0; this.emptyTimer = 0;
        this.shockT = SHOCK_LENGTH;
        r.addShake(16); r.flash('#eee5ff', 0.25);
        r.popup(x, y + 58, t('Патроны выбиты!'), '#ff9aa5', 17);
        audio.fail(); ctx.input.vibrate(80, 1);
        break;
      case 'airburst':
        r.popup(x, y - 22, t('Перехват +120'), '#7dffb0', 16);
        r.flash(PALETTE.gold, 0.09);
        r.burst(x, y, 24, 260, '#ffb154', 0.45, 300);
        r.burst(x, y, 12, 200, '#8a6a3a', 0.55, 440);
        r.addShake(6); audio.explode();
        break;
      case 'jam':
        this.jamT = 3.5;
        r.popup(x, y - 55, t('Ружьё заклинило!'), '#ff8080', 16);
        r.addShake(8); audio.thud(); ctx.input.vibrate(60, 0.9);
        break;
      case 'raid':
        r.popup(x, y - 24, t('−3 с'), '#ff8080', 17);
        r.burst(x, y, 12, 150, '#f0c84a', 0.5, 300);
        audio.fail(); ctx.input.vibrate(30, 0.6);
        break;
      case 'splash': r.burst(x, y, 8, 120, '#9ad27a', 0.4, 300); break;
    }
  }

  /**
   * Правила стаи (упрощённые boids):
   *   separation — не слипаться
   *   alignment  — лететь как соседи
   *   cohesion   — держаться центра стаи
   *   panic      — резкий рывок от точки прицела
   * Соседей ищем через ту же хеш-сетку, что и коллизии.
   */
  private updateFlock(ctx: SceneContext, dt: number) {
    const w = this.arenaW, h = this.arenaH;
    this.hash.clear();
    for (const b of this.birds) if (b.alive) this.hash.insert(b);

    for (const b of this.birds) {
      b.hurt = Math.max(0, b.hurt - dt);
      if (b.falling) {
        b.vy += FALL_GRAVITY * dt;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.flap += b.spin * dt;
        if (b.y > h - 30) {
          b.falling = false;
          this.emitCue(ctx, 'splash', b.x, h - 44);
        }
        continue;
      }
      if (!b.alive) continue;
      if (b.raid > 0) {
        // Налётчик не слушает стаю: пикирует к полю, хватает зерно и уносит.
        const fieldY = h - 58;
        if (b.raid === 1) {
          const dx = b.tx - b.x, dy = fieldY - b.y;
          const dist = Math.hypot(dx, dy) || 1;
          const sp = 250 * this.mods.slow;
          b.vx = (dx / dist) * sp; b.vy = (dy / dist) * sp;
          if (dist < 16) {
            b.raid = 2;
            this.grain++;
            this.timeLeft = Math.max(1, this.timeLeft - 3);
            this.emitCue(ctx, 'raid', b.x, fieldY);
            b.vx = (b.x < w / 2 ? -1 : 1) * 240; b.vy = -170;
          }
        } else {
          b.vy = Math.min(b.vy + 60 * dt, -40);
          if (b.y < -40 || b.x < -50 || b.x > w + 50) { b.alive = false; continue; }
        }
        b.x += b.vx * dt; b.y += b.vy * dt;
        b.flap += dt * 14;
        continue;
      }
      if (b.kind === 4) {
        // Босс не боится выстрелов и не улетает: ходит от края к краю.
        if (b.x > 60 && b.x < w - 60) b.entered = true;
        if (b.entered && (b.x < 60 || b.x > w - 60)) b.vx = Math.abs(b.vx) * (b.x < 60 ? 1 : -1);
        const rage = 1 + (1 - b.hp / b.maxHp) * 0.8;
        const pace = (this.windupT > 0 ? 0.7 : 1) * (this.bossStagger > 0 ? 0.44 : 1);
        b.x += b.vx * rage * this.mods.slow * pace * dt;
        b.y = h * 0.28 + Math.sin(b.flap * 0.2) * h * 0.12 + Math.min(12, this.bossStagger * 14);
        b.flap += dt * 7 * pace;
        continue;
      }
      let sx = 0, sy = 0, ax = 0, ay = 0, cx = 0, cy = 0, n = 0;

      this.hash.query(b.x, b.y, 110, (o) => {
        if (o === b || !o.alive) return;
        const dx = o.x - b.x, dy = o.y - b.y;
        const d2 = dx * dx + dy * dy;
        if (d2 > 110 * 110 || d2 < 1e-3) return;
        sx -= dx / d2 * 900; sy -= dy / d2 * 900;
        ax += o.vx; ay += o.vy;
        cx += o.x; cy += o.y;
        n++;
      });

      if (n > 0) {
        b.vx += (sx + (ax / n - b.vx) * 0.6 + (cx / n - b.x) * 0.35) * dt;
        b.vy += (sy + (ay / n - b.vy) * 0.6 + (cy / n - b.y) * 0.35) * dt;
      }

      if (b.panic > 0.01) {
        const dx = b.x - (b.panicX ?? this.ax), dy = b.y - (b.panicY ?? this.ay);
        const d = Math.hypot(dx, dy) || 1;
        b.vx += (dx / d) * 700 * b.panic * dt;
        b.vy += (dy / d) * 700 * b.panic * dt - 160 * b.panic * dt; // вверх, к небу
        b.panic = damp(b.panic, 0, 0.5, dt);
      }

      // держим в вертикальных границах неба
      if (b.y < 36) b.vy += 500 * dt;
      if (b.y > h * 0.7) b.vy -= 500 * dt;
      // лёгкая «волна» в полёте, чтобы траектория не была рельсом
      b.vy += Math.sin(b.flap * 0.35) * 30 * dt;

      const sp = Math.hypot(b.vx, b.vy);
      const maxSp = (b.kind === 3 ? 400 : b.kind === 1 ? 380 : b.kind === 2 ? 160 : 270) * this.mods.slow;
      const minSp = maxSp * 0.45;
      if (sp > maxSp) { b.vx = b.vx / sp * maxSp; b.vy = b.vy / sp * maxSp; }
      // Птица не зависает на месте после паники — иначе волна тянется вечно.
      else if (sp < minSp) { b.vx += Math.sign(b.vx || 1) * 200 * dt; }

      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.flap += dt * (9 + sp * 0.025);

      // «Улетела» считается только для птицы, которая уже была на экране.
      // Раньше хвост стаи стартовал дальше 160 px за краем и засчитывался
      // упущенным в первый же кадр: из волны долетали три птицы из десяти.
      const inside = b.x > 0 && b.x < w;
      if (inside) b.entered = true;
      else if (b.entered && (b.x < -50 || b.x > w + 50)) {
        b.alive = false;
        this.misses++;
        this.streak = 0;
      } else if (!b.entered) {
        // Ещё за кулисами: не даём панике или стае развернуть её прочь.
        const dir = b.x < 0 ? 1 : -1;
        if (b.vx * dir < 60) b.vx = dir * 60;
      }
    }
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;

    this.ensureMarshBackdrop(w, h);
    r.ui();
    if (this.bgCanvas) g.drawImage(this.bgCanvas, 0, 0, w, h);

    const horizonY = h * 0.725;

    // далёкая фоновая стайка (едва заметные силуэты на большой высоте)
    g.strokeStyle = 'rgba(22, 46, 62, 0.34)';
    g.lineWidth = 1.3;
    g.lineCap = 'round';
    g.beginPath();
    for (const fb of this.bgFlock) {
      const fx = ((fb.x + this.t * fb.sp) % 1.2 - 0.1) * w;
      const fy = fb.y * h + Math.sin(this.t * 1.4 + fb.ph) * 3;
      const fw = 4.2 * fb.s;
      const flap = Math.sin(this.t * 5.2 + fb.ph) * 2.2 * fb.s;
      g.moveTo(fx - fw, fy - flap);
      g.quadraticCurveTo(fx - fw * 0.4, fy - flap * 0.4 - 1, fx, fy);
      g.quadraticCurveTo(fx + fw * 0.4, fy - flap * 0.4 - 1, fx + fw, fy - flap);
    }
    g.stroke();
    g.lineCap = 'butt';

    // слоистые облака с тёплой рассветной кромкой
    for (const c of this.clouds) {
      const cx = c.x * w, cy = c.y * h, s = 28 * c.s;
      g.fillStyle = 'rgba(255, 206, 152, 0.18)';
      g.beginPath();
      g.ellipse(cx, cy + 2.5, s * 1.9, s * 0.52, 0, 0, TAU);
      g.fill();
      g.fillStyle = 'rgba(235, 242, 234, 0.2)';
      g.beginPath();
      g.ellipse(cx, cy, s * 1.85, s * 0.48, 0, 0, TAU);
      g.ellipse(cx - s * 0.58, cy - s * 0.28, s * 0.88, s * 0.46, 0, 0, TAU);
      g.ellipse(cx + s * 0.56, cy - s * 0.34, s * 1.05, s * 0.54, 0, 0, TAU);
      g.fill();
    }

    // медленная утренняя дымка над кромкой воды
    for (let i = 0; i < 3; i++) {
      const mx = ((i * 0.37 + this.t * (0.006 + i * 0.002)) % 1.3 - 0.15) * w;
      const my = horizonY + (i - 1) * 7;
      g.fillStyle = 'rgba(220, 238, 232, 0.09)';
      g.beginPath();
      g.ellipse(mx, my, w * 0.2, 6 + i * 2, 0, 0, TAU);
      g.fill();
    }

    // блики на воде и лёгкая рябь
    g.lineCap = 'round';
    for (const gl of this.glints) {
      const pulse = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin(this.t * gl.sp + gl.ph));
      const gx = gl.x * w + Math.sin(this.t * 0.7 + gl.ph) * 2;
      const gy = gl.y * h;
      g.strokeStyle = `rgba(255, 234, 182, ${(0.14 + pulse * 0.28).toFixed(3)})`;
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(gx - gl.len * 0.5 * pulse, gy);
      g.lineTo(gx + gl.len * 0.5 * pulse, gy);
      g.stroke();
    }
    // спокойные расходящиеся круги на воде у камыша
    for (let i = 0; i < 3; i++) {
      const prog = (this.t * 0.22 + i * 0.33) % 1;
      const rx = w * (0.2 + i * 0.29);
      const ry = horizonY + (h - 58 - horizonY) * (0.38 + (i % 2) * 0.28);
      g.strokeStyle = `rgba(186, 224, 214, ${(1 - prog) * 0.22})`;
      g.lineWidth = 1.1;
      g.beginPath();
      g.ellipse(rx, ry, 5 + prog * 22, 1.5 + prog * 5, 0, 0, TAU);
      g.stroke();
    }
    g.lineCap = 'butt';
    r.restore();

    r.camX = w / 2; r.camY = h / 2;
    r.camera();

    const worldW = this.arenaW, worldH = this.arenaH;
    g.scale(w / worldW, h / worldH);
    // Short visual extrapolation between authoritative samples; never affects collisions.
    const age = this.room === 'guest' && this.hostPhase > 0 && !this.over && this.shell.phase === 'playing'
      ? clamp((performance.now() - this.snapshotAt) / 1000, 0, 1 / 18) : 0;
    for (const b of this.birds) this.drawBird(ctx, b, age);
    this.drawTracers(g);

    for (const pp of this.poops) {
      const x = pp.x + pp.vx * age, y = pp.y + pp.vy * age;
      r.circle(x, y, 11, '#6a4a22');
      r.circle(x - 3, y - 4, 6, '#a58249');
      r.ring(x, y, 18, '#291923', 4);
      r.ring(x, y, 18, BOSS_ATTACKS[2].color, 2);
    }

    r.drawParticles();

    // передний план плавней: топкий берег, камыш с рогозом и золотой рис (цель налётчиков у h - 58)
    const bankY = worldH - 42;
    const grainY = worldH - 58;

    // дальний ряд камыша и рогоза (на кромке берега)
    g.lineCap = 'round';
    for (const rd of this.reeds) {
      if (rd.layer !== 0) continue;
      const rx = rd.x * worldW;
      const sway = Math.sin(this.t * 1.45 + rd.ph) * 3.8 + rd.lean * 0.3;
      const topY = bankY - rd.h;
      g.strokeStyle = '#1C3A3A';
      g.lineWidth = 1.8;
      g.beginPath();
      g.moveTo(rx, bankY + 8);
      g.quadraticCurveTo(rx + sway * 0.4, bankY - rd.h * 0.5, rx + sway, topY);
      g.stroke();
      if (rd.cattail) {
        g.strokeStyle = '#4E311E';
        g.lineWidth = 4.2;
        g.beginPath();
        g.moveTo(rx + sway * 0.78, topY + 10);
        g.lineTo(rx + sway * 0.88, topY + 2);
        g.stroke();
      }
    }

    // золотой дикий рис / зерновое мелководье, за которым пикируют налётчики
    g.fillStyle = '#9C7224';
    g.beginPath();
    g.moveTo(-20, worldH + 20);
    for (let x = -20; x <= worldW + 20; x += 10) {
      const sway = Math.sin(this.t * 1.7 + x * 0.04) * 3.5;
      const top = grainY + 3 - Math.sin(x * 0.025) * 6 - ((x * 13) % 9);
      g.lineTo(x + sway, top);
      g.lineTo(x + 5 + sway * 0.5, top + 11);
    }
    g.lineTo(worldW + 20, worldH + 20);
    g.fill();

    // колосья — тёплые золотые штрихи поверх
    g.strokeStyle = '#F2CE6B';
    g.lineWidth = 2;
    g.beginPath();
    for (let x = -10; x <= worldW + 10; x += 18) {
      const sway = Math.sin(this.t * 1.7 + x * 0.04) * 3.5;
      const top = grainY + 1 - Math.sin(x * 0.025) * 6 - ((x * 13) % 9);
      g.moveTo(x + sway, top);
      g.lineTo(x + sway * 0.55, top + 9);
    }
    g.stroke();

    // ближний камыш по краям и низкая осока
    for (const rd of this.reeds) {
      if (rd.layer !== 1) continue;
      const rx = rd.x * worldW;
      const sway = Math.sin(this.t * 1.7 + rd.ph) * 4.5 + rd.lean * 0.35;
      const topY = bankY + 6 - rd.h * 0.85;
      g.strokeStyle = '#14292B';
      g.lineWidth = 2.2;
      g.beginPath();
      g.moveTo(rx, worldH + 4);
      g.quadraticCurveTo(rx + sway * 0.45, worldH - rd.h * 0.45, rx + sway, topY);
      g.stroke();
      if (rd.cattail) {
        g.strokeStyle = '#3C2314';
        g.lineWidth = 4.8;
        g.beginPath();
        g.moveTo(rx + sway * 0.8, topY + 11);
        g.lineTo(rx + sway * 0.9, topY + 2);
        g.stroke();
      }
    }
    g.lineCap = 'butt';

    // тёмная кромка берега у самого низа экрана
    g.fillStyle = '#102226';
    g.fillRect(-20, worldH - 22, worldW + 40, 44);

    // крошечные болотные светлячки/пыльца над камышом
    for (const m of this.motes) {
      const mx = m.x * worldW + Math.sin(this.t * m.sp + m.ph) * 8;
      const my = m.y * worldH + Math.cos(this.t * m.sp * 1.3 + m.ph) * 5;
      const a = 0.25 + 0.45 * (0.5 + 0.5 * Math.sin(this.t * 2.4 + m.ph));
      g.fillStyle = `rgba(210, 245, 190, ${a.toFixed(3)})`;
      g.beginPath();
      g.arc(mx, my, m.r, 0, TAU);
      g.fill();
    }
    if (this.peer.ready) this.drawWeapon(ctx, this.localPlayer === 'p1' ? 'p2' : 'p1');
    this.drawWeapon(ctx, this.localPlayer);

    r.drawPopups();
    r.restore();

    // --- прицел ---------------------------------------------------------------
    r.ui();
    r.vignette(0.3);
    if (this.boss && this.boss.alive) {
      const bw = Math.min(320, w * 0.4);
      const attack = BOSS_ATTACKS[this.bossKind];
      r.label(`${attack.name} · ${attack.hint}`, w / 2, 62, 11, attack.color, 'center', 800);
      r.bar(w / 2 - bw / 2, 70, bw, 9, this.boss.hp / this.boss.maxHp, '#ff4d5e', 'rgba(8,12,26,0.6)');
    }
    if (this.choosing) this.drawChoice(ctx);
    if (this.room === 'guest' && this.shell.phase === 'playing') {
      if (this.hostPhase === 0) r.label(t('Ждём ведущего'), w / 2, h * 0.5, 18, PEER_INK, 'center', 800);
      else if (this.hostPhase === 3) r.label(t('Ведущий выбирает улучшение'), w / 2, h * 0.5, 18, PEER_INK, 'center', 800);
    }
    const ax = this.ax * w / worldW, ay = (this.ay + this.kick) * h / worldH;
    const reloading = this.reloading > 0;
    const spread = 13 + this.recoil * 16;
    const col = reloading ? '#ff8f8f' : this.hitMark > 0 ? PALETTE.gold : PALETTE.vellum;

    // тёмная подложка под всем прицелом для чёткости на телефоне
    g.lineCap = 'round';
    g.lineWidth = 4.6;
    g.strokeStyle = 'rgba(8, 18, 28, 0.62)';
    g.beginPath();
    g.arc(ax, ay, spread + 5, 0, TAU);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU;
      g.moveTo(ax + Math.cos(a) * (spread - 1), ay + Math.sin(a) * (spread - 1));
      g.lineTo(ax + Math.cos(a) * (spread + 13), ay + Math.sin(a) * (spread + 13));
    }
    g.stroke();

    // основной оптический прицел
    g.strokeStyle = col;
    g.lineWidth = 2.1;
    g.beginPath();
    g.arc(ax, ay, spread + 5, 0, TAU);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU;
      g.moveTo(ax + Math.cos(a) * (spread - 1), ay + Math.sin(a) * (spread - 1));
      g.lineTo(ax + Math.cos(a) * (spread + 13), ay + Math.sin(a) * (spread + 13));
    }
    g.stroke();

    r.circle(ax, ay, 3.6, 'rgba(8, 18, 28, 0.7)');
    r.circle(ax, ay, 2.3, col);

    if (this.hitMark > 0) {
      g.strokeStyle = 'rgba(8, 18, 28, 0.65)';
      g.lineWidth = 4.5;
      g.beginPath();
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + Math.PI / 4;
        g.moveTo(ax + Math.cos(a) * 6, ay + Math.sin(a) * 6);
        g.lineTo(ax + Math.cos(a) * 14, ay + Math.sin(a) * 14);
      }
      g.stroke();
      g.strokeStyle = PALETTE.gold;
      g.lineWidth = 2.6;
      g.stroke();
    }
    g.lineCap = 'butt';
    if (this.peer.ready) {
      const pax = this.peer.ax * w, pay = (this.peer.ay + this.peer.kick / worldH) * h;
      const ring = 21 + this.peer.recoil * 12;
      r.glow(pax, pay, ring + 10, PEER_INK, 0.25 + this.peer.muzzle * 0.55);
      r.ring(pax, pay, ring, 'rgba(8,18,28,0.8)', 4.2);
      r.ring(pax, pay, ring, PEER_INK, 1.8);
      r.circle(pax, pay, 2.8, PEER_INK);
      r.label(t('Напарник'), pax, pay - ring - 7, 10, PEER_INK, 'center', 800);
    }

    if (reloading) {
      const t = 1 - this.reloading / this.mods.reload;
      g.strokeStyle = 'rgba(8, 18, 28, 0.55)';
      g.lineWidth = 5;
      g.beginPath(); g.arc(ax, ay, spread + 11, 0, TAU); g.stroke();
      g.strokeStyle = '#7dffb0';
      g.lineWidth = 3.2;
      g.lineCap = 'round';
      g.beginPath(); g.arc(ax, ay, spread + 11, -Math.PI / 2, -Math.PI / 2 + TAU * t); g.stroke();
      g.lineCap = 'butt';
    }

    // боезапас: гильзы у дробовиков, патроны у пулевого оружия, лента у минигана
    if (this.mods.weapon === 'gun_mini') {
      r.panel(12, h - 48, 150, 36, 10, 0.5);
      r.bar(22, h - 36, 100, 10, this.ammo / this.maxAmmo, '#e9c46a', 'rgba(255,255,255,0.14)');
      r.text(`${this.ammo}`, 152, h - 30, 12, '#e9c46a', 'right', 800);
    } else {
      const step = this.mods.bullet ? Math.min(9, 150 / this.maxAmmo) : 15;
      r.panel(12, h - 48, this.maxAmmo * step + 14, 36, 10, 0.5);
      for (let i = 0; i < this.maxAmmo; i++) {
        const x = 20 + i * step;
        const full = i < this.ammo;
        if (this.mods.bullet) {
          // патрон: латунная гильза и остроконечная пуля
          r.roundRect(x, h - 34, step - 3, 16, 1.5, full ? '#c9a23a' : 'rgba(255,255,255,0.14)');
          if (full) { g.fillStyle = '#d8dde8'; g.beginPath(); g.moveTo(x, h - 34); g.lineTo(x + (step - 3) / 2, h - 43); g.lineTo(x + step - 3, h - 34); g.fill(); }
        } else {
          r.roundRect(x, h - 41, 9, 22, 3, full ? '#e0483c' : 'rgba(255,255,255,0.14)');
          if (full) r.roundRect(x, h - 26, 9, 7, 2, '#e9c46a');
        }
      }
    }
    if (this.jamT > 0) r.juice(t('ЗАКЛИНИЛО'), w / 2, h - 96, 15, '#ff8080', 0.6);

    r.label(`${Math.floor(this.score)}`, 18, 30, 28, '#ffffff', 'left', 800);
    r.label(t("волна {0}", { 0: (this.wave) }), 18, 55, 13, '#e6eeff');
    // До следующего улучшения: полоса и сколько очков осталось.
    {
      const span = this.nextUpgradeAt - this.prevUpgradeAt;
      const f = clamp((this.score - this.prevUpgradeAt) / span, 0, 1);
      const ready = this.score >= this.nextUpgradeAt;
      r.panel(12, 96, 150, 30, 9, 0.5);
      g.fillStyle = '#7dffb0';
      g.beginPath(); g.moveTo(24, 104); g.lineTo(30, 112); g.lineTo(26.5, 112); g.lineTo(26.5, 118); g.lineTo(21.5, 118); g.lineTo(21.5, 112); g.lineTo(18, 112); g.fill();
      r.bar(38, 102, 116, 7, f, ready ? PALETTE.gold : '#7dffb0', 'rgba(255,255,255,0.12)');
      r.text(ready ? t('улучшение после волны') : t("ещё {0}", { 0: (Math.max(0, Math.ceil(this.nextUpgradeAt - this.score))) }), 38, 118, 9.5, ready ? PALETTE.gold : '#a9bde8', 'left', 600);
    }
    if (this.streak > 1) r.juice(t("серия ×{0}", { 0: (this.streak) }), w / 2, this.boss ? 92 : 66, 14, PALETTE.gold, clamp(this.streak / 10, 0, 1));

    const low = this.timeLeft < 10;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 16, tw, 7, this.timeLeft / 90, low ? '#ff6b6b' : PALETTE.gold, 'rgba(8,12,26,0.55)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 40, low ? 24 : 20, low ? '#ff6b6b' : '#ffffff', 'center', 800);

    if (this.waveBanner > 0) {
      g.globalAlpha = clamp(this.waveBanner * 2, 0, 1) * clamp((1.6 - this.waveBanner) * 6, 0, 1);
      r.label(t("ВОЛНА {0}", { 0: (this.wave) }), w / 2, h * 0.3, 26, '#ffffff', 'center', 800);
      g.globalAlpha = 1;
    }

    r.restore();
    this.shell.render(ctx);
  }

  private drawTracers(g: CanvasRenderingContext2D) {
    let width = 0;
    g.lineCap = 'round';
    for (const p of this.pellets) {
      const { mods } = p.shot;
      const next = mods.weapon === 'gun_rifle' ? 3 : mods.bullet ? 2.2 : 1.5;
      if (next !== width) {
        if (width > 0) g.stroke();
        width = next;
        g.strokeStyle = mods.bullet ? 'rgba(255,214,120,0.95)' : 'rgba(255,244,210,0.85)';
        g.lineWidth = width;
        g.beginPath();
      }
      g.moveTo(p.px, p.py);
      g.lineTo(p.x, p.y);
    }
    if (width > 0) g.stroke();
    g.lineCap = 'butt';
  }

  private drawWeapon(ctx: SceneContext, player: Player) {
    const { r } = ctx, g = r.ctx;
    const local = player === this.localPlayer;
    const wpn = (local ? this.mods : this.peerMods).weapon;
    const x = this.gunX(player), y = this.arenaH + GUN_DROP;
    const dx = (local ? this.ax : this.peer.ax * this.arenaW) - x;
    const dy = (local ? this.ay + this.kick : this.peer.ay * this.arenaH + this.peer.kick) - y;
    const angle = Math.atan2(dy, dx);
    const length = muzzleLength(wpn, Math.hypot(dx, dy));
    const scale = length / gunLen(wpn);
    const recoil = (local ? this.recoil : this.peer.recoil) * 10;
    const flash = local ? this.muzzle : this.peer.muzzle;
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.translate(-recoil, 0);
    g.scale(scale, scale);
    drawGun(g, wpn, local ? this.spin : this.peer.spin, true);
    if (this.jamT > 0) {
      g.fillStyle = '#8a6a3a';
      g.beginPath(); g.ellipse(52, -2, 16, 9, 0, 0, TAU); g.fill();
      g.fillStyle = '#e8e0c8';
      g.beginPath(); g.ellipse(48, -4, 6, 4, 0, 0, TAU); g.fill();
    }
    g.restore();
    if (flash > 0.02) {
      const tip = length - recoil + 8;
      r.glow(x + Math.cos(angle) * tip, y + Math.sin(angle) * tip, 35 + flash * 64, '#ffdc96', flash);
    }
  }

  private drawBossWarning(ctx: SceneContext, x: number, y: number, radius: number) {
    const { r } = ctx, g = r.ctx;
    const attack = BOSS_ATTACKS[this.bossKind];
    if (this.windupT > 0) {
      const left = clamp(this.windupT / attack.windup, 0, 1);
      const ring = radius * (1.55 + 1.25 * left);
      r.ring(x, y, ring, 'rgba(32,17,29,0.72)', 5.5);
      r.ring(x, y, ring, attack.color, 1.6);
      g.save();
      g.lineCap = 'round'; g.strokeStyle = attack.color; g.lineWidth = 4;
      g.beginPath(); g.arc(x, y, ring, -Math.PI / 2, -Math.PI / 2 + TAU * (1 - left)); g.stroke();
      if (this.bossKind === 1) {
        const pulse = (this.t * 3) % 1;
        g.globalAlpha = 0.65 * (1 - pulse);
        r.ring(x, y, radius * (1.25 + pulse * 1.75), attack.color, 3);
      }
      g.restore();
      const remaining = attack.hits - this.windupHits;
      r.label(remaining === 1 ? t('Нужно 1 попадание') : t("Нужно {0} попадания", { 0: (remaining) }),
        clamp(x, 84, this.arenaW - 84), y + radius + 26, 13, attack.color, 'center', 800);
    }
    if (this.shockT > 0 && this.bossKind === 1) {
      const progress = 1 - this.shockT / SHOCK_LENGTH;
      g.save();
      g.globalAlpha = 0.85 * (1 - progress);
      r.ring(x, y, radius * (1.4 + progress * 7), attack.color, 5);
      r.ring(x, y, radius * (1.1 + progress * 6), '#eee5ff', 2);
      g.restore();
    }
  }

  private drawChoice(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const ch = this.choosing!;
    const k = clamp(ch.t * 4, 0, 1);
    r.roundRect(0, 0, w, h, 0, `rgba(5,7,16,${0.72 * k})`);
    r.label(ch.rare ? t('★ НАГРАДА ★') : t('УЛУЧШЕНИЕ'), w / 2, h * 0.15, 18, ch.rare ? PALETTE.gold : '#ffffff', 'center', 800);
    const n = ch.options.length;
    const cw = Math.min(190, (w - 40) / 3 - 14), chh = Math.min(h * 0.56, 200);
    const hov = this.hovered();
    ch.options.forEach((u, i) => {
      const tier = TIERS[u.tier];
      const col = tier.color;
      const cx = w / 2 + (i - (n - 1) / 2) * (cw + 14);
      const sel = i === hov;
      const y = h * 0.53 - chh / 2 - (sel ? 8 : 0) + (1 - k) * 30;
      // чем реже, тем заметнее светится сама карточка
      r.glow(cx, y + chh / 2, cw * (0.7 + u.tier * 0.1), col, (sel ? 0.4 : 0.12) + u.tier * 0.06);
      r.roundRect(cx - cw / 2, y, cw, chh, 16, sel ? '#1b2348' : '#12172f');
      // цветная шапка с названием редкости
      g.save();
      g.beginPath(); g.rect(cx - cw / 2, y, cw, 24); g.clip();
      r.roundRect(cx - cw / 2, y, cw, 40, 16, col);
      g.restore();
      r.text(tier.name, cx, y + 12.5, 10, '#0a0f24', 'center', 800);
      g.globalAlpha = sel ? 1 : 0.55;
      g.lineWidth = sel ? 3 : 2;
      r.roundRect(cx - cw / 2, y, cw, chh, 16, col, true);
      g.globalAlpha = 1;
      r.circle(cx, y + chh * 0.44, chh * 0.2, 'rgba(8,12,28,0.75)');
      r.ring(cx, y + chh * 0.44, chh * 0.2, col, 2.5);
      drawIcon(r, u.symbol, cx, y + chh * 0.44, chh * 0.12, col);
      r.text(u.title, cx, y + chh * 0.77, Math.min(13.5, cw * 0.08), '#ffffff', 'center', 700);
      const lvl = this.taken[u.id] ?? 0;
      if (u.max > 1 && u.max < 10) {
        for (let q = 0; q < u.max; q++) r.circle(cx + (q - (u.max - 1) / 2) * 10, y + chh * 0.9, 3, q < lvl ? col : 'rgba(255,255,255,0.2)');
      }
    });
  }

  private drawBird(ctx: SceneContext, b: Bird, age: number) {
    if (!b.alive && !b.falling) return;
    const g = ctx.r.ctx;
    const k = KINDS[b.kind];
    const s = b.r / 16;
    const x = b.x + b.vx * age;
    const y = b.y + b.vy * age + (b.falling ? FALL_GRAVITY * age * age / 2 : 0);
    const flap = age === 0 ? b.flap : b.flap + age * (b.falling ? b.spin : b.kind === 4 ? 7 : b.raid ? 14 : 9 + Math.hypot(b.vx, b.vy) * 0.025);
    const wing = b.falling ? 0.35 : Math.sin(flap);
    const hurt = b.hurt > 0;

    if (b.kind === 3 && b.alive) ctx.r.glow(x, y, 44, PALETTE.gold, 0.65);
    if (b.alive && b.raid === 1) {
      // налётчик: красная метка и пунктир до точки, куда он пикирует
      ctx.r.glow(x, y, 40, '#ff5a5a', 0.5 + Math.sin(this.t * 14) * 0.3);
      ctx.r.label('!', x, y - b.r - 14, 18, '#ff5a5a', 'center', 800);
      g.strokeStyle = 'rgba(255,90,90,0.5)'; g.lineWidth = 1.6; g.setLineDash([5, 7]);
      g.beginPath(); g.moveTo(x, y); g.lineTo(b.tx, this.arenaH - 58); g.stroke();
      g.setLineDash([]);
    }
    if (b.kind === 4 && b.alive) {
      ctx.r.glow(x, y, 110, '#ff3a4a', 0.35);
      this.drawBossWarning(ctx, x, y, b.r);
    }

    g.save();
    g.translate(x, y);
    if (b.falling) g.rotate(flap);
    else g.rotate(clamp(b.vy / 500, -0.5, 0.5) * (b.vx >= 0 ? 1 : -1));
    g.scale((b.vx >= 0 ? 1 : -1) * s, s);

    const outline = hurt ? '#ffffff' : 'rgba(10, 20, 32, 0.72)';
    g.lineJoin = 'round';
    g.lineWidth = 1.4;

    if (b.kind === 1) {
      // СТРИЖ: стремительный силуэт, серповидные крылья, вилочковый хвост
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      g.beginPath();
      g.moveTo(3, -1);
      g.quadraticCurveTo(-4, -10 - 22 * wing, -22, -6 - 24 * wing);
      g.quadraticCurveTo(-10, -2, -5, 2);
      g.fill();
      // вилочковый хвост
      g.beginPath();
      g.moveTo(-12, -1); g.lineTo(-28, -7); g.lineTo(-20, 0); g.lineTo(-28, 7); g.lineTo(-12, 2);
      g.closePath(); g.fill();
      // обтекаемое тело
      g.fillStyle = hurt ? '#ffffff' : k.body;
      g.strokeStyle = outline;
      g.beginPath(); g.ellipse(1, 0, 15, 7, 0, 0, TAU); g.fill(); g.stroke();
      g.fillStyle = hurt ? '#ffffff' : k.belly;
      g.beginPath(); g.ellipse(4, 2.5, 10, 3.8, 0, 0, Math.PI); g.fill();
      // голова и острый клюв
      g.fillStyle = hurt ? '#ffffff' : k.body;
      g.beginPath(); g.arc(14, -2.5, 5.8, 0, TAU); g.fill();
      g.fillStyle = '#f2a23a';
      g.beginPath(); g.moveTo(19, -4); g.lineTo(26, -2); g.lineTo(19, 0); g.fill();
      g.fillStyle = '#ffffff'; g.beginPath(); g.arc(15.5, -3.8, 2, 0, TAU); g.fill();
      g.fillStyle = '#10131c'; g.beginPath(); g.arc(16.2, -3.8, 1, 0, TAU); g.fill();
      // ближнее серповидное крыло
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      g.beginPath();
      g.moveTo(6, 0);
      g.quadraticCurveTo(-2, -6 - 26 * wing, -24, -4 - 28 * wing);
      g.quadraticCurveTo(-11, 2, -5, 3);
      g.fill();
    } else if (b.kind === 2) {
      // ГУСЬ: крупная птица с вытянутой шеей, широкими крыльями и светлой щёчкой
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      g.beginPath();
      g.moveTo(4, -2); g.quadraticCurveTo(-5, -10 - 22 * wing, -22, -4 - 24 * wing); g.quadraticCurveTo(-10, -2, -6, 3);
      g.fill();
      // короткий округлый хвост
      g.beginPath(); g.moveTo(-13, -3); g.lineTo(-24, -5); g.lineTo(-23, 4); g.lineTo(-13, 4); g.fill();
      // массивное тело
      g.fillStyle = hurt ? '#ffffff' : k.body;
      g.strokeStyle = outline;
      g.beginPath(); g.ellipse(-1, 1, 17, 10.5, 0, 0, TAU); g.fill(); g.stroke();
      g.fillStyle = hurt ? '#ffffff' : k.belly;
      g.beginPath(); g.ellipse(0, 4.5, 13, 5.5, 0, 0, Math.PI); g.fill();
      // вытянутая шея и голова
      g.fillStyle = hurt ? '#ffffff' : '#252b38';
      g.beginPath();
      g.moveTo(10, -3); g.quadraticCurveTo(16, -9, 20, -10);
      g.lineTo(23, -5); g.quadraticCurveTo(17, -1, 12, 3);
      g.closePath(); g.fill();
      g.beginPath(); g.arc(21, -9, 6.2, 0, TAU); g.fill();
      // белая щёчка гуся
      g.fillStyle = PALETTE.vellum;
      g.beginPath(); g.ellipse(20.5, -7.8, 3.2, 2, -0.2, 0, TAU); g.fill();
      g.fillStyle = '#f2a23a';
      g.beginPath(); g.moveTo(26, -10.5); g.lineTo(33.5, -8); g.lineTo(26, -6); g.fill();
      g.fillStyle = '#ffffff'; g.beginPath(); g.arc(22.2, -10.4, 2, 0, TAU); g.fill();
      g.fillStyle = '#10131c'; g.beginPath(); g.arc(22.8, -10.4, 1, 0, TAU); g.fill();
      // широкое крыло
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      g.beginPath();
      g.moveTo(6, 0); g.quadraticCurveTo(-3, -6 - 25 * wing, -23, -2 - 27 * wing); g.quadraticCurveTo(-11, 3, -6, 5);
      g.fill();
    } else {
      // ОБЫЧНАЯ УТКА (0), ЗОЛОТАЯ (3), ВОЖАК (4), БРОНЕНОСЕЦ (5)
      // дальнее крыло
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      g.beginPath();
      g.moveTo(4, -2); g.quadraticCurveTo(-4, -8 - 20 * wing, -19, -4 - 22 * wing); g.quadraticCurveTo(-8, -2, -6, 2);
      g.fill();
      // хвост (у золотой — длинные ленты, у босса — веер)
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      if (b.kind === 3) {
        g.beginPath(); g.moveTo(-12, -2); g.lineTo(-31, -8); g.lineTo(-22, 0); g.lineTo(-30, 7); g.lineTo(-12, 4); g.fill();
      } else {
        g.beginPath(); g.moveTo(-12, -2); g.lineTo(-26, -6); g.lineTo(-24, 4); g.lineTo(-12, 4); g.fill();
      }
      // тело с контуром
      g.fillStyle = hurt ? '#ffffff' : k.body;
      g.strokeStyle = outline;
      g.beginPath(); g.ellipse(0, 0, 16, 9.5, 0, 0, TAU); g.fill(); g.stroke();
      g.fillStyle = hurt ? '#ffffff' : k.belly;
      g.beginPath(); g.ellipse(1, 3.5, 12, 5, 0, 0, Math.PI); g.fill();
      // голова
      g.fillStyle = hurt ? '#ffffff' : k.body;
      g.beginPath(); g.arc(14, -5, 7, 0, TAU); g.fill(); g.stroke();
      // Both mandibles overlap the front of the head (14, -5, r=7).
      if (b.kind === 4) {
        g.strokeStyle = '#28151c'; g.lineWidth = 1.05;
        g.fillStyle = '#bd6c32';
        g.beginPath();
        g.moveTo(17.7, -4.7);
        g.quadraticCurveTo(21.7, -4.9, 26.7, -3.2);
        g.lineTo(23.5, 0.55);
        g.quadraticCurveTo(20, 1.0, 17.5, -0.2);
        g.closePath(); g.fill(); g.stroke();
        g.fillStyle = '#ffbe4a';
        g.beginPath();
        g.moveTo(18.5, -8.8);
        g.bezierCurveTo(21.8, -9.3, 26.7, -8.6, 28.8, -6.5);
        g.quadraticCurveTo(32.1, -3.2, 27.9, 0.5);
        g.quadraticCurveTo(28.0, -3.25, 24.9, -3.8);
        g.quadraticCurveTo(21.5, -4.45, 17.9, -3.5);
        g.quadraticCurveTo(18.9, -5.8, 18.5, -8.8);
        g.closePath(); g.fill(); g.stroke();
        g.lineCap = 'round';
        g.beginPath(); g.moveTo(21.0, -7.15); g.quadraticCurveTo(22.3, -7.45, 23.5, -6.75); g.stroke();
      } else {
        g.fillStyle = '#f2a23a';
        g.beginPath(); g.moveTo(19.5, -7); g.lineTo(28, -4); g.lineTo(19.5, -2); g.fill();
      }
      // глаз
      g.fillStyle = b.kind === 4 ? PALETTE.gold : '#ffffff';
      g.beginPath(); g.arc(15.5, -6.5, 2.4, 0, TAU); g.fill();
      g.fillStyle = '#10131c';
      g.beginPath(); g.arc(16.2, -6.5, 1.2, 0, TAU); g.fill();

      if (b.kind === 3) {
        // хохолок золотой птицы
        g.fillStyle = '#fff2b0';
        g.beginPath(); g.moveTo(11, -11); g.lineTo(5, -17); g.lineTo(14, -12); g.fill();
      }
      if (b.kind === 4) {
        g.strokeStyle = '#28151c'; g.lineCap = 'round'; g.lineWidth = 1.4;
        g.beginPath(); g.moveTo(12.2, -9.15); g.quadraticCurveTo(14.8, -9.45, 18.35, -7.25); g.stroke();
        const charging = b.alive && this.windupT > 0;
        const crest = charging ? BOSS_ATTACKS[this.bossKind].color : PALETTE.gold;
        if (charging) ctx.r.glow(14.3, -15, 20, crest, 0.65 + Math.sin(this.t * 17) * 0.22);
        g.fillStyle = crest; g.lineWidth = 0.9;
        g.beginPath();
        g.moveTo(9.6, -10.1); g.lineTo(9.4, -17.5); g.lineTo(12.2, -13.0);
        g.lineTo(14.4, -19.6); g.lineTo(16.8, -13.2); g.lineTo(19.4, -18.0); g.lineTo(18.7, -10.2);
        g.quadraticCurveTo(14.2, -11.8, 9.6, -10.1);
        g.closePath(); g.fill(); g.stroke();
      }
      // ближнее крыло
      g.fillStyle = hurt ? '#ffffff' : k.wing;
      g.beginPath();
      g.moveTo(6, 0); g.quadraticCurveTo(-2, -4 - 24 * wing, -20, -2 - 26 * wing); g.quadraticCurveTo(-10, 2, -6, 4);
      g.fill();
      if (b.kind === 0 && !hurt) {
        // бирюзовое «зеркальце» на крыле утки
        g.fillStyle = '#5da89d';
        g.beginPath(); g.ellipse(-4, -2 - 8 * wing, 5, 1.8, -0.2, 0, TAU); g.fill();
      }
      if (b.kind === 5 && (b.armor ?? 0) > 0 && !hurt) {
        // стальные бронепластины броненосца: число полос отражает остаток брони
        const plates = Math.min(3, b.armor ?? 0);
        g.fillStyle = '#b9c7d8';
        g.strokeStyle = '#1c2633';
        g.lineWidth = 1;
        for (let i = 0; i < plates; i++) {
          const px = -7 + i * 5.2;
          g.fillRect(px, -3.5, 4.2, 7.5);
          g.strokeRect(px, -3.5, 4.2, 7.5);
        }
      }
    }

    // сноп зерна в клюве, если налётчик уносит добычу
    if (b.alive && b.raid === 2) {
      g.fillStyle = '#f2cf66';
      g.beginPath();
      g.ellipse(27, -2, 5.5, 2.4, 0.3, 0, TAU);
      g.fill();
    }

    g.restore();

    // тонкая полоска остатка прочности у раненых крепких птиц (кроме босса, у него своя шкала)
    if (b.alive && b.kind !== 4 && b.maxHp > 1 && b.hp < b.maxHp) {
      const bw = Math.max(18, b.r * 1.15);
      const bx = x - bw / 2;
      const by = y - b.r - 9;
      g.fillStyle = 'rgba(10, 20, 32, 0.65)';
      g.fillRect(bx - 1, by - 1, bw + 2, 4);
      g.fillStyle = b.kind === 3 ? PALETTE.gold : PALETTE.seaGlass;
      g.fillRect(bx, by, bw * clamp(b.hp / b.maxHp, 0, 1), 2);
    }
  }
}
