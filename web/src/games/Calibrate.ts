import { Scene, SceneContext, applySettings, persist } from '../core/Engine';
import { clamp, TAU } from '../core/math';

interface Row {
  label: string;
  get(ctx: SceneContext): string;
  dec?(ctx: SceneContext): void;
  inc?(ctx: SceneContext): void;
  act?(ctx: SceneContext): void;
}

type Toggle = 'swapAxes' | 'invertX' | 'invertY' | 'invertPointerY' | 'sound' | 'haptics';

/**
 * НАСТРОЙКА — живой отклик пера плюс подкрутка под свою руку.
 *
 * Нужен по простой причине: у наклона стилуса нет «правильных» чисел.
 * Один игрок держит перо почти вертикально, другой — под 60°, у Air Actions
 * и hover разная амплитуда. Поэтому вместо угадывания констант даём экран,
 * где видно сырые значения и можно подобрать отклик под свою руку.
 *
 * Каналов два, и настраиваются они раздельно:
 *   наклон   — самолёт, шарик, посадочный модуль, меню;
 *   указатель — прицел, перо рун, руль, ракетка.
 *
 * Управление: наклон вверх/вниз — выбор строки, влево/вправо — изменение,
 * кнопка стилуса — действие строки. Всё то же самое доступно тапом.
 */
export class Calibrate implements Scene {
  name = 'calibrate';

  private index = 0;
  private navCooldown = 0;
  private sinceEnter = 0;
  private trail: { x: number; y: number }[] = [];
  private trailHead = 0;
  private bound = false;
  private ctxRef: SceneContext | null = null;
  /** Пробный указатель: по нему видно скорость и направление канала дельт. */
  private px = 0.5; private py = 0.5;

  private rowsTop = 62;
  private rowH = 28;

  private rows: Row[] = [
    {
      label: 'Чувствительность наклона',
      get: (c) => c.save.sensitivity.toFixed(1),
      dec: (c) => this.setNum(c, 'sensitivity', -0.1, 0.3, 3),
      inc: (c) => this.setNum(c, 'sensitivity', 0.1, 0.3, 3),
    },
    {
      label: 'Скорость указателя',
      get: (c) => c.save.pointerSpeed.toFixed(1),
      dec: (c) => this.setNum(c, 'pointerSpeed', -0.1, 0.3, 3),
      inc: (c) => this.setNum(c, 'pointerSpeed', 0.1, 0.3, 3),
    },
    {
      label: 'Мёртвая зона',
      get: (c) => c.save.deadzone.toFixed(2),
      dec: (c) => this.setNum(c, 'deadzone', -0.01, 0, 0.35),
      inc: (c) => this.setNum(c, 'deadzone', 0.01, 0, 0.35),
    },
    this.toggleRow('Инверсия X', 'invertX'),
    this.toggleRow('Инверсия Y наклона', 'invertY'),
    this.toggleRow('Инверсия Y указателя', 'invertPointerY'),
    this.toggleRow('Поменять оси местами', 'swapAxes'),
    this.toggleRow('Звук', 'sound'),
    this.toggleRow('Вибрация', 'haptics'),
    {
      label: 'Задать нейтраль',
      get: () => 'нажми',
      act: (c) => { c.input.calibrate(); c.input.vibrate(30); c.audio.pickup(); },
    },
    {
      label: '‹ Назад в меню',
      get: () => '',
      act: (c) => c.go('hub'),
    },
  ];

  private toggleRow(label: string, key: Toggle): Row {
    const flip = (c: SceneContext) => {
      c.save[key] = !c.save[key];
      applySettings(c);
      persist(c.save);
      c.audio.tick();
      c.input.vibrate(10);
    };
    return { label, get: (c) => (c.save[key] ? 'да' : 'нет'), act: flip, inc: flip, dec: flip };
  }

  private setNum(c: SceneContext, key: 'sensitivity' | 'pointerSpeed' | 'deadzone',
                 step: number, min: number, max: number) {
    c.save[key] = clamp(Math.round((c.save[key] + step) * 100) / 100, min, max);
    applySettings(c);
    persist(c.save);
    c.audio.tick();
  }

  /** Тап по строке выбирает её; по левой/правой половине — меняет значение. */
  private onTap = (x: number, y: number): boolean => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name) return false;
    const row = Math.floor((y * ctx.h - this.rowsTop) / this.rowH);
    const colW = this.colW(ctx);
    const px = x * ctx.w;
    if (row >= 0 && row < this.rows.length && px < 16 + colW) {
      this.index = row;
      const r = this.rows[row];
      if (r.inc && r.dec) (px > 16 + colW * 0.62 ? r.inc : r.dec)(ctx);
      else r.act?.(ctx);
    }
    return true;
  };

  private onEvent = (kind: string) => {
    const ctx = this.ctxRef;
    if (!ctx || ctx.scene !== this.name || this.sinceEnter < 0.3) return;
    if (kind === 'button_tap') this.rows[this.index].act?.(ctx);
  };

  private colW(ctx: SceneContext) { return Math.min(ctx.w * 0.54, 400); }

  enter(ctx: SceneContext) {
    this.ctxRef = ctx;
    if (!this.bound) {
      ctx.input.onTap(this.onTap);
      ctx.input.onEvent(this.onEvent);
      ctx.input.onBack(() => {
        if (this.ctxRef?.scene !== this.name) return false;
        this.ctxRef.go('hub');
        return true;
      });
      this.bound = true;
      for (let i = 0; i < 90; i++) this.trail.push({ x: 0, y: 0 });
    }
    this.index = 0;
    this.navCooldown = 0.3;
    this.sinceEnter = 0;
    this.px = 0.5; this.py = 0.5;
    for (const p of this.trail) { p.x = 0; p.y = 0; }
  }

  update(ctx: SceneContext, dt: number) {
    const { pen } = ctx;
    this.ctxRef = ctx;
    this.sinceEnter += dt;
    this.navCooldown -= dt;

    if (this.navCooldown <= 0) {
      if (Math.abs(pen.tiltY) > 0.5) {
        const next = clamp(this.index + Math.sign(pen.tiltY), 0, this.rows.length - 1);
        if (next !== this.index) { this.index = next; ctx.audio.tick(); }
        this.navCooldown = 0.28;
      } else if (Math.abs(pen.tiltX) > 0.55) {
        const row = this.rows[this.index];
        (pen.tiltX > 0 ? row.inc : row.dec)?.(ctx);
        this.navCooldown = 0.26;
      }
    }

    const d = ctx.input.consumeDelta();
    this.px = clamp(this.px + d.dx, 0, 1);
    this.py = clamp(this.py + d.dy, 0, 1);

    // След отклонения: видно и дрожь, и залипание в углу
    const p = this.trail[this.trailHead];
    p.x = pen.tiltX; p.y = pen.tiltY;
    this.trailHead = (this.trailHead + 1) % this.trail.length;
  }

  render(ctx: SceneContext, _alpha: number) {
    const { r, pen } = ctx;
    const g = r.ctx;
    const w = ctx.w, h = ctx.h;
    r.gradient([[0, '#070a1c'], [1, '#10163a']]);
    r.ui();

    r.text('НАСТРОЙКА ПЕРА', 20, 30, 19, '#ffffff', 'left', 800);
    const src = pen.source === 'native' ? 'S Pen SDK'
              : pen.source === 'pointer' ? 'стилус (PointerEvent)'
              : pen.source === 'gyro' ? 'гироскоп телефона'
              : 'мышь / клавиатура';
    r.text(`источник: ${src}`, w - 20, 30, 12, '#7f93b8', 'right', 500);

    // --- строки настроек ----------------------------------------------------
    const colW = this.colW(ctx);
    this.rowH = clamp((h - this.rowsTop - 26) / this.rows.length, 22, 30);
    const rh = this.rowH;
    this.rows.forEach((row, i) => {
      const y = this.rowsTop + i * rh;
      const active = i === this.index;
      if (active) {
        r.roundRect(12, y + 1, colW + 4, rh - 2, 8, 'rgba(90,210,255,0.14)');
        r.roundRect(12, y + 4, 3, rh - 8, 1.5, '#5ad2ff');
      }
      r.text(row.label, 24, y + rh / 2, 13.5, active ? '#ffffff' : '#9db0d6', 'left', active ? 700 : 500);
      const val = row.get(ctx);
      if (val) {
        const vx = 16 + colW - 12;
        if (row.inc && row.dec && !row.act) {
          r.text(`‹  ${val}  ›`, vx, y + rh / 2, 13.5, active ? '#5ad2ff' : '#7b8fb8', 'right', 700);
        } else {
          const on = val === 'да';
          r.text(val, vx, y + rh / 2, 13.5,
            on ? '#7dffb0' : active ? '#5ad2ff' : '#7b8fb8', 'right', 700);
        }
      }
    });

    // --- визуализация наклона ----------------------------------------------
    const rx0 = 16 + colW + 20;
    const rw = w - rx0 - 16;
    const R = clamp(Math.min(rw * 0.22, h * 0.2), 30, 70);
    const cx = rx0 + R + 6;
    const cy = this.rowsTop + R + 16;

    r.text('НАКЛОН', cx, cy - R - 12, 10.5, '#7f93b8', 'center', 700);
    r.circle(cx, cy, R, 'rgba(12,18,40,0.9)');
    g.strokeStyle = 'rgba(120,150,220,0.35)';
    g.lineWidth = 1;
    g.beginPath(); g.arc(cx, cy, R, 0, TAU); g.stroke();
    g.beginPath(); g.arc(cx, cy, Math.max(1, R * ctx.save.deadzone), 0, TAU); g.stroke();
    g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.stroke();
    g.beginPath(); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();

    g.strokeStyle = 'rgba(90,210,255,0.45)';
    g.lineWidth = 2;
    g.beginPath();
    for (let k = 0; k < this.trail.length; k++) {
      const p = this.trail[(this.trailHead + k) % this.trail.length];
      const x = cx + p.x * R, y = cy + p.y * R;
      k === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
    }
    g.stroke();
    const dotC = pen.button ? '#ffd166' : '#5ad2ff';
    r.glow(cx + pen.tiltX * R, cy + pen.tiltY * R, 18, dotC, 0.6);
    r.circle(cx + pen.tiltX * R, cy + pen.tiltY * R, 6, dotC);
    r.text(`X ${pen.tiltX.toFixed(2)}  Y ${pen.tiltY.toFixed(2)}`, cx, cy + R + 14, 11.5, '#cfe0ff', 'center');

    // --- пробный указатель ---------------------------------------------------
    const bx = cx + R + 22;
    const bw = Math.max(40, rx0 + rw - bx);
    const bh = R * 2;
    const by = cy - R;
    if (bw > 60) {
      r.text('УКАЗАТЕЛЬ', bx + bw / 2, by - 12, 10.5, '#7f93b8', 'center', 700);
      r.roundRect(bx, by, bw, bh, 8, 'rgba(12,18,40,0.9)');
      r.roundRect(bx, by, bw, bh, 8, 'rgba(120,150,220,0.35)', true);
      const ux = bx + 8 + this.px * (bw - 16), uy = by + 8 + this.py * (bh - 16);
      r.glow(ux, uy, 16, '#ffd166', 0.5);
      r.ring(ux, uy, 6, '#ffd166', 2);
      r.circle(ux, uy, 1.8, '#ffffff');
    }
    r.text(pen.button ? 'КНОПКА НАЖАТА' : 'кнопка отпущена',
      rx0, cy + R + 36, 11.5, pen.button ? '#ffd166' : '#6b7ea8', 'left', 700);

    // --- диагностика --------------------------------------------------------
    const d = ctx.input.debug();
    let y = cy + R + 58;
    const line = (s: string, color = '#7f93b8') => {
      if (y < h - 30) r.text(s, rx0, y, 10.5, color, 'left', 500);
      y += 15;
    };
    if (d.connected !== undefined) {
      line(`SDK: ${d.connected ? 'подключён' : 'нет связи'} · Air Actions: ${d.airMotion ? 'да' : 'нет'}`,
        d.connected ? '#7dffb0' : '#ff8080');
      // Счётчик событий — главный индикатор: он сразу разделяет
      // «данные не приходят» и «приходят, но мы их не так считаем».
      const events = typeof d.airEvents === 'number' ? d.airEvents : 0;
      line(`air motion: ${events} событий`, events > 0 ? '#7dffb0' : '#ff8080');
      line(`дельта ${fmt(d.lastDx, 4)} / ${fmt(d.lastDy, 4)} · макс ${fmt(d.maxDelta, 4)}`);
      line(`накоплено X ${fmt(d.airX, 2)} Y ${fmt(d.airY, 2)}`);
      line(`hover ${fmt(d.absRoll)}° / ${fmt(d.absPitch)}° · ноль ${fmt(d.biasRoll)}° / ${fmt(d.biasPitch)}°`);
      if (!d.hoverSeen) line('hover ещё не видел перо — поднеси стилус к экрану', '#ffd166');
    } else {
      line(`сырой X ${fmt(d.rawX, 2)}  Y ${fmt(d.rawY, 2)}`);
      line(`нейтраль X ${fmt(d.biasX, 2)}  Y ${fmt(d.biasY, 2)}`);
    }

    r.text('наклон вверх/вниз — строка · влево/вправо — значение · кнопка — применить · всё работает и тапом',
      w / 2, h - 13, 10, 'rgba(180,195,225,0.55)', 'center', 500);
    r.restore();
  }
}

function fmt(v: unknown, digits = 1): string {
  return typeof v === 'number' ? v.toFixed(digits) : '—';
}
