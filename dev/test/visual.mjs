import { sites, focusPublicField } from './live.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Runs in the extension's isolated world. Measure a solid vertical stroke,
// ignoring antialiased edges, instead of comparing machine-specific text.
async function measure(png, channel) {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))]));
  const { width, height } = bitmap;
  const ctx = new OffscreenCanvas(width, height).getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, width, height);
  const columns = [];
  for (let x = 0; x < width; x++) {
    let run = 0;
    for (let y = 0; y < height; y++) {
      const i = (y * width + x) * 4;
      const match = data[i + channel] > 200 && data[i + 1 - channel] < 65 && data[i + 2] < 65;
      run = match ? run + 1 : 0;
      if (run === 6) columns.push({ x, y: y - 5, h: run });
      if (run > 6) columns.at(-1).h = run;
    }
  }
  if (!columns.length) return null;
  const best = columns.reduce((a, b) => a.h > b.h ? a : b);
  return { ...best, w: columns.at(-1).x - columns[0].x + 1 };
}

export async function visual(browser, { url, output }) {
  const { send, evaluate, navigate, extensionWorld } = browser;
  if (url) {
    const world = await extensionWorld(await navigate(url));
    console.log('Unpacked Smooth Caret', await world('chrome.runtime.getManifest().version'));
  }
  const cases = url ? await evaluate('cases') : sites;
  assert(Object.keys(cases).length, 'No visual cases');
  let failed = 0;
  let blocked = 0;
  for (const [name, options] of Object.entries(cases)) {
    const shots = {};
    try {
      const ext = await extensionWorld(await navigate(url ? url + '?' + name : options[0]));
      const page = url ? evaluate : ext;
      const settings = (s) => ext(`chrome.storage.local.set(${JSON.stringify(s)})`);
      await settings({ enabled: false, blink: false, colorMode: options.auto ? 'auto' : 'custom', color: '#00ff00', width: 3 });
      if (url) {
        await page(`setup('${name}')`);
      } else {
        const reason = await page(`(${focusPublicField})(...${JSON.stringify(options.slice(1))})`);
        if (reason) {
          blocked++;
          console.warn('Blocked:', name, reason);
          continue;
        }
      }
      async function capture(label, channel) {
        const clip = await page(`(async () => {
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          if (!field.matches(':focus')) throw new Error('Field lost focus');
          const r = field.getBoundingClientRect();
          if (r.top < 0 || r.bottom > innerHeight) throw new Error('Field outside viewport');
          return { x: Math.floor(r.x + scrollX), y: Math.floor(r.y + scrollY),
            width: Math.ceil(r.width), height: Math.ceil(r.height), scale: 1 };
        })()`);
        const { data } = await send('Page.captureScreenshot', { format: 'png', clip });
        shots[label] = Buffer.from(data, 'base64');
        return ext(`(${measure})('${data}', ${channel})`);
      }
      const native = await capture('native', 0);
      assert(native, 'No native reference caret');
      await settings({ enabled: true });
      await delay(250); // Allow the overlay to fade in.
      async function visible(label) {
        const bar = await capture(label, options.auto ? 0 : 1);
        assert.equal(await page('getComputedStyle(field).caretColor'), 'rgba(0, 0, 0, 0)', 'Native caret still enabled');
        assert(bar, 'Missing or wrong-color caret at ' + label);
        assert(Math.abs(bar.x - native.x) <= 2 && Math.abs(bar.y - native.y) <= 2 &&
          Math.abs(bar.h - native.h) <= 3 && bar.w >= 2 && bar.w <= 4,
          `${label}: expected near ${JSON.stringify(native)}, got ${JSON.stringify(bar)}`);
      }
      await visible('smooth');
      if (url) await interactions(name, options, browser, capture, visible, native);
      console.log('✓', name);
    } catch (error) {
      failed++;
      const dir = join(output, url ? name : 'live-' + name);
      mkdirSync(dir, { recursive: true });
      for (const [key, png] of Object.entries(shots)) writeFileSync(join(dir, key + '.png'), png);
      writeFileSync(join(dir, 'error.txt'), error.stack + '\n');
      console.error('✗', name, error.message, dir);
    }
  }
  console.log(`Visual cases: ${Object.keys(cases).length - failed - blocked} passed, ${failed} failed, ${blocked} blocked`);
  if (failed) throw new Error('Visual checks failed. See ' + output);
  if (blocked) process.exitCode = 2;
}

async function interactions(name, options, { send, evaluate }, capture, visible, native) {
  if (name === 'type-and-move') {
    await send('Input.insertText', { text: ' results' });
    assert.equal(await evaluate('field.value'), 'Search results');
    await delay(300);
    const typed = await capture('typed', 1);
    assert(typed && typed.x > native.x + 50, 'Caret did not advance after typing');
    await evaluate('field.setSelectionRange(6, 6)');
    await delay(300);
    await visible('moved-back');
  }
  if (name === 'native-fallback') {
    await evaluate("field.value = '123'; field.type = 'number'");
    await delay(250);
    assert(await capture('number', 0), 'Native caret did not come back');
    assert.equal(await capture('number', 1), null, 'Smooth caret still visible');
  }
  if (options.scroller) {
    await evaluate('outer.scrollTop = 80');
    assert.equal(await evaluate('outer.scrollTop'), 80);
    await visible('scrolled');
  }
  if (options.fills) {
    // The first messages make the panel scroll, then it's emptied again.
    await evaluate(`{ const d = document.createElement('div'); d.id = 'messages'; d.style.height = '900px'; outer.append(d); }`);
    await visible('filled');
    await evaluate(`document.querySelector('#messages').remove()`);
    await visible('emptied');
  }
  if (options.dynamic) {
    await evaluate(`header.style.cssText = 'position:fixed;z-index:999'; scrollTo(0, 500)`);
    // The layer is rechecked every 30 frames while focus stays put.
    await evaluate('new Promise(r => { let n=32; function step(){ if (--n) requestAnimationFrame(step); else r() } step() })');
    await visible('after-scroll');
  }
  if (name === 'cover-and-reveal') {
    for (const z of [999, 1000]) {
      await evaluate(`{
        const cover = document.createElement('div');
        cover.id = 'cover';
        cover.style.cssText = 'position:fixed;inset:0;background:#eee;z-index:${z};pointer-events:${z === 999 ? 'auto' : 'none'}';
        document.body.append(cover);
      }`);
      assert.equal(await capture('covered-' + z, 1), null, 'Caret leaked through cover');
      await evaluate('document.querySelector("#cover").remove()');
      await visible('revealed-' + z);
    }
    await evaluate('field.select()');
    await delay(200);
    assert.equal(await capture('selected', 1), null, 'Caret visible over a selection');
  }
}
