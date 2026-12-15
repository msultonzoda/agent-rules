#!/usr/bin/env node
/**
 * Задания на стенде (skill remote-runner): код текущего коммита + команда → стенд → журнал, результаты, код выхода.
 *
 *   remote-run run   <стенд> [--timeout <мин>] -- <команда>   отправить и ждать; код выхода = код задания
 *   remote-run start <стенд> -- <команда>                     отправить, напечатать id
 *   remote-run wait  <стенд> <id> [--timeout <мин>]           ждать и забрать журнал и out/
 *
 * Стенд — запись в ~/.agent-rules/runners.json (или файл из AGENT_RULES_RUNNERS):
 *   { "<стенд>": { "hosts": ["<ssh-алиас>", "<запасной алиас>"], "root": "<корень заданий на стенде>", "start": "<команда запуска диспетчера>" } }
 * Адрес и VPN живут в ~/.ssh/config под алиасами; первый отвечающий алиас из hosts и используется.
 * Коды выхода: код задания; 124 — задание не закончилось к сроку (повтори wait); 2 — ошибка запуска.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class RunError extends Error {}

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8'];
export const realDeps = {
  ssh: (host, command) => spawnSync('ssh', [...SSH_OPTS, host, command], { encoding: 'utf8' }).status,
  // scp зовётся из каталога cwd с относительными путями: «C:\…» scp принял бы за имя хоста.
  scp: (args, cwd) => spawnSync('scp', [...SSH_OPTS, '-q', ...args], { cwd, encoding: 'utf8' }).status,
  git: (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8' }),
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  log: (line) => console.error(`remote-run: ${line}`),
  pollMs: 15000,
};

export function loadRunner(name, file = process.env.AGENT_RULES_RUNNERS || path.join(os.homedir(), '.agent-rules', 'runners.json')) {
  if (!fs.existsSync(file)) throw new RunError(`нет профиля стендов ${file} (skills/remote-runner, «Настройка»)`);
  const r = JSON.parse(fs.readFileSync(file, 'utf8'))[name];
  if (!r || !Array.isArray(r.hosts) || !r.hosts.length || !r.root || !r.start) throw new RunError(`в ${file} нет стенда «${name}» с полями hosts, root, start`);
  return r;
}

function pickHost(runner, deps) {
  const host = runner.hosts.find((h) => deps.ssh(h, 'exit') === 0);
  if (!host) throw new RunError(`стенд недоступен ни по одному из алиасов: ${runner.hosts.join(', ')}`);
  return host;
}

export function runScript(id, sha, command) {
  return [
    '#!/usr/bin/env bash',
    'set -u',
    'JOB="$(cd "$(dirname "$0")" && pwd)"',
    `WORK="\${AGENT_JOBS_WORK:-$HOME/agent-jobs-work}/${id}"`,
    'rm -rf "$WORK" && mkdir -p "$WORK" "$JOB/out"',
    `git clone -q "$JOB/src.bundle" "$WORK" && cd "$WORK" && git checkout -q ${sha} || exit 97`,
    'export JOB_OUT="$JOB/out"',
    command,
    'code=$?',
    'cd / && rm -rf "$WORK"',
    'exit $code',
    '',
  ].join('\n');
}

export function start(name, command, deps = realDeps, cwd = process.cwd()) {
  const runner = loadRunner(name);
  const sha = deps.git(['rev-parse', 'HEAD'], cwd).stdout?.trim();
  if (!sha) throw new RunError('текущий каталог не git-репозиторий с коммитом');
  const dirty = deps.git(['status', '--porcelain', '--untracked-files=no'], cwd).stdout?.trim();
  if (dirty) deps.log('незакоммиченные правки на стенд не попадут: уходит только коммит HEAD');
  const host = pickHost(runner, deps);
  const id = `${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-run-'));
  try {
    const job = path.join(parent, id);
    fs.mkdirSync(job);
    // shortcut: полный bundle на каждое задание (atlas ~56 МБ); при медленном канале — инкрементальный от коммита на стенде.
    if (deps.git(['bundle', 'create', '-q', path.join(job, 'src.bundle'), 'HEAD'], cwd).status !== 0) throw new RunError('git bundle не создан');
    fs.writeFileSync(path.join(job, 'run.sh'), runScript(id, sha, command));
    fs.writeFileSync(path.join(job, 'queued'), '');
    if (deps.scp(['-r', id, `${host}:${runner.root}/jobs/`], parent) !== 0) throw new RunError(`не скопировал задание на ${host}:${runner.root}/jobs/`);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
  if (deps.ssh(host, runner.start) !== 0) throw new RunError(`команда запуска на ${host} вернула ошибку: ${runner.start}`);
  deps.log(`задание ${id} на ${host}, коммит ${sha.slice(0, 9)}`);
  return id;
}

/** Ждёт задание; возвращает код задания или 124. Журнал и out/ кладёт в <tmp>/remote-run/<id>/. */
export function wait(name, id, timeoutMin, deps = realDeps) {
  const runner = loadRunner(name);
  const host = pickHost(runner, deps);
  const local = path.join(os.tmpdir(), 'remote-run', id);
  fs.mkdirSync(local, { recursive: true });
  const remote = `${host}:${runner.root}/jobs/${id}`;
  const deadline = Date.now() + timeoutMin * 60000;
  for (;;) {
    fs.rmSync(path.join(local, 'exit'), { force: true });
    if (deps.scp([`${remote}/exit`, '.'], local) === 0) break;
    if (Date.now() >= deadline) {
      deps.log(`задание ${id} ещё идёт; повтори: remote-run wait ${name} ${id}`);
      return 124;
    }
    deps.sleep(deps.pollMs);
  }
  const code = Number(fs.readFileSync(path.join(local, 'exit'), 'utf8').trim());
  deps.scp([`${remote}/log`, '.'], local);
  deps.scp(['-r', `${remote}/out`, '.'], local);
  const log = fs.existsSync(path.join(local, 'log')) ? fs.readFileSync(path.join(local, 'log'), 'utf8').trimEnd().split('\n') : [];
  console.log(log.slice(-40).join('\n'));
  deps.log(`задание ${id} завершилось с кодом ${code}; журнал и out/: ${local}`);
  return Number.isInteger(code) ? code : 2;
}

export function main(argv, deps = realDeps) {
  const sep = argv.indexOf('--');
  const head = sep < 0 ? argv : argv.slice(0, sep);
  const command = sep < 0 ? '' : argv.slice(sep + 1).join(' ').trim();
  const t = head.indexOf('--timeout');
  const timeout = t >= 0 ? Number(head[t + 1]) : 9;
  const [mode, name, id] = t < 0 ? head : head.filter((_, i) => i !== t && i !== t + 1);
  if (!name || !Number.isFinite(timeout)) throw new RunError('использование: remote-run run|start <стенд> -- <команда> | remote-run wait <стенд> <id>');
  if (mode === 'wait' && id) return wait(name, id, timeout, deps);
  if ((mode === 'run' || mode === 'start') && command) {
    const jobId = start(name, command, deps);
    console.log(jobId);
    return mode === 'run' ? wait(name, jobId, timeout, deps) : 0;
  }
  throw new RunError('использование: remote-run run|start <стенд> -- <команда> | remote-run wait <стенд> <id>');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`remote-run: ${err.message}`);
    process.exitCode = 2;
  }
}
