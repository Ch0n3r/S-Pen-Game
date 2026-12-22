import { modeOf } from '../core/ArcadeCatalog';
import { t as tr } from '../core/i18n';
import { duel } from '../core/Duel';
import { Scene, SceneContext, owns, persist } from '../core/Engine';
import { drawGesture } from '../core/Gestures';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { angleDiff, clamp, damp, fbm, lerp, makeNoise1D, makeRng, smoothstep, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

interface TrackPoint { x: number; y: number; nx: number; ny: number; width: number; }
interface RiverKnot { x: number; y: number; w: number; }
interface RiverPoint extends RiverKnot { nx: number; ny: number; s: number; }

/**
 * Пресет трассы. Форма задаётся не только seed'ом: радиус, сжатие и размах
 * шума меняют характер круга сильнее, чем другое зерно того же шума.
 */
interface TrackPreset {
  name: string;
  seed: number;
  radius: number;
  aspect: number;   // сжатие по вертикали
  wobble: number;   // насколько шум гнёт радиус
  width: number;    // базовая полуширина полотна
  cones: number;    // плотность конусов
}
interface Cone { x: number; y: number; hit: boolean; }
/** Сооружения на трассе: мост, разводной мост-трамплин, ж/д переезд. */
interface Feat { kind: 'bridge' | 'jump' | 'cross'; i: number; len: number; }
interface RacerPowerup {
  x: number; y: number; kind: 'nitro' | 'shield' | 'cannon';
  rev: number; respawnT: number; requested: number; awarded: number;
}
interface RacerBullet { x: number; y: number; vx: number; vy: number; life: number; owner: 'player' | 'rival'; id: number; }
interface RacerFall { x: number; y: number; vx: number; vy: number; t: number; dur: number; back: number; heading: number; spin: number; }
interface RacerGhost { x: number; y: number; a: number; speed: number; air: boolean; fallT: number | null; }
interface Decor { x: number; y: number; a: number; kind: number; s: number; text?: string; }
interface Gate { i: number; x: number; y: number; nx: number; ny: number; w: number; }

type RaceEvent =
  | { kind: 'bulletFired'; id: number; bx: number; by: number; bvx: number; bvy: number }
  | { kind: 'hitRival'; id: number }
  | { kind: 'coneHit'; i: number; epoch: number; bullet?: number }
  | { kind: 'powerupClaim'; i: number; rev: number }
  | { kind: 'powerupTaken'; i: number; rev: number; guest: boolean }
  | { kind: 'lap'; lap: number }
  | { kind: 'finish'; lap: number; score: number };

const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const RIVER_LAYERS = [[1, 26, '#baa474'], [1, 8, '#8f7b53'], [1, 0, '#1c5f9c'], [0.58, 0, '#0d3866']] as const;

/**
 * TILT RACER — вид сверху, процедурная трасса, дрифтовая физика.
 *
 * Управление:
 *   перо влево/вправо — руль
 *   перо вниз         — газ (сильнее = больше тяга)
 *   перо вверх        — тормоз, на месте — задний ход
 *   кнопка стилуса    — ручник: срывает заднюю ось в занос
 *
 * Камера идёт ЗА машиной: нос всегда смотрит вверх экрана. С неподвижной
 * камерой на пути «вниз по карте» руль зеркалился — наклон вправо уводил
 * машину влево на экране, и рулить пером становилось мучением.
 *
 * Физика: модель с раздельным трением вдоль/поперёк оси машины.
 * Именно разное трение по двум осям и даёт дрифт.
 */
export class TiltRacer implements Scene {
  name = 'race';

  private track: TrackPoint[] = [];
  private cones: Cone[] = [];
  private gates: Gate[] = [];
  private feats: Feat[] = [];
  private decor: Decor[] = [];
  /** Единое русло реки через всю карту */
  private riverPts: RiverPoint[] = [];
  /** Железнодорожная ветка через всю карту */
  private railPts: { x: number; y: number }[] = [];
  /** В прыжке через разведённый мост: колёса не касаются дороги. */
  private air: Feat | null = null;
  private airDir: -1 | 1 = 1;
  private airT = 0;
  private fall: RacerFall | null = null;
  private splash: { x: number; y: number; t: number; heading: number } | null = null;
  private narrow = false;
  private ghost: RacerGhost | null = null;
  private draft = 0;
  private roundSeed = 0;
  private coneEpoch = 1;
  private worldSendIn = 0;
  private rivalLap = 1;
  private rivalFinish: number | null = null;
  private powerups: RacerPowerup[] = [];
  private nitroT = 0;
  private shieldT = 0;
  private cannonShots = 0;
  private cannonCd = 0;
  private bullets: RacerBullet[] = [];
  private bulletId = 0;
  private rivalShots = new Map<number, 'fired' | 'spent'>();
  private static readonly JUMP_SPEED = 230;
  private static readonly JUMP_TIP = 8;
  private static readonly FALL_IMPACT = 0.42;
  private static readonly FALL_DURATION = 0.85;
  private noise = makeNoise1D(11);
  private rng = makeRng(11);

  // Геометрия трассы не меняется за заезд — собираем контуры один раз.
  /** Мини-карта рисуется один раз на трассу, в кадре — только drawImage. */
  private mapCanvas: HTMLCanvasElement | null = null;
  private mapScale = 1;
  /** Видимые участки трассы за кадр: пары [от; до] индексов. */
  private runs: number[] = [];
  private bounds = { minX: 0, minY: 0, maxX: 1, maxY: 1 };

  private x = 0; private y = 0;
  private prevX = 0; private prevY = 0;
  private prevHeading = -Math.PI / 2;
  private camX = 0; private camY = 0;
  private prevCamX = 0; private prevCamY = 0;
  private camRot = 0;
  private prevCamRot = 0;
  private vx = 0; private vy = 0;
  private heading = -Math.PI / 2;
  private angVel = 0;
  private drift = 0;          // 0..1 — насколько машина в заносе
  private nearest = 0;        // индекс ближайшей точки трассы
  /** Пройдено сегментов с начала заезда, без заворота по кругу. */
  private progress = 0;
  private nextGate = 0;
  private lap = 1;
  private wrongWay = 0;
  private offTrack = false;
  private driftBank = 0;
  private driftHold = 0;
  /** Насколько далеко за кромку полотна пускает отбойник, px. */
  private static readonly FENCE = 95;
  private braking = false;

  private time = 0;
  private score = 0;
  private combo = 0;
  private finished = false;
  private timeLeft = 40;
  private t = 0;

  /**
   * Положение «рычагов»: руль и педаль держатся там, куда их поставили.
   *
   * Наклон здесь НЕ самоцентрируется. Канал tiltX/tiltY утекает к нулю —
   * это правильно для самолёта, но рулю противопоказано: держишь перо
   * повёрнутым, а колёса сами возвращаются прямо. Поэтому оба рычага
   * набираются из покадровых дельт и остаются в заданном положении.
   */
  private steer = 0;
  private pedal = 0;

  /** Следы шин. Кольцевой буфер: держим последние N отрезков и затираем
   *  старые, иначе за минуту дрифта массив разрастётся до десятков тысяч. */
  private skid: { x: number; y: number; a: number; w: number }[] = [];
  private skidHead = 0;
  private skidCount = 0;
  private static readonly MAX_SKID = 220;

  private shell = new Shell('race', () => this.restart(), () => { this.finished = false; this.time = 6; this.timeLeft = 20; });
  private ctxRef: SceneContext | null = null;

  private static readonly ENGINE = 620;
  private static readonly REVERSE = 380;
  private static readonly BRAKE = 1500;
  private static readonly STEER = 2.1;
  /** Потолок хода. Без него дрифт на длинной прямой разгонял до неуправляемого. */
  private static readonly MAX_SPEED = 400;
  private static readonly MAX_REVERSE = 150;
  /** Во сколько единиц руля превращается единичная дельта пера. */
  private static readonly STEER_GAIN = 2.6;
  private static readonly PEDAL_GAIN = 2.6;
  /** Ниже этого хода тормоз превращается в задний ход. */
  private static readonly REVERSE_THRESHOLD = 24;
  /** Накат: без газа машина плавно теряет ход, а не катится вечно. */
  private static readonly ROLL_DRAG = 0.3;
  private static readonly GRIP_SIDE = 7.5;   // поперёк (много = держит дорогу)
  private static readonly GRIP_SIDE_DRIFT = 1.4;
  private static readonly SEGMENTS = 900;
  private static readonly GATE_STEP = 45;

  private static readonly TRACKS: TrackPreset[] = [
    { get name() { return tr('КОЛЬЦО'); },    seed: 101, radius: 1400, aspect: 0.78, wobble: 520, width: 150, cones: 0.3 },
    { get name() { return tr('СЕРПАНТИН'); }, seed: 202, radius: 1250, aspect: 0.92, wobble: 820, width: 130, cones: 0.4 },
    { get name() { return tr('ОВАЛ'); },      seed: 303, radius: 1600, aspect: 0.55, wobble: 240, width: 175, cones: 0.25 },
    { get name() { return tr('УЗЛЫ'); },      seed: 404, radius: 1320, aspect: 0.85, wobble: 980, width: 125, cones: 0.45 },
    { get name() { return tr('ДЛИННАЯ'); },   seed: 505, radius: 1750, aspect: 0.7,  wobble: 430, width: 160, cones: 0.35 },
  ];

  private preset: TrackPreset = TiltRacer.TRACKS[0];

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
    duel.on(this.onDuelMessage);
  }

  exit() {
    duel.off(this.onDuelMessage);
    this.ctxRef = null;
  }

  private get inDuel() {
    return duel.connected && duel.activeGame === this.name && duel.seed === this.roundSeed;
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.roundSeed = duel.connected ? duel.seed : 0;
    // Трассы идут по кругу: каждый заезд — следующая, выбор запоминается.
    const count = TiltRacer.TRACKS.length;
    // В игре вдвоём трасса общая — её выбирает зерно раунда.
    const idx = this.inDuel ? this.roundSeed % count : (((ctx.save.trackIndex ?? 0) % count) + count) % count;
    this.preset = TiltRacer.TRACKS[idx];
    ctx.save.trackIndex = (idx + 1) % count;
    persist(ctx.save);

    this.noise = makeNoise1D(this.preset.seed);
    this.rng = makeRng(this.preset.seed);
    this.buildTrack();

    // Отладка: #scene=race&feat=N ставит машину перед N-м сооружением.
    const dbg = typeof location !== 'undefined' ? /feat=(\d)/.exec(location.hash) : null;
    const startI = dbg && this.feats[+dbg[1]] ? this.feats[+dbg[1]].i - 30 : 0;
    const p = this.track[startI];
    const lane = this.inDuel ? (duel.isHost ? -30 : 30) : 0;
    this.x = p.x + p.nx * lane; this.y = p.y + p.ny * lane;
    this.prevX = this.x; this.prevY = this.y;
    this.vx = 0; this.vy = 0;
    this.heading = Math.atan2(this.track[startI + 1].y - p.y, this.track[startI + 1].x - p.x);
    this.angVel = 0; this.drift = 0; this.nearest = startI;
    this.progress = startI; this.nextGate = 0; this.lap = 1; this.wrongWay = 0;
    this.offTrack = false; this.braking = false; this.driftBank = 0; this.driftHold = 0;
    this.skidHead = 0; this.skidCount = 0;
    this.steer = 0; this.pedal = 0; this.air = null; this.airT = 0;
    this.airDir = 1;
    this.fall = null; this.splash = null; this.ghost = null; this.draft = 0;
    this.coneEpoch = 1; this.worldSendIn = 0; this.rivalLap = 1; this.rivalFinish = null;
    this.nitroT = 0; this.shieldT = 0; this.cannonShots = 0; this.cannonCd = 0;
    this.bullets.length = 0; this.bulletId = 0; this.rivalShots.clear();
    this.t = 0; this.time = 0; this.score = 0; this.combo = 0; this.finished = false;
    this.timeLeft = owns(ctx.save, 'race_time') ? 50 : 40;
    this.snapCamera(ctx);
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  /**
   * Трасса — замкнутая петля: радиус модулируется fbm-шумом по углу.
   * Замыкание делаем честно: шум сэмплируем по окружности (cos/sin угла),
   * поэтому начало и конец сходятся без шва.
   */
  private buildTrack() {
    this.track = [];
    this.cones = [];
    this.gates = [];
    this.feats = [];
    this.decor = [];
    const n = TiltRacer.SEGMENTS;
    const pts: { x: number; y: number; width: number }[] = [];

    for (let i = 0; i < n; i++) {
      const a = (i / n) * TAU;
      // периодический шум: два независимых fbm по cos и sin
      const wob = fbm(this.noise, Math.cos(a) * 3 + 10, 4) * 0.55
                + fbm(this.noise, Math.sin(a) * 3 + 40, 3) * 0.45;
      const radius = this.preset.radius + wob * this.preset.wobble;
      const width = this.preset.width + fbm(this.noise, Math.cos(a) * 5 + 90, 2) * 35;
      pts.push({
        x: Math.cos(a) * radius,
        y: Math.sin(a) * radius * this.preset.aspect,
        width,
      });
    }

    // Сглаживание осевой линии. Шум даёт изгибы круче полуширины полотна;
    // на таких кромка, отложенная по нормали, выворачивается петлёй — на
    // дороге появлялись «клыки» из поребрика. Гладим, пока радиус поворота
    // не станет заведомо больше полуширины.
    for (let pass = 0; pass < 60; pass++) {
      let worst = Infinity;
      for (let i = 0; i < n; i++) {
        const a = pts[(i - 4 + n) % n], b0 = pts[i], c = pts[(i + 4) % n];
        const ab = Math.hypot(b0.x - a.x, b0.y - a.y), bc = Math.hypot(c.x - b0.x, c.y - b0.y);
        const ca = Math.hypot(a.x - c.x, a.y - c.y);
        const cross = Math.abs((b0.x - a.x) * (c.y - a.y) - (b0.y - a.y) * (c.x - a.x));
        const radius = cross < 1e-6 ? Infinity : (ab * bc * ca) / (2 * cross);
        worst = Math.min(worst, radius / b0.width);
      }
      if (worst > 1.5) break;
      const K = 5;
      const sx = pts.map((_, i) => {
        let x = 0, y = 0;
        for (let k = -K; k <= K; k++) { const q = pts[(i + k + n) % n]; x += q.x; y += q.y; }
        return { x: x / (K * 2 + 1), y: y / (K * 2 + 1) };
      });
      for (let i = 0; i < n; i++) { pts[i].x = sx[i].x; pts[i].y = sx[i].y; }
    }

    const b = this.bounds;
    b.minX = b.minY = Infinity; b.maxX = b.maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const nx1 = pts[(i + 1) % n];
      const np1 = pts[(i - 1 + n) % n];
      let tx = nx1.x - np1.x, ty = nx1.y - np1.y;
      const len = Math.hypot(tx, ty) || 1;
      tx /= len; ty /= len;
      this.track.push({ x: p.x, y: p.y, nx: -ty, ny: tx, width: p.width });
      b.minX = Math.min(b.minX, p.x); b.maxX = Math.max(b.maxX, p.x);
      b.minY = Math.min(b.minY, p.y); b.maxY = Math.max(b.maxY, p.y);
    }

    // Сооружения ставим на самых прямых участках:
    // southI (низ петли) — Разведённый мост (jump)
    // northI (верх петли) — Большой каменный мост (bridge)
    // crossI (запад петли) — Железнодорожный переезд (cross)
    const tang = (i: number) => { const t = this.track[((i % n) + n) % n]; return { x: t.ny, y: -t.nx }; };
    const straightest = (target: number) => {
      let best = target, bestV = -Infinity;
      for (let i = target - 50; i <= target + 50; i++) {
        const a = tang(i - 26), b2 = tang(i + 26), c = tang(i);
        const v = a.x * b2.x + a.y * b2.y + a.x * c.x + a.y * c.y;
        if (v > bestV) { bestV = v; best = i; }
      }
      return ((best % n) + n) % n;
    };

    const southI = straightest(Math.floor(n * 0.25));
    const crossI = straightest(Math.floor(n * 0.50));
    const northI = straightest(Math.floor(n * 0.75));

    this.feats = [];
    this.feats.push({ kind: 'jump', i: southI, len: 21 });
    this.feats.push({ kind: 'bridge', i: northI, len: 12 });
    this.feats.push({ kind: 'cross', i: crossI, len: 2 });

    // 1. ЕДИНОЕ РУСЛО РЕКИ ЧЕРЕЗ ВСЮ КАРТУ (от северных гор через долину к южному морю)
    this.riverPts.length = 0;
    {
      const qN = this.track[northI];
      const qS = this.track[southI];
      let ndx = qN.nx, ndy = qN.ny;
      if (ndy < 0) { ndx = -ndx; ndy = -ndy; }
      let sdx = qS.nx, sdy = qS.ny;
      if (sdy < 0) { sdx = -sdx; sdy = -sdy; }

      const reach = Math.min(500, (qS.y - qN.y) * 0.23);
      this.buildRiver([
        { x: qN.x - ndx * 2200, y: -4200, w: 72 },
        { x: qN.x - ndx * 550, y: qN.y - ndy * 550, w: 74 },
        { x: qN.x, y: qN.y, w: 76 },
        { x: qN.x + ndx * reach, y: qN.y + ndy * reach, w: 74 },
        { x: (qN.x + qS.x) * 0.5 + 70, y: (qN.y + qS.y) * 0.5, w: 70 },
        { x: qS.x - sdx * reach, y: qS.y - sdy * reach, w: 84 },
        { x: qS.x, y: qS.y, w: 108 },
        { x: qS.x + sdx * 550, y: qS.y + sdy * 550, w: 96 },
        { x: qS.x + sdx * 2200, y: 4200, w: 88 },
      ]);
    }

    // 2. ЖЕЛЕЗНОДОРОЖНАЯ ВЕТКА (строго прямая промышленная ветка через переезд)
    this.railPts = [];
    {
      const qC = this.track[crossI];
      // Вектор перпендикулярен дороге в створе переезда (вдоль нормали qC):
      // Ориентируем так, чтобы (rx, ry) смотрел внутрь кольца на восток (в сторону грузового депо)
      let rx = qC.nx, ry = qC.ny;
      if (rx < 0) { rx = -rx; ry = -ry; }

      // Прямая линия: от внешнего западного леса (u = -2400) через дорогу (u = 0)
      // до тупика грузовой станции (u = 750). Без изломов и изгибов!
      for (let u = -2400; u <= 750; u += 22) {
        this.railPts.push({
          x: qC.x + rx * u,
          y: qC.y + ry * u,
        });
      }
    }

    // Мини-карта: осевая линия, река и ж/д линия в маленький холст.
    {
      const ms = Math.min(96 / (b.maxX - b.minX), 70 / (b.maxY - b.minY));
      const c = document.createElement('canvas');
      c.width = Math.ceil((b.maxX - b.minX) * ms * 2) + 12;
      c.height = Math.ceil((b.maxY - b.minY) * ms * 2) + 12;
      const mg = c.getContext('2d')!;
      mg.scale(2, 2);
      mg.translate(4, 4);

      // 1. Река на миникарте
      if (this.riverPts.length > 1) {
        mg.strokeStyle = '#2980b9';
        mg.lineWidth = 3.5;
        mg.beginPath();
        for (let k = 0; k < this.riverPts.length; k++) {
          const pt = this.riverPts[k];
          const px = (pt.x - b.minX) * ms, py = (pt.y - b.minY) * ms;
          k === 0 ? mg.moveTo(px, py) : mg.lineTo(px, py);
        }
        mg.stroke();
      }

      // 2. Ж/д линия на миникарте
      if (this.railPts.length > 1) {
        mg.strokeStyle = '#8a92a3';
        mg.lineWidth = 2;
        mg.setLineDash([3, 3]);
        mg.beginPath();
        for (let k = 0; k < this.railPts.length; k++) {
          const pt = this.railPts[k];
          const px = (pt.x - b.minX) * ms, py = (pt.y - b.minY) * ms;
          k === 0 ? mg.moveTo(px, py) : mg.lineTo(px, py);
        }
        mg.stroke();
        mg.setLineDash([]);
      }

      // 3. Трасса
      mg.strokeStyle = 'rgba(220,230,255,0.85)';
      mg.lineWidth = 2.5;
      mg.lineJoin = 'round';
      mg.beginPath();
      for (let i = 0; i <= n; i += 3) {
        const t = this.track[i % n];
        const x = (t.x - b.minX) * ms, y = (t.y - b.minY) * ms;
        i === 0 ? mg.moveTo(x, y) : mg.lineTo(x, y);
      }
      mg.closePath();
      mg.stroke();
      this.mapCanvas = c;
      this.mapScale = ms;
    }

    const nearFeat = (i: number, pad: number) => this.feats.some(f => Math.abs(this.rel(i, f.i)) < f.len + pad);

    // РЕАЛИСТИЧЕСКОЕ ЗОНИРОВАНИЕ ДЕКОРАЦИЙ
    this.decor = [];
    for (let i = 0; i < n; i += 7) {
      const t = this.track[i];
      const tangA = Math.atan2(-t.nx, t.ny);

      // ЗОНА 1: СТАРТ-ФИНИШ И ПАДДОК (вокруг i = 0)
      if (i < 65 || i > n - 65) {
        if (i % 21 === 0) {
          const off = (t.width + TiltRacer.FENCE + 46);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 5, s: 1.15 });
        }
        if (i % 42 === 0) {
          const off = (t.width + TiltRacer.FENCE + 95);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: 0, kind: 8, s: 1.2 });
        }
        if (i % 28 === 0 && i > 10 && i < n - 15) {
          const off = -(t.width + TiltRacer.FENCE + 48);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 9, s: 1.1 });
        }
        continue;
      }

      // ЗОНА 2: ГОНОЧНЫЕ ВИРАЖИ И ЗОНА БЕЗОПАСНОСТИ (i = 65 .. southI - 35)
      if (i >= 65 && i < southI - 35) {
        const curve = Math.abs(this.track[(i + 5) % n].nx - t.nx);
        if (curve > 0.07) {
          const off = (t.width + TiltRacer.FENCE + 12);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 6, s: 1.0 });
        }
        if (i === 72) {
          const off = -(t.width + TiltRacer.FENCE + 18);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 7, s: 1.0, text: '150m' });
        } else if (i === 86) {
          const off = -(t.width + TiltRacer.FENCE + 18);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 7, s: 1.0, text: '100m' });
        } else if (i === 100) {
          const off = -(t.width + TiltRacer.FENCE + 18);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 7, s: 1.0, text: '50m' });
        }
        if (i === 120 || i === 180) {
          const off = (t.width + TiltRacer.FENCE + 38);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 10, s: 1.0 });
        }
        if (i % 28 === 0 && this.rng() < 0.6) {
          const off = -(t.width + TiltRacer.FENCE + 90 + this.rng() * 60);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: 0, kind: 0, s: 0.9 + this.rng() * 0.4 });
        }
        continue;
      }

      // ЗОНА 3: НАБЕРЕЖНАЯ И РАЗВЕДЁННЫЙ МОСТ (southI - 35 .. southI + 35)
      if (Math.abs(this.rel(i, southI)) < 38) {
        if (Math.abs(this.rel(i, southI)) > 24) {
          if (i === southI - 26) {
            const off = -(t.width + TiltRacer.FENCE + 55);
            this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: 17, s: 1.0 });
          }
          if (i % 14 === 0) {
            const off = (t.width + TiltRacer.FENCE + 18);
            this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: 0, kind: 8, s: 0.85 });
          }
        }
        continue;
      }

      // ЗОНА 4: ЗАГОРОДНЫЙ ПОСЁЛОК / ДЕРЕВЕНЬКА (southI + 35 .. crossI - 35)
      if (i >= southI + 35 && i < crossI - 35) {
        if (i % 21 === 0) {
          const side = i % 42 === 0 ? 1 : -1;
          const off = (t.width + TiltRacer.FENCE + 58 + this.rng() * 15) * side;
          const hKind = 1 + Math.floor(this.rng() * 3);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: tangA, kind: hKind, s: 1.05 + this.rng() * 0.2 });
          this.decor.push({ x: t.x + t.nx * (off - 22 * side), y: t.y + t.ny * (off - 22 * side), a: tangA, kind: 16, s: 1.0 });
          this.decor.push({ x: t.x + t.nx * (off + 35 * side) + t.ny * 25, y: t.y + t.ny * (off + 35 * side) - t.nx * 25, a: 0, kind: 0, s: 0.85 });
        }
        continue;
      }

      // ЗОНА 5: ЖЕЛЕЗНОДОРОЖНЫЙ ПЕРЕЕЗД И УЗЕЛ (crossI - 35 .. crossI + 35)
      if (Math.abs(this.rel(i, crossI)) < 35) {
        if (i === crossI - 12) {
          const qC = this.track[crossI];
          let rx = qC.nx, ry = qC.ny;
          if (rx < 0) { rx = -rx; ry = -ry; }
          const tx = qC.ny, ty = -qC.nx;
          // Будка дежурного по переезду у путей
          this.decor.push({ x: qC.x + rx * 210 + tx * 34, y: qC.y + ry * 210 + ty * 34, a: Math.atan2(ry, rx), kind: 14, s: 1.1 });
          // Склад шпал и платформа
          this.decor.push({ x: qC.x + rx * 450 - tx * 32, y: qC.y + ry * 450 - ty * 32, a: Math.atan2(ry, rx), kind: 15, s: 1.0 });
          // Хвойный лес вдоль железнодорожного коридора
          this.decor.push({ x: qC.x - rx * 260 + tx * 45, y: qC.y - ry * 260 + ty * 45, a: 0, kind: 4, s: 1.1 });
          this.decor.push({ x: qC.x - rx * 420 - tx * 50, y: qC.y - ry * 420 - ty * 50, a: 0, kind: 4, s: 1.2 });
        }
        continue;
      }

      // ЗОНА 6: ГУСТОЙ ХВОЙНЫЙ И ЛИСТВЕННЫЙ ЛЕС (crossI + 35 .. northI - 35)
      if (i >= crossI + 35 && i < northI - 35) {
        for (const side of [1, -1]) {
          if (this.rng() < 0.72) {
            const off = (t.width + TiltRacer.FENCE + 40 + this.rng() * 120) * side;
            const treeKind = this.rng() < 0.7 ? 4 : 0;
            this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: 0, kind: treeKind, s: 0.85 + this.rng() * 0.5 });
          }
          if (this.rng() < 0.22) {
            const off = (t.width + TiltRacer.FENCE + 24 + this.rng() * 30) * side;
            this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: this.rng() * TAU, kind: this.rng() < 0.5 ? 12 : 13, s: 0.9 });
          }
        }
        continue;
      }

      // ЗОНА 7: БОЛЬШОЙ КАМЕННЫЙ МОСТ ЧЕРЕЗ РЕКУ (вокруг northI)
      if (Math.abs(this.rel(i, northI)) < 35) {
        if (Math.abs(this.rel(i, northI)) > 14 && i % 14 === 0) {
          const off = (t.width + TiltRacer.FENCE + 20);
          this.decor.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, a: 0, kind: 8, s: 0.8 });
        }
        continue;
      }
    }
    // Убираем случайные деревья/дома, попавшие на полотно или обочину соседней петли
    this.decor = this.decor.filter(d => {
      if (d.kind === 6 || d.kind === 7 || d.kind === 10) return true;
      for (let i = 0; i < n; i += 4) {
        const t = this.track[i];
        const minR = t.width + TiltRacer.FENCE - 4;
        if ((d.x - t.x) ** 2 + (d.y - t.y) ** 2 < minR * minR) return false;
      }
      return true;
    });

    for (let i = 0; i < n; i += 9) {
      if (nearFeat(i, 26)) continue;
      // Первые сегменты оставляем чистыми: машина стартует в track[0],
      // и конус рядом означал бы штраф ещё до первого поворота.
      if (i < 50 || i > n - 12) continue;
      const t = this.track[i];
      if (this.rng() < this.preset.cones * 0.35) {
        const off = (this.rng() * 2 - 1) * (t.width * 0.7);
        this.cones.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, hit: false });
      }
    }
    // Ворота: первые — через шаг от старта, последние — на линии финиша.
    for (let i = TiltRacer.GATE_STEP; i <= n; i += TiltRacer.GATE_STEP) {
      const t = this.track[i % n];
      this.gates.push({ i, x: t.x, y: t.y, nx: t.nx, ny: t.ny, w: t.width });
    }

    // Улучшения на дороге (Нитро, Силовой таран, Боевая пушка)
    this.powerups = [];
    const kinds: ('nitro' | 'shield' | 'cannon')[] = ['nitro', 'shield', 'cannon'];
    for (let i = Math.floor(TiltRacer.GATE_STEP * 0.5); i < n; i += Math.floor(TiltRacer.GATE_STEP * 1.4)) {
      const t = this.track[i % n];
      const kind = kinds[Math.floor(i / 28) % kinds.length];
      const off = (i % 2 === 0 ? 0.32 : -0.32) * t.width;
      this.powerups.push({
        x: t.x + t.nx * off,
        y: t.y + t.ny * off,
        kind,
        rev: 0, respawnT: 0, requested: -1, awarded: -1,
      });
    }
  }

  /** Центростремительный Catmull–Rom: общая касательная на стыках пролётов. */
  private buildRiver(knots: RiverKnot[]) {
    const reflect = (a: RiverKnot, b: RiverKnot): RiverKnot => ({ x: 2 * a.x - b.x, y: 2 * a.y - b.y, w: 2 * a.w - b.w });
    const knotInterval = (a: RiverKnot, b: RiverKnot) => Math.sqrt(Math.hypot(a.x - b.x, a.y - b.y));
    for (let k = 0; k < knots.length - 1; k++) {
      const p1 = knots[k], p2 = knots[k + 1];
      const p0 = knots[k - 1] ?? reflect(p1, p2), p3 = knots[k + 2] ?? reflect(p2, p1);
      const h0 = knotInterval(p0, p1), h1 = knotInterval(p1, p2), h2 = knotInterval(p2, p3);
      const cubic = (a: number, b: number, c: number, d: number) => {
        const m0 = ((b - a) / h0 - (c - a) / (h0 + h1)) * h1 + c - b;
        const m1 = ((d - c) / h2 - (d - b) / (h1 + h2)) * h1 + c - b;
        return { a: 2 * (b - c) + m0 + m1, b: 3 * (c - b) - 2 * m0 - m1, c: m0, d: b };
      };
      const cx = cubic(p0.x, p1.x, p2.x, p3.x);
      const cy = cubic(p0.y, p1.y, p2.y, p3.y);
      const cw = cubic(p0.w, p1.w, p2.w, p3.w);
      const steps = Math.max(3, Math.ceil(h1 * h1 / 11));
      const count = steps + (k === knots.length - 2 ? 1 : 0);
      for (let j = 0; j < count; j++) {
        const u = j / steps;
        const x = ((cx.a * u + cx.b) * u + cx.c) * u + cx.d;
        const y = ((cy.a * u + cy.b) * u + cy.c) * u + cy.d;
        const w = ((cw.a * u + cw.b) * u + cw.c) * u + cw.d;
        const dx = (3 * cx.a * u + 2 * cx.b) * u + cx.c;
        const dy = (3 * cy.a * u + 2 * cy.b) * u + cy.c;
        const len = Math.hypot(dx, dy) || 1;
        const prev = this.riverPts[this.riverPts.length - 1];
        const s = prev ? prev.s + Math.hypot(x - prev.x, y - prev.y) : 0;
        this.riverPts.push({ x, y, w, nx: -dy / len, ny: dx / len, s });
      }
    }
  }

  /** Знаковое расстояние в сегментах от точки b до точки a по кругу. */
  private rel(a: number, b: number) {
    const n = TiltRacer.SEGMENTS;
    let d = (a - b) % n;
    if (d > n / 2) d -= n;
    if (d < -n / 2) d += n;
    return d;
  }

  /** Переезд: 0 — открыт, 1 — мигает предупреждение, 2 — закрыт, идёт поезд. */
  private crossState() {
    const ph = this.t % 11;
    return ph < 6.6 ? 0 : ph < 8 ? 1 : 2;
  }

  /** Ищем ближайшую точку трассы инкрементально — полный поиск по 900 точкам
   *  каждый кадр не нужен, машина не телепортируется. */
  private updateNearest() {
    const n = this.track.length;
    let bestK = 0;
    let bestD = Infinity;
    for (let k = -14; k <= 40; k++) {
      const i = (this.nearest + k + n) % n;
      const t = this.track[i];
      const d = (t.x - this.x) ** 2 + (t.y - this.y) ** 2;
      if (d < bestD) { bestD = d; bestK = k; }
    }
    this.nearest = (this.nearest + bestK + n) % n;
    this.progress += bestK;
    return Math.sqrt(bestD);
  }

  private placeCamera(ctx: SceneContext, snap: number) {
    // Машина — в нижней трети экрана: впереди видно больше, чем позади.
    const lead = (ctx.h * 0.24) / 0.8;
    const heading = this.fall?.heading ?? this.heading;
    this.camX = lerp(this.camX, this.x + Math.cos(heading) * lead, snap);
    this.camY = lerp(this.camY, this.y + Math.sin(heading) * lead, snap);
    ctx.r.camX = this.camX;
    ctx.r.camY = this.camY;
  }

  private snapCamera(ctx: SceneContext) {
    this.prevHeading = this.heading;
    this.prevCamRot = this.camRot = -(this.heading + Math.PI / 2);
    ctx.r.camZoom = 0.8;
    ctx.r.camRot = this.camRot;
    this.placeCamera(ctx, 1);
    this.prevCamX = this.camX;
    this.prevCamY = this.camY;
  }

  private followCamera(ctx: SceneContext, dt: number) {
    const heading = this.fall?.heading ?? this.heading;
    const target = -(heading + Math.PI / 2);
    this.camRot += angleDiff(this.camRot, target) * (1 - Math.pow(2, -dt / 0.13));
    this.placeCamera(ctx, 1 - Math.pow(2, -dt / 0.07));
    ctx.r.camRot = this.camRot;
  }

  private startFall(ctx: SceneContext, f: Feat, speed: number, dir: -1 | 1) {
    const n = this.track.length;
    const q = this.track[f.i];
    const tx = q.ny, ty = -q.nx;
    const ox = this.x - q.x, oy = this.y - q.y;
    const left = this.track[(f.i - TiltRacer.JUMP_TIP + n) % n];
    const right = this.track[(f.i + TiltRacer.JUMP_TIP) % n];
    // Целимся в открытую воду между срезами створок, даже при боковом заносе.
    const lo = Math.max(-30, ((left.x - q.x) * tx + (left.y - q.y) * ty) * 0.45);
    const hi = Math.min(30, ((right.x - q.x) * tx + (right.y - q.y) * ty) * 0.45);
    const along = clamp(ox * tx + oy * ty + dir * clamp(Math.abs(speed) * 0.34, 42, 78), lo, hi);
    const side = clamp(ox * q.nx + oy * q.ny, -q.width * 0.7, q.width * 0.7);
    const hitX = q.x + tx * along + q.nx * side;
    const hitY = q.y + ty * along + q.ny * side;
    this.fall = {
      x: this.x, y: this.y, t: 0, dur: TiltRacer.FALL_DURATION,
      vx: (hitX - this.x) / TiltRacer.FALL_IMPACT,
      vy: (hitY - this.y) / TiltRacer.FALL_IMPACT,
      back: (f.i - dir * (f.len + 18) + n) % n,
      heading: this.heading, spin: Math.sign(this.angVel || this.steer || 1) * 1.15,
    };
    this.air = null; this.airT = 0;
    this.braking = false; this.draft = 0; this.wrongWay = 0;
    this.drift = 0; this.driftBank = 0; this.driftHold = 0;
    const penalty = Math.min(Math.floor(this.score), 250);
    this.score = Math.max(0, this.score - 250);
    this.timeLeft = Math.max(1, this.timeLeft - 3);
    this.combo = 0;
    const message = penalty > 0 ? tr("ПАДЕНИЕ В ВОДУ  −{0}", { 0: (penalty) }) : tr('ПАДЕНИЕ В ВОДУ');
    ctx.r.popup(this.x, this.y - 30, message, '#64b5f6', 20);
  }

  private updateFall(ctx: SceneContext, dt: number, fall: RacerFall) {
    const impact = TiltRacer.FALL_IMPACT;
    const step = Math.min(dt, fall.dur - fall.t);
    const flight = Math.min(step, Math.max(0, impact - fall.t));
    fall.x += fall.vx * flight;
    fall.y += fall.vy * flight;
    if (fall.t < impact && fall.t + step >= impact) {
      this.splash = { x: fall.x, y: fall.y, t: this.t - dt + flight, heading: fall.heading };
      ctx.r.burst(fall.x, fall.y, 40, 320, '#64b5f6', 0.85);
      ctx.r.burst(fall.x, fall.y, 25, 200, '#ffffff', 0.7);
      ctx.r.addShake(14); ctx.audio.fail(); ctx.input.vibrate(75);
      fall.vx *= 0.28; fall.vy *= 0.28;
    }
    const drag = Math.exp(-9 * (step - flight));
    fall.x += fall.vx * (1 - drag) / 9;
    fall.y += fall.vy * (1 - drag) / 9;
    fall.vx *= drag; fall.vy *= drag;
    fall.t += step;

    if (fall.t >= fall.dur) {
      this.fall = null;
      this.progress += this.rel(fall.back, this.nearest);
      this.nearest = fall.back;
      const q = this.track[fall.back];
      this.prevX = this.x = q.x; this.prevY = this.y = q.y;
      this.vx = 0; this.vy = 0; this.angVel = 0; this.steer = 0; this.pedal = 0;
      this.offTrack = false; this.narrow = false;
      this.heading = Math.atan2(-q.nx, q.ny);
      ctx.input.setSurfaceMode(modeOf(this.name));
      this.snapCamera(ctx);
      return;
    }

    this.x = fall.x; this.y = fall.y;
    this.vx = fall.vx; this.vy = fall.vy;
    const tip = Math.min(1, fall.t / impact);
    const sink = Math.max(0, fall.t - impact) / (fall.dur - impact);
    this.heading = fall.heading + fall.spin * (0.52 * tip * tip + 0.48 * sink);
    this.followCamera(ctx, dt);
  }

  update(ctx: SceneContext, dt: number) {
    const playing = this.shell.update(ctx, dt);
    const inDuel = this.inDuel;
    if (inDuel && duel.isHost) this.updateSharedField(dt);
    if (!playing) return;
    const { pen, r, audio } = ctx;
    this.t += dt;
    this.updateGhost(dt);
    if (this.splash && this.t - this.splash.t > 0.8) this.splash = null;

    if (this.finished) {
      r.camZoom = damp(r.camZoom, 0.5, 0.5, dt);
      this.time += dt;
      if (this.time > 1.2) {
        this.shell.finish(ctx, {
          get title() { return tr('ВРЕМЯ ВЫШЛО'); }, score: this.score,
          note: tr("{0} · круг {1}", { 0: (this.preset.name), 1: (this.lap) }),
        });
      }
      return;
    }

    this.prevX = this.x; this.prevY = this.y;
    this.prevHeading = this.heading;
    this.prevCamX = this.camX;
    this.prevCamY = this.camY;
    this.prevCamRot = this.camRot;
    this.time += dt;
    const before = this.timeLeft;
    this.timeLeft = Math.max(0, this.timeLeft - dt);
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) audio.beep(false);
    if (this.timeLeft <= 0 && !this.fall) {
      this.finished = true;
      this.time = 0;
      this.draft = 0;
      this.bullets.length = 0;
      audio.fail();
      if (inDuel) this.sendRaceEvent({ kind: 'finish', lap: this.lap, score: Math.floor(this.score) });
      return;
    }

    this.nitroT = Math.max(0, this.nitroT - dt);
    this.shieldT = Math.max(0, this.shieldT - dt);
    if (!inDuel) this.cannonShots = 0;
    if (this.fall) {
      ctx.input.consumeDelta();
      this.updateFall(ctx, dt, this.fall);
      this.updateBullets(ctx, dt);
      this.reportRacer();
      return;
    }

    // --- рычаги ---------------------------------------------------------------
    const d = ctx.input.consumeDelta();
    this.steer = clamp(this.steer + d.dx * TiltRacer.STEER_GAIN, -1, 1);
    // Газ — кнопка пера. Перо на себя (экранный −Y) — тормоз и задний ход;
    // стоит снова нажать газ, тормоз отпускается сам.
    const gas = pen.button;
    this.pedal = gas ? 1 : clamp(Math.min(0, this.pedal) + Math.min(0, d.dy) * TiltRacer.PEDAL_GAIN + Math.max(0, d.dy) * TiltRacer.PEDAL_GAIN, -1, 0);

    const throttle = gas ? 1 : 0;
    const brake = clamp(-this.pedal, 0, 1);
    const inAir = this.air !== null;
    // Ручник теперь не на кнопке: руль до упора на скорости сам срывает зад.
    const sp0 = Math.hypot(this.vx, this.vy);
    const handbrake = !inAir && Math.abs(this.steer) > 0.86 && sp0 > 230;

    // --- ориентация ---------------------------------------------------------
    const fwdSpeed = this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading);
    const wake = inAir || handbrake || !gas ? 0 : this.slipstreamStrength(fwdSpeed);
    this.draft = damp(this.draft, wake, wake > this.draft ? 0.12 : 0.075, dt);
    const draftBoost = wake > 0 ? this.draft : 0;
    // Руль работает только на ходу: стоящая машина не вращается на месте.
    const steerAuth = inAir ? 0 : clamp(Math.abs(fwdSpeed) / 160, 0, 1);
    // На большой скорости руль чуть «тяжелеет» — меньше срывов на прямой.
    const highSpeed = 1 - clamp((Math.abs(fwdSpeed) - 260) / 400, 0, 0.3);
    const steerTarget = this.steer * TiltRacer.STEER * steerAuth * highSpeed * Math.sign(fwdSpeed || 1);
    this.angVel = damp(this.angVel, steerTarget * (handbrake ? 1.25 : 1), handbrake ? 0.05 : 0.09, dt);
    this.heading += this.angVel * dt;

    // --- тяга ----------------------------------------------------------------
    const cs = Math.cos(this.heading), sn = Math.sin(this.heading);
    const turbo = owns(ctx.save, 'race_turbo') ? 1.15 : 1;
    const tires = owns(ctx.save, 'race_tires');
    const nitroBoost = this.nitroT > 0 ? 1.55 : 1;
    if (!inAir) {
      const drive = throttle * TiltRacer.ENGINE * turbo * nitroBoost * (1 + 0.24 * draftBoost) * dt;
      this.vx += cs * drive;
      this.vy += sn * drive;
      if (this.nitroT > 0) {
        this.vx += cs * 140 * dt;
        this.vy += sn * 140 * dt;
      }
    }

    this.braking = false;
    if (brake > 0.02 && !inAir) {
      if (fwdSpeed > TiltRacer.REVERSE_THRESHOLD) {
        // Пока катимся вперёд — это тормоз.
        this.braking = true;
        const sp = Math.hypot(this.vx, this.vy);
        if (sp > 1) {
          const dec = Math.min(sp, brake * TiltRacer.BRAKE * dt);
          this.vx -= (this.vx / sp) * dec;
          this.vy -= (this.vy / sp) * dec;
        }
      } else {
        // Почти встали — тот же наклон включает заднюю передачу.
        this.vx -= cs * brake * TiltRacer.REVERSE * dt;
        this.vy -= sn * brake * TiltRacer.REVERSE * dt;
      }
    }

    // Потолок скорости, отдельный для переднего и заднего хода.
    {
      const sp = Math.hypot(this.vx, this.vy);
      let cap = fwdSpeed < -1 ? TiltRacer.MAX_REVERSE : TiltRacer.MAX_SPEED * (turbo > 1 ? 1.12 : 1);
      if (this.nitroT > 0) cap *= 1.4;
      if (fwdSpeed > 0) cap *= 1 + 0.12 * this.draft;
      if (sp > cap) { this.vx = this.vx / sp * cap; this.vy = this.vy / sp * cap; }
    }

    // --- разложение скорости на продольную и поперечную -----------------------
    let vForward = this.vx * cs + this.vy * sn;
    let vLateral = -this.vx * sn + this.vy * cs;

    const gripSide = handbrake ? TiltRacer.GRIP_SIDE_DRIFT : TiltRacer.GRIP_SIDE * (tires ? 1.3 : 1);
    vForward *= Math.exp(-(TiltRacer.ROLL_DRAG + (handbrake ? 0.5 : 0)) * dt);
    if (!inAir) vLateral *= Math.exp(-gripSide * dt);  // вот здесь и рождается занос

    this.vx = vForward * cs - vLateral * sn;
    this.vy = vForward * sn + vLateral * cs;

    const speed = Math.hypot(this.vx, this.vy);
    this.drift = damp(this.drift, clamp(Math.abs(vLateral) / 150, 0, 1), 0.12, dt);

    this.x += this.vx * dt;
    this.y += this.vy * dt;

    // --- трасса, трава, коллизии ---------------------------------------------
    const progressBefore = this.progress;
    const dist = this.updateNearest();
    const t = this.track[this.nearest];
    this.offTrack = dist > t.width + 6 && !this.air;
    // Далеко в траву уехать нельзя: за обочиной — отбойник.
    // --- сооружения ---------------------------------------------------------
    this.narrow = false;
    for (const f of this.feats) {
      const sgn = this.rel(this.nearest, f.i);
      if (f.kind === 'bridge' || f.kind === 'jump') {
        if (Math.abs(sgn) <= f.len + 5) this.narrow = true;
      }
      if (f.kind === 'jump') {
        // До среза створки колёса на настиле, затем — свободный пролёт.
        if (!this.air && Math.abs(sgn) <= TiltRacer.JUMP_TIP) {
          const prevSgn = sgn - (this.progress - progressBefore);
          const dir = prevSgn > 0 ? -1 : 1;
          if (vForward >= TiltRacer.JUMP_SPEED) {
            this.air = f; this.airT = 0;
            this.airDir = dir;
            audio.pickup(); ctx.input.vibrate(18);
          } else {
            this.startFall(ctx, f, vForward, dir);
            this.reportRacer();
            return;
          }
        } else if (this.air === f) {
          const landing = sgn * this.airDir;
          if (vForward < 140) {
            this.startFall(ctx, f, vForward, this.airDir);
            this.reportRacer();
            return;
          } else if (landing >= f.len || landing < -f.len - 2) {
            this.air = null;
            this.score += 300; ctx.save.coins += 2;
            r.popup(this.x, this.y - 30, tr('ПРЫЖОК +300'), PALETTE.gold, 19);
            r.addShake(9); audio.thud(); ctx.input.vibrate(30);
            r.burst(this.x, this.y, 14, 160, '#b9bcc6', 0.5);
          }
        }
      }
      if (f.kind === 'cross' && this.crossState() === 2 && sgn >= -3 && sgn <= 1 && vForward > 0) {
        // шлагбаум опущен: машина отлетает назад
        const q = this.track[f.i];
        const tx = q.ny, ty = -q.nx;
        this.vx = -tx * 130; this.vy = -ty * 130;
        this.x -= tx * 14; this.y -= ty * 14;
        this.score = Math.max(0, this.score - 150); this.combo = 0;
        r.popup(this.x, this.y - 26, tr('ПЕРЕЕЗД ЗАКРЫТ  −150'), '#ff8a5c', 15);
        r.addShake(9); audio.hit(); ctx.input.vibrate(40);
      }
    }
    if (this.air) this.airT += dt;
    const limit = t.width + (this.narrow ? 4 : TiltRacer.FENCE);
    if (dist > limit) {
      const ox = (this.x - t.x) / dist, oy = (this.y - t.y) / dist;
      this.x = t.x + ox * limit; this.y = t.y + oy * limit;
      const vn = this.vx * ox + this.vy * oy;
      if (vn > 0) {
        this.vx -= ox * vn * 1.4; this.vy -= oy * vn * 1.4;
        this.vx *= 0.75; this.vy *= 0.75;
        if (vn > 90) { r.addShake(5); audio.thud(); ctx.input.vibrate(20); r.burst(this.x, this.y, 8, 140, '#ffffff', 0.3); }
      }
    }
    if (this.driftHold > 0) {
      this.driftHold -= dt;
      if (this.driftHold <= 0) {
        if (this.driftBank >= 30) {
          r.popup(this.x, this.y - 30, tr("ДРИФТ +{0}", { 0: (Math.round(this.driftBank)) }), PALETTE.gold, this.driftBank > 400 ? 22 : 17);
          if (this.driftBank > 400) { audio.win(); ctx.save.coins += 1; }
        }
        this.driftBank = 0;
      }
    }
    if (this.offTrack && this.shieldT <= 0) {
      // Съезд на обочину — резкая потеря скорости, а не мгновенный конец.
      const over = clamp((dist - t.width) / 100, 0.15, 1);
      const k = Math.exp(-(tires ? 1.5 : 2.6) * over * dt);
      this.vx *= k; this.vy *= k;
      this.combo = 0;
      if (speed > 120 && Math.random() < 0.5) {
        r.spawn(this.x - cs * 14, this.y - sn * 14, (Math.random() - 0.5) * 120, (Math.random() - 0.5) * 120,
          0.5, 3.5, '#7a6a48', { additive: false });
      }
    }

    if (inDuel) {
      this.collectPowerups(ctx);
      this.fireCannon(ctx, dt);
    }

    // Едем против хода трассы дольше секунды — подсказываем развернуться.
    if (this.progress < progressBefore && speed > 60) this.wrongWay += dt;
    else if (this.progress > progressBefore) this.wrongWay = 0;

    // следы: кладём, пока машину тащит боком
    if (this.drift > 0.3 && speed > 140) {
      let s = this.skid[this.skidHead];
      if (!s) { s = { x: 0, y: 0, a: 0, w: 0 }; this.skid[this.skidHead] = s; }
      s.x = this.x; s.y = this.y; s.a = this.heading; s.w = this.drift;
      this.skidHead = (this.skidHead + 1) % TiltRacer.MAX_SKID;
      this.skidCount = Math.min(this.skidCount + 1, TiltRacer.MAX_SKID);
    }

    // очки за дрифт: чем быстрее и боком — тем больше
    if (this.drift > 0.35 && speed > 180 && !this.offTrack) {
      const gain = this.drift * speed * dt * 0.1 * (1 + this.combo * 0.1);
      this.score += gain;
      // очки заноса копятся на виду и «банкуются», когда занос кончился
      this.driftBank += gain;
      this.driftHold = 0.45;
      if (Math.random() < 0.7) {
        r.spawn(this.x - cs * 16, this.y - sn * 16,
          -this.vx * 0.12 + (Math.random() - 0.5) * 60,
          -this.vy * 0.12 + (Math.random() - 0.5) * 60,
          0.8, 5, '#b9bcc6', { drag: 1.2, additive: false });
      }
    }

    for (let i = 0; i < this.cones.length; i++) {
      const cone = this.cones[i];
      if (cone.hit) continue;
      if ((cone.x - this.x) ** 2 + (cone.y - this.y) ** 2 < 24 * 24) {
        this.knockCone(ctx, i);
        this.combo = 0;
        this.score = Math.max(0, this.score - 100);
        this.vx *= 0.8; this.vy *= 0.8;
        r.popup(cone.x, cone.y - 20, '−100', '#ff8a5c', 13);
        r.addShake(6);
        audio.hit();
        ctx.input.vibrate(25);
      }
    }

    // --- ворота: строго по порядку --------------------------------------------
    const n = this.track.length;
    const gate = this.gates[this.nextGate];
    const target = (this.lap - 1) * n + gate.i;
    if (this.progress >= target) {
      this.combo++;
      // Чем дальше, тем меньше времени дают ворота: заезд обязан закончиться.
      const bonus = Math.max(0.5, 2.6 - (this.lap - 1) * 0.5);
      this.timeLeft = Math.min(this.timeLeft + bonus, 60);
      const gain = 150 + Math.min(this.combo, 20) * 25;
      this.score += gain;
      ctx.save.coins += 1;
      audio.pickup();
      r.popup(gate.x, gate.y, `+${gain}`, '#7dffb0');
      ctx.input.vibrate(12);
      this.nextGate++;
      if (this.nextGate >= this.gates.length) {
        this.nextGate = 0;
        this.lap++;
        this.score += 1000;
        ctx.save.coins += 5;
        if (!inDuel || duel.isHost) this.advanceConeEpoch(inDuel ? this.lap : this.coneEpoch + 1);
        if (inDuel) this.sendRaceEvent({ kind: 'lap', lap: this.lap });
        r.flash('#7dffb0', 0.22);
        r.popup(this.x, this.y - 40, tr("КРУГ {0}  +1000", { 0: (this.lap) }), '#ffffff', 20);
        audio.win();
      }
    }

    this.updateBullets(ctx, dt);

    // Коллизия со вторым игроком / соперником
    const rival = this.ghost;
    if (rival && this.rivalFinish === null && rival.fallT === null && !rival.air && !this.air) {
      const rivalX = rival.x, rivalY = rival.y;
      const cdx = this.x - rivalX;
      const cdy = this.y - rivalY;
      const cdist = Math.hypot(cdx, cdy);
      const colRadius = 36;
      if (cdist < colRadius && cdist > 0.001) {
        const nx = cdx / cdist;
        const ny = cdy / cdist;
        const pen = colRadius - cdist;
        this.x += nx * pen * 0.6;
        this.y += ny * pen * 0.6;

        if (this.shieldT > 0) {
          this.vx += nx * 220;
          this.vy += ny * 220;
          this.score += 200;
          audio.win();
          ctx.input.vibrate(45);
          r.addShake(9);
          r.burst((this.x + rivalX) / 2, (this.y + rivalY) / 2, 22, 280, '#ffea70', 0.6);
          r.popup(this.x, this.y - 30, tr('ТАРАН! +200'), PALETTE.gold, 20);
        } else {
          const dot = this.vx * nx + this.vy * ny;
          if (dot < 0) {
            this.vx -= 1.5 * dot * nx;
            this.vy -= 1.5 * dot * ny;
          }
          this.vx += nx * 90;
          this.vy += ny * 90;
          audio.hit();
          ctx.input.vibrate(28);
          r.addShake(5);
          r.burst((this.x + rivalX) / 2, (this.y + rivalY) / 2, 10, 160, '#ffcc44', 0.4);
        }
      }
    }

    this.reportRacer();
    this.followCamera(ctx, dt);
  }

  private sendRaceEvent(event: RaceEvent) {
    duel.sendEvent({ ...event, seed: this.roundSeed });
  }

  private reportRacer() {
    if (!this.inDuel) return;
    duel.reportPos(this.x, this.y, this.heading, {
      seed: this.roundSeed,
      speed: Math.round(this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading)),
      air: this.air !== null,
      fallT: this.fall ? Math.round(this.fall.t * 1000) / 1000 : null,
    });
  }

  private updateGhost(dt: number) {
    const o = duel.opp;
    if (!this.inDuel || !o || o.seed !== this.roundSeed || performance.now() - o.at > 550 || !Number.isFinite(o.a)) {
      this.ghost = null;
      return;
    }
    const { x, y, a, speed, air, fallT } = o;
    if (!isFiniteNumber(speed) || typeof air !== 'boolean' ||
        !(fallT === null || (isFiniteNumber(fallT) && fallT >= 0 && fallT < TiltRacer.FALL_DURATION))) {
      this.ghost = null;
      return;
    }
    const g = this.ghost;
    if (!g || (g.fallT !== null && fallT === null) || Math.hypot(g.x - x, g.y - y) > 180) {
      this.ghost = { x, y, a, speed, air, fallT };
      return;
    }
    const k = 1 - Math.pow(2, -dt / 0.06);
    g.x = lerp(g.x, x, k); g.y = lerp(g.y, y, k);
    g.a += angleDiff(g.a, a) * k;
    g.speed = speed; g.air = air; g.fallT = fallT;
  }

  private slipstreamStrength(speed: number) {
    const g = this.ghost;
    if (!g || g.air || g.fallT !== null || this.rivalFinish !== null || this.offTrack || speed < 105 || g.speed < 135) return 0;
    const alignment = Math.cos(angleDiff(this.heading, g.a));
    if (alignment <= 0.82) return 0;
    const tx = Math.cos(g.a), ty = Math.sin(g.a);
    const dx = g.x - this.x, dy = g.y - this.y;
    const behind = dx * tx + dy * ty;
    if (behind <= 42 || behind >= 220) return 0;
    const lane = Math.abs(dx * ty - dy * tx) / (24 + behind * 0.12);
    return clamp((behind - 42) / 36, 0, 1) * clamp((220 - behind) / 55, 0, 1)
      * Math.max(0, 1 - lane) * ((alignment - 0.82) / 0.18);
  }

  private advanceConeEpoch(epoch: number) {
    if (epoch <= this.coneEpoch) return;
    this.coneEpoch = epoch;
    for (const cone of this.cones) cone.hit = false;
  }

  private updateSharedField(dt: number) {
    // Только ведущий возвращает бонусы на трассу. Чётная ревизия — доступен, нечётная — забран.
    for (const p of this.powerups) {
      if (p.rev % 2 === 0) continue;
      p.respawnT -= dt;
      if (p.respawnT <= 0) p.rev++;
    }
    this.worldSendIn -= dt;
    if (this.worldSendIn > 0) return;
    this.worldSendIn = 0.2;
    let cones = '';
    for (const cone of this.cones) cones += cone.hit ? '1' : '0';
    duel.sendState({ seed: this.roundSeed, epoch: this.coneEpoch, cones, powerups: this.powerups.map(p => p.rev) }, 150);
  }

  private applySharedField(m: Record<string, unknown>) {
    const { epoch, cones, powerups } = m;
    if (duel.isHost || !isCount(epoch) || epoch < 1 || typeof cones !== 'string' ||
        cones.length !== this.cones.length || /[^01]/.test(cones) ||
        !Array.isArray(powerups) || powerups.length !== this.powerups.length) return;
    // Запоздавший снимок не отменяет подтверждённый подбор или сбитый конус.
    const versions: unknown[] = powerups;
    for (let i = 0; i < versions.length; i++) {
      const rev = versions[i], p = this.powerups[i];
      if (isCount(rev) && rev > p.rev) p.rev = rev;
    }
    if (epoch >= this.coneEpoch) {
      this.advanceConeEpoch(epoch);
      for (let i = 0; i < cones.length; i++) {
        if (cones[i] === '1') this.cones[i].hit = true;
      }
      this.rivalLap = Math.max(this.rivalLap, epoch);
    }
  }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    if (!ctx || !this.inDuel || m.game !== this.name || m.seed !== this.roundSeed) return;
    if (m.t === 'state') { this.applySharedField(m); return; }
    if (m.t !== 'evt') return;

    switch (m.kind) {
      case 'bulletFired': {
        const { id, bx, by, bvx, bvy } = m;
        if (this.finished || !isCount(id) || id === 0 || !isFiniteNumber(bx) || !isFiniteNumber(by) ||
            !isFiniteNumber(bvx) || !isFiniteNumber(bvy) || this.rivalShots.has(id)) return;
        this.rivalShots.set(id, 'fired');
        this.bullets.push({ x: bx, y: by, vx: bvx, vy: bvy, life: 1.6, owner: 'rival', id });
        return;
      }
      case 'hitRival': {
        const { id } = m;
        if (this.finished || !isCount(id) || id === 0 || !this.spendRivalShot(id) || this.fall) return;
        this.angVel += Math.random() < 0.5 ? 8 : -8;
        this.vx *= 0.45; this.vy *= 0.45;
        ctx.r.popup(this.x, this.y - 30, tr('💥 ВАС ПОДБИЛИ!'), '#ff3344', 22);
        ctx.r.addShake(12); ctx.audio.explode(); ctx.input.vibrate(60);
        ctx.r.burst(this.x, this.y, 22, 260, '#ff4422', 0.6);
        return;
      }
      case 'coneHit': {
        const { i, epoch, bullet } = m;
        if (!isCount(i) || i >= this.cones.length || !isCount(epoch) || epoch < this.coneEpoch ||
            (duel.isHost && epoch !== this.coneEpoch) || (bullet !== undefined && (!isCount(bullet) || bullet === 0))) return;
        if (isCount(bullet)) this.spendRivalShot(bullet);
        this.advanceConeEpoch(epoch);
        const cone = this.cones[i];
        if (!cone.hit) {
          cone.hit = true;
          ctx.r.burst(cone.x, cone.y, 12, 180, '#ff8a3c', 0.4);
        }
        return;
      }
      case 'powerupClaim': {
        const { i, rev } = m;
        if (!duel.isHost || !isCount(i) || i >= this.powerups.length || !isCount(rev) || rev % 2 !== 0) return;
        if (this.powerups[i].rev === rev) this.takePowerup(ctx, i, true);
        return;
      }
      case 'powerupTaken': {
        const { i, rev, guest } = m;
        if (duel.isHost || !isCount(i) || i >= this.powerups.length || !isCount(rev) || rev % 2 !== 1 || typeof guest !== 'boolean') return;
        const p = this.powerups[i];
        if (rev < p.rev) return;
        p.rev = rev;
        if (guest && rev > p.awarded) {
          p.awarded = rev;
          if (!this.finished) this.applyPowerup(ctx, p);
        }
        return;
      }
      case 'lap':
        if (!isCount(m.lap) || m.lap <= this.rivalLap || this.rivalFinish !== null) return;
        this.rivalLap = m.lap;
        if (!duel.isHost) this.advanceConeEpoch(m.lap);
        return;
      case 'finish':
        if (!isCount(m.lap) || m.lap < this.rivalLap || !isCount(m.score) || this.rivalFinish !== null) return;
        this.rivalLap = m.lap;
        this.rivalFinish = m.score;
        if (!duel.isHost) this.advanceConeEpoch(m.lap);
        return;
    }
  };

  private collectPowerups(ctx: SceneContext) {
    for (let i = 0; i < this.powerups.length; i++) {
      const p = this.powerups[i];
      if (p.rev % 2 !== 0) continue;
      if ((this.x - p.x) ** 2 + (this.y - p.y) ** 2 >= 34 * 34) {
        p.requested = -1;
      } else if (duel.isHost) {
        this.takePowerup(ctx, i, false);
      } else if (p.requested !== p.rev) {
        p.requested = p.rev;
        this.sendRaceEvent({ kind: 'powerupClaim', i, rev: p.rev });
      }
    }
  }

  private takePowerup(ctx: SceneContext, i: number, guest: boolean) {
    const p = this.powerups[i];
    p.rev++;
    p.respawnT = 11;
    this.sendRaceEvent({ kind: 'powerupTaken', i, rev: p.rev, guest });
    if (!guest) this.applyPowerup(ctx, p);
  }

  private applyPowerup(ctx: SceneContext, p: RacerPowerup) {
    const { r, audio } = ctx;
    audio.pickup(); ctx.input.vibrate(22);
    if (p.kind === 'nitro') {
      this.nitroT = 4.8;
      r.burst(p.x, p.y, 18, 220, '#4ae8ff', 0.6);
      r.popup(this.x, this.y - 32, tr('⚡ НИТРО-УСКОРЕНИЕ!'), '#4ae8ff', 20);
    } else if (p.kind === 'shield') {
      this.shieldT = 6;
      r.burst(p.x, p.y, 18, 220, '#ffcc00', 0.6);
      r.popup(this.x, this.y - 32, tr('🛡️ СИЛОВОЙ ТАРАН!'), '#ffcc00', 20);
    } else {
      this.cannonShots = 5;
      this.cannonCd = 0;
      r.burst(p.x, p.y, 22, 260, '#ff3344', 0.6);
      r.popup(this.x, this.y - 32, tr('💥 БОЕВАЯ ПУШКА (x5)!'), '#ff3344', 20);
    }
  }

  private fireCannon(ctx: SceneContext, dt: number) {
    if (this.cannonShots <= 0) return;
    this.cannonCd -= dt;
    if (this.cannonCd > 0) return;
    this.cannonShots--;
    this.cannonCd = 0.5;
    const cs = Math.cos(this.heading), sn = Math.sin(this.heading);
    const bx = this.x + cs * 28, by = this.y + sn * 28;
    const bvx = cs * 840 + this.vx * 0.35, bvy = sn * 840 + this.vy * 0.35;
    const id = ++this.bulletId;
    this.bullets.push({ x: bx, y: by, vx: bvx, vy: bvy, life: 1.6, owner: 'player', id });
    this.sendRaceEvent({ kind: 'bulletFired', id, bx: Math.round(bx), by: Math.round(by), bvx: Math.round(bvx), bvy: Math.round(bvy) });
    ctx.audio.hit(); ctx.input.vibrate(22);
    ctx.r.burst(bx, by, 10, 160, '#ffaa33', 0.25);
  }

  private spendRivalShot(id: number) {
    if (this.rivalShots.get(id) === 'spent') return false;
    this.rivalShots.set(id, 'spent');
    for (const b of this.bullets) {
      if (b.owner === 'rival' && b.id === id) { b.life = 0; break; }
    }
    return true;
  }

  private knockCone(ctx: SceneContext, i: number, bullet?: number) {
    const cone = this.cones[i];
    cone.hit = true;
    ctx.r.burst(cone.x, cone.y, bullet === undefined ? 12 : 14, 180, '#ff8a3c', bullet === undefined ? 0.5 : 0.4);
    if (this.inDuel) this.sendRaceEvent({ kind: 'coneHit', i, epoch: this.coneEpoch, bullet });
  }

  private updateBullets(ctx: SceneContext, dt: number) {
    const { r, audio } = ctx;
    const rival = this.ghost;
    let live = 0;
    for (const b of this.bullets) {
      b.life -= dt;
      if (b.life <= 0) continue;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      if (Math.random() < 0.45) r.spawn(b.x, b.y, -b.vx * 0.08, -b.vy * 0.08, 0.22, 3.5, '#ffaa33');

      // Соперник рисует снаряд, но попадание считает только стрелявший игрок.
      if (b.owner === 'player') {
        if (rival && this.rivalFinish === null && rival.fallT === null && (b.x - rival.x) ** 2 + (b.y - rival.y) ** 2 < 36 * 36) {
          this.score += 300;
          this.sendRaceEvent({ kind: 'hitRival', id: b.id });
          audio.explode(); ctx.input.vibrate(45); r.addShake(8);
          r.burst(b.x, b.y, 24, 300, '#ff3322', 0.6);
          r.popup(rival.x, rival.y - 26, tr('СБИТ! +300'), '#ff3344', 20);
          continue;
        }
        for (let i = 0; i < this.cones.length; i++) {
          const cone = this.cones[i];
          if (cone.hit || (b.x - cone.x) ** 2 + (b.y - cone.y) ** 2 >= 26 * 26) continue;
          this.knockCone(ctx, i, b.id);
          audio.hit();
          b.life = 0;
          break;
        }
      }
      if (b.life > 0) this.bullets[live++] = b;
    }
    this.bullets.length = live;
  }

  private drawRiver(ctx: SceneContext, R: number) {
    const { r } = ctx;
    const g = r.ctx, river = this.riverPts;
    // Диагональ окна, запас на тряску и ширину берега: торцы остаются вне кадра.
    const reach = R * 0.5 + 110;
    let first = river.length, last = -1;
    for (let i = 0; i < river.length; i++) {
      const p = river[i];
      const limit = reach + p.w + 26;
      if (Math.abs(p.x - r.camX) > limit || Math.abs(p.y - r.camY) > limit) continue;
      first = Math.min(first, i); last = i;
    }
    if (last < first) return;
    first = Math.max(0, first - 1);
    last = Math.min(river.length - 1, last + 1);

    // Один замкнутый контур на слой: общий левый берег туда, правый обратно.
    for (const [scale, extra, color] of RIVER_LAYERS) {
      g.fillStyle = color;
      g.beginPath();
      for (let i = first; i <= last; i++) {
        const p = river[i], w = p.w * scale + extra;
        const x = p.x + p.nx * w, y = p.y + p.ny * w;
        if (i === first) g.moveTo(x, y); else g.lineTo(x, y);
      }
      for (let i = last; i >= first; i--) {
        const p = river[i], w = p.w * scale + extra;
        g.lineTo(p.x - p.nx * w, p.y - p.ny * w);
      }
      g.closePath();
      g.fill();
    }

    // Блики плывут по длине русла, а не по индексам или границе отсечения.
    g.save();
    g.strokeStyle = 'rgba(175, 230, 255, 0.32)';
    g.lineWidth = 2.2;
    g.lineCap = 'round';
    g.beginPath();
    const spacing = 132;
    const begin = river[first].s, end = river[last].s;
    for (let lane = -2; lane <= 2; lane++) {
      const center = 2 - Math.abs(lane);
      const phase = (this.t * (50 + center * 9) + (lane + 2) * 31) % spacing;
      const len = 34 + center * 9;
      let i = first;
      for (let s = Math.ceil((begin - phase) / spacing) * spacing + phase; s + len <= end; s += spacing) {
        let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
        for (let j = 0; j <= 3; j++) {
          const d = s + len * j / 3;
          while (i < last - 1 && river[i + 1].s < d) i++;
          const a = river[i], b = river[i + 1];
          const u = (d - a.s) / (b.s - a.s);
          const ripple = lane * 0.39 + Math.sin(d * 0.018 - this.t * 1.2 + lane) * 0.09;
          const x = lerp(a.x + a.nx * a.w * ripple, b.x + b.nx * b.w * ripple, u);
          const y = lerp(a.y + a.ny * a.w * ripple, b.y + b.ny * b.w * ripple, u);
          if (j === 0) g.moveTo(x, y);
          else if (j === 1) { x1 = x; y1 = y; }
          else if (j === 2) { x2 = x; y2 = y; }
          else g.bezierCurveTo(x1, y1, x2, y2, x, y);
        }
      }
    }
    g.stroke();
    g.restore();
  }

  private drawSplash(g: CanvasRenderingContext2D) {
    const splash = this.splash;
    if (!splash) return;
    g.save();
    g.strokeStyle = '#dbf9ff';
    for (let i = 0; i < 3; i++) {
      const u = (this.t - splash.t - i * 0.075) / 0.62;
      if (u < 0 || u >= 1) continue;
      const radius = 7 + (66 - i * 10) * (1 - (1 - u) ** 2);
      g.globalAlpha = (1 - u) ** 2 * (0.9 - i * 0.15);
      g.lineWidth = lerp(3.5, 1, u);
      g.beginPath();
      g.ellipse(splash.x, splash.y, radius, radius * 0.72, splash.heading, 0, TAU);
      g.stroke();
    }
    g.restore();
  }

  private applyPlungePose(g: CanvasRenderingContext2D, t: number) {
    const tip = Math.min(1, t / TiltRacer.FALL_IMPACT);
    const pitch = tip * tip;
    const sink = smoothstep(clamp((t - TiltRacer.FALL_IMPACT) / (TiltRacer.FALL_DURATION - TiltRacer.FALL_IMPACT), 0, 1));
    const scale = (1.35 + Math.sin(tip * Math.PI) * 0.16 - pitch * 0.36) * (1 - sink * 0.76);
    // В виде сверху клевок носом читается как укорочение кузова вдоль его оси.
    g.translate(8 * pitch * (1 - sink), 0);
    g.scale(scale * (1 - pitch * 0.51), scale);
    g.globalAlpha *= (1 - sink) ** 2;
  }

  /** Шлейф рисуется в локальных координатах машины соперника. */
  private drawSlipstream(g: CanvasRenderingContext2D, speed: number) {
    g.save();
    g.strokeStyle = PALETTE.seaGlass;
    g.lineCap = 'round';
    g.lineWidth = 1.5 + this.draft;
    const age = this.t * (85 + speed * 0.3);
    for (let i = 0; i < 6; i++) {
      const u = ((age + i * 31) % 186) / 186;
      const x = 30 + u * 186, y = 11 + u * 31;
      const tail = Math.min(220, x + 18 + 10 * this.draft);
      g.globalAlpha = Math.sin(u * Math.PI) * (0.2 + 0.52 * this.draft);
      g.beginPath();
      g.moveTo(-x, y);
      g.quadraticCurveTo(-(x + tail) / 2, y + 1, -tail, y + 5);
      g.moveTo(-x, -y);
      g.quadraticCurveTo(-(x + tail) / 2, -y - 1, -tail, -y - 5);
      g.stroke();
    }
    g.restore();
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.clear('#0e231e');

    r.camZoom = this.finished ? damp(r.camZoom, 0.5, 0.5, 1 / 60) : 0.8;
    r.camRot = this.prevCamRot + angleDiff(this.prevCamRot, this.camRot) * alpha;
    r.camX = lerp(this.prevCamX, this.camX, alpha);
    r.camY = lerp(this.prevCamY, this.camY, alpha);

    r.camera();

    // Печатная картографическая основа: сетка координат + фактура поля
    const R = Math.hypot(w, h) / r.camZoom;
    {
      const GRID = 220;
      const gx0 = Math.floor((r.camX - R) / GRID) * GRID, gx1 = Math.ceil((r.camX + R) / GRID) * GRID;
      const gy0 = Math.floor((r.camY - R) / GRID) * GRID, gy1 = Math.ceil((r.camY + R) / GRID) * GRID;
      g.strokeStyle = 'rgba(160, 242, 219, 0.045)';
      g.lineWidth = 1;
      g.beginPath();
      for (let gx = gx0; gx <= gx1; gx += GRID) { g.moveTo(gx, gy0); g.lineTo(gx, gy1); }
      for (let gy = gy0; gy <= gy1; gy += GRID) { g.moveTo(gx0, gy); g.lineTo(gx1, gy); }
      g.stroke();

      const CELL = 110;
      const x0 = Math.floor((r.camX - R) / CELL), x1 = Math.ceil((r.camX + R) / CELL);
      const y0 = Math.floor((r.camY - R) / CELL), y1 = Math.ceil((r.camY + R) / CELL);
      for (const [mod, color] of [[0, '#0a1a16'], [1, '#142f28']] as const) {
        g.fillStyle = color;
        g.beginPath();
        for (let cx = x0; cx <= x1; cx++) {
          for (let cy = y0; cy <= y1; cy++) {
            const hsh = ((cx * 73856093) ^ (cy * 19349663)) >>> 0;
            if ((hsh & 1) !== mod) continue;
            const px = cx * CELL + (hsh % 70), py = cy * CELL + ((hsh >> 8) % 70);
            g.rect(px, py, 16 + (hsh >> 4) % 22, 7 + (hsh >> 12) % 8);
          }
        }
        g.fill();
      }
    }

    this.drawRiver(ctx, R);
    this.drawSplash(g);

    // 2. ЖЕЛЕЗНОДОРОЖНАЯ ВЕТКА ЧЕРЕЗ ВСЮ КАРТУ
    if (this.railPts.length > 1) {
      for (let k = 0; k < this.railPts.length - 1; k++) {
        const p0 = this.railPts[k], p1 = this.railPts[k + 1];
        const midX = (p0.x + p1.x) * 0.5, midY = (p0.y + p1.y) * 0.5;
        if (Math.abs(midX - r.camX) > R + 220 || Math.abs(midY - r.camY) > R + 220) continue;

        const vx = p1.x - p0.x, vy = p1.y - p0.y;
        const vlen = Math.hypot(vx, vy) || 1;
        const ux = vx / vlen, uy = vy / vlen;
        const nx = -uy, ny = ux;

        // Балластная гравийная призма
        g.fillStyle = '#2d251e';
        g.beginPath();
        g.moveTo(p0.x + nx * 26, p0.y + ny * 26);
        g.lineTo(p1.x + nx * 26, p1.y + ny * 26);
        g.lineTo(p1.x - nx * 26, p1.y - ny * 26);
        g.lineTo(p0.x - nx * 26, p0.y - ny * 26);
        g.closePath();
        g.fill();

        g.fillStyle = '#443c32';
        g.beginPath();
        g.moveTo(p0.x + nx * 20, p0.y + ny * 20);
        g.lineTo(p1.x + nx * 20, p1.y + ny * 20);
        g.lineTo(p1.x - nx * 20, p1.y - ny * 20);
        g.lineTo(p0.x - nx * 20, p0.y - ny * 20);
        g.closePath();
        g.fill();

        // Деревянная шпала
        g.fillStyle = '#1e1813';
        g.beginPath();
        g.moveTo(midX + nx * 18 - ux * 2.8, midY + ny * 18 - uy * 2.8);
        g.lineTo(midX - nx * 18 - ux * 2.8, midY - ny * 18 - uy * 2.8);
        g.lineTo(midX - nx * 18 + ux * 2.8, midY - ny * 18 + uy * 2.8);
        g.lineTo(midX + nx * 18 + ux * 2.8, midY + ny * 18 + uy * 2.8);
        g.closePath();
        g.fill();

        // Стальные рельсы
        for (const ro of [-9, 9]) {
          g.strokeStyle = '#5a6270';
          g.lineWidth = 4;
          g.beginPath();
          g.moveTo(p0.x + nx * ro, p0.y + ny * ro);
          g.lineTo(p1.x + nx * ro, p1.y + ny * ro);
          g.stroke();

          g.strokeStyle = '#f0f3fa';
          g.lineWidth = 1.8;
          g.beginPath();
          g.moveTo(p0.x + nx * ro, p0.y + ny * ro);
          g.lineTo(p1.x + nx * ro, p1.y + ny * ro);
          g.stroke();
        }
      }
    }

    // 3. ЗАСТРОЙКА И ДЕКОРАЦИИ ПО ЗОНАМ
    for (const d of this.decor) {
      if (Math.abs(d.x - r.camX) > R + 70 || Math.abs(d.y - r.camY) > R + 70) continue;
      if (d.kind === 0) {
        // Лиственное дерево (дуб / берёза)
        r.circle(d.x + 5 * d.s, d.y + 6 * d.s, 22 * d.s, 'rgba(0,0,0,0.28)');
        r.circle(d.x, d.y, 23 * d.s, '#1a4e25');
        r.circle(d.x - 4 * d.s, d.y - 4 * d.s, 16 * d.s, '#267336');
        r.circle(d.x - 7 * d.s, d.y - 6 * d.s, 9 * d.s, '#3ea352');
      } else if (d.kind === 4) {
        // Пушистая сосна (4 яруса хвои)
        r.circle(d.x + 4, d.y + 5, 20 * d.s, 'rgba(0,0,0,0.25)');
        g.save(); g.translate(d.x, d.y);
        const sr = d.s;
        r.circle(0, 0, 22 * sr, '#0d381c');
        r.circle(0, -6 * sr, 16 * sr, '#144e27');
        r.circle(0, -12 * sr, 11 * sr, '#226b38');
        r.circle(-3 * sr, -15 * sr, 5 * sr, '#398b52');
        g.restore();
      } else if (d.kind === 5) {
        // Главная гоночная трибуна со зрителями
        const tw = 48 * d.s, th = 24 * d.s;
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        r.roundRect(-tw, -th, tw * 2, th * 2, 4, 'rgba(0,0,0,0.3)');
        r.roundRect(-tw + 4, -th + 3, tw * 2 - 8, th * 2 - 6, 3, '#2a3142');
        g.fillStyle = '#d63031'; g.fillRect(-tw + 2, -th + 1, tw * 2 - 4, 4);
        for (let row = -1; row <= 1; row++) {
          g.fillStyle = '#4f5b72';
          g.fillRect(-tw + 8, row * 6 - 2, tw * 2 - 16, 3.5);
          for (let sit = -tw + 12; sit < tw - 12; sit += 7) {
            const hsh = Math.abs(Math.sin(sit * 17 + row * 11));
            g.fillStyle = ['#e74c3c', '#3498db', '#f1c40f', '#2ecc71', '#ecf0f1', '#e67e22'][Math.floor(hsh * 6)];
            g.beginPath(); g.arc(sit, row * 6 - 3, 2.2, 0, TAU); g.fill();
          }
        }
        g.fillStyle = '#e74c3c';
        g.beginPath(); g.moveTo(-tw + 6, -th); g.lineTo(-tw + 16, -th - 6); g.lineTo(-tw + 6, -th - 11); g.fill();
        g.fillStyle = '#3498db';
        g.beginPath(); g.moveTo(tw - 6, -th); g.lineTo(tw - 16, -th - 6); g.lineTo(tw - 6, -th - 11); g.fill();
        g.restore();
      } else if (d.kind === 6) {
        // Связки гоночных шин (бело-красные)
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        for (let ti = -2; ti <= 2; ti++) {
          const col = Math.abs(ti) % 2 === 0 ? '#ffffff' : '#d93829';
          r.circle(ti * 9 * d.s, 0, 6.5 * d.s, '#14161a');
          r.circle(ti * 9 * d.s, 0, 5.2 * d.s, col);
          r.circle(ti * 9 * d.s, 0, 2.4 * d.s, '#14161a');
        }
        g.restore();
      } else if (d.kind === 7) {
        // Щит дистанции (150m / 100m / 50m)
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        r.roundRect(-16 * d.s, -10 * d.s, 32 * d.s, 20 * d.s, 2, 'rgba(0,0,0,0.3)');
        r.roundRect(-16 * d.s, -10 * d.s, 32 * d.s, 20 * d.s, 2, '#ffffff');
        r.roundRect(-15 * d.s, -9 * d.s, 30 * d.s, 18 * d.s, 2, '#182030');
        r.text(d.text || '100m', 0, 3 * d.s, 9 * d.s, '#ffffff', 'center', 800);
        g.restore();
      } else if (d.kind === 8) {
        // Мачта освещения
        g.save(); g.translate(d.x, d.y);
        r.circle(0, 0, 6 * d.s, '#4a5366');
        r.circle(0, 0, 2.5 * d.s, '#eef2fa');
        r.glow(0, 0, 26 * d.s, '#ffffff', 0.25);
        g.restore();
      } else if (d.kind === 9) {
        // Боксы команд в паддоке
        const gw = 40 * d.s, gh = 26 * d.s;
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        r.roundRect(-gw, -gh, gw * 2, gh * 2, 4, 'rgba(0,0,0,0.35)');
        r.roundRect(-gw, -gh, gw * 2, gh * 2, 3, '#2d3436');
        r.roundRect(-gw + 5, -gh + 4, gw - 8, gh * 2 - 8, 2, '#1e272e');
        r.roundRect(3, -gh + 4, gw - 8, gh * 2 - 8, 2, '#1e272e');
        g.fillStyle = 'rgba(255,255,255,0.12)';
        for (let rY = -gh + 7; rY < gh - 5; rY += 5) {
          g.fillRect(-gw + 6, rY, gw - 10, 1.8);
          g.fillRect(4, rY, gw - 10, 1.8);
        }
        g.fillStyle = '#0984e3'; g.fillRect(-gw + 4, -gh + 1, gw * 2 - 8, 3.5);
        g.restore();
      } else if (d.kind === 10) {
        // Судейский пост безопасности
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        r.roundRect(-12 * d.s, -12 * d.s, 24 * d.s, 24 * d.s, 3, '#e17055');
        r.roundRect(-9 * d.s, -9 * d.s, 18 * d.s, 18 * d.s, 2, '#dfe6e9');
        r.circle(0, 0, 3.5 * d.s, '#ff7675');
        g.fillStyle = '#00b894';
        g.fillRect(4 * d.s, -7 * d.s, 8 * d.s, 5 * d.s);
        g.restore();
      } else if (d.kind === 11) {
        // Стартовая арка над трассой
        const aw = 54 * d.s, ah = 10 * d.s;
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        g.fillStyle = '#2d3436'; g.fillRect(-aw, -ah, aw * 2, ah * 2);
        g.strokeStyle = '#636e72'; g.lineWidth = 1.5;
        g.strokeRect(-aw, -ah, aw * 2, ah * 2);
        for (let light = -3; light <= 3; light++) {
          r.circle(light * 12 * d.s, 0, 3 * d.s, '#ff3838');
          r.glow(light * 12 * d.s, 0, 10 * d.s, '#ff3838', 0.6);
        }
        g.restore();
      } else if (d.kind === 12) {
        // Замшелый лесной валун
        r.circle(d.x + 3, d.y + 3, 10 * d.s, 'rgba(0,0,0,0.22)');
        r.circle(d.x, d.y, 10 * d.s, '#576574');
        r.circle(d.x - 2 * d.s, d.y - 2 * d.s, 6 * d.s, '#558b2f');
      } else if (d.kind === 13) {
        // Лесной кустарник с цветами
        r.circle(d.x, d.y, 11 * d.s, '#2e7d32');
        r.circle(d.x - 3 * d.s, d.y - 2 * d.s, 7 * d.s, '#43a047');
        r.circle(d.x - 4 * d.s, d.y + 2 * d.s, 1.8 * d.s, '#fff9c4');
        r.circle(d.x + 3 * d.s, d.y - 3 * d.s, 1.8 * d.s, '#ffffff');
      } else if (d.kind === 14) {
        // Будка дежурного по переезду
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        r.roundRect(-16 * d.s, -14 * d.s, 32 * d.s, 28 * d.s, 3, '#c0392b');
        r.roundRect(-12 * d.s, -10 * d.s, 24 * d.s, 20 * d.s, 2, '#34495e');
        g.fillStyle = '#f1c40f'; g.fillRect(-8 * d.s, -6 * d.s, 16 * d.s, 12 * d.s);
        g.strokeStyle = '#bdc3c7'; g.lineWidth = 1.5;
        g.beginPath(); g.moveTo(0, -14 * d.s); g.lineTo(0, -24 * d.s); g.stroke();
        g.restore();
      } else if (d.kind === 15) {
        // Склад шпал и рельсов
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        r.roundRect(-22 * d.s, -14 * d.s, 44 * d.s, 28 * d.s, 3, '#2c3e50');
        for (let sY = -10; sY <= 10; sY += 5) {
          g.fillStyle = '#4a3319'; g.fillRect(-18 * d.s, sY * d.s, 36 * d.s, 3.5 * d.s);
        }
        g.fillStyle = '#bdc3c7'; g.fillRect(-16 * d.s, 12 * d.s, 32 * d.s, 2 * d.s);
        g.restore();
      } else if (d.kind === 16) {
        // Штакетник деревни
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        g.fillStyle = '#ecf0f1';
        for (let pX = -18; pX <= 18; pX += 6) {
          g.fillRect(pX * d.s, -4 * d.s, 2.5 * d.s, 8 * d.s);
        }
        g.fillStyle = '#bdc3c7';
        g.fillRect(-20 * d.s, -1 * d.s, 40 * d.s, 2 * d.s);
        g.restore();
      } else if (d.kind === 17) {
        // Причал с катером
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        g.fillStyle = '#795548'; g.fillRect(-12 * d.s, -22 * d.s, 24 * d.s, 44 * d.s);
        g.fillStyle = '#4e342e';
        for (let plank = -20; plank <= 20; plank += 6) {
          g.fillRect(-12 * d.s, plank * d.s, 24 * d.s, 1.2 * d.s);
        }
        r.roundRect(16 * d.s, -14 * d.s, 14 * d.s, 28 * d.s, 5, '#0984e3');
        r.roundRect(18 * d.s, -10 * d.s, 10 * d.s, 14 * d.s, 3, '#ffffff');
        g.restore();
      } else {
        // Дома деревни (1..3)
        const hw = 34 * d.s, hh = 24 * d.s;
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        g.fillStyle = 'rgba(0,0,0,0.32)'; g.fillRect(-hw + 6, -hh + 8, hw * 2, hh * 2);
        const wallCols = ['#e0d7c5', '#8a5d3b', '#5a6270'];
        g.fillStyle = wallCols[d.kind - 1]; g.fillRect(-hw, -hh, hw * 2, hh * 2);
        const roofCols = ['#c0392b', '#4a2f13', '#2c3e50'];
        g.fillStyle = roofCols[d.kind - 1]; g.fillRect(-hw, -hh, hw * 2, hh * 1.05);
        g.fillStyle = 'rgba(255,255,255,0.35)'; g.fillRect(-hw, -hh, hw * 2, 2.5);
        g.fillStyle = 'rgba(0,0,0,0.22)'; g.fillRect(-hw, 0, hw * 2, hh);
        g.fillStyle = '#f1c40f';
        g.fillRect(-hw + 7, -hh + 6, 8 * d.s, 7 * d.s);
        g.fillRect(hw - 15 * d.s, -hh + 6, 8 * d.s, 7 * d.s);
        g.fillStyle = '#833420'; g.fillRect(hw * 0.45, -hh - 6 * d.s, 7 * d.s, 8 * d.s);
        r.circle(hw * 0.45 + 3, -hh - 10 * d.s, 4 * d.s, 'rgba(255,255,255,0.45)');
        r.circle(hw * 0.45 + 5, -hh - 16 * d.s, 6 * d.s, 'rgba(255,255,255,0.28)');
        g.restore();
      }
    }

    // Трасса рисуется только там, где её видно. Раньше каждый кадр
    // обводились пунктиром замкнутые контуры всего круга (900 точек,
    // несколько тысяч пикселей) — на телефоне это растягивало кадр на
    // секунды, и игра «висла» сразу после запуска.
    const n = this.track.length;
    const runs = this.runs;
    runs.length = 0;
    {
      const jumpFeat = this.feats.find(f => f.kind === 'jump');
      const vis = (i: number) => {
        // Под разведённым мостом полотна дороги нет — там течёт река!
        if (jumpFeat && Math.abs(this.rel(i, jumpFeat.i)) < jumpFeat.len) return false;
        const t = this.track[i];
        return Math.abs(t.x - r.camX) < R + 220 && Math.abs(t.y - r.camY) < R + 220;
      };
      let start = 0;
      while (start < n && vis(start)) start++;
      if (start >= n) {
        if (jumpFeat) {
          const cutA = ((jumpFeat.i + jumpFeat.len) % n + n) % n;
          const cutB = ((jumpFeat.i - jumpFeat.len) % n + n) % n;
          runs.push(cutA, cutB < cutA ? cutB + n : cutB);
        } else {
          runs.push(0, n);
        }
      } else {
        let a = -1;
        for (let k = 1; k <= n; k++) {
          const i = (start + k) % n;
          if (vis(i)) { if (a < 0) a = start + k; }
          else if (a >= 0) { runs.push(a, start + k - 1); a = -1; }
        }
        if (a >= 0) { runs.push(a, start + n); a = -1; }
      }
    }
    const edge = (i: number, side: number, extra: number) => {
      const t = this.track[((i % n) + n) % n];
      g.lineTo(t.x + t.nx * (t.width + extra) * side, t.y + t.ny * (t.width + extra) * side);
    };
    g.lineJoin = 'round';
    for (let q = 0; q < runs.length; q += 2) {
      const a = runs[q], b = runs[q + 1];
      // Отбойник Armco за зоной вылета
      g.strokeStyle = '#0b151c'; g.lineWidth = 7;
      for (const side of [1, -1]) {
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, side, TiltRacer.FENCE + 14);
        g.stroke();
      }
      g.strokeStyle = '#d4dde6'; g.lineWidth = 3.2;
      for (const side of [1, -1]) {
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, side, TiltRacer.FENCE + 14);
        g.stroke();
      }

      // Зона вылета (гравийно-асфальтовая обочина) и полотно трассы
      for (const [extra, color] of [[22, '#2a333b'], [0, '#1c222b']] as const) {
        g.fillStyle = color;
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, 1, extra);
        for (let i = b; i >= a; i--) edge(i, -1, extra);
        g.closePath();
        g.fill();
      }

      // Накатанная траектория (racing groove) по центру полотна
      g.strokeStyle = 'rgba(18, 22, 29, 0.65)';
      g.lineWidth = this.preset.width * 0.85;
      g.lineCap = 'round';
      g.beginPath();
      for (let i = a; i <= b; i++) {
        const t0 = this.track[((i % n) + n) % n];
        i === a ? g.moveTo(t0.x, t0.y) : g.lineTo(t0.x, t0.y);
      }
      g.stroke();
      g.lineCap = 'butt';

      // Поребрик (красно-белые блоки) + чёткая белая линия границы трассы
      g.strokeStyle = PALETTE.vellum;
      g.lineWidth = 11;
      for (const side of [1, -1]) {
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, side, 0);
        g.stroke();
      }
      g.strokeStyle = '#e84d3d';
      g.beginPath();
      for (let i = a; i < b; i++) {
        if (Math.floor((((i % n) + n) % n) / 3) % 2) continue;
        for (const side of [1, -1]) {
          const t0 = this.track[((i % n) + n) % n], t1 = this.track[(i + 1) % n];
          g.moveTo(t0.x + t0.nx * t0.width * side, t0.y + t0.ny * t0.width * side);
          g.lineTo(t1.x + t1.nx * t1.width * side, t1.y + t1.ny * t1.width * side);
        }
      }
      g.stroke();
      g.strokeStyle = 'rgba(235, 242, 234, 0.55)';
      g.lineWidth = 2;
      for (const side of [1, -1]) {
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, side, -6);
        g.stroke();
      }

      // Осевая разметка и направленные шевроны движения
      g.strokeStyle = 'rgba(235, 242, 234, 0.34)';
      g.lineWidth = 3;
      g.beginPath();
      for (let i = a; i < b; i++) {
        if (Math.floor((((i % n) + n) % n) / 3) % 2) continue;
        const t0 = this.track[((i % n) + n) % n], t1 = this.track[(i + 1) % n];
        g.moveTo(t0.x, t0.y); g.lineTo(t1.x, t1.y);
      }
      g.stroke();

      g.strokeStyle = 'rgba(160, 242, 219, 0.25)';
      g.lineWidth = 2.5;
      g.beginPath();
      for (let i = a; i < b; i++) {
        if ((((i % n) + n) % n) % 12 !== 0) continue;
        const t0 = this.track[((i % n) + n) % n];
        const tx = t0.ny, ty = -t0.nx;
        g.moveTo(t0.x - tx * 10 + t0.nx * 14, t0.y - ty * 10 + t0.ny * 14);
        g.lineTo(t0.x + tx * 8, t0.y + ty * 8);
        g.lineTo(t0.x - tx * 10 - t0.nx * 14, t0.y - ty * 10 - t0.ny * 14);
      }
      g.stroke();
    }

    this.drawFeats(ctx, R);

    // Стартовая решётка и финишная шахматка
    {
      g.strokeStyle = 'rgba(235, 242, 234, 0.38)';
      g.lineWidth = 2.5;
      for (const [gi, side] of [[n - 5, -0.35], [n - 8, 0.35], [n - 11, -0.35], [n - 14, 0.35]] as const) {
        const tg = this.track[gi % n];
        const tx = tg.ny, ty = -tg.nx;
        const gx = tg.x + tg.nx * tg.width * side, gy = tg.y + tg.ny * tg.width * side;
        g.beginPath();
        g.moveTo(gx - tx * 10 + tg.nx * 12, gy - ty * 10 + tg.ny * 12);
        g.lineTo(gx + tx * 10 + tg.nx * 12, gy + ty * 10 + tg.ny * 12);
        g.lineTo(gx + tx * 10 - tg.nx * 12, gy + ty * 10 - tg.ny * 12);
        g.lineTo(gx - tx * 10 - tg.nx * 12, gy - ty * 10 - tg.ny * 12);
        g.stroke();
      }
      const t0 = this.track[0];
      const tx = -t0.ny, ty = t0.nx;
      const cells = 10;
      for (let row = 0; row < 2; row++) {
        for (let c = 0; c < cells; c++) {
          const u0 = -t0.width + (c / cells) * t0.width * 2;
          const u1 = u0 + (t0.width * 2) / cells;
          const v0 = (row - 1) * 9, v1 = v0 + 9;
          g.fillStyle = (row + c) % 2 === 0 ? PALETTE.vellum : '#101820';
          g.beginPath();
          g.moveTo(t0.x + t0.nx * u0 + tx * v0, t0.y + t0.ny * u0 + ty * v0);
          g.lineTo(t0.x + t0.nx * u1 + tx * v0, t0.y + t0.ny * u1 + ty * v0);
          g.lineTo(t0.x + t0.nx * u1 + tx * v1, t0.y + t0.ny * u1 + ty * v1);
          g.lineTo(t0.x + t0.nx * u0 + tx * v1, t0.y + t0.ny * u0 + ty * v1);
          g.fill();
        }
      }
    }

    // следы шин ложатся на полотно, до конусов и ворот.
    // Три ступени яркости вместо сотни отдельных обводок со своим цветом.
    g.lineCap = 'round';
    g.lineWidth = 5;
    for (let bucket = 0; bucket < 3; bucket++) {
      g.strokeStyle = `rgba(12,12,16,${0.14 + bucket * 0.13})`;
      g.beginPath();
      for (let k = 0; k < this.skidCount; k++) {
        if (Math.min(2, Math.floor((1 - k / TiltRacer.MAX_SKID) * 3)) !== bucket) continue;
        const sk = this.skid[(this.skidHead - 1 - k + TiltRacer.MAX_SKID * 2) % TiltRacer.MAX_SKID];
        if (!sk) continue;
        const nx = Math.cos(sk.a + Math.PI / 2) * 9;
        const ny = Math.sin(sk.a + Math.PI / 2) * 9;
        const bx = Math.cos(sk.a) * 14, by = Math.sin(sk.a) * 14;
        g.moveTo(sk.x + nx - bx, sk.y + ny - by);
        g.lineTo(sk.x + nx - bx * 1.7, sk.y + ny - by * 1.7);
        g.moveTo(sk.x - nx - bx, sk.y - ny - by);
        g.lineTo(sk.x - nx - bx * 1.7, sk.y - ny - by * 1.7);
      }
      g.stroke();
    }
    g.lineCap = 'butt';

    // ворота: следующие горят, через одни — намечены
    for (let k = 0; k < 3; k++) {
      const gate = this.gates[(this.nextGate + k) % this.gates.length];
      const next = k === 0;
      const ax = gate.x + gate.nx * gate.w, ay = gate.y + gate.ny * gate.w;
      const bx = gate.x - gate.nx * gate.w, by = gate.y - gate.ny * gate.w;
      const pulse = 0.6 + Math.sin(this.t * 6) * 0.4;
      g.globalAlpha = next ? 1 : 0.35 - k * 0.1;
      g.strokeStyle = '#7dffb0';
      g.lineWidth = next ? 5 : 3;
      g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
      if (next) {
        g.globalAlpha = 0.25 * pulse;
        g.lineWidth = 16;
        g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
        g.globalAlpha = 1;
        r.glow(ax, ay, 26, '#7dffb0', 0.8);
        r.glow(bx, by, 26, '#7dffb0', 0.8);
      }
      r.circle(ax, ay, next ? 8 : 5, '#eafff3');
      r.circle(bx, by, next ? 8 : 5, '#eafff3');
    }
    g.globalAlpha = 1;

    for (const cone of this.cones) {
      if (cone.hit) continue;
      if (Math.abs(cone.x - r.camX) > R || Math.abs(cone.y - r.camY) > R) continue;
      r.circle(cone.x + 2, cone.y + 3, 10, 'rgba(0,0,0,0.34)');
      r.circle(cone.x, cone.y, 10, '#ff7a2a');
      r.circle(cone.x, cone.y, 6.5, PALETTE.vellum);
      r.circle(cone.x, cone.y, 3.5, '#ff7a2a');
    }

    // улучшения на дороге (только в дуэли)
    if (this.inDuel) {
      for (const p of this.powerups) {
        if (p.rev % 2 !== 0) continue;
        if (Math.abs(p.x - r.camX) > R || Math.abs(p.y - r.camY) > R) continue;
        const bob = Math.sin(this.t * 4 + p.x * 0.1) * 3.5;
        const py = p.y + bob;
        const col = p.kind === 'nitro' ? '#4ae8ff' : p.kind === 'shield' ? '#ffcc00' : '#ff3344';
        r.glow(p.x, py, 28, col, 0.55);
        r.circle(p.x, py, 14, 'rgba(15,22,35,0.88)');
        r.ring(p.x, py, 14, col, 2.2);
        r.text(p.kind === 'nitro' ? '⚡' : p.kind === 'shield' ? '🛡' : '💥', p.x, py + 1, 13, col, 'center', 800);
      }
    }

    // снаряды пушки (только в дуэли)
    for (const b of this.bullets) {
      if (b.life <= 0 || Math.abs(b.x - r.camX) > R || Math.abs(b.y - r.camY) > R) continue;
      const bAngle = Math.atan2(b.vy, b.vx);
      g.save();
      g.translate(b.x, b.y);
      g.rotate(bAngle);
      r.glow(0, 0, 26, '#ff4422', 0.85);
      // огненный шлейф
      g.fillStyle = '#ff7700';
      g.beginPath();
      g.moveTo(-18, -3.5);
      g.lineTo(8, 0);
      g.lineTo(-18, 3.5);
      g.closePath();
      g.fill();
      // раскаленный снаряд
      r.roundRect(-9, -4.5, 18, 9, 3, '#ffcc00');
      r.roundRect(-6, -2.5, 12, 5, 2, '#ffffff');
      g.restore();
    }

    r.drawParticles();

    // соперник (только в дуэли)
    if (this.inDuel && this.ghost) {
      const gh = this.ghost;
      g.save(); g.translate(gh.x, gh.y); g.rotate(gh.a);
      if (gh.fallT !== null) {
        this.applyPlungePose(g, gh.fallT);
      } else {
        if (!gh.air && gh.speed > 135 && this.rivalFinish === null &&
            Math.abs(gh.x - r.camX) < R + 220 && Math.abs(gh.y - r.camY) < R + 220) this.drawSlipstream(g, gh.speed);
        g.scale(1.35, 1.35);
        r.roundRect(-17, -9, 38, 24, 6, 'rgba(0,0,0,0.32)');
      }
      g.fillStyle = '#101116';
      g.fillRect(-15, -13.5, 9, 5); g.fillRect(-15, 8.5, 9, 5);
      g.fillRect(7, -13.5, 9, 5); g.fillRect(7, 8.5, 9, 5);
      const rivalCol = '#00e5ff';
      r.roundRect(-19, -10.5, 38, 21, 6, rivalCol);
      g.fillStyle = 'rgba(255,255,255,0.85)';
      g.fillRect(-19, -1.5, 38, 3);
      r.roundRect(-5, -8, 13, 16, 3.5, '#101a30');
      r.roundRect(-11, -7, 5, 14, 2, '#172544');
      g.fillStyle = '#fff3c0';
      g.fillRect(16.5, -9, 2.5, 5); g.fillRect(16.5, 4, 2.5, 5);
      g.fillStyle = '#8a1c1c';
      g.fillRect(-19, -9, 2.5, 5); g.fillRect(-19, 4, 2.5, 5);
      g.restore();
      if (gh.fallT === null) r.glow(gh.x, gh.y, 38, rivalCol, 0.4);
    }

    // ---- машина игрока ---------------------------------------------------------
    const ix = lerp(this.prevX, this.x, alpha);
    const iy = lerp(this.prevY, this.y, alpha);
    const ih = this.prevHeading + angleDiff(this.prevHeading, this.heading) * alpha;
    g.save();
    g.translate(ix, iy);
    g.rotate(ih);
    if (this.fall) {
      this.applyPlungePose(g, this.fall.t);
    } else {
      const lift = this.air ? Math.sin(Math.min(1, this.airT / 0.5) * Math.PI) : 0;
      g.scale(1.35 + lift * 0.5, 1.35 + lift * 0.5);
      r.roundRect(-17, -9, 38, 24, 6, 'rgba(0,0,0,0.32)');
      // свет фар
      g.fillStyle = 'rgba(255,240,190,0.09)';
      g.beginPath(); g.moveTo(18, -7); g.lineTo(100, -30); g.lineTo(100, 30); g.lineTo(18, 7); g.fill();
      g.beginPath(); g.moveTo(18, -6); g.lineTo(64, -18); g.lineTo(64, 18); g.lineTo(18, 6); g.fill();
    }
    // колёса: передние доворачиваются вслед за рулём
    g.fillStyle = '#101116';
    g.fillRect(-15, -13.5, 9, 5);
    g.fillRect(-15, 8.5, 9, 5);
    const wa = this.steer * 0.5;
    for (const wy of [-11.5, 11.5]) {
      g.save();
      g.translate(11, wy);
      g.rotate(wa);
      g.fillRect(-4.5, -2.5, 9, 5);
      g.restore();
    }
    // кузов
    const body = skinColor(ctx.save, 'car', '#f04e4e');
    // Заднее антикрыло и передний сплиттер
    r.roundRect(-21, -10.5, 4, 21, 1.5, '#18202c');
    r.roundRect(16, -9.5, 4, 19, 2, '#18202c');
    r.roundRect(-19, -10.5, 38, 21, 6, body);
    g.fillStyle = 'rgba(235,242,234,0.88)';
    g.fillRect(-19, -1.5, 38, 3);
    // Стекло с бликом
    r.roundRect(-5, -8, 13, 16, 3.5, '#101a30');
    g.fillStyle = 'rgba(160,242,219,0.22)';
    g.fillRect(3, -6.5, 3, 13);
    r.roundRect(-11, -7, 5, 14, 2, '#172544');
    // Фары и стопы
    g.fillStyle = '#fff3c0';
    g.fillRect(16.5, -9, 2.5, 5); g.fillRect(16.5, 4, 2.5, 5);
    g.fillStyle = this.braking ? '#ff3030' : '#8a1c1c';
    g.fillRect(-19, -9, 2.5, 5); g.fillRect(-19, 4, 2.5, 5);
    g.restore();

    // Стартовая арка над трассой (тонкая ферма поверх трассы, не перекрывает машину)
    {
      const t0 = this.track[0];
      if (Math.abs(t0.x - r.camX) < R + 220 && Math.abs(t0.y - r.camY) < R + 220) {
        const pw = t0.width + 10;
        g.save();
        g.translate(t0.x, t0.y);
        g.rotate(Math.atan2(-t0.nx, t0.ny));
        g.fillStyle = 'rgba(10, 16, 24, 0.35)';
        g.fillRect(-3, -pw, 8, pw * 2);
        r.roundRect(-5, -pw - 8, 10, 14, 2, '#2d3748');
        r.roundRect(-5, pw - 6, 10, 14, 2, '#2d3748');
        g.fillStyle = '#1e2633';
        g.fillRect(-3, -pw, 6, pw * 2);
        for (let light = -2; light <= 2; light++) {
          r.circle(0, light * 16, 2.8, PALETTE.seaGlass);
          r.glow(0, light * 16, 9, PALETTE.seaGlass, 0.45);
        }
        g.restore();
      }
    }

    // пламя нитро и силовой купол
    if (!this.fall && this.shieldT > 0) {
      const shieldPulse = 0.65 + Math.sin(this.t * 8) * 0.35;
      r.glow(ix, iy, 54, '#ffcc00', shieldPulse * 0.45);
      r.ring(ix, iy, 32, '#ffe066', 2.5);
    }
    if (!this.fall && this.nitroT > 0) {
      const ncs = Math.cos(ih), nsn = Math.sin(ih);
      // Свечение строго позади бампера с умеренным радиусом, не заливая сам кузов
      r.glow(ix - ncs * 35, iy - nsn * 35, 16, '#4ae8ff', 0.45);
      r.spawn(ix - ncs * 28, iy - nsn * 28, -ncs * 160 + (Math.random() - 0.5) * 40, -nsn * 160 + (Math.random() - 0.5) * 40, 0.35, 4.5, '#4ae8ff');
    }

    if (this.braking) {
      const ncs = Math.cos(ih), nsn = Math.sin(ih);
      r.glow(ix - ncs * 26 - nsn * 7, iy - nsn * 26 + ncs * 7, 7, '#ff3030', 0.4);
      r.glow(ix - ncs * 26 + nsn * 7, iy - nsn * 26 - ncs * 7, 7, '#ff3030', 0.4);
    }

    r.drawPopups();
    r.restore();

    this.hud(ctx);
  }

  /** Мосты, разведённый пролёт и переезд — поверх полотна. */
  private drawFeats(ctx: SceneContext, R: number) {
    const { r } = ctx;
    const g = r.ctx;
    const n = this.track.length;
    const at = (i: number) => this.track[((i % n) + n) % n];
    for (const f of this.feats) {
      const q = at(f.i);
      if (Math.abs(q.x - r.camX) > R + 300 || Math.abs(q.y - r.camY) > R + 300) continue;
      const tx = q.ny, ty = -q.nx;
      if (f.kind === 'bridge') {
        // БОЛЬШОЙ КАМЕННЫЙ И АРОЧНЫЙ МОСТ С ПЕРИЛАМИ И ФОНАРЯМИ
        const ext = q.width + 6;
        // Мощные каменные быки-устои моста в русле реки
        for (const bSide of [-1, 1]) {
          const pierI = f.i + (f.len - 2) * bSide;
          const pt = at(pierI);
          g.fillStyle = '#2c3e50';
          r.roundRect(pt.x + pt.nx * (ext + 14) - 8, pt.y + pt.ny * (ext + 14) - 8, 16, 16, 3, '#2c3e50');
          r.roundRect(pt.x - pt.nx * (ext + 14) - 8, pt.y - pt.ny * (ext + 14) - 8, 16, 16, 3, '#2c3e50');
          // Декоративные золотистые фонари моста
          r.circle(pt.x + pt.nx * (ext + 14), pt.y + pt.ny * (ext + 14), 4, '#f1c40f');
          r.glow(pt.x + pt.nx * (ext + 14), pt.y + pt.ny * (ext + 14), 16, '#f39c12', 0.6);
          r.circle(pt.x - pt.nx * (ext + 14), pt.y - pt.ny * (ext + 14), 4, '#f1c40f');
          r.glow(pt.x - pt.nx * (ext + 14), pt.y - pt.ny * (ext + 14), 16, '#f39c12', 0.6);
        }

        // Ажурные стальные фермы моста по кромкам
        g.strokeStyle = '#34495e'; g.lineWidth = 8; g.lineJoin = 'round';
        for (const side of [1, -1]) {
          g.beginPath();
          for (let i = f.i - f.len - 3; i <= f.i + f.len + 3; i++) {
            const t = at(i);
            g.lineTo(t.x + t.nx * ext * side, t.y + t.ny * ext * side);
          }
          g.stroke();
        }
        g.strokeStyle = '#bdc3c7'; g.lineWidth = 3;
        for (const side of [1, -1]) {
          g.beginPath();
          for (let i = f.i - f.len - 3; i <= f.i + f.len + 3; i++) {
            const t = at(i);
            g.lineTo(t.x + t.nx * ext * side, t.y + t.ny * ext * side);
          }
          g.stroke();
        }
      }
      if (f.kind === 'jump') {
        // РАЗВЕДЁННЫЙ МОСТ С МАССИВНЫМИ БЫКАМИ, СТАЛЬНЫМИ ФЕРМАМИ И ПОДНЯТЫМИ СТВОРКАМИ
        const ext = q.width + 4;
        const fwd = this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading);
        const ok = fwd >= TiltRacer.JUMP_SPEED;

        // 1. Опорные железобетонные быки моста и башни на обоих берегах канала
        for (const dir of [-1, 1]) {
          const { x: pierX, y: pierY } = at(f.i + f.len * dir);
          // Бетонный фундамент набережной / быка
          g.fillStyle = '#20242c';
          g.beginPath();
          g.moveTo(pierX + q.nx * (ext + 22), pierY + q.ny * (ext + 22));
          g.lineTo(pierX - q.nx * (ext + 22), pierY - q.ny * (ext + 22));
          g.lineTo(pierX - q.nx * (ext + 22) - tx * 28 * dir, pierY - q.ny * (ext + 22) - ty * 28 * dir);
          g.lineTo(pierX + q.nx * (ext + 22) - tx * 28 * dir, pierY + q.ny * (ext + 22) - ty * 28 * dir);
          g.closePath();
          g.fill();

          g.fillStyle = '#343b47';
          g.beginPath();
          g.moveTo(pierX + q.nx * (ext + 18), pierY + q.ny * (ext + 18));
          g.lineTo(pierX - q.nx * (ext + 18), pierY - q.ny * (ext + 18));
          g.lineTo(pierX - q.nx * (ext + 18) - tx * 22 * dir, pierY - q.ny * (ext + 18) - ty * 22 * dir);
          g.lineTo(pierX + q.nx * (ext + 18) - tx * 22 * dir, pierY + q.ny * (ext + 18) - ty * 22 * dir);
          g.closePath();
          g.fill();

          // Башни машинного отделения с подъемными механизмами
          for (const side of [-1, 1]) {
            const twX = pierX + q.nx * (ext + 12) * side, twY = pierY + q.ny * (ext + 12) * side;
            g.fillStyle = '#181d24';
            g.fillRect(twX - 11, twY - 11, 22, 22);
            g.fillStyle = '#475161';
            g.fillRect(twX - 9, twY - 9, 18, 18);
            // Желто-черная маркировка опасной зоны
            g.fillStyle = '#ffcc00';
            g.fillRect(twX - 7, twY - 7, 14, 4);
            g.fillStyle = '#111';
            g.fillRect(twX - 7, twY - 3, 14, 4);
            g.fillStyle = '#ffcc00';
            g.fillRect(twX - 7, twY + 1, 14, 4);

            // Проблесковый янтарный маяк предупреждения
            const flash = Math.floor(this.t * 6) % 2 === 0;
            r.circle(twX, twY, 4.5, flash ? '#ffaa00' : '#774400');
            if (flash) r.glow(twX, twY, 20, '#ffaa00', 0.9);
          }

          // Навигационные огни на быках со стороны судоходного фарватера
          const navX = pierX + tx * 8 * dir, navY = pierY + ty * 8 * dir;
          r.circle(navX + q.nx * ext, navY + q.ny * ext, 4, '#ff3333');
          r.circle(navX - q.nx * ext, navY - q.ny * ext, 4, '#ff3333');
        }

        // 2. Створки от кромки дороги до точки отрыва колёс.
        for (const dir of [-1, 1]) {
          const { x: baseX, y: baseY } = at(f.i + f.len * dir);
          const { x: tipX, y: tipY } = at(f.i + TiltRacer.JUMP_TIP * dir);
          const leafLen = Math.hypot(baseX - tipX, baseY - tipY);
          const tx = (baseX - tipX) * dir / leafLen, ty = (baseY - tipY) * dir / leafLen;

          // Мощная стальная ферма поднятой створки по бокам
          g.strokeStyle = '#1e2530';
          g.lineWidth = 16;
          for (const side of [-1, 1]) {
            g.beginPath();
            g.moveTo(baseX + q.nx * (ext - 1) * side, baseY + q.ny * (ext - 1) * side);
            g.lineTo(tipX + q.nx * (ext - 1) * side, tipY + q.ny * (ext - 1) * side);
            g.stroke();
          }

          // Ажурные диагональные раскосы фермы по бокам
          g.strokeStyle = '#3e4959';
          g.lineWidth = 2.5;
          for (const side of [-1, 1]) {
            g.beginPath();
            const segs = 6;
            for (let s = 0; s < segs; s++) {
              const u0 = s / segs, u1 = (s + 1) / segs;
              const x0 = lerp(baseX, tipX, u0) + q.nx * (ext - 1) * side;
              const y0 = lerp(baseY, tipY, u0) + q.ny * (ext - 1) * side;
              const x1 = lerp(baseX, tipX, u1) + q.nx * (ext - 1) * side;
              const y1 = lerp(baseY, tipY, u1) + q.ny * (ext - 1) * side;
              g.moveTo(x0, y0);
              g.lineTo(x1, y1);
              if (s % 2 === 0) {
                g.moveTo(x0, y0);
                g.lineTo(x1 + q.nx * 6 * side, y1 + q.ny * 6 * side);
              }
            }
            g.stroke();
          }

          // Настил поднятой створки (решетчатый стальной профиль)
          g.fillStyle = '#2c3442';
          g.beginPath();
          g.moveTo(baseX + q.nx * (ext - 2), baseY + q.ny * (ext - 2));
          g.lineTo(baseX - q.nx * (ext - 2), baseY - q.ny * (ext - 2));
          g.lineTo(tipX - q.nx * (ext - 2), tipY - q.ny * (ext - 2));
          g.lineTo(tipX + q.nx * (ext - 2), tipY + q.ny * (ext - 2));
          g.closePath();
          g.fill();

          // Поперечные балки жесткости на настиле
          g.strokeStyle = '#3d4756';
          g.lineWidth = 2.5;
          g.beginPath();
          for (let step = 14; step < leafLen - 10; step += 15) {
            const bx = baseX - tx * step * dir, by = baseY - ty * step * dir;
            g.moveTo(bx + q.nx * (ext - 3), by + q.ny * (ext - 3));
            g.lineTo(bx - q.nx * (ext - 3), by - q.ny * (ext - 3));
          }
          g.stroke();

          // Зубчатый край раскрытия пролёта (expansion joint fingers)
          g.strokeStyle = '#8593a8';
          g.lineWidth = 3.5;
          g.beginPath();
          g.moveTo(tipX + q.nx * ext, tipY + q.ny * ext);
          g.lineTo(tipX - q.nx * ext, tipY - q.ny * ext);
          g.stroke();

          // Желто-черная наклонная «зебра» на самом срезе поднятого пролёта
          const zebraStep = 15;
          const zCount = Math.floor((ext * 2) / zebraStep);
          for (let z = 0; z < zCount; z++) {
            const u0 = -ext + z * zebraStep;
            const u1 = u0 + zebraStep * 0.55;
            g.fillStyle = z % 2 === 0 ? '#ffcc00' : '#14171d';
            g.beginPath();
            g.moveTo(tipX + q.nx * u0, tipY + q.ny * u0);
            g.lineTo(tipX + q.nx * u1, tipY + q.ny * u1);
            g.lineTo(tipX + q.nx * u1 + tx * 12 * dir, tipY + q.ny * u1 + ty * 12 * dir);
            g.lineTo(tipX + q.nx * u0 + tx * 12 * dir, tipY + q.ny * u0 + ty * 12 * dir);
            g.closePath();
            g.fill();
          }

          // Мощные золотистые гидроцилиндры подъема пролёта (крепятся к силовой балке створки)
          const attachDist = 52; // Точка крепления гидроцилиндров на створке
          const attX = baseX - tx * attachDist * dir, attY = baseY - ty * attachDist * dir;
          for (const side of [-1, 1]) {
            const hx0 = baseX + q.nx * (ext + 6) * side - tx * 12 * dir, hy0 = baseY + q.ny * (ext + 6) * side - ty * 12 * dir;
            const hx1 = attX + q.nx * (ext - 2) * side, hy1 = attY + q.ny * (ext - 2) * side;
            g.strokeStyle = '#9e7328';
            g.lineWidth = 7.5;
            g.beginPath(); g.moveTo(hx0, hy0); g.lineTo(hx1, hy1); g.stroke();
            g.strokeStyle = '#f1c40f';
            g.lineWidth = 3.2;
            g.beginPath(); g.moveTo(hx0, hy0); g.lineTo(hx1, hy1); g.stroke();
          }

          // Сигнальные огни на углах среза створки
          for (const side of [-1, 1]) {
            const lx = tipX + q.nx * (ext - 1) * side, ly = tipY + q.ny * (ext - 1) * side;
            r.circle(lx, ly, 3.5, '#7dffb0');
            r.glow(lx, ly, 14, '#7dffb0', 0.75);
          }
        }

        // 3. Динамические шевроны разгона СТРОГО НА ДОРОГЕ перед мостом (не в воде!):
        // зелёные — взлетишь, красные — упадешь в реку!
        g.strokeStyle = ok ? '#7dffb0' : '#ff4444';
        g.lineWidth = 7;
        g.lineCap = 'round';
        g.globalAlpha = 0.65 + Math.sin(this.t * 9) * 0.35;
        g.beginPath();
        for (let k = 0; k < 5; k++) {
          const p = at(f.i - f.len - 4 - k * 4);
          const cx = p.x, cy = p.y, wv = p.width * 0.48;
          const tx = p.ny, ty = -p.nx;
          g.moveTo(cx + p.nx * wv - tx * 16, cy + p.ny * wv - ty * 16);
          g.lineTo(cx + tx * 14, cy + ty * 14);
          g.lineTo(cx - p.nx * wv - tx * 16, cy - p.ny * wv - ty * 16);
        }
        g.stroke();
        g.globalAlpha = 1; g.lineCap = 'butt';
      }
      if (f.kind === 'cross') {
        const st = this.crossState();
        const padW = q.width + 24;
        const ext = q.width + TiltRacer.FENCE + 280;

        // 1. Прорезиненный настил переезда
        g.fillStyle = '#181b22';
        g.beginPath();
        g.moveTo(q.x + q.nx * padW + tx * 24, q.y + q.ny * padW + ty * 24);
        g.lineTo(q.x - q.nx * padW + tx * 24, q.y - q.ny * padW + ty * 24);
        g.lineTo(q.x - q.nx * padW - tx * 24, q.y - q.ny * padW - ty * 24);
        g.lineTo(q.x + q.nx * padW - tx * 24, q.y + q.ny * padW - ty * 24);
        g.closePath();
        g.fill();

        // Внутренние плиты между рельсами
        g.fillStyle = '#242933';
        g.beginPath();
        g.moveTo(q.x + q.nx * padW + tx * 7.5, q.y + q.ny * padW + ty * 7.5);
        g.lineTo(q.x - q.nx * padW + tx * 7.5, q.y - q.ny * padW + ty * 7.5);
        g.lineTo(q.x - q.nx * padW - tx * 7.5, q.y - q.ny * padW - ty * 7.5);
        g.lineTo(q.x + q.nx * padW - tx * 7.5, q.y + q.ny * padW - ty * 7.5);
        g.closePath();
        g.fill();

        // Резиновая противоскользящая насечка
        g.strokeStyle = '#12151c';
        g.lineWidth = 1.5;
        g.beginPath();
        for (let u = -padW + 12; u < padW; u += 18) {
          g.moveTo(q.x + q.nx * u - tx * 22, q.y + q.ny * u - ty * 22);
          g.lineTo(q.x + q.nx * u + tx * 22, q.y + q.ny * u + ty * 22);
        }
        g.stroke();

        // 2. НЕПРЕРЫВНЫЕ СТАЛЬНЫЕ РЕЛЬСЫ И ЖЕЛОБА ЧЕРЕЗ ВСЮ ШИРИНУ ДОРОГИ
        const railSpan = padW + 10;
        for (const ro of [-9, 9]) {
          // Желоб для реборды колеса (flangeway groove)
          g.strokeStyle = '#0d0f14';
          g.lineWidth = 6.5;
          g.beginPath();
          g.moveTo(q.x - q.nx * railSpan + tx * ro, q.y - q.ny * railSpan + ty * ro);
          g.lineTo(q.x + q.nx * railSpan + tx * ro, q.y + q.ny * railSpan + ty * ro);
          g.stroke();

          // Стальная подошва рельса
          g.strokeStyle = '#5a6270';
          g.lineWidth = 4.2;
          g.beginPath();
          g.moveTo(q.x - q.nx * railSpan + tx * ro, q.y - q.ny * railSpan + ty * ro);
          g.lineTo(q.x + q.nx * railSpan + tx * ro, q.y + q.ny * railSpan + ty * ro);
          g.stroke();

          // Блестящая рабочая головка рельса
          g.strokeStyle = '#f0f3fa';
          g.lineWidth = 2.0;
          g.beginPath();
          g.moveTo(q.x - q.nx * railSpan + tx * ro, q.y - q.ny * railSpan + ty * ro);
          g.lineTo(q.x + q.nx * railSpan + tx * ro, q.y + q.ny * railSpan + ty * ro);
          g.stroke();
        }

        // Контррельсы внутри колеи
        for (const ro of [-6.2, 6.2]) {
          g.strokeStyle = '#424a57';
          g.lineWidth = 1.8;
          g.beginPath();
          g.moveTo(q.x - q.nx * padW + tx * ro, q.y - q.ny * padW + ty * ro);
          g.lineTo(q.x + q.nx * padW + tx * ro, q.y + q.ny * padW + ty * ro);
          g.stroke();
        }

        // Белая стоп-линия перед переездом с обеих сторон
        for (const side of [-1, 1]) {
          const sx = q.x + tx * 48 * side, sy = q.y + ty * 48 * side;
          g.strokeStyle = '#ffffff';
          g.lineWidth = 5;
          g.beginPath();
          g.moveTo(sx + q.nx * q.width, sy + q.ny * q.width);
          g.lineTo(sx - q.nx * q.width, sy - q.ny * q.width);
          g.stroke();
        }

        // 3. Детализированный поезд (тепловоз + грузовые вагоны)
        if (st === 2) {
          const k = ((this.t % 11) - 8) / 3;
          const trainLen = 5;
          for (let c = 0; c < trainLen; c++) {
            const u = lerp(-ext - 350, ext + 350, k) - c * 128;
            const cx = q.x + q.nx * u, cy = q.y + q.ny * u;
            g.save();
            g.translate(cx, cy);
            g.rotate(Math.atan2(q.ny, q.nx));

            if (c === 0) {
              // ГОЛОВНОЙ ЛОКОМОТИВ
              r.roundRect(-64, -16, 128, 32, 7, '#d63031');
              // Кабина машиниста со стеклом
              r.roundRect(28, -12, 28, 24, 4, '#1b263b');
              // Свет мощного прожектора
              g.fillStyle = 'rgba(255, 255, 200, 0.4)';
              g.beginPath();
              g.moveTo(64, -8); g.lineTo(240, -42); g.lineTo(240, 42); g.lineTo(64, 8);
              g.closePath();
              g.fill();
              r.circle(62, 0, 7, '#ffffff');
              r.glow(62, 0, 24, '#ffffcc', 0.9);
              // Крышевое оборудование и вентиляторы
              g.fillStyle = '#636e72';
              g.fillRect(-50, -8, 70, 16);
              r.circle(-30, 0, 5, '#2d3436');
              r.circle(-10, 0, 5, '#2d3436');
            } else {
              // ГРУЗОВЫЕ ВАГОНЫ С КОНТЕЙНЕРАМИ
              const wagonCols = ['#0984e3', '#00b894', '#e17055', '#6c5ce7'];
              const cCol = wagonCols[(c - 1) % wagonCols.length];
              r.roundRect(-58, -15, 116, 30, 4, '#2d3436');
              r.roundRect(-54, -13, 108, 26, 3, cCol);
              g.fillStyle = 'rgba(0,0,0,0.18)';
              for (let rx = -44; rx <= 44; rx += 14) {
                g.fillRect(rx, -13, 3, 26);
              }
              g.fillStyle = '#111';
              g.fillRect(-64, -4, 8, 8);
            }
            g.restore();
          }
        }

        // 4. Шлагбаумы и светофоры по ОБОИМ сторонам переезда
        const arm = st === 2 ? q.width * 0.96 : st === 1 ? q.width * 0.55 : 16;
        for (const bSide of [-1, 1]) {
          const bx = q.x + tx * 38 * bSide, by = q.y + ty * 38 * bSide;
          for (const side of [1, -1]) {
            const px = bx + q.nx * (q.width + 10) * side, py = by + q.ny * (q.width + 10) * side;

            // Брус шлагбаума
            g.strokeStyle = '#f2f4f8'; g.lineWidth = 6;
            g.beginPath(); g.moveTo(px, py); g.lineTo(px - q.nx * arm * side, py - q.ny * arm * side); g.stroke();
            g.strokeStyle = '#e0453a'; g.lineWidth = 6;
            g.beginPath();
            for (let u = 10; u < arm; u += 28) {
              g.moveTo(px - q.nx * u * side, py - q.ny * u * side);
              g.lineTo(px - q.nx * Math.min(arm, u + 12) * side, py - q.ny * Math.min(arm, u + 12) * side);
            }
            g.stroke();

            // Огни на брусе шлагбаума
            if (st > 0) {
              for (const fArm of [0.4, 0.75, 1.0]) {
                const lx = px - q.nx * arm * side * fArm, ly = py - q.ny * arm * side * fArm;
                r.circle(lx, ly, 3, '#ff2222');
              }
            }

            // Двухсекционный светофор переезда (попеременное мигание)
            const onL = st > 0 && Math.floor(this.t * 5) % 2 === 0;
            const onR = st > 0 && Math.floor(this.t * 5) % 2 === 1;
            r.circle(px - 5, py, 7, '#20232b');
            r.circle(px - 5, py, 4.5, onL ? '#ff2020' : '#4a1010');
            if (onL) r.glow(px - 5, py, 22, '#ff2020', 0.8);

            r.circle(px + 5, py, 7, '#20232b');
            r.circle(px + 5, py, 4.5, onR ? '#ff2020' : '#4a1010');
            if (onR) r.glow(px + 5, py, 22, '#ff2020', 0.8);

            // Андреевский крест (Crossbuck)
            g.strokeStyle = '#ffffff';
            g.lineWidth = 3;
            g.beginPath();
            g.moveTo(px - 8, py - 16); g.lineTo(px + 8, py - 4);
            g.moveTo(px + 8, py - 16); g.lineTo(px - 8, py - 4);
            g.stroke();
            g.strokeStyle = '#d63031';
            g.lineWidth = 1.5;
            g.beginPath();
            g.moveTo(px - 8, py - 16); g.lineTo(px + 8, py - 4);
            g.moveTo(px + 8, py - 16); g.lineTo(px - 8, py - 4);
            g.stroke();
          }
        }
      }
    }
  }

  private hud(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.ui();
    r.vignette(0.35);

    r.label(`${Math.floor(this.score)}`, 18, 30, 28, '#ffffff', 'left', 800);
    r.label(tr("круг {0}", { 0: (this.lap) }), 18, 54, 12, '#7dffb0');
    let badgeY = 70;
    if (this.nitroT > 0) {
      r.label(tr("⚡ НИТРО {0}с", { 0: (this.nitroT.toFixed(1)) }), 18, badgeY, 11, '#4ae8ff', 'left', 800);
      badgeY += 15;
    }
    if (this.shieldT > 0) {
      r.label(tr("🛡 ТАРАН {0}с", { 0: (this.shieldT.toFixed(1)) }), 18, badgeY, 11, '#ffcc00', 'left', 800);
      badgeY += 15;
    }
    if (this.cannonShots > 0) {
      r.label(tr("💥 ПУШКА {0}/5", { 0: (this.cannonShots) }), 18, badgeY, 11, '#ff4433', 'left', 800);
      badgeY += 15;
    }
    if (this.inDuel && this.draft > 0.15 && !this.fall && this.rivalFinish === null) {
      r.label(tr("СЛИПСТРИМ +{0}%", { 0: (Math.round(this.draft * 12)) }), 18, badgeY, 11, PALETTE.seaGlass, 'left', 800);
    }

    // время — по центру сверху, главное число заезда
    const low = this.timeLeft < 8;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 16, tw, 7, this.timeLeft / 60, low ? '#ff6b6b' : '#7dffb0', 'rgba(8,12,26,0.6)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 40, low ? 24 : 20, low ? '#ff6b6b' : '#ffffff', 'center', 800);
    if (this.combo > 1) r.juice(`×${this.combo}`, w / 2, 64, 14, '#7dffb0', clamp(this.combo / 12, 0, 1));

    const sp = Math.hypot(this.vx, this.vy) * 0.45;
    r.label(`${Math.round(sp)}`, w - 70, 28, 24, '#8fd6ff', 'right', 800);

    // Передача: задний ход надо видеть, иначе непонятно, почему едешь назад.
    const fwd = this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading);
    const cy = h * 0.3;
    if (this.wrongWay > 1) {
      // «не туда»: мигающая стрелка разворота вместо надписи
      g.globalAlpha = 0.6 + Math.sin(this.t * 8) * 0.4;
      g.strokeStyle = '#ff8a5c'; g.lineWidth = 5; g.lineCap = 'round';
      g.beginPath(); g.arc(w / 2, cy, 16, Math.PI * 0.1, Math.PI * 1.5); g.stroke();
      g.fillStyle = '#ff8a5c';
      g.beginPath(); g.moveTo(w / 2 + 12, cy - 16); g.lineTo(w / 2 - 2, cy - 25); g.lineTo(w / 2 - 2, cy - 7); g.fill();
      g.lineCap = 'butt'; g.globalAlpha = 1;
    } else if (!this.fall && fwd < -4) r.label('R', w / 2, cy, 22, '#ff9f6b', 'center', 800);
    else if (this.driftBank > 4) {
      const heat = clamp(this.driftBank / 500, 0, 1);
      r.juice(tr('ДРИФТ'), w / 2, cy - 4, 20, heat > 0.6 ? '#ff9f43' : PALETTE.gold, heat);
      r.juice(`+${Math.round(this.driftBank)}`, w / 2, cy + 24 + heat * 6, 17, '#ffffff', heat);
    }
    if (this.shell.phase === 'playing' && !this.fall && this.time < 5 && this.pedal < 0.1) {
      drawGesture(r, 'hold', w / 2, h * 0.44, 46, '#7dffb0', this.t);
    }

    // Положение рычагов: они не самоцентрируются, поэтому игрок должен
    // видеть, где они стоят, — иначе легко потерять ноль.
    const gx = 18, gy = h - 46, gw = 110;
    r.panel(gx - 8, gy - 12, gw + 16, 44, 10, 0.45);
    r.roundRect(gx, gy, gw, 6, 3, 'rgba(255,255,255,0.16)');
    r.roundRect(gx + gw / 2 - 0.5, gy - 2, 1, 10, 0, 'rgba(255,255,255,0.4)');
    r.roundRect(gx + gw / 2 - 3 + this.steer * (gw / 2 - 3), gy - 3, 6, 12, 3, '#5ad2ff');
    r.roundRect(gx, gy + 16, gw, 6, 3, 'rgba(255,255,255,0.16)');
    r.roundRect(gx + gw / 2 - 0.5, gy + 14, 1, 10, 0, 'rgba(255,255,255,0.4)');
    r.roundRect(gx + gw / 2 - 3 + this.pedal * (gw / 2 - 3), gy + 13, 6, 12, 3,
      this.pedal > 0 ? '#7dffb0' : this.pedal < 0 ? '#ff8a5c' : '#9db0d6');

    // мини-карта
    if (this.mapCanvas) {
      const b = this.bounds, ms = this.mapScale;
      const mw = (b.maxX - b.minX) * ms, mh = (b.maxY - b.minY) * ms;
      const mx = w - mw - 22, my = h - mh - 22;
      r.panel(mx - 10, my - 10, mw + 20, mh + 20, 10, 0.45);
      g.drawImage(this.mapCanvas, mx - 2, my - 2, this.mapCanvas.width / 2, this.mapCanvas.height / 2);
      const gate = this.gates[this.nextGate];
      r.circle(mx + (gate.x - b.minX) * ms, my + (gate.y - b.minY) * ms, 3, '#7dffb0');
      if (this.inDuel) {
        const rival = this.ghost;
        if (rival) r.circle(mx + (rival.x - b.minX) * ms, my + (rival.y - b.minY) * ms, 3, '#5ad2ff');
        const status = this.rivalFinish === null ? tr("Соперник: круг {0}", { 0: (this.rivalLap) }) : tr("Финиш соперника: {0}", { 0: (this.rivalFinish) });
        r.label(status, mx + mw, my - 19, 11, '#8fd6ff', 'right', 800);
      }
      r.circle(mx + (this.x - b.minX) * ms, my + (this.y - b.minY) * ms, 3.5, '#ff5a5a');
    }

    r.restore();
    this.shell.render(ctx);
  }
}
