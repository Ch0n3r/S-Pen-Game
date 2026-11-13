import { Scene, SceneContext, applySettings, persist } from '../core/Engine';
import { clamp, damp } from '../core/math';

type NumKey = 'sensitivity' | 'pointerSpeed';
type BoolKey = 'sound' | 'haptics';

type Row =
  | { kind: 'slider'; label: string; key: NumKey; min: number; max: number }
  | { kind: 'toggle'; label: string; key: BoolKey }
  | { kind: 'back'; label: string };

/**
 * НАСТРОЙКИ — четыре понятных регулятора и живой отклик пера.
 *
 * Инверсий, замены осей и «задать нейтраль» здесь больше нет: оси выставлены
 * в коде, а нейтраль берётся сама в начале каждого раунда.
 *
 * Перо: вверх/вниз — строка, влево/вправо — ползунок, кнопка — переключатель.
 * Палец: ползунки тянутся, переключатели нажимаются.
 */
export class Calibrate implements Scene {
  name = 'calibrate';

  private rows: Row[] = [
    { kind: 'slider', label: 'Чувствительность наклона', key: 'sensitivity', min: 0.4, max: 2.5 },
    { kind: 'slider', label: 'Скорость указателя', key: 'pointerSpeed', min: 0.4, max: 2.5 },
    { kind: 'toggle', label: 'Звук', key: 'sound' },
    { kind: 'toggle', label: 'Вибрация', key: 'haptics' },
    { kind: 'back', label: 'Готово' },
  ];

  private index = 0;
  private rowPos = 0;         // дробная позиция выбора, её ведёт перо
  private hl = 0;             // сглаженная подсветка
  private sinceEnter = 0;
  private dirty = false;
  private bound = false;
  private ctxRef: SceneContext | null = null;
  private dragRow = -1;
  private px = 0.5; private py = 0.5;
  private t = 0;

  private geo(ctx: SceneContext) {
    const wide = ctx.w > 640;
    const colW = wide ? Math.min(ctx.w * 0.56, 430) : ctx.w - 32;
    const x = wide ? 24 : 16;
    const top = 62;
    const rh = clamp((ctx.h - top - 14) / this.rows.length, 40, 62);
    return { x, colW, top, rh, wide };
  }

  private setFromX(ctx: SceneContext, row: Row, px: number) {
    if (row.kind !== 'slider') return;
    const { x, colW } = this.geo(ctx);
    const f = clamp((px - (x + 18)) / (colW - 36), 0, 1);
    ctx.save[row.key] = Math.round((row.min + f * (row.max - row.min)) * 20) / 20;
    applySettings(ctx);
    this.dirty = true;
  }

  private activate(ctx: SceneContext, row: Row) {
    if (row.kind === 'toggle') {
      ctx.save[row.key] = !ctx.save[row.key];
      applySettings(ctx);
      persist(ctx.save);
      ctx.audio.tick();
      ctx.input.vibrate(15);
    } else if (row.kind === 'back') {
      ctx.go('hub');
    }
  }

  private onPointer = (kind: 'down' | 'move' | 'up', nx: number, ny: number) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name) return;
    const { x, colW, top, rh } = this.geo(ctx);
    const px = nx * ctx.w, py = ny * ctx.h;
    if (kind === 'down') {
      this.dragRow = -1;
      if (px < 56 && py < 52) { ctx.go('hub'); return; }
      const i = Math.floor((py - top) / rh);
      if (i < 0 || i >= this.rows.length || px < x || px > x + colW) return;
      this.index = i; this.rowPos = i;
      const row = this.rows[i];
      if (row.kind === 'slider') { this.dragRow = i; this.setFromX(ctx, row, px); }
      else this.activate(ctx, row);
    } else if (kind === 'move') {
      if (this.dragRow >= 0) this.setFromX(ctx, this.rows[this.dragRow], px);
    } else if (this.dragRow >= 0) {
      this.dragRow = -1;
      persist(ctx.save);
      ctx.audio.tick();
    }
  };

  private onEvent = (kind: string) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name || this.sinceEnter < 0.3) return;
    if (kind === 'button_tap') this.activate(ctx, this.rows[this.index]);
  };

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    if (!this.bound) {
      ctx.input.onTap(() => this.ctxRef?.scene === this.name);
      ctx.input.onPointer(this.onPointer);
      ctx.input.onEvent(this.onEvent);
      ctx.input.onBack(() => {
        if (this.ctxRef?.scene !== this.name) return false;
        this.ctxRef.go('hub');
        return true;
      });
      this.bound = true;
    }
    this.index = 0; this.rowPos = 0; this.hl = 0;
    this.sinceEnter = 0;
    this.dragRow = -1;
    this.px = 0.5; this.py = 0.5;
    ctx.input.consumeNav();
    ctx.input.consumeDelta();
  }

  exit(ctx: SceneContext) { if (this.dirty) { persist(ctx.save); this.dirty = false; } }

  update(ctx: SceneContext, dt: number) {
    this.ctxRef = ctx;
    this.sinceEnter += dt;
    this.t += dt;

    const nav = ctx.input.consumeNav();
    // Вертикаль — выбор строки; движение преимущественно вбок строку не сбивает.
    if (Math.abs(nav.dy) > Math.abs(nav.dx)) {
      this.rowPos = clamp(this.rowPos + nav.dy * 9, 0, this.rows.length - 1);
      const next = Math.round(this.rowPos);
      if (next !== this.index) { this.index = next; ctx.audio.tick(); }
    } else if (Math.abs(nav.dx) > 0.0006) {
      const row = this.rows[this.index];
      if (row.kind === 'slider') {
        ctx.save[row.key] = clamp(ctx.save[row.key] + nav.dx * 4, row.min, row.max);
        applySettings(ctx);
        this.dirty = true;
      }
    }
    this.hl = damp(this.hl, this.index, 0.05, dt);

    // Пробный указатель: по нему сразу видно, что даёт ползунок скорости.
    const d = ctx.input.consumeDelta();
    this.px = clamp(this.px + d.dx, 0, 1);
    this.py = clamp(this.py + d.dy, 0, 1);
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r, pen } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.gradient([[0, '#070a1c'], [1, '#10163a']]);
    r.ui();

    r.panel(14, 12, 34, 34, 17, 0.5);
    r.text('‹', 30, 28, 22, '#cfe0ff', 'center', 700);
    r.text('НАСТРОЙКИ', 62, 30, 19, '#ffffff', 'left', 800);

    const { x, colW, top, rh, wide } = this.geo(ctx);

    // подсветка выбранной строки
    r.roundRect(x, top + this.hl * rh + 3, colW, rh - 6, 14, 'rgba(90,210,255,0.13)');
    g.strokeStyle = 'rgba(90,210,255,0.5)'; g.lineWidth = 1.5; g.stroke();

    this.rows.forEach((row, i) => {
      const y = top + i * rh;
      const cy = y + rh / 2;
      const active = i === this.index;
      const ink = active ? '#ffffff' : '#a9bbdf';
      if (row.kind === 'slider') {
        const v = ctx.save[row.key];
        const f = clamp((v - row.min) / (row.max - row.min), 0, 1);
        r.text(row.label, x + 18, cy - 10, 13.5, ink, 'left', 600);
        r.text(`${Math.round(v * 100)}%`, x + colW - 18, cy - 10, 13, active ? '#5ad2ff' : '#7b8fb8', 'right', 700);
        const tx = x + 18, tw = colW - 36, ty = cy + 10;
        r.roundRect(tx, ty - 3, tw, 6, 3, 'rgba(255,255,255,0.14)');
        r.roundRect(tx, ty - 3, Math.max(6, tw * f), 6, 3, '#5ad2ff');
        if (active) r.glow(tx + tw * f, ty, 18, '#5ad2ff', 0.6);
        r.circle(tx + tw * f, ty, active ? 9 : 7.5, '#ffffff');
      } else if (row.kind === 'toggle') {
        const on = ctx.save[row.key];
        r.text(row.label, x + 18, cy, 14.5, ink, 'left', 600);
        const sw = 48, sh = 26, sx = x + colW - 18 - sw, sy = cy - sh / 2;
        r.roundRect(sx, sy, sw, sh, sh / 2, on ? '#35c98a' : 'rgba(255,255,255,0.16)');
        r.circle(on ? sx + sw - sh / 2 : sx + sh / 2, cy, sh / 2 - 3, '#ffffff');
      } else {
        r.roundRect(x + colW / 2 - 70, cy - 17, 140, 34, 17, active ? '#5ad2ff' : 'rgba(255,255,255,0.1)');
        r.text(row.label, x + colW / 2, cy + 1, 14.5, active ? '#06101c' : '#cfe0ff', 'center', 800);
      }
    });

    // ---- живой отклик: наклон и указатель --------------------------------------
    if (wide) {
      const rx0 = x + colW + 26;
      const rw = w - rx0 - 20;
      const R = clamp(Math.min(rw * 0.24, h * 0.17), 26, 58);
      const cx = rx0 + rw / 2, cy = top + R + 14;
      r.circle(cx, cy, R, 'rgba(12,18,40,0.9)');
      r.ring(cx, cy, R, 'rgba(120,150,220,0.35)', 1);
      g.strokeStyle = 'rgba(120,150,220,0.25)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
      const dotC = pen.button ? '#ffd166' : '#5ad2ff';
      r.glow(cx + pen.tiltX * R, cy + pen.tiltY * R, 18, dotC, 0.6);
      r.circle(cx + pen.tiltX * R, cy + pen.tiltY * R, 6, dotC);

      const bw = Math.min(rw, 220), bh = Math.min(86, h - (cy + R + 20) - 46);
      if (bh > 40) {
        const bx = cx - bw / 2, by = cy + R + 18;
        r.roundRect(bx, by, bw, bh, 10, 'rgba(12,18,40,0.9)');
        r.roundRect(bx, by, bw, bh, 10, 'rgba(120,150,220,0.35)', true);
        const ux = bx + 10 + this.px * (bw - 20), uy = by + 10 + this.py * (bh - 20);
        r.glow(ux, uy, 16, '#ffd166', 0.5);
        r.ring(ux, uy, 6, '#ffd166', 2);
        r.circle(ux, uy, 1.8, '#ffffff');
      }

      // статус пера — одной строкой, без диагностических простыней
      const native = pen.source === 'native';
      const ok = native && !pen.penLost;
      const label = pen.penLost ? 'S Pen отключён' : native ? 'S Pen на связи'
                  : pen.source === 'pointer' ? 'стилус' : pen.source === 'gyro' ? 'наклон телефона' : 'мышь';
      const col = pen.penLost ? '#ff6b6b' : ok ? '#35c98a' : '#8fa5d8';
      const lw = r.textWidth(label, 12, 600) + 30;
      r.circle(cx - lw / 2 + 8, h - 24, 4 + (ok ? Math.sin(this.t * 3) * 0.8 : 0), col);
      r.text(label, cx - lw / 2 + 20, h - 23.5, 12, col, 'left', 600);
    }
    r.restore();
  }
}
