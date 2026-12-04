import { after, afterEach, before, beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { createTestDevice } from './peer-fixture.mjs';

const STEP = 1 / 60;
const REVIVE = 'ВОЗРОДИТЬСЯ';
const AD_PENDING = 'РЕКЛАМА…';
const EARLY_CLOSE = 'ролик закрыт раньше времени';
const OVERDUE = 'реклама не отвечает — начните заново';
const RESTART = 'ЕЩЁ РАЗ';

let vite, PenInput, Renderer, Shell, Shop, Regatta;
let env, restoreGlobals;

function manualIntervals() {
  let now = 0;
  let lastId = 0;
  const jobs = new Map();
  return {
    setInterval(run, ms) {
      assert.ok(ms > 0, 'manual intervals require a positive period');
      jobs.set(++lastId, { run, ms, at: now + ms });
      return lastId;
    },
    clearInterval(id) { jobs.delete(id); },
    get pending() { return jobs.size; },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next;
        for (const job of jobs.values()) {
          if (job.at <= end && (!next || job.at < next.at)) next = job;
        }
        if (!next) break;
        now = next.at;
        next.at += next.ms;
        next.run();
      }
      now = end;
    },
  };
}

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    logLevel: 'silent',
  });
  const [input, renderer, shell, shop, regatta] = await Promise.all([
    vite.ssrLoadModule('/src/input/PenInput.ts'),
    vite.ssrLoadModule('/src/core/Renderer.ts'),
    vite.ssrLoadModule('/src/core/Shell.ts'),
    vite.ssrLoadModule('/src/core/Shop.ts'),
    vite.ssrLoadModule('/src/games/Regatta.ts'),
  ]);
  ({ PenInput } = input);
  ({ Renderer } = renderer);
  ({ Shell } = shell);
  Shop = shop;
  ({ Regatta } = regatta);
});

after(async () => { await vite?.close(); });

beforeEach(() => {
  const { win, doc, storage, listen, canvas } = createTestDevice();
  const clock = manualIntervals();
  const globals = {
    window: win, document: doc, localStorage: storage, addEventListener: listen,
    devicePixelRatio: 1, setInterval: clock.setInterval, clearInterval: clock.clearInterval,
  };
  const saved = Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  restoreGlobals = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  env = { win, doc, canvas, clock, input: new PenInput(canvas), r: new Renderer(canvas) };
  env.input.setSurfaceMode('ink');
});

afterEach(() => restoreGlobals());

function fakeAds() {
  const requests = [];
  env.win.AdsNative = { showRewarded(id) { requests.push(id); } };
  return {
    requests,
    result(rewarded, id) { env.win.__spen.onAdResult?.(rewarded, id); },
  };
}

function assertAdapterIdle() {
  assert.equal(env.win.__spen.onAdResult, undefined, 'native callback cleaned up');
  assert.equal(env.clock.pending, 0, 'watchdog cleaned up');
}

function context(scene) {
  const { input, r } = env;
  return {
    scene, input, r, pen: input.state, w: r.width, h: r.height,
    save: { coins: 0, best: {}, owned: [], equip: {} },
    audio: { beep() {}, musicLevel() {}, tick() {}, win() {} },
    go(next) { this.scene = next; },
  };
}

function draw(render) {
  const labels = [];
  const fills = new Set();
  const g = env.r.ctx;
  g.fillText = (text, x, y) => labels.push({ text, x, y });
  g.fill = () => fills.add(g.fillStyle);
  render();
  return { labels, fills };
}

function round() {
  const ctx = context('regatta');
  let revives = 0, restarts = 0;
  const shell = new Shell(ctx.scene, () => { restarts++; shell.begin(ctx, 0); }, () => { revives++; });
  const step = (frames = 1) => {
    for (let i = 0; i < frames; i++) shell.update(ctx, STEP);
  };
  const enter = () => { ctx.go('regatta'); shell.begin(ctx, 0); step(); };
  const labels = () => draw(() => shell.render(ctx)).labels;
  enter();
  return {
    ctx, shell, enter, step,
    get revives() { return revives; },
    get restarts() { return restarts; },
    hasLabel(text) { return labels().some(label => label.text === text); },
    lose() {
      assert.equal(shell.phase, 'playing');
      shell.finish(ctx, { title: 'Round over', score: 0 });
      step(30); // Let the result card accept taps.
    },
    tap(text) {
      const label = labels().find(label => label.text === text);
      assert.ok(label, `Expected result-card control: ${text}`);
      // Use the actual drawn control, not a replicated layout or a private hitbox.
      for (const type of ['pointerdown', 'pointerup']) {
        env.canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
          pointerType: 'touch', isPrimary: true, pointerId: 1, button: 0,
          buttons: type === 'pointerdown' ? 1 : 0, pressure: 0.5,
          clientX: label.x, clientY: label.y,
        }));
      }
    },
  };
}

it('keeps the round over after an early ad close and lets the player try again', () => {
  const ads = fakeAds();
  const game = round();
  game.lose();
  game.tap(REVIVE);
  assert.equal(ads.requests.length, 1);
  assert.ok(Number.isSafeInteger(ads.requests[0]));
  const close = env.win.__spen.onAdResult;

  ads.result(false, ads.requests[0]);
  assert.equal(game.revives, 0);
  assert.equal(game.shell.phase, 'over');
  assert.ok(game.hasLabel(EARLY_CLOSE));
  assertAdapterIdle();
  close(true, ads.requests[0]); // A duplicate cannot turn an early close into success.
  assert.equal(game.revives, 0);
  assert.equal(game.shell.phase, 'over');

  game.tap(REVIVE);
  assert.equal(ads.requests.length, 2);
  assert.notEqual(ads.requests[1], ads.requests[0]);
  ads.result(true, ads.requests[1]);
  assert.equal(game.revives, 1);
  assert.equal(game.shell.phase, 'countdown');
  assertAdapterIdle();
});

it('grants no-ad fallback in the browser and when native reports no fill', () => {
  const game = round();
  game.lose();
  game.tap(REVIVE);
  assert.equal(game.revives, 1, 'browser does not have to wait for a native ad');
  assert.equal(game.shell.phase, 'countdown');
  assertAdapterIdle();

  const ads = fakeAds();
  game.enter();
  game.lose();
  game.tap(REVIVE);
  assert.equal(ads.requests.length, 1);
  env.clock.advance(4_000); // Native loader budget; no fullscreen ad is shown.
  assert.equal(game.revives, 1, 'a real bridge must first confirm fallback');
  assert.equal(game.shell.phase, 'over');
  ads.result(true, ads.requests[0]); // Native sends true for confirmed pre-show unavailability.
  assert.equal(game.revives, 2);
  assert.equal(game.shell.phase, 'countdown');
  assertAdapterIdle();
});

it('grants one revive per round after success despite repeat taps and native callbacks', () => {
  const ads = fakeAds();
  const game = round();
  game.lose();
  game.tap(REVIVE);
  const done = env.win.__spen.onAdResult;
  game.tap(AD_PENDING);
  game.tap(RESTART);
  env.win.__spen.onEvent('button_tap', 0);
  assert.equal(ads.requests.length, 1);
  assert.equal(game.revives, 0);
  assert.equal(game.restarts, 0);
  assert.equal(game.shell.phase, 'over');

  ads.result(true, ads.requests[0]);
  assert.equal(game.shell.phase, 'countdown');
  assertAdapterIdle();
  ads.result(true, ads.requests[0]);
  done(true, ads.requests[0]);
  done(false, ads.requests[0]);
  env.clock.advance(12_000);
  assert.equal(game.revives, 1);
  game.step(150);
  game.lose();
  assert.ok(!game.hasLabel(REVIVE), 'no second revive button in the same round');
  assert.equal(ads.requests.length, 1);
});

it('pauses the ad watchdog while hidden and never treats visible timeout as an earned reward', () => {
  const ads = fakeAds();
  const game = round();
  const setHidden = hidden => {
    env.doc.hidden = hidden;
    env.doc.dispatchEvent(new Event('visibilitychange'));
  };
  game.lose();
  game.tap(REVIVE);
  const done = env.win.__spen.onAdResult;
  env.clock.advance(2_000);
  setHidden(true);
  env.clock.advance(30_000);
  assert.equal(game.revives, 0, 'no revive while the video is showing');
  assert.equal(game.shell.phase, 'over');
  assert.ok(!game.hasLabel(OVERDUE), 'time hidden behind the video is not counted');
  assert.equal(env.clock.pending, 1);

  setHidden(false);
  env.clock.advance(3_999);
  assert.ok(!game.hasLabel(OVERDUE));
  env.clock.advance(1); // Six seconds visible in all, but still no native result.
  assert.ok(game.hasLabel(OVERDUE));
  assert.equal(game.revives, 0);
  assert.equal(game.shell.phase, 'over');
  assert.equal(env.clock.pending, 0, 'settling the watchdog does not settle the ad');
  assert.equal(env.win.__spen.onAdResult, done, 'retain the bridge callback for the actual result');

  ads.result(false, ads.requests[0]);
  assert.equal(game.revives, 0);
  assert.equal(game.shell.phase, 'over');
  assert.ok(game.hasLabel(EARLY_CLOSE));
  assertAdapterIdle();
});

it('ignores a reward from a round abandoned with Restart while the ad was overdue', () => {
  const ads = fakeAds();
  const game = round();
  game.lose();
  game.tap(REVIVE);
  env.clock.advance(6_000);
  game.tap(RESTART);
  assert.equal(game.restarts, 1);
  game.step();
  game.lose();

  ads.result(true, ads.requests[0]);
  assert.equal(game.revives, 0);
  assert.equal(game.shell.phase, 'over');
  assert.ok(game.hasLabel(REVIVE));
  assertAdapterIdle();
});

it('cannot revive attempt B with the late native result or old timer of attempt A', () => {
  const ads = fakeAds();
  const game = round();
  game.lose();
  game.tap(REVIVE);
  const oldResult = env.win.__spen.onAdResult;
  env.clock.advance(400);
  assert.equal(env.win.__spen.onBack(), 'handled');
  assert.equal(game.ctx.scene, 'hub');

  game.enter(); // Re-enter the same scene and reuse its Shell.
  game.lose();
  game.tap(REVIVE);
  assert.equal(ads.requests.length, 2);
  const [oldId, newId] = ads.requests;
  assert.notEqual(oldId, newId);
  const currentResult = env.win.__spen.onAdResult;

  oldResult(true, oldId); // Stale callback still held by a caller.
  ads.result(true, oldId); // Native resolves through the new global JS callback.
  env.clock.advance(5_600); // The original request is now six seconds old; B is not.
  assert.equal(game.shell.phase, 'over');
  assert.equal(game.revives, 0);
  assert.equal(env.win.__spen.onAdResult, currentResult);
  assert.equal(env.clock.pending, 1, 'only the current attempt keeps a watchdog');

  ads.result(false, newId);
  assert.equal(game.revives, 0);
  assert.equal(game.shell.phase, 'over');
  assert.ok(game.hasLabel(EARLY_CLOSE));
  assertAdapterIdle();
});

it('settles the PenInput callback once, cleaning up before notifying the consumer', () => {
  const ads = fakeAds();
  const results = [];
  env.input.showRewarded(rewarded => {
    results.push(rewarded);
    assertAdapterIdle();
  });
  const done = env.win.__spen.onAdResult;
  assert.equal(ads.requests.length, 1);
  assert.equal(results.length, 0);
  ads.result(true, ads.requests[0]);
  done(true, ads.requests[0]);
  done(false, ads.requests[0]);
  env.clock.advance(12_000);
  assert.deepEqual(results, [true]);
});

it('cleans up a native invocation error without guessing that a reward was earned', () => {
  env.win.AdsNative = { showRewarded() { throw new Error('bridge call failed'); } };
  const results = [];
  env.input.showRewarded(value => results.push(value));
  assert.deepEqual(results, [false]);
  assertAdapterIdle();
});

function regattaFrame(see, ctx) {
  see.enter(ctx);
  try {
    for (let i = 0; i < 182; i++) see.update(ctx, STEP); // Render past the countdown, at the starting line.
    return draw(() => see.render(ctx, 1));
  } finally {
    see.exit(ctx);
  }
}

it('spends once on the Regatta time perk and shows its ten seconds in the race HUD', () => {
  const item = Shop.itemsOf('regatta').find(item => item.id === 'regatta_time');
  assert.ok(item);
  const ctx = context('regatta');
  const scene = new Regatta();
  const visibleSeconds = () => {
    const timer = regattaFrame(scene, ctx).labels.find(label => label.text.endsWith(' с'));
    assert.ok(timer, 'race clock rendered on screen');
    return Number(timer.text.slice(0, -2));
  };
  const original = visibleSeconds();
  assert.ok(Number.isFinite(original));

  ctx.save.coins = item.price - 1;
  assert.equal(Shop.buyOrEquip(ctx.save, item), 'poor');
  assert.equal(ctx.save.coins, item.price - 1);
  assert.ok(!Shop.has(ctx.save, item.id));
  assert.equal(visibleSeconds(), original);

  ctx.save.coins = item.price * 2;
  assert.equal(Shop.buyOrEquip(ctx.save, item), 'bought');
  assert.equal(ctx.save.coins, item.price);
  assert.ok(Shop.has(ctx.save, item.id));
  assert.equal(visibleSeconds(), original + 10);
  assert.equal(Shop.buyOrEquip(ctx.save, item), 'none');
  assert.equal(ctx.save.coins, item.price);
  assert.deepEqual(ctx.save.owned, [item.id]);
});

it('charges for the Regatta skin only once and renders it only while equipped', () => {
  const skin = Shop.itemsOf('regatta').find(item => item.id === 'boat_crimson');
  assert.ok(skin);
  const ctx = context('regatta');
  const scene = new Regatta();
  const showsSkin = () => regattaFrame(scene, ctx).fills.has(skin.color);
  ctx.save.coins = skin.price * 2;
  assert.ok(!showsSkin());

  assert.equal(Shop.buyOrEquip(ctx.save, skin), 'bought');
  assert.ok(Shop.has(ctx.save, skin.id));
  assert.equal(ctx.save.coins, skin.price);
  assert.equal(Shop.equipped(ctx.save, 'boat'), skin.id);
  assert.ok(showsSkin(), 'the new color reaches the on-screen boat');

  assert.equal(Shop.buyOrEquip(ctx.save, skin), 'equipped');
  assert.equal(Shop.equipped(ctx.save, 'boat'), '');
  assert.ok(!showsSkin(), 'owning the skin does not tint an unequipped boat');
  assert.equal(Shop.buyOrEquip(ctx.save, skin), 'equipped');
  assert.equal(Shop.equipped(ctx.save, 'boat'), skin.id);
  assert.ok(showsSkin());
  assert.deepEqual(ctx.save.owned, [skin.id]);
  assert.equal(ctx.save.coins, skin.price);
});
