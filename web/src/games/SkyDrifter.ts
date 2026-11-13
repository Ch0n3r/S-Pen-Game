import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { clamp, compact, damp, fbm, lerp, makeNoise1D, makeRng, mixHex, TAU } from '../core/math';

interface Ring { x: number; y: number; r: number; taken: boolean; }
interface Rock { x: number; y: number; r: number; spin: number; rot: number; dead: boolean; }
interface Orb { x: number; y: number; taken: boolean; }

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

  // самолёт
  private px = 0; private py = 0;
  private vy = 0;
  private roll = 0;          // визуальный крен
  private heading = 0;       // направление носа, рад
  private speed = 0;
  private prevX = 0; private prevY = 0; // для интерполяции отрисовки

  private heat = 0;          // 0..1, форсаж
  private overheated = false;
  private boosting = false;
  private shield = false;
  private shieldFlash = 0;

  private rings: Ring[] = [];
  private rocks: Rock[] = [];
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
  private t = 0;
  /** Звёзды дальнего плана. Хранятся в мировых координатах и зацикливаются
   *  по мере полёта — так не нужен бесконечный массив. */
  private stars: { x: number; y: number; z: number }[] = [];
  private shell = new Shell('sky', () => this.restart(), {
    title: 'SKY DRIFTER', color: '#5ad2ff',
    hints: [
      'наклон вверх / вниз — высота',
      'наклон вбок — быстрее или медленнее',
      'кнопка стилуса — форсаж, следи за перегревом',
      'кольца подряд множат очки, щит спасает от одного удара',
    ],
  });
  private ctxRef: SceneContext | null = null;

  /** Сколько мира впереди старта держим пустым, px. */
  private static readonly SAFE_ZONE = 900;

  private static readonly BASE_SPEED = 250;
  private static readonly BOOST_SPEED = 480;
  /** Вертикальная скорость при полном наклоне, px/с. */
  private static readonly CLIMB = 430;
  /** Насколько наклон вбок меняет ход относительно крейсерского. */
  private static readonly SPEED_RANGE = 110;
  private static readonly MIN_SPEED = 130;
  private static readonly SEG = 40;           // шаг сэмплирования каньона, px
  private static readonly HULL = 12;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    const seed = (Date.now() & 0xffff) || 7;
    this.noiseTop = makeNoise1D(seed);
    this.noiseBot = makeNoise1D(seed ^ 0x9e37);
    this.rng = makeRng(seed);

    // Старт строго по центру коридора: раньше самолёт появлялся на y=0,
    // а коридор в этой точке мог быть смещён шумом — и раунд начинался
    // мгновенным ударом о скалу.
    this.px = 0;
    this.py = this.mid(0);
    this.prevX = this.px; this.prevY = this.py;
    this.vy = 0;
    this.heading = 0; this.roll = 0; this.speed = SkyDrifter.BASE_SPEED;
    this.heat = 0; this.overheated = false; this.boosting = false;
    this.shield = true; this.shieldFlash = 0;
    this.rings.length = 0; this.rocks.length = 0; this.orbs.length = 0;
    this.stars.length = 0;
    for (let i = 0; i < 120; i++) {
      this.stars.push({ x: this.rng() * 2400, y: this.rng(), z: 0.1 + this.rng() * 0.4 });
    }
    this.distance = 0; this.score = 0; this.combo = 1; this.comboTimer = 0;
    this.alive = true; this.deadTimer = 0; this.spawnCursor = 200; this.lastOrbAt = 0;

    ctx.r.camX = this.px + 180;
    ctx.r.camY = this.py;
    ctx.r.camZoom = 1;
    ctx.r.camRot = 0;
    this.generateAhead(ctx);
    this.shell.begin(ctx);
  }

  private mid(x: number) { return fbm(this.noiseTop, x * 0.0016, 4) * 220; }

  private halfWidth(x: number) {
    // Каньон сужается с дистанцией, но не до непроходимого: раньше к 60 км
    // щель становилась уже самолёта с камнем — проигрыш без вариантов.
    const tighten = clamp(1 - x / 70000, 0.6, 1);
    return (205 + fbm(this.noiseBot, x * 0.0027 + 50, 3) * 65) * tighten;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) return;
    const { pen, r, audio } = ctx;
    this.t += dt;

    if (!this.alive) {
      this.deadTimer += dt;
      r.camZoom = damp(r.camZoom, 1.35, 0.4, dt);
      if (this.deadTimer > 1.2) {
        this.shell.finish(ctx, {
          title: this.crashReason,
          score: this.score,
          note: `${(this.distance / 1000).toFixed(2)} км`,
        });
      }
      return;
    }

    this.prevX = this.px; this.prevY = this.py;

    // --- форсаж с перегревом ---------------------------------------------
    const wantBoost = pen.button && !this.overheated;
    if (wantBoost && !this.boosting) audio.boost();
    this.boosting = wantBoost;
    if (wantBoost) {
      this.heat = clamp(this.heat + dt * 0.4, 0, 1);
      if (this.heat >= 1) { this.overheated = true; audio.fail(); r.addShake(6); ctx.input.vibrate(40); }
    } else {
      this.heat = clamp(this.heat - dt * 0.32, 0, 1);
      if (this.overheated && this.heat < 0.3) this.overheated = false;
    }

    // --- управление --------------------------------------------------------
    const targetVy = pen.tiltY * SkyDrifter.CLIMB;
    this.vy = damp(this.vy, targetVy, 0.11, dt);

    // Горизонталь: наклон вбок сдвигает целевую скорость относительно потока.
    const cruise = wantBoost ? SkyDrifter.BOOST_SPEED : SkyDrifter.BASE_SPEED + Math.min(this.distance / 400, 70);
    const target = cruise + pen.tiltX * SkyDrifter.SPEED_RANGE;
    this.speed = damp(this.speed, target, wantBoost ? 0.16 : 0.28, dt);
    this.speed = Math.max(this.speed, SkyDrifter.MIN_SPEED);

    this.px += this.speed * dt;
    this.py += this.vy * dt;
    this.distance = this.px;

    // Нос смотрит туда, куда самолёт реально летит.
    this.heading = damp(this.heading, Math.atan2(this.vy, this.speed), 0.06, dt);
    this.roll = damp(this.roll, pen.tiltY * 0.8, 0.1, dt);
    this.shieldFlash = Math.max(0, this.shieldFlash - dt);

    // --- мир ---------------------------------------------------------------
    this.generateAhead(ctx);
    const behind = this.px - 500;
    compact(this.rings, (o) => o.x >= behind);
    compact(this.rocks, (o) => o.x >= behind && !o.dead);
    compact(this.orbs, (o) => o.x >= behind && !o.taken);
    for (const rock of this.rocks) rock.rot += rock.spin * dt;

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

    // --- столкновения -------------------------------------------------------
    const m = this.mid(this.px), hw = this.halfWidth(this.px);
    const top = m - hw, bottom = m + hw;
    const hull = SkyDrifter.HULL;
    if (this.py - hull < top || this.py + hull > bottom) {
      if (this.shield) {
        // Щит отбрасывает от стены — один шанс на ошибку.
        const hitTop = this.py - hull < top;
        this.py = hitTop ? top + hull + 4 : bottom - hull - 4;
        this.vy = hitTop ? 260 : -260;
        this.breakShield(ctx);
      } else {
        this.crash(ctx, 'СТЕНА КАНЬОНА');
        return;
      }
    }

    for (const rock of this.rocks) {
      if (rock.dead) continue;
      const dx = rock.x - this.px, dy = rock.y - this.py;
      const rr = rock.r * 0.9 + hull;
      if (dx * dx + dy * dy < rr * rr) {
        if (this.shield) {
          rock.dead = true;
          r.burst(rock.x, rock.y, 26, 320, '#8fd6ff', 0.7);
          this.breakShield(ctx);
        } else {
          this.crash(ctx, 'СТОЛКНОВЕНИЕ');
          return;
        }
      }
    }

    for (const ring of this.rings) {
      if (ring.taken) continue;
      const dx = ring.x - this.px;
      if (dx < -20) {
        // Кольцо осталось позади невзятым — серия обрывается.
        ring.taken = true;
        if (this.combo > 1) { this.combo = 1; }
        continue;
      }
      if (Math.abs(dx) < 18 && Math.abs(ring.y - this.py) < ring.r + 4) {
        ring.taken = true;
        this.combo = Math.min(this.combo + 1, 12);
        this.comboTimer = 4;
        const gain = 50 * this.combo;
        this.score += gain;
        ctx.save.coins += 1;
        audio.pickup();
        r.popup(ring.x, ring.y - ring.r - 8, `+${gain}`, '#ffd166');
        r.burst(ring.x, ring.y, 16, 220, '#ffd166', 0.5);
        ctx.input.vibrate(12);
      }
    }

    for (const orb of this.orbs) {
      if (orb.taken) continue;
      const dx = orb.x - this.px, dy = orb.y - this.py;
      if (dx * dx + dy * dy < 30 * 30) {
        orb.taken = true;
        this.shield = true;
        this.shieldFlash = 0.5;
        this.score += 100;
        audio.pickup();
        r.popup(orb.x, orb.y - 22, 'ЩИТ', '#8fd6ff');
        r.burst(orb.x, orb.y, 18, 200, '#8fd6ff', 0.5);
      }
    }

    this.comboTimer -= dt;
    if (this.comboTimer <= 0 && this.combo > 1) this.combo = 1;

    this.score += this.speed * dt * 0.08;

    // камера ведёт с опережением по курсу — игрок видит, куда летит
    r.camX = damp(r.camX, this.px + ctx.w * 0.22 + this.speed * 0.2, 0.16, dt);
    r.camY = damp(r.camY, lerp(this.py, m, 0.45) + this.vy * 0.08, 0.16, dt);
    r.camZoom = damp(r.camZoom, wantBoost ? 0.86 : 0.96, 0.3, dt);
    r.camRot = 0;
  }

  private breakShield(ctx: SceneContext) {
    this.shield = false;
    this.shieldFlash = 0.5;
    ctx.r.addShake(12);
    ctx.r.flash('#8fd6ff', 0.25);
    ctx.audio.explode();
    ctx.input.vibrate(50);
    ctx.r.popup(this.px, this.py - 30, 'ЩИТ ПОТЕРЯН', '#ff9f6b', 13);
  }

  private crash(ctx: SceneContext, reason: string) {
    this.alive = false;
    this.crashReason = reason;
    ctx.r.burst(this.px, this.py, 70, 520, '#ff6b4a', 1.1, 220);
    ctx.r.burst(this.px, this.py, 24, 260, '#ffd166', 0.8, 120);
    ctx.r.addShake(26);
    ctx.r.flash('#ff8a5c', 0.6);
    ctx.audio.explode();
    ctx.input.vibrate(120);
  }

  /** Генерируем контент только впереди камеры — мир бесконечный. */
  private generateAhead(ctx: SceneContext) {
    const horizon = this.px + ctx.w * 2;
    while (this.spawnCursor < horizon) {
      this.spawnCursor += 170;
      const x = this.spawnCursor;
      const m = this.mid(x), hw = this.halfWidth(x);
      const top = m - hw, bottom = m + hw, h = hw * 2;

      let ringY = NaN;
      if (this.rng() < 0.55) {
        const r = clamp(h * 0.15, 26, 46);
        ringY = lerp(top + r + 16, bottom - r - 16, this.rng());
        this.rings.push({ x, y: ringY, r, taken: false });
      }
      // В стартовой зоне препятствий нет: игрок должен успеть взять перо
      // и понять, куда летит, прежде чем появится первый камень.
      if (x < SkyDrifter.SAFE_ZONE) continue;

      // Камень стоит между «столбами» колец, а не в одной точке с кольцом.
      const rx = x + 85;
      const rm = this.mid(rx), rhw = this.halfWidth(rx);
      const rtop = rm - rhw, rbot = rm + rhw, rh = rhw * 2;

      // Плотность камней растёт с дистанцией — естественная кривая сложности.
      const rockChance = clamp(0.2 + x / 80000, 0.2, 0.62);
      if (this.rng() < rockChance) {
        const rr = Math.min(14 + this.rng() * 26, rh * 0.2);
        let y = lerp(rtop + rr, rbot - rr, this.rng());
        // Не ставим камень прямо за кольцом: взял кольцо — и сразу в скалу.
        if (!Number.isNaN(ringY) && Math.abs(y - ringY) < rr + 46) {
          y = ringY + (ringY > rm ? -1 : 1) * (rr + 60);
        }
        // Проход обязан оставаться: если по обе стороны тесно, прижимаем
        // камень к ближней стене.
        const gapTop = y - rr - rtop, gapBot = rbot - (y + rr);
        if (Math.max(gapTop, gapBot) < 84) y = gapTop < gapBot ? rtop + rr * 0.3 : rbot - rr * 0.3;
        this.rocks.push({ x: rx, y: clamp(y, rtop, rbot), r: rr,
          spin: (this.rng() - 0.5) * 0.8, rot: this.rng() * TAU, dead: false });
      } else if (!this.shield && x - this.lastOrbAt > 2600 && this.rng() < 0.35) {
        this.lastOrbAt = x;
        this.orbs.push({ x: rx, y: lerp(rtop + 50, rbot - 50, this.rng()), taken: false });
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

    // Небо теплеет с дистанцией: полёт из ночи в рассвет читается как прогресс.
    const dayT = clamp(this.distance / 40000, 0, 1);
    r.gradient([
      [0, mixHex('#060818', '#2a1c4a', dayT)],
      [0.55, mixHex('#0d1533', '#7a3f70', dayT)],
      [1, mixHex('#1a2a5c', '#e08a52', dayT)],
    ]);
    r.ui();
    // Светило низко над горизонтом
    const sunX = w * 0.72 - (r.camX * 0.004) % (w * 0.4), sunY = h * (0.62 - dayT * 0.2);
    r.glow(sunX, sunY, 150 + dayT * 60, dayT > 0.5 ? '#ffb070' : '#8fa8ff', 0.35);
    r.circle(sunX, sunY, 16 + dayT * 6, dayT > 0.5 ? '#ffe2b0' : '#e6ecff');

    // Звёзды: собственный параллакс, гаснут к рассвету.
    g.fillStyle = '#ffffff';
    for (const st of this.stars) {
      const sx = ((st.x - r.camX * st.z) % 2400 + 2400) % 2400 - 200;
      if (sx > w + 4) continue;
      const sy = st.y * h * 0.8;
      g.globalAlpha = (0.35 + st.z) * (1 - dayT * 0.8);
      const size = 0.8 + st.z * 2.4;
      g.fillRect(sx, sy, size, size);
    }
    g.globalAlpha = 1;

    // Дальние гряды — узкие полосы у верхнего и нижнего края, с параллаксом.
    // Середина экрана остаётся небу: там летит самолёт и видно светило.
    for (let layer = 0; layer < 2; layer++) {
      const k = 0.18 + layer * 0.2;
      g.fillStyle = layer === 0 ? mixHex('#0d1536', '#4a2c5e', dayT) : mixHex('#131d47', '#5e3464', dayT);
      for (const side of [-1, 1]) {
        const base = side < 0 ? h * (0.2 - layer * 0.09) : h * (0.8 + layer * 0.09);
        g.beginPath();
        g.moveTo(-10, side < 0 ? -10 : h + 10);
        for (let x = -10; x <= w + 30; x += 30) {
          const u = (x + r.camX * k) * 0.004 + layer * 37 + (side < 0 ? 0 : 91);
          g.lineTo(x, base + fbm(this.noiseBot, u, 3) * 46 * side - r.camY * k * 0.12);
        }
        g.lineTo(w + 30, side < 0 ? -10 : h + 10);
        g.fill();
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

    const rock0 = mixHex('#1a2a5e', '#3b2748', dayT);
    const rock1 = mixHex('#0c1434', '#1c1226', dayT);
    const rim = mixHex('#6f8fe0', '#ffb07a', dayT);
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
      // слои породы: тот же контур, сдвинутый вглубь
      g.strokeStyle = 'rgba(255,255,255,0.045)';
      g.lineWidth = 2;
      for (let d = 1; d <= 3; d++) {
        g.beginPath();
        for (let i = 0; i < n; i++) {
          const y = arr[i] + side * (d * 26 + Math.sin(xs[i] * 0.011 + d) * 7);
          i === 0 ? g.moveTo(xs[i], y) : g.lineTo(xs[i], y);
        }
        g.stroke();
      }
      // светящаяся кромка — граница опасности должна читаться мгновенно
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
      const pulse = 0.75 + Math.sin(this.t * 5 + ring.x) * 0.25;
      r.glow(ring.x, ring.y, ring.r * 1.5, '#ffd166', 0.28 * pulse);
      g.strokeStyle = '#ffd166';
      g.lineWidth = 4;
      g.beginPath(); g.ellipse(ring.x, ring.y, 9, ring.r, 0, 0, TAU); g.stroke();
      g.strokeStyle = '#fff3c4';
      g.lineWidth = 1.5;
      g.beginPath(); g.ellipse(ring.x, ring.y, 6, ring.r - 4, 0, 0, TAU); g.stroke();
    }

    for (const orb of this.orbs) {
      if (orb.taken) continue;
      const bob = Math.sin(this.t * 3 + orb.x) * 5;
      r.glow(orb.x, orb.y + bob, 34, '#8fd6ff', 0.6);
      r.circle(orb.x, orb.y + bob, 9, '#d8f2ff');
      r.ring(orb.x, orb.y + bob, 14, 'rgba(143,214,255,0.8)', 2);
    }

    for (const rock of this.rocks) {
      if (rock.dead) continue;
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
      g.fillStyle = mixHex('#46578f', '#6a4a5e', dayT);
      g.fill();
      g.strokeStyle = rim;
      g.lineWidth = 2;
      g.stroke();
      g.fillStyle = 'rgba(0,0,0,0.22)';
      g.beginPath();
      g.arc(rock.r * 0.2, rock.r * 0.2, rock.r * 0.55, 0, TAU);
      g.fill();
      g.restore();
    }

    r.drawParticles();

    // Скоростные штрихи: чем быстрее, тем гуще — ход читается телом.
    const over = clamp((this.speed - SkyDrifter.BASE_SPEED - 70) /
                 (SkyDrifter.BOOST_SPEED - SkyDrifter.BASE_SPEED - 70), 0, 1);
    if (over > 0.1) {
      g.strokeStyle = `rgba(200,230,255,${over * 0.3})`;
      g.lineWidth = 2;
      g.beginPath();
      for (let i = 0; i < 18; i++) {
        const sy = r.camY + ((i * 137) % 600) - 300;
        const sx = r.camX + halfW - ((this.px * 1.6 + i * 211) % (halfW * 2));
        g.moveTo(sx, sy);
        g.lineTo(sx - 40 - over * 80, sy);
      }
      g.stroke();
    }

    if (this.alive) {
      const ix = lerp(this.prevX, this.px, alpha);
      const iy = lerp(this.prevY, this.py, alpha);
      g.save();
      g.translate(ix, iy);
      g.rotate(this.heading);
      // пламя сопла
      const flame = 10 + over * 26 + (this.boosting ? 14 : 0) + Math.sin(this.t * 40) * 3;
      r.glow(-16, 0, 14 + flame * 0.7, this.heat > 0.7 ? '#ff7a4a' : '#5ad2ff', 0.7);
      g.fillStyle = this.heat > 0.7 ? '#ffb38a' : '#bfeeff';
      g.beginPath(); g.moveTo(-12, -4); g.lineTo(-12 - flame, 0); g.lineTo(-12, 4); g.closePath(); g.fill();

      const squash = Math.cos(clamp(this.roll, -1, 1) * 0.9);
      // дальнее крыло
      g.fillStyle = '#8ea4cf';
      g.beginPath(); g.moveTo(2, 0); g.lineTo(-12, -15 * squash - 3); g.lineTo(-16, -13 * squash - 3); g.lineTo(-8, 0); g.closePath(); g.fill();
      // фюзеляж
      g.fillStyle = '#eef4ff';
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
      // кабина
      g.fillStyle = '#39b6ee';
      g.beginPath(); g.ellipse(9, -2, 6, 3, -0.1, 0, TAU); g.fill();
      g.restore();

      if (this.shield || this.shieldFlash > 0) {
        const a = this.shield ? 0.55 + Math.sin(this.t * 4) * 0.15 : this.shieldFlash * 1.6;
        r.glow(ix, iy, 46, '#8fd6ff', a * 0.4);
        g.globalAlpha = clamp(a, 0, 1);
        r.ring(ix, iy, 27 + (this.shield ? 0 : (0.5 - this.shieldFlash) * 60), '#aee4ff', 2);
        g.globalAlpha = 1;
      }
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
    r.label(`${(this.distance / 1000).toFixed(2)} км`, 18, 56, 13, '#a9bde8');
    if (this.combo > 1) {
      r.label(`кольца ×${this.combo}`, 18, 78, 15, '#ffd166');
      r.bar(18, 90, 80, 4, this.comboTimer / 4, '#ffd166');
    }
    if (this.shield) r.label('◈ щит', 18, this.combo > 1 ? 108 : 78, 12, '#8fd6ff');

    // шкала перегрева
    const bw = 130, bx = ctx.w - bw - 72, by = 22;
    r.label(this.overheated ? 'ПЕРЕГРЕВ' : 'ФОРСАЖ', bx + bw, by + 22, 11,
      this.overheated ? '#ff8080' : '#9cc8ff', 'right');
    r.bar(bx, by, bw, 9, this.heat,
      this.overheated ? '#ff4d4d' : this.heat > 0.7 ? '#ff9f5a' : '#5ad2ff', 'rgba(8,12,26,0.6)');

    r.restore();
    this.shell.render(ctx);
  }
}
