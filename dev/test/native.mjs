// The real extension next to Chrome's own caret, in screenshots. Each case
// does something with real clicks and keys, then takes one picture with the
// extension on (a green caret) and one with it off (Chrome's, in red). They
// have to be at the same place. Cases with a `check` look at the page instead.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const TEXT = 'The quick brown fox jumps over the lazy dog and runs away from it all';
const field = (tag, css = '', text = TEXT, attrs = '') => ({
  input: `<input id="f" ${attrs} style="${css}" value="${text}">`,
  textarea: `<textarea id="f" ${attrs} style="height:200px;${css}">${text}</textarea>`,
  div: `<div id="f" contenteditable ${attrs} style="${css}">${text}</div>`,
}[tag]);
const at = (k) => (b) => b.evaluate(`f.focus(); f.setSelectionRange ? f.setSelectionRange(${k}, ${k}) : getSelection().collapse(f.firstChild, ${k})`);
const HEB = 'שלום עולם office waffles, abc מאוד over עולם נוסף';

const KEYS = {
  End: [35, 'moveToEndOfLine'], Home: [36, 'moveToBeginningOfLine'],
  ArrowUp: [38, 'moveUp'], ArrowDown: [40, 'moveDown'], ArrowLeft: [37, 'moveLeft'], ArrowRight: [39, 'moveRight'],
  Enter: [13, 'insertNewline'],
};

const cases = {
  // Soft wraps, by what put the caret there.
  'End, contenteditable': [field('div'), at(3), 'End'],
  'End, then Up and Up, tall lines': [field('textarea', 'line-height:3'), at(60), 'End', 'ArrowUp', 'ArrowUp'],
  'End, then Down': [field('div', 'line-height:3'), at(3), 'End', 'ArrowDown'],
  'first click, past the end of a line, textarea': [field('textarea', 'padding-right:60px'), { click: [-20, 20] }],
  'first click, past the end of a line, contenteditable': [field('div', 'padding-right:60px'), { click: [-20, 20] }],
  'Enter twice in plain text': [field('div', 'white-space:pre-wrap', 'abc', 'contenteditable="plaintext-only"'), at(3), 'Enter', 'Enter'],
  'End, right-to-left line that ends in English': [field('textarea', 'width:210px', HEB, 'dir="rtl"'), at(3), 'End'],
  'End, right-to-left contenteditable': [field('div', 'width:210px', HEB, 'dir="rtl"'), at(3), 'End'],
  // Layout the hidden copy of the field has to follow.
  'search field, centered': [field('input', 'text-align:center', 'Hello world', 'type="search"'), at(5)],
  'datalist, right-aligned, hovered': [field('input', 'text-align:right', 'Hello', 'list="l"') + '<datalist id="l"><option>a</datalist>', { click: [100, 15] }, at(5)],
  'Japanese phrases': [field('textarea', 'word-break:auto-phrase', '今日はとても良い天気ですね。明日も晴れるでしょうか。私はそう思います。', 'lang="ja"'), at(25)],
  'text-box-trim': [field('textarea', 'text-box:trim-both cap alphabetic'), at(20)],
  'html zoomed in': ['<style>html{zoom:1.25}</style>' + field('textarea'), at(40)],
  'html zoomed out': ['<style>html{zoom:.8}</style>' + field('div'), at(40)],
  'html scaled': ['<style>html{transform:scale(1.3);transform-origin:0 0}</style>' + field('input', '', 'Hello world'), at(5)],
  // Fields and pages that change under the caret.
  'readonly taken off, then typing': [field('input', '', 'Hello world', 'readonly'), at(5), { run: 'f.readOnly = false' }, { type: 'abc' }],
  'contenteditable turned on while focused': ['<div id="f" tabindex="0">Hello world</div>', { run: `f.focus(); f.contentEditable = 'true'; getSelection().collapse(f.firstChild, 5)` }, { type: 'ab' }],
  'fades in on focus': ['<style>#f{opacity:0;transition:opacity .2s}#f:focus{opacity:1}</style>' + field('input', '', 'Hello world'), at(5), { wait: 400 }],
  'the page removes the overlay and its styles': [field('input', '', 'Hello world'), at(5), { wait: 100 },
    { run: `document.querySelectorAll('html > :not(head, body)').forEach((e) => e.remove())` }],
  'document.write in an iframe': ['<iframe id="i" style="width:500px;height:200px"></iframe>',
    { run: `{ const d = i.contentDocument; d.open(); d.write('<!doctype html><style>body{font:20px Arial;caret-color:red;caret-animation:manual}</style><body contenteditable>Hello world'); d.close(); }` },
    { wait: 300 }, { run: `i.contentWindow.focus(); i.contentDocument.body.focus(); i.contentWindow.getSelection().collapse(i.contentDocument.body.firstChild, 5)` }],
  // Things a page or a printer must not notice.
  'a name the page gave the field as an anchor': {
    html: field('input', 'anchor-name:--mine;margin-left:150px', 'Hello') + '<div id="d" style="position:absolute;position-anchor:--mine;top:anchor(bottom, 0px);left:anchor(left, 0px)">menu</div>',
    steps: [at(3)],
    check: (b) => b.evaluate('Math.abs(d.getBoundingClientRect().left - f.getBoundingClientRect().left) < 1'),
  },
  'the form looks for [type=email] on Enter': {
    html: '<form id="o"><input id="f" type="email" value="a@b.co"></form>',
    steps: [{ run: `o.onsubmit = (e) => { e.preventDefault(); window.found = !!o.querySelector('[type="email"]'); }` }, { click: [40, 15] }, { wait: 60 }, 'Enter', { wait: 60 }],
    check: (b) => b.evaluate('window.found === true'),
  },
  'not on paper': {
    html: field('input', '', 'Hello world'),
    steps: [at(5), { run: '0' }, { print: true }],
    check: async (b, shot) => {
      const { green } = await shot();
      await b.send('Emulation.setEmulatedMedia', { media: '' });
      return !green;
    },
  },
};

// The tallest red and green lines in a screenshot, run in the page.
async function lines(png) {
  const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
  const g = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
  g.drawImage(bmp, 0, 0);
  const { data, width, height } = g.getImageData(0, 0, bmp.width, bmp.height);
  const find = (hit) => {
    let best = null;
    const cols = new Set();
    for (let x = 0; x < width; x++) {
      for (let y = 0, run = 0; y < height; y++) {
        const i = (y * width + x) * 4;
        run = hit(data[i], data[i + 1], data[i + 2]) ? run + 1 : 0;
        if (run >= 5) cols.add(x);
        if (run >= 5 && (!best || run > best.h)) best = { x, y: y - run + 1, h: run };
      }
    }
    if (!best) return null;
    let l = best.x;
    let r = best.x;
    while (cols.has(l - 1)) l--;
    while (cols.has(r + 1)) r++;
    return { x: (l + r) / 2, y: best.y, h: best.h };
  };
  return {
    red: find((r, g, b) => r > 150 && r - g > 75 && r - b > 75),
    green: find((r, g, b) => g > 150 && g - r > 75 && g - b > 75),
  };
}

export async function native(browser, { output, only }) {
  const { send, evaluate, navigate, extensionWorld } = browser;
  const page = (html) => `<!doctype html><html lang="en"><meta charset="utf-8"><style>body{margin:20px;background:#fff;color:#000;font:20px/1.3 Arial}
    *{caret-color:red;caret-animation:manual}#f{font:inherit;box-sizing:border-box;width:280px;padding:8px;border:1px solid #ccc;outline:0}</style><body>${html}`;
  let html = '';
  const server = createServer((req, res) => res.setHeader('Content-Type', 'text/html').end(html));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const failed = [];
  let passed = 0;
  try {
    await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 700, deviceScaleFactor: 1, mobile: false });
    for (const [name, c] of Object.entries(cases)) {
      if (only && !name.includes(only)) continue;
      const { html: body, steps, check } = Array.isArray(c) ? { html: c[0], steps: c.slice(1) } : c;
      html = page(body);
      const world = await extensionWorld(await navigate(`http://127.0.0.1:${server.address().port}/`));
      const set = (s) => world(`chrome.storage.local.set(${JSON.stringify(s)})`);
      await set({ enabled: true, blink: false, colorMode: 'custom', color: '#00ff00', width: 3, duration: 0, rainbow: false });
      await delay(40);
      const shot = async () => {
        const { data } = await send('Page.captureScreenshot', { format: 'png' });
        return { ...(await world(`(${lines})('${data}')`)), data };
      };
      for (const s of steps) {
        if (typeof s === 'function') await s(browser);
        else if (typeof s === 'string') {
          const [code, command] = KEYS[s];
          const key = { key: s, code: s, windowsVirtualKeyCode: code };
          await send('Input.dispatchKeyEvent', { type: s === 'Enter' ? 'keyDown' : 'rawKeyDown', ...key, ...(s === 'Enter' && { text: '\r' }), commands: [command] });
          await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
        } else if (s.run) await evaluate(`${s.run}; 0`);
        else if (s.wait) await delay(s.wait);
        else if (s.print) await send('Emulation.setEmulatedMedia', { media: 'print' });
        else if (s.type) for (const ch of s.type) await send('Input.insertText', { text: ch });
        else {
          const [x, y] = await evaluate(`(() => { const r = f.getBoundingClientRect(); return [${s.click[0]} < 0 ? r.right + ${s.click[0]} : r.left + ${s.click[0]}, r.top + ${s.click[1]}]; })()`);
          for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
        }
        await delay(30);
      }
      await delay(150);
      let problem = null;
      if (check) {
        if (!(await check(browser, shot))) problem = 'the page noticed';
      } else {
        const ours = await shot();
        await set({ enabled: false });
        await delay(60);
        const chromes = await shot();
        const [g, r] = [ours.green, chromes.red];
        if (ours.red) problem = 'Chrome\'s caret shows as well';
        else if (!g || !r) problem = !r ? 'no native caret in the screenshot' : 'no smooth caret';
        else if (Math.abs(g.x - r.x) > 2.5 || Math.abs(g.y - r.y) > 2.5 || Math.abs(g.h - r.h) > 3.5) problem = `at ${g.x},${g.y} h${g.h}, Chrome's at ${r.x},${r.y} h${r.h}`;
        if (problem) {
          mkdirSync(output, { recursive: true });
          const file = join(output, 'native-' + name.replace(/\W+/g, '-'));
          writeFileSync(file + '-smooth.png', Buffer.from(ours.data, 'base64'));
          writeFileSync(file + '-chrome.png', Buffer.from(chromes.data, 'base64'));
        }
      }
      if (problem) {
        failed.push(name);
        console.log('✗', name + ':', problem);
      } else {
        passed++;
        console.log('✓', name);
      }
    }
  } finally {
    server.close();
  }
  console.log(`Next to Chrome's caret: ${passed} passed, ${failed.length} failed`);
  if (failed.length) throw new Error('Native comparison failed: ' + failed.join(', '));
}
