// Проверка ux-collect: NODE_PATH=<каталог с playwright и axe-core>/node_modules node --test scripts/ux-collect.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPlan, collect, loadTools } from './ux-collect.mjs';

const tools = (() => {
  try {
    return loadTools();
  } catch {
    return null;
  }
})();
const browser = { skip: tools ? false : 'нет playwright и axe-core: задайте NODE_PATH' };

const plan = (extra = {}) => ({ base: 'http://localhost/', screens: [{ name: 'a', path: '' }], ...extra });

test('план: повтор имени, путь в имени, тема и размер отклоняются', () => {
  assert.doesNotThrow(() => checkPlan(plan()));
  assert.throws(() => checkPlan(plan({ screens: [] })), /screens/);
  assert.throws(() => checkPlan(plan({ screens: [{ name: 'a' }, { name: 'a' }] })), /повторяется/);
  assert.throws(() => checkPlan(plan({ screens: [{ name: 'Menu' }, { name: 'menu' }] })), /повторяется/, 'на Windows и macOS это один файл');
  assert.throws(() => checkPlan(plan({ screens: [{ name: '../a' }] })), /имя экрана/);
  assert.throws(() => checkPlan(plan({ viewports: ['1440'] })), /размер/);
  assert.throws(() => checkPlan(plan({ themes: ['blue'] })), /тема/);
  assert.throws(() => checkPlan(plan({ minTarget: '44px' })), /minTarget/);
  assert.throws(() => checkPlan(plan({ readonly: 'да' })), /readonly/);
  assert.throws(() => checkPlan(plan({ readonly: true, allow: ['*'] })), /allow/);
  assert.throws(() => checkPlan(plan({ allow: ['/refresh'] })), /allow/, 'allow без readonly выглядит защитой, которой нет');
  for (const path of ['https://example.org/', '//example.org/', 'file:///state.json']) assert.throws(() => checkPlan(plan({ screens: [{ name: 'a', path }] })), /другой адрес/);
  assert.throws(() => checkPlan(plan({ screens: [{ name: 'a', steps: [{ tap: 'x' }] }] })), /шаг/);
});

async function run(files, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux-collect-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [f, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, f), `<!doctype html><html lang="ru"><title>т</title><main><h1>Т</h1>${body}</main></html>`);
  }
  const out = path.join(dir, 'out');
  const screens = Object.keys(files).map((f) => ({ name: path.parse(f).name, path: f }));
  const result = await collect({ base: pathToFileURL(dir + path.sep).href, viewports: ['800x600'], themes: ['light'], wait: 0, screens, ...extra }, out, tools);
  return { ...result, out };
}
const failing = (shot, rule, kind = 'violations') => shot[kind].filter((v) => v.rule === rule).flatMap((v) => v.items.map((n) => n.target));

test('контраст: полупрозрачный фон смешивается, крупный текст — от 24 px, над картинкой — не измерено', browser, async () => {
  const { shots } = await run({
    'a.html': `<div style="background:#000;padding:9px"><p id="glass" style="background:rgba(255,255,255,.36);color:#666">текст</p></div>
      <p id="t18" style="font-size:18px;color:#888;background:#fff">текст</p><p id="t24" style="font-size:24px;color:#888;background:#fff">текст</p>
      <div style="position:relative"><canvas width="300" height="60"></canvas><p id="map" style="position:absolute;top:0;margin:0;background:rgba(255,255,255,.4)">текст</p></div>`,
  });
  const bad = failing(shots[0], 'color-contrast');
  assert.ok(bad.includes('#glass') && bad.includes('#t18'), bad.join());
  assert.ok(!bad.includes('#t24') && !bad.includes('#map'), bad.join());
  assert.ok(failing(shots[0], 'color-contrast', 'notMeasured').includes('#map'));
});

test('имена: неподписанное поле найдено, label, aria-labelledby, alt и title значка учтены', browser, async () => {
  const { shots } = await run({
    'a.html': `<input id="none"><label>Имя <input id="ok"></label><span id="n">Удалить</span><button id="by" aria-labelledby="n"></button>
      <button id="alt"><img alt="Карта" src="data:,"></button><button id="svg"><svg role="img" width="9" height="9"><title>Слои</title></svg></button><button id="empty"></button>`,
  });
  assert.deepEqual(failing(shots[0], 'label'), ['#none']);
  assert.deepEqual(failing(shots[0], 'button-name'), ['#empty']);
});

test('непроверенный фрейм виден в notMeasured', browser, async () => {
  const { shots } = await run({ 'a.html': '<iframe title="ф" sandbox srcdoc="<input>" width="300" height="99"></iframe>' });
  assert.deepEqual(failing(shots[0], 'frame-tested', 'notMeasured'), ['iframe']);
});

test('шаги, цель нажатия, обрезка, прокрутка страницы', browser, async () => {
  const { shots } = await run(
    { 'a.html': `<button id="open" style="width:60px;height:60px" onclick="m.hidden=false">Меню</button><div id="m" hidden><button id="small" style="width:30px;height:30px">×</button></div>
      <p id="cut" style="width:40px;overflow:hidden;white-space:nowrap">Очень длинная подпись</p>
      <button id="nested" style="width:60px;height:50px;overflow:hidden;white-space:nowrap"><span>Длинная подпись внутри</span></button>
      <div id="tall" style="height:20px;overflow:hidden">один<br>два<br>три</div><span style="position:absolute;width:1px;height:1px;overflow:hidden">для диктора</span>
      <div id="scroll" style="height:20px;overflow:auto">один<br>два<br>три</div><div style="width:900px;height:1px"></div>
      <p id="load">Загрузка</p><script>setTimeout(() => load.remove(), 300)</script>` },
    { minTarget: 44, viewports: ['390x700'], screens: [{ name: 'menu', path: 'a.html', steps: [{ click: '#open' }, { wait: '#small' }, { gone: '#load' }] }] },
  );
  assert.deepEqual(shots[0].smallTargets, { total: 1, items: [{ target: '#small', name: '×', width: 30, height: 30 }] });
  assert.deepEqual(shots[0].clipped.items.map((t) => t.target), ['#cut', '#nested', '#tall', '#tall']);
  assert.equal(shots[0].clipped.items[1].name, 'Длинная подпись внутри');
  assert.ok(shots[0].overflowX > 500);
  const plain = await run({ 'a.html': '<p>т</p>' });
  assert.equal(plain.shots[0].smallTargets, null, 'не мерили — не ноль');
});

test('вложенные углы: рамка считается, верный угол, таблетка, свой радиус вдали, обрезка подложкой и невидимый угол — не ошибка', browser, async () => {
  const card = (id, style, inner) => `<div style="width:200px;height:100px;margin:9px;box-sizing:border-box;background:#ccc;border-radius:12px;${style}"><div id="${id}" style="height:100%;background:#fff;${inner}"></div></div>`;
  const { shots } = await run({
    'a.html': card('same', 'padding:4px', 'border-radius:12px')
      + card('border', 'padding:4px;border:1px solid #000', 'border-radius:8px')
      + card('ok', 'padding:4px;border:1px solid #000', 'border-radius:7px')
      + card('half', 'padding:10px', 'border-radius:6px')
      + card('pill', 'padding:4px', 'border-radius:99px')
      + card('circle', 'padding:4px', 'width:92px;border-radius:50%')
      + card('far', 'padding:24px', 'border-radius:12px')
      + card('clip', 'overflow:hidden', '')
      + card('sharp', 'padding:4px', '')
      + card('clipBorder', 'overflow:hidden;border:1px solid #000', '')
      + card('same2', 'padding:4px;background:#fff', '')
      + card('badge', '', 'position:relative;top:-4px;left:-4px;width:24px;height:24px')
      + '<div style="width:200px;padding:4px;background:#ccc;border-radius:12px"><img id="photo" alt="" src="data:," style="display:block;width:100%;height:60px;border-radius:12px"></div>'
      + '<div style="width:200px;padding:4px;background:#ccc;border-radius:12px"><div style="overflow:hidden;border-radius:8px"><div id="wrapped" style="height:60px;background:#fff"></div></div></div>'
      + '<div style="width:200px;padding:4px;background:#ccc;border-radius:12px"><div style="overflow:auto;height:60px"><div id="scrolled" style="height:60px;background:#fff;border-radius:12px"></div></div></div>',
  });
  assert.deepEqual(shots[0].corners.items, [
    { target: '#same', outer: 12, gap: 4, inner: 12, expected: 8 },
    { target: '#border', outer: 12, gap: 5, inner: 8, expected: 7 },
    { target: '#sharp', outer: 12, gap: 4, inner: 0, expected: 8 },
    { target: '#photo', outer: 12, gap: 4, inner: 12, expected: 8 },
    { target: '#scrolled', outer: 12, gap: 4, inner: 12, expected: 8 },
  ]);
});

test('длинные адреса не перезаписывают друг друга; одинаковые темы отмечены; упавший экран не роняет остальные', browser, async () => {
  const q = 'x'.repeat(80);
  const r = await run({ 'a.html': '<p>один</p>' }, {
    themes: ['light', 'dark'],
    screens: [{ name: 'один', path: `a.html?q=${q}1` }, { name: 'два', path: `a.html?q=${q}2` }, { name: 'сбой', path: 'a.html', steps: [{ click: '#нет' }] }],
    timeout: 500,
  });
  assert.equal(fs.readdirSync(r.out).filter((f) => f.endsWith('.png')).length, 4);
  assert.deepEqual(r.sameThemes.sort(), ['два 800x600', 'один 800x600']);
  assert.equal(r.failed.length, 2);
  assert.ok(fs.existsSync(path.join(r.out, 'metrics.json')));
});

test('обрезка: оси считаются отдельно, плотная строка, диктор, fixed и шторка — не обрезка', browser, async () => {
  const { shots } = await run({
    'a.html': `<div style="width:200px;overflow-x:hidden"><p id="x" style="white-space:nowrap;width:400px">Текст шире панели, которая прячет только ширину</p></div>
      <div id="left" style="width:200px;overflow:hidden"><p style="margin-left:-60px">Начало спрятано</p></div>
      <h2 style="font:24px/1 Arial;overflow:hidden;white-space:nowrap">Плотный заголовок</h2>
      <button style="overflow:hidden"><i>×</i><span style="position:absolute;width:1px;height:1px;overflow:hidden">Закрыть это окно</span></button>
      <div style="height:30px;overflow:hidden;width:90px"><p style="position:fixed;left:300px;top:300px">Окно поверх всего</p></div>
      <div style="height:30px;overflow:hidden;width:90px"><p style="position:absolute;left:300px;top:400px">Меню</p></div>
      <div style="position:relative;overflow:hidden;height:40px"><p style="position:absolute;left:-300px;width:200px">Закрытая шторка</p></div>`,
  });
  assert.deepEqual(shots[0].clipped.items.map((t) => t.name.split(' ')[0]), ['Текст', 'Начало']);
});

test('ответ 500 — экран не снят; папка с прежними замерами не перезаписывается', browser, async () => {
  const server = http.createServer((_, res) => res.writeHead(500).end('<h1>сбой</h1>')).listen(0);
  after(() => server.close());
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ux-collect-')), 'out');
  after(() => fs.rmSync(path.dirname(out), { recursive: true, force: true }));
  const p = { base: `http://localhost:${server.address().port}/`, screens: [{ name: 'a' }], viewports: ['800x600'], themes: ['light'], wait: 0 };
  const r = await collect(p, out, tools);
  assert.equal(r.shots.length, 0);
  assert.match(r.failed[0].error, /500/);
  await assert.rejects(collect(p, out, tools), /уже есть замеры/);
});

test('readonly: запись не доходит до сервера, кроме allow; вход сохраняется обратно', browser, async () => {
  const got = [];
  const html = `<!doctype html><title>т</title><button id="b">Записать</button><form method="post" action="/form"><button id="f">Форма</button></form><form method="post" action="/tab" target="_blank"><button id="t">Вкладка</button></form><script>
    localStorage.token = (localStorage.token || '') + '+';
    b.onclick = async () => { navigator.sendBeacon('/beacon', 'x'); for (const [m, u] of [['POST', '/post'], ['DELETE', '/del'], ['POST', '/refresh/x'], ['POST', '/refresh?a=1'], ['GET', '/get']]) await fetch(u, { method: m }).catch(() => {}); t.click(); f.click(); document.title = 'ok'; };
  </script>`;
  const server = http.createServer((req, res) => {
    got.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'text/html' }).end(html);
  }).listen(0);
  after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux-collect-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = `http://localhost:${server.address().port}`;
  const storage = path.join(dir, 'state.json');
  fs.writeFileSync(storage, JSON.stringify({ cookies: [], origins: [{ origin: base, localStorage: [{ name: 'token', value: 'вход' }] }] }));
  const p = { base, storage, readonly: true, allow: ['/refresh'], viewports: ['800x600'], themes: ['light'], wait: 700, screens: [{ name: 'a', steps: [{ click: '#b' }] }] };
  const { shots } = await collect(p, path.join(dir, 'out'), tools);
  assert.deepEqual(got.filter((r) => !r.startsWith('GET')), ['POST /refresh?a=1']);
  assert.ok(got.includes('GET /get'));
  assert.deepEqual(shots[0].blocked.items.sort(), ['DELETE /del', 'POST /beacon', 'POST /form', 'POST /post', 'POST /refresh/x', 'POST /tab']);
  assert.equal(JSON.parse(fs.readFileSync(storage, 'utf8')).origins[0].localStorage[0].value, 'вход+');
});

test('readonly: запись при закрытии, из SharedWorker, нового окна и WebSocket не уходит; упавший экран называет оборванное', browser, async () => {
  const got = [];
  const html = `<!doctype html><title>т</title><button id="b">Б</button><script>
    addEventListener('pagehide', () => fetch('/hide', { method: 'POST', keepalive: true }));
    document.addEventListener('visibilitychange', () => navigator.sendBeacon('/visibility', 'x'));
    try { new WebSocket('ws://' + location.host + '/ws'); } catch {}
    try { new SharedWorker('/worker.js'); } catch {}
    b.onclick = () => { fetch('/click', { method: 'POST' }).catch(() => {}); const w = window.open('about:blank'); if (w) w.fetch(location.origin + '/popup', { method: 'POST' }); };
  </script>`;
  const server = http.createServer((req, res) => {
    got.push(`${req.method} ${req.url}`);
    const js = req.url === '/worker.js';
    res.writeHead(200, { 'content-type': js ? 'text/javascript' : 'text/html' }).end(js ? "fetch('/shared', { method: 'POST' })" : html);
  });
  server.on('upgrade', (req, socket) => socket.end(got.push(`UPGRADE ${req.url}`) && ''));
  server.listen(0);
  after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux-collect-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = `http://localhost:${server.address().port}/`;
  const steps = [{ click: '#b' }];
  const run = (name, extra) => collect({ base, viewports: ['800x600'], themes: ['light'], wait: 500, timeout: 1500, screens: [{ name: 'a', steps }, { name: 'сбой', steps: [...steps, { wait: '#нет' }] }], ...extra }, path.join(dir, name), tools);
  const writes = () => got.filter((r) => !r.startsWith('GET')).sort();

  const r = await run('ro', { readonly: true });
  await new Promise((done) => setTimeout(done, 500));
  assert.deepEqual(writes(), []);
  assert.deepEqual(r.shots[0].blocked.items.sort(), ['POST /click', 'WebSocket /ws']);
  assert.deepEqual(r.failed[0].blocked.items.sort(), ['POST /click', 'WebSocket /ws']);

  await run('rw', {});
  await new Promise((done) => setTimeout(done, 500));
  for (const w of ['POST /hide', 'POST /shared', 'POST /popup', 'UPGRADE /ws']) assert.ok(writes().includes(w), `без readonly ${w} должен доходить, иначе проверка пустая: ${writes()}`);
});

test('стёртое продуктом возвращается в файл входа, продлённое сохраняется', browser, async () => {
  const server = http.createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>т</title><script>localStorage.removeItem("token"); localStorage.refresh = "new"</script>')).listen(0);
  after(() => server.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ux-collect-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = `http://localhost:${server.address().port}`;
  const storage = path.join(dir, 'state.json');
  const saved = JSON.stringify({ cookies: [], origins: [{ origin: base, localStorage: [{ name: 'token', value: 'вход' }, { name: 'refresh', value: 'старый' }] }] });
  fs.writeFileSync(storage, saved);
  const r = await collect({ base, storage, viewports: ['800x600'], themes: ['light'], wait: 0, screens: [{ name: 'a' }] }, path.join(dir, 'out'), tools);
  assert.equal(r.storageRestored, true);
  const kept = Object.fromEntries(JSON.parse(fs.readFileSync(storage, 'utf8')).origins[0].localStorage.map((i) => [i.name, i.value]));
  assert.deepEqual(kept, { token: 'вход', refresh: 'new' });
});
