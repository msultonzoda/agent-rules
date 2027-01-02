// Проверка гейта слияния: node --test scripts/
// Настоящий git (голый origin и клон), gh — заглушка с состоянием PR.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gate, parseArgs, realDeps, GateError, shellQuote, RED_LABEL } from './merge-gate.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

function setup({ conflict = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-gate-test-'));
  after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, work]);
  fs.writeFileSync(path.join(work, 'a.txt'), 'base\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  git(work, 'switch', '-q', '-c', 'feat/1-x');
  fs.writeFileSync(path.join(work, conflict ? 'a.txt' : 'b.txt'), 'feature\n');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'feature');
  git(work, 'push', '-q', 'origin', 'feat/1-x');
  // База ушла вперёд после открытия PR.
  git(work, 'switch', '-q', 'main');
  fs.writeFileSync(path.join(work, 'a.txt'), 'base moved\n');
  git(work, 'commit', '-q', '-am', 'base moved');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  const head = git(work, 'rev-parse', 'origin/feat/1-x');
  return { root, origin, work, head };
}

function fakeGh(env, pr, { red = [] } = {}) {
  const calls = [];
  const gh = (args, cwd) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr' && args[1] === 'view') {
      return { status: 0, out: JSON.stringify(pr()), err: '' };
    }
    if (args[0] === 'repo') return { status: 0, out: 'main', err: '' };
    if (args[0] === 'issue') return { status: 0, out: JSON.stringify(red), err: '' };
    if (args[0] === 'pr' && args[1] === 'merge') {
      git(cwd, 'fetch', '-q', 'origin');
      git(cwd, 'switch', '-q', '--detach', 'origin/main');
      git(cwd, 'merge', '-q', '--no-edit', args[args.indexOf('--match-head-commit') + 1]);
      git(cwd, 'push', '-q', 'origin', 'HEAD:main');
      return { status: 0, out: '', err: '' };
    }
    throw new Error(`неожиданный вызов gh ${args.join(' ')}`);
  };
  return { deps: { ...realDeps, gh, log: () => {} }, calls };
}

const openPr = (head) => () => ({ state: 'OPEN', isDraft: false, baseRefName: 'main', headRefName: 'feat/1-x', headRefOid: head });

test('аргументы', () => {
  assert.deepEqual(parseArgs(['12', '--dry-run', '--', 'npm', 'test']), { pr: '12', dryRun: true, check: 'npm test' });
  assert.throws(() => parseArgs(['12']), (e) => e instanceof GateError && e.code === 2);
  assert.deepEqual(parseArgs(['--recheck', 'tsc -b', '12', '--', 'npm test']), { pr: '12', dryRun: false, check: 'npm test', recheck: 'tsc -b' });
  assert.throws(() => parseArgs(['12', '--recheck', '--', 'x']), (e) => e.code === 2);
  assert.throws(() => parseArgs(['12', '--recheck', '--dry-run', '--', 'x']), (e) => e.code === 2);
});

test('команда проверки: одно слово — строка оболочки, несколько — каждое в кавычках', () => {
  assert.equal(parseArgs(['1', '--', 'a && b']).check, 'a && b');
  assert.equal(shellQuote('a && b', 'linux'), "'a && b'");
  assert.equal(shellQuote("it's", 'linux'), "'it'\\''s'");
  assert.equal(shellQuote('a && b', 'win32'), '"a && b"');
  assert.equal(shellQuote('say "hi"', 'win32'), '"say ""hi"""');
  assert.equal(shellQuote('C:\\dir\\ x\\', 'win32'), '"C:\\dir\\ x\\\\"');
  assert.equal(shellQuote('npm', 'win32'), 'npm');
  // Настоящий запуск: аргумент с пробелами и && доходит до программы целым.
  const { check } = parseArgs(['1', '--', process.execPath, '-e', 'process.exit(process.argv[1] === "a && b" ? 0 : 9)', 'a && b']);
  assert.equal(realDeps.run(check, process.cwd()), 0);
  const tricky = 'a\\"b && c\\';
  const t = parseArgs(['1', '--', process.execPath, '-e', `process.exit(process.argv[1] === ${JSON.stringify(tricky)} ? 0 : 9)`, tricky]);
  assert.equal(realDeps.run(t.check, process.cwd()), 0);
});

test('зелёная проверка: PR слит, коммит в origin/main, worktree убран', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  let ranIn = '';
  const run = (cmd, cwd) => {
    ranIn = cwd;
    assert.ok(fs.existsSync(path.join(cwd, 'b.txt')), 'в дереве есть файл PR');
    assert.equal(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8').trim(), 'base moved', 'в дереве свежая база');
    return 0;
  };
  assert.equal(gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run }, s.work), 0);
  assert.ok(calls.some((c) => c.startsWith(`pr merge 1 --merge --match-head-commit ${s.head}`)));
  assert.ok(!fs.existsSync(ranIn), 'временный worktree удалён');
  git(s.work, 'merge-base', '--is-ancestor', s.head, 'origin/main');
});

test('красная проверка: код проверки, слияния нет', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run: () => 3 }, s.work), /код 3/);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('--dry-run не сливает', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  assert.equal(gate({ pr: '1', dryRun: true, check: 'x' }, { ...deps, run: () => 0 }, s.work), 0);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('конфликт с базой — отказ до проверки', () => {
  const s = setup({ conflict: true });
  const { deps } = fakeGh(s, openPr(s.head));
  let ran = false;
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run: () => { ran = true; return 0; } }, s.work), /конфликт/);
  assert.equal(ran, false);
});

test('голова сдвинулась во время проверки — отказ', () => {
  const s = setup();
  let n = 0;
  const { deps, calls } = fakeGh(s, () => ({ ...openPr(s.head)(), headRefOid: n++ === 0 ? s.head : 'f'.repeat(40) }));
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run: () => 0 }, s.work), /сдвинулась/);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

function moveBase(s, file) {
  const other = path.join(s.root, 'other');
  let n = 0;
  return () => {
    if (!fs.existsSync(other)) execFileSync('git', ['clone', '-q', s.origin, other]);
    const name = file === 'c.txt' ? `c${n++}.txt` : file;
    fs.writeFileSync(path.join(other, name), 'сосед\n');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'соседний PR слит');
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    return 0;
  };
}

test('база сдвинулась вне файлов PR, без --recheck — отказ, слияния нет', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run: moveBase(s, 'c.txt') }, s.work), /--recheck/);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('база сдвинулась вне файлов PR, --recheck по новому дереву зелёный — слит', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  const seen = [];
  const move = moveBase(s, 'c.txt');
  const run = (cmd, cwd) => {
    seen.push([cmd, fs.existsSync(path.join(cwd, 'c0.txt'))]);
    return cmd === 'full' ? move() : 0;
  };
  assert.equal(gate({ pr: '1', dryRun: false, check: 'full', recheck: 'quick' }, { ...deps, run }, s.work), 0);
  assert.deepEqual(seen, [['full', false], ['quick', true]], 'перепроверка видит новую базу');
  assert.ok(calls.some((c) => c.startsWith('pr merge')));
});

test('--recheck красный — отказ, слияния нет', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  const move = moveBase(s, 'c.txt');
  const run = (cmd) => (cmd === 'full' ? move() : 4);
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'full', recheck: 'quick' }, { ...deps, run }, s.work), /перепроверка не прошла \(код 4\)/);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('база сдвигается на каждой перепроверке — отказ после трёх', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  const move = moveBase(s, 'c.txt');
  let rechecks = 0;
  const run = (cmd) => { if (cmd === 'quick') rechecks++; return move(); };
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'full', recheck: 'quick' }, { ...deps, run }, s.work), /быстрее перепроверки/);
  assert.equal(rechecks, 3);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('основная покраснела во время проверки — отказ перед слиянием', () => {
  const s = setup();
  const red = [];
  const { deps, calls } = fakeGh(s, openPr(s.head), { red });
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run: () => { red.push({ number: 9 }); return 0; } }, s.work), /#9/);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('PR, который закрывает issue красной основной, не останавливается', () => {
  const s = setup();
  const { deps } = fakeGh(s, () => ({ ...openPr(s.head)(), closingIssuesReferences: [{ number: 7 }] }), { red: [{ number: 7 }] });
  assert.equal(gate({ pr: '1', dryRun: true, check: 'x' }, { ...deps, run: () => 0 }, s.work), 0);
});

test('основная красная — отказ до проверки', () => {
  const s = setup();
  const { deps } = fakeGh(s, openPr(s.head), { red: [{ number: 7 }] });
  let ran = false;
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x' }, { ...deps, run: () => { ran = true; return 0; } }, s.work), new RegExp(`#7.*${RED_LABEL}`));
  assert.ok(!ran);
});

test('база сдвинулась во время проверки и задела файлы PR — отказ, слияния нет', () => {
  const s = setup();
  const { deps, calls } = fakeGh(s, openPr(s.head));
  assert.throws(() => gate({ pr: '1', dryRun: false, check: 'x', recheck: 'q' }, { ...deps, run: moveBase(s, 'b.txt') }, s.work), /b\.txt/);
  assert.ok(!calls.some((c) => c.startsWith('pr merge')));
});

test('база не основная ветка и черновик — отказ', () => {
  const s = setup();
  const { deps } = fakeGh(s, () => ({ ...openPr(s.head)(), baseRefName: 'release' }));
  assert.throws(() => gate({ pr: '1', dryRun: true, check: 'x' }, deps, s.work), /основная ветка/);
  const draft = fakeGh(s, () => ({ ...openPr(s.head)(), isDraft: true }));
  assert.throws(() => gate({ pr: '1', dryRun: true, check: 'x' }, draft.deps, s.work), /черновик/);
});

const UI_ROW = '| Критик UI/UX | shots/menu-pressed.png | APPROVED |';

test('--ui: PR с интерфейсом сливается только со строкой критика', () => {
  const s = setup();
  const run = (body, ui) => {
    let ran = false;
    const { deps } = fakeGh(s, () => ({ ...openPr(s.head)(), body }));
    const opts = { pr: '1', dryRun: true, check: 'x', ui };
    return { go: () => gate(opts, { ...deps, run: () => { ran = true; return 0; } }, s.work), ran: () => ran };
  };
  for (const [name, body] of [
    ['нет описания', undefined],
    ['слово APPROVED не в строке критика', 'Критик UI/UX: APPROVED'],
    ['нет снимков', '| Критик UI/UX |  | APPROVED |'],
    ['INCOMPLETE', '| Критик UI/UX | a.png | INCOMPLETE |'],
    ['действует последняя строка', `${UI_ROW}\n| Критик UI/UX | a.png | REJECTED |`],
    ['исключение без причины', '| Критик UI/UX | не нужен: | — |'],
    ['прочерк вместо снимков', '| Критик UI/UX | — | APPROVED |'],
    ['заготовка снимков', '| Критик UI/UX | <пути к снимкам> | APPROVED |'],
    ['заготовка причины', '| Критик UI/UX | не нужен: <причина> | — |'],
    ['не нужен, но вердикт REJECTED', '| Критик UI/UX | не нужен: вид тот же | REJECTED |'],
    ['строка в комментарии', `<!--\n${UI_ROW}\n-->`],
    ['исключение без причины с вердиктом', '| Критик UI/UX | не нужен | APPROVED |'],
  ]) {
    const r = run(body, '*.txt');
    assert.throws(r.go, /Критик UI\/UX/, name);
    assert.equal(r.ran(), false, `${name}: отказ до долгой проверки`);
  }
  for (const body of [
    `## Приёмка\r\n${UI_ROW}\r\n`,
    '| **Критик UI/UX** | a.png | `APPROVED` |',
    '| Критик UI/UX | не нужен: вид не меняется, переименование | — |',
    '| Критик UI/UX | не нужен: вид не меняется | |',
  ]) assert.equal(run(body, '*.txt').go(), 0, body);
  assert.equal(run(undefined, 'apps/client').go(), 0, 'файлы PR вне путей интерфейса');
  assert.equal(run(undefined, '*.txt :!b.txt').go(), 0, 'исключённый путь');
  assert.equal(run(undefined, undefined).go(), 0, 'без --ui как раньше');
});

test('--ui: пути от корня репозитория, вердикт перечитывается после проверки', () => {
  const s = setup();
  const sub = path.join(s.work, 'sub');
  fs.mkdirSync(sub);
  const opts = { pr: '1', dryRun: true, check: 'x', ui: 'b.txt' };
  const noRow = fakeGh(s, openPr(s.head)).deps;
  assert.throws(() => gate(opts, { ...noRow, run: () => 0 }, sub), /Критик UI\/UX/);
  let body = UI_ROW;
  const { deps } = fakeGh(s, () => ({ ...openPr(s.head)(), body }));
  const run = () => { body = '| Критик UI/UX | a.png | REJECTED |'; return 0; };
  assert.throws(() => gate(opts, { ...deps, run }, s.work), /Критик UI\/UX/);
});

test('--ui: разбор аргументов', () => {
  assert.deepEqual(parseArgs(['12', '--ui', 'apps/ui *.vue', '--recheck', 'tsc', '--', 'x']),
    { pr: '12', dryRun: false, check: 'x', recheck: 'tsc', ui: 'apps/ui *.vue' });
  assert.throws(() => parseArgs(['12', '--ui', '--', 'x']), (e) => e.code === 2);
  for (const extra of [['--ui=apps/ui'], ['--ui', 'a', '--ui', 'b'], ['--iu', 'a'], ['13']]) {
    assert.throws(() => parseArgs(['12', ...extra, '--', 'x']), (e) => e.code === 2, extra.join(' '));
  }
  assert.throws(() => parseArgs(['12', '--ui', ' ', '--', 'x']), (e) => e.code === 2);
});
