// Проверка docs-check: node --test scripts/*.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from './docs-check.mjs';

const script = fileURLToPath(new URL('./docs-check.mjs', import.meta.url));
const HEAD = '> **Тип:** Справочник · **Статус:** живой · **Обновлён:** 2026-12-15\n> Вопрос.\n';

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-check-test-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', root]);
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}

const clean = {
  'AGENTS.md': 'Индекс: [`docs/README.md`](docs/README.md). Код: `src/app.js`, секреты в `src/.env.local`. Скилл `code-review`.\n',
  '.gitignore': '*.local\n',
  'src/app.js': '',
  'docs/README.md': `# Индекс\n\n${HEAD}\n| Документ | Тип | ≈ | Открывать, когда |\n|---|---|--:|---|\n| [ref](ref.md) | справочник | 3 | всегда |\n`,
  'docs/ref.md': `# Справочник\n\n${HEAD}`,
};

test('чистый проект без нарушений, общий скилл не считается битым', () => {
  assert.deepEqual(runChecks(project(clean)).violations, []);
});

test('ловит документ вне индекса, без шапки, битую ссылку, путь кода и неизвестный скилл', () => {
  const root = project({
    ...clean,
    'docs/lost.md': '# Без шапки\n[x](nope.md) `src/missing.js` скилл `no-such-skill`\n',
  });
  const rules = runChecks(root).violations.map((v) => v.rule).sort();
  assert.deepEqual(rules, ['code-path', 'header', 'index', 'link', 'skill-ref']);
});

test('шаблоны agent-rules, разложенные в пустой проект, проходят проверку', () => {
  const tpl = (f) => fs.readFileSync(fileURLToPath(new URL(`../templates/${f}`, import.meta.url)), 'utf8');
  const root = project({
    'AGENTS.md': tpl('AGENTS.md'),
    'CLAUDE.md': tpl('CLAUDE.md'),
    'docs/README.md': tpl('docs-README.md'),
    'docs/adr/README.md': tpl('docs-adr-README.md'),
  });
  assert.deepEqual(runChecks(root).violations, []);
});

test('ссылка с % не роняет проверку, а даёт нарушение', () => {
  const root = project({ ...clean, 'docs/ref.md': `# Справочник\n\n${HEAD}[x](100%.md)\n` });
  assert.deepEqual(runChecks(root).violations.map((v) => v.rule), ['link']);
});

test('храповик: базовая линия гасит старые нарушения, новое даёт код 1', () => {
  const root = project({ ...clean, 'docs/lost.md': `# Старое\n\n${HEAD}` });
  const run = () => spawnSync('node', [script], { cwd: root, encoding: 'utf8' }).status;
  assert.equal(run(), 1);
  assert.equal(spawnSync('node', [script, '--update-baseline'], { cwd: root }).status, 0);
  assert.equal(run(), 0);
  fs.writeFileSync(path.join(root, 'docs/new.md'), `# Новое\n\n${HEAD}`);
  assert.equal(run(), 1);
});

test('запуск через ссылку, как из node_modules/.bin, выполняет проверку', (t) => {
  const root = project({ ...clean, 'docs/lost.md': '# Без шапки\n' });
  const link = path.join(root, 'bin-docs-check.mjs');
  try {
    fs.symlinkSync(script, link, 'file');
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('нет права создавать ссылки (Windows без режима разработчика)');
    throw err;
  }
  assert.equal(spawnSync('node', [link], { cwd: root }).status, 1);
});
