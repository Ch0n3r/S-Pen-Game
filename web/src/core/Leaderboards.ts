import { GAMES } from './ArcadeCatalog';

export interface LeaderboardRow {
  rank: number;
  name: string;
  score: number;
  displayScore: string;
  own?: boolean;
}

export interface LeaderboardData {
  ok: boolean;
  game: string;
  rows: LeaderboardRow[];
  own: LeaderboardRow | null;
  error?: string;
}

const lastSent = new Map<string, number>();
let nextRequestId = 0;
const pending = new Map<number, { cb: (data: LeaderboardData) => void; timer: ReturnType<typeof setTimeout> }>();

function bridge() {
  try { return window.PlayGamesNative; } catch { return undefined; }
}

/** Доступны ли настроенные таблицы лидеров Play Games. */
export function hasLeaderboards(): boolean {
  try { return bridge()?.hasLeaderboards?.() === true; } catch { return false; }
}

/** Отправить рекорд в таблицу лидеров игры (только если он выше отправленного). */
export function submitLeaderboardScore(game: string, score: number): boolean {
  const value = Math.floor(score);
  if (!Number.isFinite(value) || value <= 0) return false;
  if (!GAMES.some((g) => g.id === game)) return false;
  const prev = lastSent.get(game) ?? 0;
  if (value <= prev) return false;
  const pg = bridge();
  if (!pg?.hasLeaderboards?.()) return false;
  try {
    pg.submitScore?.(game, value);
    lastSent.set(game, value);
    return true;
  } catch {
    return false;
  }
}

/** Отправить все рекорды из сохранения (для синка после рестарта/облака). */
export function submitAllLeaderboardScores(best: Record<string, number>) {
  for (const g of GAMES) {
    const score = best[g.id];
    if (typeof score === 'number') submitLeaderboardScore(g.id, score);
  }
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function parseLeaderboardPayload(game: string, json: string): LeaderboardData {
  const empty: LeaderboardData = { ok: false, game, rows: [], own: null, error: 'parse' };
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (!raw || raw.ok !== true) return { ...empty, error: typeof raw?.error === 'string' ? raw.error : 'load' };
    const toRow = (v: unknown): LeaderboardRow | null => {
      if (!v || typeof v !== 'object') return null;
      const r = v as Record<string, unknown>;
      const rank = num(r.rank);
      const score = num(r.score);
      const name = typeof r.name === 'string' && r.name.trim() ? r.name : '—';
      const displayScore = typeof r.displayScore === 'string' && r.displayScore ? r.displayScore : String(score);
      if (rank <= 0 && score <= 0) return null;
      return { rank, name, score, displayScore, own: r.own === true };
    };
    const rows = Array.isArray(raw.rows)
      ? raw.rows.map(toRow).filter((x): x is LeaderboardRow => x !== null)
      : [];
    rows.sort((a, b) => a.rank - b.rank);
    const own = toRow(raw.own);
    return { ok: true, game: typeof raw.game === 'string' ? raw.game : game, rows, own };
  } catch {
    return empty;
  }
}

/** Запросить топ и своё место. Колбэк вызывается один раз. */
export function requestLeaderboard(game: string, cb: (data: LeaderboardData) => void) {
  if (!hasLeaderboards()) { cb({ ok: false, game, rows: [], own: null, error: 'unavailable' }); return; }
  const id = ++nextRequestId;
  const done = (data: LeaderboardData) => {
    const p = pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(id);
    p.cb(data);
  };
  const timer = setTimeout(() => done({ ok: false, game, rows: [], own: null, error: 'timeout' }), 12000);
  pending.set(id, { cb, timer });
  try {
    const spen = window.__spen as { onLeaderboard?: (rid: number, json: string) => void } | undefined;
    if (spen) {
      const prev = spen.onLeaderboard;
      spen.onLeaderboard = (rid, json) => {
        prev?.(rid, json);
        if (rid === id) done(parseLeaderboardPayload(game, json));
      };
    }
    bridge()?.requestLeaderboard?.(game, id);
  } catch {
    done({ ok: false, game, rows: [], own: null, error: 'request' });
  }
}

/** Открыть штатный экран лидерборда Play Игр. */
export function showNativeLeaderboard(game: string): boolean {
  try { return bridge()?.showLeaderboard?.(game) === true; } catch { return false; }
}
