#!/usr/bin/env node
/**
 * Автопроверки документации по скиллу docs-authoring. Запускается из корня проекта:
 *
 *   docs-check                    проверить; новые нарушения → код 1
 *   docs-check --update-baseline  записать текущие нарушения в базовую линию
 *   docs-check --all              показать и старые нарушения (из базовой линии)
 *
 * docs-check = npx -y -p github:msultonzoda/agent-rules#<тег> docs-check (scripts/README.md).
 *
 * Коды выхода: 0 — новых нарушений нет; 1 — есть новые нарушения; 2 — ошибка запуска.
 * Режим «храповика»: нарушения из docs/.docs-check-baseline.json не блокируют, новые блокируют.
 * Предупреждения (размер файла) и устаревшие задачи информационные и не блокируют.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const BASELINE_PATH = 'docs/.docs-check-baseline.json';
export const MAX_LINES = 600;
export const STALE_TASK_DAYS = 30;
const LARGE_OK_MARK = 'docs-check: large ok';
// Общие скиллы лежат в agent-rules рядом с этим скриптом; ссылки на них (и «скиллы `agent-rules`») не считаются битыми.
const GLOBAL_SKILLS = new Set([...fs.readdirSync(fileURLToPath(new URL('../skills', import.meta.url))), 'agent-rules']);
const SCAN_ROOT_FILES = ['AGENTS.md', 'CLAUDE.md'];
const SCAN_DIRS = ['docs', '.agents', '.claude'];

function walk(root, dir, out = []) {
  const abs = path.join(root, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'worktrees' || e.name.startsWith('.git')) continue;
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(root, rel, out);
    else if (e.name.endsWith('.md')) out.push(rel);
  }
  return out;
}

/** Строки текста без содержимого fenced-блоков (номера строк сохраняются). */
function proseLines(text) {
  let fence = false;
  return text.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      return '';
    }
    return fence ? '' : line;
  });
}

function isPlaceholder(s) {
  if (/(^|\/)dist\//.test(s)) return true;
  return /[*<>{}$|\s]|XXXX|YYYY|\.\.\./.test(s) || /^(?:path|file)\//i.test(s);
}

export function collect(root) {
  const docs = walk(root, 'docs');
  const scan = [...SCAN_ROOT_FILES.filter((f) => fs.existsSync(path.join(root, f))), ...SCAN_DIRS.flatMap((d) => walk(root, d))];
  return { docs, scan };
}

export function checkIndex(root, docs) {
  const v = [];
  const indexed = (indexFile) => {
    const p = path.join(root, indexFile);
    if (!fs.existsSync(p)) return null;
    const set = new Set();
    for (const m of fs.readFileSync(p, 'utf8').matchAll(/\]\(([^)\s]+)\)/g)) {
      const t = m[1].split('#')[0];
      if (t && !/^[a-z]+:/.test(t)) set.add(path.posix.normalize(path.posix.join(path.posix.dirname(indexFile), t)));
    }
    return set;
  };
  const main = indexed('docs/README.md');
  const adr = indexed('docs/adr/README.md');
  if (!main) return [{ rule: 'index', file: 'docs/README.md', key: 'missing', msg: 'нет индекса docs/README.md' }];
  for (const f of docs) {
    if (f.startsWith('docs/tasks/') || f === 'docs/README.md') continue;
    const inAdr = f.startsWith('docs/adr/') && f !== 'docs/adr/README.md';
    const set = inAdr ? adr : main;
    if (inAdr && !adr) continue;
    if (!set.has(f) && !(inAdr && main.has(f) && adr?.has(f))) {
      v.push({ rule: 'index', file: f, key: f, msg: `не перечислен в ${inAdr ? 'docs/adr/README.md' : 'docs/README.md'}` });
    }
  }
  // «Открывать, когда» не пустое
  const lines = fs.readFileSync(path.join(root, 'docs/README.md'), 'utf8').split('\n');
  let whenTable = false;
  lines.forEach((line, i) => {
    if (!line.startsWith('|')) {
      whenTable = false;
      return;
    }
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (/^открывать, когда$/i.test(cells[cells.length - 1] || '')) whenTable = true;
    else if (whenTable && !/^[-:\s|]+$/.test(line) && cells.length && !cells[cells.length - 1]) {
      v.push({ rule: 'index-when', file: 'docs/README.md', line: i + 1, key: cells[0], msg: `пустое «Открывать, когда»: ${cells[0].slice(0, 60)}` });
    }
  });
  return v;
}

const ignored = (root, p) => spawnSync('git', ['check-ignore', '-q', '--no-index', p], { cwd: root }).status === 0;

export function checkLinks(root, scan) {
  const v = [];
  // Путь в обратных кавычках проверяется, если начинается с каталога, который есть в корне проекта.
  const codeRoots = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.git'))
    .map((e) => `${e.name}/`);
  for (const f of scan) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    proseLines(text).forEach((line, i) => {
      for (const m of line.matchAll(/\]\(([^)\s]+)\)/g)) {
        const t = m[1].split('#')[0].replace(/:\d+(?:-\d+)?$/, '');
        if (!t || /^[a-z][a-z0-9+.-]*:/i.test(t) || isPlaceholder(t)) continue;
        let name = t;
        try { name = decodeURIComponent(t); } catch { /* «100%.md» — не URI-кодировка, проверяем как есть */ }
        const target = path.join(root, path.posix.dirname(f), name);
        if (!fs.existsSync(target)) v.push({ rule: 'link', file: f, line: i + 1, key: t, msg: `битая ссылка: ${t}` });
      }
      for (const m of line.matchAll(/`([^`\s]+)`/g)) {
        const raw = m[1].replace(/:\d+(?:-\d+)?$/, '');
        if (!codeRoots.some((r) => raw.startsWith(r)) || isPlaceholder(raw) || !/\.[a-z0-9]+$/i.test(raw)) continue;
        const near = [root, path.join(root, path.dirname(f)), path.join(root, 'docs')];
        // Файл из .gitignore (например, .env) в репозитории и не должен лежать.
        if (!near.some((b) => fs.existsSync(path.join(b, raw))) && !ignored(root, raw)) v.push({ rule: 'code-path', file: f, line: i + 1, key: raw, msg: `нет файла: ${raw}` });
      }
      for (const m of line.matchAll(/скилл[а-яё]*\W{1,4}\[?`([a-z0-9-]+)`/gi)) {
        const n = m[1];
        if (!GLOBAL_SKILLS.has(n) && !fs.existsSync(path.join(root, '.agents/skills', n)) && !fs.existsSync(path.join(root, '.claude/skills', n))) {
          v.push({ rule: 'skill-ref', file: f, line: i + 1, key: n, msg: `нет скилла: ${n}` });
        }
      }
    });
  }
  return v;
}

export function checkHeaders(root, docs) {
  const v = [];
  for (const f of docs) {
    const head = fs.readFileSync(path.join(root, f), 'utf8').split('\n').slice(0, 15).join('\n');
    const ok = f.startsWith('docs/adr/') && f !== 'docs/adr/README.md'
      ? /статус|status/i.test(head)
      : /\*\*Тип:\*\*/.test(head) && /\*\*Статус:\*\*/.test(head);
    if (!ok) v.push({ rule: 'header', file: f, key: f, line: 1, msg: 'нет шапки «Тип» и «Статус»' });
  }
  return v;
}

export function checkSize(root, docs) {
  const w = [];
  for (const f of docs) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    const n = text.split('\n').length;
    if (n > MAX_LINES && !text.includes(LARGE_OK_MARK)) w.push(`${f}: ${n} строк — разбить или объяснить (<!-- ${LARGE_OK_MARK}: причина -->)`);
  }
  return w;
}

export function staleTasks(root, docs, now = Date.now()) {
  const out = [];
  for (const f of docs.filter((d) => d.startsWith('docs/tasks/'))) {
    const r = spawnSync('git', ['log', '-1', '--format=%ct', '--', f], { cwd: root, encoding: 'utf8' });
    const ts = r.status === 0 && r.stdout.trim() ? Number(r.stdout.trim()) * 1000 : fs.statSync(path.join(root, f)).mtimeMs;
    const days = Math.floor((now - ts) / 86400000);
    if (days > STALE_TASK_DAYS) out.push(`${f}: ${days} дн. без изменений`);
  }
  return out;
}

export function runChecks(root) {
  const { docs, scan } = collect(root);
  const violations = [...checkIndex(root, docs), ...checkLinks(root, scan), ...checkHeaders(root, docs)];
  return { violations, warnings: checkSize(root, docs), stale: staleTasks(root, docs), docCount: docs.length };
}

export const keyOf = (x) => `${x.rule}|${x.file}|${x.key}`;

function main(argv) {
  const root = process.cwd();
  const update = argv.includes('--update-baseline');
  const all = argv.includes('--all');
  const basePath = path.join(root, BASELINE_PATH);
  const { violations, warnings, stale, docCount } = runChecks(root);
  if (update) {
    const keys = [...new Set(violations.map(keyOf))].sort();
    fs.mkdirSync(path.dirname(basePath), { recursive: true });
    fs.writeFileSync(basePath, `${JSON.stringify({ violations: keys }, null, 2)}\n`);
    console.log(`docs-check: базовая линия записана, ${keys.length} нарушений`);
    return 0;
  }
  const base = new Set(fs.existsSync(basePath) ? JSON.parse(fs.readFileSync(basePath, 'utf8')).violations : []);
  const fresh = violations.filter((x) => !base.has(keyOf(x)));
  const seen = new Set(violations.map(keyOf));
  const fixed = [...base].filter((k) => !seen.has(k));
  const byRule = {};
  for (const x of violations) byRule[x.rule] = (byRule[x.rule] || 0) + 1;
  console.log(`docs-check: ${docCount} документов, нарушений ${violations.length} (базовая линия ${base.size}, новых ${fresh.length})`);
  console.log(`  по правилам: ${Object.entries(byRule).map(([k, n]) => `${k}=${n}`).join(' ') || '—'}`);
  const show = all ? violations : fresh;
  for (const x of show.slice(0, 40)) console.log(`  ${x.file}${x.line ? `:${x.line}` : ''}  [${x.rule}] ${x.msg}`);
  if (show.length > 40) console.log(`  … ещё ${show.length - 40}`);
  if (fixed.length) console.log(`  исправлено ${fixed.length} из базовой линии — сожмите: docs-check --update-baseline`);
  for (const w of warnings) console.log(`  предупреждение: ${w}`);
  if (stale.length) console.log(`  задачи старше ${STALE_TASK_DAYS} дней (кандидаты на удаление):\n    ${stale.join('\n    ')}`);
  return fresh.length ? 1 : 0;
}

// realpath: npm запускает скрипт через ссылку в node_modules/.bin, а import.meta.url — настоящий путь.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`docs-check: ошибка запуска: ${err.message}`);
    process.exitCode = 2;
  }
}
