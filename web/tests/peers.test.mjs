import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { openPeerRig } from './peer-fixture.mjs';

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const point = ({ x, y }) => ({ x, y });
function near(actual, expected, tolerance, label) {
  assert.ok(Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= tolerance,
    `${label}: ${actual} vs ${expected} (tolerance ${tolerance})`);
}
const center = box => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });
const penAt = (p, kind, { x, y }, pressure) => p.pen(kind, x / p.ctx.w, y / p.ctx.h, pressure);

// Inspect the model used by rendering, not packet counts. The nitro approach
// below stages only the guest's initial coordinates; input, collisions, power-
// up grants, round outcomes and all network messages come from the real games.
describe('linked peers through real arcade scenes', { concurrency: false }, () => {
  let rig;
  before(async () => { rig = await openPeerRig(); });
  after(async () => { await rig?.close(); });

  function scene(name, description, exercise) {
    it(description, t => rig.play(name, (pair) => {
      exercise(pair, t);
      pair.host.draw();
      pair.guest.draw();
    }));
  }

  scene('SkyDrifter', 'Sky Drifter mirrors moving planes and the guest’s boost and release', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    const hStart = h.px, gStart = g.px;
    guest.key('Space', true);
    step(30);
    assert.ok(g.px > gStart + 130 && g.boosting, 'guest actually accelerated and flew');
    assert.ok(h.px > hStart + 90 && !h.boosting, 'host is flying without pressing boost');
    assert.equal(h.rival.boost, true, 'host sees the guest boost');
    assert.equal(g.rival.boost, false, 'guest sees the unboosted host');
    assert.ok(h.rival.x > gStart + 100 && g.rival.x > hStart + 60, 'both visible rivals move');
    near(h.rival.x, g.px, 85, 'guest plane on host');
    near(g.rival.x, h.px, 65, 'host plane on guest');
    guest.key('Space', false);
    until(() => !g.boosting && !h.rival.boost, 10, 'the host sees the guest stop boosting');
  });

  scene('SkyDrifter', 'Sky Drifter guest consumes a ring before the host can reach it', ({ host, guest, step }, t) => {
    const h = host.scene, g = guest.scene;
    const ring = g.rings.find(r => !r.taken && r.x > g.px + 80);
    assert.ok(ring, 'a ring ahead on the generated guest course');
    const remote = h.rings.find(r => r.x === ring.x && r.y === ring.y);
    assert.ok(remote && !remote.taken, 'the same collectible is available on the host');
    const combo = g.combo, hostCombo = h.combo;

    // Fly from the actual spawn. Boost to beat the host; feather pitch with
    // the desktop controls to line up with the ring on this seeded course.
    guest.key('Space', true);
    let tick = 0;
    for (; tick < 200 && g.px < ring.x + 25 && !ring.taken && g.alive; tick++) {
      const pitch = Math.atan2(ring.y - g.py, Math.max(18, ring.x - g.px));
      const error = pitch - g.leverY * 1.15;
      guest.key('ArrowDown', error > 0.035);
      guest.key('ArrowUp', error < -0.035);
      step();
    }
    guest.key('Space', false); guest.key('ArrowDown', false); guest.key('ArrowUp', false);
    step(2); // The host must receive the contact and return the award.
    assert.ok(h.px < ring.x - 30, 'host has not flown through the ring itself');
    assert.ok(ring.taken && remote.taken, 'same ring removed from both courses');
    assert.equal(g.combo, combo + 1, 'host confirmed the pickup for the guest');
    assert.equal(h.combo, hostCombo, 'host did not also receive the pickup');
    t.diagnostic(`Ring x=${ring.x}: guest/host taken=${ring.taken}/${remote.taken}, host x=${h.px.toFixed(1)}, guest combo ${combo}→${g.combo} after ${tick} flight frames`);
  });

  scene('TiltRacer', 'Tilt Racer updates each rendered ghost from the other driver’s acceleration', ({ host, guest, step }) => {
    const h = host.scene, g = guest.scene;
    const hStart = point(h), gStart = point(g);
    assert.deepEqual(h.track.slice(0, 12), g.track.slice(0, 12), 'the same seeded track');
    guest.key('Space', true);
    step(28);
    assert.ok(distance(g, gStart) > 35, 'the guest drove off the grid');
    assert.ok(h.ghost && distance(h.ghost, gStart) > 24, 'the host sees that movement');
    guest.key('Space', false);
    host.key('Space', true);
    step(28);
    host.key('Space', false);
    assert.ok(distance(h, hStart) > 35, 'the host drove away too');
    assert.ok(g.ghost && distance(g.ghost, hStart) > 24, 'the guest sees the host drive');
    assert.ok(h.ghost.speed > 50 && g.ghost.speed > 50, 'both ghosts show moving cars');
    assert.ok(distance(h.ghost, g) < 42 && distance(g.ghost, h) < 42, 'ghosts follow the correct cars');
  });

  scene('TiltRacer', 'Tilt Racer guest consumes a shared nitro and gets the boost, not the host', ({ host, guest, step, until }, t) => {
    const h = host.scene, g = guest.scene;
    const i = g.powerups.findIndex(p => p.kind === 'nitro');
    assert.ok(i >= 0, 'a nitro pickup exists on the generated track');
    const nitro = g.powerups[i], remote = h.powerups[i];
    assert.deepEqual(point(nitro), point(remote));
    assert.equal(remote.kind, 'nitro');
    assert.equal(nitro.rev, 0); assert.equal(remote.rev, 0);

    // Start the stationary guest outside the pickup radius, facing it. No
    // throttle, velocity, pickup flags or field on the host are staged.
    g.x = nitro.x - 65 * Math.cos(g.heading);
    g.y = nitro.y - 65 * Math.sin(g.heading);
    step(4);
    near(distance(g, nitro), 65, 0.5, 'guest stays outside the pickup without gas');
    assert.equal(g.nitroT + h.nitroT, 0);
    assert.ok(distance(h, remote) > 40);
    guest.key('Space', true);
    until(() => g.nitroT > 0 && remote.rev === 1 && nitro.rev === 1, 36,
      'guest drives into nitro, host removes it and confirms the guest’s boost');
    guest.key('Space', false);
    assert.ok(distance(g, nitro) < 34 && distance(h, remote) > 40, 'only guest made contact');
    assert.equal(h.nitroT, 0, 'the host cannot also use this pickup');
    t.diagnostic(`Nitro #${i}: guest/host revision=${nitro.rev}/${remote.rev}, seconds of boost=${g.nitroT.toFixed(2)}/${h.nitroT.toFixed(2)}, guest distance=${distance(g, nitro).toFixed(1)}`);
  });

  scene('BirdHunt', 'Bird Hunt mirrors both sights and the host-authorized guest shot', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    const before = g.ax;
    host.key('ArrowRight', true); guest.key('ArrowLeft', true);
    step(15);
    host.key('ArrowRight', false); guest.key('ArrowLeft', false);
    step(18);
    assert.ok(h.ax > before + 65 && g.ax < before - 65, 'the two players aimed in different directions');
    near(h.peer.ax * h.arenaW, g.ax, 3, 'host sees the guest aim');
    near(g.peer.ax * g.arenaW, h.ax, 3, 'guest sees the host aim');
    assert.ok(h.birds.length > 0);
    assert.deepEqual(g.birds.map(b => b.kind), h.birds.map(b => b.kind), 'both peers see the same flock');
    near(g.birds[0].x, h.birds[0].x, 20, 'first bird on the guest');
    assert.equal(h.pellets.length + g.pellets.length, 0);
    const tracer = s => s.pellets.find(p => p.shot.player === 'p2');
    guest.key('Space', true);
    step();
    guest.key('Space', false);
    until(() => tracer(h) && tracer(g), 8, 'guest fired and received the authoritative tracer');
    assert.ok(h.peer.muzzle > 0 && g.muzzle > 0, 'both render the guest shot');
    const hp = tracer(h), gp = tracer(g);
    near(gp.vx, hp.vx, 1, 'tracer direction x');
    near(gp.vy, hp.vy, 1, 'tracer direction y');
    near(hp.shot.ax, g.ax, 2, 'shot followed the guest sight');
  });

  scene('InkRunes', 'Ink Runes recognizes the guest’s air-drawn circle and shields both cores', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    const { w, h: height } = guest.ctx;
    const radius = 64;
    guest.pen('move', 0.5, 0.5 - radius / height);
    step(18); // Move to the top of the circle before pressing the button.
    assert.equal(h.shield + g.shield, 0);
    guest.key('Space', true);
    step();
    for (let i = 1; i <= 40; i++) {
      const a = i / 40 * Math.PI * 2 - Math.PI / 2;
      guest.pen('move', 0.5 + Math.cos(a) * radius / w, 0.5 + Math.sin(a) * radius / height);
      step();
    }
    assert.equal(h.coop.cursor?.drawing, true, 'host sees the guest drawing in progress');
    step(4);
    guest.key('Space', false);
    until(() => h.shield > 0 && g.shield > 0, 18, 'the real stroke cast a shared shield');
    near(h.shield, g.shield, 0.1, 'same shield charge');
    const ring = h.fx.find(f => f.kind === 'ring');
    assert.ok(ring && g.fx.some(f => f.kind === 'ring' && f.radius === ring.radius && distance(f, ring) < 2),
      'the guest receives the authoritative spell effect');
  });

  function withCanvasTransform(peer, onDraw) {
    const r = peer.ctx.r;
    const g = r.ctx;
    const orig = {
      save: g.save, restore: g.restore, setTransform: g.setTransform,
      transform: g.transform, translate: g.translate, rotate: g.rotate, scale: g.scale,
    };
    let m = [1, 0, 0, 1, 0, 0];
    const stack = [];
    const mul = (a, b) => [
      a[0] * b[0] + a[2] * b[1],
      a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3],
      a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4],
      a[1] * b[4] + a[3] * b[5] + a[5],
    ];
    const pt = (x, y) => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });
    g.save = () => { stack.push([...m]); orig.save(); };
    g.restore = () => { m = stack.pop() ?? m; orig.restore(); };
    g.setTransform = (a, b, c, d, e, f) => { m = [a, b, c, d, e, f]; orig.setTransform(a, b, c, d, e, f); };
    g.transform = (a, b, c, d, e, f) => { m = mul(m, [a, b, c, d, e, f]); orig.transform(a, b, c, d, e, f); };
    g.translate = (x, y) => { m = mul(m, [1, 0, 0, 1, x, y]); orig.translate(x, y); };
    g.rotate = rad => { const c = Math.cos(rad), s = Math.sin(rad); m = mul(m, [c, s, -s, c, 0, 0]); orig.rotate(rad); };
    g.scale = (sx, sy) => { m = mul(m, [sx, 0, 0, sy, 0, 0]); orig.scale(sx, sy); };
    const cleanup = onDraw(r, () => m, pt);
    try { peer.draw(); } finally {
      cleanup();
      Object.assign(g, orig);
    }
  }

  function captureInkRunesPartnerCursor(peer) {
    let cursor = null;
    withCanvasTransform(peer, (r, _getM, pt) => {
      const ring = r.ring;
      r.ring = function (x, y, rad, color, width) {
        if (color === '#d8c8ff' && (rad === 7 || rad === 10)) {
          const p = pt(x, y);
          cursor = { x: p.x / r.dpr, y: p.y / r.dpr };
        }
        return ring.call(r, x, y, rad, color, width);
      };
      return () => { r.ring = ring; };
    });
    return cursor;
  }

  it('Ink Runes smooths the partner cursor on frames between 50ms snapshots', () => {
    const deliveredFrames = new Set();
    let frameIndex = 0;
    return rig.play('InkRunes', ({ host, guest, step, until }) => {
      until(() => host.scene.shell.phase === 'playing', 90, 'countdown over');
      guest.pen('move', 0.2, 0.5);
      step(8);
      const initial = captureInkRunesPartnerCursor(host);
      assert.ok(initial, 'host renders the initial partner cursor');

      const positions = [initial];
      let interSnapshotMoves = 0;
      let quietFrames = 0;
      for (let i = 1; i <= 15; i++) {
        frameIndex = i;
        guest.pen('move', 0.2 + i * 0.035, 0.5);
        step(1);
        const pos = captureInkRunesPartnerCursor(host);
        assert.ok(pos, `partner cursor rendered on frame ${i}`);
        if (!deliveredFrames.has(i)) {
          quietFrames++;
          if (distance(pos, positions.at(-1)) > 0.2) interSnapshotMoves++;
        }
        positions.push(pos);
      }
      assert.ok(quietFrames >= 6, 'multiple frames occurred between 50ms state snapshots');
      assert.equal(interSnapshotMoves, quietFrames,
        'partner cursor draw coordinates advance on every frame between 50ms snapshots');
      assert.ok(positions.at(-1).x > initial.x + 150, 'partner cursor tracked across the screen');
    }, {
      stateLink: {
        onDeliver({ toRole }) {
          if (toRole === 'host' && frameIndex > 0) deliveredFrames.add(frameIndex);
        },
      },
    });
  });

  scene('MarbleMaze', 'Marble Maze moves the remote marble on the shared maze, not the idle host marble', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    assert.deepEqual(g.segs, h.segs, 'same walls on both devices');
    const first = point(h.p1), second = point(h.p2);
    guest.key('ArrowRight', true); guest.key('ArrowUp', true);
    until(() => distance(h.p2, second) > 0.12 && distance(g.p2, second) > 0.12, 34,
      'guest tilt moves the guest marble on both views');
    guest.key('ArrowRight', false); guest.key('ArrowUp', false);
    step(4);
    assert.ok(distance(h.p2, g.p2) < 0.32, 'guest marble tracks its authoritative position');
    assert.ok(distance(h.p1, first) < 0.02 && distance(g.p1, first) < 0.02, 'idle marble stays put');
  });

  scene('NeonBlocks', 'Neon Blocks mirrors both paddles and a brick broken by a real serve', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    const start = h.paddle.x;
    guest.key('ArrowRight', true); host.key('ArrowLeft', true);
    step(19);
    guest.key('ArrowRight', false); host.key('ArrowLeft', false);
    step(23);
    assert.ok(g.paddle.x > start + 90 && h.paddle.x < start - 90, 'players steered different paddles');
    near(h.rivalX, g.paddle.x, 4, 'host shows guest paddle');
    near(g.rivalX, h.paddle.x, 4, 'guest shows host paddle');
    assert.ok(h.balls[0]?.stuck && g.balls[0]?.stuck, 'both see the ball before the serve');
    const hp = s => s.bricks.map(b => b.hp);
    const before = hp(h);
    assert.ok(before.length > 0 && before.every(v => v > 0));
    assert.deepEqual(hp(g), before);
    host.key('Space', true);
    step();
    host.key('Space', false);
    until(() => h.balls.some(b => !b.stuck) && g.balls.some(b => !b.stuck), 10, 'both see the launched ball');
    until(() => h.bricks.some(b => b.hp === 0) && g.bricks.some(b => b.hp === 0), 100, 'the ball broke a brick on both courts');
    assert.deepEqual(hp(g), hp(h), 'the same tiles were damaged');
  });

  scene('MoonCourier', 'Moon Courier takes off with only the guest’s engine and mirrors the flight', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    const startY = h.y, fuel = h.fuel;
    assert.ok(h.landed && g.landed);
    assert.deepEqual(g.pads, h.pads, 'same landing sites');
    guest.key('Space', true);
    step(30);
    for (const lander of [h, g]) {
      assert.ok(lander.thrustR && !lander.thrustL, 'only the guest engine is firing');
      assert.ok(!lander.landed && lander.y < startY - 7 && lander.vy < 0, 'the shared lander gained altitude');
      assert.ok(lander.fuel < fuel - 0.5, 'the real engine used fuel');
    }
    near(g.y, h.y, 5, 'shared altitude');
    near(g.fuel, h.fuel, 1.5, 'shared remaining fuel');
    guest.key('Space', false);
    until(() => !h.thrustR && !g.thrustR, 12, 'guest release shuts down the engine on both peers');
  });

  function captureFlightPreview(peer) {
    const g = peer.ctx.r.ctx;
    const orig = {
      beginPath: g.beginPath, moveTo: g.moveTo, lineTo: g.lineTo,
      arc: g.arc, setLineDash: g.setLineDash, stroke: g.stroke,
    };
    let current = [], dash = [], arcAt = null, preview = null, touchdown = null;
    g.beginPath = () => { current = []; arcAt = null; };
    g.moveTo = (x, y) => { current.push({ x, y }); };
    g.lineTo = (x, y) => { current.push({ x, y }); };
    g.arc = (x, y) => { arcAt = { x, y }; };
    g.setLineDash = pattern => { dash = pattern; };
    g.stroke = () => {
      if (dash.length > 0 && current.length > 1) preview = current.map(point);
      else if (preview && dash.length === 0 && arcAt) touchdown = point(arcAt);
    };
    try { peer.draw(); } finally { Object.assign(g, orig); }
    return { points: preview ?? [], touchdown };
  }

  scene('MoonCourier', 'Moon Courier renders identical coasting landing preview whether throttle is held or released', ({ host, guest, step }) => {
    const h = host.scene;
    const startY = h.y;
    host.key('Space', true);
    step(18);
    assert.ok(!h.landed && h.y < startY - 2 && Math.abs(h.vx) > 1, 'airborne with lateral motion');
    assert.ok(h.thrusting && host.ctx.pen.button, 'throttle is actively held');

    const held = captureFlightPreview(host);
    assert.ok(held.points.length >= 10, 'nonempty projected landing path');
    assert.ok(held.touchdown, 'touchdown marker rendered');
    const start = held.points[0], mid = held.points[Math.floor(held.points.length / 2)], end = held.points.at(-1);
    near(held.touchdown.x, end.x, 1e-6, 'touchdown x matches path end');
    near(held.touchdown.y, end.y, 1e-6, 'touchdown y matches path end');
    assert.ok(Math.abs(end.x - start.x) > 1 && end.y > start.y, 'coast projects laterally toward terrain');
    assert.ok(Math.abs((end.x - start.x) * (mid.y - start.y) - (end.y - start.y) * (mid.x - start.x)) > 1, 'coast trajectory is curved');

    host.key('Space', false);
    guest.key('Space', false);
    host.ctx.input.sample(1 / 60);
    h.thrustL = h.thrustR = h.thrusting = false;
    assert.ok(!host.ctx.pen.button && !h.thrusting, 'throttle released at identical motion state');

    const released = captureFlightPreview(host);
    assert.deepEqual(released.points, held.points, 'all projected points match with throttle held vs released');
    assert.deepEqual(released.touchdown, held.touchdown, 'touchdown point matches with throttle held vs released');

    const vxBefore = h.vx, vyBefore = h.vy;
    host.key('Space', true);
    guest.key('Space', true);
    step(10);
    assert.ok(Math.hypot(h.vx - vxBefore, h.vy - vyBefore) > 1, 'real thrust changes actual velocity');
    const updated = captureFlightPreview(host);
    assert.ok(updated.points.length >= 10 && updated.touchdown, 'updated forecast rendered');
    assert.notDeepEqual(updated.points, held.points, 'forecast updates when velocity changes');
    assert.ok(distance(updated.touchdown, held.touchdown) > 1, 'touchdown shifts when velocity changes');
  });

  function captureMoonCourierDraw(peer) {
    let cargoScreen = null, cargoWorld = null, angle = null, p1Pod = null, p2Pod = null;
    withCanvasTransform(peer, (r, getM, pt) => {
      const { roundRect, circle } = r;
      r.roundRect = (x, y, w, h, rad, color, stroke) => {
        if (color === '#ffcc00' && w === 10 && h === 8) {
          const m = getM();
          const s = pt(x + w / 2, y + h / 2);
          cargoScreen = s;
          cargoWorld = {
            x: (s.x / r.dpr - r.width / 2 - r.shakeX) / r.camZoom + r.camX,
            y: (s.y / r.dpr - r.height / 2 - r.shakeY) / r.camZoom + r.camY,
          };
          angle = Math.atan2(m[1], m[0]);
        }
        return roundRect.call(r, x, y, w, h, rad, color, stroke);
      };
      r.circle = (x, y, rad, color) => {
        if (rad === 3.2) {
          if (color === '#00e5ff') p1Pod = pt(x, y);
          else if (color === '#ffb347') p2Pod = pt(x, y);
        }
        return circle.call(r, x, y, rad, color);
      };
      return () => { r.roundRect = roundRect; r.circle = circle; };
    });
    return cargoScreen ? { cargoScreen, cargoWorld, angle, p1Pod, p2Pod } : null;
  }

  scene('MoonCourier', 'Moon Courier ignores both pens’ motion and banks independently per side button', ({ host, guest, step, until }) => {
    host.win.SPenNative = { pollState: () => '{"connected":true}' };
    step(240);
    assert.equal(host.scene.shell.phase, 'playing', 'an idle button-only pilot does not pause');
    delete host.win.SPenNative;
    const startDraw = captureMoonCourierDraw(host);
    assert.ok(startDraw, 'host draws initial craft');

    // Fire both engines equally while sweeping both pens horizontally.
    host.key('Space', true);
    guest.key('Space', true);
    for (let i = 0; i < 4; i++) {
      host.pen('move', 0.2 + i * 0.2, 0.5);
      guest.pen('move', 0.8 - i * 0.2, 0.5);
      step(6);
    }
    const dualHost = captureMoonCourierDraw(host);
    const dualGuest = captureMoonCourierDraw(guest);
    assert.ok(dualHost && dualGuest, 'both peers draw airborne craft');
    assert.ok(dualHost.cargoWorld.y < startDraw.cargoWorld.y - 5, 'craft lifted off');
    near(dualHost.angle, 0, 0.05, 'host draw angle unaffected by both pens’ motion');
    near(dualGuest.angle, 0, 0.05, 'guest draw angle unaffected by both pens’ motion');
    assert.ok(Math.abs(dualHost.cargoWorld.x - startDraw.cargoWorld.x) < 10,
      'both engines together do not translate the craft off the pad');

    // Left engine only (host button) banks positively.
    guest.key('Space', false);
    step(16);
    const leftHost = captureMoonCourierDraw(host);
    const leftGuest = captureMoonCourierDraw(guest);
    assert.ok(leftHost.angle > 0.08 && leftGuest.angle > 0.08,
      `left button banks both rendered craft positively (${leftHost.angle}, ${leftGuest.angle})`);
    assert.ok(leftHost.p1Pod.y < leftHost.p2Pod.y && leftGuest.p1Pod.y < leftGuest.p2Pod.y,
      'left pod rises above right pod on both renders');

    // Right engine only (guest button) banks negatively past neutral.
    host.key('Space', false);
    guest.key('Space', true);
    step(36);
    guest.key('Space', false);
    const rightHost = captureMoonCourierDraw(host);
    const rightGuest = captureMoonCourierDraw(guest);
    assert.ok(rightHost.angle < -0.08 && rightGuest.angle < -0.08,
      `right button banks both rendered craft negatively (${rightHost.angle}, ${rightGuest.angle})`);
    assert.ok(rightHost.p2Pod.y < rightHost.p1Pod.y && rightGuest.p2Pod.y < rightGuest.p1Pod.y,
      'right pod rises above left pod on both renders');

    // Один двигатель уводит корабль вбок: 96 кадров тяги левым, отключение —
    // и модуль разбивается далеко от стартовой площадки.
    guest.key('Space', false);
    step(12);
    host.key('Space', true);
    step(96);
    host.key('Space', false);
    const homeX = host.scene.pads[host.scene.homePad].x;
    until(() => host.scene.dead > 0, 360, 'one engine carries the craft into terrain');
    assert.ok(Math.abs(host.scene.x - homeX) > 100,
      `single-engine flight crashed far from the pad (offset ${Math.abs(host.scene.x - homeX).toFixed(0)})`);
  });

  it('Moon Courier moves the guest hull smoothly between 50ms snapshots and under bounded delay and drop', async () => {
    let stepIdx = 0;
    const delivered = new Set();
    await rig.play('MoonCourier', ({ host, guest, step }) => {
      host.key('Space', true);
      step(22);
      let prev = captureMoonCourierDraw(guest);
      assert.ok(prev, 'guest draws airborne hull');
      let quietFrames = 0;
      let movedQuiet = 0;
      for (let i = 1; i <= 12; i++) {
        stepIdx = i;
        step(1);
        const cur = captureMoonCourierDraw(guest);
        assert.ok(cur, `guest draws hull on frame ${i}`);
        if (!delivered.has(i)) {
          quietFrames++;
          if (distance(cur.cargoWorld, prev.cargoWorld) > 0.05) movedQuiet++;
        }
        prev = cur;
      }
      host.key('Space', false);
      assert.ok(quietFrames >= 5, 'multiple frames occurred between 50ms snapshots');
      assert.equal(movedQuiet, quietFrames,
        'guest hull draw coordinates move on every frame between 50ms snapshots');
    }, {
      stateLink: {
        onDeliver({ toRole }) {
          if (toRole === 'guest' && stepIdx > 0) delivered.add(stepIdx);
        },
      },
    });

    let guestSnapshots = 0;
    await rig.play('MoonCourier', ({ host, guest, step }) => {
      host.key('Space', true);
      step(22);
      let prev = captureMoonCourierDraw(guest);
      assert.ok(prev, 'guest draws hull under delay/drop');
      let maxErr = 0;
      for (let i = 1; i <= 18; i++) {
        step(1);
        const gDraw = captureMoonCourierDraw(guest);
        const hDraw = captureMoonCourierDraw(host);
        assert.ok(gDraw && hDraw, `both draw hull on delayed/dropped frame ${i}`);
        assert.ok(distance(gDraw.cargoWorld, prev.cargoWorld) > 0.05,
          `guest hull keeps moving on frame ${i} despite 2-frame delay and 1/3 packet drop`);
        maxErr = Math.max(maxErr, distance(gDraw.cargoWorld, hDraw.cargoWorld));
        prev = gDraw;
      }
      host.key('Space', false);
      assert.ok(maxErr < 60, `bounded render divergence under delay/drop (${maxErr.toFixed(1)})`);
    }, {
      stateLink: {
        delay: ({ toRole }) => (toRole === 'guest' ? 2 : 0),
        drop: ({ toRole, packet }) => toRole === 'guest' && packet.t === 'state' && ++guestSnapshots % 3 === 0,
      },
    });
  });

  it('Moon Courier plays back ~0.6s queued FIFO burst around 90ms behind host without future timestamps', async () => {
    let queuing = false;
    let releaseFrame = 0;
    let burstDelivered = false;
    await rig.play('MoonCourier', ({ host, guest, step }) => {
      host.key('Space', true);
      step(12);
      const preBurstGuest = captureMoonCourierDraw(guest);
      assert.ok(preBurstGuest, 'guest draws craft before burst');

      const hostHistory = [];
      queuing = true;
      let prevGuest = preBurstGuest;
      for (let i = 0; i < 42 && !burstDelivered; i++) {
        step(1);
        const hDraw = captureMoonCourierDraw(host), gDraw = captureMoonCourierDraw(guest);
        assert.ok(hDraw && gDraw, `both craft visible on queued frame ${i}`);
        hostHistory.push(hDraw);
        if (burstDelivered) assert.ok(gDraw.cargoWorld.y <= prevGuest.cargoWorld.y + 0.1,
          `FIFO delivery rewound the rising hull: y=${prevGuest.cargoWorld.y.toFixed(2)} → ${gDraw.cargoWorld.y.toFixed(2)}`);
        prevGuest = gDraw;
      }
      queuing = false;
      assert.ok(burstDelivered, 'received the queued flight states');

      // On the next simulation ticks the hull follows the host ~90ms (5.4 frames) earlier.
      for (let k = 0; k < 3; k++) {
        step(1);
        const hNow = captureMoonCourierDraw(host);
        assert.ok(hNow, `host draws craft after release ${k}`);
        hostHistory.push(hNow);
        const gDraw = captureMoonCourierDraw(guest);
        assert.ok(gDraw, `guest draws craft after release ${k}`);
        const targetIdx = hostHistory.length - 1 - 5.4;
        const i0 = Math.floor(targetIdx), i1 = Math.ceil(targetIdx);
        const frac = targetIdx - i0;
        const expected = {
          x: hostHistory[i0].cargoWorld.x + (hostHistory[i1].cargoWorld.x - hostHistory[i0].cargoWorld.x) * frac,
          y: hostHistory[i0].cargoWorld.y + (hostHistory[i1].cargoWorld.y - hostHistory[i0].cargoWorld.y) * frac,
        };
        const err = distance(gDraw.cargoWorld, expected);
        assert.ok(err < 5, `guest hull matches host pose ~90ms earlier after burst release (err=${err.toFixed(2)})`);
        assert.ok(distance(gDraw.cargoWorld, preBurstGuest.cargoWorld) > 15,
          'guest hull advances past pre-burst pose after release');
        assert.ok(distance(gDraw.cargoWorld, prevGuest.cargoWorld) > 0.2,
          `guest hull advances smoothly on post-release frame ${k}`);
        prevGuest = gDraw;
      }
      host.key('Space', false);
    }, {
      stateLink: {
        delay({ toRole, packet, frame }) {
          if (!queuing || toRole !== 'guest' || packet.t !== 'state') return 0;
          if (!releaseFrame) releaseFrame = frame + 36;
          return Math.max(0, releaseFrame - frame);
        },
        onDeliver({ toRole, packet, frame, deliveredAt }) {
          if (toRole === 'guest' && packet.t === 'state' && deliveredAt === releaseFrame && deliveredAt > frame) burstDelivered = true;
        },
      },
    });
  });

  it('Moon Courier does not interpolate guest hull across respawn or rematch', () =>
    rig.play('MoonCourier', ({ host, guest, step, until }) => {
      const h = host.scene, g = guest.scene;
      const padStart = captureMoonCourierDraw(host);
      assert.ok(padStart, 'initial pad draw captured');

      // Улететь вбок одним двигателем можно только длинной тягой: короткий
      // импульс возвращает модуль на ту же площадку.
      const crashFar = (burnFrames) => {
        host.key('Space', true);
        step(burnFrames);
        host.key('Space', false);
        until(() => h.dead > 0 && g.dead > 0, 360, 'lander crashes away from pad');
        assert.ok(Math.abs(h.x - padStart.cargoWorld.x) > 100, 'crashed away from home pad');
      };
      crashFar(96);

      // Wait for real respawn back onto the pad; verify immediate snap on first drawn frame.
      until(() => h.dead <= 0 && h.landed && g.dead <= 0 && g.landed, 120, 'lander respawns on pad');
      const respawnHost = captureMoonCourierDraw(host);
      const respawnGuest = captureMoonCourierDraw(guest);
      assert.ok(respawnHost && respawnGuest, 'both draw respawned craft');
      assert.ok(distance(respawnGuest.cargoWorld, respawnHost.cargoWorld) < 2,
        'guest hull snaps to respawn pad without interpolating from crash site');
      near(respawnGuest.angle, 0, 1e-4, 'guest angle resets cleanly on respawn');

      // Exhaust remaining lives to reach the real end screen and trigger a rematch.
      for (let life = 0; life < 2; life++) {
        crashFar(96);
        if (life === 0) until(() => h.dead <= 0 && g.dead <= 0, 120, 'second respawn');
      }
      until(() => h.shell.phase === 'over' && g.shell.phase === 'over', 200, 'both reach end screen');
      step(30); // Screen intentionally ignores input for the first 450 ms.
      host.draw(); guest.draw();
      for (const p of [guest, host]) {
        const replay = center(p.scene.shell.leftBox);
        penAt(p, 'down', replay);
        penAt(p, 'up', replay);
      }
      until(() => h.shell.phase === 'playing' && g.shell.phase === 'playing', 240, 'rematch countdown ends');
      const rematchHost = captureMoonCourierDraw(host);
      const rematchGuest = captureMoonCourierDraw(guest);
      assert.ok(rematchHost && rematchGuest, 'both draw rematch craft');
      assert.ok(distance(rematchGuest.cargoWorld, rematchHost.cargoWorld) < 2,
        'guest hull snaps to rematch pad without interpolating across rounds');
      near(rematchGuest.angle, 0, 1e-4, 'guest angle resets cleanly on rematch');
    }));

  scene('Shoal', 'Luminous Shoal attracts the same fish with the guest lure and clears it on leave', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    until(() => g.fish.length > 0 && g.hostRunning, 18, 'guest received the running reef');
    const middle = { x: g.w / 2, y: (g.waterY + g.floorY) / 2 };
    const fish = g.fish.reduce((a, b) => distance(a, middle) < distance(b, middle) ? a : b);
    const x = fish.x / g.w, y = fish.y / g.h;
    assert.ok(!h.lures[1].active && !g.lures[1].active && h.fish.every(f => f.claim !== 1));
    guest.pen('move', x, y);
    until(() => h.lures[1].active && g.lures[1].active, 16, 'guest hover activates the remote lure');
    near(h.lures[1].x, g.lures[1].x, 2, 'guest lure x');
    near(h.lures[1].y, g.lures[1].y, 2, 'guest lure y');
    const commonFish = () => h.fish.find(f => f.claim === 1 && f.lit > 0.3 &&
      g.fish.some(o => o.id === f.id && o.claim === 1 && o.lit > 0.3));
    until(commonFish, 55, 'the same fish is visibly charmed by the guest on both views');
    guest.pen('leave', x, y);
    step();
    until(() => !g.lures[1].active && !h.lures[1].active, 12, 'the remote lure switches off when the guest pen leaves');
  });

  scene('Echo', 'Echo Sonar catalogs the same fossil for the guest’s real hover-and-dwell', ({ host, guest, until }) => {
    const h = host.scene, g = guest.scene;
    const specimen = g.specimens.find(s => s.role === 'target' && s.owner === -1);
    assert.ok(specimen, 'the guest has a target in the seeded chart');
    const ownsSample = s => s.specimens.find(o => o.id === specimen.id)?.owner;
    assert.equal(ownsSample(h), -1, 'the target starts unclaimed');
    assert.deepEqual(h.specimens.map(point), g.specimens.map(point), 'both see the same seeded chart');
    const { x, y, scale } = g.view;
    penAt(guest, 'move', { x: x + specimen.x * scale, y: y + specimen.y * scale });
    until(() => h.pilots[1].dwell > 0.2 && g.pilots[1].dwell > 0.2, 34, 'the guest probe accumulates dwell on both charts');
    until(() => ownsSample(h) === 1 && ownsSample(g) === 1, 65, 'both lock in the guest find');
    assert.equal(h.targetIdx, 1);
    assert.equal(g.targetIdx, h.targetIdx, 'the charts advance to the same next target');
    assert.ok(g.pings.some(p => distance(p, specimen) < 1), 'guest receives the discovery effect');
  });

  scene('Inlay', 'Kintsugi seals and colors the same seam on both plates from a guest stroke', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    const seam = g.plate.seams[0], original = h.plate.seams[0];
    assert.deepEqual(seam.pts, original.pts);
    assert.equal(seam.sealedS + original.sealedS, 0);
    until(() => g.hostOpen && g.guestRegistered, 18, 'guest pen is admitted by the shared table');
    const { cx, cy, r } = g.layout(guest.ctx.w, guest.ctx.h);
    const trace = (kind, p) => penAt(guest, kind, { x: cx + p.x * r, y: cy + p.y * r }, 0.55);
    trace('down', seam.pts[0]);
    step(2);
    assert.ok(h.traces[1], 'the host admitted a guest contact');
    for (const p of seam.pts.slice(1)) { trace('move', p); step(2); }
    trace('up', seam.pts.at(-1));
    until(() => h.totalSeams === 1 && g.totalSeams === 1, 24, 'host completed the crack and the guest received it');
    assert.ok(seam.sealedS === seam.totalS && original.sealedS === original.totalS);
    assert.ok(original.ink.some(code => code > 32), 'silver ink is owned by the guest');
    assert.deepEqual(seam.ink, original.ink, 'the authoritative goldwork is mirrored cell for cell');
    assert.ok(original.rivets.some(joint => joint.mark === 2));
    assert.deepEqual(seam.rivets.map(r => r.mark), original.rivets.map(r => r.mark), 'same filled rivets');
  });

  scene('Regatta', 'Paper Regatta’s guest flick produces the same gust and moves the boat on both peers', ({ host, guest, step, until }) => {
    const h = host.scene, g = guest.scene;
    until(() => g.hostOpen, 18, 'guest sees an open course');
    const start = point(g.boats[1]), buoy = g.buoys[0];
    assert.deepEqual(g.buoys.map(point), h.buoys.map(point), 'same buoy course');
    const span = distance(start, buoy);
    const ux = (buoy.x - start.x) / span, uy = (buoy.y - start.y) / span;
    const { w, h: height } = guest.ctx;
    const zoom = Math.min(w / g.worldW, height / g.worldH);
    const flick = (kind, length) => penAt(guest, kind, {
      x: w / 2 + (start.x + length * ux - g.worldW / 2) * zoom,
      y: height / 2 + (start.y + length * uy - g.worldH / 2) * zoom,
    }, 0.72);
    assert.ok(Math.hypot(h.boats[1].vx, h.boats[1].vy) < 1 && Math.hypot(g.boats[1].vx, g.boats[1].vy) < 1);
    flick('down', 0); step(2);
    flick('move', 45); step(2);
    flick('move', 90); step(2);
    flick('up', 90);
    const gust = s => s.gusts.find(wind => wind.life > 0 && wind.player === 1);
    const advance = b => (b.x - start.x) * ux + (b.y - start.y) * uy;
    until(() => gust(h) && gust(g) && advance(h.boats[1]) > 15 && advance(g.boats[1]) > 15, 24,
      'the guest’s gust arrives, is echoed back, and propels the shared hull');
    assert.ok(distance(h.boats[1], g.boats[1]) < 23, 'both see the same moving boat');
  });

  it('arbitrates crossed starts and end-screen replays, then rejects both previous-round results', () =>
    rig.play('MarbleMaze', ({ host, guest, step, until, controls }) => {
      const h = host.scene, g = guest.scene;
      const type = t => controls.filter(({ packet }) => packet.t === t);
      const starts = type('start');
      assert.equal(type('start_request').length, 1, 'guest really requested a different game');
      assert.equal(starts.length, 1, 'exactly one starting round is committed');
      assert.ok(starts[0].to === guest, 'only the host commits a start');
      const initial = starts[0].packet;
      assert.equal(initial.game, 'maze', 'the host wins the crossed start');
      assert.equal(host.duel.seed, initial.seed);
      assert.equal(guest.duel.seed, initial.seed);
      const walls = h.segs.slice();
      assert.deepEqual(g.segs, walls);

      until(() => h.shell.phase === 'over' && g.shell.phase === 'over', 3000, 'both reach the real end screen');
      step(30); // Screen intentionally ignores input for the first 450 ms.
      const oldDone = type('done');
      assert.equal(oldDone.length, 2, 'both finished and sent a result');
      assert.ok(oldDone.every(({ packet }) => packet.round === initial.round && packet.seed === initial.seed));
      assert.ok(host.duel.oppDone && guest.duel.oppDone, 'both original results were applied');
      host.draw(); guest.draw();
      for (const p of [guest, host]) {
        const replay = center(p.scene.shell.leftBox);
        penAt(p, 'down', replay);
        penAt(p, 'up', replay);
      }
      // Neither tap's queued packet has been delivered to the other device yet.
      step(5);
      const restarts = type('restart');
      assert.equal(type('restart_request').length, 1, 'guest asked for a replay');
      assert.equal(restarts.length, 1, 'crossed requests only commit one replay');
      assert.ok(restarts[0].to === guest, 'only the host commits a replay');
      const rematch = restarts[0].packet;
      assert.equal(rematch.round, initial.round + 1);
      assert.notEqual(rematch.seed, initial.seed, 'the replay gets a new seed');
      assert.equal(host.duel.seed, rematch.seed);
      assert.equal(guest.duel.seed, rematch.seed);
      assert.equal(h.shell.phase, 'countdown');
      assert.equal(g.shell.phase, 'countdown');
      assert.notDeepEqual(h.segs, walls, 'the new seed regenerated the maze');
      assert.deepEqual(g.segs, h.segs, 'both replay on the same new board');

      until(() => h.shell.phase === 'playing' && g.shell.phase === 'playing', 240, 'rematch countdown ends');
      for (const packet of oldDone) packet.redeliver();
      step(6);
      assert.equal(host.duel.oppDone, false, 'host rejects the stale guest result');
      assert.equal(guest.duel.oppDone, false, 'guest rejects the stale host result');
      const spawn = point(h.p2);
      guest.key('ArrowRight', true); guest.key('ArrowUp', true);
      until(() => distance(h.p2, spawn) > 0.12 && distance(g.p2, spawn) > 0.12, 34,
        'the guest can still move their marble on both screens after the replay');
      guest.key('ArrowRight', false); guest.key('ArrowUp', false);
    }, { guestChoice: 'race', watchControl: true }));
});
