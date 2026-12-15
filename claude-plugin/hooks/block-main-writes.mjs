// PreToolUse(Bash, PowerShell): не даёт писать в main/master напрямую и сливать PR мимо гейта.
// Правило agent-rules §9: любая правка идёт отдельной веткой и PR; слияние — через merge-gate.
// Вход — JSON хука на stdin; отказ — код 2 и пояснение в stderr.
//
// Команда разбирается по шагам (`;`, `&&`, `||`, `|`, перевод строки) с учётом `cd`, `pushd`,
// `Set-Location` и `git -C`: для каждой git-команды известен каталог и ветка в момент запуска.
// shortcut: команды внутри `bash -c "…"`, переменных и `eval` не разбираются; при новых обходах — настоящий парсер оболочки.
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const PROTECTED = new Set(['main', 'master']);
const bare = (ref) => String(ref).replace(/^\+/, '').replace(/^refs\/heads\//, '');
const isProtected = (ref) => PROTECTED.has(bare(ref));
const CD = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
const POPD = new Set(['popd', 'pop-location']);
const UNKNOWN = null;

function deny(reason) {
  process.stderr.write(
    `Заблокировано: ${reason}.\nВетка и PR: git switch -c <type>/<N>-<slug>, затем gh pr create; слияние — merge-gate (agent-rules, scripts/README.md).\n`,
  );
  process.exit(2);
}

const git = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const currentBranch = (dir) => {
  const r = git(dir, 'symbolic-ref', '--short', 'HEAD');
  return r.status === 0 ? r.stdout.trim() : null;
};
const hasCommits = (dir) => git(dir, 'rev-parse', '-q', '--verify', 'HEAD').status === 0;
const branchExists = (dir, name) => git(dir, 'rev-parse', '-q', '--verify', `refs/heads/${name}`).status === 0;

/** Шаги команды: heredoc и строки в кавычках вынуты, комментарии убраны. Токен в кавычках — { q: текст }. */
function steps(command) {
  const quoted = [];
  let s = command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' ');
  s = s.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, d, q) => {
    quoted.push(d ?? q);
    return ` \u0000${quoted.length - 1}\u0000 `;
  });
  s = s.replace(/(^|\s)#[^\n]*/g, '$1');
  return s.split(/;|&&|\|\||\||\n/).map((part) =>
    part.trim().split(/\s+/).filter(Boolean).map((t) => {
      const m = t.match(/^\u0000(\d+)\u0000$/);
      return m ? { q: quoted[Number(m[1])] } : t;
    }));
}

const text = (t) => (typeof t === 'string' ? t : t.q);
const resolveDir = (base, arg) => {
  const p = text(arg).replace(/^~(?=$|[\\/])/, os.homedir()).replace(/^\/([a-zA-Z])\//, '$1:/');
  return path.resolve(base, p);
};

/** Причина отказа для одной git-команды или null. */
function checkGit(args, dir, branchOf, candidates) {
  let d = dir;
  let i = 0;
  // Глобальные ключи git до подкоманды.
  while (i < args.length && text(args[i]).startsWith('-')) {
    const a = text(args[i]);
    if (a === '-C') d = d === UNKNOWN ? UNKNOWN : resolveDir(d, args[++i]);
    else if (a === '-c') i += 1;
    else if (/^--(git-dir|work-tree)/.test(a)) d = UNKNOWN;
    i += 1;
  }
  const sub = text(args[i] ?? '');
  const rest = args.slice(i + 1).map(text);
  const opts = rest.filter((a) => a.startsWith('-'));
  const pos = rest.filter((a) => !a.startsWith('-'));
  // Каталог неизвестен — защищён, если защищён любой из возможных.
  const dirs = d === UNKNOWN ? candidates : [d];
  const onProtected = (needCommits) => dirs.some((x) => isProtected(branchOf(x) ?? '') && (!needCommits || hasCommits(x)));

  if (['commit', 'cherry-pick', 'revert', 'am'].includes(sub) && onProtected(true)) return `git ${sub} на основной ветке`;
  if (sub === 'merge' && !opts.includes('--ff-only') && onProtected(true)) return 'git merge на основной ветке (обновлять её — только --ff-only)';
  if (sub === 'push') {
    const all = opts.find((o) => o === '--all' || o === '--mirror');
    if (all) return `git push ${all} отправляет и основную ветку`;
    if (opts.some((o) => o === '-d' || o === '--delete') && pos.slice(1).some(isProtected)) return 'git push удаляет основную ветку';
    const refspecs = pos.slice(1);
    if (refspecs.length === 0) return onProtected(false) ? 'git push с основной ветки' : null;
    for (const r of refspecs) {
      const [src, dst] = r.includes(':') ? r.split(':') : [r, r];
      const target = bare(src) === 'HEAD' && (!r.includes(':') || dst === '') ? 'HEAD' : dst;
      if (target === 'HEAD' ? onProtected(false) : isProtected(target)) return `git push в ${target === 'HEAD' ? 'основную ветку' : bare(target)}`;
    }
  }
  if (sub === 'branch' && opts.some((o) => /^-[fMmCcDd]$|^--(force|move|copy|delete)$/.test(o)) && pos.some(isProtected)) return 'git branch меняет основную ветку';
  if (sub === 'update-ref' && pos.some(isProtected)) return 'git update-ref основной ветки';
  if (sub === 'fetch' && pos[0] === '.' && pos.slice(1).some((r) => r.includes(':') && isProtected(r.split(':')[1]))) return 'git fetch . в основную ветку';
  return null;
}

/** Причина отказа для всей команды или null. */
function verdict(command, cwd) {
  let dir = cwd;
  const candidates = new Set([cwd]);
  const override = new Map(); // ветка, на которую команда сама переключила каталог
  const branchOf = (d) => (override.has(d) ? override.get(d) : currentBranch(d));
  for (const toks of steps(command)) {
    let k = 0;
    while (k < toks.length && (/^\w+=/.test(text(toks[k])) || text(toks[k]) === '&')) k += 1;
    const head = text(toks[k] ?? '').toLowerCase();
    const args = toks.slice(k + 1);
    if (CD.has(head)) {
      const a = args.find((t) => text(t) === '-' || !text(t).startsWith('-'));
      if (!a) dir = os.homedir();
      else if (text(a) === '-') dir = UNKNOWN;
      else if (dir !== UNKNOWN || /^([a-zA-Z]:)?[\\/]|^~/.test(text(a))) dir = resolveDir(dir ?? os.homedir(), a);
      if (dir !== UNKNOWN) candidates.add(dir);
      continue;
    }
    if (POPD.has(head)) {
      dir = UNKNOWN;
      continue;
    }
    if (head === 'gh' && text(args[0] ?? '') === 'pr' && text(args[1] ?? '') === 'merge') return 'gh pr merge мимо гейта слияния';
    if (!/^git(\.exe)?$/.test(head)) continue;
    const reason = checkGit(args, dir, branchOf, [...candidates]);
    if (reason) return reason;
    // switch/checkout меняют ветку каталога для следующих шагов.
    const words = args.map(text);
    if ((words[0] === 'switch' || words[0] === 'checkout') && dir !== UNKNOWN && !words.includes('--')) {
      const create = words.some((a) => /^-[bBcC]$/.test(a));
      const names = words.slice(1).filter((a) => !a.startsWith('-'));
      const target = create ? names[0] : names[names.length - 1];
      if (target && (create || isProtected(target) || branchExists(dir, target))) override.set(dir, target);
    }
  }
  return null;
}

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}
const command = input?.tool_input?.command;
if (typeof command !== 'string') process.exit(0);
const reason = verdict(command, input.cwd ?? process.cwd());
if (reason) deny(reason);
process.exit(0);
