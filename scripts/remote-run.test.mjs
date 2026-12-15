// Проверка remote-run без настоящего стенда: node --test scripts/*.test.mjs
// «Стенд» — временный каталог; заглушки ssh и scp работают с ним, а dispatch.sh и run.sh исполняются по-настоящему (bash, git).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, wait, RunError } from './remote-run.mjs';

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

test('задание не закончилось к сроку — 124, повторный wait дожидается', () => {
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
  assert.equal(wait('stand', id, 0, deps), 124);
  writeProfile(['stand-lan']);
  deps.ssh('stand-lan', 'dispatch');
  assert.equal(wait('stand', id, 0, deps), 5);
});

test('нет профиля стенда — понятная ошибка', () => {
  process.env.AGENT_RULES_RUNNERS = path.join(tmp, 'нет.json');
  assert.throws(() => main(['run', 'stand', '--', 'true'], deps), /нет профиля стендов/);
  process.env.AGENT_RULES_RUNNERS = profile;
});
