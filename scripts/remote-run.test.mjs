// Проверка remote-run без настоящего стенда: node --test scripts/*.test.mjs
// «Стенд» — временный каталог; заглушки ssh и scp работают с ним, а dispatch.sh и run.sh исполняются по-настоящему (bash, git).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, wait, RunError, PENDING } from './remote-run.mjs';

const dispatch = fileURLToPath(new URL('./runner/dispatch.sh', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const stand = path.join(tmp, 'stand');
const work = path.join(tmp, 'work');
fs.mkdirSync(path.join(stand, 'jobs'), { recursive: true });
fs.copyFileSync(dispatch, path.join(stand, 'dispatch.sh'));

const repo = path.join(tmp, 'repo');
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
fs.writeFileSync(path.join(repo, 'a.txt'), 'из коммита\n');
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], { cwd: repo });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'commit-subject'], { cwd: repo });

const profile = path.join(tmp, 'runners.json');
const writeProfile = (hosts, startCmd = 'dispatch') =>
  fs.writeFileSync(profile, JSON.stringify({ stand: { hosts, root: '/r', start: startCmd } }));
process.env.AGENT_RULES_RUNNERS = profile;

// host:/r/... → каталог стенда; локальные пути — относительно cwd.
const where = (p, cwd) => (/^[\w-]+:\/r/.test(p) ? path.join(stand, p.replace(/^[\w-]+:\/r/, '')) : path.resolve(cwd, p));
const deps = {
  ssh: (host, cmd) => {
    if (host === 'dead') return 255;
    if (cmd === 'exit') return 0;
    if (cmd !== 'dispatch') return 0; // запуск, который ничего не делает
    return spawnSync('bash', [path.join(stand, 'dispatch.sh'), path.join(stand, 'jobs')], {
      env: { ...process.env, AGENT_JOBS_WORK: work },
    }).status;
  },
  scp: (args, cwd) => {
    const [src, dst] = args.filter((a) => a !== '-r');
    const from = where(src, cwd);
    if (!fs.existsSync(from)) return 1;
    const to = where(dst, cwd);
    const target = fs.existsSync(to) && fs.statSync(to).isDirectory() ? path.join(to, path.basename(from)) : to;
    fs.cpSync(from, target, { recursive: true });
    return 0;
  },
  git: (args, cwd) => spawnSync('git', args, { cwd: cwd ?? repo, encoding: 'utf8' }),
  sleep: () => {},
  log: () => {},
  pollMs: 0,
};

function inRepo(fn) {
  const prev = process.cwd();
  process.chdir(repo);
  try {
    return fn();
  } finally {
    process.chdir(prev);
  }
}

test('run: код из коммита, журнал и out/ возвращаются, код выхода задания', () => {
  writeProfile(['stand-lan']);
  const code = inRepo(() => main(['run', 'stand', '--', 'cat a.txt && git log -1 --format=%s && echo ok > "$JOB_OUT/r.txt"'], deps));
  assert.equal(code, 0);
  const jobs = fs.readdirSync(path.join(stand, 'jobs')).filter((d) => !d.startsWith('.'));
  const local = path.join(os.tmpdir(), 'remote-run', jobs.at(-1));
  const log = fs.readFileSync(path.join(local, 'log'), 'utf8');
  assert.match(log, /из коммита/);
  assert.match(log, /commit-subject/);
  assert.equal(fs.readFileSync(path.join(local, 'out', 'r.txt'), 'utf8').trim(), 'ok');
  assert.ok(!fs.existsSync(path.join(work, jobs.at(-1))), 'рабочий каталог на стенде убран');
  assert.ok(!fs.existsSync(path.join(stand, 'jobs', jobs.at(-1), 'src.bundle')), 'пакет с кодом на стенде удалён');
  assert.doesNotMatch(log, /detached HEAD/);
  fs.rmSync(local, { recursive: true, force: true });
});

test('код выхода задания передаётся как есть', () => {
  writeProfile(['stand-lan']);
  assert.equal(inRepo(() => main(['run', 'stand', '--', 'exit 3'], deps)), 3);
});

test('первый алиас недоступен — берётся следующий (смена адреса или VPN)', () => {
  writeProfile(['dead', 'stand-vpn']);
  assert.equal(inRepo(() => main(['run', 'stand', '--', 'true'], deps)), 0);
});

test('все алиасы недоступны — ошибка запуска', () => {
  writeProfile(['dead']);
  assert.throws(() => inRepo(() => main(['run', 'stand', '--', 'true'], deps)), RunError);
});

test('задание не закончилось к сроку — PENDING (75), повторный wait дожидается', () => {
  writeProfile(['stand-lan'], 'noop');
  const id = inRepo(() => {
    let jobId;
    const log = console.log;
    console.log = (x) => { jobId ??= String(x); };
    try {
      assert.equal(main(['start', 'stand', '--', 'exit 5'], deps), 0);
    } finally {
      console.log = log;
    }
    return jobId;
  });
  assert.equal(wait('stand', id, 0, deps), PENDING);
  writeProfile(['stand-lan']);
  deps.ssh('stand-lan', 'dispatch');
  assert.equal(wait('stand', id, 0, deps), 5);
});

// --- диспетчер и конверт задания по ревью ---
const runDispatch = (jobs, env = {}) =>
  spawnSync('bash', [path.join(stand, 'dispatch.sh'), jobs], { env: { ...process.env, AGENT_JOBS_WORK: work, ...env } }).status;

function job(jobs, id, cmd, { queued = true } = {}) {
  const d = path.join(jobs, id);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'run.sh'), 'bash "$(dirname "$0")/cmd.sh"\n');
  fs.writeFileSync(path.join(d, 'cmd.sh'), `${cmd}\n`);
  if (queued) fs.writeFileSync(path.join(d, 'queued'), '');
  return d;
}
const exitOf = (d) => (fs.existsSync(path.join(d, 'exit')) ? fs.readFileSync(path.join(d, 'exit'), 'utf8').trim() : null);

test('lock мёртвого диспетчера (перезагрузка) снимается, задание идёт', () => {
  const jobs = fs.mkdtempSync(path.join(tmp, 'jobs-'));
  fs.mkdirSync(path.join(jobs, '.lock'));
  fs.writeFileSync(path.join(jobs, '.lock', 'pid'), '999999');
  const d = job(jobs, 'a', 'exit 0');
  assert.equal(runDispatch(jobs), 0);
  assert.equal(exitOf(d), '0');
  assert.ok(!fs.existsSync(path.join(jobs, '.lock')), 'lock снят');
});

test('задание без метки queued не берётся; несколько заданий — по очереди', () => {
  const jobs = fs.mkdtempSync(path.join(tmp, 'jobs-'));
  const half = job(jobs, 'a-half', 'exit 0', { queued: false });
  const b = job(jobs, 'b', 'exit 1');
  const c = job(jobs, 'c', 'exit 2');
  assert.equal(runDispatch(jobs), 0);
  assert.equal(exitOf(half), null);
  assert.equal(exitOf(b), '1');
  assert.equal(exitOf(c), '2');
});

test('зависшее задание прерывается по JOB_TIMEOUT с кодом 124', () => {
  const jobs = fs.mkdtempSync(path.join(tmp, 'jobs-'));
  const d = job(jobs, 'a', 'sleep 10');
  runDispatch(jobs, { JOB_TIMEOUT: '1s' });
  assert.equal(exitOf(d), '124');
});

test('нет каталога заданий — диспетчер падает с кодом 2, а не молчит', () => {
  assert.equal(runDispatch(path.join(tmp, 'нет-jobs')), 2);
});

test('exit и set -u в команде не мешают уборке рабочего клона', () => {
  writeProfile(['stand-lan']);
  assert.equal(inRepo(() => main(['run', 'stand', '--', 'set -u; echo "$NOT_SET_VAR"; exit 0'], deps)), 1);
  assert.equal(inRepo(() => main(['run', 'stand', '--', 'exit 4'], deps)), 4);
  assert.deepEqual(fs.existsSync(work) ? fs.readdirSync(work) : [], []);
});

test('испорченный exit и неполученный журнал — не успех', () => {
  writeProfile(['stand-lan'], 'noop');
  const id = inRepo(() => {
    let jobId;
    const log = console.log;
    console.log = (x) => { jobId ??= String(x); };
    try { main(['start', 'stand', '--', 'true'], deps); } finally { console.log = log; }
    return jobId;
  });
  const d = path.join(stand, 'jobs', id);
  fs.writeFileSync(path.join(d, 'exit'), '');
  assert.equal(wait('stand', id, 0, deps), 2);
  fs.writeFileSync(path.join(d, 'exit'), '0\n');
  assert.equal(wait('stand', id, 0, deps), 2, 'нет log и out/ на стенде');
  fs.writeFileSync(path.join(d, 'log'), 'готово\n');
  fs.mkdirSync(path.join(d, 'out'), { recursive: true });
  assert.equal(wait('stand', id, 0, deps), 0);
  assert.throws(() => wait('stand', '../../etc', 0, deps), /неверный id/);
});

test('нет профиля стенда — понятная ошибка', () => {
  process.env.AGENT_RULES_RUNNERS = path.join(tmp, 'нет.json');
  assert.throws(() => main(['run', 'stand', '--', 'true'], deps), /нет профиля стендов/);
  process.env.AGENT_RULES_RUNNERS = profile;
});
