// Проверка уборки рабочих копий: node --test scripts/
// Настоящий git (голый origin и клон), gh — заглушка со списком слитых PR.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clean, inspect, parseArgs, realDeps, CleanError } from './worktree-clean.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function setup({ prs = [], ghDown = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-clean-test-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'pipe' });
  fs.writeFileSync(path.join(work, '.gitignore'), 'node_modules\n.env\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  const log = [];
  const gh = () => (ghDown ? { status: 1, out: '', err: 'нет сети' } : { status: 0, out: JSON.stringify(prs), err: '' });
  const add = (name, { commit = true } = {}) => {
    const dir = path.join(root, name);
    git(work, 'worktree', 'add', '-q', '-b', name, dir, 'main');
    if (commit) {
      fs.writeFileSync(path.join(dir, `${name}.txt`), name);
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', name);
    }
    return { dir, head: git(dir, 'rev-parse', 'HEAD') };
  };
  const merge = (name) => {
    git(work, 'merge', '-q', '--no-ff', '--no-edit', name);
    git(work, 'push', '-q', 'origin', 'HEAD:main');
  };
  return { root, work, add, merge, prs, log, deps: { ...realDeps, gh, log: (l) => log.push(l) } };
}

const stateOf = (env, name) => inspect(env.deps, env.work).find((w) => w.branch === name);
const branches = (env) => git(env.work, 'branch', '--format=%(refname:short)').split('\n');

test('аргументы', () => {
  assert.deepEqual(parseArgs([]), { apply: false, all: false, paths: [] });
  assert.deepEqual(parseArgs(['--apply', '../x']), { apply: true, all: false, paths: ['../x'] });
  for (const bad of [['--apply'], ['--all'], ['x'], ['--apply', '--all', 'x'], ['--force']]) assert.throws(() => parseArgs(bad), CleanError);
});

test('слитое слиянием и squash можно убрать, неслитое нельзя; без ключей ничего не удаляется', () => {
  const env = setup();
  const merged = env.add('merged');
  env.merge('merged');
  const squash = env.add('squash');
  env.prs.push({ number: 7, merged_at: 'x', head: { sha: squash.head }, base: { ref: 'main' } });
  const open = env.add('open');
  assert.equal(clean(env.deps, env.work, parseArgs([])), 0);
  assert.equal(stateOf(env, 'merged').state, 'можно');
  assert.match(stateOf(env, 'squash').why, /PR-7 слит/);
  assert.equal(stateOf(env, 'open').state, 'нельзя');
  for (const w of [merged, squash, open]) assert.ok(fs.existsSync(w.dir));

  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', '--all'])), 0);
  assert.ok(!fs.existsSync(merged.dir) && !fs.existsSync(squash.dir) && fs.existsSync(open.dir));
  assert.deepEqual(branches(env).sort(), ['main', 'open']);
});

test('PR, слитый не в основную ветку или закрытый без слияния, работу не доказывает', () => {
  const env = setup();
  const w = env.add('stacked');
  env.prs.push({ number: 8, merged_at: 'x', head: { sha: w.head }, base: { ref: 'feat/parent' } });
  assert.equal(stateOf(env, 'stacked').state, 'нельзя');
  env.prs.push({ number: 9, merged_at: null, head: { sha: w.head }, base: { ref: 'main' } });
  assert.equal(stateOf(env, 'stacked').state, 'нельзя');
});

test('свежая копия без своих коммитов: --all не трогает, названная по пути убирается', () => {
  const env = setup();
  const w = env.add('fresh', { commit: false });
  assert.equal(stateOf(env, 'fresh').state, 'спросить');
  clean(env.deps, env.work, parseArgs(['--apply', '--all']));
  assert.ok(fs.existsSync(w.dir));
  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', w.dir])), 0);
  assert.ok(!fs.existsSync(w.dir));
});

test('незакоммиченное, .env, блокировка и вложенная копия останавливают даже названный путь', () => {
  const env = setup();
  const names = ['dirty', 'secret', 'locked', 'outer'];
  const w = Object.fromEntries(names.map((n) => [n, env.add(n)]));
  names.forEach(env.merge);
  fs.writeFileSync(path.join(w.dirty.dir, 'new.txt'), 'x');
  fs.writeFileSync(path.join(w.secret.dir, '.env'), 'x');
  git(env.work, 'worktree', 'lock', w.locked.dir);
  git(env.work, 'worktree', 'add', '-q', '-b', 'inner', path.join(w.outer.dir, 'node_modules', 'inner'), 'main');
  const why = { dirty: /незакоммиченное/, secret: /\.env/, locked: /заблокирована/, outer: /другая рабочая копия/ };
  for (const n of names) {
    assert.match(stateOf(env, n).why, why[n]);
    assert.equal(clean(env.deps, env.work, parseArgs(['--apply', w[n].dir])), 1);
    assert.ok(fs.existsSync(w[n].dir));
  }
});

test('gh не отвечает: неслитое по истории остаётся', () => {
  const env = setup({ ghDown: true });
  env.add('open');
  assert.match(stateOf(env, 'open').why, /gh не отвечает/);
});

test('кэш убирается, а цель ссылки наружу остаётся цела', () => {
  const env = setup();
  const w = env.add('linked');
  env.merge('linked');
  const shared = path.join(env.root, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'keep.txt'), 'важное');
  fs.mkdirSync(path.join(w.dir, 'node_modules'));
  fs.symlinkSync(shared, path.join(w.dir, 'node_modules', 'pkg'), 'junction');
  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', w.dir])), 0);
  assert.ok(!fs.existsSync(w.dir));
  assert.equal(fs.readFileSync(path.join(shared, 'keep.txt'), 'utf8'), 'важное');
});

test('неизвестный путь — код 1, основной каталог убрать нельзя', () => {
  const env = setup();
  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', env.work])), 1);
  assert.ok(fs.existsSync(path.join(env.work, '.git')));
});

test('скрытое от git status удаление останавливает: showUntrackedFiles=no, skip-worktree, assume-unchanged', () => {
  const env = setup();
  const w = Object.fromEntries(['untracked', 'skipped', 'assumed'].map((n) => [n, env.add(n)]));
  Object.keys(w).forEach(env.merge);
  git(env.work, 'config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(w.untracked.dir, 'new.txt'), 'x');
  git(w.skipped.dir, 'update-index', '--skip-worktree', 'skipped.txt');
  git(w.assumed.dir, 'update-index', '--assume-unchanged', 'assumed.txt');
  for (const n of ['skipped', 'assumed']) fs.writeFileSync(path.join(w[n].dir, `${n}.txt`), 'своя правка');
  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', '--all'])), 0);
  for (const n of Object.keys(w)) {
    assert.equal(stateOf(env, n).state, 'нельзя', n);
    assert.ok(fs.existsSync(w[n].dir), n);
  }
});

test('появившееся во время уборки не стирается: новый файл и новый коммит', () => {
  const env = setup();
  const w = Object.fromEntries(['first', 'late', 'moved'].map((n) => [n, env.add(n)]));
  Object.keys(w).forEach(env.merge);
  git(w.moved.dir, 'switch', '-q', '--detach');
  const deps = { ...env.deps, git: (args, cwd) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && args.at(-1).endsWith('first')) {
      fs.writeFileSync(path.join(w.late.dir, 'late.txt'), 'x');
      git(w.moved.dir, 'commit', '-q', '--allow-empty', '-m', 'new');
    }
    return realDeps.git(args, cwd);
  } };
  assert.equal(clean(deps, env.work, parseArgs(['--apply', '--all'])), 1);
  assert.ok(!fs.existsSync(w.first.dir));
  assert.ok(fs.existsSync(path.join(w.late.dir, 'late.txt')) && fs.existsSync(w.moved.dir));
});

test('ветка, открытая в другой копии, и основная ветка не удаляются', () => {
  const env = setup();
  const w = env.add('dup');
  env.merge('dup');
  const second = path.join(env.root, 'second');
  git(env.work, 'worktree', 'add', '-q', '-f', second, 'dup');
  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', w.dir])), 0);
  assert.ok(branches(env).includes('dup'));
  git(env.work, 'switch', '-q', '-c', 'other');
  const main = path.join(env.root, 'main-copy');
  git(env.work, 'worktree', 'add', '-q', main, 'main');
  assert.equal(clean(env.deps, env.work, parseArgs(['--apply', main])), 0);
  assert.ok(!fs.existsSync(main) && branches(env).includes('main'));
});
