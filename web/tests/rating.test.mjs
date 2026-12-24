import assert from 'node:assert/strict';
import { before, after, it } from 'node:test';
import { createServer } from 'vite';
import { serverOptions } from './peer-fixture.mjs';

let vite, Rating, PenInput, i18n;

before(async () => {
  vite = await createServer(serverOptions());
  Rating = await vite.ssrLoadModule('/src/core/Rating.ts');
  PenInput = (await vite.ssrLoadModule('/src/input/PenInput.ts')).PenInput;
  i18n = await vite.ssrLoadModule('/src/core/i18n.ts');
});
after(async () => { await vite?.close(); });

function withGlobals(fn) {
  const keys = ['window', 'document', 'addEventListener', 'removeEventListener', 'dispatchEvent'];
  const saved = Object.fromEntries(keys.map(k => [k, { has: Object.prototype.hasOwnProperty.call(globalThis, k), val: globalThis[k] }]));
  const win = new EventTarget();
  const doc = new EventTarget();
  doc.hidden = false;
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.addEventListener = win.addEventListener.bind(win);
  globalThis.removeEventListener = win.removeEventListener.bind(win);
  globalThis.dispatchEvent = win.dispatchEvent.bind(win);
  try { return fn(win); } finally {
    for (const k of keys) {
      if (saved[k].has) globalThis[k] = saved[k].val; else delete globalThis[k];
    }
  }
}

function makeInput() {
  const canvas = new EventTarget();
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 });
  canvas.setPointerCapture = () => {};
  canvas.releasePointerCapture = () => {};
  return new PenInput(canvas);
}

const fresh = () => ({
  coins: 0, ratingSessions: 0, ratingPlaySeconds: 0,
  ratingPromptShown: false, ratingRewardGiven: false,
});

it('prompts only after the session or play-time threshold, and only once', () => {
  const s = fresh();
  assert.equal(Rating.ratingPromptDue(s), false);
  Rating.noteRatingSession(s);
  Rating.noteRatingSession(s);
  assert.equal(Rating.ratingPromptDue(s), false);
  Rating.noteRatingSession(s);
  assert.equal(Rating.ratingPromptDue(s), true, '3 sessions reach the threshold');

  Rating.dismissRatingPrompt(s);
  assert.equal(Rating.ratingPromptDue(s), false, 'never shown twice');

  const t = fresh();
  Rating.addRatingPlayTime(t, 599);
  assert.equal(Rating.ratingPromptDue(t), false);
  Rating.addRatingPlayTime(t, 1);
  assert.equal(Rating.ratingPromptDue(t), true, '10 minutes reach the threshold');
  assert.ok(Rating.RATING_PROMPT_SECONDS === 600);
});

it('gives the 200-coin reward exactly once', () => {
  const s = fresh();
  s.coins = 35;
  assert.equal(Rating.claimRatingReward(s), true);
  assert.equal(s.coins, 235);
  assert.equal(s.ratingRewardGiven, true);
  assert.equal(s.ratingPromptShown, true);
  assert.equal(Rating.claimRatingReward(s), false);
  assert.equal(s.coins, 235, 'second claim adds nothing');
});

it('review button points to the Google Play page', () => {
  assert.equal(Rating.PLAY_STORE_URL, 'https://play.google.com/store/apps/details?id=com.spen.arcade');
  const opened = [];
  withGlobals((win) => {
    win.SPenNative = { openUrl: (url) => opened.push(url) };
    makeInput().requestReview();
  });
  assert.deepEqual(opened, [Rating.PLAY_STORE_URL]);
});

it('vibration strength changes amplitude only, never duration', () => {
  const calls = [];
  withGlobals((win) => {
    win.SPenNative = { vibrateScaled: (ms, strength, scale) => calls.push([ms, strength, scale]) };
    const input = makeInput();
    input.haptics = true;

    input.vibrateStrength = 50;
    input.vibrate(30, 0.8);
    input.vibrateStrength = 100;
    input.vibrate(30, 0.8);
    input.vibrateStrength = 80;
    input.vibrate(30, 0.8);
    assert.deepEqual(calls[0], [30, 0.8, 1]);
    assert.deepEqual(calls[1], [30, 0.8, 2], '100% doubles amplitude scale');
    assert.deepEqual(calls[2], [30, 0.8, 1.6]);
    assert.ok(calls.every((c) => c[0] === 30), 'duration stays base at any strength');

    calls.length = 0;
    input.vibrateStrength = 0;
    input.vibrate(30, 0.8);
    assert.equal(calls.length, 0, 'zero strength disables vibration');
  });
});

it('rating dialog strings are translated to English', () => {
  i18n.setLang('en');
  const en = [
    i18n.t('ПОНРАВИЛАСЬ ИГРА?'),
    i18n.t('Поставьте оценку в Google Play'),
    i18n.t('и получите 200 монет'),
    i18n.t('ОЦЕНИТЬ'),
    i18n.t('ПОЗЖЕ'),
    i18n.t('Спасибо за оценку!'),
    i18n.t('+{0} монет', { 0: 200 }),
  ];
  i18n.setLang('ru');
  for (const line of en) assert.ok(line && !/[А-Яа-яЁё]/.test(line), `missing English: ${line}`);
  assert.ok(en[1].includes('Google Play'));
});
