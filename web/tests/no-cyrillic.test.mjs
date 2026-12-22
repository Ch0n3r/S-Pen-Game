import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Ловит русские UI-строки, забытые вне словаря i18n.ts: прямой литерал в коде
// или в шаблоне, не пропущенный через t()/tr(). Комментарии не проверяются.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(root, 'src');
const I18N = path.join(SRC, 'core', 'i18n.ts');
const CYR = /[А-Яа-яЁё]/;

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

/** Строка — ключ словаря, если она уже обёрнута в t(...) / tr(...). */
function inTranslateCall(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isCallExpression(p)) {
      const name = p.expression.getText();
      if ((name === 't' || name === 'tr' || name.endsWith('.t')) && p.arguments.includes(node)) return true;
    }
  }
  return false;
}

/** Таблица ключей жестов: переводится через tr() в helpFor(). */
function inGestureKeyTable(node, rel) {
  if (rel !== 'core/Gestures.ts') return false;
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
      if (p.name.text === 'HELP_ROWS' || p.name.text === 'TANDEM_LABEL') return true;
    }
  }
  return false;
}

it('no Cyrillic UI strings outside i18n.ts', () => {
  const problems = [];
  for (const file of walk(SRC).filter(f => f.endsWith('.ts') && f !== I18N)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    const src = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    const line = n => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const check = (node, text) => {
      if (!CYR.test(text)) return;
      if (inTranslateCall(node)) return;
      if (inGestureKeyTable(node, rel)) return;
      // Название языка на кнопке переключателя (РУС) одинаково на всех языках.
      if (rel === 'games/Title.ts' && text === 'РУС') return;
      problems.push(`${rel}:${line(node)} ${JSON.stringify(text.slice(0, 80))}`);
    };
    const visit = node => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        check(node, node.text);
      } else if (ts.isTemplateExpression(node)) {
        check(node.head, node.head.text);
        for (const span of node.templateSpans) check(span.literal, span.literal.text);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.deepEqual(problems, [], 'Русские строки вне i18n.ts — оберни в t() или добавь перевод:\n' + problems.join('\n'));
});
