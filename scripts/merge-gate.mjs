#!/usr/bin/env node
/**
 * Гейт слияния PR (multi-agent-orchestration §3.1): проверка по дереву «PR + свежая база», затем слияние.
 *
 *   npx -y -p github:msultonzoda/agent-rules#<тег> merge-gate <номер PR> [--dry-run] -- <команда проверки>
 *
 * Запускается из каталога репозитория проекта. Порядок:
 *   1. PR открыт, не черновик, база — основная ветка репозитория.
 *   2. Голова PR, полученная fetch, совпадает с headRefOid из GitHub.
 *   3. Во временном worktree голова PR сливается со свежей базой; конфликт — отказ.
 *   4. Команда проверки идёт в этом worktree; читается её собственный код выхода.
 *   5. Голова PR не сдвинулась за время проверки; база сдвинулась — только не задев файлов PR (иначе отказ);
 *      слияние с --match-head-commit (без --dry-run).
 *   6. Проверенный коммит есть в origin/<база>.
 * Коды выхода: 0 — проверка прошла (и PR слит без --dry-run); 1 — гейт не пройден; 2 — ошибка запуска.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class GateError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// Слово команды в кавычках оболочки, которой spawnSync({ shell: true }) её запустит: cmd.exe на Windows, sh иначе.
// В cmd кавычка внутри — "" (\" cmd не понимает и рвёт строку на &&), \ перед кавычкой и в конце удваиваются.
// shortcut: %VAR% cmd раскрывает и в кавычках, перевод строки в аргументе не передать; для таких проверок — одна строка или скрипт.
export function shellQuote(arg, platform = process.platform) {
  if (platform === 'win32') return !arg || /[\s"&|<>^()%!]/.test(arg) ? `"${arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"` : arg;
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function parseArgs(argv) {
  const sep = argv.indexOf('--');
  const head = sep < 0 ? argv : argv.slice(0, sep);
  // Одно слово — готовая строка оболочки ("a && b"); несколько — команда с аргументами, каждый в кавычках.
  const words = sep < 0 ? [] : argv.slice(sep + 1);
  const check = (words.length === 1 ? words[0] : words.map((w) => shellQuote(w)).join(' ')).trim();
  const pr = head.find((a) => /^#?\d+$/.test(a));
  if (!pr || !check) throw new GateError('использование: merge-gate <номер PR> [--dry-run] -- <команда проверки>', 2);
  return { pr: pr.replace('#', ''), dryRun: head.includes('--dry-run'), check };
}

function exec(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (r.error) throw new GateError(`${cmd} не запускается: ${r.error.message}`, 2);
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

export const realDeps = {
  gh: (args, cwd) => exec('gh', args, cwd),
  git: (args, cwd) => exec('git', args, cwd),
  run: (command, cwd) => spawnSync(command, { cwd, shell: true, stdio: 'inherit' }).status,
  log: (line) => console.log(`merge-gate: ${line}`),
};

function must(r, what) {
  if (r.status !== 0) throw new GateError(`${what}: ${r.err || r.out || `код ${r.status}`}`, 2);
  return r.out;
}

function prInfo(deps, pr, cwd) {
  const out = must(deps.gh(['pr', 'view', pr, '--json', 'state,isDraft,baseRefName,headRefName,headRefOid'], cwd), 'gh pr view');
  return JSON.parse(out);
}

export function gate({ pr, dryRun, check }, deps = realDeps, cwd = process.cwd()) {
  const info = prInfo(deps, pr, cwd);
  if (info.state !== 'OPEN' || info.isDraft) throw new GateError(`PR ${pr} не открыт или черновик (${info.state})`);
  const main = must(deps.gh(['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], cwd), 'gh repo view');
  if (info.baseRefName !== main) throw new GateError(`база PR ${info.baseRefName}, а основная ветка ${main}`);

  must(deps.git(['fetch', '--quiet', 'origin', main, info.headRefName], cwd), 'git fetch');
  const fetched = must(deps.git(['rev-parse', `origin/${info.headRefName}`], cwd), 'git rev-parse');
  if (fetched !== info.headRefOid) throw new GateError(`голова PR в GitHub ${info.headRefOid}, после fetch ${fetched}`);
  const base = must(deps.git(['rev-parse', `origin/${main}`], cwd), 'git rev-parse');
  deps.log(`PR ${pr}: голова ${info.headRefOid.slice(0, 9)}, база ${main} ${base.slice(0, 9)}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `merge-gate-${pr}-`));
  try {
    must(deps.git(['worktree', 'add', '--quiet', '--detach', dir, info.headRefOid], cwd), 'git worktree add');
    const merged = deps.git(['-c', 'user.name=merge-gate', '-c', 'user.email=merge-gate@localhost',
      'merge', '--quiet', '--no-edit', '--no-ff', base], dir);
    if (merged.status !== 0) throw new GateError(`голова PR не сливается с ${main} без конфликта: обнови ветку`);

    deps.log(`проверка: ${check}`);
    const code = deps.run(check, dir);
    deps.log(`проверка завершилась с кодом ${code}`);
    if (code !== 0) throw new GateError(`проверка не прошла (код ${code}), PR не слит`);
  } finally {
    deps.git(['worktree', 'remove', '--force', dir], cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const after = prInfo(deps, pr, cwd);
  if (after.headRefOid !== info.headRefOid) throw new GateError(`голова PR сдвинулась во время проверки: ${after.headRefOid}`);
  must(deps.git(['fetch', '--quiet', 'origin', main], cwd), 'git fetch');
  const baseNow = must(deps.git(['rev-parse', `origin/${main}`], cwd), 'git rev-parse');
  if (baseNow !== base) {
    // Новые коммиты базы вне файлов PR не дают текстового конфликта; смысловой ловит суточный полный прогон основной ветки.
    const names = (args) => new Set(must(deps.git(['diff', '--name-only', '--no-renames', ...args], cwd), 'git diff').split('\n').filter(Boolean));
    const prFiles = names([`${base}...${info.headRefOid}`]);
    const touched = [...names([base, baseNow])].filter((f) => prFiles.has(f));
    if (touched.length) throw new GateError(`${main} сдвинулась во время проверки и задела файлы PR (${touched.join(', ')}): запусти гейт заново`);
    deps.log(`${main} сдвинулась до ${baseNow.slice(0, 9)}, файлы PR не задеты: сливаю без нового прогона`);
  }
  if (dryRun) {
    deps.log('--dry-run: проверка прошла, PR не сливался');
    return 0;
  }
  must(deps.gh(['pr', 'merge', pr, '--merge', '--match-head-commit', info.headRefOid], cwd), 'gh pr merge');
  must(deps.git(['fetch', '--quiet', 'origin', main], cwd), 'git fetch');
  if (deps.git(['merge-base', '--is-ancestor', info.headRefOid, `origin/${main}`], cwd).status !== 0) {
    throw new GateError(`после слияния ${info.headRefOid} нет в origin/${main}`);
  }
  deps.log(`PR ${pr} слит, ${info.headRefOid.slice(0, 9)} в origin/${main}`);
  return 0;
}

// realpath: npm запускает скрипт через ссылку в node_modules/.bin, а import.meta.url — настоящий путь.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = gate(parseArgs(process.argv.slice(2)));
  } catch (err) {
    console.error(`merge-gate: ${err.message}`);
    process.exitCode = err instanceof GateError ? err.code : 2;
  }
}
