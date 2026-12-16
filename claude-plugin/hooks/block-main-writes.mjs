// PreToolUse(Bash, PowerShell и инструменты GitHub): не даёт писать в main/master напрямую и сливать PR мимо гейта.
// Ранний барьер на машине: настоящая защита — правило ветки на GitHub (README, «Защита основной ветки»).
// Правило agent-rules §9: любая правка идёт отдельной веткой и PR; слияние — через merge-gate.
// Вход — JSON хука на stdin; отказ — код 2 и пояснение в stderr.
//
// Команда разбирается по шагам (`;`, `&&`, `||`, `|`, перевод строки) с учётом `cd`, `pushd`,
// `Set-Location` и `git -C`: для каждой git-команды известен каталог и ветка в момент запуска.
// shortcut: команды из переменных, `eval` и алиасы git не разбираются; при новых обходах — настоящий парсер оболочки.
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

/**
 * Шаги команды: тело heredoc и строки в кавычках вынуты, комментарии и перенаправления убраны.
 * Токен в кавычках — { q: текст }; `(` и `)` подоболочки — отдельные шаги OPEN и CLOSE.
 */
const OPEN = '\u0001';
const CLOSE = '\u0002';
function steps(command) {
  const quoted = [];
  // Тело heredoc — данные; остаток строки после `<<EOF` — команда, его оставляем.
  let s = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|$)/g, ' $3 ');
  // Продолжение строки: `\` в bash и обратный апостроф в PowerShell перед переводом строки (после heredoc: его тело — данные).
  s = s.replace(/[\\`]\r?\n/g, ' ');
  s = s.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, d, q) => {
    quoted.push(d ?? q);
    return ` \u0000${quoted.length - 1}\u0000 `;
  });
  s = s.replace(/(^|\s)#[^\n]*/g, '$1');
  s = s.replace(/\d*>>?&(\d+|-)|&>>?\s*[^\s;&|]+|\d*[<>]{1,2}\s*[^\s;&|()]+/g, ' ');
  s = s.replace(/\$\(/g, ' ( ').replace(/\(/g, ` ; ${OPEN} ; `).replace(/\)/g, ` ; ${CLOSE} ; `).replace(/[{}]/g, ' ; ');
  return s.split(/&&|\|\||;|\||&|\n/).map((part) =>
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

  const control = opts.some((o) => ['--abort', '--continue', '--quit', '--skip'].includes(o));
  if (['commit', 'cherry-pick', 'revert', 'am'].includes(sub) && !control && onProtected(true)) return `git ${sub} на основной ветке`;
  if (sub === 'merge' && !control && !opts.includes('--ff-only') && onProtected(true)) return 'git merge на основной ветке (обновлять её — только --ff-only)';
  if (sub === 'push' && !opts.some((o) => o === '-n' || o === '--dry-run')) {
    const all = opts.find((o) => o === '--all' || o === '--mirror');
    if (all) return `git push ${all} отправляет и основную ветку`;
    const deleted = opts.filter((o) => o.startsWith('--delete=')).map((o) => o.slice(9));
    if (deleted.some(isProtected) || (opts.some((o) => o === '-d' || o === '--delete') && pos.slice(1).some(isProtected))) return 'git push удаляет основную ветку';
    const refspecs = pos.slice(1);
    if (refspecs.length === 0 && opts.includes('--tags')) return null;
    if (refspecs.length === 0) return onProtected(false) ? 'git push с основной ветки' : null;
    for (const r of refspecs) {
      if (r === ':' || r === '+:') return 'git push : отправляет все совпадающие ветки, включая основную';
      const [src, dst] = r.includes(':') ? r.split(':') : [r, r];
      const target = bare(src) === 'HEAD' && (!r.includes(':') || dst === '') ? 'HEAD' : dst;
      if (target === 'HEAD' ? onProtected(false) : isProtected(target)) return `git push в ${target === 'HEAD' ? 'основную ветку' : bare(target)}`;
    }
  }
  if (sub === 'branch') {
    // -f двигает только первую ветку; -m/-c/-d затрагивают все названные.
    const all = opts.some((o) => /^-[MmCcDd]$|^--(move|copy|delete)$/.test(o));
    const force = opts.some((o) => o === '-f' || o === '--force');
    if ((all && pos.some(isProtected)) || (force && isProtected(pos[0] ?? ''))) return 'git branch меняет основную ветку';
  }
  if (sub === 'update-ref' && pos.some(isProtected)) return 'git update-ref основной ветки';
  if (sub === 'fetch' && pos[0] === '.' && pos.slice(1).some((r) => r.includes(':') && isProtected(r.split(':')[1]))) return 'git fetch . в основную ветку';
  return null;
}

// Слова, после которых идёт сама команда: обёртки и ключевые слова оболочки.
// shortcut: ключи обёрток (`xargs -n1 git …`) не пропускаются; ранний барьер, настоящий — правило ветки на GitHub.
const WRAPPERS = new Set(['&', 'env', 'command', 'sudo', 'nohup', 'time', 'exec', 'builtin', 'xargs', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'pwsh', 'powershell', 'cmd']);
const WRITE_METHODS = new Set(['PUT', 'PATCH', 'POST', 'DELETE']);

/** Причина отказа для команды gh или null: слияние PR и запись в основную ветку через API. */
function checkGh(words) {
  const i = words.indexOf('pr');
  if (i >= 0 && words[i + 1] === 'merge') return 'gh pr merge мимо гейта слияния';
  if (!words.includes('api')) return null;
  const m = words.findIndex((w) => w === '-X' || w === '--method');
  const method = m >= 0 ? (words[m + 1] ?? '').toUpperCase() : words.some((w) => /^(-f|-F|--field|--raw-field|--input)$/.test(w)) ? 'POST' : 'GET';
  if (!WRITE_METHODS.has(method)) return null;
  const hit = words.some((w) => /\/pulls\/\d+\/merge\b|git\/refs\/heads\/(main|master)\b|^branch=(main|master)$|^base=(main|master)$/.test(w));
  // /contents/ без branch= пишет в ветку по умолчанию, то есть в основную.
  const contents = words.some((w) => /\/contents\//.test(w)) && !words.some((w) => /^branch=/.test(w));
  if (contents) return 'gh api /contents/ без branch= пишет в основную ветку (передайте -f branch=<ветка>)';
  return hit ? 'gh api пишет в основную ветку или сливает PR мимо гейта' : null;
}

/** Причина отказа для всей команды или null. */
function verdict(command, cwd) {
  let dir = cwd;
  const stack = []; // каталоги вокруг подоболочек ( … )
  const candidates = new Set([cwd]);
  const override = new Map(); // ветка, на которую команда сама переключила каталог
  const created = new Set(); // ветки, созданные этой же командой
  const branchOf = (d) => (override.has(d) ? override.get(d) : currentBranch(d));
  for (const toks of steps(command)) {
    if (text(toks[0] ?? '') === OPEN) {
      stack.push(dir);
      continue;
    }
    if (text(toks[0] ?? '') === CLOSE) {
      if (stack.length) dir = stack.pop();
      continue;
    }
    let k = 0;
    while (k < toks.length && (/^\w+=/.test(text(toks[k])) || WRAPPERS.has(text(toks[k]).toLowerCase()))) k += 1;
    const head = path.basename(text(toks[k] ?? '').replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
    const args = toks.slice(k + 1);
    // bash -c "…", pwsh -Command "…": разбираем строку как команду в том же каталоге.
    if (SHELLS.has(head)) {
      const c = args.findIndex((t) => /^(-\w*c|-command|\/c)$/i.test(text(t)));
      const inner = c >= 0 ? args[c + 1] : undefined;
      if (inner) {
        const reason = verdict(text(inner), dir ?? cwd);
        if (reason) return reason;
      }
      continue;
    }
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
    const words = args.map(text);
    if (head === 'gh') {
      const reason = checkGh(words);
      if (reason) return reason;
      continue;
    }
    if (head !== 'git') continue;
    const reason = checkGit(args, dir, branchOf, [...candidates]);
    if (reason) return reason;
    // switch/checkout меняют ветку каталога для следующих шагов.
    if ((words[0] === 'switch' || words[0] === 'checkout') && dir !== UNKNOWN && !words.includes('--')) {
      const create = words.some((a) => /^-[bBcC]$/.test(a));
      const names = words.slice(1).filter((a) => !a.startsWith('-'));
      const target = create ? names[0] : names[names.length - 1];
      // `switch -` — предыдущая ветка, какая — неизвестно: считаем основной.
      if (words[1] === '-') override.set(dir, 'main');
      else if (words.includes('--detach')) override.set(dir, 'HEAD');
      else if (target && (create || created.has(target) || isProtected(target) || branchExists(dir, target))) override.set(dir, target);
      if (create && target) created.add(target);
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
// Инструменты GitHub-коннектора и автослияние приложения: слияние мимо гейта и запись файлов в основную ветку.
const tool = String(input?.tool_name ?? '');
if (/__(merge_pull_request|set_auto_merge)$/.test(tool)) deny('слияние PR мимо гейта');
if (/__(push_files|create_or_update_file|delete_file)$/.test(tool) && (!input.tool_input?.branch || isProtected(input.tool_input.branch))) deny('запись файлов в основную ветку через GitHub');
const command = input?.tool_input?.command;
if (typeof command !== 'string') process.exit(0);
const reason = verdict(command, input.cwd ?? process.cwd());
if (reason) deny(reason);
process.exit(0);
