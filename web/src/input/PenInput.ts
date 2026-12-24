import {
  ArcadeMode,
  NativeSurfacePayload,
  StrokeKind,
  StrokeListener,
  SurfaceInput,
  SurfacePhase,
  SurfaceState,
} from './SurfaceInput';

export type { ArcadeMode, StrokeKind, StrokeListener, SurfacePhase, SurfaceState };

import { OneEuroFilter } from './OneEuroFilter';
import { clamp } from '../core/math';
import { PLAY_STORE_URL } from '../core/Rating';

export type PenSource = 'native' | 'pointer' | 'gyro' | 'mouse';

export interface PenState {
  /** Наклон, нормированный в [-1;1]. +X вправо, +Y вниз (нос вниз). */
  tiltX: number;
  tiltY: number;
  /** Модуль и направление наклона — удобно для радиальных механик. */
  magnitude: number;
  angle: number;
  /** Кнопка стилуса зажата. */
  button: boolean;
  /** Перо над экраном (hover) — есть абсолютный курсор. */
  hover: boolean;
  hoverX: number;   // [0;1] по ширине
  hoverY: number;   // [0;1] по высоте
  hoverDistance: number; // 0 = касание, 1 = край зоны
  pressure: number;
  source: PenSource;
  nativeReady: boolean;
  /** Перо было на связи и пропало: разрядилось или потеряло Bluetooth. */
  penLost: boolean;
}

/** Сырой указатель экрана (палец/мышь/перо по стеклу), координаты [0;1]. */
type PointerListener = (kind: 'down' | 'move' | 'up' | 'cancel', x: number, y: number) => void;

type EventKind = 'button_tap' | 'button_long' | 'button_down';
type Listener = (kind: EventKind, heldMs: number) => void;
/**
 * Касание экрана в нормированных координатах [0;1].
 *
 * Верните true, если тап попал в элемент интерфейса. Тогда он НЕ считается
 * ещё и кнопкой стилуса. Без этого в браузере клик по «В МЕНЮ» одновременно
 * был «кнопкой» — и меню тут же запускало игру обратно.
 */
type TapListener = (x: number, y: number) => boolean | void;
/** Системная кнопка «назад». Верните true, если обработали. */
type BackListener = () => boolean;

interface NativePollPayload extends NativeSurfacePayload {
  tiltX?: number;
  tiltY?: number;
  button?: boolean;
  dx?: number;
  dy?: number;
  connected?: boolean;
}

declare global {
  interface Window {
    SPenNative?: {
      pollState(): string;
      calibrate(): void;
      vibrate(ms: number, strength?: number): void;
      vibrateScaled?(ms: number, strength: number, scale: number): void;
      debugState?(): string;
      /** Открыть https-ссылку во внешнем браузере. */
      openUrl?(url: string): void;
      /** Язык телефона (ISO 639-1) из Android. */
      deviceLocale?(): string;
      /** Модель устройства (Build.MODEL), например SM-S918B. */
      deviceModel?(): string;
    };
    /** Google Play Игры: достижения и облачное сохранение. Есть только в APK. */
    PlayGamesNative?: {
      isAvailable(): boolean;
      hasAchievements(): boolean;
      showAchievements(): boolean;
      hasLeaderboards?(): boolean;
      submitScore?(game: string, score: number): void;
      requestLeaderboard?(game: string, requestId: number): void;
      showLeaderboard?(game: string): boolean;
      /** Ключи достижений через запятую. */
      unlockAchievements(keys: string): void;
      saveProgress(json: string, requestId: number): void;
      requestProgress(): void;
    };
    /** Реклама за награду. Есть только в APK. */
    AdsNative?: { showRewarded(requestId: number): void };
    /** RuStore SDK: обновления и отзывы. */
    RuStoreNative?: {
      isAvailable(): boolean;
      hasUpdate(): boolean;
      checkUpdate(): void;
      startUpdate(): void;
      requestReview(): void;
      openRuStore(): void;
    };
    __spen?: {
      onEvent(kind: EventKind, held: number): void;
      onNativeReady(ok: boolean): void;
      /** Нативная часть пересобрала связь со стилусом: сбросить состояние ввода. */
      onPenReset?(): void;
      onBack(): string;
      /** Реклама за награду закончилась: true — награду выдать. */
      onAdResult?(rewarded: boolean, requestId: number): void;
      /** Успешное чтение прогресса Play Игр; пустая строка только если данных нет. */
      onCloudSave?(json: string): void;
      /** Итог записи в облако Play Игр после завершения запроса с этим ID. */
      onCloudWrite?(requestId: number, ok: boolean): void;
      /** Событие от RuStore SDK (update_available, review_success, etc.) */
      onRuStore?(event: string): void;
      onLeaderboard?(requestId: number, json: string): void;
    };
  }
}

/**
 * Единая точка правды по вводу.
 *
 * Приоритет источников:
 *   1. SPenNative       — Kotlin-мост, S Pen Remote SDK (air motion + hover tilt)
 *   2. PointerEvent     — Chrome отдаёт tiltX/tiltY для стилуса прямо в вебе
 *   3. DeviceOrientation— наклон самого телефона (тест без пера)
 *   4. Мышь + Space     — разработка на десктопе
 *
 * Игры НИКОГДА не читают источник напрямую — только PenState. Благодаря этому
 * весь геймплей отлаживается в браузере AI Studio, а на телефоне просто
 * подменяется источник.
 */
export class PenInput {
  private static nextAdRequestId = 0;
  /** Есть ли настроенные таблицы лидеров Play Games в APK. */
  hasLeaderboards = false;

  readonly state: PenState = {
    tiltX: 0, tiltY: 0, magnitude: 0, angle: 0,
    button: false, hover: false, hoverX: 0.5, hoverY: 0.5,
    hoverDistance: 1, pressure: 0,
    source: 'mouse', nativeReady: false, penLost: false,
  };
  private surfaceInput = new SurfaceInput();
  readonly surface: SurfaceState = this.surfaceInput.state;
  readonly hasAchievements: boolean;

  // Только для подсказки: курсор мыши и режим SurfaceInput здесь не при чём.
  private domPenId: number | null = null;
  private nativeNearSurface = false;
  private nativeSurfaceSeq: number | undefined;
  private nativeProximityInvalidated = false;
  private windowBlurred = false;

  get penNearSurface(): boolean {
    return this.proximityActive &&
      (this.domPenId !== null || (this.nativeNearSurface && !this.nativeProximityInvalidated));
  }

  private get proximityActive(): boolean {
    return !this.windowBlurred && !document.hidden;
  }

  private clearPenProximity(): void {
    this.domPenId = null;
    // pollState возвращает один и тот же снимок до следующего события дигитайзера.
    if (this.nativeNearSurface) this.nativeProximityInvalidated = true;
  }

  private updateNativeProximity(payload: NativeSurfacePayload | null): void {
    if (typeof payload?.hover !== 'boolean' && typeof payload?.contact !== 'boolean') {
      this.nativeNearSurface = false;
      return;
    }
    const near = payload.hover === true || payload.contact === true;
    const seq = Number.isFinite(payload.seq) ? payload.seq : undefined;
    // WebView может дублировать сигнал пера через DOM, не прислав pointerleave.
    if (!near && this.nativeNearSurface) this.domPenId = null;
    if (!near || (seq !== undefined && seq !== this.nativeSurfaceSeq)) {
      this.nativeProximityInvalidated = false;
    }
    this.nativeSurfaceSeq = seq;
    this.nativeNearSurface = near;
    if (!this.proximityActive) this.clearPenProximity();
  }

  private everConnected = false;

  private fx = new OneEuroFilter(1.1, 0.010);
  private fy = new OneEuroFilter(1.1, 0.010);

  private biasX = 0;
  private biasY = 0;

  /** Мёртвая зона — иначе персонаж "ползёт" при спокойной руке. */
  deadzone = 0.07;
  /** Экспонента отклика: <1 мягче у нуля, точнее целиться. */
  expo = 1.55;
  /** Умножитель чувствительности, настраивается игроком в меню. */
  sensitivity = 1.0;
  /** Поменять оси местами — на случай, если разворот по ориентации не угадал. */
  swapAxes = false;
  invertX = false;
  invertY = false;
  /** Скорость указателя (канал дельт): прицел, перо, руль, ракетка. */
  pointerSpeed = 1.0;
  /** Отдельная инверсия вертикали указателя: «самолётная» инверсия наклона
   *  и направление прицела — разные вкусы, одной галочкой их не покрыть. */
  invertPointerY = false;
  haptics = true;
  /** Сила вибрации [0;100], 50 — прежняя сила. */
  vibrateStrength = 50;
  /**
   * Сглаживание [0;1]. 0 — перо передаётся как есть (резко, но с дрожью),
   * 1 — движение ощутимо «догоняет» руку. Действует на оба канала.
   */
  private _smoothing = 0.3;
  get smoothing() { return this._smoothing; }
  set smoothing(v: number) {
    this._smoothing = clamp(v, 0, 1);
    const cutoff = 3.2 - this._smoothing * 2.7;
    this.fx.setMinCutoff(cutoff);
    this.fy.setMinCutoff(cutoff);
  }
  /** Остаток перемещения, который сглаживание ещё не отдало. */
  private carryX = 0;
  private carryY = 0;
  /** Когда экрана последний раз касались (мс) — меню на это время глохнет к перу. */
  private lastTouchAt = -1e9;
  /** Когда от пера последний раз пришло хоть что-то (движение, кнопка), мс. */
  private lastPenSignalAt = performance.now();
  /** Сколько секунд перо молчит. В браузере — всегда 0.
   *  Цифровое перо без BLE не «молчит»: у него просто нет этого канала. */
  penSilentFor(): number {
    if (this.state.source !== 'native') return 0;
    if (this.state.button || !this.everConnected) return 0;
    return (performance.now() - this.lastPenSignalAt) / 1000;
  }
  /** Считать перо «живым» с этого момента (после паузы, отсчёта). */
  penPing() { this.lastPenSignalAt = performance.now(); }

  /**
   * Нативная часть пересобрала связь со стилусом (перо вынули или вложили,
   * вернулись в игру): убираем накопленные дельты и залипшие флаги, чтобы
   * управление продолжилось само, без перезапуска игры.
   */
  onNativePenReset() {
    this.pendingDX = 0;
    this.pendingDY = 0;
    this.carryX = 0;
    this.carryY = 0;
    this.navDX = 0;
    this.navDY = 0;
    this.pointerButton = false;
    this.pressLatch = false;
    this.pointerDown = false;
    this.uiPointerId = null;
    this.prevButton = false;
    this.fx.reset(0);
    this.fy.reset(0);
    this.clearPenProximity();
    this.surfaceInput.updateFromNative(null);
    this.state.button = false;
    this.state.hover = false;
    this.state.hoverDistance = 1;
    this.state.pressure = 0;
    this.state.penLost = false;
    this.penPing();
  }

  private listeners: Listener[] = [];
  private tapListeners: TapListener[] = [];
  private backListeners: BackListener[] = [];
  private prevButton = false;
  private buttonDownAt = 0;

  // Фолбэки
  private keySpace = false;
  private gyroBeta = 0;
  private gyroGamma = 0;
  private gyroActive = false;

  constructor(private canvas: HTMLCanvasElement) {
    try { this.hasAchievements = window.PlayGamesNative?.hasAchievements() === true; }
    catch { this.hasAchievements = false; }
    try { this.hasLeaderboards = window.PlayGamesNative?.hasLeaderboards?.() === true; }
    catch { this.hasLeaderboards = false; }
    window.__spen = {
      onEvent: (kind, held) => this.emit(kind, held),
      onNativeReady: (ok) => { this.state.nativeReady = ok; },
      onPenReset: () => this.onNativePenReset(),
      // Возвращаем 'exit' — тогда нативная часть закроет приложение.
      onBack: () => (this.back() ? 'handled' : 'exit'),
    };
    this.bindFallbacks();
  }

  onEvent(fn: Listener) { this.listeners.push(fn); }

  /**
   * Касание экрана. Нужно как запасной путь управления в меню: если наклон
   * по какой-то причине не работает, до настройки и диагностики всё равно
   * можно добраться пальцем.
   */
  onTap(fn: TapListener) { this.tapListeners.push(fn); }

  /**
   * Системная кнопка «назад». Последний подписавшийся получает событие
   * первым — это всегда активная сцена.
   */
  onBack(fn: BackListener) { this.backListeners.push(fn); }
  private emit(kind: EventKind, held: number) {
    for (const l of this.listeners) l(kind, held);
  }

  setSurfaceMode(mode: ArcadeMode): void {
    this.surfaceInput.setMode(mode);
    this.pendingDX = 0;
    this.pendingDY = 0;
    this.carryX = 0;
    this.carryY = 0;
    this.navDX = 0;
    this.navDY = 0;
    this.pointerButton = false;
    this.pressLatch = false;
    this.pointerDown = false;
    this.uiPointerId = null;
    this.skipHoverDelta = true;
  }

  onStroke(fn: StrokeListener): () => void {
    return this.surfaceInput.onStroke(fn);
  }

  /**
   * Текущее положение пера принимается за нейтраль.
   *
   * Смещение снимается РОВНО ОДИН РАЗ. Нативный мост обнуляет угол у себя,
   * поэтому вычитать здесь ещё и старое значение нельзя — иначе получится
   * постоянный сдвиг на величину этого значения.
   */
  calibrate() {
    if (window.SPenNative) {
      window.SPenNative.calibrate();
      this.biasX = 0;
      this.biasY = 0;
    } else {
      // PointerEvent отдаёт АБСОЛЮТНЫЙ угол стилуса, а перо в руке лежит
      // под 40-50° к экрану. Без вычитания нейтрали управление сразу
      // упирается в максимум.
      this.biasX = this.rawX;
      this.biasY = this.rawY;
    }
    this.fx.reset(0);
    this.fy.reset(0);
    this.carryX = 0;
    this.carryY = 0;
  }

  /** Сырые данные для экрана диагностики. */
  debug(): Record<string, unknown> {
    const out: Record<string, unknown> = {
      rawX: this.rawX, rawY: this.rawY,
      biasX: this.biasX, biasY: this.biasY,
      source: this.state.source,
    };
    if (window.SPenNative?.debugState) {
      try { Object.assign(out, JSON.parse(window.SPenNative.debugState())); } catch { /* нет моста */ }
    }
    return out;
  }

  /**
   * Вибрация. strength 0..1 — плотность толчка; без явного значения она
   * растёт с длительностью: короткий тик лёгкий, взрыв тяжёлый.
   *
   * Сила вибрации из настроек (0..100, 50 — базовая) меняет ТОЛЬКО амплитуду:
   * длительность остаётся базовой, иначе на максимуме импульсы растягиваются,
   * накладываются друг на друга (автоочередь BIRD HUNT) и вибратор начинает
   * склеивать/дропать вызовы — «сильнее, но реже» и не в такт выстрелу.
   */
  vibrate(ms: number, strength?: number) {
    if (!this.haptics) return;
    const scale = clamp(this.vibrateStrength, 0, 100) / 50;
    if (scale <= 0) return;
    const base = strength ?? clamp(0.3 + ms / 140, 0.3, 1);
    const dur = Math.max(1, Math.round(ms));
    try {
      if (window.SPenNative?.vibrateScaled) window.SPenNative.vibrateScaled(dur, base, scale);
      else if (window.SPenNative) window.SPenNative.vibrate(dur, clamp(base * scale, 0, 1));
      else navigator.vibrate?.(dur);
    } catch { /* вибрация — не повод ронять кадр */ }
  }

  /** Открыть достижения Google Play Игр. false — открыть не удалось. */
  showAchievements(): boolean {
    if (!this.hasAchievements) return false;
    try { return window.PlayGamesNative?.showAchievements() === true; } catch { return false; }
  }

  /** Открыть страницу игры в Google Play, чтобы поставить оценку. */
  requestReview() {
    this.openUrl(PLAY_STORE_URL);
  }

  /** Проверить обновления в RuStore. */
  checkUpdate() {
    try { window.RuStoreNative?.checkUpdate(); } catch { /* игнор */ }
  }

  get hasRuStore() { return !!window.RuStoreNative; }

  /**
   * Без нативного моста награда выдаётся сразу. В APK итог определяет мост,
   * а таймер лишь позволяет выйти с экрана при затянувшемся ожидании.
   */
  showRewarded(done: (rewarded: boolean) => void, onTimeout?: () => void) {
    const win = typeof window === 'undefined' ? undefined : window;
    const ads = win?.AdsNative;
    const bridge = win?.__spen;
    if (!ads || !bridge) { done(true); return; }
    const requestId = ++PenInput.nextAdRequestId;
    let visibleMs = 0;
    const intervalMs = 400;
    const finish = (ok: boolean, resultId: number) => {
      if (bridge.onAdResult !== finish || resultId !== requestId) return;
      clearInterval(timer);
      delete bridge.onAdResult;
      done(ok);
    };
    // Не списываем время, пока WebView скрыт полноэкранным роликом.
    const timer = setInterval(() => {
      if (bridge.onAdResult !== finish) { clearInterval(timer); return; }
      if (typeof document !== 'undefined' && document.hidden) return;
      visibleMs += intervalMs;
      if (visibleMs >= 6000) {
        clearInterval(timer);
        // Только нативный мост знает, был ли ролик показан и заработана ли награда.
        onTimeout?.();
      }
    }, intervalMs);
    bridge.onAdResult = finish;
    try { ads.showRewarded(requestId); } catch { finish(false, requestId); }
  }

  /** Открыть ссылку вне игры (в APK — системным браузером). */
  openUrl(url: string) {
    try {
      if (window.SPenNative?.openUrl) window.SPenNative.openUrl(url);
      else window.open(url, '_blank', 'noopener');
    } catch { /* не открылось — не страшно */ }
  }

  /** Системная «назад» / Escape. Вызывается и из нативной части, и с клавиатуры. */
  back(): boolean {
    for (let i = this.backListeners.length - 1; i >= 0; i--) {
      if (this.backListeners[i]()) return true;
    }
    return false;
  }

  private rawX = 0;
  private rawY = 0;

  /**
   * Относительное перемещение с прошлого кадра, в долях экрана
   * (1.0 — проход насквозь). Отдельный канал от наклона: наклон
   * самоцентрируется, а указателю это противопоказано.
   *
   * Всегда в ЭКРАННЫХ осях: +X вправо, +Y вниз. Нативный мост отдаёт
   * вертикаль «вверх = плюс», она переворачивается в sample() — в одном
   * месте, а не в каждой игре. Раньше игры сами вычитали dy, и с мышью
   * (у которой Y уже экранный) прицел ездил вверх ногами.
   */
  private pendingDX = 0;
  private pendingDY = 0;
  private prevHoverX = 0.5;
  private prevHoverY = 0.5;

  /**
   * Забрать накопленное перемещение и обнулить счётчик.
   *
   * Сцена обязана звать это ровно один раз за кадр. Шаг симуляции
   * фиксированный и за кадр может прокрутиться несколько раз — если
   * применять дельту на каждом шаге, прицел уедет кратно числу шагов.
   */
  consumeDelta(): { dx: number; dy: number } {
    const d = this.deltaOut;
    let dx = this.pendingDX, dy = this.pendingDY;
    this.pendingDX = 0;
    this.pendingDY = 0;
    if (this.swapAxes) { const t = dx; dx = dy; dy = t; }
    if (this.invertX) dx = -dx;
    if (this.invertPointerY) dy = -dy;
    // Сглаживание: отдаём за шаг только часть накопленного, остаток — в
    // следующие. Сумма перемещения сохраняется, дрожь размазывается.
    const keep = this._smoothing * 0.78;
    this.carryX += dx * this.pointerSpeed;
    this.carryY += dy * this.pointerSpeed;
    d.dx = this.carryX * (1 - keep);
    d.dy = this.carryY * (1 - keep);
    this.carryX -= d.dx;
    this.carryY -= d.dy;
    return d;
  }
  /**
   * Перемещение для навигации по меню. То же, что consumeDelta, но без
   * движения мыши/пальца над экраном: в меню ими пользуются как обычным
   * курсором и свайпом, а не как «пером в воздухе».
   */
  consumeNav(): { dx: number; dy: number } {
    const d = this.navOut;
    d.dx = this.navDX * this.pointerSpeed;
    d.dy = this.navDY * this.pointerSpeed;
    // Перо поднесли к экрану (появился экранный указатель) или экрана только
    // что касались — человек целится в кнопку, а не листает пером в воздухе.
    const hovering = this.state.source === 'native' && this.state.hover;
    if (hovering || performance.now() - this.lastTouchAt < 2000) { d.dx = 0; d.dy = 0; }
    this.navDX = 0;
    this.navDY = 0;
    return d;
  }
  private navDX = 0;
  private navDY = 0;
  private navOut = { dx: 0, dy: 0 };

  private pointerListeners: PointerListener[] = [];
  /** Сырые события указателя — для свайпов и ползунков в меню. */
  onPointer(fn: PointerListener) { this.pointerListeners.push(fn); }
  private pointerDown = false;
  private uiPointerId: number | null = null;

  /** Один объект на все вызовы: consumeDelta зовётся каждый шаг симуляции. */
  private deltaOut = { dx: 0, dy: 0 };

  /** Дёргается один раз за кадр из GameLoop до update() сцены. */
  sample(dt: number) {
    const s = this.state;
    let rx = 0, ry = 0, btn = false;

    const native = window.SPenNative;
    let nativeOk = false;
    if (native) {
      try {
        const j = JSON.parse(native.pollState()) as NativePollPayload;
        // Вертикаль наклона у моста обратная экранной (как и у дельт):
        // без разворота шарик и самолёт на устройстве шли «вверх ногами».
        rx = typeof j.tiltX === 'number' && Number.isFinite(j.tiltX) ? j.tiltX : 0;
        ry = typeof j.tiltY === 'number' && Number.isFinite(j.tiltY) ? -j.tiltY : 0;
        btn = !!j.button;
        const dx = typeof j.dx === 'number' && Number.isFinite(j.dx) ? j.dx : 0;
        const dy = typeof j.dy === 'number' && Number.isFinite(j.dy) ? j.dy : 0;
        if (dx !== 0 || dy !== 0 || btn || btn !== this.prevButton || j.hover) this.lastPenSignalAt = performance.now();
        if (typeof j.connected === 'boolean') {
          if (j.connected) this.everConnected = true;
          s.penLost = this.everConnected && !j.connected;
        }
        if (this.surfaceInput.currentMode === 'air') {
          this.navDX += dx;
          this.navDY -= dy;
          this.pendingDX += dx;
          // Мост считает вертикаль «вверх = плюс», экран — наоборот.
          this.pendingDY -= dy;
        }
        s.hover = !!j.hover;
        if (typeof j.hx === 'number' && Number.isFinite(j.hx)) s.hoverX = clamp(j.hx, 0, 1);
        if (typeof j.hy === 'number' && Number.isFinite(j.hy)) s.hoverY = clamp(j.hy, 0, 1);
        if (typeof j.hdist === 'number' && Number.isFinite(j.hdist)) s.hoverDistance = clamp(j.hdist, 0, 1);
        if (typeof j.pressure === 'number' && Number.isFinite(j.pressure)) s.pressure = clamp(j.pressure, 0, 1);
        this.surfaceInput.updateFromNative(j);
        this.updateNativeProximity(j);
        s.source = 'native';
        s.nativeReady = true;
        nativeOk = true;
      } catch { /* мост отвалился — падаем на фолбэк ниже */ }
    }
    if (!nativeOk) {
      this.surfaceInput.updateFromNative(null);
      this.updateNativeProximity(null);
      if (this.pointerTiltFresh) {
        rx = this.pointerTiltX; ry = this.pointerTiltY;
        s.source = 'pointer';
      } else if (this.gyroActive) {
        // gamma — крен телефона, beta — тангаж. 30° = полное отклонение.
        rx = clamp(this.gyroGamma / 30, -1, 1);
        ry = clamp((this.gyroBeta - 45) / 30, -1, 1);
        s.source = 'gyro';
      } else {
        rx = this.mouseX; ry = this.mouseY;
        s.source = 'mouse';
      }
      // Защёлка: нажатие и отпускание внутри одного кадра (быстрый клик)
      // иначе не попало бы ни в один опрос и потерялось.
      const isAir = this.surfaceInput.currentMode === 'air';
      btn = isAir ? (this.pointerButton || this.keySpace || this.pressLatch) : false;
      this.pressLatch = false;
      if (isAir) {
        // Для мыши и стилуса на экране перемещение курсора и есть дельта.
        // Палец ставят в новое место — этот скачок перемещением не считается,
        // иначе прицел телепортируется; дальше палец работает как тачпад.
        if (this.skipHoverDelta) this.skipHoverDelta = false;
        else {
          this.pendingDX += s.hoverX - this.prevHoverX;
          this.pendingDY += s.hoverY - this.prevHoverY;
        }
        // Стрелки/WASD — запасной указатель для десктопа.
        this.pendingDX += this.keyX * 0.7 * dt;
        this.pendingDY += this.keyY * 0.7 * dt;
        this.navDX += this.keyX * 0.35 * dt;
        this.navDY += this.keyY * 0.35 * dt;
      }
    }
    if (this.surfaceInput.currentMode !== 'air') {
      this.pendingDX = 0;
      this.pendingDY = 0;
      this.carryX = 0;
      this.carryY = 0;
      this.navDX = 0;
      this.navDY = 0;
    }
    this.prevHoverX = s.hoverX;
    this.prevHoverY = s.hoverY;

    this.rawX = rx;
    this.rawY = ry;

    // Порядок важен: сначала убираем смещение калибровки, потом фильтруем,
    // потом мёртвая зона, потом экспонента. Любая другая очередь даёт либо
    // рывок на выходе из дедзоны, либо неустранимый дрейф.
    // Клавиши складываются уже после нейтрали: это «цифровой» наклон.
    const kx = nativeOk ? 0 : this.keyX, ky = nativeOk ? 0 : this.keyY;
    const cx = this.fx.filter(clamp(rx - this.biasX + kx, -1, 1), dt);
    const cy = this.fy.filter(clamp(ry - this.biasY + ky, -1, 1), dt);

    let sx = this.shape(cx);
    let sy = this.shape(cy);
    if (this.swapAxes) { const t = sx; sx = sy; sy = t; }
    if (this.invertX) sx = -sx;
    if (this.invertY) sy = -sy;
    s.tiltX = sx;
    s.tiltY = sy;
    s.magnitude = clamp(Math.hypot(s.tiltX, s.tiltY), 0, 1);
    s.angle = Math.atan2(s.tiltY, s.tiltX);
    s.button = btn;

    if (btn && !this.prevButton) {
      this.buttonDownAt = performance.now();
      if (!nativeOk) this.emit('button_down', 0);
    }
    if (!btn && this.prevButton && !nativeOk) {
      const held = performance.now() - this.buttonDownAt;
      this.emit(held >= 420 ? 'button_long' : 'button_tap', held);
    }
    this.prevButton = btn;

    this.pointerTiltFresh = false;
  }

  /** Дедзона + экспоненциальный отклик, без разрыва производной на границе. */
  private shape(v: number) {
    const a = Math.abs(v);
    if (a <= this.deadzone) return 0;
    const t = (a - this.deadzone) / (1 - this.deadzone);
    return Math.sign(v) * clamp(Math.pow(t, this.expo) * this.sensitivity, 0, 1);
  }

  // ---------------- фолбэки для браузера ----------------
  private mouseX = 0; private mouseY = 0;
  private pointerButton = false;
  private pointerTiltX = 0; private pointerTiltY = 0;
  private pointerTiltFresh = false;

  private skipHoverDelta = false;
  private pressLatch = false;
  private keyX = 0; private keyY = 0;
  private keys = new Set<string>();
  private gyroBound = false;

  private bindFallbacks() {
    const c = this.canvas;

    const forgetPen = (e: PointerEvent) => {
      if (e.pointerType === 'pen' && e.pointerId === this.domPenId) this.clearPenProximity();
    };
    const trackPen = (e: PointerEvent, r: DOMRect) => {
      if (e.pointerType !== 'pen' || !this.proximityActive) return;
      // Захваченный указатель присылает события и за пределами canvas.
      if (e.clientX >= r.left && e.clientX < r.left + r.width &&
          e.clientY >= r.top && e.clientY < r.top + r.height) {
        if (e.type !== 'pointerup') this.domPenId = e.pointerId;
      } else {
        forgetPen(e);
      }
    };
    c.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'pen') trackPen(e, c.getBoundingClientRect());
    }, { passive: true });

    const normalizeEvent = (e: PointerEvent, trackProximity = true) => {
      const r = c.getBoundingClientRect();
      if (trackProximity) trackPen(e, r);
      const x = r.width > 0 ? clamp((e.clientX - r.left) / r.width, 0, 1) : this.state.hoverX;
      const y = r.height > 0 ? clamp((e.clientY - r.top) / r.height, 0, 1) : this.state.hoverY;
      const pressure = Number.isFinite(e.pressure) ? clamp(e.pressure, 0, 1) : 0;
      return { x, y, pressure };
    };

    const track = (e: PointerEvent, x: number, y: number, pressure: number) => {
      this.state.hover = e.pointerType !== 'touch';
      this.state.hoverX = x;
      this.state.hoverY = y;
      this.state.pressure = pressure;

      if (e.pointerType === 'pen' && (e.tiltX !== 0 || e.tiltY !== 0)) {
        // Спецификация: tiltX/tiltY в градусах, [-90;90].
        this.pointerTiltX = clamp(e.tiltX / 35, -1, 1);
        this.pointerTiltY = clamp(e.tiltY / 35, -1, 1);
        this.pointerTiltFresh = true;
      } else {
        this.mouseX = x * 2 - 1;
        this.mouseY = y * 2 - 1;
      }
    };

    const admitTipDown = (e: PointerEvent, x: number, y: number): boolean => {
      const allowUi = e.isPrimary !== false && !this.surfaceInput.hasActivePointer;
      if (allowUi && this.uiPointerId === null) {
        this.uiPointerId = e.pointerId;
        this.pointerDown = true;
        for (const l of this.pointerListeners) l('down', x, y);
      }
      let consumed = false;
      if (allowUi) {
        // Первый, кто принял тап, забирает его целиком. Иначе «В МЕНЮ» в игре
        // переключало сцену, и тем же тапом меню уже запускало карточку.
        for (const l of this.tapListeners) {
          if (l(x, y) === true) { consumed = true; break; }
        }
      }
      return consumed;
    };

    const captureIfActive = (e: PointerEvent) => {
      if (
        this.surfaceInput.isActivePointer(e.pointerId) ||
        (this.surfaceInput.currentMode === 'air' && this.uiPointerId === e.pointerId)
      ) {
        try { c.setPointerCapture(e.pointerId); } catch { /* не критично */ }
      }
    };

    c.addEventListener('pointermove', (e) => {
      const { x, y, pressure } = normalizeEvent(e);
      track(e, x, y, pressure);
      const isPenOrMouse = e.pointerType === 'pen' || e.pointerType === 'mouse';
      const tipEngaging =
        this.surfaceInput.currentMode !== 'air' &&
        !this.surfaceInput.hasActivePointer &&
        !this.surfaceInput.isDisarmed(e.pointerId) &&
        isPenOrMouse &&
        e.isPrimary !== false &&
        (e.buttons & 1) !== 0;
      const consumed = tipEngaging ? admitTipDown(e, x, y) : false;
      this.surfaceInput.handlePointerMove(e, x, y, pressure, consumed);
      if (tipEngaging) captureIfActive(e);
      if (!tipEngaging && this.pointerDown && (this.uiPointerId === null || e.pointerId === this.uiPointerId)) {
        for (const l of this.pointerListeners) l('move', x, y);
      }
    }, { passive: true });

    c.addEventListener('pointerdown', (e) => {
      const { x, y, pressure } = normalizeEvent(e);
      this.lastTouchAt = performance.now();
      if (e.pointerType === 'touch') this.skipHoverDelta = true;
      track(e, x, y, pressure);
      const isPenOrMouse = e.pointerType === 'pen' || e.pointerType === 'mouse';
      const tipPressed = !isPenOrMouse || e.button === 0 || (e.buttons & 1) !== 0;
      const consumed = tipPressed ? admitTipDown(e, x, y) : false;
      this.surfaceInput.handlePointerDown(e, x, y, pressure, consumed);
      // Тап по элементу интерфейса кнопкой стилуса не считается.
      // В прямых режимах (hover/ink) экранное касание не синтезирует кнопку пера.
      if (tipPressed && e.isPrimary !== false && !this.surfaceInput.hasActivePointer && !consumed && this.surfaceInput.currentMode === 'air') {
        this.pointerButton = true;
        this.pressLatch = true;
      }
      captureIfActive(e);
    });

    const endUiPointer = (e: PointerEvent, kind: 'up' | 'cancel', x: number, y: number) => {
      if (this.uiPointerId !== null && e.pointerId !== this.uiPointerId) return;
      this.pointerButton = false;
      if (kind === 'cancel') {
        this.pressLatch = false;
        if (!this.keySpace) this.prevButton = false;
      }
      if (this.pointerDown) {
        this.pointerDown = false;
        this.uiPointerId = null;
        for (const l of this.pointerListeners) l(kind, x, y);
      }
    };

    c.addEventListener('pointerup', (e) => {
      const { x, y, pressure } = normalizeEvent(e);
      if (e.pointerType !== 'touch') track(e, x, y, pressure);
      this.surfaceInput.handlePointerUp(e, x, y, pressure);
      endUiPointer(e, 'up', x, y);
    });
    c.addEventListener('pointercancel', (e) => {
      forgetPen(e);
      const { x, y } = normalizeEvent(e, false);
      this.surfaceInput.handlePointerCancel(e, x, y);
      endUiPointer(e, 'cancel', x, y);
    });
    c.addEventListener('lostpointercapture', (e) => {
      this.surfaceInput.handleLostPointerCapture(e);
      if (this.uiPointerId === e.pointerId) {
        forgetPen(e);
        endUiPointer(e, 'cancel', this.state.hoverX, this.state.hoverY);
      }
    });
    c.addEventListener('pointerleave', (e) => {
      forgetPen(e);
      this.state.hover = false;
      this.surfaceInput.handlePointerLeave(e);
    });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    const BUTTON_KEYS = ['Space', 'Enter'];
    const AXIS: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
      KeyA: [-1, 0], KeyD: [1, 0], KeyW: [0, -1], KeyS: [0, 1],
    };
    const recalc = () => {
      let x = 0, y = 0;
      for (const k of this.keys) { const a = AXIS[k]; if (a) { x += a[0]; y += a[1]; } }
      this.keyX = clamp(x, -1, 1);
      this.keyY = clamp(y, -1, 1);
      this.keySpace = BUTTON_KEYS.some(k => this.keys.has(k));
    };
    addEventListener('keydown', (e) => {
      if (e.code === 'Escape' || e.code === 'Backspace') {
        e.preventDefault();
        if (!e.repeat) this.back();
        return;
      }
      if (AXIS[e.code] || BUTTON_KEYS.includes(e.code)) {
        e.preventDefault();
        if (!e.repeat && BUTTON_KEYS.includes(e.code)) this.pressLatch = true;
        this.keys.add(e.code);
        recalc();
      }
    });
    addEventListener('keyup', (e) => { this.keys.delete(e.code); recalc(); });
    const cancelAll = () => {
      this.clearPenProximity();
      this.keys.clear();
      recalc();
      this.pointerButton = false;
      this.pressLatch = false;
      this.prevButton = false;
      this.surfaceInput.cancelAll();
      if (this.pointerDown) {
        this.pointerDown = false;
        this.uiPointerId = null;
        for (const l of this.pointerListeners) l('cancel', this.state.hoverX, this.state.hoverY);
      }
    };
    addEventListener('blur', () => {
      this.windowBlurred = true;
      cancelAll();
    });
    addEventListener('focus', () => { this.windowBlurred = false; });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) cancelAll();
    });
  }

  /** Вызывать по кнопке "Играть" — iOS требует жест пользователя. */
  async enableGyro(): Promise<boolean> {
    if (typeof DeviceOrientationEvent === 'undefined') return false;
    const anyDO = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
    if (typeof anyDO?.requestPermission === 'function') {
      try { if ((await anyDO.requestPermission()) !== 'granted') return false; } catch { return false; }
    }
    if (!this.gyroBound) {
      this.gyroBound = true;
      addEventListener('deviceorientation', (e) => {
        if (e.beta == null || e.gamma == null) return;
        this.gyroBeta = e.beta;
        this.gyroGamma = e.gamma;
        this.gyroActive = true;
      }, { passive: true });
    }
    return true;
  }
}
