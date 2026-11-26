import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(__dirname, '..');

let vite;
let PenInput;

function createMockCanvas(rect = { left: 100, top: 40, width: 400, height: 200 }) {
  const target = new EventTarget();
  const bounds = { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height };
  target.getBoundingClientRect = () => bounds;
  target.setPointerCapture = () => {};
  target.releasePointerCapture = () => {};
  return target;
}

function makePointerEvent(type, opts = {}) {
  const ev = new Event(type, { cancelable: true, bubbles: true });
  return Object.assign(ev, {
    pointerId: 1,
    pointerType: 'pen',
    isPrimary: true,
    clientX: 100,
    clientY: 40,
    pressure: 0,
    tiltX: 0,
    tiltY: 0,
    button: 0,
    buttons: type === 'pointerdown' ? 1 : 0,
    ...opts,
  });
}

function makeKeyEvent(type, code, opts = {}) {
  const ev = new Event(type, { cancelable: true });
  return Object.assign(ev, { code, repeat: false, ...opts });
}

function setupGlobals() {
  const keys = ['window', 'document', 'addEventListener', 'removeEventListener', 'dispatchEvent'];
  const saved = Object.fromEntries(
    keys.map((k) => [k, { has: Object.prototype.hasOwnProperty.call(globalThis, k), val: globalThis[k] }]),
  );

  const win = new EventTarget();
  const doc = new EventTarget();
  doc.hidden = false;

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.addEventListener = win.addEventListener.bind(win);
  globalThis.removeEventListener = win.removeEventListener.bind(win);
  globalThis.dispatchEvent = win.dispatchEvent.bind(win);

  return {
    win,
    doc,
    restore() {
      for (const k of keys) {
        if (saved[k].has) globalThis[k] = saved[k].val;
        else delete globalThis[k];
      }
    },
  };
}

describe('PenInput surface modes, hover/ink streams, and legacy compatibility', () => {
  let env;
  let canvas;
  let input;

  const dispatchPtr = (type, pointerType, x, y, extra = {}) =>
    canvas.dispatchEvent(makePointerEvent(type, { pointerType, clientX: x, clientY: y, ...extra }));
  const pen = (type, x, y, extra) => dispatchPtr(type, 'pen', x, y, extra);
  const mouse = (type, x, y, extra) => dispatchPtr(type, 'mouse', x, y, extra);
  const touch = (type, x, y, extra) => dispatchPtr(type, 'touch', x, y, extra);
  const key = (type, code, extra) => env.win.dispatchEvent(makeKeyEvent(type, code, extra));

  before(async () => {
    vite = await createServer({
      root: webRoot,
      configFile: false,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom',
      optimizeDeps: { noDiscovery: true },
      logLevel: 'silent',
    });
    ({ PenInput } = await vite.ssrLoadModule('/src/input/PenInput.ts'));
  });

  after(async () => {
    await vite?.close();
  });

  beforeEach(() => {
    env = setupGlobals();
    canvas = createMockCanvas();
    input = new PenInput(canvas);
  });

  afterEach(() => {
    env.restore();
  });

  it('native hover without BLE -> contact -> up/exit, pressure 0 and barrel button not magical', () => {
    let payload = {
      tiltX: 0, tiltY: 0, dx: 0, dy: 0,
      button: false, connected: false,
      hover: true, contact: false,
      hx: 0.25, hy: 0.75, hdist: 0.4, pressure: 0,
    };
    env.win.SPenNative = {
      pollState: () => JSON.stringify(payload),
      calibrate: () => {},
      vibrate: () => {},
    };

    input.setSurfaceMode('hover');
    input.sample(1 / 60);

    assert.equal(input.surface.phase, 'hover');
    assert.equal(input.surface.x, 0.25);
    assert.equal(input.surface.y, 0.75);
    assert.equal(input.surface.distance, 0.4);
    assert.equal(input.surface.pressure, 0);
    assert.equal(input.state.hover, true);

    // Side/barrel button during hover must not fabricate contact
    payload = { ...payload, button: true, contact: false };
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'hover');

    // Actual contact with pressure 0 and button false must enter contact
    payload = { ...payload, hover: true, contact: true, hx: 0.35, hy: 0.65, hdist: 0, pressure: 0, button: false };
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'contact');
    assert.equal(input.surface.x, 0.35);
    assert.equal(input.surface.y, 0.65);
    assert.equal(input.surface.pressure, 0);

    // Lift back to hover, then exit hover zone
    payload = { ...payload, hover: true, contact: false, hx: 0.4, hy: 0.6, hdist: 0.2, pressure: 0 };
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'hover');
    assert.equal(input.surface.x, 0.4);
    assert.equal(input.surface.y, 0.6);

    payload = { ...payload, hover: false, contact: false, hdist: 1, pressure: 0 };
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'away');
  });

  it('DOM pen hover at canvas offset vs down, fast move, up, leave, and barrel button', () => {
    input.setSurfaceMode('ink');
    const strokes = [];
    const unsub = input.onStroke((kind, x, y, pressure) => strokes.push({ kind, x, y, pressure }));

    // Hover at (100+100, 40+50) => normalized (0.25, 0.25)
    pen('pointermove', 200, 90, { pointerId: 7, buttons: 0 });
    assert.equal(input.surface.phase, 'hover');
    assert.equal(input.surface.x, 0.25);
    assert.equal(input.surface.y, 0.25);
    assert.equal(strokes.length, 0);

    // Barrel button while hovering (buttons 2 / 32) or non-tip pointerdown must not start ink
    pen('pointermove', 200, 90, { pointerId: 7, buttons: 2 });
    pen('pointermove', 200, 90, { pointerId: 7, buttons: 32 });
    pen('pointerdown', 200, 90, { pointerId: 7, button: 2, buttons: 2 });
    assert.equal(input.surface.phase, 'hover');
    assert.equal(strokes.length, 0);

    // Tip contact down even with pressure 0
    pen('pointerdown', 200, 90, { pointerId: 7, pressure: 0, buttons: 1 });
    assert.equal(input.surface.phase, 'contact');
    assert.deepEqual(strokes, [{ kind: 'down', x: 0.25, y: 0.25, pressure: 0 }]);

    // Fast moves across canvas
    pen('pointermove', 300, 140, { pointerId: 7, pressure: 0.5, buttons: 1 });
    pen('pointermove', 460, 220, { pointerId: 7, pressure: 0.85, buttons: 1 });
    assert.equal(input.surface.phase, 'contact');
    assert.equal(input.surface.x, 0.9);
    assert.equal(input.surface.y, 0.9);
    assert.deepEqual(strokes.slice(1), [
      { kind: 'move', x: 0.5, y: 0.5, pressure: 0.5 },
      { kind: 'move', x: 0.9, y: 0.9, pressure: 0.85 },
    ]);

    // Up emits 'up'; leave returns to 'away'
    pen('pointerup', 460, 220, { pointerId: 7, pressure: 0, buttons: 0 });
    assert.notEqual(input.surface.phase, 'contact');
    assert.deepEqual(strokes[3], { kind: 'up', x: 0.9, y: 0.9, pressure: 0 });

    pen('pointerleave', 460, 220, { pointerId: 7 });
    assert.equal(input.surface.phase, 'away');

    // Unsubscribe stops further delivery
    unsub();
    pen('pointerdown', 200, 90, { pointerId: 8 });
    assert.equal(strokes.length, 4);
  });

  it('true pointercancel emits cancel and never emits up', () => {
    input.setSurfaceMode('ink');
    const kinds = [];
    input.onStroke((kind) => kinds.push(kind));

    pen('pointerdown', 200, 90, { pointerId: 3 });
    pen('pointermove', 240, 110, { pointerId: 3, buttons: 1 });
    pen('pointercancel', 240, 110, { pointerId: 3 });
    assert.deepEqual(kinds, ['down', 'move', 'cancel']);
    assert.equal(input.surface.phase, 'away');

    // Stray pointerup after cancel must not emit 'up'
    pen('pointerup', 240, 110, { pointerId: 3 });
    assert.deepEqual(kinds, ['down', 'move', 'cancel']);
  });

  it('primary mouse fallback works and finger/palm cannot hover or overwrite mixed pointers', () => {
    input.setSurfaceMode('ink');
    const strokes = [];
    input.onStroke((kind, x, y, pressure) => strokes.push({ kind, x, y, pressure }));

    // Finger/touch never fabricates hover or ink strokes
    touch('pointermove', 300, 140, { pointerId: 11 });
    assert.equal(input.surface.phase, 'away');
    touch('pointerdown', 300, 140, { pointerId: 11 });
    touch('pointerup', 300, 140, { pointerId: 11 });
    assert.equal(input.surface.phase, 'away');
    assert.equal(strokes.length, 0);

    // Primary mouse fallback works in ink mode
    mouse('pointermove', 200, 90, { pointerId: 1, buttons: 0 });
    assert.equal(input.surface.phase, 'hover');
    assert.equal(input.surface.x, 0.25);
    assert.equal(input.surface.y, 0.25);

    mouse('pointerdown', 200, 90, { pointerId: 1, buttons: 1 });
    assert.equal(input.surface.phase, 'contact');
    assert.deepEqual(strokes.map((s) => s.kind), ['down']);

    // Simultaneous touch/palm must not overwrite active stroke or surface coords
    touch('pointerdown', 480, 220, { pointerId: 99, isPrimary: false });
    touch('pointermove', 490, 230, { pointerId: 99, isPrimary: false, buttons: 1 });
    touch('pointerup', 490, 230, { pointerId: 99, isPrimary: false });

    assert.equal(input.surface.phase, 'contact');
    assert.equal(input.surface.x, 0.25);
    assert.equal(input.surface.y, 0.25);
    assert.equal(strokes.length, 1);

    mouse('pointerup', 220, 100, { pointerId: 1, buttons: 0 });
    assert.deepEqual(strokes.map((s) => s.kind), ['down', 'up']);
  });

  it('no duplicate legacy button action for direct stroke in ink/hover modes', () => {
    input.setSurfaceMode('ink');
    const legacyEvents = [];
    const strokes = [];
    input.onEvent((kind) => legacyEvents.push(kind));
    input.onStroke((kind) => strokes.push(kind));

    pen('pointerdown', 200, 90, { pointerId: 2 });
    input.sample(1 / 60);
    assert.equal(input.state.button, false);

    pen('pointerup', 220, 100, { pointerId: 2 });
    input.sample(1 / 60);

    assert.deepEqual(strokes, ['down', 'up']);
    assert.deepEqual(legacyEvents, []);
    assert.equal(input.state.button, false);
  });

  it('consumed UI click cannot begin a stroke', () => {
    input.setSurfaceMode('ink');
    let tapCount = 0;
    input.onTap(() => { tapCount++; return true; });
    const strokes = [];
    input.onStroke((kind) => strokes.push(kind));

    pen('pointerdown', 480, 50, { pointerId: 5 });
    pen('pointermove', 470, 60, { pointerId: 5, buttons: 1 });
    pen('pointerup', 470, 60, { pointerId: 5 });

    assert.equal(tapCount, 1);
    assert.deepEqual(strokes, []);
    assert.notEqual(input.surface.phase, 'contact');
  });

  it('mode switch, window blur, and document visibilitychange/hidden cancel active strokes', () => {
    const kinds = [];
    input.onStroke((kind) => kinds.push(kind));

    const startAndAssertCancel = (pointerId, triggerCancel) => {
      kinds.length = 0;
      input.setSurfaceMode('ink');
      pen('pointerdown', 200, 90, { pointerId });
      assert.equal(input.surface.phase, 'contact');

      triggerCancel();
      assert.deepEqual(kinds, ['down', 'cancel']);
      assert.equal(input.surface.phase, 'away');

      // Stray pointerup after cancel must not emit 'up'
      pen('pointerup', 200, 90, { pointerId });
      assert.deepEqual(kinds, ['down', 'cancel']);
    };

    startAndAssertCancel(12, () => input.setSurfaceMode('air'));
    startAndAssertCancel(13, () => env.win.dispatchEvent(new Event('blur')));
    startAndAssertCancel(14, () => {
      env.doc.hidden = true;
      env.doc.dispatchEvent(new Event('visibilitychange'));
      env.doc.hidden = false;
    });
  });

  it('air mode never fabricates hover/ink and keeps legacy click, Space, nav, and back usable', () => {
    input.setSurfaceMode('air');
    const strokes = [];
    const events = [];
    const taps = [];
    input.onStroke((kind) => strokes.push(kind));
    input.onEvent((kind) => events.push(kind));
    input.onTap((x, y) => { taps.push({ x, y }); return false; });
    input.onBack(() => true);

    pen('pointermove', 200, 90, { pointerId: 4 });
    assert.equal(input.surface.phase, 'away');

    pen('pointerdown', 200, 90, { pointerId: 4 });
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'away');
    assert.deepEqual(strokes, []);
    assert.equal(taps.length, 1);
    assert.equal(input.state.button, true);
    assert.deepEqual(events, ['button_down']);

    pen('pointerup', 200, 90, { pointerId: 4 });
    input.sample(1 / 60);
    assert.equal(input.state.button, false);
    assert.deepEqual(events, ['button_down', 'button_tap']);

    events.length = 0;
    key('keydown', 'Space');
    input.sample(1 / 60);
    assert.equal(input.state.button, true);
    assert.deepEqual(events, ['button_down']);

    key('keyup', 'Space');
    input.sample(1 / 60);
    assert.equal(input.state.button, false);
    assert.deepEqual(events, ['button_down', 'button_tap']);

    key('keydown', 'ArrowRight');
    input.sample(1 / 60);
    assert.ok(input.consumeDelta().dx > 0);
    key('keyup', 'ArrowRight');

    assert.equal(env.win.__spen.onBack(), 'handled');
  });

  it('pointercancel, lost capture, and blur emit UI cancel instead of up and suppress air tap', () => {
    const ptrKinds = [];
    const airEvents = [];
    input.onPointer((kind) => ptrKinds.push(kind));
    input.onEvent((kind) => airEvents.push(kind));
    input.setSurfaceMode('air');

    touch('pointerdown', 200, 90, { pointerId: 21 });
    input.sample(1 / 60);
    touch('pointercancel', 200, 90, { pointerId: 21 });
    input.sample(1 / 60);

    assert.deepEqual(ptrKinds, ['down', 'cancel']);
    assert.deepEqual(airEvents, ['button_down']);

    ptrKinds.length = 0;
    airEvents.length = 0;
    touch('pointerdown', 220, 100, { pointerId: 22 });
    input.sample(1 / 60);
    canvas.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 22, pointerType: 'touch' }));
    input.sample(1 / 60);

    assert.deepEqual(ptrKinds, ['down', 'cancel']);
    assert.deepEqual(airEvents, ['button_down']);
  });

  it('chorded barrel and tip button transitions track actual tip contact', () => {
    input.setSurfaceMode('ink');
    const kinds = [];
    input.onStroke((kind) => kinds.push(kind));

    // Tip down (buttons=1), barrel pressed (buttons=3), tip lifted while barrel stays held (buttons=2)
    pen('pointerdown', 200, 90, { pointerId: 30, button: 0, buttons: 1 });
    pen('pointermove', 240, 110, { pointerId: 30, buttons: 3 });
    pen('pointermove', 280, 130, { pointerId: 30, buttons: 2 });
    pen('pointerup', 320, 150, { pointerId: 30, button: 5, buttons: 0 });

    assert.deepEqual(kinds, ['down', 'move', 'up']);
    assert.equal(input.surface.phase, 'hover');
    assert.equal(input.surface.x, 0.45);

    // Barrel down first (buttons=2 -> ignored), then tip touches during move (buttons=3 -> starts down)
    kinds.length = 0;
    pen('pointerdown', 200, 90, { pointerId: 31, button: 5, buttons: 2 });
    assert.equal(kinds.length, 0);
    pen('pointermove', 220, 100, { pointerId: 31, buttons: 3 });
    pen('pointerup', 260, 120, { pointerId: 31, button: 0, buttons: 2 });
    assert.deepEqual(kinds, ['down', 'up']);
  });

  it('focus loss invalidates cached native hover until fresh seq arrives and blocks barrel-only UI tap', () => {
    let seq = 10;
    let nativeHover = true;
    env.win.SPenNative = {
      pollState: () => JSON.stringify({
        tiltX: 0, tiltY: 0, dx: 0, dy: 0,
        button: false, connected: false,
        hover: nativeHover, contact: false,
        hx: 0.4, hy: 0.6, hdist: 0.3, pressure: 0, seq,
      }),
      calibrate: () => {},
      vibrate: () => {},
    };

    input.setSurfaceMode('hover');
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'hover');

    env.win.dispatchEvent(new Event('blur'));
    assert.equal(input.surface.phase, 'away');

    // Same unchanged native seq must not re-arm hover after blur
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'away');

    // Fresh seq re-arms hover
    seq = 11;
    input.sample(1 / 60);
    assert.equal(input.surface.phase, 'hover');

    // Barrel-only or secondary pointer cannot fire UI onTap
    let tapped = 0;
    input.onTap(() => { tapped++; return true; });
    pen('pointerdown', 200, 90, { pointerId: 40, button: 5, buttons: 32 });
    mouse('pointerdown', 200, 90, { pointerId: 41, button: 2, buttons: 2 });
    assert.equal(tapped, 0);
  });

  it('blur disarms held stroke against trailing moves and barrel-first tip engage runs UI/capture', () => {
    input.setSurfaceMode('ink');
    const kinds = [];
    input.onStroke((kind) => kinds.push(kind));

    // Held stroke cancelled by blur must not restart on trailing pointermove
    pen('pointerdown', 200, 90, { pointerId: 50, button: 0, buttons: 1 });
    env.win.dispatchEvent(new Event('blur'));
    pen('pointermove', 260, 120, { pointerId: 50, buttons: 1 });
    pen('pointerup', 260, 120, { pointerId: 50, button: 0, buttons: 0 });
    assert.deepEqual(kinds, ['down', 'cancel']);

    // Barrel-first tip engage on UI button is consumed and never starts a stroke
    kinds.length = 0;
    let taps = 0;
    let consumeTap = true;
    input.onTap(() => {
      if (!consumeTap) return false;
      taps++;
      return true;
    });
    pen('pointerdown', 200, 90, { pointerId: 51, button: 5, buttons: 2 });
    pen('pointermove', 205, 92, { pointerId: 51, buttons: 3 });
    assert.equal(taps, 1);
    assert.equal(kinds.length, 0);

    // Barrel-first tip engage on playfield sets pointer capture and starts stroke cleanly
    consumeTap = false;
    const captured = [];
    canvas.setPointerCapture = (id) => captured.push(id);
    pen('pointerdown', 200, 90, { pointerId: 52, button: 5, buttons: 2 });
    pen('pointermove', 220, 100, { pointerId: 52, buttons: 3 });
    pen('pointerup', 240, 110, { pointerId: 52, button: 0, buttons: 2 });
    assert.deepEqual(captured, [52]);
    assert.deepEqual(kinds, ['down', 'up']);
  });
});
