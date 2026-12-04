import { clamp } from '../core/math';

export type ArcadeMode = 'air' | 'hover' | 'ink';
export type SurfacePhase = 'away' | 'hover' | 'contact';

export interface SurfaceState {
  phase: SurfacePhase;
  x: number;
  y: number;
  pressure: number;
  distance: number;
}

export type StrokeKind = 'down' | 'move' | 'up' | 'cancel';
export type StrokeListener = (kind: StrokeKind, x: number, y: number, pressure: number) => void;

export interface NativeSurfacePayload {
  hover?: boolean;
  contact?: boolean;
  hx?: number;
  hy?: number;
  hdist?: number;
  pressure?: number;
  seq?: number;
}
export class SurfaceInput {
  readonly state: SurfaceState = {
    phase: 'away',
    x: 0.5,
    y: 0.5,
    pressure: 0,
    distance: 1,
  };

  private mode: ArcadeMode = 'air';
  private strokeListeners: StrokeListener[] = [];

  private activePointerId: number | null = null;
  private strokeActive = false;
  private disarmedPointerId: number | null = null;
  private hoverPointerId: number | null = null;

  private domHoverActive = false;
  private domHoverX = 0.5;
  private domHoverY = 0.5;
  private domHoverDistance = 0.5;

  private domContactX = 0.5;
  private domContactY = 0.5;
  private domContactPressure = 0;

  private nativeHoverActive = false;
  private nativeContactActive = false;
  private nativeX = 0.5;
  private nativeY = 0.5;
  private nativePressure = 0;
  private nativeDistance = 1;
  private nativeInvalidated = false;
  private lastNativeSeq: number | null = null;

  get hasActivePointer(): boolean {
    return this.activePointerId !== null;
  }

  get currentMode(): ArcadeMode {
    return this.mode;
  }

  isActivePointer(pointerId: number): boolean {
    return this.activePointerId === pointerId;
  }

  isDisarmed(pointerId: number): boolean {
    return this.disarmedPointerId === pointerId;
  }

  onStroke(fn: StrokeListener): () => void {
    this.strokeListeners.push(fn);
    return () => {
      const idx = this.strokeListeners.indexOf(fn);
      if (idx >= 0) this.strokeListeners.splice(idx, 1);
    };
  }

  setMode(mode: ArcadeMode): void {
    this.cancelActive(true);
    this.domHoverActive = false;
    this.hoverPointerId = null;
    this.mode = mode;
    this.recomputeState();
  }

  cancelAll(): void {
    this.cancelActive(true);
    this.domHoverActive = false;
    this.nativeHoverActive = false;
    this.nativeContactActive = false;
    this.nativeInvalidated = true;
    this.recomputeState();
  }

  private cancelActive(disarm: boolean): void {
    if (this.activePointerId !== null) {
      if (disarm) this.disarmedPointerId = this.activePointerId;
      this.activePointerId = null;
    }
    if (this.strokeActive) {
      this.strokeActive = false;
      this.emitStroke('cancel', this.domContactX, this.domContactY, 0);
    }
  }

  updateFromNative(payload: NativeSurfacePayload | null): void {
    if (!payload) {
      this.nativeHoverActive = false;
      this.nativeContactActive = false;
      this.nativeInvalidated = false;
      this.lastNativeSeq = null;
      this.recomputeState();
      return;
    }

    const incomingSeq = typeof payload.seq === 'number' && Number.isFinite(payload.seq) ? payload.seq : null;
    if (this.nativeInvalidated) {
      if (incomingSeq !== null && incomingSeq !== this.lastNativeSeq) {
        this.nativeInvalidated = false;
      } else if (!payload.hover && !payload.contact) {
        this.nativeInvalidated = false;
      } else {
        this.nativeHoverActive = false;
        this.nativeContactActive = false;
        this.recomputeState();
        return;
      }
    }
    if (incomingSeq !== null) this.lastNativeSeq = incomingSeq;

    // Old native payloads omit `contact`; never treat `hover` alone as contact.
    const hasContact = typeof payload.contact === 'boolean' ? payload.contact : false;
    const hasHover = !!payload.hover;

    this.nativeContactActive = hasContact;
    this.nativeHoverActive = !hasContact && hasHover;

    if (typeof payload.hx === 'number' && Number.isFinite(payload.hx)) {
      this.nativeX = clamp(payload.hx, 0, 1);
    }
    if (typeof payload.hy === 'number' && Number.isFinite(payload.hy)) {
      this.nativeY = clamp(payload.hy, 0, 1);
    }
    if (typeof payload.pressure === 'number' && Number.isFinite(payload.pressure)) {
      this.nativePressure = clamp(payload.pressure, 0, 1);
    }
    if (typeof payload.hdist === 'number' && Number.isFinite(payload.hdist)) {
      this.nativeDistance = clamp(payload.hdist, 0, 1);
    }

    this.recomputeState();
  }

  handlePointerDown(e: PointerEvent, x: number, y: number, pressure: number, consumed: boolean): void {
    if (this.disarmedPointerId === e.pointerId) {
      this.disarmedPointerId = null;
    }

    if (this.mode === 'air') return;

    if (consumed) {
      this.disarmedPointerId = e.pointerId;
      return;
    }

    // Touch navigates UI via onTap, never plays direct modes or overwrites pen.
    if (e.pointerType !== 'pen' && e.pointerType !== 'mouse') return;
    if (e.isPrimary === false) return;
    if (this.activePointerId !== null) return;

    // Tip / primary button only; ignore barrel/secondary-only presses.
    const hasTip = e.button === 0 || (e.buttons & 1) !== 0;
    if (!hasTip) return;

    this.beginContact(e.pointerId, x, y, pressure);
  }

  private beginContact(pointerId: number, x: number, y: number, pressure: number): void {
    this.activePointerId = pointerId;
    this.domContactX = x;
    this.domContactY = y;
    this.domContactPressure = pressure;
    this.domHoverActive = false;

    if (this.mode === 'ink') {
      this.strokeActive = true;
      this.emitStroke('down', x, y, pressure);
    }
    this.recomputeState();
  }

  private finishContact(pointerType: string, pointerId: number, x: number, y: number, pressure: number): void {
    this.domContactX = x;
    this.domContactY = y;
    this.domContactPressure = pressure;
    this.activePointerId = null;

    if (this.strokeActive) {
      this.strokeActive = false;
      this.emitStroke('up', x, y, pressure);
    }

    if ((pointerType === 'pen' || pointerType === 'mouse') && this.mode !== 'air') {
      this.hoverPointerId = pointerId;
      this.domHoverActive = true;
      this.domHoverX = x;
      this.domHoverY = y;
      this.domHoverDistance = 0.5;
    }
    this.recomputeState();
  }

  handlePointerMove(e: PointerEvent, x: number, y: number, pressure: number, consumed = false): void {
    if (this.mode === 'air') return;
    if (e.pointerId === this.disarmedPointerId) return;

    const tipDown = (e.buttons & 1) !== 0;

    if (this.activePointerId !== null) {
      if (e.pointerId !== this.activePointerId) return;
      if (!tipDown) {
        this.finishContact(e.pointerType, e.pointerId, x, y, pressure);
        return;
      }
      this.domContactX = x;
      this.domContactY = y;
      this.domContactPressure = pressure;
      if (this.mode === 'ink' && this.strokeActive) {
        this.emitStroke('move', x, y, pressure);
      }
      this.recomputeState();
      return;
    }

    // Unpressed pen or primary mouse drives hover; tip engagement while barrel held starts contact.
    if (e.pointerType !== 'pen' && e.pointerType !== 'mouse') return;
    if (e.isPrimary === false) return;
    if (tipDown) {
      if (consumed) {
        this.disarmedPointerId = e.pointerId;
        return;
      }
      this.beginContact(e.pointerId, x, y, pressure);
      return;
    }
    this.hoverPointerId = e.pointerId;
    this.domHoverActive = true;
    this.domHoverX = x;
    this.domHoverY = y;
    this.domHoverDistance = 0.5;
    this.recomputeState();
  }

  handlePointerUp(e: PointerEvent, x: number, y: number, pressure: number): void {
    if (this.disarmedPointerId === e.pointerId) {
      this.disarmedPointerId = null;
      return;
    }

    if (e.pointerId !== this.activePointerId) return;
    // Release only when tip lifts (button===0 or tip bit cleared); barrel-only release keeps contact.
    if (e.button !== 0 && (e.buttons & 1) !== 0) return;

    this.finishContact(e.pointerType, e.pointerId, x, y, pressure);
  }

  handlePointerCancel(e: PointerEvent, x: number, y: number): void {
    if (this.disarmedPointerId === e.pointerId) {
      this.disarmedPointerId = null;
    }

    if (e.pointerId === this.hoverPointerId) {
      this.domHoverActive = false;
      this.hoverPointerId = null;
    }

    if (e.pointerId !== this.activePointerId) {
      this.recomputeState();
      return;
    }

    this.domContactX = x;
    this.domContactY = y;
    this.activePointerId = null;

    if (this.strokeActive) {
      this.strokeActive = false;
      this.emitStroke('cancel', x, y, 0);
    }
    this.recomputeState();
  }

  handleLostPointerCapture(e: PointerEvent): void {
    if (this.disarmedPointerId === e.pointerId) {
      this.disarmedPointerId = null;
    }
    if (e.pointerId !== this.activePointerId) return;

    this.activePointerId = null;
    if (this.strokeActive) {
      this.strokeActive = false;
      this.emitStroke('cancel', this.domContactX, this.domContactY, 0);
    }
    this.recomputeState();
  }

  handlePointerLeave(e: PointerEvent): void {
    if (e.pointerId === this.disarmedPointerId && this.activePointerId === null && (e.buttons & 1) === 0) {
      this.disarmedPointerId = null;
    }
    if (e.pointerId === this.activePointerId) {
      this.cancelActive(true);
    }
    if (this.activePointerId === null && (this.hoverPointerId === null || e.pointerId === this.hoverPointerId)) {
      this.domHoverActive = false;
      this.hoverPointerId = null;
      this.recomputeState();
    }
  }

  private emitStroke(kind: StrokeKind, x: number, y: number, pressure: number): void {
    if (this.strokeListeners.length === 0) return;
    const listeners = this.strokeListeners.slice();
    for (let i = 0; i < listeners.length; i++) {
      listeners[i](kind, x, y, pressure);
    }
  }

  private recomputeState(): void {
    const s = this.state;
    if (this.mode === 'air') {
      s.phase = 'away';
      s.pressure = 0;
      s.distance = 1;
      return;
    }

    if (this.activePointerId !== null) {
      s.phase = 'contact';
      s.x = this.domContactX;
      s.y = this.domContactY;
      s.pressure = this.domContactPressure;
      s.distance = 0;
      return;
    }

    if (this.nativeContactActive) {
      s.phase = 'contact';
      s.x = this.nativeX;
      s.y = this.nativeY;
      s.pressure = this.nativePressure;
      s.distance = 0;
      return;
    }

    if (this.nativeHoverActive) {
      s.phase = 'hover';
      s.x = this.nativeX;
      s.y = this.nativeY;
      s.pressure = 0;
      s.distance = this.nativeDistance;
      return;
    }

    if (this.domHoverActive) {
      s.phase = 'hover';
      s.x = this.domHoverX;
      s.y = this.domHoverY;
      s.pressure = 0;
      s.distance = this.domHoverDistance;
      return;
    }

    s.phase = 'away';
    s.pressure = 0;
    s.distance = 1;
  }
}
