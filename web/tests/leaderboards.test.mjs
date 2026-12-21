import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { createServer } from 'vite';
import { serverOptions } from './peer-fixture.mjs';

let vite, mod;
before(async () => {
  vite = await createServer(serverOptions());
  mod = await vite.ssrLoadModule('/src/core/Leaderboards.ts');
});
after(async () => { await vite?.close(); });

it('parses leaderboard payload, sorts rows by rank and keeps own score', () => {
  const data = mod.parseLeaderboardPayload('sky', JSON.stringify({
    ok: true,
    game: 'sky',
    rows: [
      { rank: 2, name: 'Bob', score: 40, displayScore: '40' },
      { rank: 1, name: 'Ann', score: 90, displayScore: '90' },
      { rank: 0, name: '', score: 0, displayScore: '0' },
    ],
    own: { rank: 5, name: 'Me', score: 10, displayScore: '10', own: true },
  }));
  assert.equal(data.ok, true);
  assert.deepEqual(data.rows.map((r) => r.rank), [1, 2]);
  assert.equal(data.rows[0].name, 'Ann');
  assert.equal(data.own?.rank, 5);
  assert.equal(data.own?.own, true);
});

it('reports failures and malformed JSON safely', () => {
  const failed = mod.parseLeaderboardPayload('race', JSON.stringify({ ok: false, error: 'auth' }));
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'auth');
  assert.deepEqual(failed.rows, []);
  const bad = mod.parseLeaderboardPayload('race', '{not json');
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'parse');
});
