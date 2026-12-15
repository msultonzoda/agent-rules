// Проверка хука: node claude-plugin/hooks/block-main-writes.test.mjs
// Хук читает ветку каталога, поэтому тест создаёт одноразовые репозитории рядом друг с другом.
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
  [main, 'git status', 0],
  [main, 'git merge-base --is-ancestor a b', 0],
  [main, 'git commit-tree HEAD', 0],
  [main, 'git commit -m x', 2],
  [main, 'git -C . commit -m x', 2],
  [main, 'git -c user.name=x commit -m x', 2],
  [main, 'MSYS_NO_PATHCONV=1 git commit -m x', 2],
  [main, 'git merge origin/x', 2],
  [main, 'git merge --ff-only origin/main', 0],
  [main, 'git cherry-pick abc', 2],
  [main, 'git push origin HEAD', 2],
  [main, 'git push', 2],
  [main, 'git push origin v2026.12.15', 0],
  [main, 'git tag -a v1 -m "релиз" && git push origin v1', 0],
  [main, 'git fetch origin main:main', 0],
  // текст в кавычках, heredoc и комментарии — не команды
  [main, 'git commit -m "fix; cd ../feature"', 2],
  [main, 'echo "git commit on main"', 0],
  [main, "gh pr create --body-file - <<'EOF'\nправка про git push и master\nEOF", 0],
  [main, 'git status\ncat <<EOF\nrun git push origin main now\nEOF\n', 0],
  [main, "cat <<'EOF'\ntext\nEOF\ngit push origin main", 2],
  [main, "git commit -F - <<'EOF'\nmsg\nEOF", 2],
  // каталог по шагам
  [main, 'cd ../feature; git commit -m x', 0],
  [main, 'cd ../feature && git commit -m x && cd ../main', 0],
  [main, `cd "${feature}" && git commit -m x`, 0],
  [main, 'git -C ../feature commit -m x', 0],
  [main, 'pushd ../feature && git commit -m x', 0],
  [main, 'Set-Location ../feature; git commit -m x', 0],
  [main, 'cd ../feature && cd - && git commit -m x', 2],
  [main, 'pushd ../feature && popd && git commit -m x', 2],
  [main, 'git --git-dir=../feature/.git commit -m x', 2],
  [main, 'git switch -c feat/new && git commit -m x', 0],
  [main, 'git checkout -b feat/new; git commit -m x', 0],
  // с рабочей ветки
  [feature, 'git commit -m x', 0],
  [feature, 'git push -u origin feat/1-x', 0],
  [feature, 'git push origin feat/1-x # not main', 0],
  [feature, 'git push origin main-fix', 0],
  [feature, 'git push origin main:feat/y', 0],
  [feature, 'git push origin HEAD', 0],
  [feature, 'git push origin HEAD:main', 2],
  [feature, 'git push origin HEAD:master', 2],
  [feature, 'git push origin +main', 2],
  [feature, 'git push origin "main"', 2],
  [feature, 'git push origin refs/heads/main', 2],
  [feature, 'git push --all origin', 2],
  [feature, 'git push --mirror origin', 2],
  [feature, 'git push origin --delete main', 2],
  [feature, 'git branch feat/z', 0],
  [feature, 'git branch -f main HEAD', 2],
  [feature, 'git update-ref refs/heads/main HEAD', 2],
  [feature, 'git fetch . feat/1-x:main', 2],
  [feature, 'git switch main && git commit -m x', 2],
  [feature, 'git checkout master\ngit merge feat/1-x', 2],
  [feature, 'git switch main-fix && git commit -m x', 0],
  [feature, `Set-Location "${main}"; git commit -m x`, 2],
  // слияние PR — только через гейт
  [feature, 'gh pr merge 12 --merge', 2],
  [feature, 'gh pr view 12', 0],
  [feature, 'node scripts/merge-gate.mjs 12 -- npm test', 0],
  // первый коммит нового репозитория
  [unborn, 'git commit -m init', 0],
];

let bad = 0;
for (const [cwd, command, want] of cases) {
  const r = spawnSync('node', [hook], { input: JSON.stringify({ cwd, tool_input: { command } }), encoding: 'utf8' });
  const ok = r.status === want;
  if (!ok) bad += 1;
  const shown = command.split('\n')[0].replaceAll(tmp, '<tmp>');
  console.log(`${ok ? 'ok  ' : 'FAIL'} want ${want} got ${r.status} | ${path.basename(cwd)}: ${shown}${command.includes('\n') ? ' …' : ''}`);
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
