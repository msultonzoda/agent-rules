// Плагин изменился после последнего тега — его version тоже должна вырасти, иначе
// `claude plugin marketplace update` не увидит новую версию (README, «Обновление»).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
const MANIFEST = 'claude-plugin/.claude-plugin/plugin.json';

test('изменённый плагин — новая version', (t) => {
  const tag = git('describe', '--tags', '--abbrev=0', 'HEAD').stdout.trim();
  if (!tag) return t.skip('тегов нет (неполный клон)');
  if (git('diff', '--quiet', tag, '--', 'claude-plugin').status === 0) return;
  const was = JSON.parse(git('show', `${tag}:${MANIFEST}`).stdout).version;
  const now = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).version;
  assert.notEqual(now, was, `claude-plugin/ изменён после ${tag}, а version осталась ${was}`);
});
