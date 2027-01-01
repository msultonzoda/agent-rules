#!/usr/bin/env node
/**
 * Снимки и замеры экранов для аудита интерфейса (скилл ux-audit).
 *
 *   npx -y -p github:msultonzoda/agent-rules#<тег> -p playwright -p axe-core ux-collect <план.json> --out <папка вне git>
 *
 * План: { "base": "http://localhost:5173/", "storage": "state.json", "viewports": ["390x844"], "themes": ["light","dark"],
 *         "minTarget": 44, "wait": 500, "timeout": 15000,
 *         "screens": [{ "name": "s01", "path": "moderation", "steps": [{ "click": "#more" }, { "wait": ".menu" }] }] }
 * Шаги: click, wait (появилось), gone (исчезло, например индикатор загрузки), scroll — селектор Playwright; press — клавиша; fill — [селектор, текст].
 * Снимаются все сочетания экранов, размеров и тем плана; другой набор или другая роль — отдельный план и отдельная папка.
 * minTarget — норма цели нажатия, задаётся в плане для телефона и планшета и включает касание; минимум WCAG 24 px проверяет axe всегда.
 * storage — сохранённый вход Playwright (storageState); после прогона файл обновляется, чтобы продлённый сеанс не пропал.
 *   Что продукт за прогон стёр (вышел из системы, сбросил фильтр), возвращается в файл из прежнего, итог об этом предупреждает.
 *   Войти один раз: npx playwright open --save-storage=<файл> <адрес>. Это ключ от системы: лежит вне git.
 * readonly: true — запись обрывается и попадает в blocked: всё, кроме GET, HEAD и OPTIONS, и WebSocket страницы. Обязателен на боевом контуре.
 *   Чтобы запись не ушла мимо, в странице отключены SharedWorker, fetchLater, window.open и события ухода (pagehide, beforeunload и другие).
 *   Не обрывается: WebSocket внутри Worker, GET с последствиями, перенаправление 307/308 с адреса из allow — такие места найти в коде продукта до запуска.
 *   allow — точные пути на хосте base, которым запись разрешена, например продление сеанса: ["/api/v1/auth/refresh"].
 * Playwright и axe-core берутся из проекта, иначе из пакетов npx. Браузер — встроенный Chromium, не системный Chrome.
 * Итог: PNG в исходном масштабе и metrics.json; в списках total — сколько всего, items — первые 20. Коды выхода: 0 — всё снято; 1 — есть неснятые экраны; 2 — ошибка плана или запуска.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const STEPS = ['click', 'wait', 'gone', 'scroll', 'press', 'fill'];
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const MAX_NODES = 20;

export function loadTools() {
  const from = [path.join(process.cwd(), 'package.json'), fileURLToPath(import.meta.url)].map((f) => createRequire(f));
  const find = (name) => {
    for (const req of from) {
      try {
        return req.resolve(name);
      } catch {
        // нет в этом месте — ищем в следующем
      }
    }
    throw new Error(`не найден пакет ${name}: добавьте -p ${name} к npx или установите его в проекте`);
  };
  return { chromium: from[0](find('playwright')).chromium, axe: fs.readFileSync(find('axe-core'), 'utf8') };
}

export function checkPlan(plan) {
  const need = (ok, text) => {
    if (!ok) throw new Error(`план: ${text}`);
  };
  need(URL.canParse(plan.base ?? ''), 'base — полный адрес');
  need(Array.isArray(plan.screens) && plan.screens.length > 0, 'screens пуст');
  const names = new Set();
  for (const s of plan.screens) {
    need(/^[\p{L}\d_-]+$/u.test(s.name ?? ''), `имя экрана «${s.name}»: буквы, цифры, - и _`);
    need(!names.has(s.name.toLowerCase()), `имя экрана «${s.name}» повторяется`);
    names.add(s.name.toLowerCase());
    const [url, base] = [new URL(s.path ?? '', plan.base), new URL(plan.base)];
    need(url.protocol === base.protocol && url.host === base.host, `экран «${s.name}» ведёт на другой адрес: ${url.host || url.protocol}`);
    for (const step of s.steps ?? []) need(Object.keys(step).length === 1 && STEPS.includes(Object.keys(step)[0]), `шаг ${JSON.stringify(step)}: ${STEPS.join(', ')}`);
  }
  for (const v of plan.viewports ?? []) need(/^\d+x\d+$/.test(v), `размер «${v}»: ШИРИНАxВЫСОТА`);
  need(plan.minTarget === undefined || plan.minTarget > 0, 'minTarget — число пикселей больше нуля');
  need([undefined, true, false].includes(plan.readonly), 'readonly — true или false');
  need(plan.readonly || !plan.allow, 'allow работает только вместе с readonly: true');
  need((plan.allow ?? []).every((p) => /^\/[^*?]+$/.test(p)), 'allow — точные пути от корня, без * и ?');
  for (const t of plan.themes ?? []) need(['light', 'dark'].includes(t), `тема «${t}»: light или dark`);
}

/** context.route не видит запись при закрытии страницы, из SharedWorker и нового окна, поэтому эти пути закрыты в самой странице. */
async function blockWrites(context, { base, allow = [] }, blocked) {
  await context.route('**/*', (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method()) || (origin === new URL(base).origin && allow.includes(pathname))) return route.continue();
    blocked.push(`${request.method()} ${pathname}`);
    return route.abort();
  });
  await context.routeWebSocket(/.*/, (ws) => {
    blocked.push(`WebSocket ${new URL(ws.url()).pathname}`);
    return ws.close();
  });
  await context.addInitScript(() => {
    delete window.SharedWorker;
    delete window.fetchLater;
    window.open = () => null;
    for (const type of ['pagehide', 'visibilitychange', 'beforeunload', 'unload']) window.addEventListener(type, (e) => e.stopImmediatePropagation(), true);
  });
}

/** Сохраняет продлённый вход; то, что продукт стёр (вышел из системы, сбросил фильтр), возвращает из прежнего файла. */
async function saveStorage(context, file) {
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  const state = await context.storageState();
  let restored = false;
  const restore = (from, to, same) => {
    for (const item of from.filter((x) => !to.some((y) => same(x, y)))) {
      to.push(item);
      restored = true;
    }
  };
  const alive = old.cookies.filter((c) => c.expires === undefined || c.expires === -1 || c.expires * 1000 > Date.now());
  restore(alive, state.cookies, (x, y) => x.name === y.name && x.domain === y.domain && x.path === y.path);
  for (const { origin, localStorage } of old.origins) {
    let now = state.origins.find((o) => o.origin === origin);
    if (!now) state.origins.push((now = { origin, localStorage: [] }));
    restore(localStorage, now.localStorage, (x, y) => x.name === y.name);
  }
  fs.writeFileSync(file, JSON.stringify(state));
  return restored;
}

async function doStep(page, step) {
  const [[kind, arg]] = Object.entries(step);
  if (kind === 'click') await page.click(arg);
  if (kind === 'wait') await page.waitForSelector(arg);
  if (kind === 'gone') await page.waitForSelector(arg, { state: 'hidden' });
  if (kind === 'scroll') await page.locator(arg).first().scrollIntoViewIfNeeded();
  if (kind === 'press') await page.keyboard.press(arg);
  if (kind === 'fill') await page.fill(arg[0], arg[1]);
}

/** Выполняется в странице: то, чего нет в axe — прокрутка, обрезанный текст, цели нажатия больше нормы WCAG. */
function measureLayout({ minTarget, max }) {
  const list = (found, show) => ({ total: found.length, items: found.slice(0, max).map(show) });
  const css = (e) => (e.id ? `#${e.id}` : e.tagName.toLowerCase() + [...e.classList].slice(0, 2).map((c) => `.${c}`).join(''));
  const seen = (e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && e.getBoundingClientRect().width > 0;
  const all = [...document.querySelectorAll('body *')].filter(seen);
  const small = (e) => {
    const r = e.getBoundingClientRect();
    return r.width < minTarget || r.height < minTarget;
  };
  const name = (e) => (e.getAttribute('aria-label') || e.textContent).trim().slice(0, 60);
  const size = (e) => ({ target: css(e), name: name(e), width: Math.round(e.getBoundingClientRect().width), height: Math.round(e.getBoundingClientRect().height) });
  // обрезка: текст выходит за предка, который прячет лишнее; прокручиваемая ось не обрезает
  const hides = (v) => v === 'hidden' || v === 'clip';
  const clippedBy = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    const slack = parseFloat(getComputedStyle(node.parentElement).fontSize) * 0.35; // прямоугольник текста выше плотной строки
    let [x, y, detached] = [true, true, false];
    for (let e = node.parentElement; e && e !== document.body; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (detached && style.position === 'static') continue; // absolute не режется обычными предками
      const box = e.getBoundingClientRect();
      if ((hides(style.overflowX) || hides(style.overflowY)) && (box.width <= 2 || box.height <= 2)) return null; // подпись для диктора
      if (x && hides(style.overflowX)) {
        if (text.right <= box.left || text.left >= box.right) return null; // целиком за краем: закрытая шторка, слайд
        if (text.left < box.left - 1 || text.right > box.right + 1) return e;
      }
      if (y && hides(style.overflowY) && (text.top < box.top - slack || text.bottom > box.bottom + slack)) return e;
      x &&= !/auto|scroll/.test(style.overflowX);
      y &&= !/auto|scroll/.test(style.overflowY);
      if (style.position === 'fixed') return null;
      detached = style.position === 'absolute';
    }
    return null;
  };
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const cut = [];
  while (texts.nextNode()) {
    const node = texts.currentNode;
    const by = node.data.trim() && seen(node.parentElement) && clippedBy(node);
    if (by) cut.push({ target: css(by), name: node.data.trim().slice(0, 60) });
  }
  return {
    overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    clipped: { total: cut.length, items: cut.slice(0, max) },
    smallTargets: minTarget ? list(all.filter((e) => e.matches('button, a[href], input, select, textarea, [role=button], [role=tab], [role=menuitem]') && small(e)), size) : null,
  };
}

/** Вложенные углы (`code-review` §9): внутренний радиус = внешний − (рамка + отступ), но не меньше половины внешнего. */
function measureCorners(max) {
  const css = (e) => (e.id ? `#${e.id}` : e.tagName.toLowerCase() + [...e.classList].slice(0, 2).map((c) => `.${c}`).join(''));
  const SIDES = [['Left', 'Top'], ['Right', 'Top'], ['Left', 'Bottom'], ['Right', 'Bottom']];
  const clear = (color) => color === 'transparent' || /^rgba\(.*, 0\)$/.test(color);
  // плашка: заливка, рамка, картинка или скруглённая обрезка содержимого; у прозрачного блока угла не видно
  const shape = (e) => {
    const s = getComputedStyle(e);
    const box = e.getBoundingClientRect();
    if (!e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || Math.min(box.width, box.height) < 8) return null;
    const edge = parseFloat(s.borderTopWidth);
    const hides = s.overflowX !== 'visible';
    const drawn = (edge > 0 && !clear(s.borderTopColor)) || s.boxShadow !== 'none' || s.backgroundImage !== 'none' || e.matches('img, video, canvas, iframe');
    const half = Math.min(box.width, box.height) / 2;
    const radii = SIDES.map(([x, y]) => {
      const value = s[`border${y}${x}Radius`];
      return Math.min(half, value.includes('%') ? (parseFloat(value) / 100) * 2 * half : parseFloat(value));
    });
    if (!drawn && clear(s.backgroundColor) && !(hides && radii.some((v) => v > 0))) return null;
    return { box, radii, half, hides, edge, drawn, fill: s.backgroundColor };
  };
  const round = (v) => Math.round(v * 10) / 10;
  const check = (e, inner, outer) => {
    if (!inner.drawn && (clear(inner.fill) || inner.fill === outer.fill)) return null; // свой угол не виден
    for (const [i, [x, y]] of SIDES.entries()) {
      const [dx, dy] = [x, y].map((side) => (inner.box[side.toLowerCase()] - outer.box[side.toLowerCase()]) * (side === 'Right' || side === 'Bottom' ? -1 : 1));
      const [R, r, gap] = [outer.radii[i], inner.radii[i], Math.min(dx, dy)]; // gap — от края до края, то есть вместе с рамкой
      // углы не рядом, выступает наружу, свой радиус вдали, таблетка или круг, край обрезан самой подложкой
      if (!R || R >= outer.half - 0.5 || Math.abs(dx - dy) > 2 || gap < -0.5 || gap >= 2 * R || r >= inner.half - 0.5 || (outer.hides && gap < outer.edge + 1)) continue;
      const expected = Math.max(R - gap, R / 2);
      if (Math.abs(r - expected) >= 1) return { target: css(e), outer: round(R), gap: round(gap), inner: round(r), expected: round(expected) };
    }
    return null;
  };
  const shapes = new Map();
  const found = [];
  for (const e of document.querySelectorAll('body *')) {
    const inner = shape(e);
    if (!inner) continue;
    shapes.set(e, inner);
    let parent = e.parentElement;
    while (parent && !shapes.has(parent)) parent = parent.parentElement;
    const bad = parent && check(e, inner, shapes.get(parent));
    if (bad) found.push(bad);
  }
  return { total: found.length, items: found.slice(0, max) };
}

async function runAxe(page, axe) {
  // evaluate, а не тег script: боевая CSP страницы его не блокирует
  for (const frame of page.frames()) await frame.evaluate(axe).catch(() => {}); // фрейм, куда axe не попал, назовёт правило frame-tested
  const res = await page.evaluate((tags) => window.axe.run(document, { runOnly: { type: 'tag', values: tags }, rules: { 'target-size': { enabled: true }, 'frame-tested': { enabled: true } }, resultTypes: ['violations', 'incomplete'] }), TAGS);
  const note = (n) => n.any.concat(n.all, n.none).map((c) => c.message)[0] ?? '';
  const show = (v) => ({ rule: v.id, impact: v.impact, ...brief(v.nodes.map((n) => ({ target: n.target.flat().join(' '), note: note(n) }))) });
  return { violations: res.violations.map(show), notMeasured: res.incomplete.map(show) };
}

const brief = (items) => ({ total: items.length, items: items.slice(0, MAX_NODES) });

async function shoot(context, plan, screen, file, axe, blocked) {
  const page = await context.newPage();
  page.setDefaultTimeout(plan.timeout ?? 15000);
  const consoleErrors = [];
  const failedRequests = [];
  page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text().slice(0, 200)));
  page.on('pageerror', (e) => consoleErrors.push(String(e).slice(0, 200)));
  page.on('response', (r) => r.status() >= 400 && failedRequests.push(`${r.status()} ${r.url().split('?')[0]}`));
  try {
    const response = await page.goto(new URL(screen.path ?? '', plan.base).href, { waitUntil: 'load' });
    if (response?.status() >= 400) throw new Error(`страница ответила ${response.status()}`);
    for (const step of screen.steps ?? []) await doStep(page, step);
    await page.waitForTimeout(plan.wait ?? 500);
    const image = await page.screenshot({ path: file });
    const layout = await page.evaluate(measureLayout, { minTarget: plan.minTarget, max: MAX_NODES });
    const corners = await page.evaluate(measureCorners, MAX_NODES);
    return { image, url: page.url().split('?')[0], ...layout, corners, ...(await runAxe(page, axe)), consoleErrors: brief(consoleErrors), failedRequests: brief(failedRequests), blocked: plan.readonly ? brief(blocked.splice(0)) : null };
  } finally {
    await page.close();
  }
}

export async function collect(plan, out, tools) {
  checkPlan(plan);
  if (fs.existsSync(path.join(out, 'metrics.json'))) throw new Error(`в ${out} уже есть замеры: укажите новую папку`);
  fs.mkdirSync(out, { recursive: true });
  const shots = [];
  const failed = [];
  const images = new Map();
  const sameThemes = [];
  let storageRestored = false;
  const browser = await tools.chromium.launch({ headless: true });
  try {
    for (const viewport of plan.viewports ?? ['1440x900']) {
      const [width, height] = viewport.split('x').map(Number);
      for (const theme of plan.themes ?? ['light', 'dark']) {
        const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, hasTouch: Boolean(plan.minTarget), storageState: plan.storage, serviceWorkers: plan.readonly ? 'block' : 'allow' });
        const blocked = [];
        if (plan.readonly) await blockWrites(context, plan, blocked);
        for (const screen of plan.screens) {
          const file = `${screen.name}__${viewport}__${theme}.png`;
          try {
            const { image, ...shot } = await shoot(context, plan, screen, path.join(out, file), tools.axe, blocked);
            shots.push({ file, screen: screen.name, viewport, theme, ...shot });
            const key = `${screen.name} ${viewport}`;
            if (images.get(key)?.equals(image)) sameThemes.push(key);
            images.set(key, image);
          } catch (e) {
            failed.push({ file, error: String(e).split('\n')[0], blocked: brief(blocked.splice(0)) });
          }
        }
        if (plan.storage && (await saveStorage(context, plan.storage))) storageRestored = true;
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  const result = { failed, sameThemes, storageRestored, shots };
  fs.writeFileSync(path.join(out, 'metrics.json'), JSON.stringify(result, null, 1));
  return result;
}

async function main([planFile, flag, out]) {
  if (!planFile || flag !== '--out' || !out) throw new Error('запуск: ux-collect <план.json> --out <папка>');
  const { shots, failed, sameThemes, storageRestored } = await collect(JSON.parse(fs.readFileSync(planFile, 'utf8')), out, loadTools());
  console.log(`ux-collect: снято ${shots.length}, не снято ${failed.length}; замеры — ${path.join(out, 'metrics.json')}`);
  for (const f of failed) console.log(`  не снято ${f.file}: ${f.error}`);
  if (sameThemes.length) console.log(`  темы выглядят одинаково, проверьте переключение: ${sameThemes.join('; ')}`);
  if (storageRestored) console.log('  продукт стёр часть сохранённого входа, она возвращена в файл storage: проверьте, не вышел ли он из системы');
  return failed.length ? 1 : 0;
}

// realpath: npm запускает скрипт через ссылку в node_modules/.bin, а import.meta.url — настоящий путь.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(`ux-collect: ${e.message}`);
      process.exitCode = 2;
    },
  );
}
