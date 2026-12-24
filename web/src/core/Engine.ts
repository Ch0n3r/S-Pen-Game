import { PenInput, PenState } from '../input/PenInput';
import { t, setLang, detectLang, normalizeLang, type Lang } from './i18n';
import { Renderer } from './Renderer';
import { AudioBus } from './AudioBus';
import { duel } from './Duel';
import { GAME_PRICES, UNLOCKS_ENABLED, VERSION } from './version';
import { GAMES, modeOf } from './ArcadeCatalog';
import { syncAchievements, setAchievementToastSink } from './Achievements';
import { submitAllLeaderboardScores } from './Leaderboards';
import { AnalyticsEvent, configureAnalytics, track } from './Analytics';
import { addRatingPlayTime, noteRatingSession } from './Rating';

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
  /** Сила вибрации [0;100], 50 — прежняя сила. */
  vibrateStrength: number;
  /** Какую трассу выдать в следующем заезде. */
  trackIndex: number;
  /** На какой карточке меню остановились. */
  hubIndex: number;
  unlocked: string[];
  /** Купленное в магазине: id товаров. */
  /** Показывать счётчик кадров (диагностика, включается в «О игре»). */
  showFps: boolean;
  /** Когда менялись монеты или экипировка (мс). По нему выбираем, чьи данные новее. */
  savedAt: number;
  owned: string[];
  /** Надетые облики по категориям (plane, car, ball). */
  equip: Record<string, string>;
  /** Выбранный язык интерфейса; пусто — ещё не выбирали, берём локаль. */
  lang: Lang | '';
  /** Уже показанные достижения (ключи из Achievements.ts). */
  achievements: string[];
  /** Сколько раз запускали игру — для авто-предложения оценки. */
  ratingSessions: number;
  /** Суммарное время в мини-играх, секунды — для авто-предложения оценки. */
  ratingPlaySeconds: number;
  /** Авто-предложение оценки уже показывали (второй раз не показываем). */
  ratingPromptShown: boolean;
  /** 200 монет за оценку уже начислены (один раз). */
  ratingRewardGiven: boolean;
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

type CloudProgress = Pick<SaveData, 'best' | 'coins' | 'owned' | 'equip' | 'unlocked' | 'savedAt'>;

function newProgress(): CloudProgress {
  return { best: {}, coins: 0, owned: [], equip: {}, unlocked: ['sky'], savedAt: 0 };
}

function parseSaveObject(json: string): object | undefined {
  const value: unknown = JSON.parse(json);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
}

function scoreEntries(value: unknown): [string, number][] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  const entries: [string, unknown][] = Object.entries(value);
  return entries.filter((entry): entry is [string, number] => isFiniteNumber(entry[1]));
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

const MAX_DATE_MS = 8.64e15;

function isEpochMillis(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE_MS;
}

function isLoadout(value: unknown): value is SaveData['equip'] {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((id: unknown) => typeof id === 'string');
}

function loadSave(): SaveData {
  const fallback: SaveData = {
    ...newProgress(), sensitivity: 1, deadzone: 0.07,
    invertY: false, invertX: false, swapAxes: false,
    pointerSpeed: 1, smoothing: 0.3, invertPointerY: false, sound: true, music: true, haptics: true,
    vibrateStrength: 50,
    trackIndex: 0, hubIndex: 0, showFps: false, lang: '', achievements: [],
    ratingSessions: 0, ratingPlaySeconds: 0, ratingPromptShown: false, ratingRewardGiven: false,
  };
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return fallback;
    const parsed = parseSaveObject(raw);
    if (!parsed) return fallback;
    const out: SaveData = { ...fallback, ...parsed };
    // Битое сохранение не должно ронять игру на старте.
    if ('best' in parsed) out.best = Object.fromEntries(scoreEntries(parsed.best));
    if (!Number.isFinite(out.coins)) out.coins = 0;
    if (!Number.isFinite(out.sensitivity)) out.sensitivity = 1;
    if (!Number.isFinite(out.pointerSpeed)) out.pointerSpeed = 1;
    if (!Array.isArray(out.achievements)) out.achievements = [];
    out.achievements = out.achievements.filter((k: unknown): k is string => typeof k === 'string');
    if (!Number.isFinite(out.smoothing)) out.smoothing = 0.3;
    // Ползунок чувствительности теперь один на оба канала.
    out.sensitivity = out.pointerSpeed;
    if (!Number.isFinite(out.deadzone)) out.deadzone = 0.07;
    if (!Number.isFinite(out.vibrateStrength)) out.vibrateStrength = 50;
    out.vibrateStrength = Math.round(Math.min(100, Math.max(0, out.vibrateStrength)));
    if (!Number.isFinite(out.ratingSessions)) out.ratingSessions = 0;
    out.ratingSessions = Math.max(0, Math.floor(out.ratingSessions));
    if (!Number.isFinite(out.ratingPlaySeconds)) out.ratingPlaySeconds = 0;
    out.ratingPlaySeconds = Math.max(0, out.ratingPlaySeconds);
    out.ratingPromptShown = out.ratingPromptShown === true;
    out.ratingRewardGiven = out.ratingRewardGiven === true;
    out.owned = Array.isArray(out.owned) ? out.owned.filter((id) => typeof id === 'string') : [];
    out.unlocked = Array.isArray(out.unlocked) ? out.unlocked.filter((id) => typeof id === 'string') : [];
    if (!isLoadout(out.equip)) out.equip = {};
    if (!isEpochMillis(out.savedAt)) out.savedAt = 0;
    out.lang = normalizeLang(out.lang);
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
  setLang(save.lang || detectLang());
  input.sensitivity = save.sensitivity;
  input.deadzone = save.deadzone;
  input.invertX = save.invertX;
  input.invertY = save.invertY;
  input.swapAxes = save.swapAxes;
  input.pointerSpeed = save.pointerSpeed;
  input.smoothing = save.smoothing;
  input.invertPointerY = save.invertPointerY;
  input.haptics = save.haptics;
  input.vibrateStrength = save.vibrateStrength;
  audio.muted = !save.sound;
  audio.setMusicOn(save.music);
}

interface CloudSyncState {
  savedPayload: string;
  lastPushAt?: number;
  inFlight?: { requestId: number; payload: string; flushAfterSuccess: boolean };
}

interface ProgressState {
  coins: number;
  equip: SaveData['equip'];
  cloud?: CloudSyncState;
}

const progressStates = new WeakMap<SaveData, ProgressState>();
const MAX_CLOUD_REQUEST_ID = 0x7fff_ffff;
let lastCloudRequestId = 0;

function progressState(save: SaveData): ProgressState {
  let state = progressStates.get(save);
  if (!state) {
    state = { coins: save.coins, equip: { ...save.equip } };
    progressStates.set(save, state);
  }
  return state;
}

function stampWallet(save: SaveData, state: ProgressState) {
  const slots = Object.keys(save.equip);
  if (save.coins === state.coins && slots.length === Object.keys(state.equip).length
    && slots.every((slot) => save.equip[slot] === state.equip[slot])) return;
  state.coins = save.coins;
  state.equip = { ...save.equip };
  // Не откатываем дату, даже если облако было записано устройством с более быстрыми часами.
  save.savedAt = Math.max(Date.now(), save.savedAt + 1);
}

type CloudSnapshot = Omit<CloudProgress, 'best' | 'owned' | 'unlocked'> & {
  best: object;
  owned: readonly unknown[];
  unlocked: readonly unknown[];
};

function parseCloudSnapshot(json: string): CloudSnapshot | undefined {
  let raw: Partial<Record<keyof CloudProgress, unknown>> | undefined;
  try { raw = parseSaveObject(json); } catch { return; }
  if (!raw) return;
  const { best, coins, owned, equip, unlocked, savedAt } = raw;
  if (best === null || typeof best !== 'object' || Array.isArray(best)
    || !Array.isArray(owned) || !Array.isArray(unlocked) || !isLoadout(equip)
    || !isFiniteNumber(coins) || !isEpochMillis(savedAt)) return;
  return { best, coins, owned, equip, unlocked, savedAt };
}

function progressJson({ best, coins, owned, equip, unlocked, savedAt }: CloudSnapshot) {
  return JSON.stringify({ best, coins, owned, equip, unlocked, savedAt });
}

const EMPTY_PROGRESS_JSON = progressJson(newProgress());

function writeLocal(save: SaveData) {
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(save)); } catch { /* приватный режим */ }
}

/** Отправить изменившийся прогресс после первого чтения из облака. */
export function pushCloud(save: SaveData, force = false) {
  const cloud = progressStates.get(save)?.cloud;
  if (!cloud) return;
  const pending = cloud.inFlight;
  if (pending) {
    if (force && !pending.flushAfterSuccess && progressJson(save) !== pending.payload) {
      pending.flushAfterSuccess = true;
    }
    return;
  }
  const now = Date.now();
  if (!force && cloud.lastPushAt !== undefined && now - cloud.lastPushAt < 10_000) return;
  let requestId: number | undefined;
  try {
    const pg = window.PlayGamesNative;
    if (!pg?.isAvailable() || lastCloudRequestId >= MAX_CLOUD_REQUEST_ID) return;
    const payload = progressJson(save);
    if (payload === cloud.savedPayload) return;
    requestId = ++lastCloudRequestId;
    cloud.inFlight = { requestId, payload, flushAfterSuccess: false };
    cloud.lastPushAt = now;
    pg.saveProgress(payload, requestId);
  } catch {
    if (requestId !== undefined) settleCloudWrite(save, requestId, false);
  }
}

function settleCloudWrite(save: SaveData, requestId: number, ok: boolean) {
  const cloud = progressStates.get(save)?.cloud;
  const pending = cloud?.inFlight;
  if (!cloud || !pending || pending.requestId !== requestId) return;
  cloud.inFlight = undefined;
  if (ok !== true) return;
  cloud.savedPayload = pending.payload;
  if (pending.flushAfterSuccess) pushCloud(save, true);
}

export function persist(save: SaveData) {
  stampWallet(save, progressState(save));
  writeLocal(save);
  syncAchievements(save, true);
  submitAllLeaderboardScores(save.best);
  pushCloud(save);
}

function unionIds(local: string[], incoming: readonly unknown[]) {
  for (const id of incoming) if (typeof id === 'string' && !local.includes(id)) local.push(id);
}

/** Рекорды — максимум, покупки — объединение, кошелёк — от того сохранения, что новее. */
export function mergeCloud(save: SaveData, json: string) {
  const incoming = json === '' ? undefined : parseCloudSnapshot(json);
  if (json !== '' && !incoming) return;

  const state = progressState(save);
  // Монеты могли измениться после последней локальной записи, пока ждали облако.
  stampWallet(save, state);
  if (incoming) {
    const { best, coins, owned, equip, unlocked, savedAt } = incoming;
    const scores: [string, unknown][] = Object.entries(best);
    for (const [id, score] of scores) {
      if (!isFiniteNumber(score) || score <= 0) continue;
      const local = save.best[id];
      if (!isFiniteNumber(local) || score > local) save.best[id] = score;
    }
    unionIds(save.owned, owned);
    unionIds(save.unlocked, unlocked);
    if (savedAt > save.savedAt) {
      save.coins = coins;
      save.equip = equip;
      save.savedAt = savedAt;
      state.coins = coins;
      state.equip = { ...equip };
    }
  }
  state.cloud ??= { savedPayload: incoming ? progressJson(incoming) : EMPTY_PROGRESS_JSON };
  writeLocal(save);
  syncAchievements(save, true);
  submitAllLeaderboardScores(save.best);
  pushCloud(save);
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
    configureAnalytics();
    track(AnalyticsEvent.APP_START, { version: VERSION });
    const save = loadSave();
    // Один запуск = одна сессия для порога авто-предложения оценки.
    noteRatingSession(save);
    writeLocal(save);
    setLang(save.lang || detectLang());
    progressState(save);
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
    setAchievementToastSink((def) => renderer.achievementToast(def));
    applySettings(this.ctx);
    duel.bind();
    // Запрашиваем облако только после установки обработчика ответа.
    const penBridge = window.__spen;
    if (penBridge) {
      penBridge.onCloudSave = (json) => mergeCloud(save, json);
      penBridge.onCloudWrite = (requestId, ok) => settleCloudWrite(save, requestId, ok);
    }
    syncAchievements(save, true);
    if (penBridge) {
      try {
        const pg = window.PlayGamesNative;
        if (pg?.isAvailable()) pg.requestProgress();
      } catch { /* сервис недоступен */ }
    }
  }

  register(scene: Scene) { this.scenes.set(scene.name, scene); return this; }

  switchTo(name: string, payload?: unknown) {
    const next = this.scenes.get(name);
    if (!next) throw new Error(t("Нет сцены \"{0}\"", { 0: (name) }));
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
      // Время в мини-играх копим для авто-предложения оценки (меню не считаем).
      if (this.ctx.scene !== 'title' && this.ctx.scene !== 'hub') addRatingPlayTime(this.ctx.save, Engine.STEP);
      this.acc -= Engine.STEP;
      steps++;
    }
    if (steps === Engine.MAX_STEPS) this.acc = 0;

    const alpha = this.acc / Engine.STEP;
    this.renderer.beginFrame(elapsed);
    try { this.current?.render(this.ctx, alpha); } catch (e) { this.fail(e); }
    try { this.renderer.drawToasts(); } catch { /* тост не должен ронять кадр */ }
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
      r.text(t('S Pen отключился'), x + w / 2, y + 17, 15, '#ffffff', 'center', 800);
      r.text(t('вставь перо в телефон — оно зарядится и подключится'), x + w / 2, y + 36, 11, '#ffc9c9', 'center', 500);
      r.restore();
    }
    if (this.airGame && this.input.penNearSurface) {
      const message = t('Отведи S Pen от экрана');
      const y = r.height - (this.errorT > 0 ? 64 : 36);
      r.ui();
      const w = r.textWidth(message, 12, 700) + 22;
      r.roundRect((r.width - w) / 2, y, w, 20, 7, 'rgba(16,40,58,0.92)');
      r.text(message, r.width / 2, y + 10, 12, '#ffd5a3', 'center', 700);
      r.restore();
    }
    if (this.ctx.save.showFps) {
      r.ui();
      r.label(t("{0} к/с · {1}%", { 0: (Math.round(this.fpsAvg)), 1: (Math.round(r.quality * 100)) }), r.width / 2, r.height - 10, 10, '#7dffb0', 'center');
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
    this.errorText = t("ошибка в «{0}»: {1}", { 0: (this.ctx.scene), 1: (e instanceof Error ? e.message : String(e)) }).slice(0, 140);
    this.errorT = 12;
    console.error(e);
    if (this.ctx.scene !== 'hub' && this.scenes.has('hub')) {
      try { this.switchTo('hub'); } catch { /* меню тоже упало — остаёмся */ }
    }
  }
}
