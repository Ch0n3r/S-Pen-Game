import { duel } from '../core/Duel';
import { Scene, SceneContext, owns, persist } from '../core/Engine';
import { drawGesture } from '../core/Gestures';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { angleDiff, clamp, damp, fbm, lerp, makeNoise1D, makeRng, TAU } from '../core/math';

interface TrackPoint { x: number; y: number; nx: number; ny: number; width: number; }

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
interface RacerPowerup { x: number; y: number; kind: 'nitro' | 'shield' | 'magnet'; active: boolean; respawnT: number; }
interface Decor { x: number; y: number; a: number; kind: number; s: number; }
interface Gate { i: number; x: number; y: number; nx: number; ny: number; w: number; }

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
  /** В прыжке через разведённый мост: колёса не касаются дороги. */
  private air: Feat | null = null;
  private airT = 0;
  private narrow = false;
  private ghost: { x: number; y: number; a: number } | null = null;
  private powerups: RacerPowerup[] = [];
  private nitroT = 0;
  private shieldT = 0;
  private magnetT = 0;
  private botProgress = 0;
  private static readonly JUMP_SPEED = 230;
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
    { name: 'КОЛЬЦО',    seed: 101, radius: 1400, aspect: 0.78, wobble: 520, width: 150, cones: 0.3 },
    { name: 'СЕРПАНТИН', seed: 202, radius: 1250, aspect: 0.92, wobble: 820, width: 130, cones: 0.4 },
    { name: 'ОВАЛ',      seed: 303, radius: 1600, aspect: 0.55, wobble: 240, width: 175, cones: 0.25 },
    { name: 'УЗЛЫ',      seed: 404, radius: 1320, aspect: 0.85, wobble: 980, width: 125, cones: 0.45 },
    { name: 'ДЛИННАЯ',   seed: 505, radius: 1750, aspect: 0.7,  wobble: 430, width: 160, cones: 0.35 },
  ];

  private preset: TrackPreset = TiltRacer.TRACKS[0];

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    // Трассы идут по кругу: каждый заезд — следующая, выбор запоминается.
    const count = TiltRacer.TRACKS.length;
    // В игре вдвоём трасса общая — её выбирает зерно раунда.
    const idx = duel.connected ? duel.seed % count : (((ctx.save.trackIndex ?? 0) % count) + count) % count;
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
    this.x = p.x; this.y = p.y;
    this.prevX = p.x; this.prevY = p.y;
    this.vx = 0; this.vy = 0;
    this.heading = Math.atan2(this.track[startI + 1].y - p.y, this.track[startI + 1].x - p.x);
    this.angVel = 0; this.drift = 0; this.nearest = startI;
    this.progress = startI; this.nextGate = 0; this.lap = 1; this.wrongWay = 0;
    this.offTrack = false; this.braking = false; this.driftBank = 0; this.driftHold = 0;
    this.skidHead = 0; this.skidCount = 0;
    this.steer = 0; this.pedal = 0; this.air = null; this.airT = 0; this.ghost = null;
    this.time = 0; this.score = 0; this.combo = 0; this.finished = false;
    this.timeLeft = owns(ctx.save, 'race_time') ? 50 : 40;
    ctx.r.camZoom = 0.8;
    ctx.r.camRot = -(this.heading + Math.PI / 2);
    this.placeCamera(ctx, 1);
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

    // Мини-карта: осевая линия в маленький холст.
    {
      const ms = Math.min(96 / (b.maxX - b.minX), 70 / (b.maxY - b.minY));
      const c = document.createElement('canvas');
      c.width = Math.ceil((b.maxX - b.minX) * ms * 2) + 8;
      c.height = Math.ceil((b.maxY - b.minY) * ms * 2) + 8;
      const mg = c.getContext('2d')!;
      mg.scale(2, 2);
      mg.translate(2, 2);
      mg.strokeStyle = 'rgba(220,230,255,0.8)';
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

    // Сооружения ставим на самых прямых участках возле четверти, половины
    // и трёх четвертей круга: прыгать через реку в повороте — лотерея.
    const tang = (i: number) => { const t = this.track[((i % n) + n) % n]; return { x: t.ny, y: -t.nx }; };
    const straightest = (target: number) => {
      let best = target, bestV = -Infinity;
      for (let i = target - 50; i <= target + 50; i++) {
        const a = tang(i - 26), b2 = tang(i + 26), c = tang(i);
        const v = a.x * b2.x + a.y * b2.y + a.x * c.x + a.y * c.y;
        if (v > bestV) { bestV = v; best = i; }
      }
      return best;
    };
    this.feats.push({ kind: 'bridge', i: straightest(Math.floor(n * 0.24)), len: 11 });
    this.feats.push({ kind: 'jump', i: straightest(Math.floor(n * 0.52)), len: 6 });
    this.feats.push({ kind: 'cross', i: straightest(Math.floor(n * 0.79)), len: 2 });
    const nearFeat = (i: number, pad: number) => this.feats.some(f => Math.abs(this.rel(i, f.i)) < f.len + pad);

    // Застройка за отбойником: дома и деревья. Не ставим туда, где рядом
    // проходит другая часть петли или течёт река.
    for (let i = 0; i < n; i += 11) {
      if (nearFeat(i, 30)) continue;
      const t = this.track[i];
      for (const side of [1, -1]) {
        if (this.rng() < 0.42) continue;
        const off = (t.width + TiltRacer.FENCE + 60 + this.rng() * 130) * side;
        const x = t.x + t.nx * off, y = t.y + t.ny * off;
        let ok = true;
        for (let k = 0; k < n && ok; k += 5) {
          const q = this.track[k];
          if ((q.x - x) ** 2 + (q.y - y) ** 2 < (q.width + TiltRacer.FENCE + 45) ** 2) ok = false;
        }
        if (!ok) continue;
        this.decor.push({ x, y, a: Math.atan2(-t.nx, t.ny), kind: this.rng() < 0.45 ? 0 : 1 + Math.floor(this.rng() * 3), s: 0.8 + this.rng() * 0.6 });
      }
    }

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

    // Улучшения на дороге (Нитро, Силовой таран, Магнит очков)
    this.powerups = [];
    const kinds: ('nitro' | 'shield' | 'magnet')[] = ['nitro', 'shield', 'magnet'];
    for (let i = Math.floor(TiltRacer.GATE_STEP * 0.5); i < n; i += Math.floor(TiltRacer.GATE_STEP * 1.4)) {
      const t = this.track[i % n];
      const kind = kinds[Math.floor(i / 28) % kinds.length];
      const off = (i % 2 === 0 ? 0.32 : -0.32) * t.width;
      this.powerups.push({
        x: t.x + t.nx * off,
        y: t.y + t.ny * off,
        kind,
        active: true,
        respawnT: 0,
      });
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
    const { r } = ctx;
    // Машина — в нижней трети экрана: впереди видно больше, чем позади.
    const lead = (ctx.h * 0.24) / r.camZoom;
    const tx = this.x + Math.cos(this.heading) * lead;
    const ty = this.y + Math.sin(this.heading) * lead;
    r.camX = lerp(r.camX, tx, snap);
    r.camY = lerp(r.camY, ty, snap);
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) return;
    const { pen, r, audio } = ctx;
    this.t += dt;

    if (this.finished) {
      r.camZoom = damp(r.camZoom, 0.5, 0.5, dt);
      this.time += dt;
      if (this.time > 1.2) {
        this.shell.finish(ctx, {
          title: 'ВРЕМЯ ВЫШЛО', score: this.score,
          note: `${this.preset.name} · круг ${this.lap}`,
        });
      }
      return;
    }

    this.prevX = this.x; this.prevY = this.y;
    this.time += dt;
    const before = this.timeLeft;
    this.timeLeft -= dt;
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) audio.beep(false);
    if (this.timeLeft <= 0) { this.timeLeft = 0; this.finished = true; this.time = 0; audio.fail(); return; }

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
      this.vx += cs * throttle * TiltRacer.ENGINE * turbo * nitroBoost * dt;
      this.vy += sn * throttle * TiltRacer.ENGINE * turbo * nitroBoost * dt;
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
        if (!this.air && sgn >= -f.len && sgn < f.len) {
          if (vForward >= TiltRacer.JUMP_SPEED) {
            this.air = f; this.airT = 0;
            audio.pickup(); ctx.input.vibrate(15);
          } else {
            // не хватило разгона — в воду; машину ставят перед трамплином
            r.burst(this.x, this.y, 26, 260, '#8fd6ff', 0.7);
            r.popup(this.x, this.y - 30, 'В ВОДУ  −3 с', '#8fd6ff', 18);
            r.addShake(10); audio.fail(); ctx.input.vibrate(60);
            this.timeLeft = Math.max(1, this.timeLeft - 3);
            this.combo = 0;
            const n2 = this.track.length;
            const back = ((f.i - f.len - 16) % n2 + n2) % n2;
            this.progress += this.rel(back, this.nearest);
            this.nearest = back;
            const q = this.track[back];
            this.x = q.x; this.y = q.y; this.prevX = q.x; this.prevY = q.y;
            this.vx = 0; this.vy = 0; this.angVel = 0; this.steer = 0;
            this.heading = Math.atan2(-q.nx, q.ny);
            return;
          }
        } else if (this.air === f && (sgn >= f.len || sgn < -f.len - 2)) {
          this.air = null;
          this.score += 300; ctx.save.coins += 2;
          r.popup(this.x, this.y - 30, 'ПРЫЖОК +300', '#ffd166', 19);
          r.addShake(9); audio.thud(); ctx.input.vibrate(30);
          r.burst(this.x, this.y, 14, 160, '#b9bcc6', 0.5);
        }
      }
      if (f.kind === 'cross' && this.crossState() === 2 && sgn >= -3 && sgn <= 1 && vForward > 0) {
        // шлагбаум опущен: машина отлетает назад
        const q = this.track[f.i];
        const tx = q.ny, ty = -q.nx;
        this.vx = -tx * 130; this.vy = -ty * 130;
        this.x -= tx * 14; this.y -= ty * 14;
        this.score = Math.max(0, this.score - 150); this.combo = 0;
        r.popup(this.x, this.y - 26, 'ПЕРЕЕЗД ЗАКРЫТ  −150', '#ff8a5c', 15);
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
          r.popup(this.x, this.y - 30, `ДРИФТ +${Math.round(this.driftBank)}`, '#ffd166', this.driftBank > 400 ? 22 : 17);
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

    // --- обновления и сбор усилений -------------------------------------------
    if (this.nitroT > 0) this.nitroT = Math.max(0, this.nitroT - dt);
    if (this.shieldT > 0) this.shieldT = Math.max(0, this.shieldT - dt);
    if (this.magnetT > 0) this.magnetT = Math.max(0, this.magnetT - dt);

    const pickupRadius = this.magnetT > 0 ? 56 : 30;
    for (const p of this.powerups) {
      if (!p.active) {
        p.respawnT -= dt;
        if (p.respawnT <= 0) p.active = true;
        continue;
      }
      const pd = Math.hypot(this.x - p.x, this.y - p.y);
      if (pd < pickupRadius) {
        p.active = false;
        p.respawnT = 11;
        audio.pickup();
        ctx.input.vibrate(22);
        if (p.kind === 'nitro') {
          this.nitroT = 4.8;
          r.burst(p.x, p.y, 18, 220, '#4ae8ff', 0.6);
          r.popup(this.x, this.y - 32, '⚡ НИТРО-УСКОРЕНИЕ!', '#4ae8ff', 20);
        } else if (p.kind === 'shield') {
          this.shieldT = 6.0;
          r.burst(p.x, p.y, 18, 220, '#ffcc00', 0.6);
          r.popup(this.x, this.y - 32, '🛡️ СИЛОВОЙ ТАРАН!', '#ffcc00', 20);
        } else if (p.kind === 'magnet') {
          this.magnetT = 7.0;
          this.score += 250;
          ctx.save.coins += 2;
          r.burst(p.x, p.y, 18, 220, '#ff66cc', 0.6);
          r.popup(this.x, this.y - 32, '🧲 МАГНИТ ОЧКОВ ×2!', '#ff66cc', 20);
        }
      }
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

    for (const cone of this.cones) {
      if (cone.hit) continue;
      if ((cone.x - this.x) ** 2 + (cone.y - this.y) ** 2 < 24 * 24) {
        cone.hit = true;
        this.combo = 0;
        this.score = Math.max(0, this.score - 100);
        this.vx *= 0.8; this.vy *= 0.8;
        r.burst(cone.x, cone.y, 12, 180, '#ff8a3c', 0.5);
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
        for (const c of this.cones) c.hit = false;
        r.flash('#7dffb0', 0.22);
        r.popup(this.x, this.y - 40, `КРУГ ${this.lap}  +1000`, '#ffffff', 20);
        audio.win();
      }
    }

    // --- второй игрок / соперник ---------------------------------------------
    let rivalX = 0, rivalY = 0;
    let hasRival = false;

    if (duel.connected) {
      duel.reportPos(this.x, this.y, this.heading, {
        nitro: this.nitroT > 0,
        shield: this.shieldT > 0,
      });
      const o = duel.opp;
      if (o) {
        if (!this.ghost) this.ghost = { x: o.x, y: o.y, a: o.a };
        this.ghost.x = damp(this.ghost.x, o.x, 0.08, dt);
        this.ghost.y = damp(this.ghost.y, o.y, 0.08, dt);
        this.ghost.a += angleDiff(this.ghost.a, o.a) * (1 - Math.pow(2, -dt / 0.08));
        rivalX = this.ghost.x; rivalY = this.ghost.y;
        hasRival = true;
      }
    } else {
      // Автономный соперник для одиночной тренировки
      const nTrack = this.track.length;
      if (nTrack > 0) {
        this.botProgress += dt * 265;
        const botIdx = Math.floor(this.botProgress / 40) % nTrack;
        const bt = this.track[botIdx];
        const nextBt = this.track[(botIdx + 1) % nTrack];
        const botHeading = Math.atan2(nextBt.y - bt.y, nextBt.x - bt.x);
        const sideOff = Math.sin(this.t * 0.9) * (bt.width * 0.35);
        const bx = bt.x + bt.nx * sideOff;
        const by = bt.y + bt.ny * sideOff;
        if (!this.ghost) this.ghost = { x: bx, y: by, a: botHeading };
        this.ghost.x = damp(this.ghost.x, bx, 0.12, dt);
        this.ghost.y = damp(this.ghost.y, by, 0.12, dt);
        this.ghost.a += angleDiff(this.ghost.a, botHeading) * (1 - Math.pow(2, -dt / 0.1));
        rivalX = this.ghost.x; rivalY = this.ghost.y;
        hasRival = true;
      }
    }

    // Коллизия со вторым игроком / соперником
    if (hasRival && !inAir) {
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
          r.popup(this.x, this.y - 30, 'ТАРАН! +200', '#ffd166', 20);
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

    // --- камера за машиной -----------------------------------------------------
    r.camZoom = damp(r.camZoom, clamp(0.82 - speed / 2200, 0.62, 0.82), 0.4, dt);
    const targetRot = -(this.heading + Math.PI / 2);
    r.camRot += angleDiff(r.camRot, targetRot) * (1 - Math.pow(2, -dt / 0.13));
    this.placeCamera(ctx, 1 - Math.pow(2, -dt / 0.07));
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.clear('#143a1e');

    r.camera();

    // трава: фактура в мировых координатах, едет и вращается вместе с миром
    const R = Math.hypot(w, h) / r.camZoom;
    // Трава: редкие тёмные и светлые пятна в мировой сетке — по ним
    // чувствуется движение. Без текстур и паттернов: один путь, одна заливка.
    {
      const CELL = 110;
      const x0 = Math.floor((r.camX - R) / CELL), x1 = Math.ceil((r.camX + R) / CELL);
      const y0 = Math.floor((r.camY - R) / CELL), y1 = Math.ceil((r.camY + R) / CELL);
      for (const [mod, color] of [[0, '#0d2613'], [1, '#1b4425']] as const) {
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

    // застройка: дома и деревья за отбойником
    for (const d of this.decor) {
      if (Math.abs(d.x - r.camX) > R + 60 || Math.abs(d.y - r.camY) > R + 60) continue;
      if (d.kind === 0) {
        r.circle(d.x + 5, d.y + 6, 24 * d.s, 'rgba(0,0,0,0.28)');
        r.circle(d.x, d.y, 24 * d.s, '#1f5a2c');
        r.circle(d.x - 5 * d.s, d.y - 6 * d.s, 14 * d.s, '#2f7a3c');
      } else {
        const hw = 34 * d.s, hh = 24 * d.s;
        g.save(); g.translate(d.x, d.y); g.rotate(d.a);
        g.fillStyle = 'rgba(0,0,0,0.3)'; g.fillRect(-hw + 6, -hh + 7, hw * 2, hh * 2);
        g.fillStyle = ['#b5523a', '#6a7890', '#b89a5a'][d.kind - 1]; g.fillRect(-hw, -hh, hw * 2, hh * 2);
        g.fillStyle = 'rgba(0,0,0,0.22)'; g.fillRect(-hw, 0, hw * 2, hh);
        g.fillStyle = 'rgba(255,255,255,0.35)'; g.fillRect(-hw, -1, hw * 2, 2);
        g.fillStyle = '#3a3038'; g.fillRect(hw * 0.4, -hh * 0.7, 7, 7);
        g.restore();
      }
    }

    // река под мостами
    for (const f of this.feats) {
      if (f.kind === 'cross') continue;
      const q = this.track[f.i];
      if (Math.abs(q.x - r.camX) > R + 700 || Math.abs(q.y - r.camY) > R + 700) continue;
      const tx = q.ny, ty = -q.nx;
      const hl = f.len * 9.5 - 8, ext = q.width + TiltRacer.FENCE + 330;
      for (const [k, color] of [[1, '#c2b280'], [0.86, '#1c5f9c'], [0.5, '#2a78b8']] as const) {
        g.fillStyle = color;
        g.beginPath();
        g.moveTo(q.x + q.nx * ext + tx * hl * k, q.y + q.ny * ext + ty * hl * k);
        g.lineTo(q.x - q.nx * ext + tx * hl * k, q.y - q.ny * ext + ty * hl * k);
        g.lineTo(q.x - q.nx * ext - tx * hl * k, q.y - q.ny * ext - ty * hl * k);
        g.lineTo(q.x + q.nx * ext - tx * hl * k, q.y + q.ny * ext - ty * hl * k);
        g.fill();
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
      const vis = (i: number) => {
        const t = this.track[i];
        return Math.abs(t.x - r.camX) < R + 220 && Math.abs(t.y - r.camY) < R + 220;
      };
      let start = 0;
      while (start < n && vis(start)) start++;
      if (start >= n) runs.push(0, n);            // виден весь круг
      else {
        let a = -1;
        for (let k = 1; k <= n; k++) {
          const i = (start + k) % n;
          if (vis(i)) { if (a < 0) a = start + k - 1; }
          else if (a >= 0) { runs.push(a, start + k); a = -1; }
        }
      }
    }
    const edge = (i: number, side: number, extra: number) => {
      const t = this.track[((i % n) + n) % n];
      g.lineTo(t.x + t.nx * (t.width + extra) * side, t.y + t.ny * (t.width + extra) * side);
    };
    g.lineJoin = 'round';
    for (let q = 0; q < runs.length; q += 2) {
      const a = runs[q], b = runs[q + 1];
      // обочина и полотно — два полигона «левый край туда, правый обратно»
      // отбойник за обочиной
      g.strokeStyle = '#e9edf5'; g.lineWidth = 4;
      for (const side of [1, -1]) {
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, side, TiltRacer.FENCE + 14);
        g.stroke();
      }
      for (const [extra, color] of [[13, '#3d4a36'], [0, '#2a2d36']] as const) {
        g.fillStyle = color;
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, 1, extra);
        for (let i = b; i >= a; i--) edge(i, -1, extra);
        g.closePath();
        g.fill();
      }
      // поребрик: белая кромка, поверх — красные отрезки через три сегмента
      g.strokeStyle = '#e9edf5';
      g.lineWidth = 7;
      for (const side of [1, -1]) {
        g.beginPath();
        for (let i = a; i <= b; i++) edge(i, side, 0);
        g.stroke();
      }
      g.strokeStyle = '#e0453a';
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
      // осевая разметка
      g.strokeStyle = 'rgba(255,255,255,0.2)';
      g.lineWidth = 3;
      g.beginPath();
      for (let i = a; i < b; i++) {
        if (Math.floor((((i % n) + n) % n) / 3) % 2) continue;
        const t0 = this.track[((i % n) + n) % n], t1 = this.track[(i + 1) % n];
        g.moveTo(t0.x, t0.y); g.lineTo(t1.x, t1.y);
      }
      g.stroke();
    }

    this.drawFeats(ctx, R);

    // линия старта — шахматка поперёк полотна
    {
      const t0 = this.track[0];
      const tx = -t0.ny, ty = t0.nx;
      const cells = 10;
      for (let row = 0; row < 2; row++) {
        for (let c = 0; c < cells; c++) {
          const u0 = -t0.width + (c / cells) * t0.width * 2;
          const u1 = u0 + (t0.width * 2) / cells;
          const v0 = (row - 1) * 9, v1 = v0 + 9;
          g.fillStyle = (row + c) % 2 === 0 ? '#f2f4f8' : '#16181e';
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
      r.circle(cone.x + 2, cone.y + 3, 10, 'rgba(0,0,0,0.3)');
      r.circle(cone.x, cone.y, 10, '#ff7a2a');
      r.circle(cone.x, cone.y, 6.5, '#fff2e0');
      r.circle(cone.x, cone.y, 3.5, '#ff7a2a');
    }

    // улучшения на дороге
    for (const p of this.powerups) {
      if (!p.active) continue;
      if (Math.abs(p.x - r.camX) > R || Math.abs(p.y - r.camY) > R) continue;
      const bob = Math.sin(this.t * 4 + p.x * 0.1) * 3.5;
      const py = p.y + bob;
      const col = p.kind === 'nitro' ? '#4ae8ff' : p.kind === 'shield' ? '#ffcc00' : '#ff66cc';
      r.glow(p.x, py, 28, col, 0.55);
      r.circle(p.x, py, 14, 'rgba(15,22,35,0.88)');
      r.ring(p.x, py, 14, col, 2.2);
      r.text(p.kind === 'nitro' ? '⚡' : p.kind === 'shield' ? '🛡' : '🧲', p.x, py + 1, 13, col, 'center', 800);
    }

    r.drawParticles();

    // соперник (второй игрок или бот)
    if (this.ghost) {
      const gh = this.ghost;
      g.save(); g.translate(gh.x, gh.y); g.rotate(gh.a); g.scale(1.35, 1.35);
      r.roundRect(-17, -9, 38, 24, 6, 'rgba(0,0,0,0.32)');
      g.fillStyle = '#101116';
      g.fillRect(-15, -13.5, 9, 5); g.fillRect(-15, 8.5, 9, 5);
      g.fillRect(7, -13.5, 9, 5); g.fillRect(7, 8.5, 9, 5);
      const rivalCol = duel.connected ? '#00e5ff' : '#ff9f30';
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
      r.glow(gh.x, gh.y, 38, rivalCol, 0.4);
    }

    // ---- машина игрока ---------------------------------------------------------
    const ix = lerp(this.prevX, this.x, alpha);
    const iy = lerp(this.prevY, this.y, alpha);
    g.save();
    g.translate(ix, iy);
    g.rotate(this.heading);
    const lift = this.air ? Math.sin(Math.min(1, this.airT / 0.5) * Math.PI) : 0;
    g.scale(1.35 + lift * 0.5, 1.35 + lift * 0.5);
    // тень
    g.fillStyle = 'rgba(0,0,0,0.32)';
    r.roundRect(-17, -9, 38, 24, 6, 'rgba(0,0,0,0.32)');
    // свет фар
    g.fillStyle = 'rgba(255,240,190,0.09)';
    g.beginPath(); g.moveTo(18, -7); g.lineTo(100, -30); g.lineTo(100, 30); g.lineTo(18, 7); g.fill();
    g.beginPath(); g.moveTo(18, -6); g.lineTo(64, -18); g.lineTo(64, 18); g.lineTo(18, 6); g.fill();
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
    r.roundRect(-19, -10.5, 38, 21, 6, body);
    g.fillStyle = 'rgba(255,255,255,0.85)';
    g.fillRect(-19, -1.5, 38, 3);
    // стекло
    r.roundRect(-5, -8, 13, 16, 3.5, '#101a30');
    r.roundRect(-11, -7, 5, 14, 2, '#172544');
    // фары и стопы
    g.fillStyle = '#fff3c0';
    g.fillRect(16.5, -9, 2.5, 5); g.fillRect(16.5, 4, 2.5, 5);
    g.fillStyle = this.braking ? '#ff3030' : '#8a1c1c';
    g.fillRect(-19, -9, 2.5, 5); g.fillRect(-19, 4, 2.5, 5);
    g.restore();

    // пламя нитро и силовой купол
    if (this.shieldT > 0) {
      const shieldPulse = 0.65 + Math.sin(this.t * 8) * 0.35;
      r.glow(ix, iy, 54, '#ffcc00', shieldPulse * 0.45);
      r.ring(ix, iy, 32, '#ffe066', 2.5);
    }
    if (this.nitroT > 0) {
      const ncs = Math.cos(this.heading), nsn = Math.sin(this.heading);
      r.glow(ix - ncs * 26, iy - nsn * 26, 32, '#4ae8ff', 0.85);
      r.spawn(ix - ncs * 22, iy - nsn * 22, -ncs * 160 + (Math.random() - 0.5) * 40, -nsn * 160 + (Math.random() - 0.5) * 40, 0.35, 4.5, '#4ae8ff');
    }

    if (this.braking) {
      r.glow(ix - Math.cos(this.heading) * 26, iy - Math.sin(this.heading) * 26, 22, '#ff3030', 0.5);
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
      if (f.kind !== 'cross') {
        // перила моста по самой кромке
        g.strokeStyle = '#d8b25a'; g.lineWidth = 6; g.lineJoin = 'round';
        for (const side of [1, -1]) {
          g.beginPath();
          for (let i = f.i - f.len - 5; i <= f.i + f.len + 5; i++) {
            const t = at(i);
            g.lineTo(t.x + t.nx * (t.width + 6) * side, t.y + t.ny * (t.width + 6) * side);
          }
          g.stroke();
        }
      }
      if (f.kind === 'jump') {
        // разведённый пролёт: вода в разрыве и поднятые створки-трамплины
        const hl = f.len * 9.5 - 14, ext = q.width + 3;
        g.fillStyle = '#1c5f9c';
        g.beginPath();
        g.moveTo(q.x + q.nx * ext + tx * hl, q.y + q.ny * ext + ty * hl);
        g.lineTo(q.x - q.nx * ext + tx * hl, q.y - q.ny * ext + ty * hl);
        g.lineTo(q.x - q.nx * ext - tx * hl, q.y - q.ny * ext - ty * hl);
        g.lineTo(q.x + q.nx * ext - tx * hl, q.y + q.ny * ext - ty * hl);
        g.fill();
        const fwd = this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading);
        const ok = fwd >= TiltRacer.JUMP_SPEED;
        for (const dir of [-1, 1]) {
          const cx = q.x + tx * hl * dir, cy = q.y + ty * hl * dir;
          g.strokeStyle = '#f2c94c'; g.lineWidth = 9;
          g.beginPath();
          g.moveTo(cx + q.nx * ext, cy + q.ny * ext); g.lineTo(cx - q.nx * ext, cy - q.ny * ext);
          g.stroke();
        }
        // шевроны разгона: зелёные — скорости хватает, красные — нет
        g.strokeStyle = ok ? '#7dffb0' : '#ff6b6b'; g.lineWidth = 6; g.lineCap = 'round';
        g.globalAlpha = 0.55 + Math.sin(this.t * 9) * 0.35;
        g.beginPath();
        for (let k = 0; k < 4; k++) {
          const dd = -hl - 34 - k * 34;
          const cx = q.x + tx * dd, cy = q.y + ty * dd;
          const wv = q.width * 0.45;
          g.moveTo(cx + q.nx * wv - tx * 14, cy + q.ny * wv - ty * 14);
          g.lineTo(cx + tx * 12, cy + ty * 12);
          g.lineTo(cx - q.nx * wv - tx * 14, cy - q.ny * wv - ty * 14);
        }
        g.stroke();
        g.globalAlpha = 1; g.lineCap = 'butt';
      }
      if (f.kind === 'cross') {
        const st = this.crossState();
        const ext = q.width + TiltRacer.FENCE + 260;
        // насыпь и рельсы поперёк дороги
        g.strokeStyle = '#4a4038'; g.lineWidth = 30;
        g.beginPath(); g.moveTo(q.x + q.nx * ext, q.y + q.ny * ext); g.lineTo(q.x - q.nx * ext, q.y - q.ny * ext); g.stroke();
        g.strokeStyle = '#c8ccd6'; g.lineWidth = 3;
        g.beginPath();
        for (const o of [-8, 8]) {
          g.moveTo(q.x + q.nx * ext + tx * o, q.y + q.ny * ext + ty * o);
          g.lineTo(q.x - q.nx * ext + tx * o, q.y - q.ny * ext + ty * o);
        }
        g.stroke();
        // поезд идёт, пока шлагбаум опущен
        if (st === 2) {
          const k = ((this.t % 11) - 8) / 3;
          for (let c = 0; c < 4; c++) {
            const u = lerp(-ext - 300, ext + 300, k) - c * 112;
            const cx = q.x + q.nx * u, cy = q.y + q.ny * u;
            g.save(); g.translate(cx, cy); g.rotate(Math.atan2(q.ny, q.nx));
            r.roundRect(-52, -14, 104, 28, 5, c === 0 ? '#d04a3a' : '#3d5a8a');
            g.fillStyle = 'rgba(255,255,255,0.25)'; g.fillRect(-46, -3, 92, 6);
            g.restore();
          }
        }
        // шлагбаумы и светофоры перед путями
        const bx = q.x - tx * 34, by = q.y - ty * 34;
        const arm = st === 2 ? q.width * 0.96 : st === 1 ? q.width * 0.55 : 16;
        for (const side of [1, -1]) {
          const px = bx + q.nx * (q.width + 8) * side, py = by + q.ny * (q.width + 8) * side;
          g.strokeStyle = '#f2f4f8'; g.lineWidth = 6;
          g.beginPath(); g.moveTo(px, py); g.lineTo(px - q.nx * arm * side, py - q.ny * arm * side); g.stroke();
          g.strokeStyle = '#e0453a'; g.lineWidth = 6;
          g.beginPath();
          for (let u = 10; u < arm; u += 28) {
            g.moveTo(px - q.nx * u * side, py - q.ny * u * side);
            g.lineTo(px - q.nx * Math.min(arm, u + 12) * side, py - q.ny * Math.min(arm, u + 12) * side);
          }
          g.stroke();
          const on = st > 0 && Math.floor(this.t * 5) % 2 === (side > 0 ? 0 : 1);
          r.circle(px, py, 9, '#20232b');
          r.circle(px, py, 6, on ? '#ff3030' : '#5a1c1c');
          if (on) r.glow(px, py, 26, '#ff3030', 0.7);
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
    r.label(`круг ${this.lap}`, 18, 54, 12, '#7dffb0');
    let badgeY = 70;
    if (this.nitroT > 0) {
      r.label(`⚡ НИТРО ${this.nitroT.toFixed(1)}с`, 18, badgeY, 11, '#4ae8ff', 'left', 800);
      badgeY += 15;
    }
    if (this.shieldT > 0) {
      r.label(`🛡 ТАРАН ${this.shieldT.toFixed(1)}с`, 18, badgeY, 11, '#ffcc00', 'left', 800);
      badgeY += 15;
    }
    if (this.magnetT > 0) {
      r.label(`🧲 МАГНИТ ${this.magnetT.toFixed(1)}с`, 18, badgeY, 11, '#ff66cc', 'left', 800);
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
    } else if (fwd < -4) r.label('R', w / 2, cy, 22, '#ff9f6b', 'center', 800);
    else if (this.driftBank > 4) {
      const heat = clamp(this.driftBank / 500, 0, 1);
      r.juice('ДРИФТ', w / 2, cy - 4, 20, heat > 0.6 ? '#ff9f43' : '#ffd166', heat);
      r.juice(`+${Math.round(this.driftBank)}`, w / 2, cy + 24 + heat * 6, 17, '#ffffff', heat);
    }
    if (this.shell.phase === 'playing' && this.time < 5 && this.pedal < 0.1) {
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
      if (this.ghost && duel.connected) r.circle(mx + (this.ghost.x - b.minX) * ms, my + (this.ghost.y - b.minY) * ms, 3, '#5ad2ff');
      r.circle(mx + (this.x - b.minX) * ms, my + (this.y - b.minY) * ms, 3.5, '#ff5a5a');
    }

    r.restore();
    this.shell.render(ctx);
  }
}
