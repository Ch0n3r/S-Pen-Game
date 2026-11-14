/**
 * ДУЭЛЬ — игра вдвоём на двух телефонах рядом.
 *
 * Соединение держит нативная часть (Google Nearby Connections: Bluetooth и
 * Wi-Fi, поиск устройств поблизости, приглашение и подтверждение). Здесь —
 * только состояние и обмен короткими сообщениями:
 *   start {game}   — «я запустил эту игру, запускай тоже»
 *   score {s}      — мой текущий счёт, несколько раз в секунду
 *   done  {s}      — мой раунд окончен с таким счётом
 *
 * Режим один на все мини-игры: оба играют одновременно, видят счёт друг
 * друга, побеждает набравший больше. Общего игрового поля нет.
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

class Duel {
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
  /** Соперник запустил игру — меню должно запустить её и у нас. */
  wantStart = '';
  private game = '';
  private lastSent = 0;

  readonly myName: string;

  constructor() {
    let name = '';
    try { name = localStorage.getItem('spen-arcade-name') ?? ''; } catch { /* нет хранилища */ }
    if (!name) {
      name = `Игрок ${100 + Math.floor(Math.random() * 900)}`;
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
    this.state = 'off';
    this.peers = []; this.incoming = null; this.pending = ''; this.peerName = '';
  }

  invite(p: Peer) {
    this.pending = p.id;
    try { window.NearbyNative?.invite(p.id); } catch { this.pending = ''; }
  }

  answer(accept: boolean) {
    const p = this.incoming;
    if (!p) return;
    this.incoming = null;
    try { window.NearbyNative?.answer(p.id, accept); } catch { /* соединение пропало */ }
  }

  private send(obj: Record<string, unknown>) {
    if (!this.connected) return;
    try { window.NearbyNative?.send(JSON.stringify(obj)); } catch { /* соединение пропало */ }
  }

  /** Я запускаю игру: зовём соперника в неё же и обнуляем счёт раунда. */
  startRound(game: string, announce: boolean) {
    this.game = game;
    this.oppScore = 0; this.oppDone = false; this.wantStart = '';
    if (announce) this.send({ t: 'start', game });
  }

  /** Текущий счёт — не чаще четырёх раз в секунду. */
  reportScore(score: number) {
    const now = performance.now();
    if (now - this.lastSent < 250) return;
    this.lastSent = now;
    this.send({ t: 'score', game: this.game, s: Math.floor(score) });
  }

  reportDone(score: number) { this.send({ t: 'done', game: this.game, s: Math.floor(score) }); }

  private handle(json: string) {
    let e: Record<string, unknown>;
    try { e = JSON.parse(json); } catch { return; }
    const id = String(e.id ?? ''), name = String(e.name ?? 'Игрок').slice(0, 24);
    switch (e.t) {
      case 'found':
        if (!this.peers.some(p => p.id === id)) this.peers.push({ id, name });
        break;
      case 'lost':
        this.peers = this.peers.filter(p => p.id !== id);
        break;
      case 'invite':
        // Мы сами позвали этого игрока — подтверждаем без вопроса.
        if (this.pending === id) { try { window.NearbyNative?.answer(id, true); } catch { /* пропало */ } }
        else this.incoming = { id, name };
        break;
      case 'connected':
        this.state = 'connected';
        this.peerName = name || this.peers.find(p => p.id === id)?.name || 'соперник';
        this.pending = ''; this.incoming = null;
        break;
      case 'rejected':
        this.pending = '';
        break;
      case 'disconnected':
        this.state = 'off';
        this.peerName = ''; this.pending = '';
        break;
      case 'error':
        this.error = String(e.m ?? '').slice(0, 80);
        this.state = 'off';
        break;
      case 'msg': {
        let m: Record<string, unknown>;
        try { m = JSON.parse(String(e.d)); } catch { return; }
        const s = Number(m.s);
        if (m.t === 'start' && typeof m.game === 'string' && /^[a-z]{1,16}$/.test(m.game)) this.wantStart = m.game;
        else if (m.t === 'score' && Number.isFinite(s)) this.oppScore = s;
        else if (m.t === 'done' && Number.isFinite(s)) { this.oppScore = s; this.oppDone = true; }
        break;
      }
    }
  }
}

export const duel = new Duel();
