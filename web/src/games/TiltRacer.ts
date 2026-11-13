import { Scene, SceneContext, persist } from '../core/Engine';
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
  private noise = makeNoise1D(11);
  private rng = makeRng(11);

  // Геометрия трассы не меняется за заезд — собираем контуры один раз.
  private roadPath = new Path2D();
  private edgeL = new Path2D();
  private edgeR = new Path2D();
  private centerPath = new Path2D();
  private grass: CanvasPattern | null = null;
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
  private braking = false;

  private time = 0;
  private score = 0;
  private combo = 0;
  private best = 0;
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

  private shell = new Shell('race', () => this.restart(), {
    title: 'TILT RACER', color: '#7dffb0',
    hints: [
      'перо влево / вправо — руль, он остаётся где поставил',
      'перо вниз — газ, вверх — тормоз и задний ход',
      'кнопка стилуса — ручник, за занос идут очки',
      'проезжай ворота по порядку: каждые дают время',
    ],
  });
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
    const idx = (((ctx.save.trackIndex ?? 0) % count) + count) % count;
    this.preset = TiltRacer.TRACKS[idx];
    ctx.save.trackIndex = (idx + 1) % count;
    persist(ctx.save);

    this.noise = makeNoise1D(this.preset.seed);
    this.rng = makeRng(this.preset.seed);
    this.buildTrack();
    if (!this.grass) this.grass = this.makeGrass(ctx);

    const p = this.track[0];
    this.x = p.x; this.y = p.y;
    this.prevX = p.x; this.prevY = p.y;
    this.vx = 0; this.vy = 0;
    this.heading = Math.atan2(this.track[1].y - p.y, this.track[1].x - p.x);
    this.angVel = 0; this.drift = 0; this.nearest = 0;
    this.progress = 0; this.nextGate = 0; this.lap = 1; this.wrongWay = 0;
    this.offTrack = false; this.braking = false;
    this.skidHead = 0; this.skidCount = 0;
    this.steer = 0; this.pedal = 0;
    this.time = 0; this.score = 0; this.combo = 0; this.finished = false;
    this.timeLeft = 40;
    this.best = ctx.save.best[this.name] ?? 0;
    ctx.r.camZoom = 0.8;
    ctx.r.camRot = -(this.heading + Math.PI / 2);
    this.placeCamera(ctx, 1);
    this.shell.begin(ctx);
  }

  /** Мелкая фактура травы: без неё на обочине не чувствуется движение. */
  private makeGrass(ctx: SceneContext): CanvasPattern | null {
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d')!;
    g.fillStyle = '#12301a';
    g.fillRect(0, 0, 128, 128);
    const rng = makeRng(5);
    for (let i = 0; i < 260; i++) {
      const s = 2 + rng() * 5;
      g.fillStyle = rng() < 0.5 ? 'rgba(40,96,48,0.55)' : 'rgba(8,26,14,0.5)';
      g.fillRect(rng() * 128, rng() * 128, s, s * 0.6);
    }
    return ctx.r.ctx.createPattern(c, 'repeat');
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

    // Контуры. Каждый край замыкается сам на себя: раньше полотно шло одним
    // полигоном «туда-обратно», и между последней и первой точкой оставалась
    // незакрашенная щель поперёк дороги — прямо на старте.
    this.edgeL = new Path2D();
    this.edgeR = new Path2D();
    this.centerPath = new Path2D();
    for (let i = 0; i <= n; i++) {
      const t = this.track[i % n];
      const lx = t.x + t.nx * t.width, ly = t.y + t.ny * t.width;
      const rx = t.x - t.nx * t.width, ry = t.y - t.ny * t.width;
      if (i === 0) { this.edgeL.moveTo(lx, ly); this.edgeR.moveTo(rx, ry); this.centerPath.moveTo(t.x, t.y); }
      else { this.edgeL.lineTo(lx, ly); this.edgeR.lineTo(rx, ry); this.centerPath.lineTo(t.x, t.y); }
    }
    this.edgeL.closePath(); this.edgeR.closePath(); this.centerPath.closePath();
    this.roadPath = new Path2D();
    this.roadPath.addPath(this.edgeL);
    this.roadPath.addPath(this.edgeR);

    for (let i = 0; i < n; i += 9) {
      // Первые сегменты оставляем чистыми: машина стартует в track[0],
      // и конус рядом означал бы штраф ещё до первого поворота.
      if (i < 50 || i > n - 12) continue;
      const t = this.track[i];
      if (this.rng() < this.preset.cones) {
        const off = (this.rng() * 2 - 1) * (t.width * 0.7);
        this.cones.push({ x: t.x + t.nx * off, y: t.y + t.ny * off, hit: false });
      }
    }
    // Ворота: первые — через шаг от старта, последние — на линии финиша.
    for (let i = TiltRacer.GATE_STEP; i <= n; i += TiltRacer.GATE_STEP) {
      const t = this.track[i % n];
      this.gates.push({ i, x: t.x, y: t.y, nx: t.nx, ny: t.ny, w: t.width });
    }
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
    // Перо вниз (экранный +Y) — газ.
    this.pedal = clamp(this.pedal + d.dy * TiltRacer.PEDAL_GAIN, -1, 1);

    const throttle = clamp(this.pedal, 0, 1);
    const brake = clamp(-this.pedal, 0, 1);
    const handbrake = pen.button;

    // --- ориентация ---------------------------------------------------------
    const fwdSpeed = this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading);
    // Руль работает только на ходу: стоящая машина не вращается на месте.
    const steerAuth = clamp(Math.abs(fwdSpeed) / 160, 0, 1);
    // На большой скорости руль чуть «тяжелеет» — меньше срывов на прямой.
    const highSpeed = 1 - clamp((Math.abs(fwdSpeed) - 260) / 400, 0, 0.3);
    const steerTarget = this.steer * TiltRacer.STEER * steerAuth * highSpeed * Math.sign(fwdSpeed || 1);
    this.angVel = damp(this.angVel, steerTarget * (handbrake ? 1.25 : 1), handbrake ? 0.05 : 0.09, dt);
    this.heading += this.angVel * dt;

    // --- тяга ----------------------------------------------------------------
    const cs = Math.cos(this.heading), sn = Math.sin(this.heading);
    this.vx += cs * throttle * TiltRacer.ENGINE * dt;
    this.vy += sn * throttle * TiltRacer.ENGINE * dt;

    this.braking = false;
    if (brake > 0.02) {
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
      const cap = fwdSpeed < -1 ? TiltRacer.MAX_REVERSE : TiltRacer.MAX_SPEED;
      if (sp > cap) { this.vx = this.vx / sp * cap; this.vy = this.vy / sp * cap; }
    }

    // --- разложение скорости на продольную и поперечную -----------------------
    let vForward = this.vx * cs + this.vy * sn;
    let vLateral = -this.vx * sn + this.vy * cs;

    const gripSide = handbrake ? TiltRacer.GRIP_SIDE_DRIFT : TiltRacer.GRIP_SIDE;
    vForward *= Math.exp(-(TiltRacer.ROLL_DRAG + (handbrake ? 0.5 : 0)) * dt);
    vLateral *= Math.exp(-gripSide * dt);  // вот здесь и рождается занос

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
    this.offTrack = dist > t.width + 6;
    if (this.offTrack) {
      // Съезд на обочину — резкая потеря скорости, а не мгновенный конец.
      const over = clamp((dist - t.width) / 100, 0.15, 1);
      const k = Math.exp(-2.6 * over * dt);
      this.vx *= k; this.vy *= k;
      this.combo = 0;
      if (speed > 120 && Math.random() < 0.5) {
        r.spawn(this.x - cs * 14, this.y - sn * 14, (Math.random() - 0.5) * 120, (Math.random() - 0.5) * 120,
          0.5, 3.5, '#7a6a48', { additive: false });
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
      this.score += this.drift * speed * dt * 0.1 * (1 + this.combo * 0.1);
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
    r.clear('#12301a');

    r.camera();

    // трава: фактура в мировых координатах, едет и вращается вместе с миром
    const R = Math.hypot(w, h) / r.camZoom;
    if (this.grass) {
      g.fillStyle = this.grass;
      g.fillRect(r.camX - R, r.camY - R, R * 2, R * 2);
    }

    // обочина — светлая полоса шире полотна
    g.lineJoin = 'round';
    g.strokeStyle = '#3d4a36';
    g.lineWidth = 26;
    g.stroke(this.edgeL); g.stroke(this.edgeR);

    g.fillStyle = '#2a2d36';
    g.fill(this.roadPath, 'evenodd');

    // поребрики: белая линия и красный пунктир поверх
    g.strokeStyle = '#e9edf5';
    g.lineWidth = 7;
    g.stroke(this.edgeL); g.stroke(this.edgeR);
    g.strokeStyle = '#e0453a';
    g.setLineDash([22, 22]);
    g.stroke(this.edgeL); g.stroke(this.edgeR);

    // осевая разметка
    g.strokeStyle = 'rgba(255,255,255,0.2)';
    g.lineWidth = 3;
    g.setLineDash([26, 34]);
    g.stroke(this.centerPath);
    g.setLineDash([]);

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

    // следы шин ложатся на полотно, до конусов и ворот
    g.lineCap = 'round';
    g.lineWidth = 5;
    for (let k = 0; k < this.skidCount; k++) {
      const sk = this.skid[(this.skidHead - 1 - k + TiltRacer.MAX_SKID * 2) % TiltRacer.MAX_SKID];
      if (!sk) continue;
      const fade = (1 - k / TiltRacer.MAX_SKID) * 0.5;
      g.strokeStyle = `rgba(12,12,16,${fade * sk.w})`;
      const nx = Math.cos(sk.a + Math.PI / 2) * 9;
      const ny = Math.sin(sk.a + Math.PI / 2) * 9;
      const bx = Math.cos(sk.a) * 14, by = Math.sin(sk.a) * 14;
      g.beginPath();
      g.moveTo(sk.x + nx - bx, sk.y + ny - by);
      g.lineTo(sk.x + nx - bx * 1.7, sk.y + ny - by * 1.7);
      g.moveTo(sk.x - nx - bx, sk.y - ny - by);
      g.lineTo(sk.x - nx - bx * 1.7, sk.y - ny - by * 1.7);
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
      g.setLineDash(next ? [] : [10, 12]);
      g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
      g.setLineDash([]);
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

    r.drawParticles();

    // ---- машина ----------------------------------------------------------------
    const ix = lerp(this.prevX, this.x, alpha);
    const iy = lerp(this.prevY, this.y, alpha);
    g.save();
    g.translate(ix, iy);
    g.rotate(this.heading);
    g.scale(1.35, 1.35);
    // тень
    g.fillStyle = 'rgba(0,0,0,0.32)';
    r.roundRect(-17, -9, 38, 24, 6, 'rgba(0,0,0,0.32)');
    // свет фар
    g.globalCompositeOperation = 'lighter';
    const beam = g.createLinearGradient(18, 0, 110, 0);
    beam.addColorStop(0, 'rgba(255,240,190,0.22)');
    beam.addColorStop(1, 'rgba(255,240,190,0)');
    g.fillStyle = beam;
    g.beginPath(); g.moveTo(18, -7); g.lineTo(110, -34); g.lineTo(110, 34); g.lineTo(18, 7); g.fill();
    g.globalCompositeOperation = 'source-over';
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
    const body = this.drift > 0.4 ? '#ffd166' : '#f04e4e';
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
    if (this.braking) {
      r.glow(ix - Math.cos(this.heading) * 26, iy - Math.sin(this.heading) * 26, 22, '#ff3030', 0.5);
    }

    r.drawPopups();
    r.restore();

    this.hud(ctx);
  }

  private hud(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.ui();
    r.vignette(0.35);

    r.label(`${Math.floor(this.score)}`, 18, 30, 28, '#ffffff', 'left', 800);
    r.label(`рекорд ${this.best}`, 18, 55, 12, '#a9bde8');
    r.label(`${this.preset.name} · круг ${this.lap}`, 18, 74, 12, '#7dffb0');

    // время — по центру сверху, главное число заезда
    const low = this.timeLeft < 8;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 16, tw, 7, this.timeLeft / 60, low ? '#ff6b6b' : '#7dffb0', 'rgba(8,12,26,0.6)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 40, low ? 24 : 20, low ? '#ff6b6b' : '#ffffff', 'center', 800);
    if (this.combo > 1) r.label(`ворота ×${this.combo}`, w / 2, 62, 13, '#7dffb0', 'center');

    const sp = Math.hypot(this.vx, this.vy) * 0.45;
    r.label(`${Math.round(sp)}`, w - 70, 28, 24, '#8fd6ff', 'right', 800);
    r.label('км/ч', w - 70, 48, 10.5, '#8fa5d8', 'right');

    // Передача: задний ход надо видеть, иначе непонятно, почему едешь назад.
    const fwd = this.vx * Math.cos(this.heading) + this.vy * Math.sin(this.heading);
    const cy = h * 0.3;
    if (this.wrongWay > 1) r.label('РАЗВЕРНИСЬ', w / 2, cy, 22, '#ff8a5c', 'center', 800);
    else if (fwd < -4) r.label('ЗАДНИЙ ХОД', w / 2, cy, 16, '#ff9f6b', 'center');
    else if (this.offTrack) r.label('ОБОЧИНА', w / 2, cy, 16, '#e8c58a', 'center');
    else if (this.drift > 0.4) r.label('ДРИФТ', w / 2, cy, 22, '#ffd166', 'center', 800);
    if (this.shell.phase === 'playing' && this.time < 5 && Math.abs(this.pedal) < 0.1) {
      r.label('перо вниз — газ', w / 2, h * 0.42, 15, '#ffffff', 'center');
    }

    // Положение рычагов: они не самоцентрируются, поэтому игрок должен
    // видеть, где они стоят, — иначе легко потерять ноль.
    const gx = 18, gy = h - 46, gw = 110;
    r.panel(gx - 8, gy - 12, gw + 62, 44, 10, 0.45);
    r.roundRect(gx, gy, gw, 6, 3, 'rgba(255,255,255,0.16)');
    r.roundRect(gx + gw / 2 - 0.5, gy - 2, 1, 10, 0, 'rgba(255,255,255,0.4)');
    r.roundRect(gx + gw / 2 - 3 + this.steer * (gw / 2 - 3), gy - 3, 6, 12, 3, '#5ad2ff');
    r.text('руль', gx + gw + 8, gy + 3, 10.5, '#a9bde8');
    r.roundRect(gx, gy + 16, gw, 6, 3, 'rgba(255,255,255,0.16)');
    r.roundRect(gx + gw / 2 - 0.5, gy + 14, 1, 10, 0, 'rgba(255,255,255,0.4)');
    r.roundRect(gx + gw / 2 - 3 + this.pedal * (gw / 2 - 3), gy + 13, 6, 12, 3,
      this.pedal >= 0 ? '#7dffb0' : '#ff8a5c');
    r.text(this.pedal >= 0 ? 'газ' : 'тормоз', gx + gw + 8, gy + 19, 10.5, '#a9bde8');

    // мини-карта
    const b = this.bounds;
    const ms = Math.min(96 / (b.maxX - b.minX), 70 / (b.maxY - b.minY));
    const mw = (b.maxX - b.minX) * ms, mh = (b.maxY - b.minY) * ms;
    const mx = w - mw - 22, my = h - mh - 22;
    r.panel(mx - 10, my - 10, mw + 20, mh + 20, 10, 0.45);
    g.save();
    g.translate(mx, my);
    g.scale(ms, ms);
    g.translate(-b.minX, -b.minY);
    g.strokeStyle = 'rgba(220,230,255,0.75)';
    g.lineWidth = 2.5 / ms;
    g.stroke(this.centerPath);
    const gate = this.gates[this.nextGate];
    r.circle(gate.x, gate.y, 3 / ms, '#7dffb0');
    r.circle(this.x, this.y, 3.5 / ms, '#ff5a5a');
    g.restore();

    r.restore();
    this.shell.render(ctx);
  }
}
