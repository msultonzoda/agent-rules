// PreToolUse(Bash): не даёт коммитить и пушить в master/main напрямую.
// Правило agent-rules §9: любая правка идёт отдельной веткой и PR.
// Вход — JSON хука на stdin; отказ — код 2 и пояснение в stderr.
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

const PROTECTED = new Set(['master', 'main']);
// Команды, которые создают коммит или двигают ссылку ветки.
const WRITE_VERBS = /\bgit\s+(?:-[^\s]+\s+(?:\S+\s+)?)*(commit|merge|cherry-pick|revert|am|push)(?![\w-])/g;

function deny(reason) {
  process.stderr.write(`${reason}\nЗавести ветку и PR: git switch -c <type>/<slug>, затем gh pr create.\n`);
  process.exit(2);
}

function currentBranch(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function hasCommits(dir) {
  return spawnSync('git', ['-C', dir, 'rev-parse', '-q', '--verify', 'HEAD'], { stdio: 'ignore' }).status === 0;
}

// Каталог, в котором реально сработает git: последний `cd X` или `git -C X` в команде.
function effectiveDir(command, cwd) {
  let dir = cwd;
  const re = /(?:\bcd\s+|\bgit\s+-C\s+)("[^"]+"|'[^']+'|[^\s;&|]+)/g;
  for (const m of command.matchAll(re)) {
    const target = m[1].replace(/^["']|["']$/g, '');
    dir = path.resolve(dir, target.replace(/^\/([a-zA-Z])\//, '$1:/'));
  }
  return dir;
}

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}

const rawCommand = input?.tool_input?.command;
if (typeof rawCommand !== 'string') process.exit(0);
// Тексты, передаваемые heredoc'ом (сообщения коммитов, описания PR), — не команды: в них встречаются слова git и push.
const command = rawCommand.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, '');

const verbs = [...command.matchAll(WRITE_VERBS)].map((m) => m[1]);
if (verbs.length === 0) process.exit(0);

// Отправка в защищённую ветку по явному refspec, откуда бы ни пушили.
if (verbs.includes('push')) {
  // `+main`, `"main"`, `HEAD:main`, `refs/heads/main`; но не `main-fix` и не `main.x`.
  const pushesProtected = /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*(?:[:\s+"'])(?:refs\/heads\/)?(master|main)(?![\w./-])/.test(command);
  if (pushesProtected) deny('Заблокировано: push в master/main. Прямые пуши в основную ветку запрещены (agent-rules §9).');
}

const dir = effectiveDir(command, input.cwd ?? process.cwd());
// Переход на основную ветку в той же команде: `git switch main && git commit`.
const switchesToProtected = /\bgit\s+(?:switch|checkout)\s+(?:-[^\s]+\s+)*(master|main)(?![\w./-])/.test(command);
const branch = switchesToProtected ? 'main или master' : currentBranch(dir);
// Первый коммит нового репозитория на main разрешён: веток ещё нет.
if (!switchesToProtected && branch && PROTECTED.has(branch) && !hasCommits(dir)) process.exit(0);
if (branch && (switchesToProtected || PROTECTED.has(branch))) {
  deny(`Заблокировано: git ${verbs.find((v) => v !== 'push') ?? 'push'} на ветке ${branch}. Прямые коммиты в основную ветку запрещены (agent-rules §9).`);
}
process.exit(0);
