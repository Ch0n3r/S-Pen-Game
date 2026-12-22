import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { Scene, SceneContext, owns } from '../core/Engine';
import { skinColor } from '../core/Shop';
import { Shell } from '../core/Shell';
import { angleDiff, clamp, compact, damp, fbm, lerp, makeNoise1D, makeRng, mixHex, TAU } from '../core/math';
import { PALETTE } from '../core/Theme';

interface Ring { x: number; y: number; r: number; taken: boolean; missed: boolean; }
/** Камень. amp > 0 — он ходит вверх-вниз вокруг baseY. */
interface Rock { x: number; y: number; baseY: number; amp: number; phase: number; r: number; spin: number; rot: number; dead: boolean; }
/** Вращающаяся перекладина: ось в середине коридора, пролетать надо в просвет. */
interface Spinner { x: number; y: number; len: number; rot: number; spin: number; }

/** Локация: набор цветов. Сменяются каждые ZONE_LEN пикселей пути. */
interface Zone { name: string; sky: [string, string, string]; far: [string, string]; rock: [string, string]; rim: string; stone: string; sun: string; mote: string; }
const ZONES: Zone[] = [
  { get name() { return t('НОЧНОЙ КАНЬОН'); }, sky: ['#060818', '#0d1533', '#1a2a5c'], far: ['#0d1536', '#131d47'], rock: ['#1a2a5e', '#0c1434'], rim: '#6f8fe0', stone: '#46578f', sun: '#8fa8ff', mote: '#ffffff' },
  { get name() { return t('ЛАВОВЫЕ ПЕЩЕРЫ'); }, sky: ['#140406', '#3a0d0a', '#7a2a10'], far: ['#240a0a', '#3a1210'], rock: ['#3a1512', '#150606'], rim: '#ff8a3c', stone: '#6a3a30', sun: '#ff7a3c', mote: '#ffb347' },
  { get name() { return t('ЛЕДНИК'); }, sky: ['#0a2038', '#2a5f86', '#a8d8ea'], far: ['#1d4666', '#2f6a8e'], rock: ['#3f7fa6', '#173450'], rim: '#e6fbff', stone: '#8fc4dc', sun: '#ffffff', mote: '#ffffff' },
  { get name() { return t('РАССВЕТ'); }, sky: ['#2a1c4a', '#7a3f70', '#e08a52'], far: ['#4a2c5e', '#5e3464'], rock: ['#3b2748', '#1c1226'], rim: '#ffb07a', stone: '#6a4a5e', sun: '#ffb070', mote: '#ffe2b0' },
];
interface Orb { x: number; y: number; taken: boolean; }
type Pickup = Ring | Orb;
type PickupKind = 'ring' | 'orb';
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * SKY DRIFTER — самолёт в процедурном каньоне.
 *
 * Управление:
 *   наклон вперёд/назад  — набор и снижение
 *   наклон влево/вправо  — сбросить или прибавить ход
 *   кнопка стилуса       — форсаж (греется, нужен отпуск)
 *
 * Наклон задаёт вертикальную СКОРОСТЬ, к которой самолёт плавно приходит.
 * Раньше он задавал ускорение почти без сопротивления: машина продолжала
 * набирать высоту секундами после того, как перо вернули в нейтраль, и её
 * приходилось «ловить» встречным наклоном. Теперь отпустил — выровнялся.
 */
export class SkyDrifter implements Scene {
  name = 'sky';

  private noiseTop = makeNoise1D(1);
  private noiseBot = makeNoise1D(2);
  private rng = makeRng(3);
  private courseRng = this.rng;

  // самолёт
  private px = 0; private py = 0;
  private vy = 0;
  private roll = 0;          // визуальный крен
  private heading = 0;       // направление носа, рад
  private speed = 0;
  private prevX = 0; private prevY = 0; // для интерполяции отрисовки
  private prevHeading = 0;
  private camX = 0; private camY = 0;
  private prevCamX = 0; private prevCamY = 0;

  private heat = 0;          // 0..1, форсаж
  private overheated = false;
  private boosting = false;
  private shield = 0;        // сколько ударов ещё выдержит
  /** Рычаги: тангаж и ход. Держатся там, куда их поставили. */
  private leverX = 0; private leverY = 0;
  private shieldFlash = 0;

  private rings: Ring[] = [];
  private rocks: Rock[] = [];
  private spinners: Spinner[] = [];
  private zoneBanner = 0;
  private lastZone = 0;
  private orbs: Orb[] = [];
  private distance = 0;
  private score = 0;
  private combo = 1;
  private comboTimer = 0;
  private alive = true;
  private deadTimer = 0;
  private crashReason = '';
  private spawnCursor = 0;
  private lastOrbAt = 0;
  private lastSpinnerAt = 0;
  private t = 0;
  /** Звёзды дальнего плана. Хранятся в мировых координатах и зацикливаются
   *  по мере полёта — так не нужен бесконечный массив. */
  private stars: { x: number; y: number; z: number }[] = [];
  private motes: { x: number; y: number; r: number; z: number; phase: number }[] = [];

  // Кольцевой буфер декоративных инверсионных следов (без аллокаций в кадре).
  private static readonly TRAIL_LEN = 32;
  private trailX = new Float32Array(SkyDrifter.TRAIL_LEN);
  private trailY = new Float32Array(SkyDrifter.TRAIL_LEN);
  private trailTopX = new Float32Array(SkyDrifter.TRAIL_LEN);
  private trailTopY = new Float32Array(SkyDrifter.TRAIL_LEN);
  private trailBotX = new Float32Array(SkyDrifter.TRAIL_LEN);
  private trailBotY = new Float32Array(SkyDrifter.TRAIL_LEN);
  private trailBoost = new Uint8Array(SkyDrifter.TRAIL_LEN);
  private trailHead = 0;
  private trailCount = 0;
  private shell = new Shell('sky', () => this.restart(), () => this.revive());
  private ctxRef: SceneContext | null = null;
  private rival = { x: 0, y: 0, tx: 0, ty: 0, heading: 0, th: 0, alive: true, boost: false, shield: 0, at: -Infinity, seq: -1 };
  private duelSeed = 0;
  private flight = { b: false, sh: 0, seed: 0, seq: 0 };
  private claimed = new Set<number>();
  private pending = new Map<number, Pickup>();
  private drafting = false;
  private draftTimer = 0;

  /** Сколько мира впереди старта держим пустым, px. */
  private static readonly SAFE_ZONE = 900;
  private static readonly COLUMN_ORIGIN = 200;
  private static readonly COLUMN_STEP = 170;
  private static readonly ORB_GAP = 2600;

  private static readonly BASE_SPEED = 250;
  private static readonly BOOST_SPEED = 480;
  /** Угол тангажа при полном наклоне, рад (~66°). */
  private static readonly MAX_PITCH = 1.15;
  /** Насколько наклон вбок меняет ход относительно крейсерского. */
  private static readonly SPEED_RANGE = 190;
  private static readonly MIN_SPEED = 95;
  private static readonly ZONE_LEN = 9000;
  /** Сколько движения пера (в долях экрана) даёт полный ход рычага. */
  private static readonly LEVER_GAIN = 3.6;
  private static readonly SEG = 40;           // шаг сэмплирования каньона, px
  private static readonly HULL = 12;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
    if (duel.connected) duel.on(this.onDuelMessage);
  }

  exit() {
    duel.off(this.onDuelMessage);
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    // В игре вдвоём пещера общая: оба летят по одному и тому же зерну.
    const seed = duel.connected ? duel.seed : (Date.now() & 0xffff) || 7;
    this.noiseTop = makeNoise1D(seed);
    this.noiseBot = makeNoise1D(seed ^ 0x9e37);
    this.rng = makeRng(seed);
    this.duelSeed = duel.connected ? seed : 0;
    // Never let exhaust, drafting, or a pilot's shield change the shared spawn stream.
    this.courseRng = duel.connected ? makeRng(seed ^ 0x3c6e) : this.rng;
    if (duel.connected) this.t = 0;
    this.flight.seed = this.duelSeed;
    this.flight.seq = 0;
    this.claimed.clear();
    this.pending.clear();

    // Старт строго по центру коридора: раньше самолёт появлялся на y=0,
    // а коридор в этой точке мог быть смещён шумом — и раунд начинался
    // мгновенным ударом о скалу.
    this.px = 0;
    this.py = this.mid(0);
    this.prevX = this.px; this.prevY = this.py;
    this.prevHeading = this.heading;
    this.prevCamX = this.camX;
    this.prevCamY = this.camY;
    this.vy = 0;
    this.heading = 0; this.roll = 0; this.speed = SkyDrifter.BASE_SPEED;
    this.heat = 0; this.overheated = false; this.boosting = false;
    this.leverX = 0; this.leverY = 0;
    this.shield = owns(ctx.save, 'perk_shield') ? 2 : 1; this.shieldFlash = 0;
    this.rings.length = 0; this.rocks.length = 0; this.orbs.length = 0; this.spinners.length = 0;
    this.zoneBanner = 0; this.lastZone = 0;
    this.stars.length = 0;
    for (let i = 0; i < 120; i++) {
      this.stars.push({ x: this.rng() * 2400, y: this.rng(), z: 0.1 + this.rng() * 0.4 });
    }
    this.motes.length = 0;
    const decorRng = makeRng(seed ^ 0x51a7);
    for (let i = 0; i < 28; i++) {
      this.motes.push({
        x: decorRng() * 2400,
        y: decorRng(),
        r: 1.2 + decorRng() * 2.2,
        z: 0.28 + decorRng() * 0.25,
        phase: decorRng() * TAU,
      });
    }
    this.trailHead = 0;
    this.trailCount = 0;
    this.distance = 0; this.score = 0; this.combo = 1; this.comboTimer = 0;
    this.alive = true; this.deadTimer = 0; this.spawnCursor = SkyDrifter.COLUMN_ORIGIN; this.lastOrbAt = 0; this.lastSpinnerAt = 0;
    this.rival.x = 0;
    this.rival.y = 0;
    this.rival.tx = 0;
    this.rival.ty = 0;
    this.rival.heading = 0;
    this.rival.th = 0;
    this.rival.alive = true;
    this.rival.boost = false;
    this.rival.shield = 0;
    this.rival.at = -Infinity;
    this.rival.seq = -1;
    this.drafting = false;
    this.draftTimer = 0;

    this.prevHeading = this.heading;
    this.camX = this.px + 180;
    this.camY = this.py;
    this.prevCamX = this.camX;
    this.prevCamY = this.camY;
    ctx.r.camX = this.camX;
    ctx.r.camY = this.camY;
    ctx.r.camZoom = 1;
    ctx.r.camRot = 0;
    this.generateAhead(ctx);
    this.shell.score = () => this.score;
    this.shell.begin(ctx);
  }

  /** Осевая линия туннеля. Чем дальше, тем сильнее его «ломает» по вертикали:
   *  пологий каньон превращается в крутые подъёмы и провалы. */
  private mid(x: number) {
    const steep = clamp((x - 2500) / 26000, 0, 1);
    return fbm(this.noiseTop, x * 0.0016, 4) * (220 + steep * 520);
  }

  private halfWidth(x: number) {
    // Каньон сужается с дистанцией, но не до непроходимого: раньше к 60 км
    // щель становилась уже самолёта с камнем — проигрыш без вариантов.
    const tighten = clamp(1 - x / 70000, 0.6, 1);
    // Ширина меряется по вертикали, а на крутом склоне проход «поперёк» уже.
    // Растягиваем её по уклону, чтобы просвет оставался тем же.
    // Уклон берём по широкой базе: по узкой он скачет, и стены идут «пилой».
    const slope = (this.mid(x + 150) - this.mid(x - 150)) / 300;
    const stretch = Math.min(Math.sqrt(1 + slope * slope), 1.9);
    return (205 + fbm(this.noiseBot, x * 0.0027 + 50, 3) * 65) * tighten * stretch;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    const playing = this.shell.update(ctx, dt);
    const liveRival = this.hasLiveRival();
    if (liveRival) {
      this.rival.x = damp(this.rival.x, this.rival.tx, 0.06, dt);
      this.rival.y = damp(this.rival.y, this.rival.ty, 0.06, dt);
      this.rival.heading = damp(this.rival.heading, this.rival.heading + angleDiff(this.rival.heading, this.rival.th), 0.06, dt);
    }
    this.drafting = false;
    if (!playing) return;
    const { pen, r, audio } = ctx;
    this.t += dt;

    if (!this.alive) {
      this.deadTimer += dt;
      r.camZoom = damp(r.camZoom, 1.35, 0.4, dt);
      if (this.deadTimer > 1.2) {
        this.shell.finish(ctx, {
          title: this.crashReason,
          score: this.score,
          note: t("{0} км", { 0: ((this.distance / 1000).toFixed(2)) }),
        });
      }
      return;
    }

    this.prevX = this.px; this.prevY = this.py;
    this.prevHeading = this.heading;
    this.prevCamX = this.camX;
    this.prevCamY = this.camY;

    // --- форсаж с перегревом ---------------------------------------------
    const wantBoost = pen.button && !this.overheated;
    if (wantBoost && !this.boosting) audio.boost();
    if (duel.connected && wantBoost !== this.boosting) {
      duel.sendEvent({ e: 'boost', b: wantBoost, seed: this.duelSeed, seq: ++this.flight.seq });
    }
    this.boosting = wantBoost;
    if (wantBoost) {
      this.heat = clamp(this.heat + dt * (owns(ctx.save, 'sky_cool') ? 0.26 : 0.4), 0, 1);
      if (this.heat >= 1) { this.overheated = true; audio.fail(); r.addShake(6); ctx.input.vibrate(40); }
    } else {
      this.heat = clamp(this.heat - dt * 0.32, 0, 1);
      if (this.overheated && this.heat < 0.3) this.overheated = false;
    }

    // --- управление --------------------------------------------------------
    // Наклон пера — это ТАНГАЖ: нос вверх или вниз. Скорость остаётся той же
    // и просто раскладывается по курсу. Раньше наклон задавал вертикальную
    // скорость отдельно от хода: на самом малом ходу самолёт всё равно
    // взмывал свечкой.
    // Рычаги набираются движением пера и остаются на месте: вверх-вниз —
    // тангаж, влево-вправо — ход. Наклон пера больше не используется: он сам
    // возвращался к нулю, и держать курс приходилось постоянным движением.
    const d = ctx.input.consumeDelta();
    this.leverY = clamp(this.leverY + d.dy * SkyDrifter.LEVER_GAIN, -1, 1);
    this.leverX = clamp(this.leverX + d.dx * SkyDrifter.LEVER_GAIN, -1, 1);
    this.heading = damp(this.heading, this.leverY * SkyDrifter.MAX_PITCH, 0.09, dt);

    // Горизонталь: наклон вбок сдвигает целевую скорость относительно потока.
    const cruise = wantBoost ? SkyDrifter.BOOST_SPEED : SkyDrifter.BASE_SPEED + Math.min(this.distance / 400, 70);
    const target = cruise + this.leverX * SkyDrifter.SPEED_RANGE;
    this.speed = damp(this.speed, target, wantBoost ? 0.16 : 0.28, dt);
    this.speed = Math.max(this.speed, SkyDrifter.MIN_SPEED);

    this.px += Math.cos(this.heading) * this.speed * dt;
    this.vy = Math.sin(this.heading) * this.speed;
    this.py += this.vy * dt;
    this.distance = this.px;

    // Нос смотрит туда, куда самолёт реально летит.
    this.roll = damp(this.roll, this.leverY * 0.8, 0.1, dt);
    this.shieldFlash = Math.max(0, this.shieldFlash - dt);

    // --- мир ---------------------------------------------------------------
    this.generateAhead(ctx);
    const behind = this.px - 500;
    compact(this.rings, (o) => o.x >= behind);
    compact(this.rocks, (o) => o.x >= behind && !o.dead);
    compact(this.spinners, (o) => o.x >= behind);
    for (const sp of this.spinners) sp.rot += sp.spin * dt;
    this.zoneBanner = Math.max(0, this.zoneBanner - dt);
    const zone = Math.floor(this.px / SkyDrifter.ZONE_LEN);
    if (zone !== this.lastZone) { this.lastZone = zone; this.zoneBanner = 2.6; audio.pickup(); }
    compact(this.orbs, (o) => o.x >= behind && !o.taken);
    for (const rock of this.rocks) {
      rock.rot += rock.spin * dt;
      if (rock.amp > 0) rock.y = rock.baseY + Math.sin(this.t * 1.6 + rock.phase) * rock.amp;
    }

    // выхлоп
    const ca = Math.cos(this.heading), sa = Math.sin(this.heading);
    if (wantBoost) {
      for (let i = 0; i < 2; i++) {
        r.spawn(this.px - ca * 18, this.py - sa * 18,
          -ca * 160 + (this.rng() - 0.5) * 70, -sa * 160 + (this.rng() - 0.5) * 70,
          0.35, 4.5, this.heat > 0.7 ? '#ff7a4a' : '#7fdcff', { drag: 2.4 });
      }
    } else if (this.rng() < 0.5) {
      r.spawn(this.px - ca * 16, this.py - sa * 16, -ca * 60, -sa * 60 + (this.rng() - 0.5) * 20,
        0.3, 2.5, '#9fd8ff', { drag: 2 });
    }
    // Запись декоративного инверсионного следа крыльев и сопла
    {
      const squash = Math.cos(clamp(this.roll, -1, 1) * 0.9);
      const wx = -14, wyt = -14 * squash - 3, wyb = 14 * squash + 4;
      const idx = this.trailHead;
      this.trailX[idx] = this.px - ca * 18;
      this.trailY[idx] = this.py - sa * 18;
      this.trailTopX[idx] = this.px + ca * wx - sa * wyt;
      this.trailTopY[idx] = this.py + sa * wx + ca * wyt;
      this.trailBotX[idx] = this.px + ca * wx - sa * wyb;
      this.trailBotY[idx] = this.py + sa * wx + ca * wyb;
      this.trailBoost[idx] = wantBoost ? 1 : 0;
      this.trailHead = (idx + 1) % SkyDrifter.TRAIL_LEN;
      if (this.trailCount < SkyDrifter.TRAIL_LEN) this.trailCount++;
    }

    // --- столкновения -------------------------------------------------------
    const m = this.mid(this.px), hw = this.halfWidth(this.px);
    const top = m - hw, bottom = m + hw;
    const hull = SkyDrifter.HULL;
    if (this.py - hull < top || this.py + hull > bottom) {
      if (this.shield > 0) {
        // Щит отбрасывает от стены — шанс на ошибку.
        const hitTop = this.py - hull < top;
        this.py = hitTop ? top + hull + 4 : bottom - hull - 4;
        this.heading = hitTop ? 0.6 : -0.6;
        this.leverY = hitTop ? 0.3 : -0.3;
        this.breakShield(ctx);
      } else {
        this.crash(ctx, t('СТЕНА КАНЬОНА'));
        return;
      }
    }

    for (const rock of this.rocks) {
      if (rock.dead) continue;
      const dx = rock.x - this.px, dy = rock.y - this.py;
      const rr = rock.r * 0.9 + hull;
      if (dx * dx + dy * dy < rr * rr) {
        if (this.shield > 0) {
          rock.dead = true;
          r.burst(rock.x, rock.y, 26, 320, '#8fd6ff', 0.7);
          this.breakShield(ctx);
        } else {
          this.crash(ctx, t('СТОЛКНОВЕНИЕ'));
          return;
        }
      }
    }

    // Перекладины: расстояние от самолёта до отрезка.
    for (const sp of this.spinners) {
      if (Math.abs(sp.x - this.px) > sp.len + 30) continue;
      const ex = Math.cos(sp.rot) * sp.len, ey = Math.sin(sp.rot) * sp.len;
      const tt = clamp(((this.px - sp.x) * ex + (this.py - sp.y) * ey) / (sp.len * sp.len), -1, 1);
      const qx = sp.x + ex * tt, qy = sp.y + ey * tt;
      if (Math.hypot(this.px - qx, this.py - qy) < 6 + hull * 0.75) {
        if (this.shield > 0) {
          // Щит выталкивает за перекладину, чтобы не снять второй заряд тем же касанием.
          this.px = sp.x + sp.len + 34;
          this.breakShield(ctx);
        } else { this.crash(ctx, t('ПЕРЕКЛАДИНА')); return; }
      }
    }

    for (const ring of this.rings) {
      if (ring.taken || ring.missed) continue;
      const dx = ring.x - this.px;
      if (dx < -20) {
        // Кольцо осталось позади невзятым — серия обрывается, но само кольцо
        // никуда не девается: оно просто гаснет.
        ring.missed = true;
        if (this.combo > 1) { this.combo = 1; }
        continue;
      }
      // Магнит из магазина: кольцо засчитывается и при пролёте рядом.
      const reach = owns(ctx.save, 'sky_magnet') ? 60 : 4;
      if (Math.abs(dx) < 18 && Math.abs(ring.y - this.py) < ring.r + reach) this.collect(ctx, ring);
    }

    for (const orb of this.orbs) {
      if (orb.taken) continue;
      const dx = orb.x - this.px, dy = orb.y - this.py;
      if (dx * dx + dy * dy < 30 * 30) this.collect(ctx, orb);
    }

    this.comboTimer -= dt;
    if (this.comboTimer <= 0 && this.combo > 1) this.combo = 1;

    // --- второй пилот / соперник в каньоне (только в дуэли) -------------------
    if (liveRival) {
      // Физическая коллизия самолётов (толчок крыльями)
      const cdx = this.px - this.rival.x, cdy = this.py - this.rival.y;
      const cdist = Math.hypot(cdx, cdy);
      const colRadius = 28;
      if (cdist < colRadius && cdist > 0.001) {
        const nx = cdx / cdist, ny = cdy / cdist;
        const overlap = colRadius - cdist;
        this.px += nx * overlap * 0.6;
        this.py += ny * overlap * 0.6;
        this.vy += ny * 140;
        this.speed = clamp(this.speed + nx * 40, SkyDrifter.MIN_SPEED, SkyDrifter.BOOST_SPEED);
        audio.hit();
        ctx.input.vibrate(28);
        r.addShake(5);
        r.burst((this.px + this.rival.x) / 2, (this.py + this.rival.y) / 2, 14, 220, '#aee4ff', 0.4);
        r.popup(this.px, this.py - 24, t('ТОЛЧОК КРЫЛОМ!'), '#aee4ff', 14);
      }

      // Спутная струя (драфтинг за хвостом соперника)
      const gap = this.rival.x - this.px;
      if (gap > 22 && gap < 220 && Math.abs(this.py - this.rival.y) < 34) {
        this.drafting = true;
        this.speed = Math.min(this.speed + 220 * dt, SkyDrifter.BOOST_SPEED + 60);
        this.score += 45 * dt;
        this.draftTimer += dt;
        if (this.rng() < 0.35) {
          r.spawn(this.px, this.py, -180, (this.rng() - 0.5) * 40, 0.3, 3, '#7dffb0');
        }
        if (this.draftTimer > 1.4) {
          this.draftTimer = 0;
          r.popup(this.px, this.py - 24, t('⚡ ДРАФТИНГ +СКОРОСТЬ!'), '#7dffb0', 16);
          audio.pickup();
        }
      }
    }
    if (duel.connected) {
      const flight = this.flight;
      flight.b = this.boosting;
      flight.sh = this.shield;
      flight.seq++;
      duel.reportPos(this.px, this.py, this.heading, flight);
    }
    this.score += this.speed * dt * 0.08;

    // камера ведёт с опережением по курсу — игрок видит, куда летит
    this.camX = damp(this.camX, this.px + ctx.w * 0.22 + this.speed * 0.2, 0.16, dt);
    // По вертикали камера заглядывает вперёд по туннелю: на крутом участке
    // иначе не видно, куда он уходит.
    this.camY = damp(this.camY, lerp(this.py, this.mid(this.px + 220), 0.42) + this.vy * 0.08, 0.16, dt);
    r.camZoom = 1.0;
    r.camRot = 0;
  }

  /** Возрождение: самолёт возвращается в середину коридора со щитом. */
  private revive() {
    this.alive = true; this.deadTimer = 0;
    this.py = this.mid(this.px);
    this.prevX = this.px; this.prevY = this.py;
    this.prevHeading = this.heading;
    this.prevCamX = this.camX;
    this.prevCamY = this.camY;
    this.heading = 0; this.vy = 0; this.speed = SkyDrifter.BASE_SPEED;
    this.leverX = 0; this.leverY = 0;
    this.shield = Math.max(this.shield, 1); this.shieldFlash = 0.5;
    this.heat = 0; this.overheated = false;
    this.trailHead = 0; this.trailCount = 0;
    // ближайшие препятствия убираем — иначе возродился бы прямо в камень
    for (const rock of this.rocks) if (rock.x < this.px + 500) rock.dead = true;
    compact(this.spinners, (s) => s.x > this.px + 500);
    this.camY = this.py; this.prevCamY = this.py;
    const r = this.ctxRef?.r;
    if (r) { r.camZoom = 1.0; r.camY = this.py; }
  }

  private breakShield(ctx: SceneContext) {
    this.shield = Math.max(0, this.shield - 1);
    this.shieldFlash = 0.5;
    ctx.r.addShake(12);
    ctx.r.flash('#8fd6ff', 0.25);
    ctx.audio.explode();
    ctx.input.vibrate(50);
    ctx.r.popup(this.px, this.py - 30, '−◈', '#ff9f6b', 16);
  }

  private crash(ctx: SceneContext, reason: string) {
    this.alive = false;
    this.crashReason = reason;
    if (duel.connected) {
      this.boosting = this.drafting = false;
      duel.sendEvent({ e: 'crash', x: Math.round(this.px), y: Math.round(this.py), seed: this.duelSeed, seq: ++this.flight.seq });
    }
    ctx.r.burst(this.px, this.py, 70, 520, '#ff6b4a', 1.1, 220);
    ctx.r.burst(this.px, this.py, 24, 260, PALETTE.gold, 0.8, 120);
    ctx.r.addShake(26);
    ctx.r.flash('#ff8a5c', 0.6);
    ctx.audio.explode();
    ctx.input.vibrate(120);
  }

  private hasLiveRival() {
    return duel.connected && this.rival.alive && performance.now() - this.rival.at < 750;
  }

  private collect(ctx: SceneContext, pickup: Pickup) {
    pickup.taken = true;
    if (duel.connected) {
      const e = 'r' in pickup ? 'ring' : 'orb';
      if (!duel.isHost) {
        // Hide on contact but wait for the host's verdict before awarding a score or shield.
        this.pending.set(pickup.x, pickup);
        duel.sendEvent({ e, x: pickup.x, seed: this.duelSeed });
        return;
      }
      if (this.claimed.has(pickup.x)) return;
      this.claimed.add(pickup.x);
      duel.sendEvent({ e, x: pickup.x, seed: this.duelSeed, by: 1 });
    }
    this.reward(ctx, pickup);
  }

  private reward(ctx: SceneContext, pickup: Pickup) {
    const { r, audio } = ctx;
    if ('r' in pickup) {
      this.combo = Math.min(this.combo + 1, 12);
      this.comboTimer = 4;
      const gain = 50 * this.combo;
      this.score += gain;
      ctx.save.coins++;
      audio.pickup();
      r.popup(pickup.x, pickup.y - pickup.r - 8, `+${gain}`, PALETTE.gold);
      r.burst(pickup.x, pickup.y, 16, 220, PALETTE.gold, 0.5);
      ctx.input.vibrate(12);
    } else {
      this.shield = Math.min(this.shield + 1, owns(ctx.save, 'perk_shield') ? 2 : 1);
      this.shieldFlash = 0.5;
      this.score += 100;
      audio.pickup();
      r.popup(pickup.x, pickup.y - 22, t('ЩИТ'), '#8fd6ff');
      r.burst(pickup.x, pickup.y, 18, 200, '#8fd6ff', 0.5);
    }
  }

  private receiveClaim(ctx: SceneContext, e: PickupKind, x: number, by: unknown) {
    // Each procedural column has at most one ring at x and one orb at x + 85.
    const columnX = e === 'ring' ? x : x - SkyDrifter.COLUMN_STEP / 2;
    const offset = columnX - SkyDrifter.COLUMN_ORIGIN;
    if (!Number.isSafeInteger(x) || offset < SkyDrifter.COLUMN_STEP || offset % SkyDrifter.COLUMN_STEP !== 0
      || (e === 'orb' && columnX <= SkyDrifter.ORB_GAP) || this.claimed.has(x)) return;
    if (duel.isHost ? by !== undefined : by !== 1 && by !== 2) return;

    // The host accepts the first claim. Keep the ID even if this pilot has not generated it yet.
    this.claimed.add(x);
    const items = e === 'ring' ? this.rings : this.orbs;
    const pickup = items.find(o => o.x === x);
    if (pickup) pickup.taken = true;
    if (duel.isHost) {
      duel.sendEvent({ e, x, seed: this.duelSeed, by: 2 });
    } else {
      const pending = this.pending.get(x);
      this.pending.delete(x);
      if (by === 2 && pending) this.reward(ctx, pending);
    }
  }

  private onDuelMessage = (m: Record<string, unknown>) => {
    const ctx = this.ctxRef;
    if (!ctx || !duel.connected || m.game !== this.name || m.seed !== this.duelSeed || duel.seed !== this.duelSeed) return;
    const { t, e, x, y, a, b, sh, seq } = m;
    if (t === 'evt' && (e === 'ring' || e === 'orb')) {
      if (finite(x)) this.receiveClaim(ctx, e, x, m.by);
      return;
    }

    const rival = this.rival;
    if (!rival.alive || !finite(seq) || !Number.isSafeInteger(seq) || seq <= rival.seq) return;
    if (t === 'pos' && finite(x) && finite(y) && finite(a) && typeof b === 'boolean'
      && finite(sh) && Number.isInteger(sh) && sh >= 0 && sh <= 2) {
      const now = performance.now();
      if (now - rival.at >= 750) { rival.x = x; rival.y = y; rival.heading = a; }
      rival.tx = x; rival.ty = y;
      rival.th = a;
      rival.boost = b;
      rival.shield = sh;
      rival.at = now;
      rival.seq = seq;
    } else if (t === 'evt' && e === 'boost' && typeof b === 'boolean') {
      rival.boost = b;
      rival.seq = seq;
    } else if (t === 'evt' && e === 'crash' && finite(x) && finite(y)) {
      rival.alive = this.drafting = rival.boost = false;
      rival.x = rival.tx = x;
      rival.y = rival.ty = y;
      rival.heading = rival.th;
      rival.seq = seq;
      ctx.r.burst(x, y, 38, 320, '#ff8a5c', 0.8, 160);
    }
  };

  /** Генерируем контент только впереди камеры — мир бесконечный. */
  private generateAhead(ctx: SceneContext) {
    const horizon = this.px + ctx.w * 2;
    const rng = this.courseRng;
    const shared = duel.connected;
    while (this.spawnCursor < horizon) {
      this.spawnCursor += SkyDrifter.COLUMN_STEP;
      const x = this.spawnCursor;
      const m = this.mid(x), hw = this.halfWidth(x);
      const top = m - hw, bottom = m + hw, h = hw * 2;

      let ringY = NaN;
      if (rng() < 0.55) {
        const r = clamp(h * 0.15, 26, 46);
        ringY = lerp(top + r + 16, bottom - r - 16, rng());
        this.rings.push({ x, y: ringY, r, taken: shared && this.claimed.has(x), missed: false });
      }
      // В стартовой зоне препятствий нет: игрок должен успеть взять перо
      // и понять, куда летит, прежде чем появится первый камень.
      if (x < SkyDrifter.SAFE_ZONE) continue;

      // Камень стоит между «столбами» колец, а не в одной точке с кольцом.
      const rx = x + SkyDrifter.COLUMN_STEP / 2;
      const rm = this.mid(rx), rhw = this.halfWidth(rx);
      const rtop = rm - rhw, rbot = rm + rhw, rh = rhw * 2;

      // Плотность камней растёт с дистанцией — естественная кривая сложности.
      const rockChance = clamp(0.2 + x / 80000, 0.2, 0.62);
      // Вращающаяся перекладина — с третьего километра, не чаще раза в ~900 px.
      if (x > 3000 && x - this.lastSpinnerAt > 900 && rng() < 0.22) {
        this.lastSpinnerAt = x;
        this.spinners.push({ x: rx, y: rm, len: rhw * 0.62, rot: rng() * TAU,
          spin: (rng() < 0.5 ? -1 : 1) * (0.9 + Math.min(x / 60000, 0.8)) });
      } else if (rng() < rockChance) {
        const rr = Math.min(14 + rng() * 26, rh * 0.2);
        let y = lerp(rtop + rr, rbot - rr, rng());
        // Не ставим камень прямо за кольцом: взял кольцо — и сразу в скалу.
        if (!Number.isNaN(ringY) && Math.abs(y - ringY) < rr + 46) {
          y = ringY + (ringY > rm ? -1 : 1) * (rr + 60);
        }
        // Проход обязан оставаться: если по обе стороны тесно, прижимаем
        // камень к ближней стене.
        const gapTop = y - rr - rtop, gapBot = rbot - (y + rr);
        if (Math.max(gapTop, gapBot) < 84) y = gapTop < gapBot ? rtop + rr * 0.3 : rbot - rr * 0.3;
        // Часть камней «плавает» вверх-вниз: мимо такого надо проскочить вовремя.
        const moving = x > 2000 && rng() < 0.3;
        const amp = moving ? Math.min(rh * 0.28, 90) : 0;
        if (moving) y = rm;
        this.rocks.push({ x: rx, y: clamp(y, rtop, rbot), baseY: clamp(y, rtop, rbot), amp, phase: rng() * TAU, r: rr,
          spin: (rng() - 0.5) * 0.8, rot: rng() * TAU, dead: false });
      } else if ((shared || this.shield < 1) && x - this.lastOrbAt > SkyDrifter.ORB_GAP && rng() < 0.35) {
        this.lastOrbAt = x;
        const y = lerp(rtop + 50, rbot - 50, rng());
        if (!shared || !this.claimed.has(rx)) this.orbs.push({ x: rx, y, taken: false });
      }
    }
  }

  // Буферы контура каньона: считаем шум один раз за кадр, рисуем много раз.
  private xs: number[] = [];
  private tops: number[] = [];
  private bots: number[] = [];

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;

    r.camZoom = 1.0;
    r.camRot = 0;
    r.camX = lerp(this.prevCamX, this.camX, alpha);
    r.camY = lerp(this.prevCamY, this.camY, alpha);

    // Небо теплеет с дистанцией: полёт из ночи в рассвет читается как прогресс.
    // Локации сменяются по пути; последние 10% зоны цвета перетекают в следующую.
    const zf = Math.max(0, this.distance) / SkyDrifter.ZONE_LEN;
    const zi = Math.floor(zf);
    const blend = clamp((zf - zi - 0.9) / 0.1, 0, 1);
    const A = ZONES[zi % ZONES.length], B = ZONES[(zi + 1) % ZONES.length];
    const mx = (a: string, b: string) => mixHex(a, b, blend);
    const starA = zi % ZONES.length === 0 ? 1 - blend : (zi + 1) % ZONES.length === 0 ? blend : 0.15;
    r.gradient([
      [0, mx(A.sky[0], B.sky[0])],
      [0.55, mx(A.sky[1], B.sky[1])],
      [1, mx(A.sky[2], B.sky[2])],
    ]);
    r.ui();
    // Светило низко над горизонтом + оптические кольца печатного стола
    const sunX = w * 0.72 - (r.camX * 0.004) % (w * 0.4), sunY = h * 0.5;
    const sunCol = blend > 0.5 ? B.sun : A.sun;
    r.glow(sunX, sunY, 190, sunCol, 0.36);
    g.strokeStyle = sunCol;
    g.globalAlpha = 0.14;
    g.lineWidth = 1;
    g.beginPath(); g.arc(sunX, sunY, 44, 0, TAU); g.stroke();
    g.globalAlpha = 0.07;
    g.beginPath(); g.arc(sunX, sunY, 82, 0, TAU); g.stroke();
    g.globalAlpha = 1;
    r.circle(sunX, sunY, 18, '#f2f5ff');

    // Звёзды: собственный параллакс, гаснут к рассвету.
    g.fillStyle = '#ffffff';
    for (const st of this.stars) {
      const sx = ((st.x - r.camX * st.z) % 2400 + 2400) % 2400 - 200;
      if (sx > w + 4) continue;
      const sy = st.y * h * 0.8;
      g.globalAlpha = (0.35 + st.z) * starA;
      const size = 0.8 + st.z * 2.4;
      g.fillRect(sx, sy, size, size);
    }
    // Дальние пылинки света (детерминированный параллакс)
    g.fillStyle = blend > 0.5 ? B.mote : A.mote;
    for (const mt of this.motes) {
      const sx = ((mt.x - r.camX * mt.z) % 2400 + 2400) % 2400 - 200;
      if (sx > w + 6) continue;
      const sy = mt.y * h + Math.sin(this.t * 0.9 + mt.phase) * 4;
      g.globalAlpha = 0.16;
      g.fillRect(sx, sy, mt.r, mt.r);
    }
    g.globalAlpha = 1;

    // Дальние гряды (3 глубинных слоя) с тонкой солнечной кромкой
    const farColors = [
      mixHex(mx(A.sky[1], B.sky[1]), mx(A.far[0], B.far[0]), 0.55),
      mx(A.far[0], B.far[0]),
      mx(A.far[1], B.far[1]),
    ];
    const farRim = mx(A.rim, B.rim);
    for (let layer = 0; layer < 3; layer++) {
      const k = 0.1 + layer * 0.14;
      g.fillStyle = farColors[layer];
      for (const side of [-1, 1]) {
        const base = side < 0 ? h * (0.25 - layer * 0.075) : h * (0.75 + layer * 0.075);
        g.beginPath();
        g.moveTo(-10, side < 0 ? -10 : h + 10);
        for (let x = -10; x <= w + 30; x += 28) {
          const u = (x + r.camX * k) * 0.004 + layer * 37 + (side < 0 ? 0 : 91);
          g.lineTo(x, base + fbm(this.noiseBot, u, 3) * (36 + layer * 10) * side - r.camY * k * 0.12);
        }
        g.lineTo(w + 30, side < 0 ? -10 : h + 10);
        g.fill();
        // Тонкий солнечный контур на дальней гряде
        g.strokeStyle = farRim;
        g.globalAlpha = 0.08 + layer * 0.04;
        g.lineWidth = 1;
        g.beginPath();
        for (let x = -10; x <= w + 30; x += 28) {
          const u = (x + r.camX * k) * 0.004 + layer * 37 + (side < 0 ? 0 : 91);
          const py = base + fbm(this.noiseBot, u, 3) * (36 + layer * 10) * side - r.camY * k * 0.12;
          x === -10 ? g.moveTo(x, py) : g.lineTo(x, py);
        }
        g.stroke();
        g.globalAlpha = 1;
      }
    }
    r.restore();

    r.camera();

    const SEG = SkyDrifter.SEG;
    const halfW = w / 2 / r.camZoom + SEG * 2;
    const halfH = h / 2 / r.camZoom + 60;
    const left = Math.floor((r.camX - halfW) / SEG) * SEG;
    const right = r.camX + halfW;
    const yTop = r.camY - halfH, yBot = r.camY + halfH;

    // контур коридора
    const xs = this.xs, tops = this.tops, bots = this.bots;
    let n = 0;
    for (let x = left; x <= right + SEG; x += SEG) {
      const m = this.mid(x), hw = this.halfWidth(x);
      xs[n] = x; tops[n] = m - hw; bots[n] = m + hw; n++;
    }

    const rock0 = mx(A.rock[0], B.rock[0]);
    const rock1 = mx(A.rock[1], B.rock[1]);
    const rim = mx(A.rim, B.rim);
    const sunTint = mx(A.sun, B.sun);
    const strataColors = [
      mixHex(rock0, rock1, 0.32),
      mixHex(rock0, rock1, 0.64),
      rock1,
    ];
    for (const side of [-1, 1]) {
      const arr = side < 0 ? tops : bots;
      const far = side < 0 ? yTop - 40 : yBot + 40;
      const grad = g.createLinearGradient(0, r.camY + side * 60, 0, far);
      grad.addColorStop(0, rock0);
      grad.addColorStop(1, rock1);
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(xs[0], far);
      for (let i = 0; i < n; i++) g.lineTo(xs[i], arr[i]);
      g.lineTo(xs[n - 1], far);
      g.closePath();
      g.fill();

      // Ступенчатые срезанные пласты породы (слоистая геология каньона)
      for (let d = 1; d <= 3; d++) {
        g.fillStyle = strataColors[d - 1];
        g.beginPath();
        g.moveTo(xs[0], far);
        for (let i = 0; i < n; i++) {
          const y = arr[i] + side * (d * 28 + Math.sin(xs[i] * 0.011 + d * 1.7) * 8);
          g.lineTo(xs[i], y);
        }
        g.lineTo(xs[n - 1], far);
        g.closePath();
        g.fill();

        g.strokeStyle = d === 1 ? 'rgba(255,255,255,0.09)' : 'rgba(255,255,255,0.05)';
        g.lineWidth = 1.25;
        g.beginPath();
        for (let i = 0; i < n; i++) {
          const y = arr[i] + side * (d * 28 + Math.sin(xs[i] * 0.011 + d * 1.7) * 8);
          i === 0 ? g.moveTo(xs[i], y) : g.lineTo(xs[i], y);
        }
        g.stroke();
      }

      // Детерминированные трещины / вертикальные сколы пластов
      g.strokeStyle = 'rgba(0,0,0,0.22)';
      g.lineWidth = 1.5;
      g.beginPath();
      for (let i = 1; i < n - 1; i += 3) {
        const cell = Math.floor(xs[i] / 120);
        const tilt = ((cell * 37 + (side < 0 ? 7 : 19)) % 24) - 12;
        g.moveTo(xs[i], arr[i] + side * 4);
        g.lineTo(xs[i] + tilt, arr[i] + side * 62);
      }
      g.stroke();

      // Тёмная внутренняя тень сразу под кромкой
      g.strokeStyle = 'rgba(0,0,0,0.34)';
      g.lineWidth = 4;
      g.lineJoin = 'round';
      g.beginPath();
      for (let i = 0; i < n; i++) {
        const y = arr[i] + side * 3;
        i === 0 ? g.moveTo(xs[i], y) : g.lineTo(xs[i], y);
      }
      g.stroke();

      // Грани скал, ловящие свет светила впереди
      g.strokeStyle = sunTint;
      g.lineWidth = 4.5;
      g.lineCap = 'round';
      g.globalAlpha = 0.42;
      g.beginPath();
      for (let i = 0; i < n - 1; i++) {
        const lit = side < 0 ? arr[i + 1] < arr[i] - 2 : arr[i + 1] > arr[i] + 2;
        if (lit) {
          g.moveTo(xs[i], arr[i]);
          g.lineTo(xs[i + 1], arr[i + 1]);
        }
      }
      g.stroke();
      g.lineCap = 'butt';
      g.globalAlpha = 1;

      // Светящаяся кромка — граница опасности должна читаться мгновенно
      g.strokeStyle = rim;
      g.lineWidth = 3;
      g.lineJoin = 'round';
      g.beginPath();
      for (let i = 0; i < n; i++) i === 0 ? g.moveTo(xs[i], arr[i]) : g.lineTo(xs[i], arr[i]);
      g.stroke();
      g.globalAlpha = 0.18;
      g.lineWidth = 10;
      g.stroke();
      g.globalAlpha = 1;
    }

    for (const ring of this.rings) {
      if (ring.taken) continue;
      if (ring.missed) {
        // пропущенное кольцо остаётся в мире, просто погасшим
        g.globalAlpha = 0.3;
        g.strokeStyle = '#8a7a4a';
        g.lineWidth = 3;
        g.beginPath(); g.ellipse(ring.x, ring.y, 9, ring.r, 0, 0, TAU); g.stroke();
        g.globalAlpha = 1;
        continue;
      }
      const pulse = 0.75 + Math.sin(this.t * 5 + ring.x) * 0.25;
      r.glow(ring.x, ring.y, ring.r * 1.5, PALETTE.gold, 0.28 * pulse);
      g.strokeStyle = PALETTE.gold;
      g.lineWidth = 4;
      g.beginPath(); g.ellipse(ring.x, ring.y, 9, ring.r, 0, 0, TAU); g.stroke();
      g.strokeStyle = '#fff3c4';
      g.lineWidth = 1.5;
      g.beginPath(); g.ellipse(ring.x, ring.y, 6, ring.r - 4, 0, 0, TAU); g.stroke();
      // Оптические риски проходного кольца
      g.strokeStyle = '#fff3c4';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(ring.x, ring.y - ring.r - 4); g.lineTo(ring.x, ring.y - ring.r + 3);
      g.moveTo(ring.x, ring.y + ring.r - 3); g.lineTo(ring.x, ring.y + ring.r + 4);
      g.stroke();
    }

    for (const orb of this.orbs) {
      if (orb.taken) continue;
      const bob = Math.sin(this.t * 3 + orb.x) * 5;
      r.glow(orb.x, orb.y + bob, 34, '#8fd6ff', 0.6);
      r.circle(orb.x, orb.y + bob, 9, '#d8f2ff');
      r.ring(orb.x, orb.y + bob, 14, 'rgba(143,214,255,0.8)', 2);
    }

    // перекладины: ось, штанга и светящиеся концы
    for (const sp of this.spinners) {
      const ex = Math.cos(sp.rot) * sp.len, ey = Math.sin(sp.rot) * sp.len;
      g.strokeStyle = 'rgba(0,0,0,0.35)'; g.lineWidth = 13; g.lineCap = 'round';
      g.beginPath(); g.moveTo(sp.x - ex, sp.y - ey + 3); g.lineTo(sp.x + ex, sp.y + ey + 3); g.stroke();
      g.strokeStyle = mx(A.stone, B.stone); g.lineWidth = 11;
      g.beginPath(); g.moveTo(sp.x - ex, sp.y - ey); g.lineTo(sp.x + ex, sp.y + ey); g.stroke();
      g.strokeStyle = '#ff5a5a'; g.lineWidth = 3; g.setLineDash([10, 12]);
      g.beginPath(); g.moveTo(sp.x - ex, sp.y - ey); g.lineTo(sp.x + ex, sp.y + ey); g.stroke();
      g.setLineDash([]); g.lineCap = 'butt';
      r.glow(sp.x + ex, sp.y + ey, 22, '#ff5a5a', 0.7);
      r.glow(sp.x - ex, sp.y - ey, 22, '#ff5a5a', 0.7);
      r.circle(sp.x, sp.y, 9, '#20263f');
      r.ring(sp.x, sp.y, 9, rim, 2);
      r.circle(sp.x, sp.y, 3, '#ff5a5a');
    }

    for (const rock of this.rocks) {
      if (rock.dead) continue;
      if (rock.amp > 0) {
        // направляющая подвижного камня — видно, где он будет ходить
        g.strokeStyle = 'rgba(255,255,255,0.12)'; g.lineWidth = 2; g.setLineDash([4, 8]);
        g.beginPath(); g.moveTo(rock.x, rock.baseY - rock.amp); g.lineTo(rock.x, rock.baseY + rock.amp); g.stroke();
        g.setLineDash([]);
      }
      g.save();
      g.translate(rock.x, rock.y);
      g.rotate(rock.rot);
      g.beginPath();
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        const rr = rock.r * (0.8 + ((i * 37 + Math.floor(rock.x)) % 11) / 40);
        g.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
      }
      g.closePath();
      g.fillStyle = mx(A.stone, B.stone);
      g.fill();
      // Световая грань камня (в сторону светила)
      g.fillStyle = sunTint;
      g.globalAlpha = 0.16;
      g.beginPath();
      g.arc(rock.r * 0.22, -rock.r * 0.15, rock.r * 0.55, 0, TAU);
      g.fill();
      g.globalAlpha = 1;
      g.fillStyle = 'rgba(0,0,0,0.26)';
      g.beginPath();
      g.arc(-rock.r * 0.2, rock.r * 0.22, rock.r * 0.52, 0, TAU);
      g.fill();
      g.strokeStyle = rim;
      g.lineWidth = 2;
      g.stroke();
      g.restore();
    }

    r.drawParticles();

    // Скоростные штрихи: чем быстрее, тем гуще — но не перекрывают сам самолёт.
    const over = clamp((this.speed - SkyDrifter.BASE_SPEED - 70) /
                 (SkyDrifter.BOOST_SPEED - SkyDrifter.BASE_SPEED - 70), 0, 1);
    const ix = lerp(this.prevX, this.px, alpha);
    const iy = lerp(this.prevY, this.py, alpha);
    if (over > 0.1) {
      g.strokeStyle = `rgba(200,230,255,${over * 0.22})`;
      g.lineWidth = 1.5;
      g.beginPath();
      for (let i = 0; i < 16; i++) {
        const sy = r.camY + ((i * 137) % 600) - 300;
        const sx = r.camX + halfW - ((this.px * 1.6 + i * 211) % (halfW * 2));
        if (Math.abs(sy - iy) < 45 && Math.abs(sx - ix) < 120) continue; // не чертим поверх самолёта
        g.moveTo(sx, sy);
        g.lineTo(sx - 35 - over * 70, sy);
      }
      g.stroke();
    }

    // Декоративные инверсионные следы (крылья + сопло)
    if (this.alive && this.trailCount > 2) {
      const start = (this.trailHead - this.trailCount + SkyDrifter.TRAIL_LEN) % SkyDrifter.TRAIL_LEN;
      g.lineCap = 'round';
      for (let i = 1; i < this.trailCount; i++) {
        const i0 = (start + i - 1) % SkyDrifter.TRAIL_LEN;
        const i1 = (start + i) % SkyDrifter.TRAIL_LEN;
        const frac = i / this.trailCount;
        const boosted = this.trailBoost[i1] === 1;
        // Крыльевые жгуты
        g.strokeStyle = boosted ? PALETTE.copper : '#cfe9ff';
        g.globalAlpha = frac * (boosted ? 0.34 : 0.2);
        g.lineWidth = 0.7 + frac * (boosted ? 1.4 : 0.9);
        g.beginPath();
        g.moveTo(this.trailTopX[i0], this.trailTopY[i0]);
        g.lineTo(this.trailTopX[i1], this.trailTopY[i1]);
        g.moveTo(this.trailBotX[i0], this.trailBotY[i0]);
        g.lineTo(this.trailBotX[i1], this.trailBotY[i1]);
        g.stroke();
        // Спутный след сопла
        g.strokeStyle = boosted ? '#7fdcff' : '#9fd8ff';
        g.globalAlpha = frac * (boosted ? 0.28 : 0.12);
        g.lineWidth = 1 + frac * (boosted ? 2.4 : 1.3);
        g.beginPath();
        g.moveTo(this.trailX[i0], this.trailY[i0]);
        g.lineTo(this.trailX[i1], this.trailY[i1]);
        g.stroke();
      }
      g.globalAlpha = 1;
      g.lineCap = 'butt';
    }
    if (this.alive) {
      const ih = this.prevHeading + angleDiff(this.prevHeading, this.heading) * alpha;
      g.save();
      g.translate(ix, iy);
      g.rotate(ih);
      // пламя сопла — свечение строго сзади сопла и умеренной силы, чтобы не мылить самолёт
      const flame = 10 + over * 24 + (this.boosting ? 12 : 0) + Math.sin(this.t * 40) * 3;
      r.glow(-24 - flame * 0.45, 0, 12, this.heat > 0.7 ? '#ff7a4a' : '#5ad2ff', 0.35);
      g.fillStyle = this.heat > 0.7 ? '#ffb38a' : '#bfeeff';
      g.beginPath(); g.moveTo(-18, -3.5); g.lineTo(-18 - flame, 0); g.lineTo(-18, 3.5); g.closePath(); g.fill();

      const squash = Math.cos(clamp(this.roll, -1, 1) * 0.9);
      // дальнее крыло
      g.fillStyle = '#8ea4cf';
      g.beginPath(); g.moveTo(2, 0); g.lineTo(-12, -15 * squash - 3); g.lineTo(-16, -13 * squash - 3); g.lineTo(-8, 0); g.closePath(); g.fill();
      // фюзеляж
      g.fillStyle = skinColor(ctx.save, 'plane', '#eef4ff');
      g.beginPath();
      g.moveTo(26, 0);
      g.quadraticCurveTo(10, -7, -14, -5);
      g.lineTo(-18, -11); g.lineTo(-22, -11); g.lineTo(-18, 0);
      g.lineTo(-14, 5);
      g.quadraticCurveTo(10, 7, 26, 0);
      g.closePath();
      g.fill();
      // ближнее крыло
      g.fillStyle = '#c4d3f2';
      g.beginPath(); g.moveTo(6, 2); g.lineTo(-10, 15 * squash + 4); g.lineTo(-15, 13 * squash + 4); g.lineTo(-6, 2); g.closePath(); g.fill();
      // Кромка крыла и носовой обтекатель
      g.strokeStyle = 'rgba(255,255,255,0.45)';
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(6, 2); g.lineTo(-10, 15 * squash + 4); g.stroke();
      // кабина
      g.fillStyle = '#39b6ee';
      g.beginPath(); g.ellipse(9, -2, 6, 3, -0.1, 0, TAU); g.fill();
      g.fillStyle = '#d8f4ff';
      g.beginPath(); g.ellipse(10.5, -2.7, 2.2, 1, -0.1, 0, TAU); g.fill();
      g.restore();

      if (this.shield > 0 || this.shieldFlash > 0) {
        const a = this.shield > 0 ? 0.55 + Math.sin(this.t * 4) * 0.15 : this.shieldFlash * 1.6;
        r.glow(ix, iy, 46, '#8fd6ff', a * 0.4);
        g.globalAlpha = clamp(a, 0, 1);
        r.ring(ix, iy, 27 + (this.shield > 0 ? 0 : (0.5 - this.shieldFlash) * 60), '#aee4ff', 2);
        if (this.shield > 1) r.ring(ix, iy, 32, '#aee4ff', 1.5);
        g.globalAlpha = 1;
      }
    }

    // соперник (только в дуэли)
    if (this.hasLiveRival()) {
      const rx = this.rival.x, ry = this.rival.y;
      if (this.drafting) {
        g.strokeStyle = 'rgba(125,255,176,0.5)';
        g.lineWidth = 2.5;
        g.setLineDash([8, 6]);
        g.beginPath();
        g.moveTo(rx - 12, ry - 3); g.lineTo(this.px + 20, this.py - 3);
        g.moveTo(rx - 12, ry + 3); g.lineTo(this.px + 20, this.py + 3);
        g.stroke();
        g.setLineDash([]);
        r.glow((rx + this.px) / 2, (ry + this.py) / 2, 34, '#7dffb0', 0.4);
      }

      g.save();
      g.translate(rx, ry);
      g.rotate(this.rival.heading);
      // пламя сопла соперника
      const boost = this.rival.boost;
      r.glow(-16, 0, boost ? 30 : 18, boost ? '#ff7a4a' : PALETTE.gold, 0.7);
      g.fillStyle = boost ? '#ffb38a' : '#ffea9f';
      g.beginPath(); g.moveTo(-12, -4); g.lineTo(boost ? -45 : -24, 0); g.lineTo(-12, 4); g.closePath(); g.fill();

      // силуэт самолёта соперника
      g.fillStyle = PALETTE.gold;
      g.beginPath();
      g.moveTo(26, 0);
      g.quadraticCurveTo(10, -7, -14, -5);
      g.lineTo(-18, -11); g.lineTo(-22, -11); g.lineTo(-18, 0);
      g.lineTo(-14, 5);
      g.quadraticCurveTo(10, 7, 26, 0);
      g.closePath();
      g.fill();
      // кабина соперника
      g.fillStyle = '#ff7a3c';
      g.beginPath(); g.ellipse(9, -2, 6, 3, -0.1, 0, TAU); g.fill();
      g.restore();
      r.glow(rx, ry, 36, PALETTE.gold, 0.35);
      if (this.rival.shield > 0) r.ring(rx, ry, 27, '#aee4ff', 1.5);
    }

    r.drawPopups();
    r.restore();
    this.hud(ctx);
  }

  private hud(ctx: SceneContext) {
    const { r } = ctx;
    r.ui();
    r.vignette(0.4);
    r.label(`${Math.floor(this.score)}`, 18, 30, 28, '#ffffff', 'left', 800);
    r.label(t("{0} км", { 0: ((this.distance / 1000).toFixed(2)) }), 18, 56, 13, '#a9bde8');

    // индикатор дуэли / дистанции соперника (только в дуэли)
    if (duel.connected && !this.rival.alive) {
      r.label(t('СОПЕРНИК РАЗБИЛСЯ'), ctx.w / 2, 30, 13, PALETTE.gold, 'center', 800);
    } else if (this.hasLiveRival()) {
      const gap = this.px - this.rival.x;
      const leading = gap >= 0;
      const gapMeters = (Math.abs(gap) / 10).toFixed(0);
      const duelText = leading ? t("🥇 1-Е МЕСТО (+{0}м)", { 0: (gapMeters) }) : t("🥈 2-Е МЕСТО (−{0}м)", { 0: (gapMeters) });
      r.label(duelText, ctx.w / 2, 30, 13, leading ? '#7dffb0' : PALETTE.gold, 'center', 800);
    }
    if (this.combo > 1) {
      r.juice(`×${this.combo}`, 34, 78, 15, PALETTE.gold, clamp(this.combo / 10, 0, 1));
      r.bar(18, 90, 80, 4, this.comboTimer / 4, PALETTE.gold);
    }
    if (this.shield > 0) r.label('◈'.repeat(this.shield), 18, this.combo > 1 ? 108 : 78, 13, '#8fd6ff');
    if (this.zoneBanner > 0) {
      const zone = ZONES[Math.floor(Math.max(0, this.distance) / SkyDrifter.ZONE_LEN) % ZONES.length];
      r.ctx.globalAlpha = clamp(this.zoneBanner, 0, 1);
      r.label(zone.name, ctx.w / 2, ctx.h * 0.2, 20, zone.rim, 'center', 800);
      r.ctx.globalAlpha = 1;
    }

    // шкала перегрева
    const bw = 130, bx = ctx.w - bw - 72, by = 22;
    r.bar(bx, by, bw, 9, this.heat,
      this.overheated ? '#ff4d4d' : this.heat > 0.7 ? '#ff9f5a' : '#5ad2ff', 'rgba(8,12,26,0.6)');
    const kmh = Math.round(this.speed * 1.8);
    const spdCol = this.overheated ? '#ff6b6b' : this.boosting ? PALETTE.copper : '#cfe0ff';
    const spdLabel = this.overheated ? t("{0} км/ч · ПЕРЕГРЕВ", { 0: (kmh) }) : this.boosting ? t("{0} км/ч · ФОРСАЖ", { 0: (kmh) }) : t("{0} км/ч", { 0: (kmh) });
    r.label(spdLabel, bx + bw, by + 20, 11, spdCol, 'right', 700);

    // положение рычагов: точка в кружке — тангаж по вертикали, ход по горизонтали
    {
      const cx = 34, cy = ctx.h - 34, R = 20;
      r.circle(cx, cy, R, 'rgba(8,12,26,0.6)');
      r.ring(cx, cy, R, 'rgba(143,214,255,0.5)', 1.5);
      const g2 = r.ctx;
      g2.strokeStyle = 'rgba(143,214,255,0.28)'; g2.lineWidth = 1;
      g2.beginPath(); g2.moveTo(cx - R, cy); g2.lineTo(cx + R, cy); g2.moveTo(cx, cy - R); g2.lineTo(cx, cy + R); g2.stroke();
      r.circle(cx + this.leverX * (R - 5), cy + this.leverY * (R - 5), 5, '#5ad2ff');
    }
    r.restore();
    this.shell.render(ctx);
  }
}
