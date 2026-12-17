// Checks the caret in right-to-left and mixed-direction text against Chrome's
// own. For every caret position in every field on dev/test/rtl.html, it turns
// Chrome's caret red, takes a screenshot of the field, finds the red line and
// compares it with where the extension would draw its caret. A screenshot is
// the only way to see where Chrome really draws it: in bidi text one point can
// be two offsets, so a caretPositionFromPoint round trip can't tell them apart.
//
// Serve the repo's root first (python3 -m http.server 8765), then:
//
//   node dev/test/check-rtl.mjs [field ids...]
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const URL_ = process.env.URL || 'http://localhost:8765/dev/test/rtl.html';
const only = process.argv.slice(2);

const profile = mkdtempSync(join(tmpdir(), 'smooth-caret-rtl-'));
const chrome = spawn(CHROME, [
  '--headless', '--hide-scrollbars', '--no-first-run', `--user-data-dir=${profile}`,
  '--remote-debugging-port=0', 'about:blank',
], { stdio: 'ignore' });

let failed = false;
try {
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  const port = readFileSync(portFile, 'utf8').split('\n')[0];
  const [page] = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let id = 0;
  const pending = new Map();
  const waiters = [];
  ws.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) {
      for (const w of waiters.splice(0)) w(msg);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };

  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const loaded = new Promise((resolve) => {
    const check = (msg) => (msg.method === 'Page.loadEventFired' ? resolve() : waiters.push(check));
    waiters.push(check);
  });
  await send('Page.navigate', { url: URL_ });
  await loaded;

  // Chrome's caret in red, the extension's switched off so it isn't in the picture.
  await evaluate(`(() => {
    document.body.classList.add('showing-native');
    __smoothCaretDebug.keepNative(true);
    __smoothCaretDebug.set({ enabled: false });
    window.frames2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    // Every caret stop in a field or editable: [node path, offset] pairs.
    window.stopsOf = (el) => {
      if (el.localName === 'input' || el.localName === 'textarea') {
        const stops = [0];
        for (const g of new Intl.Segmenter().segment(el.value)) stops.push(g.index + g.segment.length);
        return stops.map((k) => [null, k]);
      }
      const out = [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let i = 0;
      for (let n = walker.nextNode(); n; n = walker.nextNode(), i++) {
        for (let k = 0; k <= n.length; k++) out.push([i, k]);
      }
      return out;
    };
    window.place = async (id, node, k) => {
      const el = document.getElementById(id);
      el.focus();
      if (node == null) el.setSelectionRange(k, k);
      else {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let n = walker.nextNode();
        for (let i = 0; i < node; i++) n = walker.nextNode();
        getSelection().collapse(n, k);
      }
      await frames2();
      const r = el.getBoundingClientRect();
      const t = __smoothCaretDebug.target(el);
      return { clip: { x: r.left, y: r.top, width: r.width, height: r.height }, scroll: { x: scrollX, y: scrollY }, t };
    };
    window.findRed = async (b64, clip) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const { data, width, height } = g.getImageData(0, 0, bmp.width, bmp.height);
      const cols = new Map();
      let top = Infinity;
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (data[i] > 170 && data[i + 1] < 110 && data[i + 2] < 110) {
          cols.set(x, (cols.get(x) || 0) + 1);
          top = Math.min(top, y);
        }
      }
      let best = null;
      for (const [x, n] of cols) if (n >= 6 && (!best || n > best.n)) best = { x, n };
      return best && { x: clip.x + best.x, y: clip.y + top };
    };
  })()`);

  const ids = only.length ? only : await evaluate(`[...document.querySelectorAll('input:not([type=checkbox]), textarea, [contenteditable]')].map((e) => e.id)`);
  for (const fid of ids) {
    await evaluate(`document.getElementById(${JSON.stringify(fid)}).scrollIntoView({ block: 'center' })`);
    const stops = await evaluate(`stopsOf(document.getElementById(${JSON.stringify(fid)}))`);
    const fails = [];
    let worst = 0;
    let tested = 0;
    for (const [node, k] of stops) {
      let { clip, scroll, t } = await evaluate(`place(${JSON.stringify(fid)}, ${node}, ${k})`);
      const shoot = async () => {
        // The clip is in page coordinates, the field's rect in the viewport's.
        const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { ...clip, x: clip.x + scroll.x, y: clip.y + scroll.y, scale: 1 } });
        return evaluate(`findRed(${JSON.stringify(data)}, ${JSON.stringify(clip)})`);
      };
      let red = await shoot();
      if (!red && t) {
        // Headless Chrome doesn't always scroll a field to its caret. Scroll it
        // so the extension's caret is in the middle; Chrome's has to be there too.
        ({ clip, scroll, t } = await evaluate(`(async () => {
          const el = document.getElementById(${JSON.stringify(fid)});
          const r = el.getBoundingClientRect();
          el.scrollLeft += ${t.x} - (r.left + r.width / 2);
          el.scrollTop += ${t.y + t.h / 2} - (r.top + r.height / 2);
          await frames2();
          return { clip: { x: r.left, y: r.top, width: r.width, height: r.height }, scroll: { x: scrollX, y: scrollY }, t: __smoothCaretDebug.target(el) };
        })()`));
        red = await shoot();
      }
      if (!red) { fails.push({ node, k, why: 'no native caret in screenshot' }); continue; }
      if (!t) { fails.push({ node, k, why: 'no target' }); continue; }
      tested++;
      // Chrome draws its 1px caret in the device pixel the caret's x falls in.
      const errOf = (c) => Math.max(Math.abs(Math.floor(c.x + 0.01) - red.x), Math.abs(c.y - red.y) > 2 ? Math.abs(c.y - red.y) : 0);
      const err = Math.min(errOf(t), t.up ? errOf(t.up) : Infinity);
      worst = Math.max(worst, err);
      if (process.env.VERBOSE) console.log('   ', k, JSON.stringify((await evaluate(`(() => { const el = document.getElementById(${JSON.stringify(fid)}); return (el.value ?? el.textContent).slice(${k} - 2, ${k}) + '|' + (el.value ?? el.textContent).slice(${k}, ${k} + 2); })()`))), 'ours', t.x.toFixed(1), t.up ? 'up ' + t.up.x.toFixed(1) : '', 'chrome', red.x.toFixed(1), red.y - clip.y);
      // Chrome pulls its 1px caret inside the line box at the right edge, which
      // can put it a pixel left of the edge.
      if (err > 1.5) fails.push({ node, k, ours: Math.round(t.x), chrome: red.x, err: Math.round(err) });
    }
    if (fails.length) failed = true;
    console.log(`${fails.length ? '✗' : '✓'} ${fid}: ${tested} positions, ${fails.length} off, worst ${worst.toFixed(1)}px`);
    for (const f of fails.slice(0, 6)) console.log('   ', JSON.stringify(f));
  }
  await send('Browser.close').catch(() => {});
} finally {
  const exited = new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(failed ? 1 : 0);
