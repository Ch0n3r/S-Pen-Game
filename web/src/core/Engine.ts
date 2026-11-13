import { PenInput, PenState } from '../input/PenInput';
import { Renderer } from './Renderer';
import { AudioBus } from './AudioBus';

export interface SceneContext {
  pen: PenState;
  input: PenInput;
  r: Renderer;
  audio: AudioBus;
  /** Переключиться на другую сцену (по имени из реестра). */
  go(scene: string, payload?: unknown): void;
  /** Общий профиль игрока: рекорды, монеты, разблокировки. */
  save: SaveData;
  /** Имя активной сцены. Обвязка игр слушает ввод глобально и по нему
   *  понимает, её сейчас очередь реагировать или соседней сцены. */
  scene: string;
  w: number;
  h: number;
}

export interface Scene {
  name: string;
  enter(ctx: SceneContext, payload?: unknown): void;
  /** Фиксированный шаг симуляции. dt ВСЕГДА равен 1/60. */
  update(ctx: SceneContext, dt: number): void;
  /** alpha — доля между прошлым и текущим шагом, для интерполяции отрисовки. */
  render(ctx: SceneContext, alpha: number): void;
  exit?(ctx: SceneContext): void;
  /** Приложение свернули. Игра должна встать на паузу, а не доигрывать вслепую. */
  suspend?(ctx: SceneContext): void;
}

export interface SaveData {
  best: Record<string, number>;
  coins: number;
  sensitivity: number;
  deadzone: number;
  invertY: boolean;
  invertX: boolean;
  swapAxes: boolean;
  /** Скорость указателя: прицел, перо рун, руль, ракетка. */
  pointerSpeed: number;
  invertPointerY: boolean;
  sound: boolean;
  haptics: boolean;
  /** Какую трассу выдать в следующем заезде. */
  trackIndex: number;
  /** На какой карточке меню остановились. */
  hubIndex: number;
  unlocked: string[];
}

const SAVE_KEY = 'spen-arcade-v1';

function loadSave(): SaveData {
  const fallback: SaveData = {
    best: {}, coins: 0, sensitivity: 1, deadzone: 0.07,
    invertY: false, invertX: false, swapAxes: false,
    pointerSpeed: 1, invertPointerY: false, sound: true, haptics: true,
    trackIndex: 0, hubIndex: 0, unlocked: ['sky'],
  };
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const out = { ...fallback, ...parsed };
    // Битое сохранение не должно ронять игру на старте.
    if (!out.best || typeof out.best !== 'object') out.best = {};
    if (!Number.isFinite(out.coins)) out.coins = 0;
    if (!Number.isFinite(out.sensitivity)) out.sensitivity = 1;
    if (!Number.isFinite(out.pointerSpeed)) out.pointerSpeed = 1;
    if (!Number.isFinite(out.deadzone)) out.deadzone = 0.07;
    return out;
  } catch { return fallback; }
}

/** Применить настройки из сохранения к вводу и звуку. */
export function applySettings(ctx: Pick<SceneContext, 'save' | 'input' | 'audio'>) {
  const { save, input, audio } = ctx;
  input.sensitivity = save.sensitivity;
  input.deadzone = save.deadzone;
  input.invertX = save.invertX;
  input.invertY = save.invertY;
  input.swapAxes = save.swapAxes;
  input.pointerSpeed = save.pointerSpeed;
  input.invertPointerY = save.invertPointerY;
  input.haptics = save.haptics;
  audio.muted = !save.sound;
}

export function persist(save: SaveData) {
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); } catch { /* приватный режим */ }
}

/**
 * Цикл с фиксированным шагом и накопителем.
 *
 * Почему не «dt как пришло»: при переменном шаге физика наклона перестаёт быть
 * воспроизводимой — на 120-герцовом Galaxy самолёт разгоняется иначе, чем на 60,
 * а реплеи по seed разъезжаются. Фиксированный шаг 1/60 + интерполяция при
 * отрисовке даёт одинаковый геймплей на любом дисплее.
 */
export class Engine {
  private scenes = new Map<string, Scene>();
  private current?: Scene;
  private acc = 0;
  private last = 0;
  private running = false;
  private ctx: SceneContext;

  static readonly STEP = 1 / 60;
  /** Ограничитель: после сворачивания приложения не догоняем 300 шагов разом. */
  private static readonly MAX_STEPS = 5;

  constructor(
    private input: PenInput,
    private renderer: Renderer,
    audio: AudioBus
  ) {
    const save = loadSave();
    this.ctx = {
      pen: input.state,
      input,
      r: renderer,
      audio,
      save,
      scene: '',
      w: renderer.width,
      h: renderer.height,
      go: (name, payload) => this.switchTo(name, payload),
    };
    applySettings(this.ctx);
  }

  register(scene: Scene) { this.scenes.set(scene.name, scene); return this; }

  switchTo(name: string, payload?: unknown) {
    const next = this.scenes.get(name);
    if (!next) throw new Error(`Нет сцены "${name}"`);
    this.current?.exit?.(this.ctx);
    this.renderer.reset();
    this.current = next;
    this.ctx.scene = name;
    this.acc = 0;
    next.enter(this.ctx, payload);
  }

  start(first: string) {
    this.switchTo(first);
    this.started = true;
    this.resume();
  }

  private started = false;

  /** Свернули приложение: останавливаем цикл и ставим игру на паузу. */
  suspend() {
    if (!this.running) return;
    this.running = false;
    this.current?.suspend?.(this.ctx);
    persist(this.ctx.save);
  }

  /**
   * Вернулись. Раньше цикл после сворачивания не перезапускался вовсе —
   * игра оставалась замершей картинкой до перезапуска приложения.
   */
  resume() {
    if (this.running || !this.started) return;
    this.running = true;
    this.last = performance.now();
    this.acc = 0;
    requestAnimationFrame(this.frame);
  }

  private frame = (now: number) => {
    if (!this.running) return;
    requestAnimationFrame(this.frame);

    let elapsed = (now - this.last) / 1000;
    this.last = now;
    if (elapsed > 0.25) elapsed = 0.25; // вкладка была свёрнута

    this.renderer.resizeIfNeeded();
    this.ctx.w = this.renderer.width;
    this.ctx.h = this.renderer.height;

    // Ввод опрашиваем по РЕАЛЬНОМУ времени кадра: фильтр One Euro завязан на
    // фактическую частоту сэмплов, а не на шаг симуляции.
    this.input.sample(elapsed);

    this.acc += elapsed;
    let steps = 0;
    while (this.acc >= Engine.STEP && steps < Engine.MAX_STEPS) {
      this.current?.update(this.ctx, Engine.STEP);
      this.acc -= Engine.STEP;
      steps++;
    }
    if (steps === Engine.MAX_STEPS) this.acc = 0;

    const alpha = this.acc / Engine.STEP;
    this.renderer.beginFrame(elapsed);
    this.current?.render(this.ctx, alpha);
    this.renderer.endFrame();
  };
}
