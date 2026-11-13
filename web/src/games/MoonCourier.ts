import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { clamp, damp, fbm, lerp, makeNoise1D, makeRng, TAU } from '../core/math';

interface Pad { x: number; w: number; y: number; }

/**
 * MOON COURIER — посадочный модуль возит посылки между площадками.
 *
 * Управление:
 *   наклон пера влево/вправо — крен модуля (наклон = угол корпуса)
 *   кнопка стилуса           — тяга двигателя
 *
 * Наклон здесь задаёт именно УГОЛ, а не скорость вращения: канал наклона
 * самоцентрируется, значит стоит вернуть перо в нейтраль — модуль сам
 * встаёт вертикально. Для посадки это ровно то, что нужно.
 */
export class MoonCourier implements Scene {
  name = 'lander';

  private rng = makeRng(1);
  private heights: number[] = [];
  private pads: Pad[] = [];
  private stars: { x: number; y: number; s: number }[] = [];

  private x = 0; private y = 0;
  private px = 0; private py = 0;
  private vx = 0; private vy = 0;
  private angle = 0;
  private fuel = 100;
  private thrusting = false;
  private landed = true;
  private homePad = 0;
  private target = 1;
  private deliveries = 0;
  private lives = 3;
  private score = 0;
  private dead = 0;       // таймер после аварии
  private over = false;
  private overT = 0;
  private t = 0;
  private thrustSnd = 0;
  private note: { text: string; color: string; t: number } | null = null;

  private static readonly WORLD = 3200;
  private static readonly STEP = 20;
  private static readonly THRUST = 200;
  private static readonly SAFE_VY = 80;
  private static readonly SAFE_VX = 48;
  private static readonly SAFE_ANGLE = 0.38;
  private static readonly FOOT = 13;

  private shell = new Shell('lander', () => this.restart(), {
    title: 'MOON COURIER', color: '#c9d6ff',
    hints: [
      'кнопка стилуса — тяга двигателя',
      'наклон пера вбок — крен модуля, в нейтрали он сам встаёт ровно',
      'садись мягко и ровно на площадку с лучом',
      'каждая доставка дозаправляет; топливо не бесконечно',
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
    const seed = (Date.now() & 0xffff) | 11;
    this.rng = makeRng(seed);
    const noise = makeNoise1D(seed);

    // рельеф
    const n = Math.floor(MoonCourier.WORLD / MoonCourier.STEP) + 1;
    this.heights = [];
    for (let i = 0; i < n; i++) {
      const u = i * 0.035;
      this.heights.push(fbm(noise, u, 4) * 230 + fbm(noise, u * 4 + 70, 2) * 40);
    }
    // площадки: ровные полки через равные промежутки
    this.pads = [];
    const count = 6;
    for (let k = 0; k < count; k++) {
      const cx = ((k + 0.5) / count) * MoonCourier.WORLD + (this.rng() - 0.5) * 160;
      const w = 110 - k % 3 * 12;
      const i0 = Math.floor((cx - w / 2) / MoonCourier.STEP) - 1;
      const i1 = Math.ceil((cx + w / 2) / MoonCourier.STEP) + 1;
      const y = this.heights[Math.round(cx / MoonCourier.STEP)];
      for (let i = Math.max(0, i0); i <= Math.min(n - 1, i1); i++) this.heights[i] = y;
      this.pads.push({ x: cx, w, y });
    }
    this.stars = [];
    for (let i = 0; i < 110; i++) this.stars.push({ x: this.rng(), y: this.rng(), s: 0.6 + this.rng() * 1.6 });

    this.deliveries = 0; this.lives = 3; this.score = 0;
    this.over = false; this.overT = 0; this.note = null; this.dead = 0;
    this.homePad = 2;
    this.target = 3;
    this.fuel = 100;
    this.putOnPad();
    ctx.r.camX = this.x; ctx.r.camY = this.y - 60;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.shell.begin(ctx);
  }

  private putOnPad() {
    const p = this.pads[this.homePad];
    this.x = this.px = p.x;
    this.y = this.py = p.y - MoonCourier.FOOT;
    this.vx = 0; this.vy = 0; this.angle = 0;
    this.landed = true;
    this.thrusting = false;
  }

  private ground(x: number) {
    const f = clamp(x / MoonCourier.STEP, 0, this.heights.length - 1.001);
    const i = Math.floor(f);
    return lerp(this.heights[i], this.heights[i + 1], f - i);
  }

  private gravity() { return 62 + Math.min(this.deliveries, 10) * 4; }

  private say(text: string, color: string) { this.note = { text, color, t: 1.8 }; }

  private pickTarget() {
    let next = this.target;
    // Чем больше доставок, тем дальше следующая площадка.
    const far = this.deliveries >= 3;
    for (let tries = 0; tries < 20; tries++) {
      next = Math.floor(this.rng() * this.pads.length);
      const gap = Math.abs(next - this.homePad);
      if (gap >= 1 && (far || gap <= 2)) break;
    }
    if (next === this.homePad) next = (this.homePad + 1) % this.pads.length;
    this.target = next;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) return;
    const { pen, r, audio } = ctx;
    this.t += dt;
    if (this.note) { this.note.t -= dt; if (this.note.t <= 0) this.note = null; }

    if (this.over) {
      this.overT += dt;
      if (this.overT > 1.1) {
        this.shell.finish(ctx, { title: 'МОДУЛИ КОНЧИЛИСЬ', score: this.score, note: `доставок: ${this.deliveries}` });
      }
      return;
    }

    if (this.dead > 0) {
      this.dead -= dt;
      if (this.dead <= 0) {
        if (this.lives <= 0) { this.over = true; return; }
        this.fuel = Math.max(this.fuel, 60);
        this.putOnPad();
      }
      return;
    }

    this.px = this.x; this.py = this.y;
    const wantThrust = pen.button && this.fuel > 0;
    this.thrusting = wantThrust;

    if (this.landed) {
      this.angle = damp(this.angle, 0, 0.05, dt);
      if (wantThrust) { this.landed = false; this.vy = -25; }
    }

    if (!this.landed) {
      // крен: наклон пера = угол корпуса
      this.angle = damp(this.angle, clamp(pen.tiltX, -1, 1) * 1.05, 0.09, dt);
      this.vy += this.gravity() * dt;
      if (wantThrust) {
        this.vx += Math.sin(this.angle) * MoonCourier.THRUST * dt;
        this.vy -= Math.cos(this.angle) * MoonCourier.THRUST * dt;
        this.fuel = Math.max(0, this.fuel - 8.5 * dt);
        this.thrustSnd -= dt;
        if (this.thrustSnd <= 0) { this.thrustSnd = 0.07; audio.thrust(); }
        const ex = this.x - Math.sin(this.angle) * 14, ey = this.y + Math.cos(this.angle) * 14;
        for (let i = 0; i < 2; i++) {
          r.spawn(ex, ey,
            -Math.sin(this.angle) * 200 + (this.rng() - 0.5) * 70 + this.vx,
            Math.cos(this.angle) * 200 + (this.rng() - 0.5) * 70 + this.vy,
            0.35, 4, this.rng() < 0.5 ? '#ffb347' : '#ffe9a8', { drag: 2 });
        }
        if (this.fuel <= 0) { this.say('ТОПЛИВО КОНЧИЛОСЬ', '#ff8080'); audio.fail(); }
      }
      this.x += this.vx * dt;
      this.y += this.vy * dt;

      // границы мира: мягкая стена, а не обрыв в пустоту
      if (this.x < 40) { this.x = 40; this.vx = Math.abs(this.vx) * 0.3; }
      if (this.x > MoonCourier.WORLD - 40) { this.x = MoonCourier.WORLD - 40; this.vx = -Math.abs(this.vx) * 0.3; }
      // Потолок: выше модуль не уходит — иначе и он, и грунт пропадают из виду.
      if (this.ground(this.x) - this.y > 430 && this.vy < 0) this.vy *= Math.exp(-4 * dt);

      // --- касание грунта -----------------------------------------------------
      const F = MoonCourier.FOOT;
      const gl = this.ground(this.x - 11), gc = this.ground(this.x), gr = this.ground(this.x + 11);
      if (this.y + F >= Math.min(gl, gc, gr)) {
        let pad = -1;
        for (let i = 0; i < this.pads.length; i++) {
          const p = this.pads[i];
          if (Math.abs(this.x - p.x) < p.w / 2 - 8) pad = i;
        }
        const soft = Math.abs(this.vy) < MoonCourier.SAFE_VY && Math.abs(this.vx) < MoonCourier.SAFE_VX
                  && Math.abs(this.angle) < MoonCourier.SAFE_ANGLE;
        if (pad >= 0 && soft && this.vy >= -5) this.touchdown(ctx, pad);
        else if (pad >= 0 && this.vy < -5) { /* взлетаем с площадки — не касание */ }
        else this.crash(ctx, pad < 0 ? 'МИМО ПЛОЩАДКИ'
          : Math.abs(this.angle) >= MoonCourier.SAFE_ANGLE ? 'СЛИШКОМ КРИВО' : 'СЛИШКОМ БЫСТРО');
      }
    }

    // --- камера -----------------------------------------------------------------
    const alt = this.ground(this.x) - this.y;
    const tp = this.pads[this.target];
    // Камера чуть тянется к цели: игрок видит, куда лететь.
    const look = clamp((tp.x - this.x) * 0.18, -110, 110);
    r.camX = damp(r.camX, this.x + this.vx * 0.35 + look, 0.25, dt);
    // В кадре всегда и модуль, и грунт под ним: камера смотрит между ними,
    // а масштаб подбирается под высоту.
    r.camY = damp(r.camY, this.y + alt * 0.42 - 18, 0.22, dt);
    r.camZoom = damp(r.camZoom, clamp((ctx.h * 0.6) / (alt + 70), 0.48, 1.15), 0.35, dt);
  }

  private touchdown(ctx: SceneContext, pad: number) {
    const { r, audio } = ctx;
    const p = this.pads[pad];
    const impact = Math.abs(this.vy);
    this.landed = true;
    this.y = p.y - MoonCourier.FOOT;
    this.vx = 0; this.vy = 0;
    audio.thud();
    ctx.input.vibrate(20);
    for (let i = 0; i < 12; i++) {
      r.spawn(this.x + (this.rng() - 0.5) * 30, p.y, (this.rng() - 0.5) * 160, -this.rng() * 40,
        0.7, 4, '#9aa2c0', { additive: false, drag: 2 });
    }
    if (pad === this.target) {
      this.deliveries++;
      const softBonus = Math.round((1 - impact / MoonCourier.SAFE_VY) * 200);
      const gain = 400 + softBonus + Math.round(this.fuel) * 2 + this.deliveries * 50;
      this.score += gain;
      this.fuel = Math.min(100, this.fuel + 45);
      ctx.save.coins += 3;
      this.homePad = pad;
      this.pickTarget();
      audio.win();
      r.popup(this.x, this.y - 40, `+${gain}`, '#7dffb0', 20);
      r.burst(this.x, this.y, 30, 240, '#7dffb0', 0.8);
      this.say(softBonus > 140 ? 'МЯГКАЯ ПОСАДКА! ПОСЫЛКА ДОСТАВЛЕНА' : 'ПОСЫЛКА ДОСТАВЛЕНА', '#7dffb0');
    } else if (pad !== this.homePad) {
      this.homePad = pad;
      this.say('не та площадка — цель отмечена лучом', '#ffd166');
    }
  }

  private crash(ctx: SceneContext, why: string) {
    const { r, audio } = ctx;
    this.lives--;
    this.dead = 1.3;
    r.burst(this.x, this.y, 60, 380, '#ff8a4a', 1.0, 80);
    r.burst(this.x, this.y, 20, 180, '#d0d6e8', 1.2, 60);
    r.addShake(22);
    r.flash('#ff8a5c', 0.4);
    audio.explode();
    ctx.input.vibrate(120);
    this.say(why, '#ff8080');
  }

  render(ctx: SceneContext, alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.gradient([[0, '#04050d'], [0.7, '#0b1026'], [1, '#1b1d3a']]);

    r.ui();
    for (const s of this.stars) {
      const sx = ((s.x * w - r.camX * 0.03 * s.s) % w + w) % w;
      g.globalAlpha = 0.35 + 0.4 * Math.abs(Math.sin(this.t * 0.8 + s.x * 40));
      g.fillStyle = '#ffffff';
      g.fillRect(sx, s.y * h * 0.85, s.s, s.s);
    }
    g.globalAlpha = 1;
    // планета на горизонте
    const ex = w * 0.8 - r.camX * 0.02, ey = h * 0.24;
    r.glow(ex, ey, 110, '#5a9bff', 0.35);
    const planet = g.createRadialGradient(ex - 12, ey - 12, 4, ex, ey, 38);
    planet.addColorStop(0, '#9fd0ff');
    planet.addColorStop(0.6, '#3b6fd0');
    planet.addColorStop(1, '#152a66');
    g.fillStyle = planet;
    g.beginPath(); g.arc(ex, ey, 36, 0, TAU); g.fill();
    // дальние горы
    for (let layer = 0; layer < 2; layer++) {
      g.fillStyle = layer === 0 ? '#141731' : '#1c2040';
      const k = 0.12 + layer * 0.14;
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= w + 24; x += 24) {
        const u = (x + r.camX * k) * 0.006;
        g.lineTo(x, h * (0.62 + layer * 0.1) - Math.sin(u) * 34 - Math.sin(u * 2.7 + layer) * 18
          - (r.camY * k * 0.3));
      }
      g.lineTo(w, h);
      g.fill();
    }
    r.restore();

    r.camera();
    const STEP = MoonCourier.STEP;
    const halfW = w / 2 / r.camZoom + STEP * 2;
    const i0 = Math.max(0, Math.floor((r.camX - halfW) / STEP));
    const i1 = Math.min(this.heights.length - 1, Math.ceil((r.camX + halfW) / STEP));
    const bottom = r.camY + h / r.camZoom + 200;

    // луч над целью
    const tp = this.pads[this.target];
    const beam = g.createLinearGradient(0, tp.y - 520, 0, tp.y);
    beam.addColorStop(0, 'rgba(125,255,176,0)');
    beam.addColorStop(1, `rgba(125,255,176,${0.2 + Math.sin(this.t * 4) * 0.07})`);
    g.fillStyle = beam;
    g.fillRect(tp.x - tp.w / 2, tp.y - 520, tp.w, 520);

    // грунт
    if (i1 > i0) {
      const soil = g.createLinearGradient(0, r.camY - 100, 0, bottom);
      soil.addColorStop(0, '#565d7c');
      soil.addColorStop(1, '#1e2238');
      g.fillStyle = soil;
      g.beginPath();
      g.moveTo(i0 * STEP - (i0 === 0 ? 2000 : 0), bottom);
      if (i0 === 0) g.lineTo(-2000, this.heights[0]);
      for (let i = i0; i <= i1; i++) g.lineTo(i * STEP, this.heights[i]);
      if (i1 === this.heights.length - 1) g.lineTo(i1 * STEP + 2000, this.heights[i1]);
      g.lineTo(i1 * STEP + (i1 === this.heights.length - 1 ? 2000 : 0), bottom);
      g.closePath();
      g.fill();
      g.strokeStyle = '#aab3d6';
      g.lineWidth = 2.5;
      g.lineJoin = 'round';
      g.beginPath();
      for (let i = i0; i <= i1; i++) i === i0 ? g.moveTo(i * STEP, this.heights[i]) : g.lineTo(i * STEP, this.heights[i]);
      g.stroke();
      // кратеры и камни — чтобы грунт не был голым градиентом
      g.fillStyle = 'rgba(0,0,0,0.16)';
      for (let i = i0; i <= i1; i++) {
        if ((i * 7) % 5 !== 0) continue;
        g.beginPath();
        g.ellipse(i * STEP + 6, this.heights[i] + 26 + (i * 13) % 40, 12 + (i * 3) % 9, 4, 0, 0, TAU);
        g.fill();
      }
    }
    // края мира
    g.fillStyle = 'rgba(255,90,90,0.12)';
    g.fillRect(-2000, r.camY - 2000, 2000 + 26, 4000);
    g.fillRect(MoonCourier.WORLD - 26, r.camY - 2000, 2000, 4000);

    // площадки
    for (let i = 0; i < this.pads.length; i++) {
      const p = this.pads[i];
      if (Math.abs(p.x - r.camX) > halfW + 100) continue;
      const isTarget = i === this.target;
      const col = isTarget ? '#7dffb0' : '#8fa5d8';
      r.roundRect(p.x - p.w / 2, p.y - 4, p.w, 7, 3, col);
      r.roundRect(p.x - p.w / 2 + 6, p.y + 3, 5, 10, 1, '#59607e');
      r.roundRect(p.x + p.w / 2 - 11, p.y + 3, 5, 10, 1, '#59607e');
      const blink = Math.sin(this.t * 6 + i) > 0;
      for (const sx of [-1, 1]) {
        const lx = p.x + sx * (p.w / 2 - 3);
        if (isTarget && blink) r.glow(lx, p.y - 6, 16, '#7dffb0', 0.9);
        r.circle(lx, p.y - 6, 2.5, isTarget ? (blink ? '#eafff3' : '#3f8a60') : '#59607e');
      }
      if (isTarget) r.label('ЦЕЛЬ', p.x, p.y + 26, 11 / r.camZoom, '#7dffb0', 'center');
    }

    r.drawParticles();

    // модуль
    if (this.dead <= 0 && !this.over) {
      const ix = lerp(this.px, this.x, alpha), iy = lerp(this.py, this.y, alpha);
      g.save();
      g.translate(ix, iy);
      g.rotate(this.angle);
      // На общем плане модуль рисуется крупнее, чтобы не превращаться в точку.
      const big = Math.max(1, 0.8 / r.camZoom);
      g.translate(0, MoonCourier.FOOT);
      g.scale(big, big);
      g.translate(0, -MoonCourier.FOOT);
      if (this.thrusting) {
        const fl = 16 + Math.sin(this.t * 50) * 5;
        r.glow(0, 16, 30, '#ffb347', 0.8);
        g.fillStyle = '#ffb347';
        g.beginPath(); g.moveTo(-5, 9); g.lineTo(0, 9 + fl); g.lineTo(5, 9); g.fill();
        g.fillStyle = '#fff3c4';
        g.beginPath(); g.moveTo(-2.5, 9); g.lineTo(0, 9 + fl * 0.55); g.lineTo(2.5, 9); g.fill();
      }
      // опоры
      g.strokeStyle = '#c9d6ff';
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(-7, 5); g.lineTo(-13, 13); g.moveTo(-16, 13); g.lineTo(-10, 13);
      g.moveTo(7, 5); g.lineTo(13, 13); g.moveTo(16, 13); g.lineTo(10, 13);
      g.stroke();
      // сопло
      g.fillStyle = '#6b7396';
      g.beginPath(); g.moveTo(-4, 6); g.lineTo(-6, 11); g.lineTo(6, 11); g.lineTo(4, 6); g.fill();
      // корпус
      r.roundRect(-10, -11, 20, 18, 6, '#e6ecff');
      r.roundRect(-10, 1, 20, 6, 3, '#b3bfe6');
      r.circle(0, -3, 4.5, '#1b2a55');
      r.circle(-1.2, -4.2, 1.5, '#7fb6ff');
      // посылка на крыше
      r.roundRect(-4, -16, 8, 6, 1.5, '#ffb347');
      g.restore();
    }

    r.drawPopups();
    r.restore();

    // ---- HUD -----------------------------------------------------------------
    r.ui();
    r.vignette(0.4);
    r.label(`${Math.floor(this.score)}`, 18, 28, 26, '#ffffff', 'left', 800);
    r.label(`доставок ${this.deliveries}`, 18, 52, 12, '#c9d6ff');
    for (let i = 0; i < this.lives; i++) {
      r.roundRect(18 + i * 16, 64, 11, 11, 3, '#e6ecff');
    }

    // топливо и приборы
    const bx = w / 2 - 80;
    r.panel(bx - 10, 10, 180, 50, 10, 0.5);
    r.text('ТОПЛИВО', bx, 21, 9.5, '#8fa5d8', 'left', 700);
    r.bar(bx + 56, 17, 104, 8, this.fuel / 100, this.fuel < 20 ? '#ff6b6b' : '#ffb347');
    const okV = Math.abs(this.vy) < MoonCourier.SAFE_VY, okH = Math.abs(this.vx) < MoonCourier.SAFE_VX;
    const okA = Math.abs(this.angle) < MoonCourier.SAFE_ANGLE;
    const good = '#7dffb0', bad = '#ff8080';
    r.text(`↓ ${Math.abs(this.vy).toFixed(0)}`, bx, 44, 12.5, okV ? good : bad, 'left', 700);
    r.text(`↔ ${Math.abs(this.vx).toFixed(0)}`, bx + 58, 44, 12.5, okH ? good : bad, 'left', 700);
    r.text(`∠ ${Math.abs(this.angle * 57.3).toFixed(0)}°`, bx + 116, 44, 12.5, okA ? good : bad, 'left', 700);

    // стрелка к цели, если она за краем экрана
    const sx = (tp.x - r.camX) * r.camZoom + w / 2;
    if (sx < 30 || sx > w - 30) {
      const dir = sx < 30 ? -1 : 1;
      const ax = dir < 0 ? 24 : w - 24, ay = h * 0.5;
      const bob = Math.sin(this.t * 5) * 4 * dir;
      g.fillStyle = '#7dffb0';
      g.beginPath();
      g.moveTo(ax + bob + dir * 10, ay); g.lineTo(ax + bob - dir * 6, ay - 11); g.lineTo(ax + bob - dir * 6, ay + 11);
      g.fill();
      r.label(`${Math.round(Math.abs(tp.x - this.x) / 10)} м`, ax - dir * 14, ay, 12, '#7dffb0', dir < 0 ? 'left' : 'right');
    }

    if (this.landed && this.dead <= 0 && !this.over) {
      g.globalAlpha = 0.6 + Math.sin(this.t * 5) * 0.4;
      r.label('держи кнопку стилуса — взлёт', w / 2, h * 0.3, 14, '#ffffff', 'center');
      g.globalAlpha = 1;
    }
    if (this.note) {
      g.globalAlpha = clamp(this.note.t * 2.5, 0, 1);
      r.label(this.note.text, w / 2, h * 0.22, 17, this.note.color, 'center', 800);
      g.globalAlpha = 1;
    }
    r.restore();
    this.shell.render(ctx);
  }
}
