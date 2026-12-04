import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { createServer } from 'vite';
import { createTestDevice, serverOptions } from './peer-fixture.mjs';

const airGames = ['sky', 'race', 'hunt', 'runes', 'maze', 'blocks', 'lander'];
const otherScenes = ['title', 'hub', 'shoal', 'echo', 'inlay', 'regatta', 'other'];
const warning = 'Отведи S Pen от экрана';
let vite, Engine, Renderer, PenInput, Shell;

before(async () => {
  vite = await createServer(serverOptions());
  ({ Engine } = await vite.ssrLoadModule('/src/core/Engine.ts'));
  ({ Renderer } = await vite.ssrLoadModule('/src/core/Renderer.ts'));
  ({ PenInput } = await vite.ssrLoadModule('/src/input/PenInput.ts'));
  ({ Shell } = await vite.ssrLoadModule('/src/core/Shell.ts'));
});
after(async () => { await vite?.close(); });

function setup(t, initialScene = 'sky') {
  const { win, doc, canvas, listen, storage } = createTestDevice();
  let nextFrame, updated = 0, suspended = 0;
  let time = performance.now();
  const restore = [];
  t.after(() => { for (const undo of restore.reverse()) undo(); });
  for (const [key, value] of Object.entries({
    window: win, document: doc, localStorage: storage, addEventListener: listen, devicePixelRatio: 1,
    performance: { now: () => time },
    requestAnimationFrame: cb => { nextFrame = cb; return 1; },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value, writable: true });
    restore.push(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const input = new PenInput(canvas);
  const r = new Renderer(canvas);
  const engine = new Engine(input, r, { music() {}, setMusicOn() {}, musicLevel() {}, beep() {}, tick() {} });
  for (const name of [...airGames, ...otherScenes]) {
    engine.register({
      name, enter() {}, update() { updated++; }, render(ctx) { ctx.r.clear('#10283a'); },
      suspend() { suspended++; },
    });
  }
  const text = [];
  r.ctx.fillText = label => text.push(label);
  engine.start(initialScene);
  return {
    win, doc, engine, input,
    native(payload) { win.SPenNative = { pollState: () => JSON.stringify(payload), calibrate() {} }; },
    brokenNative() { win.SPenNative = { pollState: () => '{' }; },
    pointer(type, pointerType = 'pen', props = {}) {
      canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
        pointerType, pointerId: 1, isPrimary: true, clientX: 240, clientY: 240,
        pressure: 0, tiltX: 0, tiltY: 0, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
        ...props,
      }));
    },
    frame(expected, why) {
      text.length = 0;
      time += 1000 / 60;
      nextFrame(time);
      assert.equal(text.filter(label => label === warning).length, expected ? 1 : 0, why);
      assert.equal(suspended, 0, 'proximity never pauses the scene');
    },
    updates: () => updated,
  };
}

it('does not pause for an idle digitizer-only pen or a held remote button', t => {
  const rig = setup(t, 'hub');
  const shell = new Shell('lander', () => {});
  rig.engine.register({
    name: 'lander', enter(ctx) { shell.begin(ctx, 0); },
    update(ctx, dt) { shell.update(ctx, dt); }, render() {},
  });
  rig.native({ connected: false });
  rig.engine.switchTo('lander');
  for (let i = 0; i < 240; i++) rig.frame(false);
  assert.equal(shell.phase, 'playing', 'a device without a remote pen is not a lost connection');

  rig.native({ connected: true, button: true });
  for (let i = 0; i < 240; i++) rig.frame(false);
  assert.equal(shell.phase, 'playing', 'holding the remote button is active control even without motion');

  rig.native({ connected: true, button: false });
  rig.frame(false);
  assert.equal(shell.phase, 'playing', 'releasing the remote button does not immediately pause');

  for (let i = 0; i < 240; i++) rig.frame(false);
  assert.equal(shell.phase, 'paused', 'ordinary solo inactivity still pauses');
  assert.equal(shell.penQuiet, true, 'ordinary solo inactivity sets penQuiet');
});

it('shows the warning only for the seven catalog air games', t => {
  const rig = setup(t);
  for (const name of [...airGames, ...otherScenes]) {
    rig.engine.switchTo(name);
    rig.pointer('pointermove');
    rig.frame(airGames.includes(name), name);
    rig.pointer('pointerleave');
    rig.frame(false, `${name}: the first frame after leave`);
  }
});

it('accepts native hover and contact without BLE, but not motion, button, distance or pressure alone', t => {
  const rig = setup(t);
  const motion = { connected: false, button: true, tiltX: 0.5, dx: 0.1, dy: 0.2, pressure: 0.9, hdist: 0 };
  rig.native(motion);
  rig.frame(false, 'air data is not proximity');
  assert.equal(rig.input.state.button, true);
  assert.ok(rig.input.consumeDelta().dx > 0, 'normal native air deltas still arrive');
  rig.native({ ...motion, hover: true, hdist: 1 });
  rig.frame(true, 'legacy hover flag works at the edge of digitizer range');
  rig.native({ hover: false, contact: true, pressure: 0, connected: false, seq: 2 });
  rig.frame(true, 'contact works without hover, pressure, side button or BLE');
  assert.equal(rig.input.surface.phase, 'away', 'air still has no surface gameplay');
  rig.native({ hover: false, contact: false, seq: 3 });
  rig.frame(false, 'away hides the badge on the first poll');
  rig.native({ contact: true, seq: 4 });
  rig.frame(true);
  rig.brokenNative();
  rig.frame(false, 'a broken poll does not keep native proximity latched');
  assert.ok(rig.updates() > 1, 'simulation continues while the badge is visible');
});

it('tracks DOM pen enter, contact, cancellation and leave without changing fallback controls', t => {
  const rig = setup(t);
  for (const pointer of ['mouse', 'touch']) {
    rig.pointer('pointermove', pointer, { pressure: 0.5 });
    rig.pointer('pointerdown', pointer);
    rig.frame(false, `${pointer} is not a pen`);
    assert.equal(rig.input.state.button, true, `${pointer} still presses the fallback button`);
    rig.pointer('pointerup', pointer);
    rig.frame(false);
  }
  rig.pointer('pointerenter');
  rig.frame(true, 'stationary hover does not require tilt or a move');
  rig.pointer('pointerleave', 'touch', { pointerId: 2 });
  rig.frame(true, 'another pointer cannot clear actual pen hover');
  rig.pointer('pointerdown');
  rig.frame(true);
  assert.equal(rig.input.state.button, true);
  rig.pointer('pointerup');
  rig.pointer('lostpointercapture');
  rig.frame(true, 'normal tip release can still hover over the canvas');
  rig.pointer('pointercancel');
  rig.frame(false);
  rig.pointer('pointerdown');
  rig.frame(true);
  rig.pointer('pointermove', 'pen', { clientX: 800, buttons: 1 });
  rig.frame(false, 'captured moves outside the canvas are not proximity');
  rig.pointer('pointerup', 'pen', { clientX: 800 });
  rig.pointer('pointerdown');
  rig.frame(true, 'contact alone works');
  rig.pointer('lostpointercapture');
  rig.frame(false, 'unexpected capture loss cancels an active pointer');
});

it('does not retain the other source after a real exit', t => {
  const rig = setup(t);
  rig.native({ hover: false, seq: 0 });
  rig.pointer('pointermove');
  rig.frame(true, 'DOM pen still works when the bridge reports no detection');
  rig.native({ hover: true, seq: 1 });
  rig.frame(true);
  rig.native({ hover: false, seq: 2 });
  rig.frame(false, 'native exit clears a mirrored DOM sample even without pointerleave');
  rig.native({ contact: true, seq: 3 });
  rig.pointer('pointerdown');
  rig.frame(true);
  rig.pointer('pointerleave');
  rig.frame(false, 'DOM exit does not revive the last native sample');
  rig.native({ hover: true, seq: 4 });
  rig.frame(true, 'a new digitizer sample can re-arm the warning');
});

it('preserves stationary pen proximity across control resets but invalidates it on focus loss', t => {
  const rig = setup(t, 'hub');
  rig.native({ hover: true, seq: 1 });
  rig.frame(false, 'the menu does not show an air warning');
  rig.engine.switchTo('race');
  rig.frame(true, 'a stationary pen is still near the glass on game entry');
  rig.input.setSurfaceMode('air'); // Tilt Racer resets its controls at respawn.
  rig.frame(true, 'a control reset does not require a new digitizer sample');
  rig.native({ hover: true, seq: 2 });
  rig.frame(true);
  rig.win.dispatchEvent(new Event('blur'));
  rig.native({ hover: true, seq: 3 });
  rig.pointer('pointermove');
  rig.frame(false, 'input observed while blurred must not re-arm the warning');
  rig.win.dispatchEvent(new Event('focus'));
  rig.frame(false, 'focusing again is not a new pen sample');
  rig.native({ hover: true, seq: 4 });
  rig.frame(true);
  rig.doc.hidden = true;
  rig.doc.dispatchEvent(new Event('visibilitychange'));
  rig.doc.hidden = false;
  rig.doc.dispatchEvent(new Event('visibilitychange'));
  rig.frame(false, 'reshowing the page is not a new pen sample');
  rig.pointer('pointermove');
  rig.frame(true, 'fresh DOM input after returning can re-arm the warning');
});
