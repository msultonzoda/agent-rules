// Проверка хука: node claude-plugin/hooks/block-main-writes.test.mjs
// Хук читает ветку каталога, поэтому тест создаёт одноразовый репозиторий на main.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./block-main-writes.mjs', import.meta.url));
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rules-hook-'));
execFileSync('git', ['init', '-q', '-b', 'main', repo]);

const cases = [
  ['git merge-base --is-ancestor a b', 0],
  ['git commit-tree HEAD', 0],
  ['git status', 0],
  ['git commit -m x', 2],
  ['git merge origin/x', 2],
  ['git push origin HEAD', 2],
  ['git push origin HEAD:main', 2],
  ['git push origin HEAD:master', 2],
  ['git cherry-pick abc', 2],
  ['git -C . commit -m x', 2],
  // heredoc с текстом про git и push рядом с master — это сообщение, а не команда
  ["gh pr create --body-file - <<'EOF'\nправка про git push и master\nEOF", 0],
  ['git status\ncat <<EOF\nrun git push origin main now\nEOF\n', 0],
  // реальная команда после heredoc по-прежнему ловится
  ["cat <<'EOF'\ntext\nEOF\ngit push origin main", 2],
  ["git commit -F - <<'EOF'\nmsg\nEOF", 2],
];

let bad = 0;
for (const [command, want] of cases) {
  const r = spawnSync('node', [hook], {
    input: JSON.stringify({ cwd: repo, tool_input: { command } }),
    encoding: 'utf8',
  });
  const ok = r.status === want;
  if (!ok) bad += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} want ${want} got ${r.status} | ${command.split('\n')[0]}${command.includes('\n') ? ' …' : ''}`);
}
fs.rmSync(repo, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
