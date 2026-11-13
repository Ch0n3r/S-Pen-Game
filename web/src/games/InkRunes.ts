import { Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { buildRuneRecognizer, buildRuneTemplates, Pt } from '../core/GestureRecognizer';
import { PointerCursor } from '../input/PointerCursor';
import { clamp, compact, makeRng, TAU } from '../core/math';

interface Foe {
  x: number; y: number; r: number; hp: number; maxHp: number;
  speed: number; type: 'grunt' | 'armor' | 'swarm' | 'flyer';
  frozen: number; burn: number; alive: boolean; wob: number; hurt: number;
}

type Rune = 'fire' | 'ice' | 'shield' | 'chain' | 'vortex';
const RUNES: Rune[] = ['fire', 'ice', 'chain', 'vortex', 'shield'];

const RUNE_INFO: Record<Rune, { name: string; color: string; cost: number; cd: number }> = {
  fire:   { name: 'ОГОНЬ',   color: '#ff8a4a', cost: 20, cd: 0.4 },
  ice:    { name: 'ЛЁД',     color: '#8fe0ff', cost: 18, cd: 0.8 },
  chain:  { name: 'МОЛНИЯ',  color: '#c8b6ff', cost: 24, cd: 1.0 },
  vortex: { name: 'ВОРОНКА', color: '#b388ff', cost: 34, cd: 5.0 },
  shield: { name: 'ЩИТ',     color: '#7dd6ff', cost: 26, cd: 3.0 },
};

/** Короткоживущий рисованный эффект заклинания. */
interface Fx { kind: 'ring' | 'bolt'; x: number; y: number; t: number; life: number; radius: number; color: string; pts: number[]; }

/**
 * INK RUNES — «пишем» заклинания пером в воздухе.
 *
 * Управление:
 *   удерживай кнопку стилуса и веди перо — курсор оставляет чернильный след
 *   отпусти кнопку — след распознаётся как руна и кастуется заклинание
 *   без кнопки — курсор просто двигается
 *
 * Заклинание бьёт туда, где руна НАРИСОВАНА (в центр росчерка), а не туда,
 * где перо оказалось в конце: рисуй руну прямо поверх врагов.
 */
export class InkRunes implements Scene {
  name = 'runes';

  private rec = buildRuneRecognizer();
  /** Контуры рун для подсказки в HUD, приведённые к квадрату [-1;1]. */
  private glyphs: Record<Rune, Pt[]>;
  private rng = makeRng(77);

  private cursor = new PointerCursor();
  private drawing = false;
  private stroke: Pt[] = [];
  /** Последний росчерк догорает на экране — видно, что именно распозналось. */
  private ghost: Pt[] = [];
  private ghostT = 0;
  private ghostColor = '#8fd6ff';

  private foes: Foe[] = [];
  private fx: Fx[] = [];
  private hp = 100;
  private mana = 100;
  private shield = 0;
  private score = 0;
  private wave = 0;
  private waveDelay = 1.5;
  private over = false;
  private overTimer = 0;
  private t = 0;
  private kills = 0;

  private message: { text: string; color: string; t: number } | null = null;
  private cooldowns: Record<Rune, number> = { fire: 0, ice: 0, shield: 0, chain: 0, vortex: 0 };
  private vortexTimer = 0;
  private vortexX = 0;
  private vortexY = 0;

  /** Во сколько ширин экрана превращается единичная дельта пера. */
  private static readonly CURSOR_GAIN = 1.0;
  /** Ниже — «руна не распознана». Подобрано прогоном по зашумлённым росчеркам:
   *  верные руны набирают 0.75–0.95. */
  private static readonly MIN_SCORE = 0.72;

  private onEvent = (kind: string) => {
    if (this.over || this.ctxRef?.scene !== 'runes') return;
    if (this.shell.phase !== 'playing') return;
    if (kind === 'button_down' && !this.drawing) this.beginStroke();
  };
  private bound = false;
  private shell = new Shell('runes', () => this.restart(), {
    title: 'INK RUNES', color: '#b388ff',
    hints: [
      'зажми кнопку стилуса и нарисуй руну поверх врагов',
      'отпусти кнопку — заклинание сработает там, где рисовал',
      'руны подсказаны внизу; рисовать можно в любую сторону',
      'не подпускай врагов к ядру',
    ],
  });
  private ctxRef: SceneContext | null = null;

  constructor() {
    const t = buildRuneTemplates();
    const norm = (pts: Pt[]) => pts.map(p => ({ x: (p.x - 50) / 45, y: (p.y - 50) / 45 }));
    this.glyphs = {
      fire: norm(t.fire), ice: norm(t.ice), shield: norm(t.shield),
      chain: norm(t.chain), vortex: norm(t.vortex),
    };
  }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    this.restart();
  }

  suspend(ctx: SceneContext) { this.shell.pause(ctx); }

  private restart() {
    const ctx = this.ctxRef!;
    this.rng = makeRng((Date.now() & 0xffff) | 3);

    this.cursor.reset(ctx.w / 2, ctx.h * 0.4);
    this.drawing = false; this.stroke.length = 0;
    this.ghost.length = 0; this.ghostT = 0;
    this.foes.length = 0; this.fx.length = 0;
    this.hp = 100; this.mana = 100; this.shield = 0;
    this.score = 0; this.wave = 0; this.waveDelay = 1.0; this.kills = 0;
    this.over = false; this.overTimer = 0; this.message = null;
    this.vortexTimer = 0;
    this.cooldowns = { fire: 0, ice: 0, shield: 0, chain: 0, vortex: 0 };

    if (!this.bound) { ctx.input.onEvent(this.onEvent); this.bound = true; }
    // Эти игры рисуются прямо в экранных координатах, поэтому камеру ставим
    // в центр вида — тогда camera() даёт тождественное преобразование и
    // при этом продолжает работать тряска.
    ctx.r.camX = ctx.w / 2; ctx.r.camY = ctx.h / 2;
    ctx.r.camZoom = 1; ctx.r.camRot = 0;
    this.shell.begin(ctx);
  }

  private core(ctx: SceneContext) { return { x: ctx.w / 2, y: ctx.h - 62 }; }

  private say(text: string, color: string) { this.message = { text, color, t: 1.3 }; }

  private beginStroke() {
    this.drawing = true;
    this.stroke.length = 0;
    this.stroke.push({ x: this.cursor.x, y: this.cursor.y });
  }

  private endStroke(ctx: SceneContext) {
    this.drawing = false;
    const pts = this.stroke;
    // Росчерк остаётся на экране ещё полсекунды.
    this.ghost = pts.slice();
    this.ghostT = 0.5;
    this.ghostColor = '#8fd6ff';
    this.stroke = [];

    let len = 0;
    for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    // Короткий тычок — не руна, а случайное нажатие: молча игнорируем.
    if (pts.length < 8 || len < 60) { this.ghostT = 0; return; }

    const match = this.rec.recognize(pts);
    if (!match || match.score < InkRunes.MIN_SCORE) {
      this.ghostColor = '#ff7070';
      this.say('руна не распознана', '#ff8080');
      ctx.audio.fail();
      return;
    }
    let cx = 0, cy = 0;
    for (const p of pts) { cx += p.x; cy += p.y; }
    this.cast(ctx, match.name as Rune, cx / pts.length, cy / pts.length);
  }

  private cast(ctx: SceneContext, rune: Rune, x: number, y: number) {
    const info = RUNE_INFO[rune];
    if (this.cooldowns[rune] > 0) {
      this.say(`${info.name}: ещё заряжается`, '#ffd166');
      ctx.audio.tick();
      return;
    }
    if (this.mana < info.cost) {
      this.say(`${info.name}: мало маны`, '#6b9cff');
      ctx.audio.fail();
      return;
    }
    this.mana -= info.cost;
    this.cooldowns[rune] = info.cd;
    this.ghostColor = info.color;
    this.say(info.name, info.color);
    ctx.input.vibrate(35);
    ctx.audio.boost();
    const { r } = ctx;

    switch (rune) {
      case 'fire': {
        // Огненный шар: урон по площади + горение
        for (const f of this.foes) {
          if (!f.alive) continue;
          const d = Math.hypot(f.x - x, f.y - y);
          if (d < 140 + f.r) {
            this.hurt(f, 48 * (1 - clamp(d / 220, 0, 0.7)));
            f.burn = 3;
          }
        }
        r.burst(x, y, 46, 420, '#ff7a3c', 0.8);
        r.burst(x, y, 16, 200, '#ffe08a', 0.5);
        this.addFx('ring', x, y, 140, info.color, 0.4);
        r.addShake(10);
        r.flash('#ff9a5c', 0.18);
        ctx.audio.explode();
        break;
      }
      case 'ice': {
        // Ледяная волна: заморозка всех вокруг точки
        for (const f of this.foes) {
          if (!f.alive) continue;
          if (Math.hypot(f.x - x, f.y - y) < 200 + f.r) {
            f.frozen = 3;
            this.hurt(f, 12);
            r.burst(f.x, f.y, 8, 120, '#9fe8ff', 0.5);
          }
        }
        this.addFx('ring', x, y, 200, info.color, 0.5);
        r.flash('#9fe8ff', 0.12);
        break;
      }
      case 'shield': {
        this.shield = Math.min(this.shield + 60, 100);
        const c = this.core(ctx);
        this.addFx('ring', c.x, c.y, 90, info.color, 0.5);
        r.flash('#7dd6ff', 0.15);
        break;
      }
      case 'chain': {
        // Цепная молния: до 6 прыжков по ближайшим целям
        let sx = x, sy = y;
        let range = 420;
        const pts: number[] = [x, y];
        for (let jump = 0; jump < 6; jump++) {
          let best: Foe | null = null;
          let bestD = range;
          for (const f of this.foes) {
            if (!f.alive || f.hurt >= 0.999) continue;
            const d = Math.hypot(f.x - sx, f.y - sy);
            if (d < bestD) { bestD = d; best = f; }
          }
          if (!best) break;
          this.hurt(best, 40 - jump * 4);
          best.hurt = 1; // метка «уже задет этой цепью», сгорит за кадр-другой
          r.burst(best.x, best.y, 8, 160, '#e0d6ff', 0.3);
          pts.push(best.x, best.y);
          sx = best.x; sy = best.y;
          range = 260;
        }
        for (const f of this.foes) if (f.hurt >= 0.999) f.hurt = 0.2;
        if (pts.length > 2) {
          const b = this.addFx('bolt', x, y, 0, info.color, 0.28);
          b.pts = pts;
          r.addShake(7);
          ctx.audio.shot();
        } else {
          this.say('молнии не в кого бить', '#ffd166');
        }
        break;
      }
      case 'vortex': {
        // Воронка: тянет всех к точке и наносит урон со временем
        this.vortexTimer = 2.6;
        this.vortexX = x;
        this.vortexY = y;
        break;
      }
    }
  }

  private addFx(kind: Fx['kind'], x: number, y: number, radius: number, color: string, life: number): Fx {
    const f: Fx = { kind, x, y, t: life, life, radius, color, pts: [] };
    this.fx.push(f);
    return f;
  }

  private hurt(f: Foe, dmg: number) {
    f.hp -= dmg;
    if (f.hurt < 0.999) f.hurt = 0.15;
  }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    if (!this.shell.update(ctx, dt)) {
      // Пауза посреди росчерка: бросаем его, иначе по возвращении
      // «дорисуется» мусор.
      if (this.drawing) { this.drawing = false; this.stroke.length = 0; }
      return;
    }
    const { pen, r, audio } = ctx;
    this.t += dt;

    if (this.over) {
      this.overTimer += dt;
      if (this.overTimer > 1.2) {
        this.shell.finish(ctx, {
          title: 'ЯДРО ПАЛО',
          score: this.score,
          note: `волна ${this.wave} · повержено ${this.kills}`,
        });
      }
      return;
    }

    // --- курсор ---------------------------------------------------------------
    //
    // Прямое перемещение: на сколько повернул перо — на столько уехал курсор.
    const d = ctx.input.consumeDelta();
    if (pen.hover && pen.hoverDistance < 0.5 && pen.source === 'native') {
      // Перо у экрана — ведём курсор прямо под кончик.
      this.cursor.follow(pen.hoverX * ctx.w, pen.hoverY * ctx.h, dt);
    } else {
      this.cursor.move(d.dx * ctx.w * InkRunes.CURSOR_GAIN, d.dy * ctx.h * InkRunes.CURSOR_GAIN, dt,
        10, 10, ctx.w - 10, ctx.h - 10);
    }
    const cx = this.cursor.x, cy = this.cursor.y;

    // Начало росчерка ловим событием (быстрые нажатия не теряются между
    // кадрами), конец — по состоянию кнопки.
    if (pen.button && !this.drawing && this.stroke.length === 0 && this.justPressed(pen.button)) this.beginStroke();
    if (!pen.button && this.drawing) this.endStroke(ctx);
    this.prevButton = pen.button;

    if (this.drawing) {
      const last = this.stroke[this.stroke.length - 1];
      // Пропускаем точки ближе 3 px: дубли портят ресемплинг $1.
      if (!last || Math.hypot(cx - last.x, cy - last.y) > 3) {
        this.stroke.push({ x: cx, y: cy });
        if (this.rng() < 0.5) r.spawn(cx, cy, (this.rng() - 0.5) * 30, (this.rng() - 0.5) * 30, 0.5, 2.5, '#8fd6ff');
      }
      // Защита от бесконечного росчерка
      if (this.stroke.length > 420) this.endStroke(ctx);
    }
    if (this.ghostT > 0) this.ghostT -= dt;

    for (const k of RUNES) this.cooldowns[k] = Math.max(0, this.cooldowns[k] - dt);
    this.mana = Math.min(100, this.mana + dt * 9);
    if (this.message) { this.message.t -= dt; if (this.message.t <= 0) this.message = null; }
    for (const f of this.fx) f.t -= dt;
    compact(this.fx, (f) => f.t > 0);

    // --- волны ----------------------------------------------------------------
    this.waveDelay -= dt;
    if (this.waveDelay <= 0 && this.foes.length === 0) {
      this.wave++;
      this.spawnWave(ctx);
      this.waveDelay = 2.0;
      this.mana = Math.min(100, this.mana + 25);
      if (this.wave > 1) { this.score += 100; this.say(`ВОЛНА ${this.wave}`, '#ffffff'); }
    }

    // --- воронка ---------------------------------------------------------------
    if (this.vortexTimer > 0) {
      this.vortexTimer -= dt;
      for (const f of this.foes) {
        if (!f.alive) continue;
        const dx = this.vortexX - f.x, dy = this.vortexY - f.y;
        const dist = Math.hypot(dx, dy) || 1;
        if (dist < 300) {
          const pull = Math.min(dist, 240 * dt);
          f.x += (dx / dist) * pull;
          f.y += (dy / dist) * pull;
          f.hp -= 26 * dt;
        }
      }
      for (let i = 0; i < 3; i++) {
        const a = this.rng() * TAU;
        const rr = 40 + this.rng() * 240;
        r.spawn(this.vortexX + Math.cos(a) * rr, this.vortexY + Math.sin(a) * rr,
          -Math.cos(a) * 240 - Math.sin(a) * 120, -Math.sin(a) * 240 + Math.cos(a) * 120, 0.5, 3, '#b388ff');
      }
    }

    // --- враги ------------------------------------------------------------------
    const core = this.core(ctx);
    for (const f of this.foes) {
      if (!f.alive) continue;
      if (f.hurt < 0.999) f.hurt = Math.max(0, f.hurt - dt);

      if (f.burn > 0) {
        f.burn -= dt; f.hp -= 14 * dt;
        if (this.rng() < 0.4) r.spawn(f.x + (this.rng() - 0.5) * f.r, f.y, (this.rng() - 0.5) * 40, -70, 0.4, 3, '#ff9a4a');
      }
      const slow = f.frozen > 0 ? 0.2 : 1;
      if (f.frozen > 0) f.frozen -= dt;
      // В воронке враг к ядру не идёт — она его держит.
      const held = this.vortexTimer > 0 && Math.hypot(this.vortexX - f.x, this.vortexY - f.y) < 300;

      const dx = core.x - f.x, dy = core.y - f.y;
      const dist = Math.hypot(dx, dy) || 1;
      if (!held) {
        f.x += (dx / dist) * f.speed * slow * dt;
        f.y += (dy / dist) * f.speed * slow * dt;
        if (f.type === 'flyer') f.x += Math.sin(this.t * 3 + f.wob) * 70 * slow * dt;
      }

      if (f.hp <= 0) {
        f.alive = false;
        this.kills++;
        const gain = f.type === 'armor' ? 260 : f.type === 'swarm' ? 60 : 140;
        this.score += gain;
        r.popup(f.x, f.y - f.r - 6, `+${gain}`, '#ffb86b');
        ctx.save.coins += 1;
        r.burst(f.x, f.y, 18, 260, '#ffb86b', 0.6);
        audio.hit();
        continue;
      }

      if (dist < 40 + f.r * 0.5) {
        f.alive = false;
        const dmg = f.type === 'armor' ? 22 : f.type === 'swarm' ? 7 : 12;
        const absorbed = Math.min(this.shield, dmg);
        this.shield -= absorbed;
        this.hp -= dmg - absorbed;
        r.burst(f.x, f.y, 14, 220, absorbed >= dmg ? '#7dd6ff' : '#ff6060', 0.5);
        r.addShake(absorbed >= dmg ? 5 : 12);
        if (absorbed < dmg) r.flash('#ff4040', 0.22);
        audio.explode();
        ctx.input.vibrate(60);
        if (this.hp <= 0) { this.hp = 0; this.over = true; audio.fail(); r.burst(core.x, core.y, 60, 420, '#ffd166', 1); }
      }
    }
    compact(this.foes, (f) => f.alive);

    r.camX = ctx.w / 2; r.camY = ctx.h / 2;
  }

  private prevButton = false;
  private justPressed(now: boolean) { return now && !this.prevButton; }

  private spawnWave(ctx: SceneContext) {
    const n = 3 + Math.floor(this.wave * 1.5);
    const core = this.core(ctx);
    for (let i = 0; i < n; i++) {
      const roll = this.rng();
      const type: Foe['type'] =
        this.wave > 3 && roll < 0.16 ? 'armor'
        : roll < 0.42 ? 'swarm'
        : roll < 0.66 ? 'flyer'
        : 'grunt';
      const hp = type === 'armor' ? 140 + this.wave * 12
               : type === 'swarm' ? 24
               : 50 + this.wave * 5;
      // Держим дистанцию от ядра по горизонтали: иначе первая же волна
      // падает прямо на него и отнимает здоровье до первого заклинания.
      let fx = this.rng() * ctx.w;
      if (Math.abs(fx - core.x) < ctx.w * 0.1) fx = core.x + Math.sign(fx - core.x || 1) * ctx.w * 0.18;
      this.foes.push({
        x: clamp(fx, 24, ctx.w - 24),
        y: -30 - this.rng() * 260 - i * 14,
        r: type === 'armor' ? 24 : type === 'swarm' ? 11 : 16,
        hp, maxHp: hp,
        speed: type === 'swarm' ? 70 + this.wave * 2.5
             : type === 'armor' ? 26 + this.wave * 0.5
             : 42 + this.wave * 1.6,
        type,
        frozen: 0, burn: 0, alive: true, wob: this.rng() * TAU, hurt: 0,
      });
    }
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r } = ctx;
    const g = r.ctx;
    r.gradient([[0, '#0b0820'], [0.7, '#150f33'], [1, '#22123d']]);

    r.camera();
    const core = this.core(ctx);

    // магический круг на полу — задаёт сцене глубину
    g.save();
    g.translate(core.x, core.y);
    g.scale(1, 0.42);
    g.strokeStyle = 'rgba(179,136,255,0.16)';
    g.lineWidth = 2;
    for (const rad of [120, 210, 330, 470]) {
      g.beginPath(); g.arc(0, 0, rad, 0, TAU); g.stroke();
    }
    g.rotate(this.t * 0.08);
    g.setLineDash([14, 22]);
    g.strokeStyle = 'rgba(179,136,255,0.22)';
    g.beginPath(); g.arc(0, 0, 165, 0, TAU); g.stroke();
    g.setLineDash([]);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * TAU;
      g.beginPath();
      g.moveTo(Math.cos(a) * 120, Math.sin(a) * 120);
      g.lineTo(Math.cos(a) * 470, Math.sin(a) * 470);
      g.stroke();
    }
    g.restore();

    // ядро, которое защищаем: пульс тем тревожнее, чем меньше здоровья
    const urgency = 1 - this.hp / 100;
    const pulse = 1 + Math.sin(this.t * (2 + urgency * 6)) * (0.04 + urgency * 0.1);
    const coreColor = urgency > 0.6 ? '#ff8a5c' : '#ffd166';
    r.glow(core.x, core.y, 110 * pulse, coreColor, 0.55);
    g.save();
    g.translate(core.x, core.y);
    g.rotate(this.t * 0.4);
    g.fillStyle = coreColor;
    g.beginPath();
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * TAU;
      g.lineTo(Math.cos(a) * 22 * pulse, Math.sin(a) * 22 * pulse);
    }
    g.closePath(); g.fill();
    g.fillStyle = '#fff6d8';
    g.beginPath();
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * TAU + 0.5;
      g.lineTo(Math.cos(a) * 11, Math.sin(a) * 11);
    }
    g.closePath(); g.fill();
    g.restore();
    if (this.shield > 0) {
      g.globalAlpha = 0.35 + (this.shield / 100) * 0.55;
      r.ring(core.x, core.y, 42 * pulse, '#7dd6ff', 3.5);
      g.globalAlpha = 1;
      r.glow(core.x, core.y, 70, '#7dd6ff', 0.25);
    } else {
      r.ring(core.x, core.y, 40 * pulse, 'rgba(255,209,102,0.4)', 2);
    }

    if (this.vortexTimer > 0) {
      const k = this.vortexTimer / 2.6;
      r.glow(this.vortexX, this.vortexY, 160, '#b388ff', 0.35 * k);
      g.strokeStyle = `rgba(179,136,255,${0.6 * k})`;
      g.lineWidth = 2.5;
      for (let i = 0; i < 3; i++) {
        const a0 = this.t * 5 + i * (TAU / 3);
        g.beginPath();
        for (let s = 0; s <= 24; s++) {
          const tt = s / 24;
          const rad = 300 * tt * k + 8;
          const a = a0 + tt * 3.2;
          const px = this.vortexX + Math.cos(a) * rad, py = this.vortexY + Math.sin(a) * rad;
          s === 0 ? g.moveTo(px, py) : g.lineTo(px, py);
        }
        g.stroke();
      }
    }

    for (const f of this.foes) this.drawFoe(ctx, f);

    // эффекты заклинаний
    for (const f of this.fx) {
      const k = f.t / f.life;
      if (f.kind === 'ring') {
        g.globalAlpha = k;
        r.ring(f.x, f.y, f.radius * (1 - k * k), f.color, 2 + k * 6);
        g.globalAlpha = 1;
        r.glow(f.x, f.y, f.radius * 1.2, f.color, 0.35 * k);
      } else {
        g.lineJoin = 'round';
        for (const [lw, a, col] of [[9, 0.25, f.color], [2.5, 1, '#ffffff']] as const) {
          g.globalAlpha = a * k;
          g.strokeStyle = col;
          g.lineWidth = lw;
          g.beginPath();
          for (let i = 0; i + 3 < f.pts.length; i += 2) {
            const x0 = f.pts[i], y0 = f.pts[i + 1], x1 = f.pts[i + 2], y1 = f.pts[i + 3];
            const segs = Math.max(3, Math.floor(Math.hypot(x1 - x0, y1 - y0) / 22));
            g.moveTo(x0, y0);
            for (let s = 1; s <= segs; s++) {
              const tt = s / segs;
              const jit = s === segs ? 0 : 9;
              g.lineTo(x0 + (x1 - x0) * tt + Math.sin(i * 7 + s * 13 + Math.floor(this.t * 40)) * jit,
                       y0 + (y1 - y0) * tt + Math.cos(i * 5 + s * 17 + Math.floor(this.t * 40)) * jit);
            }
          }
          g.stroke();
        }
        g.globalAlpha = 1;
      }
    }

    r.drawParticles();

    // чернильный след: текущий росчерк и догорающий прошлый
    if (this.ghostT > 0 && this.ghost.length > 1) this.drawStroke(g, this.ghost, this.ghostColor, this.ghostT / 0.5);
    if (this.stroke.length > 1) this.drawStroke(g, this.stroke, '#8fd6ff', 1);

    // курсор пера
    const cx = this.cursor.x, cy = this.cursor.y;
    r.glow(cx, cy, this.drawing ? 26 : 16, '#8fd6ff', this.drawing ? 0.8 : 0.4);
    r.ring(cx, cy, this.drawing ? 8 : 6, this.drawing ? '#d8f2ff' : 'rgba(255,255,255,0.8)', 2);
    r.circle(cx, cy, 1.8, '#ffffff');

    r.drawPopups();
    r.restore();

    this.hud(ctx);
  }

  private drawStroke(g: CanvasRenderingContext2D, pts: Pt[], color: string, alpha: number) {
    g.lineJoin = 'round';
    g.lineCap = 'round';
    // два прохода: широкий светящийся и тонкий яркий поверх
    g.globalCompositeOperation = 'lighter';
    for (const [lw, a] of [[14, 0.2], [4, 0.95]] as const) {
      g.globalAlpha = a * alpha;
      g.strokeStyle = color;
      g.lineWidth = lw;
      g.beginPath();
      g.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
      g.stroke();
    }
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.lineCap = 'butt';
  }

  private drawFoe(ctx: SceneContext, f: Foe) {
    const { r } = ctx;
    const g = r.ctx;
    const frozen = f.frozen > 0;
    const base = f.type === 'armor' ? '#c0605c'
               : f.type === 'swarm' ? '#9a7ad6'
               : f.type === 'flyer' ? '#5fc0a0'
               : '#c9d0e6';
    const color = f.hurt > 0.05 ? '#ffffff' : frozen ? '#9fdcff' : base;
    const bob = frozen ? 0 : Math.sin(this.t * 6 + f.wob) * 2;

    r.glow(f.x, f.y, f.r * 2.2, f.burn > 0 ? '#ff7a3c' : base, 0.25);
    g.save();
    g.translate(f.x, f.y + bob);
    g.fillStyle = color;
    if (f.type === 'armor') {
      // бронированный — шестиугольник, видно издалека
      g.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * TAU + Math.PI / 6;
        g.lineTo(Math.cos(a) * f.r, Math.sin(a) * f.r);
      }
      g.closePath();
      g.fill();
      g.strokeStyle = 'rgba(255,255,255,0.45)';
      g.lineWidth = 2.5;
      g.stroke();
    } else if (f.type === 'flyer') {
      const flap = frozen ? 0.3 : Math.sin(this.t * 14 + f.wob);
      g.beginPath();
      g.moveTo(0, f.r);
      g.lineTo(f.r * 1.5, -f.r * (0.2 + flap * 0.5));
      g.lineTo(f.r * 0.4, -f.r * 0.3);
      g.lineTo(0, -f.r * 0.8);
      g.lineTo(-f.r * 0.4, -f.r * 0.3);
      g.lineTo(-f.r * 1.5, -f.r * (0.2 + flap * 0.5));
      g.closePath();
      g.fill();
    } else {
      // слизень/рой: капля с «юбкой»
      g.beginPath();
      g.arc(0, 0, f.r, Math.PI, 0);
      const teeth = 4;
      for (let k = 0; k <= teeth; k++) {
        const x = f.r - (k / teeth) * f.r * 2;
        g.lineTo(x, f.r * (k % 2 === 0 ? 0.8 : 0.45));
      }
      g.closePath();
      g.fill();
    }
    // глаза
    const er = Math.max(2, f.r * 0.2);
    g.fillStyle = '#0d0a1c';
    g.beginPath();
    g.arc(-f.r * 0.33, -f.r * 0.1, er, 0, TAU);
    g.arc(f.r * 0.33, -f.r * 0.1, er, 0, TAU);
    g.fill();
    if (frozen) {
      g.strokeStyle = 'rgba(220,245,255,0.9)';
      g.lineWidth = 2;
      g.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (k / 6) * TAU;
        g.moveTo(Math.cos(a) * (f.r + 2), Math.sin(a) * (f.r + 2));
        g.lineTo(Math.cos(a) * (f.r + 8), Math.sin(a) * (f.r + 8));
      }
      g.stroke();
    }
    g.restore();

    if (f.hp < f.maxHp) {
      r.bar(f.x - f.r, f.y - f.r - 10, f.r * 2, 3.5, f.hp / f.maxHp, '#7dffb0', 'rgba(0,0,0,0.55)');
    }
  }

  private hud(ctx: SceneContext) {
    const { r } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.ui();
    r.vignette(0.45);

    r.panel(12, 12, 176, this.shield > 0 ? 54 : 42, 10, 0.5);
    r.bar(40, 20, 140, 9, this.hp / 100, this.hp < 30 ? '#ff5050' : '#ff7676');
    r.text('♥', 20, 25, 13, '#ff7676');
    r.bar(40, 35, 140, 8, this.mana / 100, '#6b9cff');
    r.text('✦', 20, 39.5, 12, '#6b9cff');
    if (this.shield > 0) {
      r.bar(40, 49, 140, 6, this.shield / 100, '#7dd6ff');
      r.text('◈', 20, 52.5, 11, '#7dd6ff');
    }
    r.label(`${Math.floor(this.score)}`, w - 70, 28, 26, '#ffffff', 'right', 800);
    r.label(`волна ${Math.max(1, this.wave)}`, w - 70, 50, 12, '#c0b4e6', 'right');

    // подсказка по рунам: сама форма + стоимость + перезарядка
    // Столбик слева: внизу по центру стоит ядро, и ряд иконок закрывал бы его.
    const top = this.shield > 0 ? 74 : 62;
    const cell = Math.min(54, (h - top - 10) / RUNES.length - 5);
    RUNES.forEach((rn, i) => {
      const info = RUNE_INFO[rn];
      const x = 12;
      const y0 = top + i * (cell + 5);
      const cd = this.cooldowns[rn];
      const ready = cd <= 0 && this.mana >= info.cost;
      r.panel(x, y0, cell, cell, 10, 0.6);
      g.globalAlpha = ready ? 1 : 0.35;
      g.strokeStyle = info.color;
      g.lineWidth = 2.2;
      g.lineJoin = 'round'; g.lineCap = 'round';
      const pts = this.glyphs[rn];
      const s = cell * 0.27;
      const gx = x + cell / 2, gy = y0 + cell * 0.42;
      g.beginPath();
      for (let k = 0; k < pts.length; k++) {
        const px = gx + pts[k].x * s, py = gy + pts[k].y * s;
        k === 0 ? g.moveTo(px, py) : g.lineTo(px, py);
      }
      g.stroke();
      g.lineCap = 'butt';
      // точка — откуда удобно начать
      r.circle(gx + pts[0].x * s, gy + pts[0].y * s, 2.2, '#ffffff');
      r.text(info.name, gx, y0 + cell - 9, Math.min(9.5, cell * 0.17), info.color, 'center', 700);
      g.globalAlpha = 1;
      if (cd > 0) {
        r.roundRect(x, y0 + cell - 3, cell * clamp(cd / info.cd, 0, 1), 3, 1.5, info.color);
      }
    });

    if (this.message) {
      g.globalAlpha = clamp(this.message.t * 2.5, 0, 1);
      r.label(this.message.text, w / 2, 78, 20, this.message.color, 'center', 800);
      g.globalAlpha = 1;
    }

    r.restore();
    this.shell.render(ctx);
  }
}
