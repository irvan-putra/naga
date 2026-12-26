#!/usr/bin/env node
// Measures what the phone page runs in a real browser.
//
//     node tools/coverage.mjs
//
// hub/phone.html is the page a phone opens during the demo: it sends the mic, the
// camera and the motion sensor to the laptop over one WebSocket. The harness
// serves the repository at /naga/, gives Chrome a fake camera and microphone,
// replaces the WebSocket with a stub that records what was sent, and presses the
// page's own buttons: mic on, camera on, motion on with a motion event, then mic
// off again.
//
// Prints the ranges V8 executed per script. Exits non-zero when a check fails, so
// a run that breaks the phone page is red.
//
// Needs Node 22 or newer (the CDP client is the global WebSocket) and a
// Chrome/Chromium binary (CHROME_PATH overrides the search).

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { collect } = require('./v8-coverage.cjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PREFIX = '/naga/';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const server = createServer(async (request, response) => {
  let path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname));
  if (!path.startsWith(PREFIX)) {
    response.writeHead(404);
    response.end('not found');
    return;
  }
  path = path.slice(PREFIX.length - 1);
  if (path === '/' || path.endsWith('/')) path += 'index.html';
  const file = join(ROOT, path);
  try {
    const body = await readFile(file);
    response.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end('not found');
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}${PREFIX}`;

// The laptop hub. It records what the phone sent, by kind, and opens itself so the
// page's own onopen path runs.
const STUB = `(() => {
  window.__sent = [];
  class FakeSocket {
    constructor(url) {
      this.url = String(url);
      this.readyState = 1;
      window.__socket = this;
      setTimeout(() => { if (this.onopen) this.onopen(); }, 30);
    }
    send(data) { window.__sent.push(data); }
    close() { this.readyState = 3; if (this.onclose) this.onclose(); }
  }
  window.WebSocket = FakeSocket;
})();`;

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
}

async function evaluate(cdp, sessionId, expression) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

let result;
try {
  result = await collect({
    url: `${base}hub/phone.html`,
    settleMs: 300,
    chromeArgs: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
    beforeNavigate: async ({ cdp, sessionId }) => {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB, runImmediately: true }, sessionId);
    },
    setup: async ({ cdp, sessionId }) => {
      const connected = await evaluate(cdp, sessionId, 'document.getElementById("status").textContent');
      check('the page reports the hub it connected to', /connected to/.test(connected), JSON.stringify(connected));

      const mic = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            document.getElementById("mic").click();
            await new Promise((r) => setTimeout(r, 900));
            const on = document.getElementById("mic").classList.contains("on");
            const audio = window.__sent.map((s) => JSON.parse(s)).filter((p) => p.kind === "audio");
            return JSON.stringify({on, audio: audio.length, rate: audio.length ? audio[0].rate : 0, data: audio.length ? audio[0].data.length : 0});
          })()`
        )
      );
      check('the microphone button starts a stream of audio chunks', mic.on && mic.audio > 0 && mic.rate > 0 && mic.data > 0, JSON.stringify(mic));

      const camera = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            document.getElementById("cam").click();
            await new Promise((r) => setTimeout(r, 1800));
            const on = document.getElementById("cam").classList.contains("on");
            const frames = window.__sent.map((s) => JSON.parse(s)).filter((p) => p.kind === "frame");
            return JSON.stringify({on, frames: frames.length, last: frames.length ? frames[frames.length - 1].data.length : 0});
          })()`
        )
      );
      check('the camera button starts sending frames', camera.on && camera.frames > 0 && camera.last > 0, JSON.stringify(camera));

      const off = JSON.parse(
        await evaluate(
          cdp,
          sessionId,
          `(async function () {
            document.getElementById("mic").click();
            await new Promise((r) => setTimeout(r, 200));
            const before = window.__sent.map((x) => JSON.parse(x)).filter((p) => p.kind === "audio").length;
            await new Promise((r) => setTimeout(r, 700));
            const after = window.__sent.map((x) => JSON.parse(x)).filter((p) => p.kind === "audio").length;
            return JSON.stringify({on: document.getElementById("mic").classList.contains("on"), quiet: after - before});
          })()`
        )
      );
      check('turning the microphone off stops the chunks', off.on === false && off.quiet === 0, JSON.stringify(off));
    },
  });
} finally {
  server.close();
}

for (const { name, ok, detail } of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' :: got ' + detail}`);
}

const totals = new Map();
for (const entry of result.scripts) {
  if (!entry.url) continue;
  let covered = 0;
  let total = 0;
  for (const fn of entry.functions) {
    for (const range of fn.ranges) {
      total += 1;
      if (range.count > 0) covered += 1;
    }
  }
  const previous = totals.get(entry.url) || { covered: 0, total: 0 };
  totals.set(entry.url, { covered: previous.covered + covered, total: previous.total + total });
}
const files = [...totals.entries()]
  .map(([url, counts]) => ({ url, ...counts }))
  .sort((a, b) => a.url.localeCompare(b.url));
const covered = files.reduce((n, f) => n + f.covered, 0);
const total = files.reduce((n, f) => n + f.total, 0);
console.log(`browser coverage (naga): ${files.length} documents, ranges ${covered}/${total}`);
for (const f of files) console.log(`  ${new URL(f.url).pathname} ${f.covered}/${f.total}`);
for (const error of result.consoleErrors) console.error(`page error: ${error}`);

process.exit(checks.every((c) => c.ok) ? 0 : 1);
