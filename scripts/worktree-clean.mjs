#!/usr/bin/env node
/**
 * Уборка рабочих копий (multi-agent-orchestration §2): список по умолчанию, удаление только проверенного.
 *
 *   worktree-clean                       показать, что можно убрать и почему остальное нельзя
 *   worktree-clean --apply <путь>...     убрать названные копии и их локальные ветки
 *   worktree-clean --apply --all         убрать всё со статусом «можно» (чужое — только после «добро» владельца)
 *
 * Запускается из основного каталога репозитория. Статусы:
 *   можно    — чисто, работа слита: PR слит с этим же коммитом либо коммит пришёл в основную ветку слиянием;
 *   спросить — чисто, но своих коммитов нет: копия могла быть только что создана. Убирается лишь по названному пути;
 *   нельзя   — причина в строке; --apply такую не тронет.
 * Ветка, открытая в другой копии, и основная ветка остаются. Копию, только что созданную от уже слитой ветки,
 * от законченной не отличить: она получит «можно».
 * Ссылки наружу (junction, symlink) снимаются до удаления: git на Windows проходит по ним и стирает цель.
 * Удалённые ветки, контейнеры и каталоги, которых нет в `git worktree list`, скрипт не трогает.
 * Коды выхода: 0 — всё запрошенное сделано; 1 — что-то не убрано; 2 — ошибка запуска.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Игнорируемое, которое пересобирается. Всё прочее игнорируемое (.env, отчёты, журналы) удаление останавливает.
const CACHES = new Set(['node_modules', 'dist', 'build', 'target', '.gradle', '.kotlin', '.turbo', '.vite', '.venv', '__pycache__', '.pytest_cache']);

export class CleanError extends Error {}

function exec(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.error) return { status: -1, out: '', err: r.error.message };
  return { status: r.status, out: r.stdout.trimEnd(), err: r.stderr.trim() };
}

export const realDeps = { git: (args, cwd) => exec('git', args, cwd), gh: (args, cwd) => exec('gh', args, cwd), log: (line) => console.log(line) };

function must(r, what) {
  if (r.status !== 0) throw new CleanError(`${what}: ${r.err || r.out || `код ${r.status}`}`);
  return r.out;
}

const norm = (p) => {
  let real = path.resolve(p);
  try { real = fs.realpathSync.native(real); } catch { /* каталога нет: сравниваем как есть */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
};
const inside = (child, parent) => child !== parent && child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export function parseArgs(argv) {
  const apply = argv.includes('--apply');
  const all = argv.includes('--all');
  const paths = argv.filter((a) => a !== '--apply' && a !== '--all');
  if (paths.some((p) => p.startsWith('--')) || apply !== (all || paths.length > 0) || (all && paths.length)) {
    throw new CleanError('использование: worktree-clean [--apply <путь>... | --apply --all]');
  }
  return { apply, all, paths };
}

function listWorktrees(deps, cwd) {
  return must(deps.git(['worktree', 'list', '--porcelain'], cwd), 'git worktree list').split(/\r?\n\r?\n/).filter(Boolean).map((block) => {
    const w = {};
    for (const line of block.split(/\r?\n/)) {
      const [key, ...rest] = line.split(' ');
      w[key] = rest.join(' ') || true;
    }
    return { dir: w.worktree, head: w.HEAD, branch: w.branch && w.branch.replace('refs/heads/', ''), locked: !!w.locked, prunable: !!w.prunable };
  });
}

function dirtyReason(deps, dir) {
  const r = deps.git(['-c', 'core.quotepath=off', 'status', '--porcelain', '--ignored', '--untracked-files=normal'], dir);
  if (r.status !== 0) return `git status не прошёл: ${r.err}`;
  const lines = r.out.split(/\r?\n/).filter(Boolean);
  const changed = lines.filter((l) => !l.startsWith('!!'));
  if (changed.length) return `незакоммиченное: ${changed.length}`;
  // Правки в таких файлах git status не показывает: метка S — skip-worktree, строчная буква — assume-unchanged.
  const index = deps.git(['ls-files', '-v'], dir);
  if (index.status !== 0) return `git ls-files не прошёл: ${index.err}`;
  if (/^[a-zS] /m.test(index.out)) return 'есть файлы, скрытые от git status (skip-worktree, assume-unchanged)';
  const kept = lines.map((l) => l.slice(3).replace(/^"|"$/g, '').replace(/\/$/, '')).filter((p) => !CACHES.has(path.posix.basename(p)) && !p.endsWith('.tsbuildinfo'));
  return kept.length ? `игнорируемое, но не кэш: ${kept.slice(0, 3).join(', ')}${kept.length > 3 ? ` и ещё ${kept.length - 3}` : ''}` : null;
}

function mergedState(deps, cwd, w, base, mainLine) {
  if (deps.git(['merge-base', '--is-ancestor', w.head, base], cwd).status === 0) {
    // Коммит на первой линии основной ветки — своих коммитов у копии нет; пришедший слиянием лежит в стороне.
    return mainLine.has(w.head) ? { state: 'спросить', why: 'своих коммитов нет: могла быть только что создана' } : { state: 'можно', why: `слито в ${base}` };
  }
  const r = deps.gh(['api', `repos/{owner}/{repo}/commits/${w.head}/pulls`], cwd);
  // 422 — GitHub не знает такого коммита: он не отправлен.
  if (r.status !== 0 && !/HTTP 422/.test(r.err)) return { state: 'нельзя', why: `коммиты не в ${base}, а gh не отвечает` };
  const pr = r.status === 0 && JSON.parse(r.out).find((p) => p.merged_at && p.head.sha === w.head && `origin/${p.base.ref}` === base);
  return pr ? { state: 'можно', why: `PR-${pr.number} слит` } : { state: 'нельзя', why: `коммиты не в ${base}, слитого PR нет` };
}

export function inspect(deps, cwd) {
  must(deps.git(['fetch', '--quiet', 'origin'], cwd), 'git fetch');
  const ref = deps.git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd);
  const base = ref.status === 0 ? ref.out
    : ['origin/main', 'origin/master'].find((b) => deps.git(['rev-parse', '--verify', '--quiet', b], cwd).status === 0);
  if (!base) throw new CleanError('не найдена основная ветка origin');
  const all = listWorktrees(deps, cwd);
  const here = norm(cwd);
  const mainLine = new Set(must(deps.git(['rev-list', '--first-parent', base], cwd), 'git rev-list').split(/\r?\n/));
  return all.slice(1).map((entry) => {
    const shared = entry.branch && (`origin/${entry.branch}` === base || all.some((o) => o.dir !== entry.dir && o.branch === entry.branch));
    const w = { ...entry, keepBranch: !!shared };
    const no = (why) => ({ ...w, state: 'нельзя', why });
    const own = norm(w.dir);
    if (w.prunable || !fs.existsSync(w.dir)) return no('каталога нет: git worktree prune');
    if (w.locked) return no('заблокирована (locked)');
    if (here === own || inside(here, own)) return no('скрипт запущен из неё');
    if (all.some((o) => inside(norm(o.dir), own))) return no('внутри лежит другая рабочая копия');
    if (fs.existsSync(path.join(w.dir, '.gitmodules'))) return no('есть сабмодули');
    // Обход файлов дорогой (секунды на копию с node_modules), поэтому только для слитых.
    const merged = mergedState(deps, cwd, w, base, mainLine);
    const dirty = merged.state !== 'нельзя' && dirtyReason(deps, w.dir);
    return dirty ? no(dirty) : { ...w, ...merged };
  });
}

/** Ссылки внутри dir, которые ведут наружу. По ссылкам не ходит. */
export function outerLinks(dir) {
  const root = norm(dir);
  const found = [];
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) {
        if (!inside(norm(path.resolve(d, fs.readlinkSync(p))), root)) found.push(p);
      } else if (e.isDirectory()) stack.push(p);
    }
  }
  return found;
}

function remove(deps, cwd, w) {
  // inspect проверял все копии заранее: за это время в копии мог появиться файл или коммит.
  // shortcut: между этой проверкой и удалением остаются доли секунды; полностью закрыла бы только блокировка самой сессии.
  const dirty = dirtyReason(deps, w.dir);
  if (dirty) throw new CleanError(`изменилась во время уборки: ${dirty}`);
  if (must(deps.git(['rev-parse', 'HEAD'], w.dir), 'git rev-parse') !== w.head) throw new CleanError('изменилась во время уборки: новый коммит');
  for (const link of outerLinks(w.dir)) fs.unlinkSync(link);
  const left = outerLinks(w.dir);
  if (left.length) throw new CleanError(`не снята ссылка ${left[0]}`);
  // --force нужен из-за кэшей и снятых ссылок; чистота и слияние проверены в inspect.
  must(deps.git(['worktree', 'remove', '--force', w.dir], cwd), 'git worktree remove');
  if (!w.branch || w.keepBranch) return;
  // Ветка удаляется, только если стоит на проверенном коммите: update-ref сверяет его сам.
  must(deps.git(['update-ref', '-d', `refs/heads/${w.branch}`, w.head], cwd), `ветка ${w.branch}`);
}

export function clean(deps, cwd, { apply, all, paths }) {
  const items = inspect(deps, cwd);
  if (!apply) {
    for (const state of ['можно', 'спросить', 'нельзя']) {
      for (const w of items.filter((i) => i.state === state)) deps.log(`${state.padEnd(8)}  ${w.dir}  [${w.branch || 'без ветки'}]  ${w.why}`);
    }
    return 0;
  }
  let code = 0;
  const fail = (line) => { code = 1; deps.log(`не убрано  ${line}`); };
  const named = new Set(paths.map((p) => norm(path.resolve(cwd, p))));
  for (const p of paths) if (!items.some((w) => norm(w.dir) === norm(path.resolve(cwd, p)))) fail(`${p}: нет среди дополнительных рабочих копий`);
  for (const w of items.filter((i) => (all ? i.state === 'можно' : named.has(norm(i.dir))))) {
    if (w.state === 'нельзя') { fail(`${w.dir}: ${w.why}`); continue; }
    try {
      remove(deps, cwd, w);
      deps.log(`убрано     ${w.dir}  [${w.branch || 'без ветки'}]  ${w.why}`);
    } catch (e) { fail(`${w.dir}: ${e.message}`); }
  }
  return code;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = clean(realDeps, process.cwd(), parseArgs(process.argv.slice(2)));
  } catch (e) {
    console.error(`worktree-clean: ${e.message}`);
    process.exitCode = 2;
  }
}
