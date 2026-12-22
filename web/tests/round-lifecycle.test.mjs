import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { createServer } from 'vite';
import { createTestDevice, serverOptions } from './peer-fixture.mjs';

const STEP = 1 / 60;
const servers = [];
const graphs = [];

before(async () => {
  for (let i = 0; i < 2; i++) {
    const ssr = await createServer(serverOptions());
    servers.push(ssr);
    const graph = {};
    // Vite coalesces in-flight loads by URL; finish one graph before loading the other.
    for (const entry of ['core/Engine', 'core/Duel', 'core/Renderer', 'core/AudioBus', 'core/ArcadeCatalog',
      'input/PenInput', 'games/Hub', 'games/Title', 'games/SkyDrifter', 'games/TiltRacer', 'games/NeonBlocks', 'games/Regatta']) {
      Object.assign(graph, await ssr.ssrLoadModule(`/src/${entry}.ts`));
    }
    graphs.push(graph);
  }
  assert.notEqual(graphs[0].duel, graphs[1].duel, 'each handset has its own Duel singleton');
  assert.notEqual(graphs[0].Hub, graphs[1].Hub, 'each handset has its own Hub module');
});

after(async () => { await Promise.all(servers.map(server => server.close())); });

class SilentAudio {
  paused = true;
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

function devicePair(t, hostCard = 'blocks', guestCard = hostCard) {
  const devices = [createTestDevice(), createTestDevice()];
  const sent = [];
  const restore = [];
  let active = devices[0];
  let frame = 60;
  function override(object, key, descriptor) {
    const previous = Object.getOwnPropertyDescriptor(object, key);
    Object.defineProperty(object, key, { configurable: true, ...descriptor });
    restore.push(() => previous ? Object.defineProperty(object, key, previous) : delete object[key]);
  }
  t.after(() => {
    try {
      for (const device of devices) device.cleanup?.();
    } finally {
      for (const undo of restore.reverse()) undo();
    }
  });
  const now = () => frame * 1000 * STEP;
  for (const [key, get] of Object.entries({
    window: () => active.win, document: () => active.doc, localStorage: () => active.storage,
    addEventListener: () => active.listen, devicePixelRatio: () => 1, Audio: () => SilentAudio,
  })) override(globalThis, key, { get });
  override(performance, 'now', { value: now });
  override(Date, 'now', { value: () => 1_700_000_000_000 + Math.floor(now()) });
  const entropy = new Map([[devices[0], 1234], [devices[1], 6789]]);
  override(Math, 'random', { value: () => {
    const next = (Math.imul(entropy.get(active), 1664525) + 1013904223) >>> 0;
    entropy.set(active, next);
    return next / 0x1_0000_0000;
  } });

  function boot(device, modules, name, initialCard) {
    active = device;
    const { duel, Engine, Renderer, AudioBus, PenInput, GAMES, Hub, Title, SkyDrifter, TiltRacer, NeonBlocks } = modules;
    const inbox = [];
    const nativeCalls = [];
    // Hub показывает air-игры только на известных моделях Samsung, поэтому
    // тестовому устройству нужен поддерживаемый Build.MODEL в User-Agent.
    device.win.navigator = { userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36' };
    device.win.NearbyNative = {
      start: name => nativeCalls.push(['start', name]),
      answer: (id, accept) => nativeCalls.push(['answer', id, accept]),
      send(json) {
        inbox.push(json);
        sent.push({ from: device, json });
      },
    };
    // Set each player's last-selected card just as the persisted Hub does.
    const hubIndex = GAMES.findIndex(game => game.id === initialCard);
    assert.ok(hubIndex >= 0);
    device.storage.setItem('spen-arcade-v1', JSON.stringify({ hubIndex, sound: false, music: false, haptics: false }));
    const input = new PenInput(device.canvas);
    const renderer = new Renderer(device.canvas);
    const engine = new Engine(input, renderer, new AudioBus());
    const rounds = [];
    engine.register(new Hub()).register(new Title());
    for (const scene of [new SkyDrifter(), new TiltRacer(), new NeonBlocks(), new modules.Regatta()]) {
      // Observe every real round reset, including two resets during a single frame.
      const shell = scene.shell;
      const begin = shell.begin.bind(shell);
      shell.begin = (...args) => {
        rounds.push({ game: scene.name, seed: duel.seed });
        return begin(...args);
      };
      engine.register(scene);
    }
    engine.switchTo('hub');

    const labels = () => {
      active = device;
      const texts = [];
      const ctx2d = renderer.ctx;
      const previous = ctx2d.fillText;
      ctx2d.fillText = (text, x, y) => texts.push({ text, x, y });
      try {
        if (engine.current.shell) engine.current.shell.render(engine.ctx);
        else engine.current.render(engine.ctx, 1);
      } finally {
        ctx2d.fillText = previous;
      }
      return texts;
    };
    return Object.assign(device, {
      name, duel, rounds, inbox, nativeCalls,
      getScene: () => engine.ctx.scene,
      phase: () => engine.current.shell?.phase,
      zoom: () => renderer.camZoom,
      native(event) { active = device; device.win.__spen.onNearby(JSON.stringify(event)); },
      search() { active = device; duel.search(); },
      back() { active = device; assert.equal(device.win.__spen.onBack(), 'handled'); },
      press() { active = device; device.win.__spen.onEvent('button_tap', 0); },
      hasLabel(text) { return labels().some(label => label.text === text); },
      tap(text) {
        const label = labels().find(label => label.text === text);
        assert.ok(label, `${name}: expected button ${text}`);
        for (const type of ['pointerdown', 'pointerup']) {
          device.canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), {
            pointerType: 'touch', pointerId: 1, isPrimary: true, button: 0,
            buttons: type === 'pointerdown' ? 1 : 0, pressure: 0.5,
            clientX: label.x, clientY: label.y,
          }));
        }
      },
      finish(score) {
        active = device;
        assert.equal(this.phase(), 'playing');
        // Supply a final score at the game's normal Shell boundary; real Shell sends done.
        engine.current.shell.finish(engine.ctx, { title: 'Round over', score });
      },
      tick() { active = device; input.sample(STEP); engine.current.update(engine.ctx, STEP); },
      cleanup() {
        active = device;
        this.native({ t: 'disconnected' });
        engine.current?.exit?.(engine.ctx);
      },
    });
  }

  const host = boot(devices[0], graphs[0], 'Host', hostCard);
  const guest = boot(devices[1], graphs[1], 'Guest', guestCard);
  const deliver = (from, json) => {
    assert.equal(typeof json, 'string', 'native transport carries serialized messages');
    (from === host ? guest : host).native({ t: 'msg', d: json });
  };
  const drain = (from, packets = from.inbox.splice(0)) => {
    for (const json of packets) deliver(from, json);
  };
  const step = (count = 1, forward = true) => {
    for (let i = 0; i < count; i++) {
      frame++;
      host.tick();
      guest.tick();
      if (!forward) continue;
      // Snapshot both outboxes so replies wait for the next frame, preserving FIFO both ways.
      const fromGuest = guest.inbox.splice(0);
      drain(host);
      drain(guest, fromGuest);
    }
  };
  const connect = () => {
    host.search();
    guest.search();
    host.native({ t: 'connected', id: 'guest', name: guest.name, host: true });
    guest.native({ t: 'connected', id: 'host', name: host.name, host: false });
    assert.ok(host.duel.connected && guest.duel.connected);
    step(24); // Hub accepts the pen button after its entry animation.
  };
  const messages = (type) => sent.map(({ from, json }) => ({ from, json, packet: JSON.parse(json) }))
    .filter(({ packet }) => packet.t === type);
  return {
    host, guest, connect, step, drain, deliver, messages,
    scenes: () => devices.map(device => device.getScene()),
    phases: () => devices.map(device => device.phase()),
    startBlocks() {
      connect();
      host.press();
      step(220);
      assert.deepEqual(this.scenes(), ['blocks', 'blocks']);
      assert.deepEqual(this.phases(), ['playing', 'playing']);
    },
  };
}

it('crossed starts on different Hub cards open exactly the host-committed game', t => {
  const pair = devicePair(t, 'sky', 'race');
  const { host, guest } = pair;
  pair.connect();
  host.press();
  guest.press(); // Both buttons are pressed before exchanging either message.
  assert.deepEqual(pair.scenes(), ['hub', 'hub']);
  assert.deepEqual(pair.messages('start_request').map(m => [m.from.name, m.packet.game]), [['Guest', 'race']]);
  pair.step(40);

  const commits = pair.messages('start');
  assert.deepEqual(commits.map(m => [m.from.name, m.packet.game]), [['Host', 'sky']]);
  const [commit] = commits;
  assert.ok(commit.packet.round > 0);
  assert.deepEqual(pair.scenes(), ['sky', 'sky']);
  assert.deepEqual(host.rounds, [{ game: 'sky', seed: commit.packet.seed }]);
  assert.deepEqual(guest.rounds, host.rounds);
});

it('crossed replay and duplicate wire deliveries reset the game once per handset', t => {
  const pair = devicePair(t);
  const { host, guest } = pair;
  pair.startBlocks();
  host.finish(16);
  guest.finish(11);
  pair.step(30);
  assert.ok(host.duel.oppDone && guest.duel.oppDone, 'both old results reached the opponent');
  const first = host.rounds[0];
  guest.press(); // Request from the pen; the host independently presses Replay on the card.
  host.tap('ЕЩЁ РАЗ');
  assert.equal(guest.rounds.length, 1, 'the guest must wait for the host commit');
  pair.step(10);

  const commits = pair.messages('restart');
  assert.deepEqual(commits.map(m => m.from.name), ['Host']);
  const [commit] = commits;
  const requests = pair.messages('restart_request');
  assert.deepEqual(requests.map(m => m.from.name), ['Guest']);
  const [request] = requests;
  assert.ok(commit.packet.round > request.packet.round);
  assert.notEqual(commit.packet.seed, first.seed);
  assert.deepEqual(pair.phases(), ['countdown', 'countdown']);
  assert.deepEqual(host.rounds, [first, { game: 'blocks', seed: commit.packet.seed }]);
  assert.deepEqual(guest.rounds, host.rounds);

  pair.deliver(guest, request.json);
  pair.deliver(host, commit.json);
  pair.step(200);
  assert.equal(pair.messages('restart').length, 1);
  assert.deepEqual([host.rounds.length, guest.rounds.length], [2, 2]);
  assert.deepEqual(pair.phases(), ['playing', 'playing']);
});

it('ignores the old done sent before the guest sees a rematch, but accepts the new done', t => {
  const pair = devicePair(t);
  const { host, guest } = pair;
  pair.startBlocks();
  host.finish(7);
  pair.step(30);
  host.tap('ЕЩЁ РАЗ');
  guest.finish(987); // The rematch commit is still waiting in the host's outbox.
  const [stale] = pair.messages('done').filter(m => m.from === guest);
  assert.equal(stale?.packet.s, 987, 'the guest finished and sent a result in the old round');
  pair.step(1, false); // Host applies the rematch; leave both directions at the wire boundary.
  assert.deepEqual(pair.phases(), ['countdown', 'over']);
  assert.deepEqual([host.rounds.length, guest.rounds.length], [2, 1]);
  pair.drain(guest); // Keep FIFO; deliver the guest's old result before the opposite-direction commit.
  assert.equal(host.duel.oppDone, false);
  assert.equal(host.duel.oppScore, 0);

  pair.step(220);
  assert.deepEqual(pair.phases(), ['playing', 'playing']);
  guest.finish(37);
  pair.step();
  assert.equal(host.duel.oppDone, true, 'a result for the new round is still delivered');
  assert.equal(host.duel.oppScore, 37);
});

it('host pause → Menu returns both players to Hub and the link supports a fresh guest launch', t => {
  const pair = devicePair(t);
  const { host, guest } = pair;
  pair.startBlocks();
  host.back();
  assert.equal(host.phase(), 'paused');
  host.tap('В МЕНЮ');
  assert.deepEqual(pair.scenes(), ['hub', 'blocks']);
  pair.step(3);
  assert.deepEqual(pair.scenes(), ['hub', 'hub'], 'the guest does not stay in a stranded game');
  assert.deepEqual(pair.messages('leave').map(m => m.from.name), ['Host']);
  assert.ok(host.duel.connected && guest.duel.connected, 'leave the match, not the Nearby link');
  assert.deepEqual([host.duel.activeGame, guest.duel.activeGame], ['', '']);

  pair.step(24);
  guest.press();
  pair.step(220);
  assert.deepEqual(pair.scenes(), ['blocks', 'blocks']);
  assert.deepEqual(pair.phases(), ['playing', 'playing']);
  assert.deepEqual([host.rounds.length, guest.rounds.length], [2, 2]);
  assert.deepEqual(guest.rounds, host.rounds);
  assert.notEqual(host.rounds[0].seed, host.rounds[1].seed);
});

it('a paired player on Title joins the committed Regatta heat without pressing Play', t => {
  const pair = devicePair(t, 'regatta');
  pair.connect();
  pair.guest.back();
  assert.deepEqual(pair.scenes(), ['hub', 'title']);
  pair.host.press();
  pair.step(240);
  assert.deepEqual(pair.scenes(), ['regatta', 'regatta']);
  assert.deepEqual(pair.phases(), ['playing', 'playing']);
  assert.equal(pair.host.rounds.length, 1);
  assert.deepEqual(pair.guest.rounds, pair.host.rounds);
});

it('disconnect cancels the Hub launch animation and a start queued while the other player is on Title', t => {
  const pair = devicePair(t);
  const { host, guest } = pair;
  pair.connect();
  guest.back();
  assert.deepEqual(pair.scenes(), ['hub', 'title']);
  host.press();
  pair.step(1); // Commit delivered, before the guest's next Title update.
  assert.deepEqual(pair.scenes(), ['hub', 'title']);
  assert.ok(host.duel.activeMatch, 'host has a committed launch');
  assert.equal(guest.duel.activeGame, 'blocks', 'the real commit reached the inactive guest Hub');
  host.native({ t: 'disconnected', id: 'guest' });
  guest.native({ t: 'disconnected', id: 'host' });
  pair.step(48);
  assert.deepEqual(pair.scenes(), ['hub', 'title'], 'disconnect cancelled the pending host launch');
  guest.press(); // Play on Title, not a selection of a game on Hub.
  pair.step(64);
  assert.deepEqual(pair.scenes(), ['hub', 'hub']);
  assert.deepEqual([host.rounds.length, guest.rounds.length], [0, 0], 'no abandoned game started solo');
  assert.deepEqual([host.duel.activeGame, guest.duel.activeGame], ['', '']);
  assert.ok(!host.duel.connected && !guest.duel.connected);
});

it('a native rejection clears only the matching invitation and Hub does not reopen it', t => {
  const pair = devicePair(t);
  const { guest } = pair;
  guest.search();
  guest.native({ t: 'invite', id: 'failed', name: 'Failed peer' });
  pair.step();
  assert.ok(guest.hasLabel('ПРИНЯТЬ'));
  guest.native({ t: 'rejected', id: 'other' });
  pair.step();
  assert.ok(guest.hasLabel('ПРИНЯТЬ'), 'an unrelated rejection cannot remove this invitation');
  guest.native({ t: 'rejected', id: 'failed' });
  guest.back();
  pair.step(2);
  assert.ok(!guest.hasLabel('ПРИНЯТЬ'), 'the failed prompt cannot reappear on the next Hub update');
  assert.equal(guest.duel.incoming, null);

  guest.native({ t: 'invite', id: 'fresh', name: 'Fresh peer' });
  pair.step();
  guest.tap('ПРИНЯТЬ');
  assert.deepEqual(guest.nativeCalls, [['start', guest.duel.myName], ['answer', 'fresh', true]]);
});
