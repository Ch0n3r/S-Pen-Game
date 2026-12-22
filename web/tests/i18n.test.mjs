import assert from 'node:assert/strict';
import { before, after, it } from 'node:test';
import { createServer } from 'vite';
import { serverOptions } from './peer-fixture.mjs';

let vite, i18n;
before(async () => {
  vite = await createServer(serverOptions());
  i18n = await vite.ssrLoadModule('/src/core/i18n.ts');
});
after(async () => { await vite?.close(); });

it('translates interface strings and falls back to Russian when a key is unknown', () => {
  i18n.setLang('ru');
  assert.equal(i18n.t('ИГРАТЬ'), 'ИГРАТЬ');
  i18n.setLang('en');
  assert.equal(i18n.t('ИГРАТЬ'), 'PLAY');
  assert.equal(i18n.t('нет такого ключа'), 'нет такого ключа');
  assert.equal(i18n.t('ВОЛНА {0}', { 0: 3 }), 'WAVE 3');
  i18n.setLang('ru');
  assert.equal(i18n.getLang(), 'ru');
});

it('accepts only supported language codes in saved data', () => {
  assert.equal(i18n.normalizeLang('en'), 'en');
  assert.equal(i18n.normalizeLang('de'), '');
  assert.equal(i18n.normalizeLang(undefined), '');
});

it('detects language from the Android locale through SPenNative, then navigator', () => {
  const prevWindow = globalThis.window;
  try {
    globalThis.window = { SPenNative: { deviceLocale: () => 'en' }, navigator: { language: 'ru-RU', languages: ['ru-RU'] } };
    assert.equal(i18n.detectLang(), 'en');
    globalThis.window = { SPenNative: { deviceLocale: () => 'ru' }, navigator: { language: 'en-US', languages: ['en-US'] } };
    assert.equal(i18n.detectLang(), 'ru');
    globalThis.window = { SPenNative: {}, navigator: { language: 'de-DE', languages: ['de-DE'] } };
    assert.equal(i18n.detectLang(), 'en');
    globalThis.window = undefined;
    assert.equal(i18n.detectLang(), 'ru');
  } finally {
    globalThis.window = prevWindow;
  }
});
