import { PenInput, PenState } from '../input/PenInput';
import { Renderer } from './Renderer';
import { AudioBus } from './AudioBus';
import { duel } from './Duel';
import { GAME_PRICES, UNLOCKS_ENABLED } from './version';
import { GAMES, modeOf } from './ArcadeCatalog';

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
  /** Сглаживание пера [0;1]. */
  smoothing: number;
  invertPointerY: boolean;
  sound: boolean;
  music: boolean;
  haptics: boolean;
  /** Какую трассу выдать в следующем заезде. */
  trackIndex: number;
  /** На какой карточке меню остановились. */
  hubIndex: number;
  unlocked: string[];
  /** Купленное в магазине: id товаров. */
  /** Показывать счётчик кадров (диагностика, включается в «О игре»). */
  showFps: boolean;
  /** Когда сохранение записано (мс). По нему выбираем, чьи монеты новее — облака или устройства. */
  savedAt: number;
  owned: string[];
  /** Надетые облики по категориям (plane, car, ball). */
  equip: Record<string, string>;
}

/** Открыта ли мини-игра. Пока покупка игр выключена — открыты все. */
export function gameUnlocked(save: SaveData, id: string): boolean {
  if (!UNLOCKS_ENABLED) return true;
  return !(id in GAME_PRICES) || save.unlocked.includes(id);
}

/** Купить мини-игру за монеты. false — не хватает. */
export function unlockGame(save: SaveData, id: string): boolean {
  const price = GAME_PRICES[id] ?? 0;
  if (save.coins < price) return false;
  save.coins -= price;
  if (!save.unlocked.includes(id)) save.unlocked.push(id);
  return true;
}

/** Куплен ли товар (перк или облик). */
export const owns = (save: SaveData, id: string) => save.owned.includes(id);

const SAVE_KEY = 'spen-arcade-v1';

function loadSave(): SaveData {
  const fallback: SaveData = {
    best: {}, coins: 0, sensitivity: 1, deadzone: 0.07,
    invertY: false, invertX: false, swapAxes: false,
    pointerSpeed: 1, smoothing: 0.3, invertPointerY: false, sound: true, music: true, haptics: true,
    trackIndex: 0, hubIndex: 0, unlocked: ['sky'], owned: [], equip: {}, showFps: false, savedAt: 0,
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
    if (!Number.isFinite(out.smoothing)) out.smoothing = 0.3;
    // Ползунок чувствительности теперь один на оба канала.
    out.sensitivity = out.pointerSpeed;
    if (!Number.isFinite(out.deadzone)) out.deadzone = 0.07;
    if (!Array.isArray(out.owned)) out.owned = [];
    if (!Array.isArray(out.unlocked)) out.unlocked = [];
    if (!out.equip || typeof out.equip !== 'object') out.equip = {};
    // Старые общие усиления разошлись по магазинам отдельных игр.
    const split: Record<string, string[]> = {
      perk_time: ['race_time', 'hunt_time', 'maze_time'],
      perk_life: ['blocks_life', 'lander_life'],
    };
    for (const [old, now] of Object.entries(split)) {
      const i = out.owned.indexOf(old);
      if (i < 0) continue;
      out.owned.splice(i, 1);
      for (const id of now) if (!out.owned.includes(id)) out.owned.push(id);
    }
    // Инверсии и замена осей из настроек убраны: оси выставлены в коде.
    // Старые сохранения с включёнными галочками иначе остались бы «залипшими».
    out.invertX = out.invertY = out.swapAxes = out.invertPointerY = false;
    out.deadzone = 0.07;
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
  input.smoothing = save.smoothing;
  input.invertPointerY = save.invertPointerY;
  input.haptics = save.haptics;
  audio.muted = !save.sound;
  audio.setMusicOn(save.music);
}

let lastCloudPush = 0;
let cloudDirty = false;

/** Отправить сохранение в облако Play Игр (не чаще раза в 10 секунд). */
export function pushCloud(save: SaveData, force = false) {
  const pg = window.PlayGamesNative;
  if (!pg) return;
  const now = Date.now();
  if (!force && now - lastCloudPush < 10_000) { cloudDirty = true; return; }
  if (force && !cloudDirty && now - lastCloudPush < 10_000) return;
  lastCloudPush = now;
  cloudDirty = false;
  try {
    // В облако идёт прогресс, а не настройки устройства.
    const { best, coins, owned, equip, unlocked, savedAt } = save;
    pg.saveProgress(JSON.stringify({ best, coins, owned, equip, unlocked, savedAt }));
  } catch { /* сервис недоступен */ }
}

export function persist(save: SaveData) {
  save.savedAt = Date.now();
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); } catch { /* приватный режим */ }
  pushCloud(save);
}

/**
 * Слить облачное сохранение с локальным. Рекорды — максимум, покупки —
 * объединение, монеты и экипировка — от того сохранения, что новее.
 */
export function mergeCloud(save: SaveData, json: string) {
  let cloud: Partial<SaveData>;
  try { cloud = JSON.parse(json); } catch { return; }
  if (!cloud || typeof cloud !== 'object') return;
  if (cloud.best && typeof cloud.best === 'object') {
    for (const [k, v] of Object.entries(cloud.best)) {
      if (Number.isFinite(v) && v > (save.best[k] ?? 0)) save.best[k] = v;
    }
  }
  if (Array.isArray(cloud.owned)) {
    for (const id of cloud.owned) if (typeof id === 'string' && !save.owned.includes(id)) save.owned.push(id);
  }
  if (Array.isArray(cloud.unlocked)) {
    for (const id of cloud.unlocked) if (typeof id === 'string' && !save.unlocked.includes(id)) save.unlocked.push(id);
  }
  if ((cloud.savedAt ?? 0) > save.savedAt) {
    if (Number.isFinite(cloud.coins)) save.coins = cloud.coins as number;
    if (cloud.equip && typeof cloud.equip === 'object') save.equip = { ...cloud.equip };
  }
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
  private airGame = false;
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
    duel.bind();
    // Облако Play Игр: принимаем сохранение, когда бы оно ни пришло, и сами
    // просим его на старте (мост мог загрузить раньше, чем поднялась страница).
    if (window.__spen) window.__spen.onCloudSave = (json) => mergeCloud(save, json);
    try { window.PlayGamesNative?.requestProgress(); } catch { /* нет сервиса */ }
  }

  register(scene: Scene) { this.scenes.set(scene.name, scene); return this; }

  switchTo(name: string, payload?: unknown) {
    const next = this.scenes.get(name);
    if (!next) throw new Error(`Нет сцены "${name}"`);
    this.current?.exit?.(this.ctx);
    this.renderer.reset();
    this.current = next;
    this.ctx.scene = name;
    const game = GAMES.find((g) => g.id === name);
    const mode = game?.mode ?? 'air';
    this.airGame = game?.mode === 'air';
    this.input.setSurfaceMode(mode);
    if (mode !== 'air') {
      this.lostShown = 0;
      this.wasLost = false;
    }
    // У меню одна тема на оба экрана, у каждой игры — своя.
    const track = name === 'title' || name === 'hub'
      ? 'menu'
      : (game?.music ?? name);
    this.ctx.audio.music(track);
    this.acc = 0;
    next.enter(this.ctx, payload);
  }

  start(first: string) {
    this.switchTo(first);
    this.started = true;
    this.resume();
  }

  private started = false;
  private rafId = 0;
  private loopGen = 0;

  /** Свернули приложение: останавливаем цикл и ставим игру на паузу. */
  suspend() {
    if (!this.running) return;
    this.running = false;
    this.loopGen++;
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = 0; }
    this.current?.suspend?.(this.ctx);
    persist(this.ctx.save);
    pushCloud(this.ctx.save, true);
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
    const gen = ++this.loopGen;
    this.rafId = requestAnimationFrame((now) => this.frame(now, gen));
  }

  private frame = (now: number, gen: number) => {
    if (!this.running || gen !== this.loopGen) return;
    this.rafId = requestAnimationFrame((t) => this.frame(t, gen));
    (window as unknown as { __frames: number }).__frames = ((window as unknown as { __frames?: number }).__frames ?? 0) + 1;

    let elapsed = (now - this.last) / 1000;
    this.last = now;
    if (elapsed > 0.25) elapsed = 0.25; // вкладка была свёрнута

    this.watchPerformance(elapsed);
    this.renderer.resizeIfNeeded();
    this.ctx.w = this.renderer.width;
    this.ctx.h = this.renderer.height;

    // Ввод опрашиваем по РЕАЛЬНОМУ времени кадра: фильтр One Euro завязан на
    // фактическую частоту сэмплов, а не на шаг симуляции.
    this.input.sample(elapsed);

    this.acc += elapsed;
    let steps = 0;
    while (this.acc >= Engine.STEP && steps < Engine.MAX_STEPS) {
      try { this.current?.update(this.ctx, Engine.STEP); } catch (e) { this.fail(e); break; }
      this.acc -= Engine.STEP;
      steps++;
    }
    if (steps === Engine.MAX_STEPS) this.acc = 0;

    const alpha = this.acc / Engine.STEP;
    this.renderer.beginFrame(elapsed);
    try { this.current?.render(this.ctx, alpha); } catch (e) { this.fail(e); }
    this.overlay(elapsed);
    this.renderer.endFrame();
  };

  private fpsAvg = 60;

  /**
   * Следим за частотой кадров для счётчика FPS.
   * Разрешение буфера всегда остаётся честным (1.0), чтобы графика не размывалась.
   */
  private watchPerformance(elapsed: number) {
    if (elapsed <= 0 || elapsed >= 0.25) return;
    this.fpsAvg += (1 / elapsed - this.fpsAvg) * 0.05;
    // Всегда удерживаем честное качество буфера (quality = 1),
    // чтобы графика и модели никогда не размывались при нагрузке.
    this.renderer.quality = 1;
  }

  private lostShown = 0;
  private wasLost = false;
  private errorText = '';
  private errorT = 0;

  /** Экранные подсказки ввода, счётчик FPS и текст пойманной ошибки. */
  private overlay(dt: number) {
    const r = this.renderer;
    const lost = this.ctx.pen.penLost && modeOf(this.ctx.scene) === 'air';
    if (lost && !this.wasLost) {
      // Перо пропало посреди игры — ставим паузу, иначе раунд проигран зря.
      this.current?.suspend?.(this.ctx);
      this.ctx.audio.fail();
    }
    this.wasLost = lost;
    this.lostShown = Math.max(0, Math.min(1, this.lostShown + (lost ? dt : -dt) * 4));
    if (this.lostShown > 0.01) {
      r.ui();
      const w = Math.min(r.width - 24, 380), x = (r.width - w) / 2;
      const y = -60 + this.lostShown * 72;
      r.roundRect(x, y, w, 50, 14, 'rgba(60,16,22,0.95)');
      r.roundRect(x, y, w, 50, 14, '#ff6b6b', true);
      r.text('S Pen отключился', x + w / 2, y + 17, 15, '#ffffff', 'center', 800);
      r.text('вставь перо в телефон — оно зарядится и подключится', x + w / 2, y + 36, 11, '#ffc9c9', 'center', 500);
      r.restore();
    }
    if (this.airGame && this.input.penNearSurface) {
      const message = 'Отведи S Pen от экрана';
      const y = r.height - (this.errorT > 0 ? 64 : 36);
      r.ui();
      const w = r.textWidth(message, 12, 700) + 22;
      r.roundRect((r.width - w) / 2, y, w, 20, 7, 'rgba(16,40,58,0.92)');
      r.text(message, r.width / 2, y + 10, 12, '#ffd5a3', 'center', 700);
      r.restore();
    }
    if (this.ctx.save.showFps) {
      r.ui();
      r.label(`${Math.round(this.fpsAvg)} к/с · ${Math.round(r.quality * 100)}%`, r.width / 2, r.height - 10, 10, '#7dffb0', 'center');
      r.restore();
    }
    if (this.errorT > 0) {
      this.errorT -= dt;
      r.ui();
      r.roundRect(12, r.height - 40, r.width - 24, 28, 8, 'rgba(60,16,22,0.95)');
      r.text(this.errorText, 22, r.height - 26, 11, '#ffc9c9', 'left', 500);
      r.restore();
    }
  }

  /** Сцена упала: показываем причину и возвращаемся в меню, а не «висим». */
  private fail(e: unknown) {
    this.errorText = `ошибка в «${this.ctx.scene}»: ${e instanceof Error ? e.message : String(e)}`.slice(0, 140);
    this.errorT = 12;
    console.error(e);
    if (this.ctx.scene !== 'hub' && this.scenes.has('hub')) {
      try { this.switchTo('hub'); } catch { /* меню тоже упало — остаёмся */ }
    }
  }
}
