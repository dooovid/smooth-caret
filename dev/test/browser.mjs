// Small DevTools client shared by the screenshot tests. Node 22+, no npm install.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const executable = process.env.CHROME || [
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
].find(existsSync) || 'chromium';

async function connect(port) {
  // Right after launch the tab isn't always listed yet.
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    page = pages.find((t) => t.type === 'page' && t.url === 'about:blank');
    if (!page) await delay(100);
  }
  if (!page) throw new Error('No blank browser tab');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('DevTools connection failed'));
  });

  let id = 0;
  const pending = new Map();
  const contexts = new Map();
  let loaded;

  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.method === 'Page.loadEventFired') loaded = true;
    if (msg.method === 'Runtime.executionContextsCleared') contexts.clear();
    if (msg.method === 'Runtime.executionContextDestroyed') contexts.delete(msg.params.executionContextId);
    if (msg.method === 'Runtime.executionContextCreated') {
      const ctx = msg.params.context;
      if (ctx.origin.startsWith('chrome-extension://')) contexts.set(ctx.id, ctx);
    }
    pending.get(msg.id)?.(msg.error?.message, msg.result);
  };
  ws.onclose = () => {
    for (const finish of pending.values()) finish('Browser disconnected');
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => pending.get(key)?.('Timed out'), 30000);
    pending.set(key, (error, result) => {
      clearTimeout(timer);
      pending.delete(key);
      if (error) reject(new Error(method + ': ' + error));
      else resolve(result);
    });
    ws.send(JSON.stringify({ id: key, method, params }));
  });
  async function evaluate(expression, contextId) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression, contextId, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  async function navigate(url) {
    loaded = false;
    const { errorText, frameId } = await send('Page.navigate', { url });
    if (errorText) throw new Error(errorText);
    for (let i = 0; i < 200; i++) {
      if (loaded) return frameId;
      await delay(50);
    }
    throw new Error('Page did not load: ' + url);
  }
  // Run settings changes and pixel analysis outside the website's JS world.
  async function extensionWorld(frameId) {
    for (let i = 0; i < 40; i++) {
      for (const [id, ctx] of contexts) {
        if (ctx.auxData.frameId === frameId && await evaluate('!!globalThis.__smoothCaretLoaded', id)) {
          return (expr) => evaluate(expr, id);
        }
      }
      await delay(50);
    }
    throw new Error('Smooth Caret did not load. Set CHROME to Brave, Chromium or Chrome for Testing with unpacked extensions enabled.');
  }
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  return { send, evaluate, navigate, extensionWorld };
}

export async function withBrowser(run, extension) {
  const profile = mkdtempSync(join(tmpdir(), 'smooth-caret-test-'));
  const legacyChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const binary = !extension && !process.env.CHROME && existsSync(legacyChrome) ? legacyChrome : executable;
  const chrome = spawn(binary, [
    '--headless', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile,
    ...(extension ? ['--load-extension=' + extension] : []), 'about:blank',
  ], { stdio: 'ignore' });
  let error;
  chrome.once('error', (e) => { error = e; });
  const closed = new Promise((resolve) => chrome.once('close', resolve));
  let browser;
  try {
    const file = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 150 && !existsSync(file) && !error && chrome.exitCode === null; i++) await delay(100);
    if (!existsSync(file)) throw new Error(`Cannot start ${binary}. Set CHROME to the browser executable. ${error || ''}`);
    browser = await connect(readFileSync(file, 'utf8').split('\n')[0]);
    return await run(browser);
  } finally {
    const timer = setTimeout(() => chrome.kill('SIGKILL'), 3000);
    if (browser) await browser.send('Browser.close').catch(() => {});
    else chrome.kill();
    await closed;
    clearTimeout(timer);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
