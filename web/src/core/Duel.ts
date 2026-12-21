import { t } from './i18n';
/**
 * ДУЭЛЬ — игра вдвоём на двух телефонах рядом.
 *
 * Соединение держит нативная часть (Google Nearby Connections: Bluetooth и
 * Wi-Fi, поиск устройств поблизости, приглашение и подтверждение). Здесь —
 * только состояние и обмен короткими сообщениями:
 *   start/restart — ведущий подтверждает игру, зерно и номер раунда
 *   score/done   — счёт или результат текущего раунда
 *   leave        — выход из матча (в том числе во время реванша)
 *   state/evt     — состояние и отдельные события мини-игры
 *
 * В дуэли оба играют одновременно и видят счёт друг друга. Мини-игры
 * могут дополнительно синхронизировать поле или действия игроков.
 */
declare global {
  interface Window {
    NearbyNative?: {
      start(name: string): void;
      stop(): void;
      invite(id: string): void;
      answer(id: string, accept: boolean): void;
      send(text: string): void;
      disconnect(): void;
    };
  }
}

interface Peer { id: string; name: string; }

const stateEncoder = new TextEncoder();
const stateBytes = new Uint8Array(3800);

export class Duel {
  /** Есть ли мост к устройствам рядом (только в APK). */
  get available() { return typeof window !== 'undefined' && !!window.NearbyNative; }

  state: 'off' | 'searching' | 'connected' = 'off';
  peers: Peer[] = [];
  /** Входящее приглашение, на которое надо ответить. */
  incoming: Peer | null = null;
  /** Кому отправили приглашение и ждём ответа. */
  pending = '';
  peerName = '';
  error = '';

  oppScore = 0;
  oppDone = false;
  /** Подтверждённый старт: меню открывает игру на обоих устройствах. */
  wantStart = '';
  /** Подтверждённый реванш: оба устройства начинают новый раунд. */
  wantRestart = '';
  private game = '';
  get activeGame() { return this.game; }
  private round = 0;
  private match = 0;
  /** Локальный маркер матча: не меняется при реванше и не повторяется после разрыва. */
  get activeMatch() { return this.matchToken; }
  private matchToken: symbol | null = null;
  /** Общее зерно раунда: у обоих одна и та же трасса и те же пещеры. */
  seed = 1;
  /** Где сейчас соперник (для «призрака» в гонке и полёте). */
  opp: { x: number; y: number; a: number; at: number; [key: string]: unknown } | null = null;
  private lastPos = 0;
  private lastSent = 0;
  private lastState = -Infinity;
  private transport: ((json: string) => void) | null = null;
  isHost = true;
  private listeners: Set<(m: Record<string, unknown>) => void> = new Set();

  on(fn: (m: Record<string, unknown>) => void) { this.listeners.add(fn); }
  off(fn: (m: Record<string, unknown>) => void) { this.listeners.delete(fn); }

  readonly myName: string;

  constructor() {
    let name = '';
    try { name = localStorage.getItem('spen-arcade-name') ?? ''; } catch { /* нет хранилища */ }
    if (!name) {
      name = `${t('Игрок')} ${100 + Math.floor(Math.random() * 900)}`;
      try { localStorage.setItem('spen-arcade-name', name); } catch { /* нет хранилища */ }
    }
    this.myName = name;
  }

  /** Подписаться на события моста. Зовётся один раз, когда создан ввод. */
  bind() {
    if (typeof window === 'undefined' || !window.__spen) return;
    (window.__spen as unknown as { onNearby: (json: string) => void }).onNearby = (json) => this.handle(json);
  }

  get connected() { return this.state === 'connected'; }

  search() {
    if (!this.available || this.state !== 'off') return;
    this.state = 'searching';
    this.peers = []; this.incoming = null; this.pending = ''; this.error = '';
    try { window.NearbyNative!.start(this.myName); } catch { this.state = 'off'; }
  }

  stop() {
    try { window.NearbyNative?.stop(); window.NearbyNative?.disconnect(); } catch { /* уже остановлено */ }
    this.closeLink();
  }

  invite(p: Peer) {
    this.pending = p.id;
    this.isHost = true;
    try { window.NearbyNative?.invite(p.id); } catch { this.pending = ''; }
  }

  answer(accept: boolean) {
    const p = this.incoming;
    if (!p) return;
    this.incoming = null;
    if (accept) this.isHost = false;
    try { window.NearbyNative?.answer(p.id, accept); } catch { /* соединение пропало */ }
  }

  setTransport(fn: ((json: string) => void) | null) { this.transport = fn; }

  /** Принимает и сообщения транспорта, и события нативного моста. */
  injectMessage(json: string) { this.handle(json); }

  private transmit(json: string) {
    if (this.transport) this.transport(json);
    else if (typeof window !== 'undefined') window.NearbyNative?.send(json);
  }

  send(obj: Record<string, unknown>) {
    if (!this.connected) return;
    try { this.transmit(JSON.stringify(obj)); } catch { /* соединение пропало */ }
  }

  /** С объявлением гость только запрашивает старт; решение принимает ведущий. */
  startRound(game: string, announce: boolean) {
    if (announce) {
      if (!this.connected || this.game || !/^[a-z]{1,16}$/.test(game)) return;
      if (this.isHost) this.commitRound(game, false);
      else this.send({ t: 'start_request', game, round: this.round });
    } else {
      if (game && this.round === 0) this.match = this.round = 1;
      if (game) this.matchToken ??= Symbol();
      this.resetRound(game);
    }
  }

  private resetRound(game = '') {
    this.game = game;
    if (!game) this.matchToken = null;
    this.oppScore = 0; this.oppDone = false; this.opp = null;
    this.wantStart = ''; this.wantRestart = '';
    this.lastState = this.lastPos = this.lastSent = -Infinity;
  }

  private closeLink() {
    this.state = 'off';
    this.peers = []; this.incoming = null; this.pending = ''; this.peerName = '';
    this.round = this.match = 0;
    this.seed = 1;
    this.resetRound();
  }

  private applyRound(game: string, seed: number, round: number, restart: boolean) {
    this.seed = seed;
    this.round = round;
    if (!restart) {
      this.match = round;
      this.matchToken = Symbol();
    }
    this.resetRound(game);
    if (restart) this.wantRestart = game;
    else this.wantStart = game;
  }

  private commitRound(game: string, restart: boolean) {
    const base = this.seed;
    const next = 1 + Math.floor(Math.random() * 60000);
    const seed = next === base ? next % 60000 + 1 : next;
    const round = this.round + 1;
    this.applyRound(game, seed, round, restart);
    this.send({ t: restart ? 'restart' : 'start', game, seed, round, match: this.match, base });
  }

  private sendRound(obj: Record<string, unknown>) {
    if (this.game && !this.wantRestart) {
      this.send({ ...obj, game: this.game, seed: this.seed, round: this.round });
    }
  }

  reportLeave() {
    if (!this.connected || !this.game) return;
    const game = this.game;
    // Сначала закрываем локальный раунд, даже если транспорт синхронный.
    this.resetRound();
    this.send({ t: this.isHost ? 'leave' : 'leave_request', game, match: this.match, round: this.round });
  }

  /** Текущий счёт — не чаще четырёх раз в секунду. */
  reportScore(score: number) {
    if (!this.connected || !this.game || this.wantRestart) return;
    const now = performance.now();
    if (now - this.lastSent < 250) return;
    this.lastSent = now;
    this.sendRound({ t: 'score', s: Math.floor(score) });
  }

  /** Моё положение — десять раз в секунду, сопернику для синхронизации. */
  reportPos(x: number, y: number, a: number, extra?: Record<string, unknown>) {
    if (!this.connected || !this.game || this.wantRestart) return;
    const now = performance.now();
    if (now - this.lastPos < 60) return;
    this.lastPos = now;
    const payload: Record<string, unknown> = {
      t: 'pos',
      x: Math.round(x),
      y: Math.round(y),
      a: Math.round(a * 100) / 100,
      ...extra,
    };
    this.sendRound(payload);
  }

  reportDone(score: number) { this.sendRound({ t: 'done', s: Math.floor(score) }); }

  reportRestart() {
    if (!this.connected || !this.game || this.wantStart || this.wantRestart) return;
    if (this.isHost) this.commitRound(this.game, true);
    else this.send({ t: 'restart_request', game: this.game, round: this.round, base: this.seed });
  }

  /** Частые снимки: собственный лимит частоты и запас до лимита Nearby. */
  sendState(obj: Record<string, unknown>, minMs = 50) {
    if (!this.connected || !this.game || this.wantRestart) return;
    const now = performance.now();
    if (now - this.lastState < minMs) return;
    try {
      const json = JSON.stringify({ t: 'state', ...obj, game: this.game, seed: this.seed, round: this.round });
      if (json.length > stateBytes.length || stateEncoder.encodeInto(json, stateBytes).read !== json.length) return;
      this.lastState = now;
      this.transmit(json);
    } catch { /* соединение пропало или состояние не сериализуется */ }
  }

  /** Событие отправляется независимо от таймеров состояния и позиции. */
  sendEvent(obj: Record<string, unknown>) {
    this.sendRound({ ...obj, t: 'evt' });
  }

  private handle(json: string) {
    let e: Record<string, unknown>;
    try { e = JSON.parse(json); } catch { return; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) return;
    const id = String(e.id ?? ''), name = String(e.name ?? t('Игрок')).slice(0, 24);
    switch (e.t) {
      case 'found':
        if (!this.peers.some(p => p.id === id)) this.peers.push({ id, name });
        break;
      case 'lost':
        this.peers = this.peers.filter(p => p.id !== id);
        break;
      case 'invite':
        if (this.connected || !id) break;
        // Мы сами позвали этого игрока — подтверждаем без вопроса.
        if (this.pending === id) { this.isHost = true; try { window.NearbyNative?.answer(id, true); } catch { /* пропало */ } }
        else { this.isHost = false; this.incoming = { id, name }; }
        break;
      case 'connected':
        if (!this.connected) {
          this.round = this.match = 0;
          this.seed = 1;
          this.resetRound();
        }
        if (typeof e.host === 'boolean') this.isHost = e.host;
        this.state = 'connected';
        this.peerName = name || this.peers.find(p => p.id === id)?.name || t('соперник');
        this.pending = ''; this.incoming = null;
        break;
      case 'rejected':
        if (this.pending === id) this.pending = '';
        if (this.incoming?.id === id) this.incoming = null;
        break;
      case 'disconnected':
        this.closeLink();
        break;
      case 'error':
        this.error = String(e.m ?? '').slice(0, 80);
        this.closeLink();
        break;
      case 'msg': {
        let message: Record<string, unknown>;
        try { message = JSON.parse(String(e.d)); } catch { return; }
        this.handleMessage(message);
        break;
      }
      default:
        this.handleMessage(e);
    }
  }

  private handleMessage(m: Record<string, unknown>) {
    if (!this.connected || !m || typeof m !== 'object' || Array.isArray(m)) return;
    const { game, seed, round, match, base } = m;
    switch (m.t) {
      case 'start_request':
        if (this.isHost && !this.game && round === this.round && typeof game === 'string' && /^[a-z]{1,16}$/.test(game)) {
          this.commitRound(game, false);
        }
        return;
      case 'start':
        if (!this.isHost && typeof game === 'string' && /^[a-z]{1,16}$/.test(game)
          && typeof seed === 'number' && Number.isSafeInteger(seed) && seed > 0
          && typeof round === 'number' && Number.isSafeInteger(round) && round > this.round && match === round) {
          this.applyRound(game, seed, round, false);
        }
        return;
      case 'restart_request':
        if (this.isHost && game === this.game && round === this.round && base === this.seed) this.reportRestart();
        return;
      case 'restart':
        if (!this.isHost && this.game && game === this.game && match === this.match && base === this.seed
          && typeof round === 'number' && round === this.round + 1
          && typeof seed === 'number' && Number.isSafeInteger(seed) && seed > 0) {
          this.applyRound(this.game, seed, round, true);
        }
        return;
      case 'leave_request':
        // Выход относится ко всему матчу: запрос может пересечься с реваншем.
        if (this.isHost && match === this.match && game === this.game
          && typeof round === 'number' && Number.isSafeInteger(round) && round >= this.match && round <= this.round) {
          this.reportLeave();
        }
        return;
      case 'leave':
        if (!this.isHost && typeof match === 'number' && Number.isSafeInteger(match) && match > 0 && match >= this.match
          && typeof game === 'string' && (!this.game || match > this.match || game === this.game)
          && typeof round === 'number' && Number.isSafeInteger(round) && round >= match && round >= this.round) {
          this.match = match;
          this.round = round;
          this.resetRound();
        }
        return;
    }

    if (!this.game || this.wantRestart || game !== this.game || seed !== this.seed || round !== this.round) return;
    const { s, x, y, a } = m;
    if (m.t === 'pos' && typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
      this.opp = { ...m, x, y, a: typeof a === 'number' && Number.isFinite(a) ? a : 0, at: performance.now() };
    }
    else if (m.t === 'score' && !this.oppDone && typeof s === 'number' && Number.isFinite(s)) this.oppScore = s;
    else if (m.t === 'done' && typeof s === 'number' && Number.isFinite(s)) { this.oppScore = s; this.oppDone = true; }
    for (const l of this.listeners) l(m);
  }
}

export const duel = new Duel();
