import { duel } from '../core/Duel';
import { drawGun, gunLen } from '../core/GunArt';
import { Scene, SceneContext, owns } from '../core/Engine';
import { equipped } from '../core/Shop';
import { drawIcon, IconId } from '../core/Icons';
import { Shell } from '../core/Shell';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, damp, lerp, makeRng, segmentHitsCircle, SpatialHash, TAU } from '../core/math';

interface Bird {
  x: number; y: number; r: number;
  vx: number; vy: number;
  flap: number; hp: number; maxHp: number; kind: 0 | 1 | 2 | 3 | 4 | 5; // 0 обычная, 1 быстрая, 2 жирная, 3 золотая, 4 босс, 5 броненосец
  armor?: number;
  lastHitBy?: 'p1' | 'p2';
  lastHitT?: number;
  alive: boolean; panic: number;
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
interface Shot { birds: Bird[]; }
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
  { name: 'ОБЫЧНОЕ',     color: '#7fd4ff', weight: 50 },
  { name: 'НЕОБЫЧНОЕ',   color: '#4a7dff', weight: 28 },
  { name: 'РЕДКОЕ',      color: '#b388ff', weight: 14 },
  { name: 'ЭПИЧЕСКОЕ',   color: '#ff5a5a', weight: 6 },
  { name: 'ЛЕГЕНДАРНОЕ', color: '#ffd166', weight: 2 },
] as const;

const UPGRADES: Upgrade[] = [
  // обычные
  { id: 'pellets', title: 'Картечь +2', symbol: 'pellets', tier: 0, max: 4, apply: (m) => { m.pellets += 2; } },
  { id: 'mag', title: 'Магазин +2', symbol: 'mag', tier: 0, max: 3, apply: (m) => { m.mag += 2; } },
  { id: 'reload', title: 'Быстрая зарядка', symbol: 'reload', tier: 0, max: 3, apply: (m) => { m.reload *= 0.78; } },
  { id: 'choke', title: 'Кучность', symbol: 'choke', tier: 0, max: 2, apply: (m) => { m.spread *= 0.7; m.bloomMax *= 0.6; m.aimRange *= 1.3; } },
  { id: 'range', title: 'Дальнобойность', symbol: 'pierce', tier: 1, max: 2, apply: (m) => { m.farDmg = Math.min(1, m.farDmg + (1 - m.farDmg) * 0.5); } },
  { id: 'time', title: '+10 секунд', symbol: 'time', tier: 0, max: 99, apply: (_m, g) => { g.addTime(10); } },
  // необычные
  { id: 'rate', title: 'Скорострельность', symbol: 'rate', tier: 1, max: 3, apply: (m) => { m.rate *= 0.8; } },
  { id: 'bigshot', title: 'Крупная дробь', symbol: 'bigshot', tier: 1, max: 2, apply: (m) => { m.hitPad += 4; } },
  { id: 'greed', title: 'Трофеи: +1 монета', symbol: 'coin', tier: 1, max: 2, apply: (m) => { m.coinBonus += 1; } },
  // редкие
  { id: 'pierce', title: 'Пробивная: +1 птица', symbol: 'pierce', tier: 2, max: 3, apply: (m) => { m.pierce += 1; } },
  { id: 'slow', title: 'Сонные птицы', symbol: 'slow', tier: 2, max: 2, apply: (m) => { m.slow *= 0.8; } },
  { id: 'crit', title: 'Меткий глаз: крит 25%', symbol: 'crit', tier: 2, max: 2, apply: (m) => { m.crit += 0.25; } },
  // эпические
  { id: 'explosive', title: 'Разрывная дробь', symbol: 'explosive', tier: 3, max: 1, apply: (m) => { m.explosive = true; } },
  { id: 'auto', title: 'Автомат', symbol: 'auto', tier: 3, max: 1, apply: (m) => { m.auto = true; m.mag += 4; m.rate = Math.min(m.rate, 0.16); } },
  { id: 'dmg', title: 'Тяжёлый заряд: урон +50%', symbol: 'dmg', tier: 3, max: 2, apply: (m) => { m.dmg *= 1.5; } },
  // легендарные
  { id: 'double', title: 'Очки ×2', symbol: 'double', tier: 4, max: 1, apply: (m) => { m.scoreMul *= 2; } },
  { id: 'wind', title: 'Второе дыхание: +30 с', symbol: 'wind', tier: 4, max: 1, apply: (m) => { m.secondWind = true; } },
];

const KINDS = [
  { body: '#2b3550', wing: '#1b2238', belly: '#56658f', pts: 100, name: '' },
  { body: '#7a3fa0', wing: '#4d2470', belly: '#b07fd0', pts: 180, name: 'стриж' },
  { body: '#8a5a2b', wing: '#5c3a18', belly: '#d9a35c', pts: 260, name: 'гусь' },
  { body: '#ffcf3a', wing: '#e09a12', belly: '#fff2b0', pts: 500, name: 'золотая' },
  { body: '#5a1420', wing: '#2e0a12', belly: '#b03a48', pts: 1500, name: 'босс' },
  { body: '#3a4a5e', wing: '#202a36', belly: '#7f94ab', pts: 450, name: 'броненосец' },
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
  private partnerAim = { x: 300, y: 200, shootT: 0 };
  private partnerCooldown = 0;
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
  /** Тип вожака: 0 — зовёт стаю, 1 — крикун (обнуляет магазин), 2 — бомбардир (клинит ружьё). */
  private bossKind = 0;
  private abilT = 5;
  /** Крик набирает силу: пока > 0, его можно сорвать попаданиями. */
  private screamT = 0;
  private screamHits = 0;
  /** «Снаряды» бомбардира: летят в ружьё, их можно сбить. */
  private poops: { x: number; y: number; vx: number; vy: number; alive: boolean }[] = [];
  /** Ружьё заклинило, сек. */
  private jamT = 0;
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
    const ctx = this.ctxRef!;
    const n = this.choosing?.options.length ?? 1;
    return clamp(Math.floor((this.aim.x / ctx.w) * n), 0, n - 1);
  }

  /** rare — награда за золотую птицу или вожака: только редкие и выше. */
  private openChoice(rare: boolean) {
    const pool = UPGRADES.filter(u => (this.taken[u.id] ?? 0) < u.max && (!rare || u.tier >= 2));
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
    this.taken[u.id] = (this.taken[u.id] ?? 0) + 1;
    u.apply(this.mods, this);
    this.maxAmmo = this.mods.mag;
    this.ammo = this.maxAmmo;
    this.reloading = 0;
    this.choosing = null;
    this.wantShot = false;
    ctx.audio.pickup();
    ctx.input.vibrate(25);
    ctx.r.flash(TIERS[u.tier].color, 0.2);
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
    this.restart();
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 1);
    this.birds.length = 0; this.pellets.length = 0;
    this.aim.reset(ctx.w / 2, ctx.h * 0.42);
    this.recoil = 0; this.kick = 0; this.muzzle = 0; this.hitMark = 0;
    this.clouds.length = 0;
    for (let i = 0; i < 7; i++) {
      this.clouds.push({
        x: this.rng() * 1.2 - 0.1, y: 0.06 + this.rng() * 0.36,
        s: 0.5 + this.rng(), v: 0.004 + this.rng() * 0.01,
      });
    }
    this.initMarsh();
    this.mods = BirdHunt.baseMods(equipped(ctx.save, 'weapon')); this.taken = {};
    // Автомат уже умеет очередь — улучшение «Автомат» ему не предлагаем.
    if (this.mods.auto) this.taken.auto = 1;
    // Пулевому оружию «картечь» и «крупная дробь» ни к чему.
    if (this.mods.bullet) { this.taken.pellets = 99; this.taken.bigshot = 99; }
    // Улучшения, которые этому оружию ничего не дают, не предлагаем вовсе.
    if (this.mods.spread < 0.02 && this.mods.bloom === 0) this.taken.choke = 99;
    if (this.mods.farDmg >= 1) this.taken.range = 99;
    this.heat = 0; this.spinUp = 0;
    this.poops.length = 0; this.jamT = 0; this.bossKind = 0; this.screamT = 0; this.abilT = 5; this.screamHits = 0; this.spin = 0;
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
    this.spawnWave(ctx);
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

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
    sky.addColorStop(0, '#10283A');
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
  private spawnWave(ctx: SceneContext) {
    // Каждая пятая волна — босс: он один, но зовёт подмогу.
    if (this.wave % 5 === 0) { this.spawnBoss(ctx); return; }
    const count = Math.min(3 + this.wave * 2, 14);
    // С каждыми тремя волнами птицы крепче на одно попадание.
    const tough = Math.floor((this.wave - 1) / 3);
    const fromLeft = this.rng() < 0.5;
    const baseY = lerp(ctx.h * 0.18, ctx.h * 0.5, this.rng());
    // Раз в четыре волны в стае летит золотая птица — за неё редкое улучшение.
    const gold = this.wave % 4 === 3 ? Math.floor(this.rng() * count) : -1;
    for (let i = 0; i < count; i++) {
      const isCoop = duel.connected;
      const kind: 0 | 1 | 2 | 3 | 4 | 5 = i === gold ? 3
        : (isCoop && this.rng() < 0.22 && this.wave > 1) ? 5 // бронированный ворон только в коопе
        : this.rng() < 0.15 && this.wave > 2 ? 2
        : this.rng() < 0.25 + this.wave * 0.03 ? 1 : 0;
      const speed = kind === 3 ? 330 : kind === 5 ? 190 + this.wave * 10 : kind === 1 ? 250 + this.wave * 12 : kind === 2 ? 105 : 150 + this.wave * 8;
      // Стая входит клином: птицы растянуты за краем экрана и влетают по очереди.
      const back = 40 + i * 34 + this.rng() * 20;
      const hp = kind === 5 ? 2 + tough : kind === 2 ? 3 + tough * 2 : kind === 3 ? 2 : 1 + tough;
      const worldW = isCoop ? ctx.w * 1.5 : ctx.w;
      this.birds.push({
        x: fromLeft ? -back : worldW + back,
        y: clamp(baseY + (this.rng() * 2 - 1) * ctx.h * 0.2, ctx.h * 0.1, ctx.h * 0.68),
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

  private spawnBoss(ctx: SceneContext) {
    const hp = 70 + this.wave * 12;
    this.bossKind = (Math.floor(this.wave / 5) - 1) % 3;
    this.abilT = 5; this.screamT = 0; this.poops.length = 0;
    const b: Bird = {
      x: -70, y: ctx.h * 0.28, r: 44, vx: 110, vy: 0, flap: 0, hp, maxHp: hp, kind: 4,
      alive: true, panic: 0, entered: false, falling: false, spin: 0, hurt: 0, raid: 0, tx: 0,
    };
    this.birds.push(b);
    this.boss = b;
    this.minionT = 2.5;
  }

  private gunPivot(ctx: SceneContext) { return { x: ctx.w / 2, y: ctx.h + 26 }; }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) { this.wantShot = false; return; }
    const { pen, r, audio } = ctx;
    this.t += dt;

    if (this.over) {
      this.overTimer += dt;
      if (this.overTimer > 1.0) {
        this.shell.finish(ctx, {
          title: 'ОХОТА ОКОНЧЕНА',
          score: this.score,
          note: `сбито ${this.kills} · упущено ${this.misses} · зерна унесли ${this.grain}`,
        });
      }
      return;
    }

    // На передышке и при выборе улучшения время раунда стоит.
    const frozen = this.intermission > 0 || !!this.choosing;
    if (this.choosing) this.choosing.t += dt;
    const before = this.timeLeft;
    if (!frozen) this.timeLeft -= dt;
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) audio.beep(false);
    if (this.timeLeft <= 0) {
      if (this.mods.secondWind && !this.usedWind) {
        this.usedWind = true;
        this.timeLeft = 30;
        r.flash('#ffd166', 0.35);
        r.popup(ctx.w / 2, ctx.h * 0.3, 'ВТОРОЕ ДЫХАНИЕ', '#ffd166', 22);
        audio.win();
      } else { this.timeLeft = 0; this.over = true; audio.fail(); return; }
    }

    // --- прицел ---------------------------------------------------------------
    const isCoop = duel.connected;
    const worldW = isCoop ? ctx.w * 1.5 : ctx.w;
    const d = ctx.input.consumeDelta();
    if (pen.hover && pen.hoverDistance < 0.45 && pen.source === 'native') {
      // Перо у экрана — наводимся абсолютно, прямо под кончик.
      this.aim.follow(pen.hoverX * worldW, pen.hoverY * ctx.h, dt);
    } else {
      this.aim.move(d.dx * ctx.w * BirdHunt.AIM_GAIN, d.dy * ctx.h * BirdHunt.AIM_GAIN, dt,
        16, 16, worldW - 16, ctx.h - 44);
    }
    if (isCoop) {
      r.camX = damp(r.camX, clamp(this.aim.x, ctx.w / 2, worldW - ctx.w / 2), 0.12, dt);
    } else {
      r.camX = ctx.w / 2;
      r.camY = ctx.h / 2;
    }

    // --- напарник (кооператив только в дуэли) ---------------------------------
    if (isCoop) {
      this.partnerAim.shootT = Math.max(0, this.partnerAim.shootT - dt);
      const targetBird = this.birds.find(b => b.alive && b.entered && Math.abs(b.x - this.partnerAim.x) < 400);
      if (targetBird) {
        this.partnerAim.x = damp(this.partnerAim.x, targetBird.x + targetBird.vx * 0.08, 0.07, dt);
        this.partnerAim.y = damp(this.partnerAim.y, targetBird.y + targetBird.vy * 0.08, 0.07, dt);
        this.partnerCooldown -= dt;
        if (this.partnerCooldown <= 0 && this.intermission <= 0 && !this.choosing) {
          this.partnerCooldown = 1.3 + this.rng() * 0.6;
          this.partnerAim.shootT = 0.22;
          r.burst(this.partnerAim.x, this.partnerAim.y, 8, 140, '#ffd166', 0.25);
          audio.gun('gun_pistol');
          if (Math.hypot(targetBird.x - this.partnerAim.x, targetBird.y - this.partnerAim.y) < targetBird.r + 24) {
            if (targetBird.kind === 5 && (targetBird.armor ?? 0) > 0) {
              targetBird.armor!--;
              audio.hit();
              r.burst(targetBird.x, targetBird.y, 8, 140, '#aab4c8', 0.3);
              r.popup(targetBird.x, targetBird.y - 15, 'БРОНЯ −1', '#aab4c8', 12);
            } else {
              const now = this.t;
              if (targetBird.lastHitBy === 'p1' && now - (targetBird.lastHitT ?? 0) < 0.8) {
                r.burst(targetBird.x, targetBird.y, 20, 260, '#ffd166', 0.55);
                r.popup(targetBird.x, targetBird.y - 28, '⚡ КООП-ЗАЛП! +500', '#ffd166', 18);
                this.score += 500;
                ctx.save.coins += 2;
              }
              targetBird.lastHitBy = 'p2';
              targetBird.lastHitT = now;
              this.damage(ctx, targetBird, false);
            }
          }
        }
      }
    }

    this.kick = damp(this.kick, 0, 0.07, dt);
    this.recoil = damp(this.recoil, 0, 0.08, dt);
    this.muzzle = damp(this.muzzle, 0, 0.04, dt);
    this.hitMark = Math.max(0, this.hitMark - dt);
    this.waveBanner = Math.max(0, this.waveBanner - dt);
    for (const c of this.clouds) {
      c.x += c.v * dt;
      if (c.x > 1.25) c.x = -0.25;
    }

    // --- перезарядка / выстрел -------------------------------------------------
    this.holdTime = pen.button ? this.holdTime + dt : 0;
    this.fireCd -= dt;
    if (this.choosing) this.wantShot = false;
    // Автомат: кнопка зажата — очередь; перезарядка тогда только по пустому магазину.
    if (this.mods.auto && pen.button && !this.choosing && this.fireCd <= 0 && this.ammo > 0 && this.reloading <= 0) this.wantShot = true;
    if (this.reloading > 0) {
      this.reloading -= dt;
      if (this.reloading <= 0) { this.ammo = this.maxAmmo; audio.pickup(); ctx.input.vibrate(10); }
    } else {
      // Удержание — перезарядка заранее; пустой магазин заряжается сам.
      if (!this.mods.auto && this.holdTime > 0.45 && this.ammo < this.maxAmmo) this.startReload(ctx);
      if (this.ammo === 0) {
        this.emptyTimer += dt;
        if (this.emptyTimer > 0.25) this.startReload(ctx);
      }
    }

    if (this.wantShot) {
      this.wantShot = false;
      // Темп стрельбы задаёт оружие: частые клики раньше срока не стреляют.
      if (this.reloading <= 0 && this.fireCd <= 0 && this.jamT <= 0 && (this.mods.weapon !== 'gun_mini' || this.spinUp >= 1)) {
        if (this.ammo > 0) this.fire(ctx);
        else this.startReload(ctx);
      }
    }

    // --- налёты на поле: время от времени птица пикирует за зерном --------------
    if (this.intermission <= 0 && !this.choosing) {
      this.raidT -= dt;
      if (this.raidT <= 0) {
        this.raidT = Math.max(2.8, 7 - this.wave * 0.35) + this.rng() * 2;
        const pool = this.birds.filter(b => b.alive && b.entered && b.kind !== 4 && b.raid === 0);
        if (pool.length) {
          const b = pool[Math.floor(this.rng() * pool.length)];
          b.raid = 1;
          b.tx = clamp(b.x + (this.rng() - 0.5) * 240, 60, ctx.w - 60);
          audio.tick();
        }
      }
    }

    // --- птицы: boids + паника --------------------------------------------------
    this.updateFlock(ctx, dt);

    // --- дробь ------------------------------------------------------------------
    for (const p of this.pellets) {
      p.px = p.x; p.py = p.y;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt;
      if (p.life <= 0) continue;

      // Непрерывная проверка попадания: дробь за кадр пролетает ~40 px,
      // мелкая птица радиусом 13 иначе проскочит насквозь.
      let hit: Bird | null = null;
      const mx = (p.x + p.px) / 2, my = (p.y + p.py) / 2;
      this.hash.query(mx, my, 60, (b) => {
        if (hit || !b.alive) return;
        if (this.mods.through && p.shot.birds.includes(b)) return;
        if (segmentHitsCircle(p.px, p.py, p.x, p.y, b.x, b.y, b.r + BirdHunt.HIT_PAD + this.mods.hitPad)) hit = b;
      });
      if (hit) {
        const b: Bird = hit;
        const shot = p.shot;
        // Уже задетой этим выстрелом птице достаётся каждая дробина; новая
        // птица — только пока выстрел не исчерпал лимит.
        const known = shot.birds.includes(b);
        if (this.mods.through) {
          // пуля: каждую птицу задевает один раз и летит дальше, пока есть пробитие
          if (!known) {
            if (shot.birds.length < 1 + this.mods.pierce) { shot.birds.push(b); this.damage(ctx, b, false); }
            if (shot.birds.length >= 1 + this.mods.pierce) p.life = 0;
          }
        } else {
          p.life = 0;
          if (known) this.damage(ctx, b, false);
          else if (shot.birds.length < 1 + this.mods.pierce) { shot.birds.push(b); this.damage(ctx, b, false); }
        }
      }
    }
    // помёт бомбардира: дробь сбивает его на лету
    for (const pp of this.poops) {
      pp.x += pp.vx * dt; pp.y += pp.vy * dt;
      for (const p of this.pellets) {
        if (p.life <= 0 || !pp.alive) continue;
        if (segmentHitsCircle(p.px, p.py, p.x, p.y, pp.x, pp.y, 15)) {
          pp.alive = false; p.life = 0;
          this.score += 50;
          r.popup(pp.x, pp.y - 14, 'сбит +50', '#7dffb0', 13);
          r.burst(pp.x, pp.y, 12, 180, '#8a6a3a', 0.4, 300);
        }
      }
      if (pp.alive && pp.y >= ctx.h - 40) {
        pp.alive = false;
        this.jamT = 3.5;
        r.popup(ctx.w / 2, ctx.h - 90, 'РУЖЬЁ ЗАКЛИНИЛО', '#ff8080', 16);
        r.addShake(8); audio.thud(); ctx.input.vibrate(60);
      }
    }
    compact(this.poops, (pp) => pp.alive);
    this.jamT = Math.max(0, this.jamT - dt);
    this.spinUp = clamp(this.spinUp + (pen.button && this.reloading <= 0 ? dt / 0.5 : -dt / 0.6), 0, 1);
    this.spin += dt * (this.mods.weapon === 'gun_mini' ? 2 + this.spinUp * 30 : 0);
    this.heat = Math.max(0, this.heat - dt * 0.12);
    compact(this.pellets, (p) => p.life > 0 && p.y > -60 && p.x > -60 && p.x < ctx.w + 60);

    // --- волны ------------------------------------------------------------------
    let aliveCount = 0;
    for (const b of this.birds) if (b.alive) aliveCount++;
    if (this.intermission > 0) {
      // Передышка: сначала выбор улучшений (если заработаны), потом новая волна.
      if (!this.choosing) {
        if (this.rareDue > 0) { this.rareDue--; if (!this.openChoice(true)) this.addTime(10); }
        else if (this.upgradesDue > 0) { this.upgradesDue--; if (!this.openChoice(false)) this.addTime(10); }
        else {
          this.intermission -= dt;
          if (this.intermission <= 0) {
            this.wave++;
            this.waveTimer = 0;
            this.waveBanner = 1.6;
            this.spawnWave(ctx);
          }
        }
      }
    } else {
      this.waveTimer += dt;
      const bossAlive = !!this.boss && this.boss.alive;
      if (bossAlive && this.bossKind === 1) {
        // Крикун: набирает воздух (кольцо сжимается) и криком вышибает все
        // патроны из магазина. Три попадания за это время срывают крик.
        const boss = this.boss!;
        if (this.screamT > 0) {
          this.screamT -= dt;
          if (this.screamHits >= 3) {
            this.screamT = 0; this.abilT = 6;
            r.popup(boss.x, boss.y - 70, 'крик сорван', '#7dffb0', 15);
          } else if (this.screamT <= 0) {
            this.ammo = 0; this.reloading = 0; this.emptyTimer = 0;
            this.abilT = 7;
            r.addShake(16); r.flash('#ffffff', 0.25);
            r.popup(this.aim.x, this.aim.y - 40, 'ПАТРОНЫ ВЫБИТЫ', '#ff8080', 17);
            audio.fail(); ctx.input.vibrate(80);
          }
        } else {
          this.abilT -= dt;
          if (this.abilT <= 0) { this.screamT = 1.6; this.screamHits = 0; audio.beep(false); }
        }
      }
      if (bossAlive && this.bossKind === 2) {
        // Бомбардир: целит помётом в ружьё. Долетит — заклинит; сбей на подлёте.
        this.abilT -= dt;
        if (this.abilT <= 0) {
          this.abilT = 3.6;
          const boss = this.boss!, gun = this.gunPivot(ctx);
          const T = 2.3;
          this.poops.push({ x: boss.x, y: boss.y + 30, vx: (gun.x - boss.x) / T, vy: (gun.y - 60 - boss.y - 30) / T, alive: true });
          audio.tick();
        }
      }
      if (bossAlive && this.bossKind === 0) {
        // Подмога босса: пара птиц вылетает из-под его крыльев.
        this.minionT -= dt;
        if (this.minionT <= 0 && aliveCount < 7) {
          this.minionT = 3.8;
          for (const dir of [-1, 1]) {
            this.birds.push({
              x: this.boss!.x, y: this.boss!.y + 20, r: 14, vx: dir * 190, vy: 60, flap: 0,
              hp: 1, maxHp: 1, kind: 1, alive: true, panic: 0, entered: true, falling: false, spin: 0, hurt: 0, raid: 0, tx: 0,
            });
          }
        }
      }
      if (aliveCount === 0 || (this.waveTimer > 14 && !bossAlive)) {
        // Волна кончилась. Уцелевшие улетают, игроку — три секунды выдохнуть.
        for (const b of this.birds) if (b.alive) { b.entered = true; b.panic = 1; }
        this.intermission = 3;
        this.addTime(5);
        while (this.score >= this.nextUpgradeAt) {
          this.upgradesDue++;
          // Каждое следующее улучшение стоит заметно дороже предыдущего.
          this.prevUpgradeAt = this.nextUpgradeAt;
          this.upgradeStep = Math.round(this.upgradeStep * 1.45 / 50) * 50;
          this.nextUpgradeAt += this.upgradeStep;
        }
        if (this.ammo < this.maxAmmo) this.startReload(ctx);
      }
    }
    compact(this.birds, (b) => b.alive || b.falling);

    r.camX = ctx.w / 2; r.camY = ctx.h / 2;
  }

  private startReload(ctx: SceneContext) {
    if (this.reloading > 0 || this.ammo >= this.maxAmmo) return;
    this.reloading = this.mods.reload;
    this.emptyTimer = 0;
    ctx.audio.tick();
  }

  private fire(ctx: SceneContext) {
    this.ammo--;
    this.emptyTimer = 0;
    const pivot = this.gunPivot(ctx);
    const ax = this.aim.x, ay = this.aim.y;
    let dx = ax - pivot.x, dy = ay - pivot.y;
    const len = Math.hypot(dx, dy) || 1;
    dx /= len; dy /= len;
    // Дробь вылетает из дульного среза — так читается перспектива.
    const ox = pivot.x + dx * gunLen(this.mods.weapon) * 1.9, oy = pivot.y + dy * gunLen(this.mods.weapon) * 1.9;
    this.fireCd = this.mods.rate;
    const shot: Shot = { birds: [] };
    for (let i = 0; i < this.mods.pellets; i++) {
      // Разлёт: центральная дробина точная, остальные по гауссоподобному конусу.
      const spread = (this.rng() + this.rng() - 1) * (this.mods.spread * (i === 0 && !this.mods.bullet ? 0 : 1) + this.heat);
      const ca = Math.cos(spread), sa = Math.sin(spread);
      const rx = dx * ca - dy * sa, ry = dx * sa + dy * ca;
      this.pellets.push({
        x: ox, y: oy, px: ox, py: oy,
        vx: rx * BirdHunt.PELLET_SPEED,
        vy: ry * BirdHunt.PELLET_SPEED,
        life: 0.5, shot,
      });
    }
    // Отдача подбрасывает прицел — стрелять очередями невыгодно.
    const light = this.mods.bullet && this.mods.auto;
    this.heat = Math.min(this.mods.bloomMax, this.heat + this.mods.bloom);
    this.kick = -this.mods.kick;
    this.muzzle = light ? 0.5 : 1;
    this.recoil = light ? 0.35 : 1;
    ctx.r.addShake(light ? 1.5 : 5);
    ctx.r.burst(ox, oy, 8, 240, '#ffe2a8', 0.2);
    ctx.audio.gun(this.mods.weapon);
    ctx.input.vibrate(18);

    // паника: все птицы в радиусе слышат выстрел
    for (const b of this.birds) {
      if (!b.alive) continue;
      const dd = Math.hypot(b.x - ax, b.y - ay);
      if (dd < 240) b.panic = Math.max(b.panic, 1 - dd / 240);
    }
  }

  private damage(ctx: SceneContext, b: Bird, chained: boolean) {
    // Чем дальше птица от прицела, тем слабее по ней попадание: шальная
    // дробина на краю конуса не должна валить так же, как выстрел в упор.
    const off = Math.max(0, Math.hypot(b.x - this.aim.x, b.y - this.aim.y) - b.r);
    // И чем дальше птица от стрелка, тем слабее: у каждого оружия своя дальность.
    const far = clamp((Math.hypot(b.x - ctx.w / 2, b.y - ctx.h) / ctx.h - 0.45) / 0.6, 0, 1);
    const falloff = chained ? 1 : clamp(1 - (off - this.mods.aimTol) / this.mods.aimRange, 0.2, 1) * lerp(1, this.mods.farDmg, far);
    if (b.kind === 4 && this.screamT > 0) this.screamHits++;

    // Броня бронированного ворона поглощает попадания
    if (b.kind === 5 && (b.armor ?? 0) > 0) {
      b.armor!--;
      ctx.audio.hit();
      ctx.r.burst(b.x, b.y, 10, 160, '#aab4c8', 0.35);
      ctx.r.popup(b.x, b.y - b.r - 18, 'БРОНЯ −1', '#aab4c8', 13);
      b.hurt = 0.12;
      return;
    }

    const now = this.t;
    if (b.lastHitBy === 'p2' && now - (b.lastHitT ?? 0) < 0.8) {
      ctx.r.burst(b.x, b.y, 20, 260, '#ffd166', 0.55);
      ctx.r.popup(b.x, b.y - 30, '⚡ КООП-ЗАЛП! +500', '#ffd166', 18);
      this.score += 500;
      ctx.save.coins += 2;
    }
    b.lastHitBy = 'p1';
    b.lastHitT = now;

    // кровь от попадания
    for (let i = 0; i < 4; i++) {
      ctx.r.spawn(b.x, b.y, (this.rng() - 0.5) * 200, (this.rng() - 0.7) * 160, 0.7, 2.2, '#b0141e', { drag: 1.2, gravity: 500, additive: false });
    }
    const crit = !chained && this.rng() < this.mods.crit;
    b.hp -= chained ? 1 : this.mods.dmg * (crit ? 2 : 1) * falloff;
    if (crit) ctx.r.popup(b.x, b.y - b.r - 22, 'КРИТ', '#ff5a5a', 13);
    b.hurt = 0.15;
    this.hitMark = 0.18;
    for (let i = 0; i < 5; i++) {
      ctx.r.spawn(b.x, b.y, (this.rng() - 0.5) * 160, (this.rng() - 0.6) * 120,
        0.9, 2.5, KINDS[b.kind].belly, { drag: 1.4, gravity: 160, additive: false });
    }
    if (b.hp > 0) { ctx.audio.hit(); b.panic = 1; return; }

    if (b.raid === 2) { this.addTime(3); ctx.r.popup(b.x, b.y - b.r - 28, 'зерно спасено +3 с', '#7dffb0', 13); }
    else if (b.raid === 1) ctx.r.popup(b.x, b.y - b.r - 28, 'налёт сорван', '#7dffb0', 13);
    b.alive = false;
    b.falling = true;
    b.spin = (this.rng() - 0.5) * 14;
    b.vx *= 0.4;
    b.vy = -120;
    this.streak++;
    this.kills++;
    const bonus = 1 + Math.min(this.streak, 10) * 0.15;
    const gain = Math.round(KINDS[b.kind].pts * bonus * this.mods.scoreMul);
    this.score += gain;
    ctx.save.coins += 1 + this.mods.coinBonus;
    ctx.r.popup(b.x, b.y - b.r - 10, `+${gain}`, this.streak >= 3 ? '#ffd166' : '#ffffff', b.kind === 2 ? 18 : 15);
    ctx.r.burst(b.x, b.y, 14, 200, '#fff0d0', 0.4, 300);
    if (this.mods.explosive && b.kind !== 4) {
      // разрывной заряд: птицу разносит — тушка не падает, летят клочья
      b.falling = false;
      for (let i = 0; i < 26; i++) {
        const a = this.rng() * TAU, sp = 120 + this.rng() * 320;
        ctx.r.spawn(b.x, b.y, Math.cos(a) * sp, Math.sin(a) * sp - 80, 0.9, 2.5 + this.rng() * 3,
          i % 3 === 0 ? KINDS[b.kind].wing : '#a01018', { drag: 1.1, gravity: 620, additive: false });
      }
      ctx.r.addShake(4);
    }
    ctx.audio.hit();
    ctx.input.vibrate(30);
    if (b.kind === 4) {
      this.boss = null;
      this.rareDue++;
      this.addTime(15);
      ctx.save.coins += 5;
      ctx.r.addShake(18);
      ctx.r.flash('#ff6b6b', 0.3);
      ctx.r.burst(b.x, b.y, 60, 420, '#ff8a6b', 1.1, 200);
      ctx.audio.explode();
    }
    if (b.kind === 3) {
      this.rareDue++;
      ctx.r.flash('#ffd166', 0.25);
      ctx.r.burst(b.x, b.y, 30, 300, '#ffd166', 0.9, 200);
      ctx.audio.win();
    }
    // Разрывная дробь: сбитая птица задевает соседей. Цепочка — один шаг,
    // иначе плотная стая складывалась бы от одного выстрела.
    if (this.mods.explosive && !chained) {
      ctx.r.burst(b.x, b.y, 22, 320, '#ff9f43', 0.5);
      for (const o of this.birds) {
        if (o === b || !o.alive) continue;
        if (Math.hypot(o.x - b.x, o.y - b.y) < 85) this.damage(ctx, o, true);
      }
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
    this.hash.clear();
    for (const b of this.birds) if (b.alive) this.hash.insert(b);

    for (const b of this.birds) {
      if (b.falling) {
        b.vy += 900 * dt;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.flap += b.spin * dt;
        if (b.y > ctx.h - 30) {
          b.falling = false;
          ctx.r.burst(b.x, ctx.h - 44, 8, 120, '#9ad27a', 0.4, 300);
        }
        continue;
      }
      if (!b.alive) continue;
      b.hurt = Math.max(0, b.hurt - dt);
      if (b.raid > 0) {
        // Налётчик не слушает стаю: пикирует к полю, хватает зерно и уносит.
        const fieldY = ctx.h - 58;
        if (b.raid === 1) {
          const dx = b.tx - b.x, dy = fieldY - b.y;
          const dist = Math.hypot(dx, dy) || 1;
          const sp = 250 * this.mods.slow;
          b.vx = (dx / dist) * sp; b.vy = (dy / dist) * sp;
          if (dist < 16) {
            b.raid = 2;
            this.grain++;
            this.timeLeft = Math.max(1, this.timeLeft - 3);
            ctx.r.popup(b.x, b.y - 24, '−3 с', '#ff8080', 17);
            ctx.r.burst(b.x, fieldY, 12, 150, '#f0c84a', 0.5, 300);
            ctx.audio.fail();
            ctx.input.vibrate(30);
            b.vx = (b.x < ctx.w / 2 ? -1 : 1) * 240; b.vy = -170;
          }
        } else {
          b.vy = Math.min(b.vy + 60 * dt, -40);
          if (b.y < -40 || b.x < -50 || b.x > ctx.w + 50) { b.alive = false; continue; }
        }
        b.x += b.vx * dt; b.y += b.vy * dt;
        b.flap += dt * 14;
        continue;
      }
      if (b.kind === 4) {
        // Босс не боится выстрелов и не улетает: ходит от края к краю.
        if (b.x > 60 && b.x < ctx.w - 60) b.entered = true;
        if (b.entered && (b.x < 60 || b.x > ctx.w - 60)) b.vx = Math.abs(b.vx) * (b.x < 60 ? 1 : -1);
        const rage = 1 + (1 - b.hp / b.maxHp) * 0.8;
        b.x += b.vx * rage * this.mods.slow * dt;
        b.y = ctx.h * 0.28 + Math.sin(b.flap * 0.2) * ctx.h * 0.12;
        b.flap += dt * 7;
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
        const dx = b.x - this.aim.x, dy = b.y - this.aim.y;
        const d = Math.hypot(dx, dy) || 1;
        b.vx += (dx / d) * 700 * b.panic * dt;
        b.vy += (dy / d) * 700 * b.panic * dt - 160 * b.panic * dt; // вверх, к небу
        b.panic = damp(b.panic, 0, 0.5, dt);
      }

      // держим в вертикальных границах неба
      if (b.y < 36) b.vy += 500 * dt;
      if (b.y > ctx.h * 0.7) b.vy -= 500 * dt;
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
      const inside = b.x > 0 && b.x < ctx.w;
      if (inside) b.entered = true;
      else if (b.entered && (b.x < -50 || b.x > ctx.w + 50)) {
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

    r.camera();

    for (const b of this.birds) this.drawBird(ctx, b);

    // дробь — тонкие штрихи; пули — яркие трассеры
    g.strokeStyle = this.mods.bullet ? 'rgba(255,214,120,0.95)' : 'rgba(255,244,210,0.85)';
    g.lineWidth = this.mods.bullet ? (this.mods.weapon === 'gun_rifle' ? 3 : 2.2) : 1.5;
    g.lineCap = 'round';
    g.beginPath();
    for (const p of this.pellets) {
      g.moveTo(p.px, p.py);
      g.lineTo(p.x, p.y);
    }
    g.stroke();
    g.lineCap = 'butt';

    // помёт бомбардира и предупреждение, куда он летит
    for (const pp of this.poops) {
      r.circle(pp.x, pp.y, 11, '#6a4a22');
      r.circle(pp.x - 3, pp.y - 4, 6, '#8a6a3a');
      r.ring(pp.x, pp.y, 17 + Math.sin(this.t * 16) * 3, 'rgba(255,90,90,0.8)', 2);
    }
    // крик набирает силу: кольцо сжимается к боссу
    if (this.boss && this.boss.alive && this.screamT > 0) {
      const k = this.screamT / 1.6;
      r.ring(this.boss.x, this.boss.y, 60 + k * 160, '#ff5a5a', 4);
      r.label(`сбей крик: ${Math.max(0, 3 - this.screamHits)}`, this.boss.x, this.boss.y - 76, 13, '#ff8080', 'center');
    }

    r.drawParticles();

    // передний план плавней: топкий берег, камыш с рогозом и золотой рис (цель налётчиков у h - 58)
    const worldW = duel.connected ? w * 1.5 : w;
    const bankY = h - 42;
    const grainY = h - 58;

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
    g.moveTo(-20, h + 20);
    for (let x = -20; x <= worldW + 20; x += 10) {
      const sway = Math.sin(this.t * 1.7 + x * 0.04) * 3.5;
      const top = grainY + 3 - Math.sin(x * 0.025) * 6 - ((x * 13) % 9);
      g.lineTo(x + sway, top);
      g.lineTo(x + 5 + sway * 0.5, top + 11);
    }
    g.lineTo(worldW + 20, h + 20);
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
      g.moveTo(rx, h + 4);
      g.quadraticCurveTo(rx + sway * 0.45, h - rd.h * 0.45, rx + sway, topY);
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
    g.fillRect(-20, h - 22, worldW + 40, 44);

    // крошечные болотные светлячки/пыльца над камышом
    for (const m of this.motes) {
      const mx = m.x * worldW + Math.sin(this.t * m.sp + m.ph) * 8;
      const my = m.y * h + Math.cos(this.t * m.sp * 1.3 + m.ph) * 5;
      const a = 0.25 + 0.45 * (0.5 + 0.5 * Math.sin(this.t * 2.4 + m.ph));
      g.fillStyle = `rgba(210, 245, 190, ${a.toFixed(3)})`;
      g.beginPath();
      g.arc(mx, my, m.r, 0, TAU);
      g.fill();
    }
    // ружьё: ствол из-под нижнего края, смотрит на прицел
    const pivot = this.gunPivot(ctx);
    const ax = this.aim.x, ay = this.aim.y + this.kick;
    const ang = Math.atan2(ay - pivot.y, ax - pivot.x);
    g.save();
    g.translate(pivot.x, pivot.y);
    g.rotate(ang);
    g.translate(-this.recoil * 10, 0);
    g.scale(1.9, 1.9);
    drawGun(g, this.mods.weapon, this.spin, true);
    if (this.jamT > 0) {
      // помёт на стволе
      g.fillStyle = '#8a6a3a';
      g.beginPath(); g.ellipse(52, -2, 16, 9, 0, 0, TAU); g.fill();
      g.fillStyle = '#e8e0c8';
      g.beginPath(); g.ellipse(48, -4, 6, 4, 0, 0, TAU); g.fill();
    }
    g.restore();
    if (this.muzzle > 0.02) {
      r.glow(pivot.x + Math.cos(ang) * (gunLen(this.mods.weapon) * 1.9 + 8), pivot.y + Math.sin(ang) * (gunLen(this.mods.weapon) * 1.9 + 8), 40 + this.muzzle * 70, '#ffdc96', this.muzzle);
    }

    r.drawPopups();
    r.restore();

    // --- прицел ---------------------------------------------------------------
    r.ui();
    r.vignette(0.3);
    if (this.boss && this.boss.alive) {
      const bw = Math.min(320, w * 0.4);
      r.label(['ВОЖАК — зовёт стаю', 'КРИКУН — выбивает патроны', 'БОМБАРДИР — клинит ружьё'][this.bossKind], w / 2, 62, 11, '#ff9aa5', 'center', 800);
      r.bar(w / 2 - bw / 2, 70, bw, 9, this.boss.hp / this.boss.maxHp, '#ff4d5e', 'rgba(8,12,26,0.6)');
    }
    if (this.choosing) this.drawChoice(ctx);
    const reloading = this.reloading > 0;
    const spread = 13 + this.recoil * 16;
    const col = reloading ? '#ff8f8f' : this.hitMark > 0 ? '#ffd166' : '#EBF2EA';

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
      g.strokeStyle = '#ffd166';
      g.lineWidth = 2.6;
      g.stroke();
    }
    g.lineCap = 'butt';
    // прицел напарника (только в дуэли)
    if (duel.connected) {
      const pax = this.partnerAim.x - (r.camX - w / 2);
      const pay = this.partnerAim.y;
      r.glow(pax, pay, 22, '#ffd166', 0.5);
      r.circle(pax, pay, 3.5, '#ffd166');
      r.ring(pax, pay, 16, '#ffd166', 1.8);
      r.label('НАПАРНИК', pax, pay - 20, 9, '#ffd166', 'center', 800);
      if (this.partnerAim.shootT > 0) {
        r.glow(pax, pay, 34, '#ffd166', 0.85);
      }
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
    if (this.jamT > 0) r.juice('ЗАКЛИНИЛО', w / 2, h - 96, 15, '#ff8080', 0.6);

    r.label(`${Math.floor(this.score)}`, 18, 30, 28, '#ffffff', 'left', 800);
    r.label(`волна ${this.wave}`, 18, 55, 13, '#e6eeff');
    // До следующего улучшения: полоса и сколько очков осталось.
    {
      const span = this.nextUpgradeAt - this.prevUpgradeAt;
      const f = clamp((this.score - this.prevUpgradeAt) / span, 0, 1);
      const ready = this.score >= this.nextUpgradeAt;
      r.panel(12, 96, 150, 30, 9, 0.5);
      g.fillStyle = '#7dffb0';
      g.beginPath(); g.moveTo(24, 104); g.lineTo(30, 112); g.lineTo(26.5, 112); g.lineTo(26.5, 118); g.lineTo(21.5, 118); g.lineTo(21.5, 112); g.lineTo(18, 112); g.fill();
      r.bar(38, 102, 116, 7, f, ready ? '#ffd166' : '#7dffb0', 'rgba(255,255,255,0.12)');
      r.text(ready ? 'улучшение после волны' : `ещё ${Math.max(0, Math.ceil(this.nextUpgradeAt - this.score))}`, 38, 118, 9.5, ready ? '#ffd166' : '#a9bde8', 'left', 600);
    }
    if (this.streak > 1) r.juice(`серия ×${this.streak}`, w / 2, 66, 14, '#ffd166', clamp(this.streak / 10, 0, 1));

    const low = this.timeLeft < 10;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 16, tw, 7, this.timeLeft / 90, low ? '#ff6b6b' : '#ffd166', 'rgba(8,12,26,0.55)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 40, low ? 24 : 20, low ? '#ff6b6b' : '#ffffff', 'center', 800);

    if (this.waveBanner > 0) {
      g.globalAlpha = clamp(this.waveBanner * 2, 0, 1) * clamp((1.6 - this.waveBanner) * 6, 0, 1);
      r.label(`ВОЛНА ${this.wave}`, w / 2, h * 0.3, 26, '#ffffff', 'center', 800);
      g.globalAlpha = 1;
    }

    r.restore();
    this.shell.render(ctx);
  }

  private drawChoice(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    const ch = this.choosing!;
    const k = clamp(ch.t * 4, 0, 1);
    r.roundRect(0, 0, w, h, 0, `rgba(5,7,16,${0.72 * k})`);
    r.label(ch.rare ? '★ НАГРАДА ★' : 'УЛУЧШЕНИЕ', w / 2, h * 0.15, 18, ch.rare ? '#ffd166' : '#ffffff', 'center', 800);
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

  private drawBird(ctx: SceneContext, b: Bird) {
    if (!b.alive && !b.falling) return;
    const g = ctx.r.ctx;
    const k = KINDS[b.kind];
    const s = b.r / 16;
    const wing = b.falling ? 0.35 : Math.sin(b.flap);
    const hurt = b.hurt > 0;

    if (b.kind === 3 && b.alive) ctx.r.glow(b.x, b.y, 44, '#ffd166', 0.65);
    if (b.alive && b.raid === 1) {
      // налётчик: красная метка и пунктир до точки, куда он пикирует
      ctx.r.glow(b.x, b.y, 40, '#ff5a5a', 0.5 + Math.sin(this.t * 14) * 0.3);
      ctx.r.label('!', b.x, b.y - b.r - 14, 18, '#ff5a5a', 'center', 800);
      g.strokeStyle = 'rgba(255,90,90,0.5)'; g.lineWidth = 1.6; g.setLineDash([5, 7]);
      g.beginPath(); g.moveTo(b.x, b.y); g.lineTo(b.tx, ctx.h - 58); g.stroke();
      g.setLineDash([]);
    }
    if (b.kind === 4 && b.alive) ctx.r.glow(b.x, b.y, 110, '#ff3a4a', 0.35);

    g.save();
    g.translate(b.x, b.y);
    if (b.falling) g.rotate(b.flap);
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
      g.fillStyle = '#ebf2ea';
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
      // клюв (у босса хищный крючковатый)
      g.fillStyle = b.kind === 4 ? '#ffbe4a' : '#f2a23a';
      g.beginPath();
      if (b.kind === 4) {
        g.moveTo(19.5, -7); g.lineTo(29, -4.5); g.lineTo(27.5, -1); g.lineTo(24.5, -2.5); g.lineTo(19.5, -2);
      } else {
        g.moveTo(19.5, -7); g.lineTo(28, -4); g.lineTo(19.5, -2);
      }
      g.fill();
      // глаз
      g.fillStyle = b.kind === 4 ? '#ffd166' : '#ffffff';
      g.beginPath(); g.arc(15.5, -6.5, 2.4, 0, TAU); g.fill();
      g.fillStyle = '#10131c';
      g.beginPath(); g.arc(16.2, -6.5, 1.2, 0, TAU); g.fill();

      if (b.kind === 3) {
        // хохолок золотой птицы
        g.fillStyle = '#fff2b0';
        g.beginPath(); g.moveTo(11, -11); g.lineTo(5, -17); g.lineTo(14, -12); g.fill();
      }
      if (b.kind === 4) {
        // корона вожака
        g.fillStyle = '#ffd166';
        g.beginPath(); g.moveTo(8, -11); g.lineTo(9, -18); g.lineTo(12, -13); g.lineTo(14.5, -19); g.lineTo(17, -13); g.lineTo(20, -18); g.lineTo(20, -11); g.fill();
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
      const bx = b.x - bw / 2;
      const by = b.y - b.r - 9;
      g.fillStyle = 'rgba(10, 20, 32, 0.65)';
      g.fillRect(bx - 1, by - 1, bw + 2, 4);
      g.fillStyle = b.kind === 3 ? '#ffd166' : '#a0f2db';
      g.fillRect(bx, by, bw * clamp(b.hp / b.maxHp, 0, 1), 2);
    }
  }
}
