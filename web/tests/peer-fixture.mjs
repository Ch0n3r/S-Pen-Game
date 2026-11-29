import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const DT = 1 / 60;
const WIDTH = 720, HEIGHT = 420;

// Only the drawing surface is headless. Use the real Renderer (including its
// particle pools, clocks, cameras, text layout and offscreen sprite caches).
function canvas() {
  const c = Object.assign(new EventTarget(), {
    clientWidth: WIDTH, clientHeight: HEIGHT, width: 300, height: 150,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: WIDTH, height: HEIGHT }),
    setPointerCapture() {}, releasePointerCapture() {},
  });
  const gradient = () => ({ addColorStop() {} });
  const g = {
    canvas: c, globalAlpha: 1, globalCompositeOperation: 'source-over', font: '10px sans-serif',
    createLinearGradient: gradient, createRadialGradient: gradient,
    measureText(text) {
      const size = Number(/([\d.]+)px/.exec(this.font)?.[1] ?? 10);
      return { width: String(text).length * size * 0.55 };
    },
  };
  const stack = [];
  const style = ['fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin', 'globalAlpha',
    'globalCompositeOperation', 'font', 'textAlign', 'textBaseline', 'shadowBlur', 'shadowColor'];
  g.save = () => stack.push(style.map(key => g[key]));
  g.restore = () => { const saved = stack.pop(); if (saved) style.forEach((key, i) => { g[key] = saved[i]; }); };
  for (const op of ['arc', 'arcTo', 'beginPath', 'bezierCurveTo', 'clearRect', 'clip', 'closePath',
    'drawImage', 'ellipse', 'fill', 'fillRect', 'fillText', 'lineTo', 'moveTo', 'quadraticCurveTo',
    'rect', 'rotate', 'roundRect', 'scale', 'setLineDash', 'setTransform', 'stroke', 'strokeRect',
    'strokeText', 'transform', 'translate']) g[op] = () => {};
  c.getContext = type => type === '2d' ? g : null;
  return c;
}

// Vite SSR doesn't create browser realms. Select the receiving device's DOM,
// including when input or a packet synchronously calls back into its scene.
export function createTestDevice() {
  const win = new EventTarget(), doc = new EventTarget(), values = new Map();
  doc.hidden = false;
  doc.createElement = tag => { assert.equal(tag, 'canvas'); return canvas(); };
  return {
    win, doc, canvas: canvas(),
    listen: win.addEventListener.bind(win),
    storage: { getItem: key => values.get(key) ?? null, setItem: (key, val) => values.set(key, String(val)) },
  };
}

function override(object, name, descriptor) {
  const prior = Object.getOwnPropertyDescriptor(object, name);
  Object.defineProperty(object, name, { configurable: true, ...descriptor });
  return () => prior ? Object.defineProperty(object, name, prior) : delete object[name];
}

class SilentAudio {
  paused = true;
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

async function load(server, name) {
  const game = await server.ssrLoadModule(`/src/games/${name}.ts`);
  const { duel } = await server.ssrLoadModule('/src/core/Duel.ts');
  const { Engine } = await server.ssrLoadModule('/src/core/Engine.ts');
  const { Renderer } = await server.ssrLoadModule('/src/core/Renderer.ts');
  const { AudioBus } = await server.ssrLoadModule('/src/core/AudioBus.ts');
  const { PenInput } = await server.ssrLoadModule('/src/input/PenInput.ts');
  return { Game: game[name], duel, Engine, Renderer, AudioBus, PenInput };
}

function boot(d, modules, select) {
  const { Game, duel, Engine, Renderer, AudioBus, PenInput } = modules;
  select(d);
  const scene = new Game(), input = new PenInput(d.canvas), r = new Renderer(d.canvas);
  const engine = new Engine(input, r, new AudioBus()).register(scene);
  const ctx = engine.ctx;
  let tip = false;
  return Object.assign(d, {
    scene, ctx, duel,
    enter() { select(d); engine.switchTo(scene.name); },
    exit() { select(d); if (ctx.scene) scene.exit?.(ctx); },
    tick() {
      select(d);
      input.sample(DT);
      scene.update(ctx, DT);
      r.beginFrame(DT);
      r.endFrame();
    },
    draw() { select(d); scene.render(ctx, 1); },
    key(code, down) {
      select(d);
      d.win.dispatchEvent(Object.assign(new Event(down ? 'keydown' : 'keyup', { cancelable: true }), { code, repeat: false }));
    },
    // Normalized screen coordinates, just like a pen above/on a real canvas.
    pen(kind, x, y, pressure) {
      assert.ok(x >= 0 && x <= 1 && y >= 0 && y <= 1, `off-screen pen: ${x}, ${y}`);
      select(d);
      if (kind === 'down') tip = true;
      if (kind === 'up' || kind === 'cancel') tip = false;
      d.canvas.dispatchEvent(Object.assign(new Event(`pointer${kind}`, { cancelable: true }), {
        pointerType: 'pen', pointerId: 1, isPrimary: true, button: kind === 'move' ? -1 : 0,
        buttons: tip ? 1 : 0, pressure: pressure ?? (tip ? 0.5 : 0), tiltX: 0, tiltY: 0,
        clientX: x * WIDTH, clientY: y * HEIGHT,
      }));
    },
  });
}

export const serverOptions = () => ({ root, configFile: false, appType: 'custom', logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
});

export async function openPeerRig() {
  const left = await createServer(serverOptions());
  let right;
  try { right = await createServer(serverOptions()); } catch (error) { await left.close(); throw error; }
  // Monotonic even between rounds: Duel throttles position using the device clock.
  let frame = 60;
  return {
    close: () => Promise.all([left.close(), right.close()]),
    async play(name, exercise, { guestChoice, watchControl = false, stateLink } = {}) {
      const devices = [createTestDevice(), createTestDevice()];
      let active = devices[0];
      const select = d => { active = d; };
      const undo = [], peers = [];
      try {
        for (const [name, getter] of Object.entries({
          window: () => active.win, document: () => active.doc, localStorage: () => active.storage,
          addEventListener: () => active.listen, devicePixelRatio: () => 1, Audio: () => SilentAudio,
        })) undo.push(override(globalThis, name, { get: getter }));
        // Vite 5 coalesces *in-flight* SSR loads by URL. Finish loading one
        // entire graph before asking the other server for even its first module.
        const hostModules = await load(left, name);
        select(devices[1]);
        const guestModules = await load(right, name);
        assert.notEqual(hostModules.Game, guestModules.Game, 'scene modules must be independent');
        assert.notEqual(hostModules.duel, guestModules.duel, 'scene imports must resolve to separate Duel instances');

        const now = () => frame * (1000 * DT);
        undo.push(override(performance, 'now', { value: now }));
        undo.push(override(Date, 'now', { value: () => 1_700_000_000_000 + Math.floor(now()) }));
        // Reproducible entropy, not shared RNG state. In particular the guest
        // cannot discover the host's round seed by drawing the same random number.
        const entropy = new Map([[devices[0], 937], [devices[1], 7013]]);
        undo.push(override(Math, 'random', { value: () => {
          const next = (Math.imul(entropy.get(active), 1664525) + 1013904223) >>> 0;
          entropy.set(active, next);
          return next / 0x1_0000_0000;
        } }));
        const host = boot(devices[0], hostModules, select); peers.push(host);
        const guest = boot(devices[1], guestModules, select); peers.push(guest);
        const inbox = [[], []];
        const delayed = [[], []];
        const controls = [];
        const isStatePacket = packet => packet.t === 'state' || packet.t === 'in' || packet.t === 'pos';
        const enqueue = to => json => {
          const packet = (watchControl || stateLink) ? JSON.parse(json) : null;
          if (stateLink && isStatePacket(packet)) {
            const info = {
              to: peers[to],
              toRole: to === 0 ? 'host' : 'guest',
              fromRole: to === 0 ? 'guest' : 'host',
              packet,
              frame,
            };
            if (stateLink.drop?.(info)) return;
            const delay = typeof stateLink.delay === 'function' ? stateLink.delay(info) : (stateLink.delay ?? 0);
            if (delay > 0) {
              delayed[to].push({ at: frame + delay, json, info });
              return;
            }
          }
          inbox[to].push(json);
          if (!watchControl) return;
          if (['start', 'start_request', 'restart', 'restart_request', 'done'].includes(packet.t)) {
            controls.push({ to: peers[to], packet, redeliver: () => inbox[to].push(json) });
          }
        };
        host.duel.setTransport(enqueue(1));
        guest.duel.setTransport(enqueue(0));
        function deliver() {
          // FIFO with one delivery boundary per frame. Replies (and new
          // snapshots) cannot sneak through a synchronous recursive link.
          const batches = inbox.map((queue, i) => {
            const due = [];
            if (delayed[i].length > 0) {
              const keep = [];
              for (const item of delayed[i]) {
                if (item.at <= frame) due.push(item);
                else keep.push(item);
              }
              delayed[i] = keep;
            }
            return { due, immediate: queue.splice(0) };
          });
          for (const [i, { due, immediate }] of batches.entries()) {
            select(peers[i]);
            for (const item of due) {
              assert.equal(typeof item.json, 'string', 'transport carries serialized packets, not object references');
              stateLink?.onDeliver?.({ ...item.info, deliveredAt: frame });
              peers[i].duel.injectMessage(item.json);
            }
            for (const json of immediate) {
              assert.equal(typeof json, 'string', 'transport carries serialized packets, not object references');
              if (stateLink?.onDeliver) {
                const packet = JSON.parse(json);
                if (isStatePacket(packet)) {
                  stateLink.onDeliver({
                    to: peers[i],
                    toRole: i === 0 ? 'host' : 'guest',
                    fromRole: i === 0 ? 'guest' : 'host',
                    packet,
                    frame,
                    deliveredAt: frame,
                  });
                }
              }
              peers[i].duel.injectMessage(json);
            }
          }
        }
        function step(count = 1) {
          assert.ok(Number.isInteger(count) && count > 0 && count <= 3600, 'bounded number of 60 Hz frames');
          for (let i = 0; i < count; i++) { frame++; host.tick(); guest.tick(); deliver(); }
        }
        function until(predicate, maxFrames, message) {
          assert.ok(Number.isInteger(maxFrames) && maxFrames > 0 && maxFrames <= 3600);
          for (let i = 0; i < maxFrames && !predicate(); i++) step();
          assert.ok(predicate(), `${message} (within ${maxFrames} frames)`);
        }

        // Only discovery/connection are supplied by the native bridge. Round
        // negotiation below and every gameplay packet come from the real modules.
        select(host); host.duel.invite({ id: 'guest', name: 'Guest' });
        select(guest); guest.duel.injectMessage(JSON.stringify({ t: 'invite', id: 'host', name: 'Host' }));
        guest.duel.answer(true);
        for (const [i, d] of peers.entries()) {
          select(d); d.duel.injectMessage(JSON.stringify({ t: 'connected', id: i ? 'host' : 'guest' }));
        }
        assert.equal(host.duel.isHost, true); assert.equal(guest.duel.isHost, false);
        // Optionally cross the host's launch with a different guest selection.
        if (guestChoice) {
          select(guest);
          guest.duel.startRound(guestChoice, true);
          assert.equal(guest.duel.activeGame, '', 'a guest request cannot commit a game locally');
        }
        select(host); host.duel.startRound(host.scene.name, true);
        deliver();
        assert.equal(guest.duel.wantStart, host.scene.name);
        assert.equal(guest.duel.activeGame, host.duel.activeGame, 'host commit activates the same match on both devices');
        assert.equal(host.duel.seed, guest.duel.seed, 'announced round seed');
        host.enter(); guest.enter();
        until(() => peers.every(p => p.scene.shell.phase === 'playing'), 300, 'both countdowns finish');
        step(6); // Let the first playing snapshots reach both devices.
        exercise({ host, guest, step, until, controls });
      } finally {
        try {
          for (const d of peers) {
            d.exit(); d.duel.setTransport(null);
            d.duel.injectMessage(JSON.stringify({ t: 'disconnected' }));
          }
        } finally { for (const restore of undo.reverse()) restore(); }
      }
    },
  };
}
