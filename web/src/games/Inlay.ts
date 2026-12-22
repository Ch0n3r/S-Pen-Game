import { duel } from '../core/Duel';
import { t } from '../core/i18n';
import { owns, Scene, SceneContext } from '../core/Engine';
import { Shell } from '../core/Shell';
import { clamp, damp, lerp, makeRng, TAU } from '../core/math';
import type { StrokeKind } from '../input/SurfaceInput';

interface NormPt {
  x: number;
  y: number;
  s: number;
}

type Player = 0 | 1;
type RivetMark = 0 | 1 | 2 | 3; // open, gold, silver, missed
type InkPoint = [x: number, y: number, pressure: number, ms: number];
type BrushTip = [id: number, seam: number, x: number, y: number, pressure: number];
type StrokeEnd = 0 | 1 | 2; // still down, lifted, cancelled

interface PlayerStats {
  score: number;
  length: number;
  rivets: number;
  streak: number;
  mistakes: number;
  coins: number;
}

interface Trace {
  id: number;
  seam: number;
  radius: number;
  tip: InkPoint;
  joined: boolean;
  offTrack: number;
  next: number;
  heardAt: number;
}

interface Contact {
  id: number;
  w: number;
  h: number;
  startedAt: number;
  tip: InkPoint;
  // Only the guest queues samples; never substitute a chord between packets.
  queue: InkPoint[] | null;
  sentAt: number;
  next: number;
}

interface Seam {
  pts: NormPt[];
  totalS: number;
  sealedS: number;
  ink: Uint8Array;
  rivets: { s: number; mark: RivetMark }[];
  stress: { from: number; to: number }[];
  chips: number[];
}

interface PlateSpec {
  ceramic: (typeof CERAMICS)[number];
  seams: Seam[];
}

interface Layout {
  w: number;
  h: number;
  cx: number;
  cy: number;
  r: number;
  hudRail: boolean;
}

const ROUND_TIME = 90;
const TIME_PERK_SECONDS = 15;
const REVIVE_SECONDS = 20;
const RIVET_SECONDS = 1.2;
const CHIP_SECONDS = 2.5;
const BOWL_SECONDS = 14;
const TEAM_SECONDS = 20;
const BOWL_CLEAR_T = 1.15;
const COOL_AFTER_SECONDS = 32;
const MIN_PLATE_RADIUS = 72;
const MAX_PLATE_RADIUS = 480;
const SUBSTEP_PX = 5;
const TRACK_TOLERANCE_PX = 24;
const REACQUIRE_RADIUS_PX = 30;
const OFF_TRACK_LIMIT_PX = 36;
const MAX_CONTACT_STEP_PX = 56;
const MAX_FORWARD_STEP_PX = 28;
const MAX_BACK_STEP_PX = 16;
const STRESS_SPEED_PX_S = 260;
const TIP_PERK = 1;
const GOLD_PERK = 2;
const TIME_PERK = 4;

const POS_SCALE = 1000;
const ARC_SCALE = 10000;
const FRACTION_SCALE = 65535;
const STATE_INTERVAL_MS = 55;
const PATH_INTERVAL_MS = 35;
const REMOTE_TIP_HALF = 0.022;
const CONTACT_HEARTBEAT_MS = 220;
const CONTACT_TIMEOUT_MS = 1200;
const MAX_SAMPLES = 16;
const INK_CODES = '.0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
const GOLD = '#F2C278';
const SILVER = '#A0F2DB';

const PALETTE = {
  bgTop: '#0E2231',
  bgBot: '#143245',
  tableMat: '#112A3B',
  tableRim: '#245568',
  seaGlass: SILVER,
  paper: '#EBF2EA',
  gold: GOLD,
  goldBright: '#FFE7AE',
  goldCore: '#FFF8DF',
  silverBright: '#E4FFF6',
  crimson: '#A92549',
  lacquer: '#472914',
  apricot: '#FFAE73',
  coral: '#FF7D7D',
  ivoryLight: '#F7F2E8',
  crackCore: '#0E2231',
  crackChip: '#C7BCA6',
};

const CERAMICS = [
  { kind: 'celadon', rim: ['#EAF6E6', '#C4E1CF', '#64A193', '#3C7069'], well: ['#F1F8EB', '#DDEFE0', '#A8CDBE'] },
  { kind: 'indigo', rim: ['#F8FAFF', '#E5EDF8', '#AFBED3', '#7588A5'], well: ['#FFFDFC', '#EDF2F8', '#C7D5E5'] },
  { kind: 'rust', rim: ['#F7E3C7', '#E7C6A2', '#BA835E', '#805538'], well: ['#FFF3DF', '#F2DFC3', '#D8B694'] },
] as const;

/**
 * КИНЦУГИ — тактильная реставрация фарфора золотом.
 *
 * Правила:
 * - Взаимодействие только через контактное перо/стилус/мышь (`onStroke`),
 *   наведение (hover) ничего не чинит и не нажимает.
 * - Каждый контакт привязан к одному шву. Без непрерывного прохода
 *   от края заливки его нельзя продвинуть или переключить на ответвление.
 * - Вдвоём ведущий проверяет точки пера обоих игроков и ведёт общую чашу.
 */
export class Inlay implements Scene {
  name = 'inlay';

  private readonly shell = new Shell('inlay', () => {
    if (this.ctxRef) this.resetRun(this.ctxRef);
  }, () => this.revive());

  private ctxRef: SceneContext | null = null;
  private unsubStroke: (() => void) | null = null;
  private timeLeft = ROUND_TIME;
  private clockStarted = false;
  private stage = 1;
  private plateClearT = 0;
  private cooling = 0;
  private totalPlates = 0;
  private totalSeams = 0;
  private plate!: PlateSpec;
  private players: [PlayerStats, PlayerStats] = [newStats(), newStats()];
  private perks: [number, number] = [0, 0];
  private traces: [Trace | null, Trace | null] = [null, null];
  private readonly projection = { s: 0, dist: 0 };
  private contact: Contact | null = null;

  private shared = false;
  private localPlayer: Player = 0;
  private roundSeed = 1337;
  private localGesture = 0;
  private guestGesture = 0;
  private guestRegistered = false;
  private boardSeq = 0;
  private nextBoardAt = 0;
  private hostOpen = false;
  private inputEpoch = 0;
  private hostTips: [BrushTip | null, BrushTip | null] = [null, null];
  private remoteTipView = { active: false, stage: -1, id: 0, seam: -1, x: 0, y: 0, pressure: 0 };

  // Визуальная обратная связь
  private hintText = '';
  private hintColor = PALETTE.paper;
  private hintTimer = 0;
  private slipFxT = 0;
  private slipFxX = 0;
  private slipFxY = 0;
  private seamFlashT = 0;

  // Кэш статичного стола и фарфоровой тарелки (перерисовывается только при смене стадии или размера)
  private cacheCanvas: HTMLCanvasElement | null = null;
  private cacheKey = '';

  constructor() {
    this.shell.score = () => Math.floor(this.players[this.localPlayer].score);
  }

  private get guest(): boolean {
    return this.shared && this.localPlayer === 1;
  }

  private get canTrace(): boolean {
    return this.shell.phase === 'playing' && this.timeLeft > 0 && this.plateClearT === 0 &&
      (!this.guest || this.hostOpen);
  }

  enter(ctx: SceneContext): void {
    this.ctxRef = ctx;
    this.shared = duel.connected;
    this.localPlayer = this.shared && !duel.isHost ? 1 : 0;
    this.unsubStroke?.();
    this.unsubStroke = ctx.input.onStroke((kind, x, y, pressure) => {
      this.handleStroke(ctx, kind, x, y, pressure);
    });
    duel.on(this.onDuelMessage);
    this.resetRun(ctx);
  }

  exit(_ctx: SceneContext): void {
    this.unsubStroke?.();
    this.unsubStroke = null;
    duel.off(this.onDuelMessage);
    if (this.shared) duel.sendEvent({ inlay: 'leave', seed: this.roundSeed });
    this.stopSharing();
    this.ctxRef = null;
  }

  suspend(ctx: SceneContext): void {
    this.shell.pause(ctx);
    this.endContact(2);
    this.traces[0] = this.traces[1] = null;
    this.broadcastBoard(true);
  }

  private resetRun(ctx: SceneContext): void {
    this.shared = this.shared && duel.connected;
    if (!this.shared) this.localPlayer = 0;
    this.roundSeed = this.shared ? duel.seed : 1337;
    this.perks = [0, 0];
    this.perks[this.localPlayer] = (owns(ctx.save, 'inlay_tip') ? TIP_PERK : 0) |
      (owns(ctx.save, 'inlay_gold') ? GOLD_PERK : 0) | (owns(ctx.save, 'inlay_time') ? TIME_PERK : 0);
    this.timeLeft = ROUND_TIME + (this.perks[this.localPlayer] & TIME_PERK ? TIME_PERK_SECONDS : 0);
    this.clockStarted = false;
    this.players = [newStats(), newStats()];
    this.totalPlates = this.totalSeams = 0;
    this.slipFxT = this.seamFlashT = 0;
    this.localGesture = this.guestGesture = this.boardSeq = this.nextBoardAt = 0;
    this.inputEpoch = 0;
    this.guestRegistered = this.hostOpen = false;
    this.setPlate(1, buildPlate(1, this.roundSeed));
    this.shell.begin(ctx, 3);
    if (this.guest) this.sendGuestPerks();
  }

  private revive(): void {
    this.timeLeft += REVIVE_SECONDS;
    this.cooling = this.slipFxT = 0;
    this.endContact(2);
    for (const seam of this.plate.seams) seam.chips.length = 0;
    this.setHint(t('Сколы укреплены · +20 с'), PALETTE.seaGlass, 3);
  }

  private stopSharing(): void {
    this.shared = this.hostOpen = false;
    this.contact = null;
    this.cacheKey = '';
    this.slipFxT = 0;
    this.traces[0] = this.traces[1] = this.hostTips[0] = this.hostTips[1] = null;
    this.remoteTipView.active = false;
  }

  private defaultHint(): void {
    const text = this.stage === 1 ? t('От точки вдоль трещины · ромбы: +1,2 с') :
      t('Красные участки: медленнее · ромбы: +1,2 с');
    this.setHint(text, PALETTE.paper, 0);
  }

  private endContact(end: 1 | 2): void {
    if (this.contact && this.guest) this.flushPath(performance.now(), end);
    this.contact = null;
    this.traces[this.localPlayer] = null;
  }

  private setHint(text: string, color = PALETTE.paper, duration = 2.2): void {
    this.hintText = text;
    this.hintColor = color;
    this.hintTimer = duration;
  }

  private layout(w: number, h: number): Layout {
    // On wide screens, keep the local HUD beside the plate instead of above it.
    const hudRail = w - h >= 230 && h >= 220;
    const topPad = this.shared ? (hudRail ? 52 : 112) : (hudRail ? 10 : 64);
    const safeW = w - 24;
    const safeH = h - topPad - 39;
    const r = clamp(Math.floor(Math.min(safeW, safeH) / 2), MIN_PLATE_RADIUS, MAX_PLATE_RADIUS);
    const cx = w * 0.5;
    const cy = topPad + safeH * 0.5;
    return { w, h, cx, cy, r, hudRail };
  }

  private setPlate(stage: number, plate: PlateSpec): void {
    this.stage = stage;
    this.plate = plate;
    this.cooling = this.plateClearT = 0;
    this.cacheKey = '';
    this.contact = null;
    this.traces[0] = this.traces[1] = this.hostTips[0] = this.hostTips[1] = null;
    this.remoteTipView.active = false;
    this.defaultHint();
  }

  update(ctx: SceneContext, dt: number): void {
    if (this.shared && !duel.connected) this.stopSharing();
    const playing = this.shell.update(ctx, dt);
    const now = performance.now();
    if (!playing || !this.canTrace || (this.contact && (ctx.w !== this.contact.w || ctx.h !== this.contact.h))) {
      this.endContact(2);
    }
    if (!this.canTrace || (this.traces[1] && this.shared && now - this.traces[1].heardAt > CONTACT_TIMEOUT_MS)) {
      this.traces[1] = null;
    }
    this.updateRemoteTipView(dt);

    if (playing) {
      this.slipFxT = Math.max(0, this.slipFxT - dt);
      this.seamFlashT = Math.max(0, this.seamFlashT - dt);
      if (this.hintTimer > 0) {
        this.hintTimer -= dt;
        if (this.hintTimer <= 0) this.defaultHint();
      }

      if (this.guest) {
        if (this.contact) this.flushPath(now);
      } else if (this.plateClearT > 0) {
        this.plateClearT = Math.max(0, this.plateClearT - dt);
        if (this.plateClearT === 0) {
          const stage = this.stage + 1;
          this.setPlate(stage, buildPlate(stage, this.roundSeed));
        }
      } else if (this.clockStarted) {
        if (this.stage > 1) this.cooling = Math.min(1, this.cooling + dt / COOL_AFTER_SECONDS);
        this.timeLeft = Math.max(0, this.timeLeft - dt);
        if (this.timeLeft === 0) this.finishRound(ctx);
      }
    }
    this.broadcastBoard();
  }

  private updateRemoteTipView(dt: number): void {
    const v = this.remoteTipView;
    if (!this.shared || !this.canTrace) {
      v.active = false;
      return;
    }
    let id = 0, seam = -1, x = 0, y = 0, pressure = 0;
    if (this.guest) {
      const partner = this.hostTips[0];
      if (!partner) { v.active = false; return; }
      [id, seam, x, y, pressure] = partner;
    } else {
      const remote = this.traces[1];
      if (!remote) { v.active = false; return; }
      id = remote.id;
      seam = remote.seam;
      x = remote.tip[0];
      y = remote.tip[1];
      pressure = remote.tip[2];
    }
    if (v.active && v.stage === this.stage && v.id === id && v.seam === seam) {
      v.x = damp(v.x, x, REMOTE_TIP_HALF, dt);
      v.y = damp(v.y, y, REMOTE_TIP_HALF, dt);
      v.pressure = damp(v.pressure, pressure, REMOTE_TIP_HALF, dt);
    } else {
      v.active = true;
      v.stage = this.stage;
      v.id = id;
      v.seam = seam;
      v.x = x;
      v.y = y;
      v.pressure = pressure;
    }
  }

  private finishRound(ctx: SceneContext): void {
    if (this.shell.phase === 'over') return;
    this.endContact(2);
    this.traces[0] = this.traces[1] = null;
    this.remoteTipView.active = false;
    const player = this.players[this.localPlayer];
    ctx.audio.fail();
    this.shell.finish(ctx, {
      title: this.totalPlates > 0 ? t('РЕСТАВРАЦИЯ ЗАВЕРШЕНА') : t('ВРЕМЯ ВЫШЛО'),
      score: Math.floor(player.score),
      note: t("Чаш: {0} · Швы: {1} см · Заклёпки: {2}", { 0: (this.totalPlates), 1: (Math.round(player.length * 10)), 2: (player.rivets) }),
      win: this.totalPlates >= 3,
    });
    this.broadcastBoard(true);
  }

  private handleStroke(ctx: SceneContext, kind: StrokeKind, nx: number, ny: number, pressure: number): void {
    if (kind === 'cancel' || kind === 'up') {
      this.endContact(kind === 'up' && this.canTrace ? 1 : 2);
      return;
    }
    if (this.shared && !duel.connected) this.stopSharing();
    if (!this.canTrace || (this.guest && !this.guestRegistered) || !Number.isFinite(nx) || !Number.isFinite(ny)) return;
    if (kind === 'move' && !this.contact) return;

    const lay = this.layout(ctx.w, ctx.h);
    const now = performance.now();
    const point: InkPoint = [
      Math.round(clamp((nx * lay.w - lay.cx) / lay.r, -4, 4) * POS_SCALE),
      Math.round(clamp((ny * lay.h - lay.cy) / lay.r, -4, 4) * POS_SCALE),
      Math.round(clamp(Number.isFinite(pressure) && pressure > 0 ? pressure : 0.55, 0.2, 1) * 100),
      0,
    ];
    if (kind === 'down') {
      this.endContact(2);
      const id = ++this.localGesture;
      if (!this.guest && !this.beginTrace(ctx, this.localPlayer, id, lay.r, point, now)) return;
      this.contact = { id, w: lay.w, h: lay.h, startedAt: now, tip: point, queue: this.guest ? [] : null, sentAt: now, next: 0 };
      if (this.guest) {
        duel.sendEvent({ inlay: 'down', seed: this.roundSeed, stage: this.stage, epoch: this.inputEpoch, id, radius: lay.r, point });
      }
      return;
    }

    const contact = this.contact;
    if (!contact) return;
    if (lay.w !== contact.w || lay.h !== contact.h) {
      this.endContact(2);
      return;
    }
    point[3] = Math.round(now - contact.startedAt);
    contact.tip = point;
    if (contact.queue) {
      contact.queue.push(point);
      this.flushPath(now);
    } else {
      this.advanceTrace(ctx, this.localPlayer, point);
      if (!this.traces[this.localPlayer]) this.contact = null;
    }
  }

  private beginTrace(ctx: SceneContext, player: Player, id: number, radius: number, tip: InkPoint, now: number): boolean {
    const toolScale = this.perks[player] & TIP_PERK ? 1.35 : 1;
    let bestDist = Math.min(REACQUIRE_RADIUS_PX / radius, 0.20) * toolScale;
    let best = -1;
    for (let i = 0; i < this.plate.seams.length; i++) {
      const seam = this.plate.seams[i];
      if (seam.sealedS >= seam.totalS || this.traces.some(trace => trace?.seam === i)) continue;
      const pt = seamPointAt(seam, seam.sealedS);
      const d = Math.hypot(pt.x - tip[0] / POS_SCALE, pt.y - tip[1] / POS_SCALE);
      if (d > bestDist) continue;
      bestDist = d;
      best = i;
    }
    if (best < 0) {
      if (player === this.localPlayer) this.setHint(t('Коснитесь точки свободного шва'), PALETTE.apricot, 1.8);
      return false;
    }
    this.traces[player] = { id, seam: best, radius, tip, joined: false, offTrack: 0, next: 0, heardAt: now };
    this.clockStarted = true;
    if (player === this.localPlayer) ctx.audio.tick();
    return true;
  }

  private advanceTrace(ctx: SceneContext, player: Player, point: InkPoint): void {
    const trace = this.traces[player];
    if (!trace || !this.canTrace || point[3] < trace.tip[3]) return;
    const seam = this.plate.seams[trace.seam];
    const [x0, y0, , t0] = trace.tip;
    trace.tip = point;
    const u0 = x0 / POS_SCALE;
    const v0 = y0 / POS_SCALE;
    const du = (point[0] - x0) / POS_SCALE;
    const dv = (point[1] - y0) / POS_SCALE;
    const r = trace.radius;
    const travel = Math.hypot(du, dv) * r;
    if (travel === 0) return;
    // Bound sampling gaps even when the same bowl is rendered on a small screen.
    if (travel > Math.min(MAX_CONTACT_STEP_PX, r * 0.32)) {
      this.slip(ctx, player, seam, seam.sealedS, false);
      return;
    }

    const tool = this.perks[player];
    const tol = Math.min(TRACK_TOLERANCE_PX / r, 0.14) * (tool & TIP_PERK ? 1.35 : 1) * (1 - this.cooling * 0.16);
    const limit = Math.max(190, STRESS_SPEED_PX_S - (this.stage - 2) * 22) *
      (tool & GOLD_PERK ? 1.25 : 1) * (1 - this.cooling * 0.14);
    // Use contact sample time, not time between network deliveries or after a long hold.
    const speed = travel * 1000 / clamp(point[3] - t0, 3, 70);
    const steps = Math.ceil(travel / SUBSTEP_PX);
    const stepPx = travel / steps;
    const pressure = point[2] / 100;
    const projection = this.projection;
    const stats = this.players[player];
    const goldScale = tool & GOLD_PERK ? 1.35 : 1;
    for (let i = 1; i <= steps; i++) {
      const u = u0 + du * i / steps;
      const v = v0 + dv * i / steps;
      const prevU = u - du / steps;
      const prevV = v - dv / steps;
      const from = seam.sealedS;
      const sMin = Math.max(0, from - MAX_BACK_STEP_PX / r);
      const sMax = Math.min(seam.totalS, from + MAX_FORWARD_STEP_PX / r);
      closestOnSeamWindow(seam, u, v, sMin, sMax, projection);
      const { s: matchedS, dist } = projection;
      if (dist > tol) {
        trace.joined = false;
        trace.offTrack += stepPx;
        if (trace.offTrack > OFF_TRACK_LIMIT_PX || dist * r > OFF_TRACK_LIMIT_PX) {
          this.slip(ctx, player, seam, from, false);
          return;
        }
        continue;
      }

      trace.offTrack = 0;
      closestOnSeamWindow(seam, prevU, prevV, sMin, sMax, projection);
      const prevS = projection.s;
      if (!trace.joined) {
        // A wider grip helps approach the frontier, but touching farther ahead cannot advance it.
        trace.joined = (projection.dist <= tol && Math.abs(prevS - from) * r <= 5) || Math.abs(matchedS - from) * r <= 5;
        if (!trace.joined) continue;
      }
      if (speed > limit && seam.stress.length > 0) {
        const arcStart = Math.max(from, Math.min(prevS, matchedS));
        const arcEnd = Math.max(prevS, matchedS);
        for (const zone of seam.stress) {
          if (arcStart <= arcEnd && arcStart <= zone.to && arcEnd >= zone.from) {
            this.slip(ctx, player, seam, clamp(matchedS, zone.from, zone.to), true);
            return;
          }
        }
      }
      // Only forward motion near the frontier can seal; actual ink travel bounds arclength gain.
      let to = Math.min(matchedS, from + stepPx * 1.2 / r);
      if (matchedS <= prevS || to <= from) continue;
      const frontier = seamPointAt(seam, from);
      if (Math.hypot(u - frontier.x, v - frontier.y) > tol) continue;
      const end = seam.pts[seam.pts.length - 1];
      if (seam.totalS - to <= 1.5 / r && Math.hypot(u - end.x, v - end.y) <= 4 / r) to = seam.totalS;
      seam.sealedS = to;
      paintInk(seam, from, to, player, pressure);
      stats.length += to - from;
      stats.score += (to - from) * 120 * goldScale * multiplier(stats.streak);

      for (const rivet of seam.rivets) {
        if (rivet.mark !== 0 || rivet.s > to) continue;
        const joint = seamPointAt(seam, rivet.s);
        if (pointSegmentDistance(joint.x, joint.y, prevU, prevV, u, v) > Math.min(tol * 0.52, 10 / r)) {
          rivet.mark = 3;
          stats.streak = 0;
          continue;
        }
        rivet.mark = player === 0 ? 1 : 2;
        stats.rivets++;
        stats.streak++;
        this.timeLeft += RIVET_SECONDS;
        stats.score += 25 * goldScale * multiplier(stats.streak);
        if (player === this.localPlayer) this.rivetFeedback(ctx, 1, joint);
      }
      if (to >= seam.totalS) {
        this.completeSeam(ctx, player, seam);
        return;
      }
    }
  }

  private slip(ctx: SceneContext, player: Player, seam: Seam, s: number, fast: boolean): void {
    this.traces[player] = null;
    const stats = this.players[player];
    stats.streak = 0;
    stats.mistakes++;
    if (this.stage > 1) {
      this.timeLeft = Math.max(0, this.timeLeft - CHIP_SECONDS);
      if (seam.chips.length >= 3) seam.chips.shift();
      seam.chips.push(s);
    }
    if (player === this.localPlayer) this.slipFeedback(ctx, seamPointAt(seam, s), fast);
    if (this.timeLeft === 0) this.finishRound(ctx);
  }

  private slipFeedback(ctx: SceneContext, point: { x: number; y: number }, fast = false): void {
    const lay = this.layout(ctx.w, ctx.h);
    this.slipFxX = lay.cx + point.x * lay.r;
    this.slipFxY = lay.cy + point.y * lay.r;
    this.slipFxT = 0.45;
    ctx.audio.bounce(0.65);
    this.setHint(this.stage === 1 ? t('Вернитесь к точке шва') :
      fast ? t('Скол: замедлитесь на красном · −2,5 с') : t('Скол: вернитесь к точке шва · −2,5 с'), PALETTE.coral);
  }

  private rivetFeedback(ctx: SceneContext, count: number, point?: { x: number; y: number }): void {
    const color = this.localPlayer === 0 ? GOLD : SILVER;
    const lay = this.layout(ctx.w, ctx.h);
    const x = point ? lay.cx + point.x * lay.r : lay.cx;
    const y = point ? lay.cy + point.y * lay.r : lay.cy - lay.r * 0.35;
    const seconds = (count * RIVET_SECONDS).toFixed(1).replace('.', ',');
    const mult = multiplier(this.players[this.localPlayer].streak);
    ctx.audio.pickup();
    ctx.r.burst(x, y, 7, 72, color, 0.32);
    ctx.r.popup(x, y - 12, t("+{0} с", { 0: (seconds) }), color, 13);
    this.setHint(t("Заклёпка скреплена · Мастерство ×{0}", { 0: (mult) }), color, 1.45);
  }

  private completeSeam(ctx: SceneContext, player: Player, seam: Seam): void {
    this.traces[player] = null;
    const stats = this.players[player];
    const seamBonus = (150 + this.stage * 40) * multiplier(stats.streak) * (this.perks[player] & GOLD_PERK ? 1.35 : 1);
    stats.score += seamBonus;
    stats.coins++;
    this.totalSeams++;
    if (player === this.localPlayer) {
      ctx.save.coins++;
      const lay = this.layout(ctx.w, ctx.h);
      const end = seam.pts[seam.pts.length - 1];
      const color = player === 0 ? GOLD : SILVER;
      ctx.r.burst(lay.cx + end.x * lay.r, lay.cy + end.y * lay.r, 18, 170, color, 0.55);
      ctx.r.popup(lay.cx + end.x * lay.r, lay.cy + end.y * lay.r - 16, `+${Math.round(seamBonus)}`, color, 16);
      ctx.input.vibrate(18);
      ctx.audio.pickup();
      this.setHint(t('Шов скреплён · выберите следующий'), color, 1.8);
    }
    this.seamFlashT = 0.45;
    if (!this.plate.seams.every(s => s.sealedS >= s.totalS)) return;

    this.totalPlates++;
    const bonus = 300 + this.stage * 80;
    const coins = 2 + Math.min(3, Math.floor(this.stage / 2));
    stats.score += bonus;
    stats.coins += coins;
    if (this.shared) {
      const partner = this.players[1 - player];
      partner.score += bonus;
      partner.coins += coins;
    }
    if (this.shared || player === this.localPlayer) ctx.save.coins += coins;
    this.timeLeft += this.shared ? TEAM_SECONDS : BOWL_SECONDS;
    this.plateClearT = BOWL_CLEAR_T;
    this.bowlFeedback(ctx);
    this.broadcastBoard(true);
  }

  private bowlFeedback(ctx: SceneContext): void {
    const lay = this.layout(ctx.w, ctx.h);
    const seconds = this.shared ? TEAM_SECONDS : BOWL_SECONDS;
    const title = this.shared ? t('Командный шедевр') : t('Чаша восстановлена');
    ctx.audio.cast();
    ctx.input.vibrate(32);
    ctx.r.flash(PALETTE.goldBright, 0.18);
    ctx.r.burst(lay.cx, lay.cy, 36, 260, PALETTE.gold, 0.8);
    ctx.r.popup(lay.cx, lay.cy - lay.r * 0.25, t("{0} +{1} с", { 0: (title), 1: (seconds) }), PALETTE.goldBright, 17);
    this.setHint(t("{0} · +{1} с", { 0: (title), 1: (seconds) }), PALETTE.goldBright, 2.1);
  }

  private sendGuestPerks(): void {
    if (!this.guestRegistered) duel.sendEvent({ inlay: 'join', seed: this.roundSeed, perks: this.perks[1] });
  }

  private flushPath(now: number, end: StrokeEnd = 0): void {
    const contact = this.contact;
    const points = contact?.queue;
    if (!contact || !points) return;
    const interval = points.length > 0 ? PATH_INTERVAL_MS : CONTACT_HEARTBEAT_MS;
    if (!end && points.length < MAX_SAMPLES && now - contact.sentAt < interval) return;
    duel.sendEvent({
      inlay: 'path', seed: this.roundSeed, stage: this.stage, id: contact.id,
      from: contact.next, points: end === 2 ? [] : points, end,
    });
    contact.next += points.length;
    contact.sentAt = now;
    points.length = 0;
  }

  private readonly onDuelMessage = (m: Record<string, unknown>): void => {
    const ctx = this.ctxRef;
    if (!ctx || !this.shared || !duel.connected || m.game !== this.name || m.seed !== this.roundSeed || m.seed !== duel.seed) return;
    if (m.t === 'evt' && m.inlay === 'leave') {
      this.stopSharing();
      this.setHint(t('Партнёр ушёл · продолжайте реставрацию'), PALETTE.paper);
      return;
    }
    if (this.guest) {
      if (m.inlay === 'board' && (m.t === 'state' || m.t === 'evt')) this.applyBoard(ctx, m);
      return;
    }

    if (m.t !== 'evt') return;
    if (m.inlay === 'join' && !this.guestRegistered && isInt(m.perks, 0, TIP_PERK | GOLD_PERK | TIME_PERK)) {
      this.perks[1] = m.perks;
      this.guestRegistered = true;
      // The table has one clock: either owner's time perk can extend the opening budget, once.
      if (this.timeLeft > 0 && (m.perks & TIME_PERK) && !(this.perks[0] & TIME_PERK)) this.timeLeft += TIME_PERK_SECONDS;
      return;
    }
    if (!this.guestRegistered || m.stage !== this.stage || !isInt(m.id, 1)) return;
    if (m.inlay === 'down') {
      if (m.id <= this.guestGesture || m.epoch !== this.inputEpoch || !isInt(m.radius, MIN_PLATE_RADIUS, MAX_PLATE_RADIUS)) return;
      const point = m.point;
      if (!isInkPoint(point) || point[3] !== 0) return;
      this.guestGesture = m.id;
      this.traces[1] = null;
      if (this.canTrace) this.beginTrace(ctx, 1, m.id, m.radius, point, performance.now());
    } else if (m.inlay === 'path') {
      this.receivePath(ctx, m.id, m);
    }
  };

  private receivePath(ctx: SceneContext, id: number, m: Record<string, unknown>): void {
    if (!isInt(m.end, 0, 2) || !isInt(m.from, 0) || !Array.isArray(m.points) || m.points.length > MAX_SAMPLES) return;
    if (id !== this.guestGesture) {
      // A release that arrives before its down must not leave a stale contact locked.
      if (m.end && id > this.guestGesture) {
        this.guestGesture = id;
        this.traces[1] = null;
      }
      return;
    }
    const trace = this.traces[1];
    if (!trace) return;
    const now = performance.now();
    if (!this.canTrace || m.end === 2 || m.from > trace.next || now - trace.heardAt > CONTACT_TIMEOUT_MS) {
      this.traces[1] = null;
      return;
    }
    if (m.from < trace.next) {
      if (m.end === 1) this.traces[1] = null;
      return;
    }

    const points: unknown[] = m.points;
    let last = trace.tip[3];
    if (!points.every(isInkPoint)) return;
    for (const point of points) {
      if (point[3] < last) {
        this.traces[1] = null;
        return;
      }
      last = point[3];
    }
    trace.heardAt = now;
    trace.next += points.length;
    for (const point of points) {
      this.advanceTrace(ctx, 1, point);
      if (!this.traces[1]) break;
    }
    if (m.end === 1) this.traces[1] = null;
  }

  private broadcastBoard(force = false): void {
    if (!this.shared || this.guest || !duel.connected) return;
    const open = this.canTrace;
    if (open !== this.hostOpen) {
      this.hostOpen = open;
      this.inputEpoch++;
      force = true;
    }
    const now = performance.now();
    if (!force && now < this.nextBoardAt) return;
    this.nextBoardAt = now + STATE_INTERVAL_MS;
    const packet = {
      inlay: 'board', seed: this.roundSeed, seq: ++this.boardSeq, stage: this.stage, open,
      epoch: this.inputEpoch, registered: this.guestRegistered, ack: this.guestGesture,
      clock: Math.ceil(this.timeLeft * 1000), clear: Math.ceil(this.plateClearT * 1000), cool: Math.round(this.cooling * 1000),
      started: this.clockStarted,
      plates: this.totalPlates, seams: this.totalSeams,
      players: this.players.map(p => [Math.floor(p.score * 100), Math.round(p.length * ARC_SCALE), p.rivets, p.streak, p.mistakes, p.coins]),
      paths: this.plate.seams.map(seam => {
        let ink = '';
        for (const code of seam.ink) ink += INK_CODES[code];
        const fraction = seam.sealedS >= seam.totalS ? FRACTION_SCALE :
          Math.min(FRACTION_SCALE - 1, Math.round(FRACTION_SCALE * seam.sealedS / seam.totalS));
        return [fraction, ink, seam.rivets.map(joint => joint.mark).join(''), seam.chips.map(s => Math.round(s * ARC_SCALE))];
      }),
      tips: this.traces.map(trace => trace ? [trace.id, trace.seam, trace.tip[0], trace.tip[1], trace.tip[2]] : null),
    };
    if (force) duel.sendEvent(packet);
    else duel.sendState(packet, STATE_INTERVAL_MS);
  }

  private applyBoard(ctx: SceneContext, m: Record<string, unknown>): void {
    if (!isInt(m.seq, this.boardSeq + 1) || !isInt(m.stage, this.stage) || !isInt(m.epoch, this.inputEpoch) ||
      !isInt(m.clock, 0) || !isInt(m.clear, 0, Math.ceil(BOWL_CLEAR_T * 1000)) || !isInt(m.cool, 0, 1000) ||
      !isInt(m.plates, this.totalPlates, m.stage) || !isInt(m.seams, this.totalSeams) || !isInt(m.ack, 0) ||
      typeof m.open !== 'boolean' || typeof m.registered !== 'boolean' || typeof m.started !== 'boolean' ||
      !Array.isArray(m.players) || m.players.length !== 2 || !Array.isArray(m.tips) || m.tips.length !== 2 || !Array.isArray(m.paths)) return;
    const p1 = readStats(m.players[0]);
    const p2 = readStats(m.players[1]);
    if (!p1 || !p2 || p2.coins < this.players[1].coins) return;

    const newPlate = m.stage !== this.stage;
    const plate = newPlate ? buildPlate(m.stage, this.roundSeed) : this.plate;
    const rawPaths = m.paths;
    if (rawPaths.length !== plate.seams.length) return;
    const goldTip = readBrushTip(m.tips[0], plate.seams.length);
    const silverTip = readBrushTip(m.tips[1], plate.seams.length);
    if (goldTip === undefined || silverTip === undefined || (goldTip && silverTip && goldTip[1] === silverTip[1])) return;
    const paths = plate.seams.map((seam, i) => readPathView(rawPaths[i], seam));
    if (paths.some(path => path === null)) return;

    const before = this.players[1];
    const finishedBowl = m.plates > this.totalPlates;
    const finishedSeam = m.seams > this.totalSeams;
    const oldSeam = this.hostTips[1]?.[1];
    if (newPlate) this.setPlate(m.stage, plate);
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      if (!path) continue;
      const seam = plate.seams[i];
      seam.sealedS = path.fraction === FRACTION_SCALE ? seam.totalS : path.fraction * seam.totalS / FRACTION_SCALE;
      for (let j = 0; j < seam.ink.length; j++) seam.ink[j] = INK_CODES.indexOf(path.ink[j]);
      for (let j = 0; j < seam.rivets.length; j++) seam.rivets[j].mark = path.marks[j];
      seam.chips = path.chips;
    }

    const lostContact = this.contact && m.ack >= this.contact.id && silverTip?.[0] !== this.contact.id;
    if (!m.open || m.epoch !== this.inputEpoch || lostContact) this.contact = null;
    this.inputEpoch = m.epoch;
    this.boardSeq = m.seq;
    this.hostOpen = m.open;
    this.hostTips = [goldTip, silverTip];
    if (!goldTip || newPlate) this.remoteTipView.active = false;
    this.guestRegistered = m.registered;
    this.players = [p1, p2];
    this.timeLeft = m.clock / 1000;
    this.clockStarted = m.started;
    this.cooling = m.cool / 1000;
    this.plateClearT = m.clear / 1000;
    this.totalPlates = m.plates;
    this.totalSeams = m.seams;
    ctx.save.coins += p2.coins - before.coins;

    if (p2.mistakes > before.mistakes) {
      const seam = oldSeam === undefined || newPlate ? undefined : plate.seams[oldSeam];
      const point = seam ? seamPointAt(seam, seam.chips[seam.chips.length - 1] ?? seam.sealedS) : { x: 0, y: 0 };
      this.slipFeedback(ctx, point);
    } else if (p2.rivets > before.rivets) {
      this.rivetFeedback(ctx, p2.rivets - before.rivets);
    } else if (lostContact && p2.length === before.length && m.open) {
      this.setHint(t('Коснитесь точки свободного шва'), PALETTE.apricot, 1.8);
    }
    if (finishedSeam) this.seamFlashT = 0.45;
    if (finishedBowl) this.bowlFeedback(ctx);
    if (this.timeLeft === 0) this.finishRound(ctx);
    else if (!this.guestRegistered) this.sendGuestPerks();
  }

  render(ctx: SceneContext, _alpha: number): void {
    const { r } = ctx;
    const g = r.ctx;
    const lay = this.layout(ctx.w, ctx.h);

    this.ensurePlateCache(lay, r.dpr);

    r.ui();
    if (this.cacheCanvas) {
      g.drawImage(this.cacheCanvas, 0, 0, lay.w, lay.h);
    } else {
      r.clear(PALETTE.bgTop);
    }

    for (const seam of this.plate.seams) this.drawSeam(ctx, lay, seam);
    const goldSeam = this.guest ? this.hostTips[0]?.[1] : this.traces[0]?.seam;
    const silverSeam = this.guest ? this.hostTips[1]?.[1] : this.traces[1]?.seam;
    for (let i = 0; i < this.plate.seams.length; i++) {
      this.drawSeamMarks(ctx, lay, this.plate.seams[i], i === goldSeam ? GOLD : i === silverSeam ? SILVER : null);
    }

    // Эффект завершения шва или чаши — мягкое золотое сияние поверх
    if (this.seamFlashT > 0) {
      r.glow(lay.cx, lay.cy, lay.r * 0.95, PALETTE.gold, 0.16 * (this.seamFlashT / 0.45));
    }
    if (this.plateClearT > 0) {
      const k = Math.sin((1 - this.plateClearT / BOWL_CLEAR_T) * Math.PI);
      r.glow(lay.cx, lay.cy, lay.r * 1.15, PALETTE.goldBright, 0.24 * k);
    }

    // Эффект промаха / соскальзывания
    if (this.slipFxT > 0) {
      const t = this.slipFxT / 0.45;
      g.save();
      g.strokeStyle = PALETTE.coral;
      g.globalAlpha = t * 0.85;
      g.lineWidth = 2.5;
      g.beginPath();
      g.arc(this.slipFxX, this.slipFxY, 10 + (1 - t) * 18, 0, TAU);
      g.stroke();
      g.restore();
    }

    if (this.canTrace) {
      if (this.guest) {
        const partner = this.hostTips[0];
        if (partner) {
          const v = this.remoteTipView;
          const eased = v.active && v.stage === this.stage && v.id === partner[0] && v.seam === partner[1];
          this.drawBrush(ctx, lay, GOLD, eased ? v.x : partner[2], eased ? v.y : partner[3], eased ? v.pressure : partner[4]);
        }
        const own = this.contact?.tip;
        if (own) this.drawBrush(ctx, lay, SILVER, own[0], own[1], own[2]);
      } else {
        const own = this.traces[0]?.tip;
        if (own) this.drawBrush(ctx, lay, GOLD, own[0], own[1], own[2]);
        const remote = this.traces[1];
        if (remote) {
          const v = this.remoteTipView;
          const eased = this.shared && v.active && v.stage === this.stage && v.id === remote.id && v.seam === remote.seam;
          this.drawBrush(ctx, lay, SILVER, eased ? v.x : remote.tip[0], eased ? v.y : remote.tip[1], eased ? v.pressure : remote.tip[2]);
        }
      }
    }

    // Частицы и всплывающие очки
    r.camX = lay.w / 2;
    r.camY = lay.h / 2;
    r.camZoom = 1;
    r.camRot = 0;
    r.camera();
    r.drawParticles();
    r.restore();
    r.drawPopups();

    this.drawHud(ctx, lay);
    r.restore();

    this.shell.render(ctx);
  }

  private drawSeam(ctx: SceneContext, lay: Layout, seam: Seam): void {
    const g = ctx.r.ctx;
    const { cx, cy, r } = lay;
    const { pts, sealedS, totalS } = seam;
    g.save();
    g.lineCap = 'round';
    g.lineJoin = 'round';
    if (sealedS < totalS) {
      // Only the visible fissure widens as the porcelain cools; picking uses the same centerline.
      tracePolyline(g, pts, cx, cy, r, sealedS, totalS);
      g.strokeStyle = PALETTE.ivoryLight;
      g.lineWidth = 3.2 + 0.8 * this.cooling;
      g.stroke();
      g.strokeStyle = PALETTE.crackCore;
      g.lineWidth = 1.35 + 0.55 * this.cooling;
      g.stroke();
      for (const zone of seam.stress) {
        if (zone.to <= sealedS) continue;
        tracePolyline(g, pts, cx, cy, r, Math.max(sealedS, zone.from), zone.to);
        g.strokeStyle = PALETTE.crimson;
        g.lineWidth = 2.8 + 0.7 * this.cooling;
        g.stroke();
        g.strokeStyle = '#FFB0BC';
        g.lineWidth = 0.95;
        g.setLineDash([2, 3]);
        g.stroke();
        g.setLineDash([]);
      }
    }

    if (sealedS > 0) {
      g.strokeStyle = PALETTE.lacquer;
      g.lineWidth = 4.8;
      tracePolyline(g, pts, cx, cy, r, 0, sealedS);
      g.stroke();
      for (let i = 0; i < seam.ink.length && pts[i].s < sealedS;) {
        const code = seam.ink[i];
        let j = i + 1;
        while (j < seam.ink.length && pts[j].s < sealedS && seam.ink[j] === code) j++;
        const silver = code > 32;
        const pressure = code ? 0.2 + 0.8 * ((code - 1) & 31) / 31 : 0.55;
        const width = 2.1 + pressure * 2;
        tracePolyline(g, pts, cx, cy, r, pts[i].s, Math.min(sealedS, pts[j].s), i);
        g.strokeStyle = silver ? SILVER : GOLD;
        g.lineWidth = width;
        g.stroke();
        g.strokeStyle = silver ? PALETTE.silverBright : PALETTE.goldBright;
        g.lineWidth = width * 0.3;
        g.stroke();
        i = j;
      }
    }
    g.restore();
  }

  private drawSeamMarks(ctx: SceneContext, lay: Layout, seam: Seam, held: string | null): void {
    const { cx, cy, r } = lay;
    const g = ctx.r.ctx;
    const scale = clamp(r / 120, 0.73, 1);
    g.save();
    g.lineJoin = 'round';
    for (const at of seam.chips) {
      const pt = seamPointAt(seam, at);
      const before = seamPointAt(seam, at - 0.025);
      const after = seamPointAt(seam, at + 0.025);
      g.save();
      g.translate(cx + pt.x * r, cy + pt.y * r);
      g.rotate(Math.atan2(after.y - before.y, after.x - before.x));
      g.scale(scale, scale);
      g.beginPath();
      g.moveTo(-5, 1);
      g.lineTo(-8, -9);
      g.lineTo(1, -5);
      g.lineTo(5, -1);
      g.lineTo(7, 8);
      g.lineTo(1, 4);
      g.closePath();
      g.fillStyle = PALETTE.crimson;
      g.strokeStyle = PALETTE.ivoryLight;
      g.lineWidth = 1.1;
      g.fill();
      g.stroke();
      g.restore();
    }
    for (const joint of seam.rivets) {
      const pt = seamPointAt(seam, joint.s);
      const x = cx + pt.x * r;
      const y = cy + pt.y * r;
      const size = (joint.mark === 0 ? 5.8 : 4.4) * scale;
      g.beginPath();
      g.moveTo(x, y - size);
      g.lineTo(x + size, y);
      g.lineTo(x, y + size);
      g.lineTo(x - size, y);
      g.closePath();
      g.fillStyle = joint.mark === 2 ? SILVER : joint.mark === 3 ? PALETTE.crackChip : GOLD;
      if (joint.mark === 0) {
        g.shadowColor = GOLD;
        g.shadowBlur = 6 + 2 * Math.sin(ctx.r.time * 3.1 + joint.s * 6);
      }
      g.fill();
      g.shadowBlur = 0;
      g.strokeStyle = joint.mark === 0 ? PALETTE.goldCore : PALETTE.lacquer;
      g.lineWidth = 1.5;
      g.stroke();
    }

    if (seam.sealedS < seam.totalS) {
      const front = seamPointAt(seam, seam.sealedS);
      const next = seamPointAt(seam, seam.sealedS + 0.065);
      const x = cx + front.x * r;
      const y = cy + front.y * r;
      const ring = (held ? 6.8 : 8.5 + Math.sin(ctx.r.time * 4.1) * 1.45) * scale;
      g.fillStyle = PALETTE.crackCore;
      g.strokeStyle = held ?? GOLD;
      g.lineWidth = 2;
      g.beginPath();
      g.arc(x, y, ring, 0, TAU);
      g.fill();
      g.stroke();
      g.translate(x, y);
      g.rotate(Math.atan2(next.y - front.y, next.x - front.x));
      g.fillStyle = held ?? PALETTE.goldBright;
      g.beginPath();
      g.moveTo(3.8 * scale, 0);
      g.lineTo(-2.4 * scale, -3.5 * scale);
      g.lineTo(-2.4 * scale, 3.5 * scale);
      g.closePath();
      g.fill();
    }
    g.restore();
  }

  private drawBrush(ctx: SceneContext, lay: Layout, color: string, u: number, v: number, pressure: number): void {
    const x = lay.cx + u * lay.r / POS_SCALE;
    const y = lay.cy + v * lay.r / POS_SCALE;
    const radius = 2.3 + 4.6 * pressure / 100;
    ctx.r.glow(x, y, radius * 2.8, color, 0.38);
    ctx.r.circle(x, y, radius + 1.3, PALETTE.crackCore);
    ctx.r.circle(x, y, radius, color);
    ctx.r.circle(x - radius * 0.22, y - radius * 0.22, radius * 0.36, PALETTE.goldCore);
  }

  private drawHud(ctx: SceneContext, lay: Layout): void {
    const { r } = ctx;
    const { w, h } = lay;
    const compact = w < 440 || h < 360;
    const y = this.shared ? 60 : 12;
    const height = compact ? 42 : 46;
    const timerW = this.shared ? (w < 360 ? 88 : 110) : (compact ? 64 : 76);
    const tx = lay.hudRail ? 12 : this.shared ? (w - timerW) / 2 : w - 65 - timerW;
    const ty = lay.hudRail && !this.shared ? y + height + 6 : y;
    const railW = Math.min(164, lay.cx - lay.r - 24);
    const repaired = this.plate.seams.reduce((count, seam) => count + Number(seam.sealedS >= seam.totalS), 0);
    const stageText = t("Чаша {0} · {1}/{2}", { 0: (this.stage), 1: (repaired), 2: (this.plate.seams.length) });
    r.panel(tx, ty, timerW, height, 11, 0.78);
    const sec = Math.ceil(this.timeLeft);
    const time = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    const timeY = this.shared || this.stage > 1 ? ty + 14 : ty + height / 2;
    r.text(time, tx + timerW / 2, timeY, compact ? 16 : 18, this.timeLeft <= 15 ? PALETTE.coral : PALETTE.paper, 'center', 800);

    if (this.shared) {
      r.text(stageText, tx + timerW / 2, ty + 29, 10, PALETTE.paper, 'center', 650);
      const sideW = lay.hudRail ? railW : Math.min(164, tx - 20);
      for (let i = 0; i < this.players.length; i++) {
        const p = this.players[i];
        const x = lay.hudRail ? 12 : i === 0 ? tx - 8 - sideW : tx + timerW + 8;
        const py = lay.hudRail ? y + (i + 1) * (height + 6) : y;
        const color = i === 0 ? GOLD : SILVER;
        r.panel(x, py, sideW, height, 11, i === this.localPlayer ? 0.85 : 0.64);
        r.circle(x + 10, py + 14, 3, color);
        r.text(`${i === this.localPlayer ? t('Вы') : t('Партнёр')} ${Math.floor(p.score)}`, x + 18, py + 14, compact ? 10.5 : 13, color, 'left', 800);
        r.text(t("{0} см  ◆{1}  ×{2}", { 0: (Math.round(p.length * 10)), 1: (p.rivets), 2: (multiplier(p.streak)) }), x + 8, py + 31, compact ? 10 : 12, PALETTE.paper, 'left', 650);
      }
    } else {
      const p = this.players[this.localPlayer];
      const width = lay.hudRail ? railW : Math.min(compact ? 168 : 188, tx - 20);
      r.panel(12, y, width, height, 11, 0.76);
      r.text(`${Math.floor(p.score)}  ×${multiplier(p.streak)}`, 23, y + 15, compact ? 15 : 17, PALETTE.goldBright, 'left', 800);
      r.text(stageText, 23, y + 32, compact ? 10 : 11, PALETTE.paper, 'left', 650);
      r.text(`• ${ctx.save.coins}`, width + 2, y + 15, 11, PALETTE.gold, 'right', 700);
      if (this.stage > 1) r.text(t('Остывание'), tx + timerW / 2, ty + 28, 9, PALETTE.paper, 'center', 600);
    }
    if (this.stage > 1) {
      const span = timerW - 16;
      r.roundRect(tx + 8, ty + height - 7, span, 2.5, 1, PALETTE.tableRim);
      if (this.cooling > 0.01) r.roundRect(tx + 8, ty + height - 7, span * this.cooling, 2.5, 1, PALETTE.coral);
    }

    const waiting = this.guest && !this.hostOpen && this.plateClearT === 0 && this.shell.phase === 'playing';
    const hint = waiting ? t('Ждём ведущего') : (this.hintText || t('Ведите перо от золотой точки по трещине'));
    const baseSize = compact ? 11.5 : 13;
    const measured = r.textWidth(hint, baseSize, 600);
    const size = baseSize * Math.min(1, (w - 42) / Math.max(1, measured));
    const width = Math.min(w - 24, measured + 30);
    const bottom = h - 35;
    r.panel((w - width) / 2, bottom, width, 27, 10, 0.73);
    r.text(hint, w / 2, bottom + 14, size, waiting ? PALETTE.paper : this.hintColor, 'center', 600);
  }

  private ensurePlateCache(lay: Layout, dpr: number): void {
    const key = `${this.stage}:${lay.w.toFixed(1)}:${lay.h.toFixed(1)}:${dpr.toFixed(2)}`;
    if (this.cacheKey === key && this.cacheCanvas) return;
    this.cacheKey = key;

    if (!this.cacheCanvas) this.cacheCanvas = document.createElement('canvas');
    const c = this.cacheCanvas;
    c.width = Math.max(1, Math.round(lay.w * dpr));
    c.height = Math.max(1, Math.round(lay.h * dpr));
    const g = c.getContext('2d');
    if (!g) return;

    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderStaticTableAndPlate(g, lay, this.plate);
  }
}

// ---------------- генерация чаши и трещин ----------------

function buildPlate(stage: number, seed: number): PlateSpec {
  const rng = makeRng(seed + stage * 7919);
  const seamCount = Math.min(5, stage + 1);
  const angle = rng() * TAU;
  const handedness = rng() < 0.5 ? 1 : -1;
  const branchAngles = [1.15, -1.95, 1.99, -1.08];
  const branchJoins = [0.33, 0.62, 0.72, 0.25];
  const seams: Seam[] = [];
  for (let i = 0; i < seamCount; i++) {
    const startAngle = i === 0 ? angle : angle + handedness * (branchAngles[i - 1] + (rng() - 0.5) * 0.23);
    const start = { x: Math.cos(startAngle) * 0.78, y: Math.sin(startAngle) * 0.78 };
    const endAngle = angle + Math.PI + (rng() - 0.5) * 0.43;
    const trunk = seams[0];
    const end = trunk ? seamPointAt(trunk, trunk.totalS * (branchJoins[i - 1] + (rng() - 0.5) * 0.045)) :
      { x: Math.cos(endAngle) * 0.76, y: Math.sin(endAngle) * 0.76 };
    const pts = generateCrackPath(rng, start, end, stage);
    for (let k = 1; k < pts.length; k++) {
      pts[k].s = pts[k - 1].s + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
    }
    const totalS = pts[pts.length - 1].s;
    const rivetSites = stage >= 3 ? [0.20, 0.49, 0.78] : [0.24, 0.70];
    const stress: Seam['stress'] = [];
    if (stage > 1) {
      const center = 0.43 + (rng() - 0.5) * 0.12;
      stress.push({ from: totalS * (center - 0.10), to: totalS * (center + 0.10) });
      if (stage >= 4) stress.push({ from: totalS * 0.73, to: totalS * 0.89 });
    }
    seams.push({
      pts, totalS, sealedS: 0, ink: new Uint8Array(pts.length - 1), stress, chips: [],
      rivets: rivetSites.map(s => ({ s: totalS * (s + (rng() - 0.5) * 0.05), mark: 0 })),
    });
  }

  return { ceramic: CERAMICS[(stage - 1) % CERAMICS.length], seams };
}

function generateCrackPath(
  rng: () => number,
  start: { x: number; y: number },
  end: { x: number; y: number },
  stage: number,
): NormPt[] {
  const anchors = [start];
  const nodes = Math.min(9, stage + 4);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  const amplitude = (0.079 + Math.min(0.13, stage * 0.022)) * Math.min(1, len);
  const phase = rng() * TAU;
  const frequency = 1.12 + Math.min(0.85, stage * 0.13);
  for (let i = 1; i < nodes; i++) {
    const t = i / nodes;
    const bend = amplitude * Math.sin(t * Math.PI) *
      (0.78 * Math.sin(t * TAU * frequency + phase) + (rng() - 0.5) * 0.43);
    anchors.push({ x: start.x + dx * t - dy / len * bend, y: start.y + dy * t + dx / len * bend });
  }
  anchors.push(end);

  // Сглаженная дискретизация (Catmull-Rom) для ровной линии трещины
  const out: NormPt[] = [];
  const sub = 8;
  for (let i = 0; i < anchors.length - 1; i++) {
    const p0 = anchors[Math.max(0, i - 1)];
    const p1 = anchors[i];
    const p2 = anchors[i + 1];
    const p3 = anchors[Math.min(anchors.length - 1, i + 2)];
    for (let j = 0; j < sub; j++) {
      const t = j / sub;
      out.push({
        x: catmull(p0.x, p1.x, p2.x, p3.x, t),
        y: catmull(p0.y, p1.y, p2.y, p3.y, t),
        s: 0,
      });
    }
  }
  const last = anchors[anchors.length - 1];
  out.push({ x: last.x, y: last.y, s: 0 });
  return out;
}

function catmull(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (
    2 * p1 +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

function seamPointAt(seam: Seam, s: number): { x: number; y: number } {
  const pts = seam.pts;
  if (s <= 0) return pts[0];
  if (s >= seam.totalS) return pts[pts.length - 1];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (s <= b.s) {
      const t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
      return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
    }
  }
  return pts[pts.length - 1];
}

function closestOnSeamWindow(
  seam: Seam,
  u: number,
  v: number,
  sMin: number,
  sMax: number,
  out: { s: number; dist: number },
): void {
  const pts = seam.pts;
  let bestDist = Infinity;
  let bestS = sMin;

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (a.s > sMax) break;
    if (b.s < sMin) continue;

    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const len2 = abx * abx + aby * aby;
    let t = len2 > 1e-8 ? ((u - a.x) * abx + (v - a.y) * aby) / len2 : 0;
    t = clamp(t, 0, 1);
    let s = lerp(a.s, b.s, t);
    if (s < sMin) {
      s = sMin;
      t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 0;
    } else if (s > sMax) {
      s = sMax;
      t = b.s > a.s ? (s - a.s) / (b.s - a.s) : 1;
    }
    const px = lerp(a.x, b.x, t);
    const py = lerp(a.y, b.y, t);
    const d = Math.hypot(u - px, v - py);
    if (d < bestDist) {
      bestDist = d;
      bestS = s;
    }
  }

  out.s = bestS;
  out.dist = bestDist;
}

function paintInk(seam: Seam, from: number, to: number, player: Player, pressure: number): void {
  const code = 1 + player * 32 + Math.round((pressure - 0.2) * 31 / 0.8);
  for (let i = 0; i < seam.ink.length && seam.pts[i].s < to; i++) {
    if (seam.pts[i + 1].s <= from) continue;
    const old = seam.ink[i];
    // A new brush cannot recolor a cell that the other player already deposited.
    if (old === 0 || ((old - 1) >> 5) === player) seam.ink[i] = code;
  }
}

function pointSegmentDistance(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy), 0, 1);
  return Math.hypot(x - (ax + dx * t), y - (ay + dy * t));
}

function newStats(): PlayerStats {
  return { score: 0, length: 0, rivets: 0, streak: 0, mistakes: 0, coins: 0 };
}

function multiplier(streak: number): number {
  return streak >= 3 ? 3 : streak >= 2 ? 2 : 1;
}

function isInt(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isInkPoint(value: unknown): value is InkPoint {
  if (!Array.isArray(value) || value.length !== 4) return false;
  const [x, y, pressure, ms]: unknown[] = value;
  return isInt(x, -4000, 4000) && isInt(y, -4000, 4000) && isInt(pressure, 20, 100) && isInt(ms, 0);
}

function readBrushTip(value: unknown, seamCount: number): BrushTip | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length !== 5) return undefined;
  const [id, seam, x, y, pressure]: unknown[] = value;
  if (!isInt(id, 1) || !isInt(seam, 0, seamCount - 1) || !isInt(x, -4000, 4000) || !isInt(y, -4000, 4000) ||
    !isInt(pressure, 20, 100)) return undefined;
  return [id, seam, x, y, pressure];
}

function readStats(value: unknown): PlayerStats | null {
  if (!Array.isArray(value) || value.length !== 6) return null;
  const [score, length, rivets, streak, mistakes, coins]: unknown[] = value;
  if (!isInt(score, 0) || !isInt(length, 0) || !isInt(rivets, 0) || !isInt(streak, 0, rivets) ||
    !isInt(mistakes, 0) || !isInt(coins, 0)) return null;
  return { score: score / 100, length: length / ARC_SCALE, rivets, streak, mistakes, coins };
}

function readPathView(value: unknown, seam: Seam): {
  fraction: number; ink: string; marks: RivetMark[]; chips: number[];
} | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [fraction, ink, rivets, chipList]: unknown[] = value;
  if (!isInt(fraction, 0, FRACTION_SCALE) || typeof ink !== 'string' || ink.length !== seam.ink.length ||
    /[^.0-9A-Za-z_-]/.test(ink) || typeof rivets !== 'string' || rivets.length !== seam.rivets.length ||
    !Array.isArray(chipList) || chipList.length > 3) return null;
  const marks: RivetMark[] = [];
  for (const mark of rivets) {
    if (mark === '0') marks.push(0);
    else if (mark === '1') marks.push(1);
    else if (mark === '2') marks.push(2);
    else if (mark === '3') marks.push(3);
    else return null;
  }
  const chips: number[] = [];
  for (const chip of chipList) {
    if (!isInt(chip, 0, Math.round(seam.totalS * ARC_SCALE))) return null;
    chips.push(Math.min(seam.totalS, chip / ARC_SCALE));
  }
  return { fraction, ink, marks, chips };
}

function tracePolyline(
  g: CanvasRenderingContext2D,
  pts: NormPt[],
  cx: number,
  cy: number,
  r: number,
  sStart: number,
  sEnd: number,
  first = 0,
): void {
  if (sEnd <= sStart) return;
  g.beginPath();
  let started = false;
  for (let i = first; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (a.s >= sEnd) break;
    if (b.s <= sStart) continue;
    const segLen = b.s - a.s;
    const t0 = segLen > 1e-6 ? clamp((sStart - a.s) / segLen, 0, 1) : 0;
    const t1 = segLen > 1e-6 ? clamp((sEnd - a.s) / segLen, 0, 1) : 1;
    const x0 = cx + lerp(a.x, b.x, t0) * r;
    const y0 = cy + lerp(a.y, b.y, t0) * r;
    const x1 = cx + lerp(a.x, b.x, t1) * r;
    const y1 = cy + lerp(a.y, b.y, t1) * r;
    if (!started) {
      g.moveTo(x0, y0);
      started = true;
    }
    g.lineTo(x1, y1);
  }
}

// ---------------- статическая отрисовка стола и фарфора ----------------

function renderStaticTableAndPlate(g: CanvasRenderingContext2D, lay: Layout, plate: PlateSpec): void {
  const { w, h, cx, cy, r } = lay;

  // 1. Фон оптического стола
  const bg = g.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, PALETTE.bgTop);
  bg.addColorStop(1, PALETTE.bgBot);
  g.fillStyle = bg;
  g.fillRect(0, 0, w, h);

  // Тонкая чертёжная сетка стола
  g.save();
  g.strokeStyle = PALETTE.seaGlass;
  g.globalAlpha = 0.055;
  g.lineWidth = 1;
  const step = 32;
  g.beginPath();
  for (let x = (cx % step); x < w; x += step) {
    g.moveTo(x, 0); g.lineTo(x, h);
  }
  for (let y = (cy % step); y < h; y += step) {
    g.moveTo(0, y); g.lineTo(w, y);
  }
  g.stroke();

  // Подложка реставрационного коврика
  g.globalAlpha = 1;
  g.fillStyle = PALETTE.tableMat;
  g.strokeStyle = PALETTE.tableRim;
  g.lineWidth = 2;
  g.beginPath();
  g.arc(cx, cy, r + 7, 0, TAU);
  g.fill();
  g.stroke();
  g.restore();

  // 2. Тень под фарфоровой чашей
  g.save();
  const sh = g.createRadialGradient(cx, cy + 3, r * 0.7, cx, cy + 3, r + 6);
  sh.addColorStop(0, 'rgba(4,10,18,0.55)');
  sh.addColorStop(1, 'rgba(4,10,18,0)');
  g.fillStyle = sh;
  g.fillRect(cx - r - 6, cy - r - 3, (r + 6) * 2, (r + 6) * 2);
  g.restore();

  const { kind, rim, well } = plate.ceramic;
  const scalloped = kind === 'celadon';
  g.save();
  g.translate(cx, cy);
  g.scale(r, r);

  // All three plates share the same normalized playing surface; only the rim and glaze change.
  const bodyGrad = g.createRadialGradient(-0.24, -0.26, 0.08, 0, 0, 1);
  bodyGrad.addColorStop(0, rim[0]);
  bodyGrad.addColorStop(0.72, rim[1]);
  bodyGrad.addColorStop(0.955, rim[2]);
  bodyGrad.addColorStop(1, rim[3]);
  g.fillStyle = bodyGrad;
  tracePlateRim(g, 1, scalloped);
  g.fill();
  g.clip();

  const wellGrad = g.createRadialGradient(0.08, 0.12, 0.12, 0, 0, 0.8);
  wellGrad.addColorStop(0, well[0]);
  wellGrad.addColorStop(0.85, well[1]);
  wellGrad.addColorStop(1, well[2]);
  g.fillStyle = wellGrad;
  tracePlateRim(g, 0.8, false);
  g.fill();

  if (kind === 'celadon') drawCeladonRim(g);
  else if (kind === 'indigo') drawIndigoRim(g);
  else drawRustRim(g);
  g.restore();
}

const CELADON_FLUTES = 12;

function tracePlateRim(g: CanvasRenderingContext2D, radius: number, scalloped: boolean): void {
  g.beginPath();
  if (!scalloped) {
    g.arc(0, 0, radius, 0, TAU);
  } else {
    const steps = CELADON_FLUTES * 16;
    g.moveTo(radius, 0);
    for (let i = 1; i < steps; i++) {
      const a = i * TAU / steps;
      const d = radius * (0.958 + 0.042 * Math.cos(a * CELADON_FLUTES));
      g.lineTo(d * Math.cos(a), d * Math.sin(a));
    }
  }
  g.closePath();
}

function strokeRing(g: CanvasRenderingContext2D, radius: number, width: number, color: string, scalloped = false): void {
  tracePlateRim(g, radius, scalloped);
  g.strokeStyle = color;
  g.lineWidth = width;
  g.stroke();
}

function drawCeladonRim(g: CanvasRenderingContext2D): void {
  strokeRing(g, 0.98, 0.013, '#417A6F', true);
  strokeRing(g, 0.962, 0.012, '#CFEDD9', true);
  strokeRing(g, 0.808, 0.008, '#72A99B');
  // A paired light and shadow at each flute gives the molded lip a relief edge.
  for (let i = 0; i < CELADON_FLUTES; i++) {
    g.save();
    g.rotate((i + 0.5) * TAU / CELADON_FLUTES);
    g.beginPath();
    g.moveTo(0.81, 0.003);
    g.quadraticCurveTo(0.855, -0.014, 0.885, 0.001);
    g.strokeStyle = '#6D9F91';
    g.lineWidth = 0.013;
    g.stroke();
    g.translate(0, 0.007);
    g.beginPath();
    g.moveTo(0.814, 0.003);
    g.quadraticCurveTo(0.855, -0.014, 0.884, 0.001);
    g.strokeStyle = '#DCEEDD';
    g.lineWidth = 0.008;
    g.stroke();
    g.restore();
  }
}

function drawIndigoRim(g: CanvasRenderingContext2D): void {
  strokeRing(g, 0.967, 0.026, '#283D69');
  strokeRing(g, 0.934, 0.008, '#6382A8');
  strokeRing(g, 0.804, 0.009, '#466994');
  for (let i = 0; i < 12; i++) {
    g.save();
    g.rotate(i * TAU / 12);
    g.translate(0.865, 0);
    for (let petal = 0; petal < 5; petal++) {
      const a = petal * TAU / 5 + (i % 2) * 0.32;
      g.beginPath();
      g.ellipse(0.029 * Math.cos(a), 0.029 * Math.sin(a), 0.033, 0.017, a, 0, TAU);
      g.fillStyle = petal % 2 ? '#6388B4' : '#395D8E';
      g.fill();
    }
    g.beginPath();
    g.arc(0, 0, 0.014, 0, TAU);
    g.fillStyle = '#F4F5ED';
    g.fill();
    g.fillStyle = '#547AA8';
    g.beginPath();
    g.ellipse(0.014, 0.15, 0.04, 0.012, 1.1, 0, TAU);
    g.fill();
    g.beginPath();
    g.ellipse(-0.035, 0.20, 0.032, 0.012, 2.1, 0, TAU);
    g.fill();
    g.restore();
  }
}

function drawRustRim(g: CanvasRenderingContext2D): void {
  strokeRing(g, 0.921, 0.116, '#A25C3B');
  strokeRing(g, 0.885, 0.023, '#C78358');
  strokeRing(g, 0.957, 0.01, '#E5BD91');
  strokeRing(g, 0.854, 0.009, '#8C553B');
  strokeRing(g, 0.817, 0.014, '#BF8A60');
  // Wheel-thrown slip band with short groups of buff comb marks.
  g.strokeStyle = '#E9C39A';
  g.lineWidth = 0.008;
  g.beginPath();
  for (let i = 0; i < 32; i++) {
    const a = i * TAU / 32;
    for (let j = -1; j <= 1; j++) {
      const t = a + j * 0.027;
      const d = j === 0 ? 0.9 : 0.912;
      g.moveTo(d * Math.cos(t), d * Math.sin(t));
      g.lineTo(0.941 * Math.cos(t + 0.017), 0.941 * Math.sin(t + 0.017));
    }
  }
  g.stroke();
}
