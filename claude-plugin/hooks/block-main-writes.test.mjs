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
  // по атакующему ревью: обходы
  [main, "cat <<'EOF' | git commit -F -\nmsg\nEOF", 2],
  [main, "cat <<'EOF' > m.txt && git commit -F m.txt\nmsg\nEOF", 2],
  [feature, 'gh -R o/r pr merge 5', 2],
  [feature, 'gh --repo o/r pr merge 5', 2],
  [feature, 'gh.exe pr merge 5', 2],
  [feature, 'gh api -X PUT repos/o/r/pulls/5/merge', 2],
  [feature, 'gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=x', 2],
  [feature, 'gh api -X PUT repos/o/r/contents/f -f branch=main', 2],
  [feature, 'gh api repos/o/r/pulls/5', 0],
  [feature, 'git checkout main 2>&1; git commit -m x', 2],
  [feature, 'git switch main > /dev/null 2>&1; git commit -m x', 2],
  [main, 'if ($?) { git commit -m x }', 2],
  [main, 'echo a & git commit -m x', 2],
  [main, 'bash -c "git commit -m x"', 2],
  [main, 'pwsh -Command "git commit -m x"', 2],
  [main, 'bash -lc "cd ../feature && git commit -m x"', 0],
  [main, 'command git commit -m x', 2],
  [main, 'env GIT_X=1 git commit -m x', 2],
  [main, '/usr/bin/git commit -m x', 2],
  [main, '& "C:/Program Files/Git/cmd/git.exe" commit -m x', 2],
  [main, '(cd ../feature && git commit -m x); git commit -m y', 2],
  // по атакующему ревью: ложные отказы
  [main, '(cd ../feature && git commit -m x)', 0],
  [main, '(cd ../feature; git commit -m x)', 0],
  [feature, 'git branch -f feat/y main', 0],
  [main, 'git push --tags', 0],
  [main, 'git push origin --tags', 0],
  [main, 'git push --follow-tags', 2],
  [main, 'git merge --abort', 0],
  [main, 'git cherry-pick --continue', 0],
  [main, 'git push origin HEAD --dry-run', 0],
  [feature, 'git push origin --delete=main', 2],
  [main, 'git switch --detach HEAD && git commit -m x', 0],
  [main, 'git switch -c feat/q && git switch main && git switch feat/q && git commit -m x', 0],
  [main, 'git commit -m "$(cat <<\'EOF\'\nтекст\nEOF\n)"', 2],
  [feature, 'git commit -m "$(cat <<\'EOF\'\nтекст про main\nEOF\n)"', 0],
  // обходы из ревью 16.12
  [feature, "cat > f <<'EOF'\nтекст\ngit push origin main\nссылка на `x`\nEOF", 0],
  [main, 'if true; then git commit -m x; fi', 2],
  [main, 'for f in a; do git commit -m "$f"; done', 2],
  [main, '! git commit -m x', 2],
  [main, 'echo x | xargs git commit -m', 2],
  [feature, 'git push origin \\\nHEAD:main', 2],
  [feature, 'git push origin `\nHEAD:main', 2],
  [feature, 'git switch - && git commit -m x', 2],
  [feature, 'git push origin :', 2],
  [feature, 'git push origin feat/1-x', 0],
  [feature, 'gh api -X PUT repos/o/r/contents/a.txt -f message=x -f content=eA==', 2],
  [feature, 'gh api -X PUT repos/o/r/contents/a.txt -f message=x -f content=eA== -f branch=feat/1-x', 0],
  [feature, 'gh api repos/o/r/contents/a.txt', 0],
  [feature, 'gh api repos/o/r/merges -f base=main -f head=feat/1-x', 2],
];

let bad = 0;
// Инструменты GitHub: [имя инструмента, tool_input, код].
const tools = [
  ['mcp__github__merge_pull_request', { pullNumber: 1 }, 2],
  ['mcp__ccd_pr__set_auto_merge', { enabled: true }, 2],
  ['mcp__github__push_files', { branch: 'main', files: [] }, 2],
  ['mcp__github__create_or_update_file', { path: 'a' }, 2],
  ['mcp__github__delete_file', { branch: 'feat/1-x', path: 'a' }, 0],
];
for (const [tool_name, tool_input, want] of tools) cases.push([feature, { tool_name, tool_input }, want]);

for (const [cwd, command, want] of cases) {
  const payload = typeof command === 'string' ? { cwd, tool_input: { command } } : { cwd, ...command };
  const r = spawnSync('node', [hook], { input: JSON.stringify(payload), encoding: 'utf8' });
  const ok = r.status === want;
  if (!ok) bad += 1;
  const line = typeof command === 'string' ? command : command.tool_name;
  const shown = line.split('\n')[0].replaceAll(tmp, '<tmp>');
  console.log(`${ok ? 'ok  ' : 'FAIL'} want ${want} got ${r.status} | ${path.basename(cwd)}: ${shown}${line.includes('\n') ? ' …' : ''}`);
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(bad ? 1 : 0);
