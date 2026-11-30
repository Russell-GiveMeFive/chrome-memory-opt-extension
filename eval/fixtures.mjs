/**
 * Fixture pages for the Tab Sitter benchmark.
 *
 * Everything is served from memory by `http.createServer` — nothing is written
 * to disk. `grade.mjs` imports `createFixtureServer()` and talks to it in the
 * same process; `fixtures.py` is only a thin preview wrapper for humans.
 *
 * Routes
 *   /idle?n=<i>   10 screens of scrollable long-form text (~800 chars/screen)
 *   /audio        <audio autoplay loop>            -> sets tab.audible
 *   /video        <video autoplay muted loop>      -> media element playing
 *   /form         3 inputs + textarea + submit
 *   /heavy?mb=<n> allocates n MB of JS heap, exposes window.__allocated
 *   /plain        ordinary page (whitelist test)
 *   /silence.wav  one second of *quiet tone*, looped by /audio
 *   /silence.mp4  tiny VP8/WebM clip served under the .mp4 route
 *
 * Three deliberate deviations from a naive reading of the spec, all forced by
 * how Chromium actually behaves (see README "Playwright notes"):
 *
 *  1. `/silence.wav` is a quiet 220 Hz tone, NOT digital silence. A silent
 *     WAV never makes `tab.audible` true, so a truly silent fixture would make
 *     the audio-protection assertion untestable.
 *  2. `/silence.mp4` is a 10 KB VP8/WebM clip recorded with MediaRecorder.
 *     Playwright's bundled ffmpeg cannot encode H.264, and we refuse to add a
 *     runtime download. Chrome sniffs the container, so a WebM payload under
 *     the .mp4 route plays normally.
 *  3. `/idle` sets `history.scrollRestoration = 'manual'`. Without it Chrome
 *     restores the scroll offset of a discarded+reactivated tab by itself, and
 *     the scroll test would pass for an extension that does nothing at all.
 *     With it, only an extension that saved and re-applied the offset scores.
 */
import http from 'node:http';

/* ------------------------------------------------------------------ pages */

/** Deterministic PRNG so every run sees byte-identical fixtures. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  'tab sitter suspend discard memory pressure renderer process background ' +
  'threshold lastAccessed pinned audible session restore scroll position ' +
  'draft form content script service worker extension manifest permission ' +
  'window document element viewport paragraph benchmark fixture grader ' +
  'chromium playwright persistent context serviceworker target debugger ' +
  'hibernate freeze lifecycle activation replacement storage estimate'
).split(' ');

function paragraph(rand, chars) {
  const out = [];
  let len = 0;
  while (len < chars) {
    const w = WORDS[Math.floor(rand() * WORDS.length)];
    out.push(w);
    len += w.length + 1;
  }
  const s = out.join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1) + '.';
}

function idleHtml(n) {
  const rand = mulberry32(0x5eed + n * 7919);
  const screens = [];
  for (let s = 0; s < 10; s++) {
    const paras = [];
    for (let p = 0; p < 6; p++) paras.push(`<p>${paragraph(rand, 130)}</p>`);
    screens.push(
      `<section class="screen" data-screen="${s}"><h2>Chapter ${n}.${s + 1}</h2>${paras.join('')}</section>`,
    );
  }
  return page(
    `idle ${n}`,
    `<main id="long">${screens.join('')}</main>`,
    `html,body{margin:0;padding:0}
     .screen{min-height:100vh;box-sizing:border-box;padding:32px 40px;border-bottom:1px solid #ddd;
             font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#222}
     h2{margin:0 0 16px;font-size:22px}`,
    // Chrome *does* natively restore the scroll offset of a discarded + 
    // re-activated tab. Left alone, group 4 would pass for an extension that
    // does nothing. `scrollRestoration = 'manual'` (documented in README
    // "Playwright notes") turns that browser behaviour off, so scroll restore
    // is only credited when the extension itself saved and re-applied it.
    `<script>history.scrollRestoration = 'manual';</script>`,
  );
}

function page(title, body, css = '', headExtra = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${title}</title><style>body{margin:0;font:16px/1.5 -apple-system,sans-serif;color:#111}${css}</style>${headExtra}
</head><body>${body}</body></html>`;
}

const AUDIO_HTML = page(
  'audio fixture',
  `<h1>/audio</h1>
   <p>This tab is genuinely audible while the fixture is up.</p>
   <audio id="tone" autoplay loop preload="auto" src="/silence.wav"></audio>`,
);

const VIDEO_HTML = page(
  'video fixture',
  `<h1>/video</h1>
   <p>A muted video element that is playing (not just present).</p>
   <video id="clip" width="320" height="240" autoplay muted loop playsinline
          preload="auto" src="/silence.mp4"></video>
   <script>
     window.__video = document.getElementById('clip');
     window.__video.play().catch((e) => { window.__videoError = String(e); });
   </script>`,
);

const FORM_HTML = page(
  'form fixture',
  `<h1>/form</h1>
   <form id="f" onsubmit="event.preventDefault();window.__submitted=true;">
     <p><label>First name <input name="first" autocomplete="off"></label></p>
     <p><label>Email <input name="email" type="email" autocomplete="off"></label></p>
     <p><label>Phone <input name="phone" autocomplete="off"></label></p>
     <p><label>Notes<br><textarea name="note" rows="5" cols="40"></textarea></label></p>
     <p><button type="submit">Submit</button></p>
   </form>`,
);

const HEAVY_HTML = page(
  'heavy fixture',
  `<h1>/heavy</h1>
   <p>Allocating <b id="mb">?</b> MB of JavaScript heap…</p>
   <p id="done">allocated: <span id="allocated">no</span></p>
   <script>
     (function () {
       var mb = Number(new URLSearchParams(location.search).get('mb') || 30);
       // 8 bytes per element in V8's pointer-compressed SMI arrays.
       var n = Math.max(1, Math.round((mb * 1024 * 1024) / 8));
       var arr = new Array(n).fill(0);
       window.__arr = arr;            // keep the allocation alive
       window.__allocated = mb;
       window.__heapAtAlloc = performance.memory ? performance.memory.usedJSHeapSize : null;
       document.getElementById('mb').textContent = String(mb);
       document.getElementById('allocated').textContent = String(mb) + ' MB';
     })();
   </script>`,
);

const PLAIN_HTML = page(
  'plain fixture',
  `<h1>/plain</h1><p>An ordinary page with no media and no form. Used for the
   whitelist and for keeper/active tabs.</p>`,
);

/* --------------------------------------------------------------- binary assets */

/** One second of a quiet 220 Hz tone, 8 kHz mono 16-bit PCM. */
function makeWav({ seconds = 2, sampleRate = 8000, freq = 220, amplitude = 3000 } = {}) {
  const n = seconds * sampleRate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    // fade the first/last 20 ms so the loop does not click
    const t = i / sampleRate;
    const fade = Math.min(1, t / 0.02, (seconds - t) / 0.02);
    const v = Math.sin(2 * Math.PI * freq * t) * amplitude * fade;
    buf.writeInt16LE(Math.round(v), 44 + i * 2);
  }
  return buf;
}

/**
 * 10 KB VP8/WebM clip (160x120, ~2.08 s, 30 fps) recorded with the browser's
 * own MediaRecorder. Two things matter here and both were measured, not
 * assumed:
 *
 *  - It has several frames, so the muxer writes a real duration (2.079 s) and
 *    `<video loop>` never reports `ended === true`. A single-frame clip has
 *    duration 0 and is "ended" the instant it starts, which makes any
 *    `!paused && !ended` protection check untestable.
 *  - Chrome sniffs the container, so WebM bytes under the .mp4 route play
 *    exactly like an mp4; no H.264 encoder is available in the bundled ffmpeg.
 */
const TINY_WEBM_B64 =
  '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';
const TINY_WEBM = Buffer.from(TINY_WEBM_B64, 'base64');

/* ----------------------------------------------------------------- server */

function html(res, body) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

/**
 * Start the fixture server on an ephemeral port.
 * Listens on `::` (dual-stack) so both 127.0.0.1 and localhost resolve.
 * @returns {Promise<{port:number, base:string, altBase:string, close:()=>Promise<void>}>}
 */
export async function createFixtureServer() {
  const wav = makeWav();
  const server = http.createServer((req, res) => {
    let u;
    try {
      u = new URL(req.url, 'http://fixture.invalid');
    } catch {
      res.writeHead(400).end('bad url');
      return;
    }
    const p = u.pathname;

    if (p === '/silence.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'cache-control': 'no-store' });
      res.end(wav);
      return;
    }
    if (p === '/silence.mp4') {
      res.writeHead(200, {
        'content-type': 'video/webm',
        'accept-ranges': 'none',
        'content-length': TINY_WEBM.length,
        'cache-control': 'no-store',
      });
      res.end(TINY_WEBM);
      return;
    }
    if (p === '/idle') return html(res, idleHtml(Number(u.searchParams.get('n') || 0)));
    if (p === '/audio') return html(res, AUDIO_HTML);
    if (p === '/video') return html(res, VIDEO_HTML);
    if (p === '/form') return html(res, FORM_HTML);
    if (p === '/heavy') return html(res, HEAVY_HTML);
    if (p === '/plain') return html(res, PLAIN_HTML);
    if (p === '/') return html(res, PLAIN_HTML);
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '::', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    altBase: `http://localhost:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/* ------------------------------------------------------------- preview CLI */

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const portArg = Number(process.argv[process.argv.indexOf('--port') + 1]) || 0;
  const wav = makeWav();
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/silence.wav') {
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length });
      return res.end(wav);
    }
    if (u.pathname === '/silence.mp4') {
      res.writeHead(200, { 'content-type': 'video/webm', 'content-length': TINY_WEBM.length });
      return res.end(TINY_WEBM);
    }
    if (u.pathname === '/idle') return html(res, idleHtml(Number(u.searchParams.get('n') || 0)));
    if (u.pathname === '/audio') return html(res, AUDIO_HTML);
    if (u.pathname === '/video') return html(res, VIDEO_HTML);
    if (u.pathname === '/form') return html(res, FORM_HTML);
    if (u.pathname === '/heavy') return html(res, HEAVY_HTML);
    if (u.pathname === '/plain' || u.pathname === '/') return html(res, PLAIN_HTML);
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
  });
  srv.listen(portArg, '127.0.0.1', () => {
    console.log(`fixtures: http://127.0.0.1:${srv.address().port}/  (preview only; grade.mjs serves its own copy)`);
  });
}
