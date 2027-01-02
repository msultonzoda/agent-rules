#!/usr/bin/env node
/**
 * Гейт слияния PR (multi-agent-orchestration §3.1): проверка по дереву «PR + свежая база», затем слияние.
 *
 *   npx -y -p github:msultonzoda/agent-rules#<тег> merge-gate <номер PR> [--dry-run] [--recheck "<быстрая проверка>"] [--ui "<пути интерфейса>"] -- <команда проверки>
 *
 * Запускается из каталога репозитория проекта. Порядок:
 *   1. PR открыт, не черновик, база — основная ветка; нет открытого issue с меткой «основная-красная»,
 *      кроме тех, что PR закрывает (проверяется и перед слиянием).
 *   2. Голова PR, полученная fetch, совпадает с headRefOid из GitHub.
 *      Задан --ui и PR меняет эти пути — в описании PR есть строка критика UI/UX (code-review §9).
 *   3. Во временном worktree голова PR сливается со свежей базой; конфликт — отказ.
 *   4. Команда проверки идёт в этом worktree; читается её собственный код выхода.
 *   5. Голова PR не сдвинулась. База сдвинулась — отказ, если задеты файлы PR или нет --recheck;
 *      иначе быстрая проверка дерева с новой базой, до трёх раз. Слияние с --match-head-commit (без --dry-run).
 *   6. Проверенный коммит есть в origin/<база>.
 * Известный предел: база может сдвинуться между последним fetch и слиянием (секунды); это ловит прогон основной ветки.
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

const USAGE = 'использование: merge-gate <номер PR> [--dry-run] [--recheck "<быстрая проверка>"] [--ui "<пути интерфейса>"] -- <команда проверки>';
export const RED_LABEL = 'основная-красная';

export function parseArgs(argv) {
  const sep = argv.indexOf('--');
  const head = (sep < 0 ? argv : argv.slice(0, sep)).slice();
  // Одно слово — готовая строка оболочки ("a && b"); несколько — команда с аргументами, каждый в кавычках.
  const words = sep < 0 ? [] : argv.slice(sep + 1);
  const check = (words.length === 1 ? words[0] : words.map((w) => shellQuote(w)).join(' ')).trim();
  const option = (name) => {
    const i = head.indexOf(name);
    if (i < 0) return undefined;
    const value = head.splice(i, 2)[1];
    if (!value?.trim() || value.startsWith('--')) throw new GateError(USAGE, 2);
    return value;
  };
  const recheck = option('--recheck');
  const ui = option('--ui');
  const [pr, ...rest] = head.filter((a) => a !== '--dry-run');
  if (!/^#?\d+$/.test(pr) || rest.length || !check) throw new GateError(USAGE, 2);
  return { pr: pr.replace('#', ''), dryRun: head.includes('--dry-run'), check, ...(recheck && { recheck }), ...(ui && { ui }) };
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
  const out = must(deps.gh(['pr', 'view', pr, '--json', 'state,isDraft,baseRefName,headRefName,headRefOid,closingIssuesReferences,body'], cwd), 'gh pr view');
  return JSON.parse(out);
}

// Голова PR, слитая с базой во временном worktree; код выхода команды. Конфликт — отказ.
function checkTree(deps, cwd, { pr, head, base, main, command }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `merge-gate-${pr}-`));
  try {
    must(deps.git(['worktree', 'add', '--quiet', '--detach', dir, head], cwd), 'git worktree add');
    const merged = deps.git(['-c', 'user.name=merge-gate', '-c', 'user.email=merge-gate@localhost',
      'merge', '--quiet', '--no-edit', '--no-ff', base], dir);
    if (merged.status !== 0) throw new GateError(`голова PR не сливается с ${main} без конфликта: обнови ветку`);
    deps.log(`проверка: ${command}`);
    const code = deps.run(command, dir);
    deps.log(`проверка завершилась с кодом ${code}`);
    return code;
  } finally {
    deps.git(['worktree', 'remove', '--force', dir], cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const MAX_RECHECKS = 3;

// Красная основная останавливает слияния; пропускается только PR, который закрывает этот issue (починка).
function assertMainGreen(deps, cwd, main, info) {
  const fixes = new Set((info.closingIssuesReferences || []).map((i) => i.number));
  const red = JSON.parse(must(deps.gh(['issue', 'list', '--label', RED_LABEL, '--state', 'open', '--json', 'number'], cwd), 'gh issue list'))
    .filter((i) => !fixes.has(i.number));
  if (red.length) throw new GateError(`${main} красная (issue ${red.map((i) => `#${i.number}`).join(', ')} с меткой ${RED_LABEL}): сначала почини её`);
}

// Строка записи приёмки «| Критик UI/UX | снимки | APPROVED |» или «| Критик UI/UX | не нужен: причина | — |»; действует последняя.
// shortcut: вердикт не привязан к коммиту, повтор после правок — на принимающем (code-review §7); понадобится — добавить sha в строку.
export function criticApproved(body) {
  const row = (body || '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.replace(/[*`]/g, '').trim()))
    .filter(([name]) => name === 'Критик UI/UX').pop();
  if (!row) return false;
  const [, shots, verdict] = row;
  const filled = (text) => /[\p{L}\d]/u.test(text) && !/^<[а-яё]/i.test(text); // не прочерк и не заготовка «<причина>»
  const skip = /^не нужен(.*)$/i.exec(shots);
  return skip ? /^:/.test(skip[1]) && filled(skip[1].slice(1).trim()) && /^[—–-]?$/.test(verdict) : filled(shots) && verdict === 'APPROVED';
}

export function gate({ pr, dryRun, check, recheck, ui }, deps = realDeps, cwd = process.cwd()) {
  const info = prInfo(deps, pr, cwd);
  if (info.state !== 'OPEN' || info.isDraft) throw new GateError(`PR ${pr} не открыт или черновик (${info.state})`);
  const main = must(deps.gh(['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], cwd), 'gh repo view');
  if (info.baseRefName !== main) throw new GateError(`база PR ${info.baseRefName}, а основная ветка ${main}`);
  assertMainGreen(deps, cwd, main, info);

  must(deps.git(['fetch', '--quiet', 'origin', main, info.headRefName], cwd), 'git fetch');
  const fetched = must(deps.git(['rev-parse', `origin/${info.headRefName}`], cwd), 'git rev-parse');
  if (fetched !== info.headRefOid) throw new GateError(`голова PR в GitHub ${info.headRefOid}, после fetch ${fetched}`);
  const base = must(deps.git(['rev-parse', `origin/${main}`], cwd), 'git rev-parse');
  deps.log(`PR ${pr}: голова ${info.headRefOid.slice(0, 9)}, база ${main} ${base.slice(0, 9)}`);
  const assertCritic = (body) => {
    if (!ui) return;
    const root = must(deps.git(['rev-parse', '--show-toplevel'], cwd), 'git rev-parse');
    const files = must(deps.git(['diff', '--name-only', `${base}...${info.headRefOid}`, '--', ...ui.trim().split(/\s+/)], root), 'git diff');
    if (files && !criticApproved(body)) {
      throw new GateError(`PR меняет интерфейс (${files.split('\n').slice(0, 3).join(', ')}), а в описании нет строки «| Критик UI/UX | <снимки> | APPROVED |» или «| Критик UI/UX | не нужен: <причина> | — |» (code-review §9)`);
    }
  };
  assertCritic(info.body);
  const tree = { pr, head: info.headRefOid, main };
  const code = checkTree(deps, cwd, { ...tree, base, command: check });
  if (code !== 0) throw new GateError(`проверка не прошла (код ${code}), PR не слит`);

  const after = prInfo(deps, pr, cwd);
  if (after.headRefOid !== info.headRefOid) throw new GateError(`голова PR сдвинулась во время проверки: ${after.headRefOid}`);
  assertCritic(after.body);
  // Сдвиг базы: иначе слияние соединит PR с базой, которую проверка не видела (два PR, зелёные по отдельности).
  const names = (args) => new Set(must(deps.git(['diff', '--name-only', '--no-renames', ...args], cwd), 'git diff').split('\n').filter(Boolean));
  const prFiles = names([`${base}...${info.headRefOid}`]);
  for (let checked = base, n = 0; ; n++) {
    assertMainGreen(deps, cwd, main, info);
    must(deps.git(['fetch', '--quiet', 'origin', main], cwd), 'git fetch');
    const now = must(deps.git(['rev-parse', `origin/${main}`], cwd), 'git rev-parse');
    if (now === checked) break;
    const touched = [...names([checked, now])].filter((f) => prFiles.has(f));
    if (touched.length) throw new GateError(`${main} сдвинулась во время проверки и задела файлы PR (${touched.join(', ')}): запусти гейт заново`);
    if (!recheck) throw new GateError(`${main} сдвинулась во время проверки (${now.slice(0, 9)}): запусти гейт заново или задай --recheck`);
    if (n === MAX_RECHECKS) throw new GateError(`${main} сдвигается быстрее перепроверки (${MAX_RECHECKS} раза): запусти гейт позже`);
    deps.log(`${main} сдвинулась до ${now.slice(0, 9)}, файлы PR не задеты: перепроверка нового дерева`);
    const again = checkTree(deps, cwd, { ...tree, base: now, command: recheck });
    if (again !== 0) throw new GateError(`перепроверка не прошла (код ${again}), PR не слит`);
    checked = now;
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
