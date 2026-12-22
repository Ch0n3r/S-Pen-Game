import assert from 'node:assert/strict';
import { it } from 'node:test';

// DeviceSupport.ts is TS without runtime imports; strip types via tsc-less regex? Use ts transpile.
import ts from 'typescript';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../src/core/DeviceSupport.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
const { supportsAirGames } = mod;

it('air games shown on S Pen + gyro models', () => {
  for (const m of ['SM-S918B', 'SM-S928B', 'SM-N986B', 'SM-F946B', 'SM-S908E']) {
    assert.equal(supportsAirGames(m), true, m);
  }
});

it('air games hidden on Samsung models without S Pen gyro', () => {
  for (const m of ['SM-G991B', 'SM-A546B', 'SM-S901B', 'SM-X700', 'SM-N770F']) {
    assert.equal(supportsAirGames(m), false, m);
  }
});

it('unknown device falls back to hiding air games', () => {
  assert.equal(supportsAirGames(null), false);
  assert.equal(supportsAirGames('Pixel 8'), false);
  assert.equal(supportsAirGames("SM-UNKNOWN"), false);
});
