import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createServer } from 'vite';
import { createTestDevice, serverOptions } from './peer-fixture.mjs';

const SAVE_KEY = 'spen-arcade-v1';
const NOW = 1_700_000_000_000;

class SilentAudio {
  paused = true;
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

async function boot(t, { saved, native = true } = {}) {
  // A fresh SSR graph per boot keeps the cloud gate and Duel separate between tests.
  const vite = await createServer(serverOptions());
  const undo = [];
  t.after(async () => {
    try { for (const restore of undo.reverse()) restore(); }
    finally { await vite.close(); }
  });
  function override(object, name, value) {
    const previous = Object.getOwnPropertyDescriptor(object, name);
    Object.defineProperty(object, name, { configurable: true, writable: true, value });
    undo.push(() => previous ? Object.defineProperty(object, name, previous) : delete object[name]);
  }

  const { win, doc, canvas, listen, storage } = createTestDevice();
  for (const [name, value] of Object.entries({
    window: win, document: doc, localStorage: storage, addEventListener: listen,
    devicePixelRatio: 1, Audio: SilentAudio,
  })) override(globalThis, name, value);
  if (saved !== undefined) storage.setItem(SAVE_KEY, typeof saved === 'string' ? saved : JSON.stringify(saved));

  const transport = { requests: 0, uploads: [], awards: [] };
  if (native) {
    win.PlayGamesNative = {
      isAvailable: () => true,
      requestProgress() { transport.requests++; },
      saveProgress(json, requestId) { transport.uploads.push({ json, requestId }); },
      unlockAchievements(keys) { transport.awards.push(keys); },
    };
  }

  const { Engine, persist, pushCloud } = await vite.ssrLoadModule('/src/core/Engine.ts');
  const { PenInput } = await vite.ssrLoadModule('/src/input/PenInput.ts');
  const { Renderer } = await vite.ssrLoadModule('/src/core/Renderer.ts');
  const { AudioBus } = await vite.ssrLoadModule('/src/core/AudioBus.ts');
  const { Hub } = await vite.ssrLoadModule('/src/games/Hub.ts');
  const { Title } = await vite.ssrLoadModule('/src/games/Title.ts');
  const { Regatta } = await vite.ssrLoadModule('/src/games/Regatta.ts');
  override(Date, 'now', () => NOW);
  const regatta = new Regatta();
  const engine = new Engine(new PenInput(canvas), new Renderer(canvas), new AudioBus())
    .register(new Hub()).register(new Title()).register(regatta);
  const { save } = engine.ctx;
  return {
    engine, save, transport,
    readLocal: () => JSON.parse(storage.getItem(SAVE_KEY)),
    deliver: json => win.__spen.onCloudSave(json),
    acknowledge: (requestId, ok) => win.__spen.onCloudWrite?.(requestId, ok),
    persist: () => persist(save),
    flush: () => pushCloud(save, true),
    finishRegatta(score) {
      engine.switchTo('regatta');
      for (let i = 0; i < 240 && regatta.shell.phase === 'countdown'; i++) {
        regatta.update(engine.ctx, Engine.STEP);
      }
      assert.equal(regatta.shell.phase, 'playing');
      // Supply the final score at the real round result boundary, not by writing best scores.
      regatta.shell.finish(engine.ctx, { title: 'Round over', score });
    },
  };
}

function progressOf({ best, coins, equip, owned, savedAt, unlocked }) {
  return { best, coins, equip, owned: [...owned].sort(), savedAt, unlocked: [...unlocked].sort() };
}

function uploadedSnapshots({ uploads }) {
  assert.ok(uploads.length > 0, 'expected a cloud upload after a successful initial load');
  return uploads.map(({ json }) => {
    assert.equal(typeof json, 'string');
    const snapshot = JSON.parse(json);
    assert.deepEqual(Object.keys(snapshot).sort(), ['best', 'coins', 'equip', 'owned', 'savedAt', 'unlocked']);
    return snapshot;
  });
}

function assertAwards({ awards }, expected) {
  const slugs = awards.flatMap(keys => {
    assert.equal(typeof keys, 'string', 'the native method takes comma-separated achievement keys');
    return keys === '' ? [] : keys.split(',');
  });
  assert.deepEqual(new Set(slugs), new Set(expected));
}

it('boot waits for cloud restore and passive saves do not make stale coin balances or equipment newer', async t => {
  const local = {
    best: { sky: 92, race: 16 }, coins: 80, equip: { plane: 'plane_red', car: 'car_blue' },
    owned: ['plane_red', 'car_blue', 'sky_magnet'], unlocked: ['sky', 'race'], savedAt: NOW - 300,
  };
  const cloud = {
    best: { sky: 42, race: 77, hunt: 31 }, coins: 310, equip: { plane: 'plane_gold' },
    owned: ['plane_gold', 'sky_magnet'], unlocked: ['sky', 'hunt'], savedAt: NOW - 100,
  };
  const { engine, save, transport, readLocal, deliver, persist, flush } = await boot(t, { saved: local });
  assert.ok(transport.requests > 0, 'Engine requested a snapshot at boot');

  engine.switchTo('hub');
  save.hubIndex = 3;
  engine.switchTo('title'); // The real Hub persists on exit.
  assert.equal(readLocal().hubIndex, 3);
  save.pointerSpeed = 1.35;
  persist();
  assert.equal(readLocal().pointerSpeed, 1.35);
  flush();
  assert.equal(transport.uploads.length, 0, 'even a forced flush must wait for the initial snapshot');

  const merged = progressOf({
    ...cloud, best: { sky: 92, race: 77, hunt: 31 },
    owned: ['plane_red', 'car_blue', 'plane_gold', 'sky_magnet'], unlocked: ['sky', 'race', 'hunt'],
  });
  deliver(JSON.stringify(cloud));
  assert.deepEqual(progressOf(save), merged);
  flush();
  assert.deepEqual(progressOf(uploadedSnapshots(transport).at(-1)), merged);

  // This snapshot is newer than the original local data, but older than the restored cloud data.
  deliver(JSON.stringify({ ...cloud, coins: 145, equip: { plane: 'plane_red' }, savedAt: NOW - 200 }));
  assert.deepEqual(progressOf(save), merged, 'an intermediate-age restore cannot roll back the wallet or loadout');
  const stored = readLocal();
  assert.deepEqual(progressOf(stored), merged);
  assert.equal(stored.pointerSpeed, 1.35);
  assert.equal(stored.hubIndex, 3);
});

it('a malformed restore keeps sync closed; only an explicit empty snapshot lets earned progress sync', async t => {
  // JSON can contain a numeric exponent that becomes Infinity when parsed, unlike JSON.stringify.
  const saved = '{"best":{"retired":500,"hunt":1e309,"lander":-4,"regatta":0,"shoal":"7","inlay":{"score":9}}}';
  const { save, transport, readLocal, deliver, acknowledge, flush, finishRegatta } = await boot(t, { saved });
  assertAwards(transport, []);

  deliver('{"best":');
  finishRegatta(17);
  assert.equal(readLocal().best.regatta, 17, 'the native load failure must not prevent local scoring');
  flush();
  assert.equal(transport.uploads.length, 0, 'a corrupt response is not a successful load without a snapshot');

  deliver('');
  assert.equal(save.best.regatta, 17, 'an absent cloud snapshot must not reset the local profile');
  const pending = transport.uploads.at(-1);
  if (pending) acknowledge(pending.requestId, true);
  finishRegatta(29);
  flush();
  assert.ok(uploadedSnapshots(transport).some(snapshot => snapshot.best.regatta === 29));
});

for (const [description, invalidWallet] of [
  ['an empty JSON object', null],
  ['a newer snapshot with invalid coins', { coins: '900' }],
  ['a newer snapshot with invalid equipment', { equip: { plane: 9 } }],
  ['a newer snapshot with an unsafe timestamp', { savedAt: 2 ** 53 }],
]) {
  it(`rejects ${description} without opening sync or advancing the wallet timestamp`, async t => {
    const local = {
      best: { sky: 30 }, coins: 40, equip: { plane: 'plane_red' },
      owned: ['plane_red', 'plane_gold'], unlocked: ['sky'], savedAt: NOW - 300,
    };
    const valid = { ...local, coins: 120, equip: { plane: 'plane_gold' }, savedAt: NOW - 200 };
    const { save, transport, readLocal, deliver, flush } = await boot(t, { saved: local });
    const invalid = invalidWallet ? { ...valid, savedAt: NOW - 100, ...invalidWallet } : {};

    deliver(JSON.stringify(invalid));
    flush();
    assert.deepEqual(
      { uploads: transport.uploads.length, progress: progressOf(save) },
      { uploads: 0, progress: progressOf(local) },
      'a rejected snapshot must not make the wallet newer or allow any upload',
    );
    assert.deepEqual(progressOf(readLocal()), progressOf(local));

    // This valid wallet is older than the rejected candidate, but newer than local.
    deliver(JSON.stringify(valid));
    assert.deepEqual(progressOf(save), progressOf(valid));
    assert.deepEqual(progressOf(readLocal()), progressOf(valid));
  });
}

it('retries failed cloud writes and deduplicates only the payload confirmed by a matching acknowledgment', async t => {
  const { transport, deliver, acknowledge, flush, finishRegatta } = await boot(t, {
    saved: { best: { regatta: 17 } },
  });
  const { uploads } = transport;
  deliver('');
  flush();
  assert.equal(uploadedSnapshots(transport).at(-1).best.regatta, 17);
  const first = uploads.at(-1);
  const firstRetryIndex = uploads.length;
  acknowledge(first.requestId, false);
  flush();
  const retry = uploads[firstRetryIndex];
  assert.ok(retry, 'a forced flush must retry an uncommitted payload after a native failure');
  assert.equal(retry.json, first.json);
  assert.ok(Number.isFinite(first.requestId) && Number.isFinite(retry.requestId), 'dispatches carry numeric request IDs');

  const beforeCommit = uploads.length;
  acknowledge(retry.requestId, true);
  flush();
  assert.equal(uploads.length, beforeCommit, 'a committed payload must not be sent again');

  finishRegatta(29);
  flush();
  assert.equal(uploadedSnapshots(transport).at(-1).best.regatta, 29);
  const changed = uploads.at(-1);
  assert.ok(Number.isFinite(changed.requestId));
  assert.notEqual(changed.requestId, retry.requestId, 'a different payload must have a different request ID');
  const nextRetryIndex = uploads.length;
  acknowledge(retry.requestId, true); // A delayed duplicate success for the previously committed payload.
  assert.equal(uploads.length, nextRetryIndex, 'a stale acknowledgment must not settle the current write');
  acknowledge(changed.requestId, false);
  flush();
  const changedRetry = uploads[nextRetryIndex];
  assert.ok(changedRetry, 'an old success must not prevent a retry of the different rejected payload');
  assert.equal(changedRetry.json, changed.json);
});

it('awards valid records at boot, across all three modes after merge, and on the eleventh distinct game', async t => {
  const saved = {
    best: { sky: 9, race: 4, hunt: 7, runes: 3, maze: 2, blocks: 6, lander: 8, echo: 5, retired: 100 },
    savedAt: NOW - 200,
  };
  const { transport, readLocal, deliver, finishRegatta } = await boot(t, { saved });
  const bootAwards = ['first_score', 'first_delivery'];
  assertAwards(transport, bootAwards); // Eight catalog games, but no positive ink record yet.

  deliver(JSON.stringify({
    best: { sky: 10, shoal: 3, inlay: 5, regatta: '11' },
    coins: 0, equip: {}, owned: [], unlocked: ['sky'], savedAt: NOW - 100,
  }));
  // The duplicate sky result, the retired ID and the malformed regatta result do not reach 11.
  const mergedAwards = [...bootAwards, 'three_modes', 'nursery_keeper'];
  assertAwards(transport, mergedAwards);

  finishRegatta(0);
  assertAwards(transport, mergedAwards);
  finishRegatta(23);
  assert.equal(readLocal().best.regatta, 23);
  assertAwards(transport, [...mergedAwards, 'first_buoy', 'arcade_tour']);
});

it('offers all three bonus achievements at boot for an already qualified profile', async t => {
  const { transport } = await boot(t, { saved: {
    best: { shoal: 501, echo: 501, inlay: 1001, regatta: 1001 },
    owned: ['sky_magnet', 'hunt_time', 'inlay_gold', 'regatta_keel'],
  } });
  assertAwards(transport, [
    'first_score', 'nursery_keeper', 'first_buoy', 'quiet_current', 'ink_and_wind', 'workshop_passport',
  ]);
});

it('requires finite personal bests in both games of each pair when persisting', async t => {
  const { save, transport, readLocal, persist, finishRegatta } = await boot(t, {
    saved: { best: { shoal: 499, echo: 500, inlay: 999, regatta: 999 } },
  });
  const oldAwards = ['first_score', 'nursery_keeper', 'first_buoy'];
  assertAwards(transport, oldAwards);

  finishRegatta(1000);
  assert.equal(readLocal().best.regatta, 1000);
  assertAwards(transport, oldAwards); // Shoal and Kintsugi are still one point short.

  // Exercise the in-memory save path; snapshot loading strips these values first.
  for (const [shoal, inlay] of [[Infinity, Infinity], ['500', '1000']]) {
    Object.assign(save.best, { shoal, inlay });
    persist();
    assertAwards(transport, oldAwards);
  }

  save.best.inlay = 1000;
  persist();
  assertAwards(transport, [...oldAwards, 'ink_and_wind']);
  save.best.shoal = 500;
  persist();
  assertAwards(transport, [...oldAwards, 'ink_and_wind', 'quiet_current']);
});

it('awards paired records at the exact thresholds after merging complementary snapshots', async t => {
  const local = {
    best: { shoal: 500, echo: 499, inlay: 1000, regatta: 999 },
    coins: 0, equip: {}, owned: [], unlocked: ['sky'], savedAt: NOW - 200,
  };
  const { transport, readLocal, deliver } = await boot(t, { saved: local });
  const oldAwards = ['first_score', 'nursery_keeper', 'first_buoy'];
  assertAwards(transport, oldAwards);

  const cloud = {
    ...local, best: { shoal: 499, echo: 500, inlay: 999, regatta: 999 }, savedAt: NOW - 100,
  };
  deliver(JSON.stringify(cloud));
  assertAwards(transport, [...oldAwards, 'quiet_current']);

  deliver(JSON.stringify({ ...cloud, best: { ...cloud.best, regatta: 1000 }, savedAt: NOW - 50 }));
  assert.deepEqual(readLocal().best, { shoal: 500, echo: 500, inlay: 1000, regatta: 1000 });
  assertAwards(transport, [...oldAwards, 'quiet_current', 'ink_and_wind']);
});

it('awards the workshop passport for permanent ownership across three merged shops without scores', async t => {
  const local = {
    best: {}, coins: 30, equip: {}, unlocked: ['sky'], savedAt: NOW - 200,
    owned: ['sky_magnet', 'sky_cool', 'sky_magnet', 'race_turbo', 'ball_steel', 'hunt_unknown_perk'],
  };
  const { transport, readLocal, deliver } = await boot(t, { saved: local });
  assertAwards(transport, []); // Three unique permanent items, but only two shops.

  const cloud = { ...local, owned: ['sky_magnet', 'lure_amber'], savedAt: NOW - 100 };
  deliver(JSON.stringify(cloud));
  assertAwards(transport, []); // Overlapping ownership and cosmetics add no shops.

  deliver(JSON.stringify({ ...cloud, owned: [...cloud.owned, 'maze_bridge'], savedAt: NOW - 50 }));
  const { best, owned } = readLocal();
  assert.deepEqual(best, {}, 'ownership does not require a scored round');
  assert.ok(owned.includes('maze_bridge'));
  assertAwards(transport, ['workshop_passport']);
});

it('still saves a local record in a browser without the native bridge', async t => {
  const { readLocal, finishRegatta } = await boot(t, { native: false });
  finishRegatta(21);
  assert.equal(readLocal().best.regatta, 21);
});
