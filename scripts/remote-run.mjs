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
 * Коды выхода: код задания; 75 — задание ещё идёт (повтори wait); 2 — ошибка запуска или результат не получен.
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
  if (!fs.existsSync(file)) throw new RunError(`нет профиля стендов ${file} (skills/remote-runner/setup.md, «Настройка»)`);
  const r = JSON.parse(fs.readFileSync(file, 'utf8'))[name];
  if (!r || !Array.isArray(r.hosts) || !r.hosts.length || !r.root || !r.start) throw new RunError(`в ${file} нет стенда «${name}» с полями hosts, root, start`);
  return r;
}

function pickHost(runner, deps) {
  const host = runner.hosts.find((h) => deps.ssh(h, 'exit') === 0);
  if (!host) throw new RunError(`стенд недоступен ни по одному из алиасов: ${runner.hosts.join(', ')}`);
  return host;
}

export const PENDING = 75; // EX_TEMPFAIL: задание ещё идёт; 124 занят у timeout
const ID = /^\d{14}-[0-9a-f]{6}$/;

// Конверт задания; команда владельца — отдельным cmd.sh, чтобы её exit, set -e и set -u не мешали уборке.
export function runScript(id, sha) {
  return [
    '#!/usr/bin/env bash',
    'JOB="$(cd "$(dirname "$0")" && pwd)"',
    `WORK="\${AGENT_JOBS_WORK:-$HOME/agent-jobs-work}/${id}"`,
    'trap \'cd / && rm -rf "$WORK"\' EXIT',
    'rm -rf "$WORK" && mkdir -p "$WORK" "$JOB/out" || exit 97',
    `git -c advice.detachedHead=false clone -q "$JOB/src.bundle" "$WORK" && cd "$WORK" && git checkout -q ${sha} || exit 97`,
    'export JOB_OUT="$JOB/out"',
    'bash "$JOB/cmd.sh"',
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
    fs.writeFileSync(path.join(job, 'run.sh'), runScript(id, sha));
    fs.writeFileSync(path.join(job, 'cmd.sh'), `${command}\n`);
    fs.writeFileSync(path.join(parent, 'queued'), '');
    const remote = `${host}:${runner.root}/jobs/${id}`;
    if (deps.scp(['-r', id, `${host}:${runner.root}/jobs/`], parent) !== 0) throw new RunError(`не скопировал задание на ${host}:${runner.root}/jobs/`);
    // Метка очереди — последней, когда задание скопировано целиком: диспетчер не возьмёт полузаписанное.
    if (deps.scp(['queued', `${remote}/queued`], parent) !== 0) throw new RunError(`задание ${id} скопировано, но не поставлено в очередь`);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
  deps.log(`задание ${id} на ${host}, коммит ${sha.slice(0, 9)}`);
  if (deps.ssh(host, runner.start) !== 0) {
    throw new RunError(`задание ${id} в очереди, но запуск диспетчера на ${host} не удался (${runner.start}); оно пойдёт при следующем start`);
  }
  return id;
}

/** Ждёт задание; возвращает код задания или PENDING. Журнал и out/ кладёт в <tmp>/remote-run/<id>/. */
export function wait(name, id, timeoutMin, deps = realDeps) {
  if (!ID.test(id)) throw new RunError(`неверный id задания: ${id}`);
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
      deps.log(`задание ${id} ещё идёт (код ${PENDING}); повтори: remote-run wait ${name} ${id}`);
      return PENDING;
    }
    deps.sleep(deps.pollMs);
  }
  const raw = fs.readFileSync(path.join(local, 'exit'), 'utf8').trim();
  if (!/^\d+$/.test(raw)) {
    deps.log(`задание ${id}: файл exit испорчен («${raw}»), результат неизвестен`);
    return 2;
  }
  const code = Number(raw);
  // Без журнала и out/ результат не доказан: успех превращается в ошибку получения.
  const fetchOk = [[`${remote}/log`, '.'], ['-r', `${remote}/out`, '.']].every((args) => deps.scp(args, local) === 0 || deps.scp(args, local) === 0);
  const logFile = path.join(local, 'log');
  if (fs.existsSync(logFile)) console.log(fs.readFileSync(logFile, 'utf8').trimEnd().split('\n').slice(-40).join('\n'));
  if (!fetchOk) {
    deps.log(`задание ${id} завершилось с кодом ${code}, но журнал или out/ не забраны с ${host}`);
    return code || 2;
  }
  deps.log(`задание ${id} завершилось с кодом ${code}; журнал и out/: ${local}`);
  return code;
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
