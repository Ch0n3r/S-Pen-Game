import assert from 'node:assert/strict';
import { before, after, it } from 'node:test';
import { createServer } from 'vite';
import { serverOptions } from './peer-fixture.mjs';

let vite, mod, i18n;
before(async () => {
  vite = await createServer(serverOptions());
  mod = await vite.ssrLoadModule('/src/core/Achievements.ts');
  i18n = await vite.ssrLoadModule('/src/core/i18n.ts');
});
after(async () => { await vite?.close(); });

const base = () => ({ best: {}, owned: [], achievements: [] });

it('shows all nine achievements with zero progress on a fresh save', () => {
  const list = mod.achievementProgress(base());
  assert.equal(list.length, 9);
  assert.ok(list.every((p) => p.value === 0 && !p.unlocked));
});

it('tracks partial progress and unlocks with toasts and native sync', () => {
  const save = base();
  save.best = { sky: 10, shoal: 250, echo: 500, lander: 1 };
  save.owned = ['perk_shield', 'race_time', 'hunt_time'];
  const shown = [];
  const unlocked = [];
  globalThis.window = { PlayGamesNative: { isAvailable: () => true, unlockAchievements: (k) => unlocked.push(k) } };
  mod.setAchievementToastSink((d) => shown.push(d.key));
  const fresh = mod.syncAchievements(save);
  assert.deepEqual(fresh.map((d) => d.key).sort(), ['first_delivery', 'first_score', 'nursery_keeper', 'workshop_passport']);
  assert.equal(shown.length, 4);
  assert.equal(save.achievements.length, 4);
  assert.ok(unlocked.at(-1).includes('first_score'));
  const quiet = mod.achievementProgress(save).find((p) => p.def.key === 'quiet_current');
  assert.equal(quiet.value, 750);
  assert.equal(quiet.unlocked, false);
  const second = mod.syncAchievements(save);
  assert.equal(second.length, 0);
  assert.equal(shown.length, 4);
  globalThis.window = undefined;
  mod.setAchievementToastSink(null);
});

it('has English titles for achievements', () => {
  i18n.setLang('en');
  const titles = mod.ACHIEVEMENTS.map((a) => a.title);
  assert.ok(titles.includes('First Stroke'));
  i18n.setLang('ru');
});
