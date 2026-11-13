import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, damp, lerp, makeRng, segmentHitsCircle, SpatialHash, TAU } from '../core/math';

interface Bird {
  x: number; y: number; r: number;
  vx: number; vy: number;
  flap: number; hp: number; kind: 0 | 1 | 2; // 0 обычная, 1 быстрая, 2 жирная
  alive: boolean; panic: number;
  /** Птица уже показалась на экране. До этого она «за кулисами» и не может
   *  считаться улетевшей. */
  entered: boolean;
  /** Подбитая птица ещё падает — рисуем, но в неё уже не попасть. */
  falling: boolean; spin: number; hurt: number;
}
interface Pellet { x: number; y: number; px: number; py: number; vx: number; vy: number; life: number; }

const KINDS = [
  { body: '#2b3550', wing: '#1b2238', belly: '#56658f', pts: 100, name: '' },
  { body: '#7a3fa0', wing: '#4d2470', belly: '#b07fd0', pts: 180, name: 'стриж' },
  { body: '#8a5a2b', wing: '#5c3a18', belly: '#d9a35c', pts: 260, name: 'гусь' },
] as const;

/**
 * BIRD HUNT — стрельба пером.
 *
 * Управление:
 *   перо               — ведёт прицел напрямую, как ствол
 *   нажатие кнопки     — выстрел дробью (сразу по нажатию, а не по отпусканию)
 *   удержание кнопки   — перезарядка; пустой магазин заряжается сам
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
  private recoil = 0;
  /** Отдача — визуальный подброс прицела, сам затухает. */
  private kick = 0;

  private ammo = 6;
  private maxAmmo = 6;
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
  private static readonly PELLETS = 8;
  private static readonly SPREAD = 0.06;     // рад
  private static readonly RELOAD_TIME = 0.9;
  /** Щедрость попадания: в воздухе пером целиться труднее, чем мышью. */
  private static readonly HIT_PAD = 5;

  private onEvent = (kind: string) => {
    if (this.over || this.ctxRef?.scene !== 'hunt') return;
    if (this.shell.phase !== 'playing') return;
    // Стреляем по НАЖАТИЮ. Раньше выстрел шёл по отпусканию кнопки —
    // до полусекунды задержки, за которую птица улетала из прицела.
    if (kind === 'button_down') this.wantShot = true;
  };
  private wantShot = false;
  private bound = false;
  private muzzle = 0;
  private clouds: { x: number; y: number; s: number; v: number }[] = [];
  private shell = new Shell('hunt', () => this.restart(), {
    title: 'BIRD HUNT', color: '#ffd166',
    hints: [
      'веди перо — прицел идёт за ним',
      'кнопка стилуса — выстрел',
      'удержи кнопку — перезарядка',
      'серия попаданий без упущенных птиц множит очки',
    ],
  });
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
    this.ammo = this.maxAmmo; this.reloading = 0; this.emptyTimer = 0; this.holdTime = 0;
    this.score = 0; this.streak = 0; this.misses = 0; this.kills = 0;
    this.wave = 1; this.waveTimer = 0; this.waveBanner = 1.6; this.timeLeft = 60;
    this.over = false; this.overTimer = 0;
    this.wantShot = false;

    if (!this.bound) { ctx.input.onEvent(this.onEvent); this.bound = true; }
    // Эти игры рисуются прямо в экранных координатах, поэтому камеру ставим
    // в центр вида — тогда camera() даёт тождественное преобразование и
    // при этом продолжает работать тряска.
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.spawnWave(ctx);
    this.shell.begin(ctx);
  }

  private spawnWave(ctx: SceneContext) {
    const count = Math.min(3 + this.wave * 2, 14);
    const fromLeft = this.rng() < 0.5;
    const baseY = lerp(ctx.h * 0.18, ctx.h * 0.5, this.rng());
    for (let i = 0; i < count; i++) {
      const kind: 0 | 1 | 2 = this.rng() < 0.15 && this.wave > 2 ? 2
                            : this.rng() < 0.25 + this.wave * 0.03 ? 1 : 0;
      const speed = kind === 1 ? 250 + this.wave * 12 : kind === 2 ? 105 : 150 + this.wave * 8;
      // Стая входит клином: птицы растянуты за краем экрана и влетают по очереди.
      const back = 40 + i * 34 + this.rng() * 20;
      this.birds.push({
        x: fromLeft ? -back : ctx.w + back,
        y: clamp(baseY + (this.rng() * 2 - 1) * ctx.h * 0.2, ctx.h * 0.1, ctx.h * 0.68),
        r: kind === 2 ? 24 : kind === 1 ? 13 : 16,
        vx: fromLeft ? speed : -speed,
        vy: (this.rng() * 2 - 1) * 30,
        flap: this.rng() * TAU,
        hp: kind === 2 ? 3 : 1,
        kind,
        alive: true,
        panic: 0,
        entered: false,
        falling: false, spin: 0, hurt: 0,
      });
    }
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
          note: `сбито ${this.kills} · упущено ${this.misses} · волна ${this.wave}`,
        });
      }
      return;
    }

    const before = this.timeLeft;
    this.timeLeft -= dt;
    if (this.timeLeft <= 5 && Math.ceil(before) !== Math.ceil(this.timeLeft)) audio.beep(false);
    if (this.timeLeft <= 0) { this.timeLeft = 0; this.over = true; audio.fail(); return; }

    // --- прицел ---------------------------------------------------------------
    const d = ctx.input.consumeDelta();
    if (pen.hover && pen.hoverDistance < 0.45 && pen.source === 'native') {
      // Перо у экрана — наводимся абсолютно, прямо под кончик.
      this.aim.follow(pen.hoverX * ctx.w, pen.hoverY * ctx.h, dt);
    } else {
      this.aim.move(d.dx * ctx.w * BirdHunt.AIM_GAIN, d.dy * ctx.h * BirdHunt.AIM_GAIN, dt,
        16, 16, ctx.w - 16, ctx.h - 70);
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
    if (this.reloading > 0) {
      this.reloading -= dt;
      if (this.reloading <= 0) { this.ammo = this.maxAmmo; audio.pickup(); ctx.input.vibrate(10); }
    } else {
      // Удержание — перезарядка заранее; пустой магазин заряжается сам.
      if (this.holdTime > 0.45 && this.ammo < this.maxAmmo) this.startReload(ctx);
      if (this.ammo === 0) {
        this.emptyTimer += dt;
        if (this.emptyTimer > 0.25) this.startReload(ctx);
      }
    }

    if (this.wantShot) {
      this.wantShot = false;
      if (this.reloading <= 0) {
        if (this.ammo > 0) this.fire(ctx);
        else this.startReload(ctx);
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
        if (segmentHitsCircle(p.px, p.py, p.x, p.y, b.x, b.y, b.r + BirdHunt.HIT_PAD)) hit = b;
      });
      if (hit) { p.life = 0; this.damage(ctx, hit); }
    }
    compact(this.pellets, (p) => p.life > 0 && p.y > -60 && p.x > -60 && p.x < ctx.w + 60);

    // --- волны ------------------------------------------------------------------
    let aliveCount = 0;
    for (const b of this.birds) if (b.alive) aliveCount++;
    this.waveTimer += dt;
    if (aliveCount === 0 || this.waveTimer > 13) {
      this.wave++;
      this.waveTimer = 0;
      this.waveBanner = 1.6;
      this.timeLeft = Math.min(this.timeLeft + 5, 75);
      this.spawnWave(ctx);
    }
    compact(this.birds, (b) => b.alive || b.falling);

    r.camX = ctx.w / 2; r.camY = ctx.h / 2;
  }

  private startReload(ctx: SceneContext) {
    if (this.reloading > 0 || this.ammo >= this.maxAmmo) return;
    this.reloading = BirdHunt.RELOAD_TIME;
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
    const ox = pivot.x + dx * 78, oy = pivot.y + dy * 78;
    for (let i = 0; i < BirdHunt.PELLETS; i++) {
      // Разлёт: центральная дробина точная, остальные по гауссоподобному конусу.
      const spread = (this.rng() + this.rng() - 1) * BirdHunt.SPREAD * (i === 0 ? 0 : 1);
      const ca = Math.cos(spread), sa = Math.sin(spread);
      const rx = dx * ca - dy * sa, ry = dx * sa + dy * ca;
      this.pellets.push({
        x: ox, y: oy, px: ox, py: oy,
        vx: rx * BirdHunt.PELLET_SPEED,
        vy: ry * BirdHunt.PELLET_SPEED,
        life: 0.5,
      });
    }
    // Отдача подбрасывает прицел — стрелять очередями невыгодно.
    this.kick = -26;
    this.muzzle = 1;
    this.recoil = 1;
    ctx.r.addShake(5);
    ctx.r.burst(ox, oy, 8, 240, '#ffe2a8', 0.2);
    ctx.audio.shot();
    ctx.input.vibrate(18);

    // паника: все птицы в радиусе слышат выстрел
    for (const b of this.birds) {
      if (!b.alive) continue;
      const dd = Math.hypot(b.x - ax, b.y - ay);
      if (dd < 240) b.panic = Math.max(b.panic, 1 - dd / 240);
    }
  }

  private damage(ctx: SceneContext, b: Bird) {
    b.hp--;
    b.hurt = 0.15;
    this.hitMark = 0.18;
    for (let i = 0; i < 5; i++) {
      ctx.r.spawn(b.x, b.y, (this.rng() - 0.5) * 160, (this.rng() - 0.6) * 120,
        0.9, 2.5, KINDS[b.kind].belly, { drag: 1.4, gravity: 160, additive: false });
    }
    if (b.hp > 0) { ctx.audio.hit(); b.panic = 1; return; }

    b.alive = false;
    b.falling = true;
    b.spin = (this.rng() - 0.5) * 14;
    b.vx *= 0.4;
    b.vy = -120;
    this.streak++;
    this.kills++;
    const bonus = 1 + Math.min(this.streak, 10) * 0.15;
    const gain = Math.round(KINDS[b.kind].pts * bonus);
    this.score += gain;
    ctx.save.coins += 1;
    ctx.r.popup(b.x, b.y - b.r - 10, `+${gain}`, this.streak >= 3 ? '#ffd166' : '#ffffff', b.kind === 2 ? 18 : 15);
    ctx.r.burst(b.x, b.y, 14, 200, '#fff0d0', 0.4, 300);
    ctx.audio.hit();
    ctx.input.vibrate(30);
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
      const maxSp = b.kind === 1 ? 380 : b.kind === 2 ? 160 : 270;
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

    r.gradient([[0, '#17356b'], [0.5, '#4a7fb5'], [0.8, '#e2a56c'], [1, '#f0c58a']]);
    r.ui();

    // солнце
    const sunX = w * 0.78, sunY = h * 0.62;
    r.glow(sunX, sunY, 210, '#ffd9a0', 0.55);
    r.circle(sunX, sunY, 26, '#fff1d2');

    // облака
    for (const c of this.clouds) {
      const cx = c.x * w, cy = c.y * h, s = 30 * c.s;
      g.fillStyle = 'rgba(255,255,255,0.2)';
      g.beginPath();
      g.ellipse(cx, cy, s * 1.9, s * 0.55, 0, 0, TAU);
      g.ellipse(cx - s * 0.6, cy - s * 0.3, s * 0.9, s * 0.5, 0, 0, TAU);
      g.ellipse(cx + s * 0.6, cy - s * 0.38, s * 1.1, s * 0.6, 0, 0, TAU);
      g.fill();
    }

    // дальние холмы и лес
    const hill = (base: number, amp: number, f: number, ph: number, color: string) => {
      g.fillStyle = color;
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= w + 20; x += 20) {
        g.lineTo(x, base - Math.sin(x * f + ph) * amp - Math.sin(x * f * 2.3 + ph * 2) * amp * 0.4);
      }
      g.lineTo(w, h);
      g.fill();
    };
    hill(h * 0.74, 22, 0.006, 1.0, '#6f7fa6');
    hill(h * 0.8, 18, 0.009, 3.0, '#4d6680');
    // ёлки на гребне
    g.fillStyle = '#2f4d52';
    for (let x = 10; x < w; x += 26) {
      const base = h * 0.84 - Math.sin(x * 0.012 + 0.5) * 12;
      const th = 16 + ((x * 7) % 13);
      g.beginPath(); g.moveTo(x - 7, base); g.lineTo(x, base - th); g.lineTo(x + 7, base); g.fill();
    }
    hill(h * 0.86, 12, 0.012, 0.5, '#2f4d52');
    r.restore();

    r.camera();

    for (const b of this.birds) this.drawBird(ctx, b);

    // дробь
    g.strokeStyle = 'rgba(255,244,210,0.85)';
    g.lineWidth = 1.5;
    g.beginPath();
    for (const p of this.pellets) {
      g.moveTo(p.px, p.py);
      g.lineTo(p.x, p.y);
    }
    g.stroke();

    r.drawParticles();

    // трава на переднем плане
    g.fillStyle = '#16351f';
    g.beginPath();
    g.moveTo(-20, h + 20);
    for (let x = -20; x <= w + 20; x += 14) {
      const sway = Math.sin(this.t * 1.6 + x * 0.05) * 3;
      g.lineTo(x + sway, h - 44 - Math.sin(x * 0.031) * 12 - ((x * 13) % 9));
      g.lineTo(x + 7, h - 34 - Math.sin(x * 0.031) * 12);
    }
    g.lineTo(w + 20, h + 20);
    g.fill();
    g.fillStyle = '#0f2616';
    g.fillRect(-20, h - 22, w + 40, 44);

    // ружьё: ствол из-под нижнего края, смотрит на прицел
    const pivot = this.gunPivot(ctx);
    const ax = this.aim.x, ay = this.aim.y + this.kick;
    const ang = Math.atan2(ay - pivot.y, ax - pivot.x);
    g.save();
    g.translate(pivot.x, pivot.y);
    g.rotate(ang);
    g.translate(-this.recoil * 10, 0);
    g.fillStyle = '#3b2a1c';
    g.beginPath(); g.moveTo(-30, -11); g.lineTo(34, -7); g.lineTo(34, 7); g.lineTo(-30, 11); g.fill();
    g.fillStyle = '#20232b';
    g.fillRect(26, -5, 54, 4.2);
    g.fillRect(26, 0.8, 54, 4.2);
    g.fillStyle = '#5a6070';
    g.fillRect(26, -5, 54, 1.2);
    g.restore();
    if (this.muzzle > 0.02) {
      r.glow(pivot.x + Math.cos(ang) * 84, pivot.y + Math.sin(ang) * 84, 40 + this.muzzle * 70, '#ffdc96', this.muzzle);
    }

    r.drawPopups();
    r.restore();

    // --- прицел ---------------------------------------------------------------
    r.ui();
    r.vignette(0.3);
    const reloading = this.reloading > 0;
    const spread = 13 + this.recoil * 16;
    const col = reloading ? '#ff8f8f' : this.hitMark > 0 ? '#ffd166' : '#ffffff';
    g.lineWidth = 4;
    g.strokeStyle = 'rgba(0,0,0,0.35)';
    g.beginPath(); g.arc(ax, ay, spread + 5, 0, TAU); g.stroke();
    g.strokeStyle = col;
    g.lineWidth = 2;
    g.beginPath(); g.arc(ax, ay, spread + 5, 0, TAU); g.stroke();
    g.beginPath();
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU;
      g.moveTo(ax + Math.cos(a) * (spread - 2), ay + Math.sin(a) * (spread - 2));
      g.lineTo(ax + Math.cos(a) * (spread + 12), ay + Math.sin(a) * (spread + 12));
    }
    g.stroke();
    r.circle(ax, ay, 2.2, col);
    if (this.hitMark > 0) {
      g.strokeStyle = '#ffd166';
      g.lineWidth = 2.5;
      g.beginPath();
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + Math.PI / 4;
        g.moveTo(ax + Math.cos(a) * 6, ay + Math.sin(a) * 6);
        g.lineTo(ax + Math.cos(a) * 13, ay + Math.sin(a) * 13);
      }
      g.stroke();
    }
    if (reloading) {
      const t = 1 - this.reloading / BirdHunt.RELOAD_TIME;
      g.strokeStyle = '#7dffb0';
      g.lineWidth = 3;
      g.beginPath(); g.arc(ax, ay, spread + 11, -Math.PI / 2, -Math.PI / 2 + TAU * t); g.stroke();
    }

    // патроны
    r.panel(12, h - 48, this.maxAmmo * 15 + 14, 36, 10, 0.5);
    for (let i = 0; i < this.maxAmmo; i++) {
      const x = 20 + i * 15;
      const full = i < this.ammo;
      r.roundRect(x, h - 41, 9, 22, 3, full ? '#e0483c' : 'rgba(255,255,255,0.14)');
      if (full) r.roundRect(x, h - 26, 9, 7, 2, '#e9c46a');
    }
    if (reloading) r.label('перезарядка…', 20 + this.maxAmmo * 15 + 12, h - 30, 12, '#7dffb0');
    else if (this.ammo <= 2) r.label('удержи кнопку — перезарядка', 20 + this.maxAmmo * 15 + 12, h - 30, 12, '#ffd9a0');

    r.label(`${Math.floor(this.score)}`, 18, 30, 28, '#ffffff', 'left', 800);
    r.label(`волна ${this.wave}`, 18, 55, 13, '#e6eeff');
    if (this.streak > 1) r.label(`серия ×${this.streak}`, 18, 75, 15, '#ffd166');

    const low = this.timeLeft < 10;
    const tw = 150;
    r.bar(w / 2 - tw / 2, 16, tw, 7, this.timeLeft / 75, low ? '#ff6b6b' : '#ffd166', 'rgba(8,12,26,0.55)');
    r.label(`${this.timeLeft.toFixed(1)}`, w / 2, 40, low ? 24 : 20, low ? '#ff6b6b' : '#ffffff', 'center', 800);

    if (this.waveBanner > 0) {
      g.globalAlpha = clamp(this.waveBanner * 2, 0, 1) * clamp((1.6 - this.waveBanner) * 6, 0, 1);
      r.label(`ВОЛНА ${this.wave}`, w / 2, h * 0.3, 26, '#ffffff', 'center', 800);
      g.globalAlpha = 1;
    }

    r.restore();
    this.shell.render(ctx);
  }

  private drawBird(ctx: SceneContext, b: Bird) {
    if (!b.alive && !b.falling) return;
    const g = ctx.r.ctx;
    const k = KINDS[b.kind];
    const s = b.r / 16;
    const wing = b.falling ? 0.3 : Math.sin(b.flap);
    g.save();
    g.translate(b.x, b.y);
    if (b.falling) g.rotate(b.flap);
    else g.rotate(clamp(b.vy / 500, -0.5, 0.5) * (b.vx >= 0 ? 1 : -1));
    g.scale((b.vx >= 0 ? 1 : -1) * s, s);

    // дальнее крыло
    g.fillStyle = k.wing;
    g.beginPath();
    g.moveTo(4, -2); g.quadraticCurveTo(-4, -8 - 20 * wing, -18, -4 - 22 * wing); g.quadraticCurveTo(-8, -2, -6, 2);
    g.fill();
    // хвост
    g.fillStyle = k.wing;
    g.beginPath(); g.moveTo(-12, -2); g.lineTo(-26, -6); g.lineTo(-24, 4); g.lineTo(-12, 4); g.fill();
    // тело
    g.fillStyle = b.hurt > 0 ? '#ffffff' : k.body;
    g.beginPath(); g.ellipse(0, 0, 16, 9.5, 0, 0, TAU); g.fill();
    g.fillStyle = b.hurt > 0 ? '#ffffff' : k.belly;
    g.beginPath(); g.ellipse(1, 3.5, 12, 5, 0, 0, Math.PI); g.fill();
    // голова
    g.fillStyle = b.hurt > 0 ? '#ffffff' : k.body;
    g.beginPath(); g.arc(14, -5, 7, 0, TAU); g.fill();
    g.fillStyle = '#f2a23a';
    g.beginPath(); g.moveTo(19.5, -7); g.lineTo(28, -4); g.lineTo(19.5, -2); g.fill();
    g.fillStyle = '#ffffff';
    g.beginPath(); g.arc(15.5, -6.5, 2.4, 0, TAU); g.fill();
    g.fillStyle = '#10131c';
    g.beginPath(); g.arc(16.2, -6.5, 1.2, 0, TAU); g.fill();
    // ближнее крыло
    g.fillStyle = k.wing;
    g.beginPath();
    g.moveTo(6, 0); g.quadraticCurveTo(-2, -4 - 24 * wing, -20, -2 - 26 * wing); g.quadraticCurveTo(-10, 2, -6, 4);
    g.fill();
    g.restore();
  }
}
