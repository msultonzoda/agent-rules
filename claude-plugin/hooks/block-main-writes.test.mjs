// Проверка хука: node claude-plugin/hooks/block-main-writes.test.mjs
// Хук читает ветку каталога, поэтому тест создаёт одноразовые репозитории.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./block-main-writes.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rules-hook-'));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, stdio: 'ignore' });

function repo(name, branch, withCommit) {
  const dir = path.join(tmp, name);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  if (withCommit) git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  if (branch !== 'main') git(dir, 'switch', '-q', '-c', branch);
  return dir;
}

const main = repo('main', 'main', true);
const feature = repo('feature', 'feat/1-x', true);
const unborn = repo('unborn', 'main', false);

const cases = [
  // на main с историей
  [main, 'git merge-base --is-ancestor a b', 0],
  [main, 'git commit-tree HEAD', 0],
  [main, 'git status', 0],
  [main, 'git commit -m x', 2],
  [main, 'git merge origin/x', 2],
  [main, 'git push origin HEAD', 2],
  [main, 'git cherry-pick abc', 2],
  [main, 'git -C . commit -m x', 2],
  // heredoc с текстом про git и push рядом с master — это сообщение, а не команда
  [main, "gh pr create --body-file - <<'EOF'\nправка про git push и master\nEOF", 0],
  [main, 'git status\ncat <<EOF\nrun git push origin main now\nEOF\n', 0],
  // реальная команда после heredoc по-прежнему ловится
  [main, "cat <<'EOF'\ntext\nEOF\ngit push origin main", 2],
  [main, "git commit -F - <<'EOF'\nmsg\nEOF", 2],
  // с рабочей ветки
  [feature, 'git commit -m x', 0],
  [feature, 'git push -u origin feat/1-x', 0],
  [feature, 'git push origin main-fix', 0],
  [feature, 'git push origin HEAD:main', 2],
  [feature, 'git push origin HEAD:master', 2],
  [feature, 'git push origin +main', 2],
  [feature, 'git push origin "main"', 2],
  [feature, 'git push origin refs/heads/main', 2],
  [feature, 'git switch main && git commit -m x', 2],
  [feature, 'git checkout master\ngit merge feat/1-x', 2],
  [feature, 'git switch main-fix && git commit -m x', 0],
  // первый коммит нового репозитория
  [unborn, 'git commit -m init', 0],
];

let bad = 0;
for (const [cwd, command, want] of cases) {
  const r = spawnSync('node', [hook], { input: JSON.stringify({ cwd, tool_input: { command } }), encoding: 'utf8' });
  const ok = r.status === want;
  if (!ok) bad += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} want ${want} got ${r.status} | ${path.basename(cwd)}: ${command.split('\n')[0]}${command.includes('\n') ? ' …' : ''}`);
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
