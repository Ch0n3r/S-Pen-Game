import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { owns, Scene, SceneContext } from '../core/Engine';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { angleDiff, clamp, damp, lerp, makeRng, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

const TRAIL_LEN = 10;
const MAX_FISH = 24;
const MAX_MOTES = 36;
const MAX_RIPPLES = 28;
const MAX_KELP = 11;
const REEF_W = 720;
const REEF_H = 405;
const START_TIME = 36;
const KOI_TIME = 2.5;
const SHELTER_TIME = 0.24;
const MAX_BARRACUDAS = 2;
const MAX_JELLIES = 5;
const CONE_HALF = 0.64;
const CONE_DOT = Math.cos(CONE_HALF);
const SURGE_TIME = 1;
const SURGE_RADIUS = 172;
const HOVER_TTL_MS = 250;
const HOST_LURE_HALF = 0.022;
const NET_UNIT = 1000;

const SEA_GLASS = PALETTE.seaGlass;
const APRICOT = PALETTE.copper;
const PAPER = PALETTE.vellum;
const SILVER = '#B8D6F8';
const GOLD = PALETTE.gold;
const REEF_RED = '#FF887F';
const JELLY_LIGHT = '#C8A5FF';
const SURGE_LIGHT = '#F8E7C5';
const TEAM = [SEA_GLASS, APRICOT] as const;

type Player = 0 | 1;
type Claim = Player | -1;
const enum Perk { Beam = 1, Calm = 2, Time = 4, Amber = 8 }
const enum FishKind { Minnow, Silverling, Koi }
const enum Mood { Patrol, Hunt, Retreat }

const SPECIES = [
  { size: 9, cruise: 31, sprint: 129, pull: 1, swim: 8.5 },    // Lantern minnow
  { size: 8, cruise: 44, sprint: 185, pull: 1.12, swim: 12 },   // Silverling
  { size: 12, cruise: 26, sprint: 113, pull: 0.87, swim: 6.5 }, // Pearl koi
] as const;

// Snapshots use thousandths of the arena, a byte for heading, and small ints for meters.
const unit = (v: number) => Math.round(clamp(v, 0, 1) * NET_UNIT);
const heading = (angle: number) => Math.round(((angle % TAU + TAU) % TAU) / TAU * 255);
const integer = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi;
type Columns = readonly (readonly [number, number])[];
const COORD = [0, NET_UNIT] as const;
const ANGLE = [0, 255] as const;
const COUNT = [0, Number.MAX_SAFE_INTEGER] as const;
const PERKS = [0, 15] as const;
// Fish: id, x, y, heading, species, light, claim + 1, shelter centiseconds.
const FISH_ROW = [COUNT, COORD, COORD, ANGLE, [0, 2], [0, 31], [0, 2], [0, SHELTER_TIME * 100]] as const;
// Nursery: x, y, radius, quota, delivered, score, earned coins, streak.
const NURSERY_ROW = [COORD, COORD, [1, 60], [1, 10], [0, 10], COUNT, COUNT, [0, 8]] as const;
const HUNTER_ROW = [COORD, COORD, ANGLE, [0, 2]] as const;
const JELLY_ROW = [COORD, COORD, [22, 38], ANGLE] as const;
const LURE_ROW = [COORD, COORD, [0, 1], PERKS] as const;
const CURRENT_ROW = [[0, 70], [-90, 90], ANGLE] as const;
const SURGE_ROW = [COORD, COORD, [0, 100]] as const;

function packed(value: unknown, columns: Columns): value is number[] {
  if (!Array.isArray(value) || value.length !== columns.length) return false;
  for (let i = 0; i < columns.length; i++) {
    const [lo, hi] = columns[i];
    if (!integer(value[i], lo, hi)) return false;
  }
  return true;
}

function packedRows(value: unknown, limit: number, columns: Columns): value is number[][] {
  if (!Array.isArray(value) || value.length > limit) return false;
  for (const entry of value) {
    if (!packed(entry, columns)) return false;
  }
  return true;
}

interface Pose {
  x: number;
  y: number;
  px: number;
  py: number;
  targetX: number;
  targetY: number;
}

interface Fish extends Pose {
  id: number;
  kind: FishKind;
  vx: number;
  vy: number;
  angle: number;
  targetAngle: number;
  swimPhase: number;
  seen: number;
  /** 0..1: how strongly the fish is currently lit/charmed by the hover lure. */
  lit: number;
  claim: Claim;
  spook: number;
  /** Sheltered animation timer (> 0 while shrinking into nursery). */
  sheltered: number;
  /** Pre-allocated ring buffer for smooth fin/wake trail. */
  tx: Float32Array;
  ty: Float32Array;
  tHead: number;
}

interface Barracuda extends Pose {
  angle: number;
  targetAngle: number;
  patrol: number;
  cooldown: number;
  mood: Mood;
}

interface Jelly extends Pose {
  r: number;
  phase: number;
}

interface Lure {
  x: number;
  y: number;
  vx: number;
  vy: number;
  leadX: number;
  leadY: number;
  speed: number;
  jerk: number;
  active: boolean;
  glow: number;
  distance: number;
  perks: number;
  color: string;
}

const newLure = (): Lure => ({
  x: 0, y: 0, vx: 0, vy: 0, leadX: 0, leadY: 0, speed: 0, jerk: 0,
  active: false, glow: 0, distance: 0.5, perks: 0, color: SEA_GLASS,
});

const pose = (x: number, y: number): Pose => ({ x, y, px: x, py: y, targetX: x, targetY: y });

interface Mote {
  x: number;
  y: number;
  r: number;
  alpha: number;
  phase: number;
  speed: number;
}

interface Ripple {
  active: boolean;
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  maxLife: number;
  color: string;
}

interface Kelp {
  x: number;
  h: number;
  phase: number;
  sway: number;
  tone: string;
}

interface Nursery {
  x: number;
  y: number;
  r: number;
  quota: number;
  delivered: number;
  bloom: number;
  pulse: number;
  score: number;
  coins: number;
  streak: number;
  streakT: number;
}

const newNursery = (): Nursery => ({
  x: 0, y: 0, r: 0, quota: 5, delivered: 0, bloom: 0, pulse: 0,
  score: 0, coins: 0, streak: 0, streakT: 0,
});

/**
 * «Световой рой» (SHOAL) — бесконтактная игра над экраном (hover).
 *
 * Перо над стеклом зажигает мягкий подводный фонарь: светящиеся рыбы
 * плавно разворачиваются в луч, тянутся за движением света и собираются
 * в отмеченные заводи. Касание экрана или увод пера мгновенно гасит фонарь.
 */
export class Shoal implements Scene {
  name = 'shoal';

  private shell = new Shell('shoal', () => this.restart(), () => this.revive());
  private ctxRef: SceneContext | null = null;
  private rng = makeRng(17);

  private w = 0;
  private h = 0;
  private waterY = 54;
  private floorY = 340;

  private fish: Fish[] = [];
  private readonly mirroredFish = new Map<number, Fish>();
  private barracudas: Barracuda[] = [];
  private jellies: Jelly[] = [];
  private nextFishId = 0;
  private motes: Mote[] = [];
  private ripples: Ripple[] = [];
  private kelp: Kelp[] = [];

  private nurseries: [Nursery, Nursery] = [newNursery(), newNursery()];
  private lures: [Lure, Lure] = [newLure(), newLure()];
  private hostLureView = { x: 0, y: 0, active: false };
  private paired = false;
  private local: Player = 0;
  private roundSeed = 0;
  private ended = false;

  private peerHover = { x: 0.5, y: 0.5, on: false, at: -Infinity };
  private peerReady = false;
  private hostRunning = false;
  private sentHover = false;
  private netSeq = 0;
  private lastStateSeq = -1;
  private eventSeq = 0;
  private lastEventSeq = -1;
  private lastSentAt = -Infinity;
  private lastReefAt = -Infinity;
  private sentStage = -1;
  private hasHovered = false;

  private tide = 1;
  private timeLeft = START_TIME;
  private currentVx = 0;
  private currentVy = 0;
  private currentPhase = 0;
  private surgeX = 0;
  private surgeY = 0;
  private surgeT = 0;
  private surgeCooldown = 0;
  private beamsOverlapped = false;
  private t = 0;
  private tideBanner = 0;
  private tideWinner: Player = 0;

  // The arena keeps its proportions for the round; the viewport projects it on render.
  private bgCanvas: HTMLCanvasElement | null = null;
  private bgW = 0;
  private bgH = 0;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.shell.score = () => this.nurseries[this.local].score;
    this.restart();
    duel.on(this.onDuel);
  }

  exit(_ctx: SceneContext) {
    this.sendHoverOff();
    duel.off(this.onDuel);
    for (const lure of this.lures) this.clearLure(lure);
    this.clearRipples();
    this.bgCanvas = null;
    this.bgW = 0;
    this.bgH = 0;
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) {
    this.sendHoverOff();
    for (const lure of this.lures) this.clearLure(lure);
    this.shell.pause(ctx);
  }

  private restart() {
    const ctx = this.ctxRef;
    if (!ctx) return;
    this.resetWorld(ctx);
    this.shell.begin(ctx, 3);
  }

  private revive() {
    const ctx = this.ctxRef;
    if (!ctx || this.paired) return;
    this.timeLeft += 18;
    this.ended = false;
    const lure = this.lures[0];
    const nursery = this.nurseries[0];
    const radius = this.lureRadius(lure);
    const nearby = ({ x, y }: Pose) => Math.hypot(x - lure.x, y - lure.y) < radius ||
      Math.hypot(x - nursery.x, y - nursery.y) < radius;
    this.barracudas = this.barracudas.filter(p => !nearby(p));
    this.jellies = this.jellies.filter(j => !nearby(j));
    this.clearLure(lure);
    this.spawnRipple(lure.x, lure.y, radius, lure.color, 1);
    this.popup(ctx, lure.x, lure.y, t('+18 с'), lure.color, 18);
  }

  private clearRipples() {
    if (this.ripples.length === 0) {
      for (let i = 0; i < MAX_RIPPLES; i++) {
        this.ripples.push({ active: false, x: 0, y: 0, r: 0, maxR: 30, life: 0, maxLife: 1, color: PALETTE.seaGlass });
      }
    } else {
      for (let i = 0; i < this.ripples.length; i++) this.ripples[i].active = false;
    }
  }

  private spawnRipple(x: number, y: number, maxR: number, color: string, life = 0.55) {
    for (let i = 0; i < this.ripples.length; i++) {
      const rp = this.ripples[i];
      if (!rp.active) {
        rp.active = true;
        rp.x = x;
        rp.y = y;
        rp.r = 4;
        rp.maxR = maxR;
        rp.life = life;
        rp.maxLife = life;
        rp.color = color;
        return;
      }
    }
  }

  private computeLayout(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.waterY = clamp(Math.round(h * 0.14), 46, 100);
    this.floorY = Math.round(h * 0.89);
  }

  private resetWorld(ctx: SceneContext) {
    this.paired = duel.connected;
    this.local = this.paired && !duel.isHost ? 1 : 0;
    this.roundSeed = this.paired ? duel.seed : (Date.now() & 0xffff) || 42;
    this.rng = makeRng(this.roundSeed);
    this.computeLayout(this.paired ? REEF_W : Math.max(220, ctx.w), this.paired ? REEF_H : Math.max(220, ctx.h));

    this.nurseries = [newNursery(), newNursery()];
    this.lures = [newLure(), newLure()];
    const color = skinColor(ctx.save, 'lure', PALETTE.seaGlass);
    const perks = (owns(ctx.save, 'shoal_beam') ? Perk.Beam : 0) |
      (owns(ctx.save, 'shoal_calm') ? Perk.Calm : 0) |
      (owns(ctx.save, 'shoal_time') ? Perk.Time : 0) |
      (color === APRICOT ? Perk.Amber : 0);
    this.setPerks(0, this.local === 0 ? perks : 0);
    this.setPerks(1, this.local === 1 ? perks : 0);
    if (color !== SEA_GLASS) this.lures[this.local].color = color;
    for (const lure of this.lures) {
      lure.x = this.w * 0.5;
      lure.y = (this.waterY + this.floorY) * 0.5;
    }

    this.ended = false;
    this.hasHovered = false;
    this.peerHover.on = false;
    this.peerHover.at = -Infinity;
    this.peerReady = this.hostRunning = this.sentHover = false;
    this.netSeq = this.eventSeq = 0;
    this.lastStateSeq = this.lastEventSeq = -1;
    this.lastSentAt = this.lastReefAt = -Infinity;
    this.sentStage = -1;
    this.tide = 1;
    this.timeLeft = START_TIME + (perks & Perk.Time ? 10 : 0);
    this.currentVx = this.currentVy = this.currentPhase = 0;
    this.surgeT = this.surgeCooldown = 0;
    this.beamsOverlapped = false;
    this.t = this.tideBanner = 0;
    this.tideWinner = 0;
    this.nextFishId = 0;
    this.fish.length = this.barracudas.length = this.jellies.length = 0;
    this.mirroredFish.clear();
    this.clearRipples();
    this.buildAmbience();
    if (this.local === 0) {
      this.placeNurseries();
      this.populateSchool(18);
      this.populateHazards();
    }
  }

  private setPerks(player: Player, perks: number) {
    const lure = this.lures[player];
    lure.perks = perks;
    lure.color = perks & Perk.Amber ? APRICOT : player === 0 ? SEA_GLASS : '#FFC9A8';
  }

  private buildAmbience() {
    const random = makeRng(this.roundSeed ^ 0x438a);
    this.kelp.length = this.motes.length = 0;
    for (let i = 0; i < MAX_KELP; i++) {
      this.kelp.push({
        x: ((i + 0.4 + random() * 0.45) / MAX_KELP) * this.w,
        h: (this.floorY - this.waterY) * (0.18 + random() * 0.28),
        phase: random() * TAU,
        sway: 6 + random() * 8,
        tone: i % 2 === 0 ? 'rgba(13, 38, 52, 0.85)' : 'rgba(20, 56, 72, 0.72)',
      });
    }
    for (let i = 0; i < MAX_MOTES; i++) {
      this.motes.push({
        x: random() * this.w,
        y: lerp(this.waterY + 12, this.floorY - 12, random()),
        r: 1 + random() * 1.8,
        alpha: 0.16 + random() * 0.32,
        phase: random() * TAU,
        speed: 8 + random() * 14,
      });
    }
  }

  private createFish(id: number, kind: FishKind, x: number, y: number, angle: number): Fish {
    const tx = new Float32Array(TRAIL_LEN).fill(x);
    const ty = new Float32Array(TRAIL_LEN).fill(y);
    const speed = SPECIES[kind].cruise;
    return {
      ...pose(x, y), id, kind, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
      angle, targetAngle: angle, swimPhase: id * 2.39996 % TAU, seen: -1,
      lit: 0, claim: -1, spook: 0, sheltered: 0, tx, ty, tHead: 0,
    };
  }

  private spawnPoint(clearance: number) {
    let x = 0;
    let y = 0;
    for (let attempt = 0; attempt < 24; attempt++) {
      x = lerp(38, this.w - 38, this.rng());
      y = lerp(this.waterY + 29, this.floorY - 29, this.rng());
      if (x > this.w - 86 && y < 84) continue;
      const a = this.nurseries[0];
      const b = this.nurseries[1];
      if (Math.hypot(x - a.x, y - a.y) >= a.r + clearance &&
        (!this.paired || Math.hypot(x - b.x, y - b.y) >= b.r + clearance)) break;
    }
    return { x, y };
  }

  private populateSchool(targetCount: number) {
    let present = 0;
    for (const f of this.fish) {
      if (f.sheltered > 0) continue;
      present |= 1 << f.kind;
    }
    const count = Math.min(MAX_FISH, targetCount);
    while (this.fish.length < count) {
      const { x, y } = this.spawnPoint(49);
      const roll = this.rng();
      const kind = !(present & (1 << FishKind.Koi)) ? FishKind.Koi
        : !(present & (1 << FishKind.Silverling)) ? FishKind.Silverling
        : !(present & (1 << FishKind.Minnow)) ? FishKind.Minnow
        : roll < 0.09 ? FishKind.Koi : roll < 0.38 ? FishKind.Silverling : FishKind.Minnow;
      this.fish.push(this.createFish(this.nextFishId++, kind, x, y, this.rng() * TAU));
      present |= 1 << kind;
    }
  }

  private populateHazards() {
    this.barracudas.length = this.jellies.length = 0;
    const hunters = Math.min(MAX_BARRACUDAS, 1 + Math.floor((this.tide - 1) / 2));
    for (let i = 0; i < hunters; i++) {
      const { x, y } = this.spawnPoint(53);
      const angle = Math.atan2((this.waterY + this.floorY) * 0.5 - y, this.w * 0.5 - x);
      this.barracudas.push({ ...pose(x, y), angle, targetAngle: angle,
        patrol: this.rng() * TAU, cooldown: 0.8, mood: Mood.Patrol });
    }
    const stingers = Math.min(MAX_JELLIES, this.tide);
    for (let i = 0; i < stingers; i++) {
      const { x, y } = this.spawnPoint(36);
      this.jellies.push({ ...pose(x, y), r: 24 + this.rng() * 12, phase: this.rng() * TAU });
    }
  }

  private placeNurseries() {
    const r = clamp(Math.min(this.w, this.h) * 0.12, 27, 53);
    const minY = this.waterY + r + 16;
    const maxY = this.floorY - r - 15;
    const quota = Math.min(10, 4 + Math.floor((this.tide + 1) * 0.8));
    for (let i = 0; i < (this.paired ? 2 : 1); i++) {
      const n = this.nurseries[i];
      const left = this.paired ? i === 0 : this.tide === 1 ? this.rng() < 0.5 : n.x >= this.w * 0.5;
      const lane = lerp(0.20, 0.30, this.rng());
      n.x = clamp(this.w * (left ? lane : 1 - lane), r + 14, this.w - r - 14);
      const upper = (this.tide + i) % 2 === 0;
      n.y = lerp(minY, maxY, (upper ? 0.12 : 0.68) + this.rng() * 0.2);
      n.r = r;
      n.quota = quota;
      n.delivered = 0;
      n.bloom = 1;
      n.pulse = 0;
    }
  }

  private advanceTide(ctx: SceneContext, player: Player) {
    const n = this.nurseries[player];
    const bonus = 250 + this.tide * 50;
    const coins = this.tide >= 2 ? 3 : 2;
    n.score += bonus;
    n.coins += coins;
    if (player === this.local) ctx.save.coins += coins;
    this.timeLeft += Math.max(3.5, 6 - (this.tide - 1) * 0.55);
    this.tide++;
    this.currentVx = Math.min(70, 37 + (this.tide - 2) * 8);
    this.playEvent(ctx, 'tide', player, n.x, n.y, bonus);
    this.emitEvent('tide', player, n.x, n.y, bonus);

    for (let i = this.fish.length - 1; i >= 0; i--) {
      if (this.fish[i].sheltered > 0) this.fish.splice(i, 1);
    }
    this.placeNurseries();
    this.populateSchool(16 + this.tide * 2);
    this.populateHazards();
  }

  update(ctx: SceneContext, dt: number) {
    if (this.paired && !duel.connected) {
      this.restart();
      return;
    }
    const playing = this.shell.update(ctx, dt) && !this.ended;
    if (this.local === 1 && performance.now() - this.lastReefAt > 750) {
      this.hostRunning = false;
      this.clearLure(this.lures[0]);
    }
    const surface = ctx.input.surface;
    const lure = this.lures[this.local];
    const canPlay = playing && (this.local === 1 ? this.hostRunning : !this.paired || this.peerReady);
    const hovering = canPlay && surface.phase === 'hover' && Number.isFinite(surface.x) && Number.isFinite(surface.y);
    if (hovering) {
      this.aimLure(lure, clamp(surface.x, 0, 1) * this.w, clamp(surface.y, 0, 1) * this.h, dt);
      lure.distance = Number.isFinite(surface.distance) ? clamp(surface.distance, 0, 1) : 0.5;
    } else {
      this.clearLure(lure);
      this.sendHoverOff();
    }

    if (this.local === 1) {
      if (!this.ended) this.sendHover(lure);
      if (canPlay) {
        this.animate(dt);
        this.updateMirror(dt);
      }
      return;
    }

    if (canPlay) {
      const remote = this.lures[1];
      const hover = this.peerHover;
      if (this.paired && hover.on && performance.now() - hover.at < HOVER_TTL_MS) {
        // Ease between guest samples so each network update isn't interpreted as a pen flick.
        const mix = remote.active ? Math.min(1, 24 * dt) : 1;
        this.aimLure(remote, lerp(remote.x, hover.x * this.w, mix), lerp(remote.y, hover.y * this.h, mix), dt);
      } else {
        this.clearLure(remote);
      }
      this.hasHovered ||= lure.active || remote.active;
      if (this.hasHovered) this.timeLeft = Math.max(0, this.timeLeft - dt);
      if (this.timeLeft === 0) this.finishRound(ctx);
      else this.simulate(ctx, dt);
    } else {
      this.clearLure(this.lures[1]);
    }
    if (this.paired) this.sendReef();
  }

  private finishRound(ctx: SceneContext) {
    this.ended = true;
    this.sendHoverOff();
    for (const lure of this.lures) this.clearLure(lure);
    const n = this.nurseries[this.local];
    this.shell.finish(ctx, {
      title: this.tide > 1 ? t('Прилив завершён') : t('Время вышло'),
      score: n.score,
      note: t("Приливов: {0}", { 0: (this.tide - 1) }),
      win: this.paired ? n.score > this.nurseries[1 - this.local].score : this.tide >= 2,
    });
  }

  private clearLure(lure: Lure) {
    if (lure === this.lures[0]) this.hostLureView.active = false;
    lure.active = false;
    lure.glow = lure.vx = lure.vy = lure.speed = lure.jerk = 0;
  }

  private aimLure(lure: Lure, x: number, y: number, dt: number) {
    if (this.local === 0) {
      if (lure.active) {
        const vx = (x - lure.x) / dt;
        const vy = (y - lure.y) / dt;
        const speed = Math.hypot(vx, vy);
        const turn = speed > 150 ? Math.hypot(vx - lure.vx, vy - lure.vy) * 0.55 : 0;
        lure.jerk = Math.max(damp(lure.jerk, 0, 0.08, dt), clamp((speed + turn - 275) / 350, 0, 1));
        lure.vx = damp(lure.vx, clamp(vx, -510, 510), 0.06, dt);
        lure.vy = damp(lure.vy, clamp(vy, -510, 510), 0.06, dt);
      }
      lure.speed = Math.hypot(lure.vx, lure.vy);
      lure.leadX = x + lure.vx * 0.055;
      lure.leadY = y + lure.vy * 0.055;
    }
    lure.active = true;
    lure.x = x;
    lure.y = y;
    lure.glow = damp(lure.glow, 1, 0.055, dt);
  }

  private lureRadius(lure: Lure) {
    return clamp(Math.min(this.w, this.h) * 0.33, 76, 147) / 1.5 * (lure.perks & Perk.Beam ? 1.28 : 1);
  }

  private aggroRadius() {
    return Math.min(162, 121 + this.tide * 7);
  }

  private calmFactor(claim: Claim) {
    // A personal perk protects its owner's school; unclaimed fish share only common perks.
    const perks = claim !== -1 ? this.lures[claim].perks
      : this.paired ? this.lures[0].perks & this.lures[1].perks : this.lures[0].perks;
    return perks & Perk.Calm ? 0.5 : 1;
  }

  private streamAt(y: number) {
    return this.currentVx === 0 ? 0
      : this.currentVx * Math.sin((y - this.waterY) / (this.floorY - this.waterY) * TAU + this.currentPhase);
  }

  private animate(dt: number) {
    this.t += dt;
    this.tideBanner = Math.max(0, this.tideBanner - dt);
    this.surgeT = Math.max(0, this.surgeT - dt);
    for (const n of this.nurseries) {
      n.bloom = damp(n.bloom, 0, 0.18, dt);
      n.pulse += dt * 2.8;
    }
    for (const m of this.motes) {
      m.phase += dt * 1.4;
      m.x += (this.streamAt(m.y) * 0.72 + Math.sin(m.phase) * m.speed * 0.35) * dt;
      m.y += (this.currentVy * 0.65 - m.speed * 0.25) * dt;
      if (m.x < -8) m.x = this.w + 8;
      if (m.x > this.w + 8) m.x = -8;
      if (m.y < this.waterY + 6) m.y = this.floorY - 10;
      if (m.y > this.floorY - 6) m.y = this.waterY + 10;
    }
    for (const rp of this.ripples) {
      if (!rp.active) continue;
      rp.life -= dt;
      if (rp.life <= 0) rp.active = false;
      else rp.r = lerp(4, rp.maxR, 1 - rp.life / rp.maxLife);
    }
  }

  private simulate(ctx: SceneContext, dt: number) {
    if (this.tide >= 2) {
      this.currentVy = Math.sin(this.t * 0.9 + this.tide) * 9;
      this.currentPhase = (this.t * 0.48 + this.tide * 1.7) % TAU;
    }
    this.animate(dt);
    for (const n of this.nurseries) {
      n.streakT = Math.max(0, n.streakT - dt);
      if (n.streakT === 0) n.streak = 0;
    }
    if (this.paired) this.updateSurge(dt);
    this.updateHazards(ctx, dt);
    const winner = this.stepSchool(ctx, dt);
    if (winner !== -1) this.advanceTide(ctx, winner);
    else if (this.fish.length < 12) this.populateSchool(16 + this.tide * 2);
  }

  private updateSurge(dt: number) {
    const [a, b] = this.lures;
    const ar = this.lureRadius(a), br = this.lureRadius(b);
    const overlap = a.active && b.active && Math.hypot(a.x - b.x, a.y - b.y) < ar + br;
    this.surgeCooldown = Math.max(0, this.surgeCooldown - dt);
    if (!overlap) {
      this.beamsOverlapped = false;
    } else if (!this.beamsOverlapped && this.surgeCooldown === 0) {
      const center = ar / (ar + br);
      this.surgeX = lerp(a.x, b.x, center);
      this.surgeY = lerp(a.y, b.y, center);
      this.surgeT = SURGE_TIME;
      this.surgeCooldown = 2.2;
      this.beamsOverlapped = true;
    }
  }

  private updateHazards(ctx: SceneContext, dt: number) {
    const range = this.aggroRadius();
    for (const p of this.barracudas) {
      p.px = p.x;
      p.py = p.y;
      p.cooldown = Math.max(0, p.cooldown - dt);
      p.patrol += dt * 0.31;
      const depth = this.floorY - this.waterY;
      let dx = this.w * (0.5 + Math.cos(p.patrol) * 0.33) - p.x;
      let dy = this.waterY + depth * (0.5 + Math.sin(p.patrol) * 0.30) - p.y;
      p.mood = Mood.Patrol;
      const surgeX = p.x - this.surgeX, surgeY = p.y - this.surgeY;
      const surgeDist = Math.hypot(surgeX, surgeY);
      if (this.surgeT > 0 && surgeDist < SURGE_RADIUS) {
        dx = surgeDist > 0.01 ? surgeX : -Math.cos(p.angle);
        dy = surgeDist > 0.01 ? surgeY : -Math.sin(p.angle);
        p.mood = Mood.Retreat;
        p.cooldown = Math.max(p.cooldown, 0.4);
        const kick = dt * 194 / Math.hypot(dx, dy);
        p.x += dx * kick;
        p.y += dy * kick;
      } else {
        const hx = Math.cos(p.angle), hy = Math.sin(p.angle);
        let best = range;
        for (const f of this.fish) {
          if (f.sheltered > 0 || f.lit > 0.25) continue;
          const x = f.x - p.x, y = f.y - p.y;
          const d = Math.hypot(x, y);
          if (d < best && d < range * this.calmFactor(f.claim) && x * hx + y * hy > d * CONE_DOT) {
            dx = x;
            dy = y;
            best = d;
            p.mood = Mood.Hunt;
          }
        }
        if (p.cooldown === 0) {
          for (let i = 0; i < this.lures.length; i++) {
            const lure = this.lures[i];
            if (!lure.active || (lure.speed < 145 && lure.jerk < 0.38)) continue;
            const x = lure.x - p.x, y = lure.y - p.y;
            const d = Math.hypot(x, y);
            const player: Player = i === 0 ? 0 : 1;
            if (d >= range * this.calmFactor(player) || x * hx + y * hy < d * CONE_DOT) continue;
            dx = x;
            dy = y;
            this.scatter(ctx, p, player);
            p.mood = Mood.Hunt;
            p.cooldown = 1.30;
            break;
          }
        }
      }
      p.angle += angleDiff(p.angle, Math.atan2(dy, dx)) * Math.min(1, dt * 4.8);
      if (p.mood !== Mood.Retreat) {
        const speed = p.mood === Mood.Hunt ? Math.min(133, 92 + this.tide * 6) : 48 + Math.min(22, this.tide * 4);
        p.x += Math.cos(p.angle) * speed * dt;
        p.y += Math.sin(p.angle) * speed * dt;
      }
      p.x = clamp(p.x, 22, this.w - 22);
      p.y = clamp(p.y, this.waterY + 23, this.floorY - 23);
    }

    for (const j of this.jellies) {
      j.px = j.x;
      j.py = j.y;
      j.x = clamp(j.x + (Math.sin(j.phase + this.t * 1.25) * 16 + this.streamAt(j.y) * 0.49) * dt, j.r, this.w - j.r);
      j.y += (Math.cos(j.phase + this.t) * 8 - 14 - this.currentVy * 0.35) * dt;
      if (j.y < this.waterY + j.r * 0.45) {
        j.x = j.px = lerp(j.r + 12, this.w - j.r - 12, this.rng());
        j.y = j.py = this.floorY - j.r * 0.5;
      }
    }
  }

  private scatter(ctx: SceneContext, p: Barracuda, player: Player) {
    const lure = this.lures[player];
    const baseRange = this.aggroRadius();
    const calm = this.calmFactor(player);
    const range = baseRange * calm;
    const radius = this.lureRadius(lure);
    this.nurseries[player].streak = this.nurseries[player].streakT = 0;
    for (const f of this.fish) {
      if (f.sheltered > 0) continue;
      const dx = f.x - p.x, dy = f.y - p.y;
      const d = Math.hypot(dx, dy);
      const inReef = d < Math.min(range, baseRange * this.calmFactor(f.claim));
      const inDraggedSchool = f.claim === player && d < range + radius * 0.4 * calm &&
        Math.hypot(f.x - lure.x, f.y - lure.y) < radius;
      if (!inReef && !inDraggedSchool) continue;
      f.lit *= 0.16;
      f.spook = 0.76;
      const push = 103 / Math.max(3, d);
      f.vx += dx * push;
      f.vy += dy * push;
      if (f.claim !== -1) this.nurseries[f.claim].streak = this.nurseries[f.claim].streakT = 0;
    }
    this.playEvent(ctx, 'spook', player, p.x, p.y, 0);
    this.emitEvent('spook', player, p.x, p.y, 0);
  }

  private stepSchool(ctx: SceneContext, dt: number): Claim {
    const radiusA = this.lureRadius(this.lures[0]);
    const radiusB = this.lureRadius(this.lures[1]);
    const top = this.waterY + 14;
    const bottom = this.floorY - 14;
    for (let i = this.fish.length - 1; i >= 0; i--) {
      const f = this.fish[i];
      f.px = f.x;
      f.py = f.y;
      if (f.sheltered > 0 && f.claim !== -1) {
        const n = this.nurseries[f.claim];
        f.sheltered -= dt;
        f.x = damp(f.x, n.x, 0.065, dt);
        f.y = damp(f.y, n.y, 0.065, dt);
        if (f.sheltered <= 0) this.fish.splice(i, 1);
        continue;
      }

      const spec = SPECIES[f.kind];
      f.spook = Math.max(0, f.spook - dt);
      let ax = 0, ay = 0, nearVx = 0, nearVy = 0, nearCount = 0;
      for (const other of this.fish) {
        if (other === f || other.sheltered > 0) continue;
        const dx = f.x - other.x, dy = f.y - other.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < 27 ** 2 && d2 > 0.01) {
          const push = 3.2 * (27 / Math.sqrt(d2) - 1);
          ax += dx * push;
          ay += dy * push;
        }
        if (d2 < 64 ** 2) {
          nearVx += other.vx;
          nearVy += other.vy;
          nearCount++;
        }
      }
      if (nearCount > 0 && f.spook === 0) {
        ax += (nearVx / nearCount - f.vx) * 0.58;
        ay += (nearVy / nearCount - f.vy) * 0.58;
      }

      for (const j of this.jellies) {
        const dx = f.x - j.x, dy = f.y - j.y;
        const d = Math.hypot(dx, dy);
        const bubble = j.r + spec.size * 0.25;
        if (d >= bubble) continue;
        const push = 235 + 235 * (1 - d / bubble);
        ax += d > 0.1 ? dx / d * push : 0;
        ay += d > 0.1 ? dy / d * push : push;
        f.spook = Math.max(f.spook, 0.33);
      }
      for (const p of this.barracudas) {
        if (p.mood === Mood.Retreat) continue;
        const dx = f.x - p.x, dy = f.y - p.y;
        const d = Math.hypot(dx, dy);
        if (d >= (p.mood === Mood.Hunt ? 46 : 30) * this.calmFactor(f.claim)) continue;
        const push = 260 / Math.max(2, d);
        ax += dx * push;
        ay += dy * push;
        f.spook = Math.max(f.spook, 0.38);
      }

      let leader: Claim = -1;
      let best = 0;
      let pullX = 0, pullY = 0, inBeams = 0;
      if (f.spook === 0) {
        for (let s = 0; s < this.lures.length; s++) {
          const lure = this.lures[s];
          if (!lure.active) continue;
          const dx = lure.x - f.x, dy = lure.y - f.y;
          const dist = Math.hypot(dx, dy);
          const radius = s === 0 ? radiusA : radiusB;
          if (dist >= radius) continue;
          if (f.kind === FishKind.Silverling && lure.jerk > 0.46) {
            const kick = 124 / Math.max(4, dist);
            f.vx -= dist > 0.1 ? dx * kick : Math.cos(f.angle) * 124;
            f.vy -= dist > 0.1 ? dy * kick : Math.sin(f.angle) * 124;
            f.spook = 0.5;
            f.lit *= 0.38;
            leader = -1;
            break;
          }
          const falloff = 1 - dist / radius;
          const boost = lure.perks & Perk.Beam ? 1.24 : 1;
          const strength = (0.2 + falloff) * boost + (f.claim === s ? 0.11 : 0);
          if (strength > best) {
            best = strength;
            leader = s === 0 ? 0 : 1;
          }
          const leadX = lure.leadX - f.x, leadY = lure.leadY - f.y;
          const leadDist = Math.hypot(leadX, leadY);
          const pull = (137 + falloff * 250) * (0.6 + f.lit * 0.4) * spec.pull * boost / Math.max(22, leadDist);
          pullX += leadX * pull + (lure.vx * 0.26 - f.vx * 2.4) * falloff;
          pullY += leadY * pull + (lure.vy * 0.26 - f.vy * 2.4) * falloff;
          inBeams++;
        }
      }
      if (leader !== -1) {
        if (f.claim !== -1 && f.claim !== leader) f.lit *= 0.73;
        f.claim = leader;
        const blend = inBeams > 1 ? 0.72 : 1;
        ax += pullX * blend;
        ay += pullY * blend;
        f.lit = damp(f.lit, 1, 0.14, dt);
      } else {
        f.lit = damp(f.lit, 0, f.spook > 0 ? 0.055 : 0.27, dt);
        if (f.spook === 0 && f.lit < 0.09) f.claim = -1;
      }

      f.swimPhase += dt * spec.swim * (1 + f.lit * 0.45);
      const wander = Math.sin(f.swimPhase * 0.37 + f.id) * (f.kind === FishKind.Silverling ? 30 : 20);
      ax -= Math.sin(f.angle) * wander;
      ay += Math.cos(f.angle) * wander;
      if (f.x < 33) ax += (33 - f.x) * 10;
      if (f.x > this.w - 33) ax -= (f.x - this.w + 33) * 10;
      if (f.y < top + 14) ay += (top + 14 - f.y) * 10;
      if (f.y > bottom - 14) ay -= (f.y - bottom + 14) * 10;

      f.vx += ax * dt;
      f.vy += ay * dt;
      const speed = Math.hypot(f.vx, f.vy);
      const limit = leader !== -1 || f.spook > 0 ? spec.sprint : spec.cruise * 1.75;
      if (speed > limit) {
        const scale = damp(speed, limit, 0.10, dt) / speed;
        f.vx *= scale;
        f.vy *= scale;
      } else if (leader === -1 && speed < spec.cruise) {
        const angle = speed > 0.5 ? Math.atan2(f.vy, f.vx) : f.angle;
        f.vx = Math.cos(angle) * spec.cruise;
        f.vy = Math.sin(angle) * spec.cruise;
      }

      const calm = this.calmFactor(f.claim);
      f.x = clamp(f.x + (f.vx + this.streamAt(f.y) * calm) * dt, 10, this.w - 10);
      f.y = clamp(f.y + (f.vy + this.currentVy * calm) * dt, top, bottom);
      f.angle += angleDiff(f.angle, Math.atan2(f.vy, f.vx)) * Math.min(1, dt * 10);
      this.traceFish(f);

      // A fish must still be charmed by a live lure; wandering into an empty bay scores nothing.
      if (leader !== -1 && f.lit >= 0.36) {
        const n = this.nurseries[leader];
        if (Math.hypot(f.x - n.x, f.y - n.y) <= n.r) {
          this.deliver(ctx, f, leader);
          if (n.delivered === n.quota) return leader;
        }
      }
    }
    return -1;
  }

  private traceFish(f: Fish) {
    f.tHead = (f.tHead + 1) % TRAIL_LEN;
    f.tx[f.tHead] = f.x;
    f.ty[f.tHead] = f.y;
  }

  private deliver(ctx: SceneContext, f: Fish, player: Player) {
    const n = this.nurseries[player];
    f.sheltered = SHELTER_TIME;
    n.delivered++;
    n.bloom = 0.85;
    n.streak = Math.min(8, n.streak + 1);
    n.streakT = 2.55;
    const base = f.kind === FishKind.Koi ? 125 : f.kind === FishKind.Silverling ? 70 : 50;
    const points = base + (f.lit >= 0.72 ? 25 : 0) + (n.streak - 1) * 10;
    n.score += points;
    if (f.kind === FishKind.Koi) {
      this.timeLeft += KOI_TIME;
      n.coins++;
      if (player === this.local) ctx.save.coins++;
    }
    this.playEvent(ctx, 'delivery', player, n.x, n.y, points, f.kind);
    this.emitEvent('delivery', player, n.x, n.y, points, f.kind);
  }

  private popup(ctx: SceneContext, x: number, y: number, text: string, color: string, size: number) {
    ctx.r.popup(x / this.w * ctx.w, y / this.h * ctx.h, text, color, size);
  }

  private playEvent(ctx: SceneContext, kind: 'delivery' | 'tide' | 'spook', player: Player,
    x: number, y: number, points: number, fishKind = FishKind.Minnow) {
    const color = TEAM[player];
    if (kind === 'tide') {
      this.tideBanner = 2.5;
      this.tideWinner = player;
      if (player === this.local) {
        ctx.audio.win();
        ctx.input.vibrate(26);
      }
      ctx.r.burst(x, y, 24, 180, color, 0.75);
      this.spawnRipple(x, y, 92, color, 0.85);
      this.popup(ctx, x, y - 38, t("Бонус прилива +{0}", { 0: (points) }), color, 17);
    } else if (kind === 'spook') {
      if (player === this.local) {
        ctx.audio.hit();
        ctx.input.vibrate(21);
      }
      this.spawnRipple(x, y, this.aggroRadius() * this.calmFactor(player), REEF_RED, 0.48);
      this.popup(ctx, x, y - 20, t('Стая вспугнута'), REEF_RED, 14);
    } else {
      const koi = fishKind === FishKind.Koi;
      if (player === this.local) {
        ctx.audio.pickup();
        ctx.input.vibrate(koi ? 20 : 12);
      }
      const tint = koi ? GOLD : color;
      this.spawnRipple(x, y, 72, tint, 0.52);
      ctx.r.burst(x, y, 9, 105, tint, 0.42);
      this.popup(ctx, x, y - 29, koi ? t("+{0}  +2,5 с", { 0: (points) }) : `+${points}`, tint, koi ? 16 : 14);
    }
  }

  // Guest inputs and host snapshots share a sequence with immediate off edges;
  // gameplay events are separate so late feedback cannot overwrite simulation state.
  private sendHover(lure: Lure) {
    const now = performance.now();
    if (now - this.lastSentAt < 45) return;
    this.lastSentAt = now;
    this.sentHover = lure.active;
    duel.sendState({ k: 'hover', seed: this.roundSeed, q: ++this.netSeq,
      x: unit(lure.x / this.w) / NET_UNIT, y: unit(lure.y / this.h) / NET_UNIT,
      on: lure.active, perks: lure.perks }, 45);
  }

  private sendHoverOff() {
    if (!this.paired || !this.sentHover) return;
    this.sentHover = false;
    duel.sendEvent({ k: 'off', seed: this.roundSeed, q: ++this.netSeq });
  }

  private sendReef() {
    const running = this.shell.phase === 'playing' && this.peerReady;
    const stage = (running ? 1 : 0) | (this.hasHovered ? 2 : 0) | (this.ended ? 4 : 0);
    const now = performance.now();
    if (now - this.lastSentAt < (running || stage !== this.sentStage ? 50 : 250)) return;
    this.lastSentAt = now;
    this.sentStage = stage;
    const lure = this.lures[0];
    this.sentHover = lure.active;
    duel.sendState({
      k: 'reef', seed: this.roundSeed, q: ++this.netSeq, stage,
      tide: this.tide, clock: Math.round(this.timeLeft * 100), winner: this.tideWinner,
      l: [unit(lure.x / this.w), unit(lure.y / this.h), lure.active ? 1 : 0, lure.perks],
      n: this.nurseries.map(n => [unit(n.x / this.w), unit(n.y / this.h), Math.round(n.r),
        n.quota, n.delivered, n.score, n.coins, n.streak]),
      f: this.fish.map(f => [f.id, unit(f.x / this.w), unit(f.y / this.h), heading(f.angle),
        f.kind, Math.round(f.lit * 31), f.claim + 1, Math.ceil(f.sheltered * 100)]),
      b: this.barracudas.map(p => [unit(p.x / this.w), unit(p.y / this.h), heading(p.angle), p.mood]),
      j: this.jellies.map(j => [unit(j.x / this.w), unit(j.y / this.h), Math.round(j.r), heading(j.phase)]),
      c: [this.currentVx, Math.round(this.currentVy * 10), heading(this.currentPhase)],
      u: [unit(this.surgeX / this.w), unit(this.surgeY / this.h), Math.round(this.surgeT * 100)],
    }, 50);
  }

  private emitEvent(k: 'delivery' | 'tide' | 'spook', player: Player, x: number, y: number,
    points: number, fishKind = FishKind.Minnow) {
    if (!this.paired) return;
    duel.sendEvent({ k, seed: this.roundSeed, q: ++this.eventSeq, d: this.tide,
      p: player, x: unit(x / this.w), y: unit(y / this.h), pts: points, fish: fishKind });
  }

  private onDuel = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    if (!ctx || !this.paired || !duel.connected || m.game !== this.name || m.seed !== this.roundSeed ||
      duel.seed !== this.roundSeed || !integer(m.q, 0, Number.MAX_SAFE_INTEGER)) return;
    const q = m.q;
    if (m.t === 'evt' && m.k === 'off') {
      if (q <= this.lastStateSeq) return;
      this.lastStateSeq = q;
      this.peerHover.on = false;
      this.clearLure(this.lures[this.local === 0 ? 1 : 0]);
      return;
    }

    if (this.local === 0) {
      if (m.t !== 'state' || m.k !== 'hover' || q <= this.lastStateSeq || typeof m.on !== 'boolean' ||
        typeof m.x !== 'number' || !(m.x >= 0 && m.x <= 1) ||
        typeof m.y !== 'number' || !(m.y >= 0 && m.y <= 1) || !integer(m.perks, 0, 15)) return;
      this.lastStateSeq = q;
      if (!this.peerReady) {
        this.setPerks(1, m.perks);
        // One initial clock bonus, even when both players own it.
        const perks = this.lures[0].perks | this.lures[1].perks;
        this.timeLeft = START_TIME + (perks & Perk.Time ? 10 : 0);
        this.peerReady = true;
      }
      this.peerHover.x = m.x;
      this.peerHover.y = m.y;
      this.peerHover.on = m.on;
      this.peerHover.at = performance.now();
    } else if (m.t === 'state' && m.k === 'reef' && q > this.lastStateSeq) {
      this.readReef(ctx, m, q);
    } else if (m.t === 'evt' && q > this.lastEventSeq && !this.ended) {
      if (m.k !== 'delivery' && m.k !== 'tide' && m.k !== 'spook') return;
      if (!integer(m.d, Math.max(1, this.tide - 1), this.tide + 1) || !integer(m.p, 0, 1) ||
        !integer(m.x, 0, NET_UNIT) || !integer(m.y, 0, NET_UNIT) ||
        !integer(m.pts, 0, Number.MAX_SAFE_INTEGER) || !integer(m.fish, 0, 2)) return;
      if (m.k === 'tide' && m.d < this.tide) return;
      this.lastEventSeq = q;
      this.playEvent(ctx, m.k, m.p === 0 ? 0 : 1, m.x / NET_UNIT * this.w, m.y / NET_UNIT * this.h, m.pts, m.fish);
    }
  };

  private readReef(ctx: SceneContext, m: Record<string, unknown>, q: number) {
    if (!integer(m.tide, this.tide, Number.MAX_SAFE_INTEGER) || !integer(m.clock, 0, Number.MAX_SAFE_INTEGER) ||
      !integer(m.winner, 0, 1) || !integer(m.stage, 0, 7) || !packed(m.l, LURE_ROW) ||
      !packedRows(m.n, 2, NURSERY_ROW) || m.n.length !== 2 || !packedRows(m.f, MAX_FISH, FISH_ROW) ||
      !packedRows(m.b, MAX_BARRACUDAS, HUNTER_ROW) || !packedRows(m.j, MAX_JELLIES, JELLY_ROW) ||
      !packed(m.c, CURRENT_ROW) || !packed(m.u, SURGE_ROW)) return;

    this.lastStateSeq = q;
    this.lastReefAt = performance.now();
    const freshTide = m.tide !== this.tide;
    if (freshTide && this.tideBanner < 0.1) this.tideBanner = 2.5;
    this.tide = m.tide;
    this.tideWinner = m.winner === 0 ? 0 : 1;
    this.timeLeft = m.clock / 100;
    this.hostRunning = !!(m.stage & 1);
    this.hasHovered = !!(m.stage & 2);
    this.currentVx = m.c[0];
    this.currentVy = m.c[1] / 10;
    this.currentPhase = m.c[2] / 255 * TAU;
    this.surgeX = m.u[0] / NET_UNIT * this.w;
    this.surgeY = m.u[1] / NET_UNIT * this.h;
    this.surgeT = m.u[2] / 100;

    const sx = this.w / NET_UNIT, sy = this.h / NET_UNIT;
    const remote = this.lures[0];
    this.setPerks(0, m.l[3]);
    const wasActive = remote.active;
    if (this.hostRunning && m.l[2] === 1) {
      const tx = m.l[0] * sx, ty = m.l[1] * sy;
      this.aimLure(remote, tx, ty, 0.05);
      if (!wasActive) {
        this.hostLureView.x = tx;
        this.hostLureView.y = ty;
        this.hostLureView.active = true;
      }
    } else this.clearLure(remote);

    for (let i = 0; i < 2; i++) {
      const n = this.nurseries[i];
      const [x, y, r, quota, delivered, score, coins, streak] = m.n[i];
      if (freshTide || delivered > n.delivered) n.bloom = 0.9;
      n.x = x * sx;
      n.y = y * sy;
      n.r = r;
      n.quota = quota;
      n.delivered = delivered;
      n.score = score;
      n.streak = streak;
      if (i === this.local) ctx.save.coins += Math.max(0, coins - n.coins);
      n.coins = Math.max(n.coins, coins);
    }

    for (const [id, x, y, angle, kind, light, claim, shelter] of m.f) {
      let f = this.mirroredFish.get(id);
      if (!f) {
        f = this.createFish(id, kind, x * sx, y * sy, angle / 255 * TAU);
        this.mirroredFish.set(id, f);
        this.fish.push(f);
      }
      f.seen = q;
      f.targetX = x * sx;
      f.targetY = y * sy;
      f.targetAngle = angle / 255 * TAU;
      f.lit = light / 31;
      f.claim = claim === 0 ? -1 : claim === 1 ? 0 : 1;
      f.sheltered = shelter / 100;
    }
    for (let i = this.fish.length - 1; i >= 0; i--) {
      if (this.fish[i].seen === q) continue;
      this.mirroredFish.delete(this.fish[i].id);
      this.fish.splice(i, 1);
    }
    for (let i = 0; i < m.b.length; i++) {
      const [x, y, a, mood] = m.b[i];
      const angle = a / 255 * TAU;
      const p: Barracuda = (freshTide ? undefined : this.barracudas[i]) ?? {
        ...pose(x * sx, y * sy), angle, targetAngle: angle, patrol: 0, cooldown: 0, mood,
      };
      p.targetX = x * sx;
      p.targetY = y * sy;
      p.targetAngle = angle;
      p.mood = mood;
      this.barracudas[i] = p;
    }
    this.barracudas.length = m.b.length;
    for (let i = 0; i < m.j.length; i++) {
      const [x, y, r, phase] = m.j[i];
      const before = this.jellies[i];
      const j = !freshTide && before && Math.abs(before.targetY - y * sy) < this.h * 0.25 ? before
        : { ...pose(x * sx, y * sy), r, phase: phase / 255 * TAU };
      j.targetX = x * sx;
      j.targetY = y * sy;
      this.jellies[i] = j;
    }
    this.jellies.length = m.j.length;
    if ((m.stage & 4) && !this.ended) this.finishRound(ctx);
  }

  private updateMirror(dt: number) {
    const mix = Math.min(1, 25 * dt);
    for (const f of this.fish) {
      this.interpolatePose(f, mix);
      f.angle += angleDiff(f.angle, f.targetAngle) * mix;
      f.swimPhase += dt * SPECIES[f.kind].swim * (1 + f.lit * 0.45);
      if (f.sheltered > 0) f.sheltered = Math.max(0.001, f.sheltered - dt);
      this.traceFish(f);
    }
    for (const p of this.barracudas) {
      this.interpolatePose(p, mix);
      p.angle += angleDiff(p.angle, p.targetAngle) * mix;
    }
    for (const j of this.jellies) this.interpolatePose(j, mix);
    const hostLure = this.lures[0];
    if (hostLure.active) {
      if (!this.hostLureView.active) {
        this.hostLureView.x = hostLure.x;
        this.hostLureView.y = hostLure.y;
        this.hostLureView.active = true;
      } else {
        this.hostLureView.x = damp(this.hostLureView.x, hostLure.x, HOST_LURE_HALF, dt);
        this.hostLureView.y = damp(this.hostLureView.y, hostLure.y, HOST_LURE_HALF, dt);
      }
    } else {
      this.hostLureView.active = false;
    }
  }

  private interpolatePose(p: Pose, mix: number) {
    p.px = p.x;
    p.py = p.y;
    p.x = lerp(p.x, p.targetX, mix);
    p.y = lerp(p.y, p.targetY, mix);
  }

  private ensureBackdrop(w: number, h: number): HTMLCanvasElement {
    if (this.bgCanvas && this.bgW === w && this.bgH === h) return this.bgCanvas;
    const c = this.bgCanvas ?? document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    this.bgCanvas = c;
    this.bgW = w;
    this.bgH = h;

    const g = c.getContext('2d')!;
    const waterY = this.waterY;
    const floorY = this.floorY;

    // 1. Night sky above the cutaway waterline.
    const sky = g.createLinearGradient(0, 0, 0, waterY);
    sky.addColorStop(0, '#07131E');
    sky.addColorStop(1, PALETTE.ink);
    g.fillStyle = sky;
    g.fillRect(0, 0, w, waterY + 2);

    // Moon & distant horizon silhouette.
    const moonX = w * 0.76;
    const moonY = waterY * 0.48;
    const moonR = Math.min(20, waterY * 0.32);
    g.fillStyle = 'rgba(235, 242, 234, 0.12)';
    g.beginPath();
    g.arc(moonX, moonY, moonR * 2.2, 0, TAU);
    g.fill();
    g.fillStyle = PALETTE.vellum;
    g.beginPath();
    g.arc(moonX, moonY, moonR, 0, TAU);
    g.fill();

    // Distant reed-bank silhouette along waterline.
    g.fillStyle = '#0B1D2B';
    g.beginPath();
    g.moveTo(0, waterY);
    for (let x = 0; x <= w; x += 24) {
      const hill = Math.sin(x * 0.015) * 6 + Math.cos(x * 0.037) * 4;
      g.lineTo(x, waterY - 6 - Math.max(0, hill));
    }
    g.lineTo(w, waterY + 2);
    g.closePath();
    g.fill();

    // 2. Cutaway water column: midnight Prussian ink -> petrol -> deep abyss.
    const water = g.createLinearGradient(0, waterY, 0, floorY);
    water.addColorStop(0, '#163B50');
    water.addColorStop(0.35, PALETTE.ink);
    water.addColorStop(1, '#091A27');
    g.fillStyle = water;
    g.fillRect(0, waterY, w, floorY - waterY);

    // Subtle moonbeam shafts entering water.
    g.save();
    g.fillStyle = 'rgba(160, 242, 219, 0.035)';
    for (let i = 0; i < 3; i++) {
      const bx = w * (0.25 + i * 0.24);
      g.beginPath();
      g.moveTo(bx - 18, waterY);
      g.lineTo(bx + 26, waterY);
      g.lineTo(bx + 76, floorY);
      g.lineTo(bx - 42, floorY);
      g.closePath();
      g.fill();
    }
    g.restore();

    // Bathymetric optical print-table contour lines.
    g.strokeStyle = 'rgba(160, 242, 219, 0.055)';
    g.lineWidth = 1;
    for (let band = 1; band <= 4; band++) {
      const by = lerp(waterY + 20, floorY - 22, band / 5);
      g.beginPath();
      for (let x = 0; x <= w; x += 20) {
        const wy = by + Math.sin(x * 0.014 + band * 1.4) * 7;
        if (x === 0) g.moveTo(x, wy);
        else g.lineTo(x, wy);
      }
      g.stroke();
    }

    // 3. Sunken stone/arch silhouettes in background.
    g.fillStyle = 'rgba(7, 20, 30, 0.55)';
    g.beginPath();
    g.moveTo(w * 0.12, floorY);
    g.quadraticCurveTo(w * 0.18, floorY - (floorY - waterY) * 0.34, w * 0.28, floorY);
    g.closePath();
    g.fill();

    g.beginPath();
    g.moveTo(w * 0.68, floorY);
    g.quadraticCurveTo(w * 0.77, floorY - (floorY - waterY) * 0.28, w * 0.87, floorY);
    g.closePath();
    g.fill();

    // 4. Cutaway seabed strata.
    const bed = g.createLinearGradient(0, floorY, 0, h);
    bed.addColorStop(0, '#0C2130');
    bed.addColorStop(1, '#050F17');
    g.fillStyle = bed;
    g.fillRect(0, floorY, w, h - floorY);

    g.strokeStyle = 'rgba(160, 242, 219, 0.16)';
    g.lineWidth = 1.5;
    g.beginPath();
    for (let x = 0; x <= w; x += 16) {
      const sy = floorY + Math.sin(x * 0.024) * 3;
      if (x === 0) g.moveTo(x, sy);
      else g.lineTo(x, sy);
    }
    g.stroke();

    return c;
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = this.w;
    const h = this.h;
    if (!w || !h || !ctx.w || !ctx.h) return;

    // 1. Static cutaway backdrop.
    g.setTransform(r.dpr * ctx.w / w, 0, 0, r.dpr * ctx.h / h, 0, 0);
    g.drawImage(this.ensureBackdrop(w, h), 0, 0, w, h);

    // 2. Animated waterline meniscus.
    g.strokeStyle = 'rgba(160, 242, 219, 0.42)';
    g.lineWidth = 1.5;
    g.beginPath();
    for (let x = 0; x <= w; x += 18) {
      const wy = this.waterY + Math.sin(x * 0.03 + this.t * 2.2) * 2.2;
      if (x === 0) g.moveTo(x, wy);
      else g.lineTo(x, wy);
    }
    g.stroke();

    // 3. Swaying kelp silhouettes.
    for (let i = 0; i < this.kelp.length; i++) {
      const k = this.kelp[i];
      const sway = Math.sin(this.t * 1.4 + k.phase) * k.sway + this.streamAt(this.floorY - k.h) * 0.25;
      g.strokeStyle = k.tone;
      g.lineWidth = 4;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(k.x, this.floorY + 2);
      g.quadraticCurveTo(k.x + sway * 0.5, this.floorY - k.h * 0.55, k.x + sway, this.floorY - k.h);
      g.stroke();
    }
    g.lineCap = 'butt';

    // 4. Ambient motes & current streaks.
    this.drawStreams(g);
    for (let i = 0; i < this.motes.length; i++) {
      const m = this.motes[i];
      g.globalAlpha = m.alpha * (0.65 + 0.35 * Math.sin(m.phase));
      g.fillStyle = PALETTE.seaGlass;
      g.beginPath();
      g.arc(m.x, m.y, m.r, 0, TAU);
      g.fill();
    }
    g.globalAlpha = 1;

    this.drawNursery(ctx, 0);
    if (this.paired) this.drawNursery(ctx, 1);
    this.drawHazards(ctx, alpha);

    // 6. Ripples.
    for (let i = 0; i < this.ripples.length; i++) {
      const rp = this.ripples[i];
      if (!rp.active) continue;
      const a = clamp(rp.life / rp.maxLife, 0, 1);
      g.globalAlpha = a * 0.7;
      r.ring(rp.x, rp.y, rp.r, rp.color, 1.5);
    }
    g.globalAlpha = 1;

    // 7. Fish school with trails, fins, and luminous eyes.
    for (let i = 0; i < this.fish.length; i++) {
      this.drawFish(ctx, this.fish[i], alpha);
    }

    if (this.surgeT > 0) this.drawSurge(ctx);
    if (this.shell.phase === 'playing' && !this.ended) {
      if (this.paired) this.drawLure(ctx, this.local === 0 ? 1 : 0);
      // Render can run between fixed updates; a newly arrived contact/leave still hides the beam.
      if (ctx.input.surface.phase === 'hover' && this.lures[this.local].active) {
        this.drawLure(ctx, this.local);
        this.drawBeacon(ctx);
      }
    }

    // 9. Particles & floating popups.
    r.camX = ctx.w / 2;
    r.camY = ctx.h / 2;
    r.camZoom = 1;
    r.camRot = 0;
    r.drawParticles();
    r.drawPopups();
    // 10. Target beacon & HUD (respecting top-right pause button).
    this.drawHud(ctx);

    // 11. Shell overlay (countdown / pause / game over / pause button).
    this.shell.render(ctx);
  }

  private drawNursery(ctx: SceneContext, player: Player) {
    const n = this.nurseries[player];
    if (n.r === 0) return;
    const { r } = ctx;
    const g = r.ctx;
    const color = TEAM[player];
    const frac = n.delivered / n.quota;
    const pulse = Math.sin(n.pulse) * 1.5 + n.bloom * 3;

    r.glow(n.x, n.y, n.r * 1.85, color, 0.23 + n.bloom * 0.22);
    g.globalAlpha = 0.09 + n.bloom * 0.09;
    r.circle(n.x, n.y, n.r, color);
    g.globalAlpha = 0.4;
    r.ring(n.x, n.y, n.r + 6 + pulse, color, 1);
    g.globalAlpha = 0.72;
    r.ring(n.x, n.y, n.r, color, 1.5);
    g.globalAlpha = 1;
    if (frac > 0) {
      g.strokeStyle = color;
      g.lineWidth = 4;
      g.lineCap = 'round';
      g.beginPath();
      g.arc(n.x, n.y, n.r, -Math.PI / 2, -Math.PI / 2 + TAU * frac);
      g.stroke();
      g.lineCap = 'butt';
    }
    if (this.paired) r.label(`P${player + 1}`, n.x, n.y - 11, 11, color, 'center', 800);
    r.label(`${n.delivered}/${n.quota}`, n.x, n.y + (this.paired ? 7 : 0), 16, PAPER, 'center', 800);
  }

  private drawStreams(g: CanvasRenderingContext2D) {
    if (!this.currentVx) return;
    g.strokeStyle = SILVER;
    g.lineWidth = 1;
    for (let lane = 0; lane < 6; lane++) {
      const y = lerp(this.waterY + 18, this.floorY - 18, (lane + 0.5) / 6);
      const speed = this.streamAt(y);
      if (Math.abs(speed) < 8) continue;
      const sign = Math.sign(speed);
      const offset = ((this.t * 30 * sign + 25 * lane) % 115 + 115) % 115;
      const run = 12 + Math.abs(speed) * 0.38;
      g.globalAlpha = 0.065 + Math.abs(speed) / 510;
      g.beginPath();
      for (let x = offset - 115; x < this.w + 115; x += 115) {
        g.moveTo(x - run * sign, y + 1);
        g.quadraticCurveTo(x - run * sign * 0.5, y - 4, x, y);
        g.moveTo(x - 6 * sign, y - 4);
        g.lineTo(x, y);
        g.lineTo(x - 6 * sign, y + 4);
      }
      g.stroke();
    }
    g.globalAlpha = 1;
  }

  private drawHazards(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const radius = this.aggroRadius() * this.calmFactor(this.local);
    for (const p of this.barracudas) {
      const x = lerp(p.px, p.x, alpha), y = lerp(p.py, p.y, alpha);
      if (p.mood !== Mood.Retreat) {
        g.beginPath();
        g.moveTo(x, y);
        g.arc(x, y, radius, p.angle - CONE_HALF, p.angle + CONE_HALF);
        g.closePath();
        g.fillStyle = g.strokeStyle = REEF_RED;
        g.globalAlpha = p.mood === Mood.Hunt ? 0.11 : 0.052;
        g.fill();
        g.globalAlpha = p.mood === Mood.Hunt ? 0.52 : 0.30;
        g.lineWidth = 1;
        g.stroke();
        g.globalAlpha = 1;
      }
      g.save();
      g.translate(x, y);
      g.rotate(p.angle);
      const wag = Math.sin(this.t * 8 + p.x * 0.025) * 4;
      g.fillStyle = p.mood === Mood.Hunt ? '#AD706D' : '#5F848D';
      g.strokeStyle = '#AEC2BE';
      g.lineWidth = 0.9;
      g.beginPath();
      g.moveTo(28, 1);
      g.quadraticCurveTo(10, -9, -5, -6);
      g.lineTo(-11, -13);
      g.lineTo(-14, -5);
      g.lineTo(-24, -1);
      g.lineTo(-37, -9 + wag);
      g.lineTo(-32, wag);
      g.lineTo(-37, 9 + wag);
      g.lineTo(-23, 2);
      g.quadraticCurveTo(10, 12, 28, 1);
      g.closePath();
      g.fill();
      g.stroke();
      g.strokeStyle = '#273947';
      g.beginPath();
      g.moveTo(17, 3.5);
      g.lineTo(26, 1.5);
      g.stroke();
      r.circle(15, -2, 2, p.mood === Mood.Retreat ? SILVER : REEF_RED);
      g.restore();
    }

    for (const j of this.jellies) {
      const x = lerp(j.px, j.x, alpha), y = lerp(j.py, j.y, alpha);
      const pulse = Math.sin(this.t * 4 + j.phase);
      const width = j.r * (0.53 + pulse * 0.042);
      r.glow(x, y, j.r * 1.26, JELLY_LIGHT, 0.20 + pulse * 0.035);
      g.globalAlpha = 0.44;
      r.ring(x, y, j.r, JELLY_LIGHT, 1);
      g.globalAlpha = 0.78;
      g.fillStyle = g.strokeStyle = JELLY_LIGHT;
      g.beginPath();
      g.moveTo(x - width, y);
      g.bezierCurveTo(x - width, y - j.r * 0.62, x + width, y - j.r * 0.62, x + width, y);
      g.quadraticCurveTo(x, y + j.r * 0.16, x - width, y);
      g.fill();
      g.lineWidth = 1;
      g.beginPath();
      for (let s = -1; s <= 1; s++) {
        const strand = x + s * width * 0.57;
        g.moveTo(strand, y);
        g.bezierCurveTo(strand - 5 * pulse, y + j.r * 0.22, strand + 6 * pulse, y + j.r * 0.4, strand, y + j.r * 0.67);
      }
      g.stroke();
      g.globalAlpha = 1;
    }
  }

  private drawSurge(ctx: SceneContext) {
    const { r } = ctx;
    const a = this.surgeT / SURGE_TIME;
    const radius = lerp(26, SURGE_RADIUS, 1 - a);
    r.glow(this.surgeX, this.surgeY, radius, SURGE_LIGHT, a * 0.3);
    r.ctx.globalAlpha = a * 0.77;
    r.ring(this.surgeX, this.surgeY, radius, SURGE_LIGHT, 2.5);
    r.ring(this.surgeX, this.surgeY, radius * 0.8, SEA_GLASS, 1);
    r.label(t('Резонанс'), this.surgeX, this.surgeY - 24, 15, SURGE_LIGHT, 'center', 800);
    r.ctx.globalAlpha = 1;
  }

  private drawBeacon(ctx: SceneContext) {
    const g = ctx.r.ctx;
    const n = this.nurseries[this.local];
    const lure = this.lures[this.local];
    const dx = n.x - lure.x, dy = n.y - lure.y;
    const d = Math.hypot(dx, dy);
    if (d <= n.r * 2.2) return;
    g.save();
    g.translate(clamp(lure.x + dx / d * 34, 16, this.w - 16),
      clamp(lure.y + dy / d * 34, this.waterY + 16, this.floorY - 10));
    g.rotate(Math.atan2(dy, dx));
    g.fillStyle = TEAM[this.local];
    g.globalAlpha = 0.78;
    g.beginPath();
    g.moveTo(7, 0);
    g.lineTo(-4, -4);
    g.lineTo(-1, 0);
    g.lineTo(-4, 4);
    g.closePath();
    g.fill();
    g.restore();
  }

  private drawFish(ctx: SceneContext, f: Fish, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const fx = lerp(f.px, f.x, alpha);
    const fy = lerp(f.py, f.y, alpha);
    const shrink = f.sheltered > 0 ? f.sheltered / SHELTER_TIME : 1;
    const s = SPECIES[f.kind].size * shrink;
    if (s <= 0.8) return;

    const koi = f.kind === FishKind.Koi;
    const silver = f.kind === FishKind.Silverling;
    const bodyColor = koi ? GOLD : silver ? SILVER : f.lit > 0.2 ? SEA_GLASS : '#66AFA9';
    const finColor = koi ? APRICOT : silver ? '#D9EFFF' : PAPER;
    const lightColor = koi || f.claim === -1 ? bodyColor : TEAM[f.claim];

    // Ribbon wake trail from pre-allocated ring buffer.
    g.strokeStyle = bodyColor;
    g.lineCap = 'round';
    for (let k = 1; k < TRAIL_LEN; k++) {
      const idx0 = (f.tHead - k + 1 + TRAIL_LEN) % TRAIL_LEN;
      const idx1 = (f.tHead - k + TRAIL_LEN) % TRAIL_LEN;
      const tFrac = 1 - k / TRAIL_LEN;
      g.globalAlpha = tFrac * (0.18 + f.lit * 0.28) * shrink;
      g.lineWidth = Math.max(1, s * 0.34 * tFrac);
      g.beginPath();
      g.moveTo(f.tx[idx0], f.ty[idx0]);
      g.lineTo(f.tx[idx1], f.ty[idx1]);
      g.stroke();
    }
    g.lineCap = 'butt';
    g.globalAlpha = 1;

    if (f.lit > 0.11 || koi) {
      r.glow(fx, fy, s * (1.7 + f.lit * 1.2), lightColor, (0.08 + f.lit * 0.46) * shrink);
    }

    // Articulated fish body, tail, and pectoral fins.
    const wag = Math.sin(f.swimPhase) * 0.36;
    g.save();
    g.translate(fx, fy);
    g.rotate(f.angle);
    g.globalAlpha = shrink;

    // Tail fin.
    g.fillStyle = finColor;
    g.globalAlpha = 0.72 * shrink;
    g.beginPath();
    g.moveTo(-s * 0.55, 0);
    const tail = silver ? 1.62 : 1.35;
    const spread = koi ? 0.58 : 0.45;
    g.lineTo(-s * tail, -s * spread + wag * s * 0.6);
    g.lineTo(-s * 1.1, wag * s * 0.3);
    g.lineTo(-s * tail, s * spread + wag * s * 0.6);
    g.closePath();
    g.fill();

    // Pectoral fins.
    g.globalAlpha = 0.55 * shrink;
    g.beginPath();
    g.moveTo(s * 0.1, -s * 0.2);
    g.lineTo(-s * 0.35, -s * 0.62 - wag * s * 0.2);
    g.lineTo(-s * 0.25, -s * 0.15);
    g.closePath();
    g.fill();

    g.beginPath();
    g.moveTo(s * 0.1, s * 0.2);
    g.lineTo(-s * 0.35, s * 0.62 + wag * s * 0.2);
    g.lineTo(-s * 0.25, s * 0.15);
    g.closePath();
    g.fill();

    // Main streamlined body.
    g.globalAlpha = shrink;
    g.fillStyle = bodyColor;
    g.beginPath();
    const nose = s * (silver ? 1.18 : 0.95);
    const flank = s * (koi ? 0.77 : silver ? 0.43 : 0.6);
    g.moveTo(nose, 0);
    g.quadraticCurveTo(s * 0.20, -flank, -s * 0.78, 0);
    g.quadraticCurveTo(s * 0.20, flank, nose, 0);
    g.closePath();
    g.fill();
    if (koi) {
      r.circle(-s * 0.14, 0, s * 0.26, '#CE7755');
      r.circle(s * 0.24, s * 0.18, s * 0.12, '#CE7755');
    } else if (silver) {
      g.strokeStyle = '#567AA6';
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(-s * 0.62, 0);
      g.lineTo(s * 0.76, 0);
      g.stroke();
    }

    // Luminous eye.
    g.fillStyle = PALETTE.vellum;
    g.beginPath();
    g.arc(s * 0.48, -s * 0.1, Math.max(1.2, s * 0.14), 0, TAU);
    g.fill();

    g.restore();
    g.globalAlpha = 1;
  }

  private drawLure(ctx: SceneContext, player: Player) {
    const lure = this.lures[player];
    if (!lure.active) return;
    const { r } = ctx;
    const g = r.ctx;
    const radius = this.lureRadius(lure);
    const prox = 1 - lure.distance * 0.45;
    const a = lure.glow;
    const x = this.local === 1 && player === 0 && this.hostLureView.active ? this.hostLureView.x : lure.x;
    const y = this.local === 1 && player === 0 && this.hostLureView.active ? this.hostLureView.y : lure.y;
    r.glow(x, y, radius * 0.73, lure.color, 0.30 * a * prox);
    r.glow(x, y, 25, lure.color, 0.52 * a);
    g.globalAlpha = 0.28 * a;
    r.ring(x, y, radius, lure.color, 1);
    g.globalAlpha = 0.62 * a;
    r.ring(x, y, 19 + Math.sin(this.t * 4) * 2, lure.color, 1.4);
    g.globalAlpha = a;
    r.circle(x, y, 4.5 + prox * 2, lure.color);
    r.circle(x, y, 2.1, PAPER);
    if (this.paired) r.label(`P${player + 1}`, x, y + 26, 11, TEAM[player], 'center', 800);
    g.globalAlpha = 1;
  }

  private drawHud(ctx: SceneContext) {
    const { r, w, h } = ctx;
    const g = r.ctx;
    const n = this.nurseries[this.local];
    const color = TEAM[this.local];
    const lowHud = this.paired && w < 480;
    const hudW = Math.max(130, Math.min(this.paired ? 220 : 310, w - (this.paired && !lowHud ? 250 : 84)));
    const hudY = lowHud ? h - 44 : 10;

    r.ui();
    r.panel(12, hudY, hudW, 34, 12, 0.66);
    r.text(t("Прилив {0}", { 0: (this.tide) }), 22, hudY + 17, 12, color, 'left', 800);
    r.text(String(n.score), 12 + hudW * 0.56, hudY + 17, 15, PAPER, 'center', 800);
    r.text(t("{0} с", { 0: (Math.ceil(this.timeLeft)) }), hudW, hudY + 17, 13.5, this.timeLeft <= 10 ? REEF_RED : PAPER, 'right', 800);

    if (this.shell.phase === 'playing') {
      const y = Math.max(60, this.waterY / this.h * h + 14);
      const waiting = this.paired && (this.local === 0 ? !this.peerReady : !this.hostRunning);
      if (waiting || !this.hasHovered) {
        const pw = Math.min(w - 24, 380);
        r.panel((w - pw) / 2, y, pw, 51, 11, 0.8);
        const title = waiting ? (this.local === 0 ? t('Ждём второго игрока') : t('Ждём ведущего')) : t('Держите перо над стеклом');
        const hint = waiting ? t('Поле и таймер общие') : t('Ведите плавно, обходите медуз и барракуду');
        r.text(title, w / 2, y + 16, 13, color, 'center', 800);
        r.text(hint, w / 2, y + 34, w < 310 ? 10 : 11.5, PAPER, 'center');
      } else if (this.tideBanner > 0) {
        const winnerColor = TEAM[this.tideWinner];
        g.globalAlpha = Math.min(1, this.tideBanner * 1.8);
        r.label(t("Прилив {0}", { 0: (this.tide) }), w / 2, y + 8, 20, winnerColor, 'center', 800);
        const hint = this.paired ? t("P{0} забрал бонус прилива", { 0: (this.tideWinner + 1) }) : t('Течение меняет направление');
        r.label(hint, w / 2, y + 30, 12, PAPER, 'center', 700);
        g.globalAlpha = 1;
      }
      if (n.streak > 1) r.label(t("Серия ×{0}", { 0: (n.streak) }), 22, lowHud ? hudY - 13 : hudY + 46, 11, color, 'left', 800);
    }
    if (w >= 370 && h >= 260 && !lowHud) {
      r.text(t('Фонарики'), w * 0.17, h - 15, 11, SEA_GLASS, 'center', 700);
      r.text(t('Серебрянки'), w * 0.39, h - 15, 11, SILVER, 'center', 700);
      r.text(t('Жемчужный карп +2,5 с'), w * 0.71, h - 15, 11, GOLD, 'center', 700);
    }
    r.restore();
  }
}
