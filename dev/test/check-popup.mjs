// Checks the popup in every language it's translated into.
//
//   node dev/test/check-popup.mjs                  static checks, then every locale in the browser
//   node dev/test/check-popup.mjs --static         static checks only (no browser)
//   node dev/test/check-popup.mjs --locales ja,ar  just those locales in the browser
//   node dev/test/check-popup.mjs --shots <dir>    also save screenshots of each state
//
// Static: every locale has every message en has and nothing else, with the
// same placeholders; the popup's markup has no text or label without a
// message, and its English is en's; ui.js sets no English of its own; the
// store titles, summaries and descriptions keep to the store's limits and
// name the settings the way the popup does.
//
// Browser: the real extension, loaded unpacked, in a browser running in each
// language (Chromium takes its language from the system: -AppleLanguages on a
// Mac, --lang elsewhere, so this opens a window for each). For each state of
// the popup (both tabs, each easing choice, the easing menu open, the rainbow on, a long
// site name, local files) it checks that every text is translated, sits on
// one line inside its box and the popup's 300px, that nothing in a row
// overlaps, and, right to left, that the tab pill, slider fills, switches and
// menu are mirrored. It clicks a slider and a switch and types in the test
// field to check they still work, and reports how long the popup took to
// draw and to finish warming up (dev/README.md, "Keeping the settings UI
// quick the first time").
//
// CHROME=<browser executable> picks the browser (Brave on the Air).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// EXTENSION=<folder> checks another build of the extension (an older release,
// say) against this checkout's translations, which say what it should show.
const root = resolve(import.meta.dirname, '../..');
const extension = realpathSync(process.env.EXTENSION || join(root, 'extension'));
const RTL = ['ar', 'he', 'fa'];

const localesDir = join(root, 'extension/_locales');
const locales = readdirSync(localesDir).sort();
const messages = Object.fromEntries(locales.map((code) =>
  [code, JSON.parse(readFileSync(join(localesDir, code, 'messages.json'), 'utf8'))]));
const en = messages.en;
const text = (code, key) => messages[code][key]?.message ?? '';
const placeholders = (s) => [...s.matchAll(/\$([A-Za-z0-9_@]+)\$/g)].map((m) => m[1]).sort();

// ---------- static ----------

function staticChecks() {
  const failures = [];
  const fail = (s) => failures.push(s);
  const keys = Object.keys(en);

  for (const code of locales) {
    const m = messages[code];
    for (const key of keys) {
      if (!m[key]) { fail(`${code}: no "${key}"`); continue; }
      const msg = m[key].message;
      if (typeof msg !== 'string' || !msg.trim()) fail(`${code}.${key}: empty`);
      if (msg !== msg.trim()) fail(`${code}.${key}: spaces at an end`);
      if (placeholders(msg).join() !== placeholders(en[key].message).join()) fail(`${code}.${key}: placeholders differ from en`);
      for (const name of placeholders(msg)) {
        if (!m[key].placeholders?.[name.toLowerCase()]) fail(`${code}.${key}: $${name}$ isn't defined`);
      }
    }
    for (const key of Object.keys(m)) if (!en[key]) fail(`${code}: "${key}" isn't in en`);
    if (!m.dir || m.dir.message !== (RTL.includes(code) ? 'rtl' : 'ltr')) fail(`${code}: dir should be ${RTL.includes(code) ? 'rtl' : 'ltr'}`);
    if (!m.lang || m.lang.message.replace('-', '_') !== code) fail(`${code}: lang is ${m.lang?.message}`);
    if ([...m.appName.message].length > 75) fail(`${code}: appName is over 75 characters`);
    if ([...m.appDesc.message].length > 132) fail(`${code}: appDesc is over 132 characters`);
  }

  // The markup: every text and label comes from a message, and its English
  // (what the injected build shows) is en's.
  const html = readFileSync(join(extension, 'popup.html'), 'utf8');
  const ui = html.slice(html.indexOf('<!-- ui'), html.indexOf('<!-- /ui -->')).replace(/<!--[\s\S]*?-->/g, '');
  const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  const usedKeys = new Set();
  for (const [tag] of ui.matchAll(/<[a-zA-Z][^>]*>/g)) {
    for (const attr of ['title', 'aria-label', 'placeholder']) {
      const value = tag.match(new RegExp(`\\s${attr}="([^"]*)"`))?.[1];
      if (value === undefined || value === '') continue;
      const key = tag.match(new RegExp(`\\sdata-i18n-${attr}="([^"]*)"`))?.[1];
      if (!key) fail(`popup.html: ${attr}="${value}" has no data-i18n-${attr}`);
      else if (!en[key]) fail(`popup.html: no message "${key}"`);
      else if (en[key].message !== decode(value)) fail(`popup.html: ${attr}="${value}" isn't en's "${en[key].message}"`);
      if (key) usedKeys.add(key);
    }
  }
  // Text: each run between tags must belong to an element with data-i18n,
  // apart from the brand and the site row (filled in by ui.js).
  const textRuns = [...ui.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>([^<]*[^<\s][^<]*)</g)];
  for (const [, tag, attrs, raw] of textRuns) {
    const value = decode(raw.trim());
    if (tag === 'h1' && value === 'Smooth Caret') continue;
    if (/id="site_label"/.test(attrs)) {
      if (`${value} $SITE$` !== text('en', 'siteOn')) fail(`popup.html: site row says "${value}", en.siteOn is "${text('en', 'siteOn')}"`);
      continue;
    }
    const key = attrs.match(/\sdata-i18n="([^"]*)"/)?.[1];
    if (!key) fail(`popup.html: <${tag}> "${value}" has no data-i18n`);
    else if (!en[key]) fail(`popup.html: no message "${key}"`);
    else if (en[key].message !== value) fail(`popup.html: "${value}" isn't en's "${en[key].message}"`);
    if (key) usedKeys.add(key);
  }
  for (const key of ['siteOn', 'localFilesOn', 'localFiles', 'lang', 'dir']) usedKeys.add(key);
  for (const key of keys) {
    if (!['appName', 'appDesc'].includes(key) && !usedKeys.has(key)) fail(`en.${key} isn't used by the popup`);
  }

  // ui.js: anything it shows goes through msg(), with en's text as fallback.
  const js = readFileSync(join(extension, 'ui.js'), 'utf8');
  for (const m of js.matchAll(/(?:textContent|title|placeholder|ariaLabel)\s*=\s*(['"`])([^'"`]*[A-Za-z][^'"`]*)\1/g)) {
    fail(`ui.js sets "${m[2]}" without msg()`);
  }
  for (const m of js.matchAll(/setAttribute\('(?:title|aria-label|placeholder|alt)',\s*(['"`])/g)) fail(`ui.js: ${m[0]} without msg()`);
  for (const [, key, fallback] of js.matchAll(/msg\('(\w+)'[^)]*\)\s*\|\|\s*'([^']*)'/g)) {
    if (en[key]?.message !== fallback) fail(`ui.js: fallback for ${key} is "${fallback}", en has "${en[key]?.message}"`);
  }
  if (!js.includes('`On ${SLOT}`') || text('en', 'siteOn') !== 'On $SITE$') fail('ui.js: the site row\'s fallback isn\'t en.siteOn');

  // The store copy: each description names the settings as the popup does,
  // and keeps its word for "cursor" to 3 times (the store's keyword-spam rule).
  const CURSOR = {
    en: 'cursor', es: 'cursor', pt_BR: 'cursor', fr: 'curseur', de: 'cursor', it: 'cursore', ru: 'курсор',
    pl: 'kursor', tr: 'imleç', ja: 'カーソル', ko: '커서', zh_CN: '光标', id: 'kursor', vi: 'con trỏ',
    ar: 'مؤشر', he: 'סמן', fa: 'نشانگر', zh_TW: '游標', uk: 'курсор', pt_PT: 'cursor',
  };
  const SETTINGS = ['glide', 'easing', 'easeOut', 'easeInOut', 'spring', 'linear', 'width', 'blink', 'matchText', 'rainbow'];
  for (const code of locales) {
    const file = join(root, 'dev/store/descriptions', `${code}.txt`);
    if (!existsSync(file)) { fail(`no dev/store/descriptions/${code}.txt`); continue; }
    const desc = readFileSync(file, 'utf8').toLocaleLowerCase(code.replace('_', '-'));
    if (!CURSOR[code]) fail(`${code}: add its word for "cursor" to check-popup.mjs`);
    const count = desc.split(CURSOR[code]).length - 1;
    if (count > 3) fail(`${code}.txt: "${CURSOR[code]}" ${count} times, at most 3`);
    for (const key of SETTINGS) {
      if (!text(code, key) || !desc.includes(text(code, key).toLocaleLowerCase(code.replace('_', '-')))) fail(`${code}.txt doesn't say "${text(code, key)}" (${key})`);
    }
  }
  return failures;
}

// ---------- browser ----------

const executable = process.env.CHROME || [
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
].find(existsSync) || 'chromium';

// An unpacked extension's ID comes from its path.
function extensionId(path) {
  const bytes = process.platform === 'win32' ? Buffer.from(path, 'utf16le') : Buffer.from(path);
  return [...createHash('sha256').update(bytes).digest('hex').slice(0, 32)]
    .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

async function withBrowser(locale, run) {
  const profile = mkdtempSync(join(tmpdir(), 'smooth-caret-popup-'));
  const lang = locale.replace('_', '-');
  const args = [
    '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--load-extension=${extension}`, '--window-position=40,40', '--window-size=700,1000',
    ...(process.platform === 'darwin' ? ['-AppleLanguages', `(${lang})`] : [`--lang=${lang}`]),
    'about:blank',
  ];
  const browser = spawn(executable, args, { stdio: 'ignore' });
  let error;
  browser.once('error', (e) => { error = e; });
  const closed = new Promise((r) => browser.once('close', r));
  let ws;
  try {
    const file = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 150 && !existsSync(file) && !error && browser.exitCode === null; i++) await delay(100);
    if (!existsSync(file)) throw new Error(`Cannot start ${executable}. Set CHROME. ${error || ''}`);
    const port = readFileSync(file, 'utf8').split('\n')[0];
    let page;
    for (let i = 0; i < 50 && !page; i++) {
      page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page');
      if (!page) await delay(100);
    }
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('DevTools connection failed')); });
    let id = 0;
    const pending = new Map();
    let loaded = false;
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Page.loadEventFired') loaded = true;
      pending.get(msg.id)?.(msg);
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const key = ++id;
      const timer = setTimeout(() => rej(new Error(`${method}: timed out`)), 30000);
      pending.set(key, (msg) => {
        clearTimeout(timer);
        pending.delete(key);
        if (msg.error) rej(new Error(`${method}: ${msg.error.message}`));
        else res(msg.result);
      });
      ws.send(JSON.stringify({ id: key, method, params }));
    });
    const evaluate = async (expression) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    };
    const navigate = async (url) => {
      loaded = false;
      const { errorText } = await send('Page.navigate', { url });
      if (errorText) throw new Error(`${url}: ${errorText}`);
      for (let i = 0; i < 200 && !loaded; i++) await delay(25);
      if (!loaded) throw new Error(`${url} didn't load`);
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    // Chrome sizes the popup to its 300px body; the page is that wide too.
    await send('Emulation.setDeviceMetricsOverride', { width: 300, height: 900, deviceScaleFactor: 2, mobile: false });
    return await run({ send, evaluate, navigate });
  } finally {
    ws?.close();
    const timer = setTimeout(() => browser.kill('SIGKILL'), 3000);
    browser.kill();
    await closed;
    clearTimeout(timer);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// Runs in the popup. Returns what's wrong with the layout as it is now.
function inspect() {
  const ui = document.querySelector('.ui');
  const problems = [];
  const name = (el) => el.dataset?.i18n || (el.id ? `#${el.id}` : `.${String(el.className.baseVal ?? el.className).split(' ')[0] || el.tagName}`);
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity < 0.05 || e.inert) return false;
      if (e === ui) break;
    }
    return true;
  };
  const textRect = (el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range;
  };
  // The nearest box that clips el's content.
  const clipOf = (el) => {
    for (let e = el.parentElement; e && e !== ui; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.overflowX !== 'visible') return e;
    }
    return ui;
  };
  const inside = (a, b, slack = 0.5) => a.left >= b.left - slack && a.right <= b.right + slack && a.top >= b.top - slack && a.bottom <= b.bottom + slack;
  const uiRect = ui.getBoundingClientRect();
  const pad = parseFloat(getComputedStyle(ui).paddingLeft);
  const content = { left: uiRect.left + pad, right: uiRect.right - pad, top: uiRect.top, bottom: uiRect.bottom };

  const texts = [...ui.querySelectorAll('[data-i18n], .active_choice, #site_label')].filter(shown);
  for (const el of texts) {
    if (el.matches('.gpu_warmup *')) continue;
    const range = textRect(el);
    // Rects on one line overlap vertically, even in different fonts.
    let lines = 0;
    let bottom = -Infinity;
    for (const q of [...range.getClientRects()].filter((q) => q.width > 0.5).sort((x, y) => x.top - y.top)) {
      if (q.top >= bottom - 2) lines++;
      bottom = Math.max(bottom, q.bottom);
    }
    if (lines > 1) problems.push(`${name(el)} "${el.textContent}" wraps onto ${lines} lines`);
    const r = range.getBoundingClientRect();
    if (el.id === 'site_label') {
      // The site's name may be cut short; the words around it may not.
      for (const node of el.childNodes) {
        if (node.nodeType !== 3 || !node.data.trim()) continue;
        const nr = document.createRange();
        nr.selectNodeContents(node);
        if (!inside(nr.getBoundingClientRect(), el.getBoundingClientRect())) problems.push(`"${node.data}" in the site row is cut off`);
      }
      continue;
    }
    if (!inside(r, clipOf(el).getBoundingClientRect())) problems.push(`${name(el)} "${el.textContent}" is cut off by ${name(clipOf(el))}`);
    if (!inside(r, content, 1)) problems.push(`${name(el)} "${el.textContent}" runs past the popup's padding`);
    const s = getComputedStyle(el);
    if (s.display !== 'inline' && el.scrollWidth > el.clientWidth + 1) problems.push(`${name(el)} "${el.textContent}" overflows its box (${el.scrollWidth} > ${el.clientWidth})`);
  }

  // The test field's placeholder fits its first line.
  const field = ui.querySelector('#try');
  if (shown(field)) {
    const s = getComputedStyle(field);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const room = field.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight);
    const need = ctx.measureText(field.placeholder).width;
    if (need > room) problems.push(`the placeholder "${field.placeholder}" needs ${Math.ceil(need)}px of ${room}px`);
  }

  // The rainbow speed slider is 96px, and narrower only when its row is full.
  const mini = ui.querySelector('.slider_block.mini');
  if (shown(mini)) {
    const w = mini.getBoundingClientRect().width;
    const label = ui.querySelector('.rainbow_label').getBoundingClientRect();
    const controls = ui.querySelector('.rainbow_controls').getBoundingClientRect();
    const spare = (ui.dir === 'rtl' ? label.left - controls.right : controls.left - label.right) - 10;
    if (w < 95.5 && spare > 1) problems.push(`the speed slider is ${w}px with ${spare}px to spare`);
    if (w < 71.5) problems.push(`the speed slider is only ${w}px`);
  }

  // Nothing in a row overlaps anything else in it.
  for (const box of ui.querySelectorAll('header, .tabs, .row, .swatch_hex, .rainbow_controls, .speed, .switch_container, .value')) {
    if (!shown(box)) continue;
    const kids = [...box.children].filter((k) => shown(k) && getComputedStyle(k).position !== 'absolute');
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i].getBoundingClientRect();
        const b = kids[j].getBoundingClientRect();
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (w > 0.5 && h > 0.5) problems.push(`${name(kids[i])} and ${name(kids[j])} overlap in ${name(box)}`);
      }
    }
    if (!inside(box.getBoundingClientRect(), content, 1) && !box.matches('.tabs')) problems.push(`${name(box)} runs past the popup's padding`);
  }
  if (document.documentElement.scrollWidth > 300) problems.push(`the page is ${document.documentElement.scrollWidth}px wide, which widens the popup`);

  // Mirrored right to left: the pill under the chosen tab, slider fills from
  // the start, switches on toward the end, the menu under its button.
  const rtl = ui.dir === 'rtl';
  const pill = ui.querySelector('.tab_pill').getBoundingClientRect();
  const chosen = ui.querySelector('.tab[aria-selected="true"]').getBoundingClientRect();
  if (Math.abs((pill.left + pill.right) / 2 - (chosen.left + chosen.right) / 2) > 2) problems.push('the tab pill isn\'t under the chosen tab');
  for (const outer of ui.querySelectorAll('.slider_outer')) {
    if (!shown(outer)) continue;
    const o = outer.getBoundingClientRect();
    const f = outer.querySelector('.slider_inner').getBoundingClientRect();
    const gap = rtl ? o.right - f.right : f.left - o.left;
    if (Math.abs(gap - 2) > 1) problems.push(`a slider fill doesn't start at the ${rtl ? 'right' : 'left'}`);
  }
  for (const input of ui.querySelectorAll('.switch_container input')) {
    const svg = input.nextElementSibling;
    if (!shown(svg)) continue;
    const s = svg.getBoundingClientRect();
    const k = svg.querySelector('.switch_knob').getBoundingClientRect();
    const toEnd = rtl ? (k.left + k.right) / 2 < (s.left + s.right) / 2 : (k.left + k.right) / 2 > (s.left + s.right) / 2;
    if (toEnd !== input.checked) problems.push(`switch #${input.id} is ${input.checked ? 'on' : 'off'} but its knob is on the other side`);
  }
  const drop = ui.querySelector('.drop_down');
  if (drop.dataset.open === 'true') {
    const b = drop.querySelector('.drop_down_main').getBoundingClientRect();
    const m = drop.querySelector('.drop_down_menu').getBoundingClientRect();
    if (Math.abs(b.left - m.left) > 1 || Math.abs(b.right - m.right) > 1) problems.push('the easing menu isn\'t under its button');
  }
  return problems;
}

// Every text and label in the popup, as shown.
function shownText() {
  const ui = document.querySelector('.ui');
  const out = {};
  for (const el of ui.querySelectorAll('[data-i18n]')) out[el.dataset.i18n] = el.textContent;
  for (const attr of ['title', 'aria-label', 'placeholder']) {
    for (const el of ui.querySelectorAll(`[data-i18n-${attr}]`)) out[el.getAttribute(`data-i18n-${attr}`)] = el.getAttribute(attr);
  }
  // And every text and label at all, whatever the markup calls it.
  const all = [];
  const walk = document.createTreeWalker(ui, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) if (walk.currentNode.data.trim()) all.push(walk.currentNode.data.trim());
  for (const el of ui.querySelectorAll('[title], [aria-label], [placeholder], [alt]')) {
    for (const attr of ['title', 'aria-label', 'placeholder', 'alt']) if (el.getAttribute(attr)) all.push(el.getAttribute(attr));
  }
  return { out, all, lang: ui.lang, dir: ui.dir, ui: chrome.i18n.getUILanguage() };
}

async function checkLocale(locale, shots) {
  return withBrowser(locale, async ({ send, evaluate, navigate }) => {
    const failures = [];
    const fail = (s) => failures.push(`${locale}: ${s}`);
    const t0 = Date.now();
    await navigate(`chrome-extension://${extensionId(extension)}/popup.html`);
    // How soon it drew, and when the first-time GPU warm-up let go.
    const timing = await evaluate(`new Promise((done) => {
      const tick = () => document.querySelector('.ui.opening') ? requestAnimationFrame(tick) : done({
        paint: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? -1),
        warm: Math.round(performance.now()),
      });
      tick();
    })`);
    const loadMs = Date.now() - t0;
    // First tab switch and first easing menu: the longest frame in each.
    const frames = await evaluate(`(async () => {
      const longest = async (act) => {
        let last = performance.now(), worst = 0, run = true;
        const tick = (now) => { worst = Math.max(worst, now - last); last = now; if (run) requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        act();
        await new Promise((r) => setTimeout(r, 700));
        run = false;
        return Math.round(worst);
      };
      const tab = await longest(() => document.querySelector('.tab[data-tab="color"]').click());
      const back = await longest(() => document.querySelector('.tab[data-tab="motion"]').click());
      const menu = await longest(() => document.querySelector('.drop_down_main').click());
      document.querySelector('.drop_down_main').click();
      await new Promise((r) => setTimeout(r, 400));
      return { tab, back, menu };
    })()`);

    const lang = locale.replace('_', '-');
    const { out, all, ...about } = await evaluate(`(${shownText})()`);
    if (!about.ui.toLowerCase().startsWith(lang.toLowerCase().split('-')[0])) {
      throw new Error(`${locale}: the browser is in ${about.ui}. It needs to start in ${lang} (-AppleLanguages on a Mac, --lang elsewhere).`);
    }
    if (about.lang !== text(locale, 'lang')) fail(`lang is ${about.lang}`);
    if (about.dir !== text(locale, 'dir')) fail(`dir is ${about.dir}`);
    for (const [key, value] of Object.entries(out)) {
      if (value !== text(locale, key)) fail(`${key} shows "${value}", not "${text(locale, key)}"`);
    }
    // No English left where the language has its own words.
    for (const key of Object.keys(en)) {
      const english = text('en', key);
      if (english !== text(locale, key) && !/^(ms|px)$/.test(english) && all.includes(english)) fail(`"${english}" is still in English`);
    }

    const states = [
      ['motion', `popup.setSite('example.com')`],
      // Each easing in the button, not only the one chosen by default.
      ...['ease-in-out', 'spring', 'linear', 'ease-out'].map((option) =>
        [`easing-${option}`, `document.querySelector('[data-option="${option}"]').click()`]),
      ['easing-open', `document.querySelector('.drop_down_main').click()`],
      ['long-site', `document.querySelector('.drop_down_main').click(); popup.setSite('www.a-rather-long-subdomain.example-company-name.com')`],
      ['local-files', `popup.setSite('')`],
      ['color', `popup.setSite('example.com'); document.querySelector('.tab[data-tab="color"]').click()`],
      ['color-rainbow', `document.querySelector('#rainbow').click()`],
    ];
    if (shots) mkdirSync(shots, { recursive: true });
    for (const [state, action] of states) {
      await evaluate(action);
      await delay(900);
      const siteRow = (await evaluate(`document.querySelector("#site_label")?.textContent`)) ?? "";
      if (state === 'local-files' && !siteRow.includes(text(locale, 'localFiles'))) fail(`local files row says "${siteRow}"`);
      if (state === 'motion' && siteRow !== text(locale, 'siteOn').replace('$SITE$', 'example.com')) fail(`site row says "${siteRow}"`);
      for (const p of await evaluate(`(${inspect})()`)) fail(`${state}: ${p}`);
      if (shots) {
        const clip = await evaluate(`(() => { const r = document.querySelector('.ui').getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: Math.max(r.height, document.querySelector('.drop_down_menu').getBoundingClientRect().bottom - r.top + 8), scale: 1 }; })()`);
        const { data } = await send('Page.captureScreenshot', { format: 'png', clip });
        writeFileSync(join(shots, `${locale}-${state}.png`), Buffer.from(data, 'base64'));
      }
    }

    // Controls still work: a click near the far end of the glide slider (the
    // left end, right to left) sets a long glide, a click on Blink flips it,
    // and typing in the test field works, in the language's direction.
    await evaluate(`document.querySelector('.tab[data-tab="motion"]').click()`);
    await delay(700);
    const box = await evaluate(`(() => { const r = document.querySelector('#duration .slider_outer').getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()`);
    const rtl = text(locale, 'dir') === 'rtl';
    const click = async (x, y) => {
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    };
    await click(box[0] + box[2] * (rtl ? 0.08 : 0.92), box[1] + box[3] / 2);
    await delay(300);
    const glide = await evaluate(`+document.querySelector('#duration input[type=range]').value`);
    if (glide < 800) fail(`clicking the glide slider's ${rtl ? 'left' : 'right'} end set ${glide}ms`);
    const blinkBefore = await evaluate(`document.querySelector('#blink').checked`);
    const sw = await evaluate(`(() => { const r = document.querySelector('#blink').closest('label').querySelector('svg').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
    await click(...sw);
    await delay(300);
    if (await evaluate(`document.querySelector('#blink').checked`) === blinkBefore) fail('clicking Blink didn\'t flip it');
    await evaluate(`document.querySelector('#try').focus()`);
    await send('Input.insertText', { text: text(locale, 'glide') });
    const typed = await evaluate(`[document.querySelector('#try').value, getComputedStyle(document.querySelector('#try')).direction]`);
    if (typed[0] !== text(locale, 'glide')) fail(`typing in the test field gave "${typed[0]}"`);
    if (typed[1] !== text(locale, 'dir')) fail(`the test field is ${typed[1]}`);

    return { failures, timing: { ...timing, load: loadMs, ...frames } };
  });
}

// ---------- run ----------

const argv = process.argv.slice(2);
const opt = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const failures = staticChecks();
console.log(failures.length ? `✗ static: ${failures.length} problems` : `✓ static: ${locales.length} locales, markup, ui.js, store copy`);
if (!argv.includes('--static')) {
  const only = opt('--locales')?.split(',') ?? locales;
  const shots = opt('--shots') && resolve(opt('--shots'));
  for (const locale of only) {
    assert(messages[locale], `no locale ${locale}`);
    const result = await checkLocale(locale, shots);
    failures.push(...result.failures);
    const t = result.timing;
    console.log(`${result.failures.length ? '✗' : '✓'} ${locale}: drawn at ${t.paint}ms, warm at ${t.warm}ms; longest frame: tab ${t.tab}ms, menu ${t.menu}ms`);
  }
  if (shots) console.log(`Screenshots in ${shots}`);
}
for (const f of failures) console.error('  ' + f);
if (failures.length) process.exitCode = 1;
