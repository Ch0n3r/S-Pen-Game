import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { angleDiff, clamp, damp, lerp, makeRng, TAU } from '../core/math';

const TRAIL_LEN = 10;
const MAX_FISH = 24;
const MAX_MOTES = 36;
const MAX_RIPPLES = 28;
const MAX_KELP = 11;

interface Fish {
  x: number;
  y: number;
  px: number;
  py: number;
  vx: number;
  vy: number;
  angle: number;
  size: number;
  swimPhase: number;
  swimRate: number;
  /** 0..1: how strongly the fish is currently lit/charmed by the hover lure. */
  lit: number;
  /** Golden pearl fish give bonus score and coin on shelter. */
  golden: boolean;
  /** Sheltered animation timer (> 0 while shrinking into nursery). */
  sheltered: number;
  /** Pre-allocated ring buffer for smooth fin/wake trail. */
  tx: Float32Array;
  ty: Float32Array;
  tHead: number;
}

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
}

/**
 * «Световой рой» (SHOAL) — бесконтактная игра над экраном (hover).
 *
 * Перо над стеклом зажигает мягкий подводный фонарь: светящиеся рыбы
 * плавно разворачиваются в луч, тянутся за движением света и собираются
 * в отмеченные заводи. Касание экрана или увод пера мгновенно гасит фонарь.
 */
export class Shoal implements Scene {
  name = 'shoal';

  private shell = new Shell('shoal', () => this.restart());
  private ctxRef: SceneContext | null = null;
  private rng = makeRng(17);

  private w = 0;
  private h = 0;
  private waterY = 54;
  private floorY = 340;

  private fish: Fish[] = [];
  private motes: Mote[] = [];
  private ripples: Ripple[] = [];
  private kelp: Kelp[] = [];

  private nursery: Nursery = { x: 0, y: 0, r: 46, quota: 5, delivered: 0, bloom: 0, pulse: 0 };

  // Hover lure state: strictly derived from surface.phase === 'hover'.
  private lureActive = false;
  private lureX = 0;
  private lureY = 0;
  private lureVx = 0;
  private lureVy = 0;
  private lureDist = 0.5;
  private lureGlow = 0;
  private hasHovered = false;

  private tide = 1;
  private score = 0;
  private timeLeft = 45;
  private maxTime = 60;
  private currentVx = 0;
  private currentVy = 0;
  private streak = 0;
  private streakT = 0;
  private t = 0;
  private tideBanner = 0;

  // Cached static cutaway backdrop canvas, rebuilt only on resize.
  private bgCanvas: HTMLCanvasElement | null = null;
  private bgW = 0;
  private bgH = 0;

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.shell.score = () => this.score;
    this.resetWorld(ctx);
    this.shell.begin(ctx, 3);
  }

  exit(_ctx: SceneContext) {
    this.lureActive = false;
    this.lureGlow = 0;
    this.clearRipples();
    this.bgCanvas = null;
    this.bgW = 0;
    this.bgH = 0;
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext) {
    this.lureActive = false;
    this.lureGlow = 0;
    this.shell.pause(ctx);
  }

  private restart() {
    const ctx = this.ctxRef;
    if (!ctx) return;
    this.resetWorld(ctx);
    this.shell.begin(ctx, 3);
  }

  private clearRipples() {
    if (this.ripples.length === 0) {
      for (let i = 0; i < MAX_RIPPLES; i++) {
        this.ripples.push({ active: false, x: 0, y: 0, r: 0, maxR: 30, life: 0, maxLife: 1, color: '#A0F2DB' });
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
    this.rng = makeRng((Date.now() & 0xffff) || 42);
    this.computeLayout(ctx.w, ctx.h);

    this.tide = 1;
    this.score = 0;
    this.timeLeft = 45;
    this.currentVx = 0;
    this.currentVy = 0;
    this.streak = 0;
    this.streakT = 0;
    this.t = 0;
    this.tideBanner = 0;

    this.lureActive = false;
    this.lureX = ctx.w * 0.5;
    this.lureY = (this.waterY + this.floorY) * 0.5;
    this.lureVx = 0;
    this.lureVy = 0;
    this.lureDist = 0.5;
    this.lureGlow = 0;
    this.hasHovered = false;
    this.clearRipples();

    // Build kelp silhouettes anchored along the seabed.
    this.kelp.length = 0;
    for (let i = 0; i < MAX_KELP; i++) {
      const kx = ((i + 0.4 + this.rng() * 0.45) / MAX_KELP) * this.w;
      this.kelp.push({
        x: kx,
        h: (this.floorY - this.waterY) * (0.18 + this.rng() * 0.28),
        phase: this.rng() * TAU,
        sway: 6 + this.rng() * 8,
        tone: i % 2 === 0 ? 'rgba(13, 38, 52, 0.85)' : 'rgba(20, 56, 72, 0.72)',
      });
    }

    // Build ambient plankton motes.
    this.motes.length = 0;
    for (let i = 0; i < MAX_MOTES; i++) {
      this.motes.push({
        x: this.rng() * this.w,
        y: lerp(this.waterY + 12, this.floorY - 12, this.rng()),
        r: 1 + this.rng() * 1.8,
        alpha: 0.16 + this.rng() * 0.32,
        phase: this.rng() * TAU,
        speed: 8 + this.rng() * 14,
      });
    }

    // Place first nursery safely, then spawn fish school away from it & pause corner.
    this.placeNursery(true);
    this.fish.length = 0;
    this.populateSchool(18);
  }

  private populateSchool(targetCount: number) {
    const count = Math.min(MAX_FISH, targetCount);
    while (this.fish.length < count) {
      let fx = 0;
      let fy = 0;
      for (let attempt = 0; attempt < 16; attempt++) {
        fx = lerp(42, this.w - 42, this.rng());
        fy = lerp(this.waterY + 26, this.floorY - 26, this.rng());
        const distNursery = Math.hypot(fx - this.nursery.x, fy - this.nursery.y);
        const inPauseCorner = fx > this.w - 86 && fy < 84;
        if (distNursery > this.nursery.r + 56 && !inPauseCorner) break;
      }
      const angle = this.rng() * TAU;
      const spd = 28 + this.rng() * 20;
      const golden = this.tide >= 2 && this.rng() < 0.14;
      const tx = new Float32Array(TRAIL_LEN);
      const ty = new Float32Array(TRAIL_LEN);
      tx.fill(fx);
      ty.fill(fy);
      this.fish.push({
        x: fx,
        y: fy,
        px: fx,
        py: fy,
        vx: Math.cos(angle) * spd,
        vy: Math.sin(angle) * spd,
        angle,
        size: golden ? 10.5 : 8 + this.rng() * 3.2,
        swimPhase: this.rng() * TAU,
        swimRate: 7.5 + this.rng() * 3.5,
        lit: 0,
        golden,
        sheltered: 0,
        tx,
        ty,
        tHead: 0,
      });
      // Keep school bounded
    }
  }

  private placeNursery(initial = false) {
    const minDim = Math.min(this.w, this.h);
    const r = clamp(minDim * 0.125, 38, 56);
    const padX = Math.max(46, r + 16);
    const minY = this.waterY + r + 18;
    const maxY = Math.max(minY + 10, this.floorY - r - 18);

    let bestX = this.w * 0.5;
    let bestY = (minY + maxY) * 0.5;
    const minJump = minDim * 0.34;
    const prevX = this.nursery.x;
    const prevY = this.nursery.y;
    for (let attempt = 0; attempt < 24; attempt++) {
      const cx = lerp(padX, Math.max(padX + 10, this.w - padX), this.rng());
      const cy = lerp(minY, maxY, this.rng());
      // Never overlap top-right pause button zone (w - 84 .. w, 0 .. 84).
      if (cx > this.w - 88 - r && cy < 84 + r) continue;
      if (!initial && Math.hypot(cx - prevX, cy - prevY) < minJump) continue;
      bestX = cx;
      bestY = cy;
      break;
    }

    const quota = Math.min(10, 4 + Math.floor((this.tide + 1) * 0.8));
    this.nursery = {
      x: bestX,
      y: bestY,
      r,
      quota,
      delivered: 0,
      bloom: 1,
      pulse: 0,
    };
  }

  private advanceTide(ctx: SceneContext) {
    for (let i = this.fish.length - 1; i >= 0; i--) {
      if (this.fish[i].sheltered > 0) this.fish.splice(i, 1);
    }
    this.tide += 1;
    const bonus = 200 + this.tide * 50;
    this.score += bonus;
    const coins = this.tide >= 3 ? 3 : 2;
    ctx.save.coins += coins;
    this.timeLeft = Math.min(this.maxTime, this.timeLeft + 9);
    this.tideBanner = 2.0;

    ctx.audio.win();
    ctx.input.vibrate(26);
    ctx.r.popup(this.nursery.x, this.nursery.y - this.nursery.r - 12, `ПРИЛИВ ${this.tide}  +${bonus}`, '#FFAE73', 18);
    ctx.r.burst(this.nursery.x, this.nursery.y, 24, 190, '#A0F2DB', 0.75);

    // Gentle shifting tidal current on tide 2+.
    if (this.tide >= 2) {
      const cAngle = (this.tide % 2 === 0 ? 0.12 : Math.PI - 0.12) + (this.rng() - 0.5) * 0.35;
      const cSpeed = Math.min(34, 10 + (this.tide - 1) * 5);
      this.currentVx = Math.cos(cAngle) * cSpeed;
      this.currentVy = Math.sin(cAngle) * cSpeed * 0.45;
    }

    this.placeNursery(false);
    this.populateSchool(Math.min(MAX_FISH, 16 + this.tide * 2));
  }

  update(ctx: SceneContext, dt: number) {
    if (ctx.w !== this.w || ctx.h !== this.h) {
      this.computeLayout(ctx.w, ctx.h);
    }

    if (!this.shell.update(ctx, dt)) {
      this.lureActive = false;
      this.lureGlow = damp(this.lureGlow, 0, 0.06, dt);
      return;
    }

    this.t += dt;
    if (this.tideBanner > 0) this.tideBanner = Math.max(0, this.tideBanner - dt);
    if (this.streakT > 0) {
      this.streakT -= dt;
      if (this.streakT <= 0) this.streak = 0;
    }
    this.nursery.bloom = damp(this.nursery.bloom, 0, 0.18, dt);
    this.nursery.pulse += dt * 2.8;

    // 1. Read hover surface strictly: only active when phase === 'hover'.
    const surf = ctx.input.surface;
    const isHover = surf.phase === 'hover';

    if (isHover) {
      const nx = clamp(surf.x, 0, 1) * this.w;
      const ny = clamp(surf.y, 0, 1) * this.h;
      if (!this.lureActive) {
        this.lureX = nx;
        this.lureY = ny;
        this.lureVx = 0;
        this.lureVy = 0;
        this.spawnRipple(nx, ny, 34, '#A0F2DB', 0.4);
      } else {
        this.lureVx = damp(this.lureVx, (nx - this.lureX) / dt, 0.08, dt);
        this.lureVy = damp(this.lureVy, (ny - this.lureY) / dt, 0.08, dt);
        this.lureX = nx;
        this.lureY = ny;
      }
      this.lureActive = true;
      this.lureDist = clamp(surf.distance, 0, 1);
      this.lureGlow = damp(this.lureGlow, 1, 0.07, dt);
      if (!this.hasHovered) {
        this.hasHovered = true;
      }
    } else {
      // Leave or touch removes lure immediately; never use stale coords.
      if (this.lureActive) {
        this.spawnRipple(this.lureX, this.lureY, 44, '#EBF2EA', 0.35);
      }
      this.lureActive = false;
      this.lureVx = 0;
      this.lureVy = 0;
      this.lureGlow = damp(this.lureGlow, 0, 0.05, dt);
    }

    // 2. Timer ticks ONLY after first valid hover input.
    if (this.hasHovered) {
      this.timeLeft -= dt;
      if (this.timeLeft <= 0) {
        this.timeLeft = 0;
        this.lureActive = false;
        this.shell.finish(ctx, {
          title: this.tide > 1 ? 'ПРИЛИВ ЗАВЕРШЁН' : 'ВРЕМЯ ВЫШЛО',
          score: this.score,
          note: `Приливов: ${this.tide - 1}`,
          win: this.tide >= 2,
        });
        return;
      }
    }

    // 3. Update ambient motes.
    for (let i = 0; i < this.motes.length; i++) {
      const m = this.motes[i];
      m.phase += dt * 1.4;
      m.x += (this.currentVx * 0.7 + Math.sin(m.phase) * m.speed * 0.35) * dt;
      m.y += (this.currentVy * 0.7 - m.speed * 0.25) * dt;
      if (m.x < -8) m.x = this.w + 8;
      if (m.x > this.w + 8) m.x = -8;
      if (m.y < this.waterY + 6) m.y = this.floorY - 10;
      if (m.y > this.floorY - 6) m.y = this.waterY + 10;
    }

    // 4. Update ripples.
    for (let i = 0; i < this.ripples.length; i++) {
      const rp = this.ripples[i];
      if (!rp.active) continue;
      rp.life -= dt;
      if (rp.life <= 0) {
        rp.active = false;
        continue;
      }
      const prog = 1 - rp.life / rp.maxLife;
      rp.r = lerp(4, rp.maxR, prog);
    }

    // 5. Update fish school: boids + light-bending + nursery collection.
    const lureR = clamp(Math.min(this.w, this.h) * 0.34, 98, 155);
    const pickupR = this.nursery.r + 10;
    const minSpeed = 32;
    const maxSpeed = 165;
    const waterTop = this.waterY + 14;
    const waterBot = this.floorY - 14;

    // Lead point slightly ahead of moving lure so fish curve & flow with the pen.
    const lureSpeed = Math.hypot(this.lureVx, this.lureVy);
    const leadScale = clamp(lureSpeed / 420, 0, 1) * 26;
    const leadX = lureSpeed > 15 ? this.lureX + (this.lureVx / lureSpeed) * leadScale : this.lureX;
    const leadY = lureSpeed > 15 ? this.lureY + (this.lureVy / lureSpeed) * leadScale : this.lureY;

    let completedTide = false;

    for (let i = this.fish.length - 1; i >= 0; i--) {
      const f = this.fish[i];
      f.px = f.x;
      f.py = f.y;

      if (f.sheltered > 0) {
        f.sheltered -= dt;
        f.x = damp(f.x, this.nursery.x, 0.08, dt);
        f.y = damp(f.y, this.nursery.y, 0.08, dt);
        if (f.sheltered <= 0) {
          this.fish.splice(i, 1);
        }
        continue;
      }

      let fx = 0;
      let fy = 0;

      // Neighbor schooling forces (separation + alignment + light cohesion).
      let sepX = 0, sepY = 0;
      let aliX = 0, aliY = 0, aliCount = 0;
      for (let j = 0; j < this.fish.length; j++) {
        if (i === j) continue;
        const o = this.fish[j];
        if (o.sheltered > 0) continue;
        const dx = f.x - o.x;
        const dy = f.y - o.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < 784 && d2 > 0.01) {
          const inv = 1 / Math.sqrt(d2);
          sepX += dx * inv * (28 - Math.sqrt(d2));
          sepY += dy * inv * (28 - Math.sqrt(d2));
        }
        if (d2 < 4225) {
          aliX += o.vx;
          aliY += o.vy;
          aliCount++;
        }
      }
      fx += sepX * 3.2;
      fy += sepY * 3.2;
      if (aliCount > 0) {
        fx += (aliX / aliCount - f.vx) * 0.65;
        fy += (aliY / aliCount - f.vy) * 0.65;
      }

      // Light-bending lure attraction (only when hovering).
      let inLight = false;
      if (this.lureActive) {
        const dx = leadX - f.x;
        const dy = leadY - f.y;
        const dist = Math.hypot(dx, dy);
        if (dist < lureR) {
          inLight = true;
          const falloff = 1 - dist / lureR;
          const pull = (180 + falloff * 240) * (0.45 + 0.55 * f.lit);
          if (dist > 14) {
            fx += (dx / dist) * pull;
            fy += (dy / dist) * pull;
          }
          // Inherit a fraction of lure sweep velocity so moving light feels responsive.
          fx += this.lureVx * 0.28 * falloff;
          fy += this.lureVy * 0.28 * falloff;
        }
      }
      f.lit = damp(f.lit, inLight ? 1 : 0, inLight ? 0.14 : 0.28, dt);

      // Gentle wandering + tidal current.
      f.swimPhase += dt * f.swimRate * (1 + f.lit * 0.45);
      const wander = Math.sin(f.swimPhase * 0.35 + i) * 24;
      fx += Math.cos(f.angle + Math.PI * 0.5) * wander + this.currentVx * 0.85;
      fy += Math.sin(f.angle + Math.PI * 0.5) * wander + this.currentVy * 0.85;

      // Soft boundary & pause-corner repulsion.
      const edgePad = 34;
      if (f.x < edgePad) fx += (edgePad - f.x) * 7.5;
      if (f.x > this.w - edgePad) fx -= (f.x - (this.w - edgePad)) * 7.5;
      if (f.y < waterTop + 14) fy += (waterTop + 14 - f.y) * 8.5;
      if (f.y > waterBot - 14) fy -= (f.y - (waterBot - 14)) * 8.5;
      if (f.x > this.w - 88 && f.y < 84) {
        fx -= 180;
        fy += 140;
      }

      // Before first hover, gently keep fish out of the nursery so nothing auto-scores.
      const ndx = f.x - this.nursery.x;
      const ndy = f.y - this.nursery.y;
      const nDist = Math.hypot(ndx, ndy);
      if (!this.hasHovered && nDist < pickupR + 28 && nDist > 0.1) {
        fx += (ndx / nDist) * 220;
        fy += (ndy / nDist) * 220;
      }

      // Integrate velocity with smooth speed bounds.
      f.vx += fx * dt;
      f.vy += fy * dt;
      const spd = Math.hypot(f.vx, f.vy);
      const targetMax = inLight ? maxSpeed : maxSpeed * 0.58;
      if (spd > targetMax) {
        const s = damp(spd, targetMax, 0.12, dt) / spd;
        f.vx *= s;
        f.vy *= s;
      } else if (spd < minSpeed) {
        const a = spd > 0.5 ? Math.atan2(f.vy, f.vx) : f.angle;
        f.vx = Math.cos(a) * minSpeed;
        f.vy = Math.sin(a) * minSpeed;
      }

      f.x = clamp(f.x + f.vx * dt, 10, this.w - 10);
      f.y = clamp(f.y + f.vy * dt, waterTop, waterBot);

      const moveAngle = Math.atan2(f.vy, f.vx);
      f.angle += angleDiff(f.angle, moveAngle) * clamp(dt * 10, 0, 1);

      // Update trail ring buffer.
      f.tHead = (f.tHead + 1) % TRAIL_LEN;
      f.tx[f.tHead] = f.x;
      f.ty[f.tHead] = f.y;

      // Check nursery shelter (only after first valid hover).
      if (this.hasHovered && nDist <= pickupR && !completedTide) {
        f.sheltered = 0.22;
        this.nursery.delivered += 1;
        this.nursery.bloom = 0.85;
        this.streak = Math.min(8, this.streak + 1);
        this.streakT = 2.6;

        const basePts = f.golden ? 120 : 50;
        const charmedBonus = f.lit > 0.2 ? 25 : 0;
        const streakBonus = (this.streak - 1) * 10;
        const pts = basePts + charmedBonus + streakBonus;
        this.score += pts;
        if (f.golden) ctx.save.coins += 1;

        ctx.audio.pickup();
        ctx.input.vibrate(14);
        this.spawnRipple(this.nursery.x, this.nursery.y, this.nursery.r * 1.65, f.golden ? '#FFAE73' : '#A0F2DB', 0.55);
        ctx.r.burst(f.x, f.y, 9, 110, f.golden ? '#FFAE73' : '#A0F2DB', 0.45);
        ctx.r.popup(
          this.nursery.x + (this.rng() - 0.5) * 24,
          this.nursery.y - this.nursery.r * 0.65,
          `+${pts}`,
          f.golden ? '#FFAE73' : '#A0F2DB',
          f.golden ? 17 : 14
        );

        if (this.nursery.delivered >= this.nursery.quota) {
          completedTide = true;
        }
      }
    }

    if (completedTide) {
      this.advanceTide(ctx);
    } else if (this.fish.length < 12) {
      // Keep school healthy if many fish were sheltered.
      this.populateSchool(16 + Math.min(8, this.tide));
    }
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
    sky.addColorStop(1, '#10283A');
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
    g.fillStyle = '#EBF2EA';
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
    water.addColorStop(0.35, '#10283A');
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
    const w = ctx.w;
    const h = ctx.h;
    if (w !== this.w || h !== this.h) {
      this.computeLayout(w, h);
    }

    // 1. Static cutaway backdrop.
    g.setTransform(r.dpr, 0, 0, r.dpr, 0, 0);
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
      const sway = Math.sin(this.t * 1.4 + k.phase) * k.sway + this.currentVx * 0.25;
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
    for (let i = 0; i < this.motes.length; i++) {
      const m = this.motes[i];
      g.globalAlpha = m.alpha * (0.65 + 0.35 * Math.sin(m.phase));
      g.fillStyle = '#A0F2DB';
      g.beginPath();
      g.arc(m.x, m.y, m.r, 0, TAU);
      g.fill();
    }
    g.globalAlpha = 1;

    // 5. Nursery sanctuary (target zone).
    this.drawNursery(ctx);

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

    // 8. Hover lure (only visible when hovering / fading out).
    if (this.lureGlow > 0.02) {
      this.drawLure(ctx);
    }

    // 9. Particles & floating popups.
    r.camX = w / 2;
    r.camY = h / 2;
    r.camZoom = 1;
    r.camRot = 0;
    r.camera();
    r.drawParticles();
    r.restore();
    r.drawPopups();
    // 10. Target beacon & HUD (respecting top-right pause button).
    this.drawHud(ctx);

    // 11. Shell overlay (countdown / pause / game over / pause button).
    this.shell.render(ctx);
  }

  private drawNursery(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const n = this.nursery;
    const frac = clamp(n.delivered / n.quota, 0, 1);
    const pulse = 1 + Math.sin(n.pulse) * 0.045 + n.bloom * 0.14;
    const rad = n.r * pulse;

    r.glow(n.x, n.y, rad * 1.9, '#FFAE73', 0.22 + n.bloom * 0.25);

    // Subtle interior fill.
    g.globalAlpha = 0.14 + n.bloom * 0.12;
    r.circle(n.x, n.y, rad, '#FFAE73');
    g.globalAlpha = 1;

    // Outer optical contour ring.
    g.globalAlpha = 0.45;
    r.ring(n.x, n.y, rad + 6, '#A0F2DB', 1);
    g.globalAlpha = 0.85;
    r.ring(n.x, n.y, rad, '#FFAE73', 2);
    g.globalAlpha = 1;

    // Quota progress arc.
    if (frac > 0) {
      g.strokeStyle = '#A0F2DB';
      g.lineWidth = 3.5;
      g.lineCap = 'round';
      g.beginPath();
      g.arc(n.x, n.y, rad, -Math.PI / 2, -Math.PI / 2 + TAU * frac);
      g.stroke();
      g.lineCap = 'butt';
    }

    // Clear quota badge inside nursery.
    r.label(`${n.delivered}/${n.quota}`, n.x, n.y, 15, '#EBF2EA', 'center', 800);
  }

  private drawFish(ctx: SceneContext, f: Fish, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const fx = lerp(f.px, f.x, alpha);
    const fy = lerp(f.py, f.y, alpha);
    const shrink = f.sheltered > 0 ? clamp(f.sheltered / 0.22, 0, 1) : 1;
    const s = f.size * shrink;
    if (s <= 0.8) return;

    const bodyColor = f.golden ? '#FFAE73' : f.lit > 0.2 ? '#A0F2DB' : '#6ED4C2';
    const finColor = f.golden ? '#FFD7A8' : '#EBF2EA';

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

    if (f.lit > 0.15 || f.golden) {
      r.glow(fx, fy, s * (1.8 + f.lit * 1.1), bodyColor, (0.22 + f.lit * 0.28) * shrink);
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
    g.lineTo(-s * 1.35, -s * 0.45 + wag * s * 0.6);
    g.lineTo(-s * 1.1, wag * s * 0.3);
    g.lineTo(-s * 1.35, s * 0.45 + wag * s * 0.6);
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
    g.moveTo(s * 0.95, 0);
    g.quadraticCurveTo(s * 0.2, -s * 0.5, -s * 0.75, 0);
    g.quadraticCurveTo(s * 0.2, s * 0.5, s * 0.95, 0);
    g.closePath();
    g.fill();

    // Luminous eye.
    g.fillStyle = '#EBF2EA';
    g.beginPath();
    g.arc(s * 0.48, -s * 0.1, Math.max(1.2, s * 0.14), 0, TAU);
    g.fill();

    g.restore();
    g.globalAlpha = 1;
  }

  private drawLure(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const lureR = clamp(Math.min(this.w, this.h) * 0.34, 98, 155);
    // Distance is strictly cosmetic (closer pen -> tighter, brighter core).
    const prox = 1 - this.lureDist * 0.45;
    const a = this.lureGlow;

    r.glow(this.lureX, this.lureY, lureR * 0.72, '#A0F2DB', 0.28 * a * prox);
    r.glow(this.lureX, this.lureY, 26, '#EBF2EA', 0.42 * a);

    // Fine optical print-table contour rings.
    g.globalAlpha = 0.22 * a;
    r.ring(this.lureX, this.lureY, lureR, '#A0F2DB', 1);
    g.globalAlpha = 0.4 * a;
    r.ring(this.lureX, this.lureY, 22 + Math.sin(this.t * 4) * 2, '#A0F2DB', 1.4);
    g.globalAlpha = 0.9 * a;
    r.circle(this.lureX, this.lureY, 5.5 + prox * 2, '#EBF2EA');
    g.globalAlpha = 1;
  }

  private drawHud(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = this.w;

    r.ui();

    // Top-left compact HUD pill, safely clear of top-right pause button (w - 72..w).
    const maxHudW = Math.max(170, w - 92);
    const hudW = Math.min(310, maxHudW);
    const hudH = 34;
    r.panel(12, 10, hudW, hudH, 12, 0.62);

    const timeColor = this.timeLeft <= 10 ? '#FFAE73' : '#EBF2EA';
    const timeStr = `${Math.ceil(this.timeLeft)}с`;
    const scoreStr = `${Math.floor(this.score)}`;
    const tideStr = `ПРИЛИВ ${this.tide}`;

    r.text(tideStr, 22, 27, 11.5, '#A0F2DB', 'left', 800);
    r.text(scoreStr, 12 + hudW * 0.52, 27, 15, '#EBF2EA', 'center', 800);
    r.text(timeStr, 12 + hudW - 12, 27, 13.5, timeColor, 'right', 800);

    // Target beacon HUD: directional indicator when lure is far from nursery.
    if (this.shell.phase === 'playing') {
      const refX = this.lureActive ? this.lureX : w * 0.5;
      const refY = this.lureActive ? this.lureY : (this.waterY + this.floorY) * 0.5;
      const dx = this.nursery.x - refX;
      const dy = this.nursery.y - refY;
      const dist = Math.hypot(dx, dy);
      if (dist > this.nursery.r * 2.2) {
        const ang = Math.atan2(dy, dx);
        const bx = clamp(refX + Math.cos(ang) * 44, 24, w - 76);
        const by = clamp(refY + Math.sin(ang) * 44, this.waterY + 18, this.floorY - 18);
        g.save();
        g.translate(bx, by);
        g.rotate(ang);
        g.globalAlpha = 0.72;
        g.fillStyle = '#FFAE73';
        g.beginPath();
        g.moveTo(8, 0);
        g.lineTo(-4, -5);
        g.lineTo(-2, 0);
        g.lineTo(-4, 5);
        g.closePath();
        g.fill();
        g.restore();
      }
    }

    // Guidance banner before first valid hover input.
    if (this.shell.phase === 'playing' && !this.hasHovered) {
      const pw = Math.min(w - 28, 340);
      const px = (w - pw) * 0.5;
      const py = this.waterY + 12;
      r.panel(px, py, pw, 54, 14, 0.8);
      r.text('Держите перо над экраном, не касаясь стекла', w * 0.5, py + 19, 12.5, '#A0F2DB', 'center', 700);
      r.text('Ведите свет, чтобы направить рыб в заводь', w * 0.5, py + 37, 11.5, '#EBF2EA', 'center', 500);
    } else if (this.tideBanner > 0 && this.shell.phase === 'playing') {
      const a = clamp(this.tideBanner, 0, 1);
      g.globalAlpha = a;
      r.label(`ПРИЛИВ ${this.tide}`, w * 0.5, this.waterY + 26, 20, '#FFAE73', 'center', 800);
      if (this.tide >= 2) {
        r.text('Течение усилилось', w * 0.5, this.waterY + 46, 12, '#A0F2DB', 'center', 600);
      }
      g.globalAlpha = 1;
    }

    r.restore();
  }
}
