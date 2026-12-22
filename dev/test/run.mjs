// node dev/test/run.mjs [--quick | --visual | --live]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { withBrowser } from './browser.mjs';
import { checkPage } from './check-page.mjs';
import { checkRTL } from './check-rtl.mjs';
import { visual } from './visual.mjs';
import { native } from './native.mjs';

const root = resolve(import.meta.dirname, '../..');
const extension = resolve(process.env.EXTENSION || join(root, 'extension'));
const output = join(import.meta.dirname, 'failures', new Date().toISOString().replaceAll(':', '-'));

async function serve(req, res) {
  // Serve only the assets used by the offline tests, even on loopback.
  const path = req.url.split('?')[0];
  if (!/^\/(dev\/test\/(visual|index|rtl|docs)\.html|extension\/(content|page)\.js)$/.test(path)) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(join(root, path));
    res.setHeader('Content-Type', path.endsWith('.js') ? 'text/javascript' : 'text/html');
    res.end(data);
  } catch {
    res.writeHead(500).end();
  }
}

async function run(mode = '--all') {
  if (!['--all', '--quick', '--visual', '--live'].includes(mode) || process.argv.length > 3) {
    throw new Error('Usage: node dev/test/run.mjs [--quick | --visual | --live]');
  }
  if (mode === '--live') return withBrowser(b => visual(b, { output }), extension);

  const server = createServer(serve);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/dev/test/';
  try {
    await withBrowser(b => visual(b, { url: url + 'visual.html', output }), extension);
    await withBrowser(b => native(b, { output }), extension);
    // The older pages load content.js with test hooks. Avoid a second copy.
    if (mode !== '--visual') {
      await withBrowser(async b => {
        await checkPage(b, url);
        if (mode === '--all') await checkRTL(b, url + 'rtl.html');
      });
    }
    console.log('All requested offline checks passed.');
  } finally {
    server.close();
  }
}

try {
  await run(process.argv[2]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
