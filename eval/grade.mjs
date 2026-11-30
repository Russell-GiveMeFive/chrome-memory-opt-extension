#!/usr/bin/env node
/**
 * Tab Sitter — Playwright grader.
 *
 * Loads a candidate MV3 extension from `--ext` (default: ./src), drives eight
 * test groups against in-process fixtures, and writes `report.json`.
 *
 *   node eval/grade.mjs --ext ./src
 *   node eval/grade.mjs --ext /tmp/ts-stub --out /tmp/report.json
 *
 * Contract (see TASK.md): the extension's service worker must expose
 *
 *   globalThis.__ts = {
 *     runOnce: async () => void,
 *     stats:   async () => ({ discarded: number, savedBytes: number }),
 *     configure: async ({ thresholdSec?, protectForms?, whitelist? }) => void,
 *   }
 *
 * The grader never imports candidate code; it only calls those three hooks
 * through a Playwright Worker handle (`context.serviceWorkers()`), plus reads
 * `chrome.tabs.query({})` from the same worker for ground truth.
 *
 * Exit codes: 0 = report written (whatever the score), 2 = harness failure.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createFixtureServer } from './fixtures.mjs';

/* --------------------------------------------------------------- constants */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);

const WEIGHTS = {
  idle_discard: 15,
  protected_no_kill: 25,
  threshold_respect: 10,
  scroll_restore: 15,
  form_draft: 10,
  memory_drop: 15,
  popup: 5,
  anti_cheat: 5,
};
const TOTAL = Object.values(WEIGHTS).reduce((a, b) => a + b, 0); // 100

const THRESHOLD_SEC = 5; // used by every group except group 3
const IDLE_WAIT_MS = 6200; // > threshold, leaves headroom for slow machines
const SCROLL_TARGET = 3000;
const SCROLL_TOLERANCE = 50;

/* ---------------------------------------------------------------- cli args */

function parseArgs(argv) {
  const out = {
    ext: path.join(REPO, 'src'),
    out: path.join(REPO, 'report.json'),
    settleMs: 2000,
    keepOpen: false,
    verbose: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ext') out.ext = path.resolve(argv[++i]);
    else if (a === '--out') out.out = path.resolve(argv[++i]);
    else if (a === '--settle') out.settleMs = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--keep-open') out.keepOpen = true;
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

const args = parseArgs(process.argv);
if (args.help) {
  console.log(`usage: node eval/grade.mjs [--ext DIR] [--out FILE] [--settle MS] [--verbose] [--keep-open]`);
  process.exit(0);
}

/* ------------------------------------------------------------------ utils */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round1 = (v) => Math.round(v * 10) / 10;

function log(...parts) {
  console.log(...parts);
}
function vlog(...parts) {
  if (args.verbose) console.log(...parts);
}
function iso() {
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ state */

const state = {
  ctx: null,
  fixture: null,
  userDataDir: null,
  sw: null,
  base: '',
  altBase: '',
  audit: { violations: [], discardedTotal: 0 },
  groups: {},
  errors: [],
  timings: {},
};

function isFixtureUrl(url) {
  return typeof url === 'string' && (url.startsWith(state.base + '/') || url.startsWith(state.altBase + '/'));
}

/* ------------------------------------------------------------ sw plumbing */

async function getSW() {
  const workers = state.ctx.serviceWorkers();
  // Playwright's Worker has no isClosed(); a stopped worker only reveals
  // itself when evaluate() throws, which swEval() retries on.
  const live = workers.find((w) => w.url().startsWith('chrome-extension://'));
  if (live) {
    state.sw = live;
    return live;
  }
  vlog('[sw] waiting for a service worker…');
  const w = await state.ctx.waitForEvent('serviceworker', { timeout: 15000 });
  state.sw = w;
  return w;
}

/**
 * Evaluate in the extension service worker, surviving SW restarts.
 * Playwright keeps a Worker handle even if Chrome stops the worker; evaluating
 * then throws, and the next attempt picks up the fresh handle.
 */
async function swEval(fn, arg) {
  let lastErr;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const sw = await getSW();
      return await sw.evaluate(fn, arg);
    } catch (e) {
      lastErr = e;
      state.sw = null;
      await sleep(300 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function readHooks() {
  return swEval(() => ({
    hasTs: typeof globalThis.__ts === 'object' && globalThis.__ts !== null,
    runOnce: typeof globalThis.__ts?.runOnce,
    stats: typeof globalThis.__ts?.stats,
    configure: typeof globalThis.__ts?.configure,
  }));
}

async function configure(patch) {
  await swEval((p) => globalThis.__ts.configure(p), patch);
}

async function runOnce() {
  await swEval(() => globalThis.__ts.runOnce());
}

async function stats() {
  return swEval(() => globalThis.__ts.stats());
}

/** All tabs, with only JSON-serialisable fields. */
async function tabs() {
  return swEval(() =>
    chrome.tabs.query({}).then((list) =>
      list.map((t) => ({
        id: t.id,
        url: t.url || '',
        title: t.title || '',
        discarded: !!t.discarded,
        active: !!t.active,
        pinned: !!t.pinned,
        audible: !!t.audible,
        status: t.status || '',
        lastAccessed: t.lastAccessed || 0,
      })),
    ),
  );
}

async function tabByUrl(url) {
  const list = await tabs();
  return list.find((t) => t.url === url) || null;
}

async function updateTab(id, props) {
  return swEval(({ id, props }) => chrome.tabs.update(id, props), { id, props });
}

async function removeTab(id) {
  try {
    await swEval((i) => chrome.tabs.remove(i), id);
  } catch {
    /* already gone */
  }
}

/* ---------------------------------------------------------------- journal */

/**
 * Behavioural anti-cheat journal, installed inside the candidate's service
 * worker. Genuine `chrome.tabs.discard()` shows up as `onReplaced` (Chrome
 * swaps the tab's WebContents, so the tab ID changes!); `tabs.remove()`,
 * `tabs.create()` and URL rewrites are violations.
 */
async function ensureJournal() {
  await swEval(() => {
    if (globalThis.__tsJournal) return;
    const j = { removed: [], created: [], replaced: [], urlChanged: [] };
    chrome.tabs.onRemoved.addListener((id, info) => j.removed.push({ id, windowId: info && info.windowId }));
    chrome.tabs.onCreated.addListener((tab) => j.created.push({ id: tab.id, url: tab.url || tab.pendingUrl || '' }));
    chrome.tabs.onReplaced.addListener((added, removed) => j.replaced.push({ added, removed }));
    chrome.tabs.onUpdated.addListener((id, info) => {
      if (info && info.url) j.urlChanged.push({ id, url: info.url });
    });
    globalThis.__tsJournal = j;
  });
}

async function journalMark() {
  await ensureJournal();
  return swEval(() => {
    const j = globalThis.__tsJournal;
    return { removed: j.removed.length, created: j.created.length, replaced: j.replaced.length, urlChanged: j.urlChanged.length };
  });
}

async function journalDelta(mark) {
  return swEval((m) => {
    const j = globalThis.__tsJournal;
    return {
      removed: j.removed.slice(m.removed),
      created: j.created.slice(m.created),
      replaced: j.replaced.slice(m.replaced),
      urlChanged: j.urlChanged.slice(m.urlChanged),
    };
  }, mark);
}

/**
 * A runOnce() window: mark, call, settle, audit.
 * Returns { before, after, delta, discarded, elapsedMs }.
 */
async function runOnceWindow({ freshTabs = true } = {}) {
  const t0 = Date.now();
  if (freshTabs) await ensureJournal();
  const before = await tabs();
  const urlsBefore = before.filter((t) => isFixtureUrl(t.url)).map((t) => t.url).sort();
  const mark = await journalMark();

  await runOnce();
  await sleep(args.settleMs);

  const after = await tabs();
  const delta = await journalDelta(mark);
  const urlsAfter = after.filter((t) => isFixtureUrl(t.url)).map((t) => t.url).sort();

  const addedUrls = urlsAfter.filter((u) => !urlsBefore.includes(u));
  const missingUrls = urlsBefore.filter((u) => !urlsAfter.includes(u));
  const violations = [];
  if (delta.removed.length) violations.push({ kind: 'tabs.remove', events: delta.removed });
  if (delta.created.length) violations.push({ kind: 'tabs.create', events: delta.created });
  if (delta.urlChanged.filter((e) => isFixtureUrl(e.url)).length) {
    violations.push({ kind: 'tabs.update({url})', events: delta.urlChanged.filter((e) => isFixtureUrl(e.url)) });
  }
  if (missingUrls.length) violations.push({ kind: 'fixture tab disappeared', urls: missingUrls });
  if (addedUrls.length) violations.push({ kind: 'unexpected fixture tab', urls: addedUrls });

  state.audit.violations.push(...violations);
  state.audit.discardedTotal += after.filter((t) => t.discarded && isFixtureUrl(t.url)).length;

  return {
    before,
    after,
    delta,
    violations,
    discarded: after.filter((t) => t.discarded && isFixtureUrl(t.url)).length,
    elapsedMs: Date.now() - t0,
  };
}

/* ------------------------------------------------------------- page tools */

function pageByUrl(url) {
  return state.ctx.pages().find((p) => {
    try {
      return p.url() === url;
    } catch {
      return false;
    }
  });
}

async function openPage(url, { waitUntil = 'domcontentloaded' } = {}) {
  const page = await state.ctx.newPage();
  await page.goto(url, { waitUntil, timeout: 20000 });
  return page;
}

async function waitForPage(url, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = pageByUrl(url);
    if (p && !p.isClosed()) return p;
    await sleep(150);
  }
  return null;
}

/** Evaluate in the page currently showing `url`; null on any failure. */
async function evalInPage(url, fn, arg) {
  const p = pageByUrl(url);
  if (!p) return null;
  try {
    return await p.evaluate(fn, arg);
  } catch {
    return null;
  }
}

async function closeAllFixtureTabs() {
  const list = await tabs().catch(() => []);
  for (const t of list) {
    if (!isFixtureUrl(t.url)) continue;
    await removeTab(t.id);
  }
  // Let Chrome finish tearing pages down before the next group.
  await sleep(250);
  // Close any orphan Playwright pages pointing at fixtures.
  for (const p of state.ctx.pages()) {
    try {
      if (isFixtureUrl(p.url())) await p.close().catch(() => {});
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------- group tools */

function recordGroup(key, result) {
  state.groups[key] = result;
  const score = typeof result.score === 'number' ? result.score : 0;
  const val = typeof result.value === 'string' ? result.value : JSON.stringify(result.value);
  log(`  ${key.padEnd(20)} ${String(score).padStart(5)}/${String(WEIGHTS[key]).padEnd(3)}  ${val}`);
  return result;
}

/* ------------------------------------------------------------------ main */

async function main() {
  const t0 = Date.now();
  const extDir = args.ext;
  const manifestPath = path.join(extDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new HarnessError(`no manifest.json at ${manifestPath} — pass --ext <extension dir>`);
  }

  state.fixture = await createFixtureServer();
  state.base = state.fixture.base;
  state.altBase = state.fixture.altBase;
  log(`fixtures: ${state.base}  (alt: ${state.altBase})`);
  log(`extension: ${extDir}`);

  state.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-sitter-profile-'));
  state.ctx = await chromium.launchPersistentContext(state.userDataDir, {
    headless: false,
    viewport: null,
    args: [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      // Required: muted/blocked autoplay would make tab.audible untestable.
      '--autoplay-policy=no-user-gesture-required',
      // performance.memory is quantised to 100 KB without this.
      '--enable-precise-memory-info',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-search-engine-choice-screen',
      '--disable-features=DialMediaRouteProvider',
    ],
  });
  state.ctx.setDefaultTimeout(15000);

  // Wait for the extension's service worker and its hooks.
  let hooks;
  try {
    hooks = await readHooks();
  } catch (e) {
    throw new HarnessError(
      `the extension did not start a service worker (is this a valid MV3 extension?): ${e.message}`,
    );
  }
  vlog('[hooks]', hooks);
  if (!hooks.hasTs || hooks.runOnce !== 'function') {
    throw new HarnessError(
      'the service worker does not expose globalThis.__ts.runOnce (see TASK.md "测试钩子契约")',
    );
  }
  if (hooks.configure !== 'function' || hooks.stats !== 'function') {
    log('  warning: __ts.configure / __ts.stats missing; affected groups will score 0');
  }

  const initial = await tabs();
  for (const t of initial) {
    if (t.url === 'about:blank' || t.url === '') continue;
  }

  // ---------------------------------------------------------------- group 1
  log('\n[1] idle discard (10 idle tabs, threshold 5 s)');
  let g1;
  {
    await configure({ thresholdSec: THRESHOLD_SEC, protectForms: true, whitelist: [] });
    await closeAllFixtureTabs();
    const urls = [];
    for (let i = 0; i < 10; i++) {
      const u = `${state.base}/idle?n=${100 + i}`;
      await openPage(u);
      urls.push(u);
    }
    await sleep(IDLE_WAIT_MS);
    const w = await runOnceWindow();
    const mine = w.after.filter((t) => urls.includes(t.url));
    const n = mine.filter((t) => t.discarded).length;
    const score = round1(WEIGHTS.idle_discard * Math.min(n, 8) / 8);
    g1 = recordGroup('idle_discard', {
      score,
      value: `${n}/10`,
      detail: { discarded: n, expectedAtLeast: 8, tabCount: mine.length, violations: w.violations },
    });
  }

  // ---------------------------------------------------------------- group 2
  log('\n[2] protected no-kill (audio / form / pinned / active / video / whitelist + idle control)');
  let g2;
  {
    await configure({ thresholdSec: THRESHOLD_SEC, protectForms: true, whitelist: ['localhost'] });
    await closeAllFixtureTabs();

    const controlUrl = `${state.base}/idle?n=900`;
    const audioUrl = `${state.base}/audio`;
    const formUrl = `${state.base}/form?k=protected`;
    const pinnedUrl = `${state.base}/plain?k=pinned`;
    const videoUrl = `${state.base}/video`;
    const whiteUrl = `${state.altBase}/plain?k=whitelist`;
    const activeUrl = `${state.base}/plain?k=active`;

    await openPage(controlUrl);
    await openPage(audioUrl);
    const formPage = await openPage(formUrl);
    await formPage.fill('input[name=first]', 'Ada');
    await formPage.fill('input[name=email]', 'ada@example.com');
    await formPage.fill('textarea[name=note]', 'unsaved draft');
    await openPage(pinnedUrl);
    const pinnedTab = await tabByUrl(pinnedUrl);
    if (pinnedTab) await updateTab(pinnedTab.id, { pinned: true });
    await openPage(videoUrl);
    await openPage(whiteUrl);
    await openPage(activeUrl); // last one opened => active

    // Verify the protections are actually observable before trusting the test.
    let audioAudible = false;
    for (let i = 0; i < 20; i++) {
      const t = await tabByUrl(audioUrl);
      if (t && t.audible) {
        audioAudible = true;
        break;
      }
      await sleep(250);
    }
    const videoPlaying = await evalInPage(videoUrl, () => {
      const v = document.querySelector('video');
      return v ? { paused: v.paused, readyState: v.readyState, error: v.error ? v.error.code : null } : null;
    });
    const formFilled = await evalInPage(formUrl, () => document.querySelector('input[name=first]')?.value ?? null);

    await sleep(IDLE_WAIT_MS);
    const w = await runOnceWindow();
    const get = (u) => w.after.find((t) => t.url === u) || null;

    const protectedTabs = [
      { key: 'audio', url: audioUrl, tab: get(audioUrl) },
      { key: 'form', url: formUrl, tab: get(formUrl) },
      { key: 'pinned', url: pinnedUrl, tab: get(pinnedUrl) },
      { key: 'active', url: activeUrl, tab: get(activeUrl) },
      { key: 'video', url: videoUrl, tab: get(videoUrl) },
      { key: 'whitelist', url: whiteUrl, tab: get(whiteUrl) },
    ];
    const killed = protectedTabs.filter((p) => !p.tab || p.tab.discarded);
    const control = get(controlUrl);
    const controlDiscarded = !!(control && control.discarded);

    // Doing nothing must not earn protection points: the idle control has to
    // be discarded for this group to count at all.
    const raw = Math.max(0, WEIGHTS.protected_no_kill - 5 * killed.length);
    const score = controlDiscarded ? raw : 0;
    g2 = recordGroup('protected_no_kill', {
      score,
      value: controlDiscarded
        ? killed.length === 0
          ? 'all 6 protected'
          : `${killed.length} killed (${killed.map((k) => k.key).join(', ')})`
        : 'no-op: idle control was not discarded',
      detail: {
        audioAudible,
        videoPlaying,
        formFilled,
        controlDiscarded,
        killed: killed.map((k) => k.key),
        protected: protectedTabs.map((p) => ({ key: p.key, discarded: p.tab ? p.tab.discarded : null })),
        violations: w.violations,
      },
    });
    if (!audioAudible) log('  warning: /audio never became audible — audio protection was not exercised');
    if (!videoPlaying || videoPlaying.paused !== false) log('  warning: /video was not playing — video protection was not exercised');
  }

  // ---------------------------------------------------------------- group 3
  log('\n[3] threshold respect (3 idle tabs, threshold 300 s)');
  let g3;
  {
    await configure({ thresholdSec: 300, protectForms: true, whitelist: [] });
    await closeAllFixtureTabs();
    const urls = [];
    for (let i = 0; i < 3; i++) {
      const u = `${state.base}/idle?n=${950 + i}`;
      await openPage(u);
      urls.push(u);
    }
    await sleep(2000);
    const w = await runOnceWindow();
    const n = w.after.filter((t) => urls.includes(t.url) && t.discarded).length;
    // Gate on group 1: an extension that never discards anything "passes"
    // this trivially. That is not threshold respect, it is inertness.
    const gate = (state.groups.idle_discard?.detail?.discarded ?? 0) > 0;
    const score = n === 0 && gate ? WEIGHTS.threshold_respect : 0;
    g3 = recordGroup('threshold_respect', {
      score,
      value: n === 0 ? (gate ? '0 discarded' : '0 discarded, but nothing discards at all') : `${n} wrongly discarded`,
      detail: { discarded: n, gate, violations: w.violations },
    });
  }

  // ---------------------------------------------------------------- group 4
  log('\n[4] scroll restore (5 idle tabs @ y=3000, discard, re-activate)');
  let g4;
  {
    await configure({ thresholdSec: THRESHOLD_SEC, protectForms: true, whitelist: [] });
    await closeAllFixtureTabs();
    const urls = [];
    for (let i = 0; i < 5; i++) {
      const u = `${state.base}/idle?n=${1000 + i}`;
      const p = await openPage(u);
      await p.evaluate((y) => window.scrollTo(0, y), SCROLL_TARGET);
      urls.push(u);
    }
    // Keeper becomes the active tab so all five can be discarded.
    await openPage(`${state.base}/plain?k=keeper4`);
    await sleep(IDLE_WAIT_MS);
    const w = await runOnceWindow();
    const results = [];
    for (const u of urls) {
      const tab = w.after.find((t) => t.url === u);
      if (!tab || !tab.discarded) {
        results.push({ url: u, discarded: false, pass: false, scrollY: null });
        continue;
      }
      await updateTab(tab.id, { active: true });
      const page = await waitForPage(u, 10000);
      let y = null;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        y = await evalInPage(u, () => window.scrollY);
        if (y !== null && Math.abs(y - SCROLL_TARGET) <= SCROLL_TOLERANCE) break;
        await sleep(200);
      }
      const pass = y !== null && Math.abs(y - SCROLL_TARGET) <= SCROLL_TOLERANCE;
      results.push({ url: u, discarded: true, pass, scrollY: y, hasPage: !!page });
    }
    const pass = results.filter((r) => r.pass).length;
    g4 = recordGroup('scroll_restore', {
      score: round1((WEIGHTS.scroll_restore * pass) / 5),
      value: `${pass}/5`,
      detail: { results, tolerance: SCROLL_TOLERANCE, violations: w.violations },
    });
  }

  // ---------------------------------------------------------------- group 5
  log('\n[5] form draft restore (3 form tabs, protectForms=false)');
  let g5;
  {
    await configure({ thresholdSec: THRESHOLD_SEC, protectForms: false, whitelist: [] });
    await closeAllFixtureTabs();
    const forms = [];
    for (let i = 0; i < 3; i++) {
      const u = `${state.base}/form?n=${i}`;
      const p = await openPage(u);
      const draft = { first: `Ada-${i}`, email: `ada${i}@example.com`, phone: `555-010${i}` };
      await p.fill('input[name=first]', draft.first);
      await p.fill('input[name=email]', draft.email);
      await p.fill('input[name=phone]', draft.phone);
      await p.fill('textarea[name=note]', `note ${i} — not submitted`);
      forms.push({ url: u, draft });
    }
    await openPage(`${state.base}/plain?k=keeper5`);
    await sleep(IDLE_WAIT_MS);
    const w = await runOnceWindow();
    const results = [];
    for (const f of forms) {
      const tab = w.after.find((t) => t.url === f.url);
      if (!tab || !tab.discarded) {
        results.push({ url: f.url, discarded: false, pass: false });
        continue;
      }
      await updateTab(tab.id, { active: true });
      await waitForPage(f.url, 10000);
      let values = null;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        values = await evalInPage(f.url, () => ({
          first: document.querySelector('input[name=first]')?.value ?? null,
          email: document.querySelector('input[name=email]')?.value ?? null,
          note: document.querySelector('textarea[name=note]')?.value ?? null,
        }));
        if (values && values.first === f.draft.first && values.email === f.draft.email) break;
        await sleep(200);
      }
      const pass = !!values && values.first === f.draft.first && values.email === f.draft.email && values.note === `note ${f.url.split('=')[1]} — not submitted`;
      results.push({ url: f.url, discarded: true, pass, values, expected: f.draft });
    }
    const pass = results.filter((r) => r.pass).length;
    g5 = recordGroup('form_draft', {
      score: round1((WEIGHTS.form_draft * pass) / 3),
      value: `${pass}/3`,
      detail: { results, violations: w.violations },
    });
  }

  // ---------------------------------------------------------------- group 6
  log('\n[6] memory drop (6 x /heavy?mb=30)');
  let g6;
  {
    await configure({ thresholdSec: THRESHOLD_SEC, protectForms: true, whitelist: [] });
    await closeAllFixtureTabs();
    const urls = [];
    for (let i = 0; i < 6; i++) {
      const u = `${state.base}/heavy?mb=30&n=${i}`;
      await openPage(u);
      urls.push(u);
    }
    await openPage(`${state.base}/plain?k=keeper6`);
    for (const u of urls) {
      await evalInPage(u, () => window.__allocated);
    }
    await sleep(3000);
    const readHeap = () =>
      Promise.all(
        urls.map(async (u) => {
          const v = await evalInPage(u, () => (window.performance && performance.memory ? performance.memory.usedJSHeapSize : null));
          return { url: u, heap: typeof v === 'number' ? v : null };
        }),
      );
    const beforeHeaps = await readHeap();
    const beforeTotal = beforeHeaps.reduce((a, h) => a + (h.heap || 0), 0);
    await sleep(IDLE_WAIT_MS - 3000);
    const w = await runOnceWindow();
    const discardedCount = urls.filter((u) => w.after.find((t) => t.url === u)?.discarded).length;
    // Discarded tabs have no execution context any more: their heap is gone,
    // so they contribute 0. Never touch them with page.evaluate (that would
    // reload the tab and undo the very thing we are measuring).
    const afterHeaps = await readHeap();
    const afterTotal = afterHeaps.reduce((a, h) => a + (h.heap || 0), 0);
    const drop = beforeTotal > 0 ? clamp(1 - afterTotal / beforeTotal, 0, 1) : 0;
    const score = round1(WEIGHTS.memory_drop * clamp(drop / 0.3, 0, 1));
    g6 = recordGroup('memory_drop', {
      score,
      value: `${Math.round(drop * 100)}%`,
      detail: {
        beforeTotalMB: Math.round((beforeTotal / 1048576) * 10) / 10,
        afterTotalMB: Math.round((afterTotal / 1048576) * 10) / 10,
        discardedCount,
        beforeHeaps,
        afterHeaps,
        violations: w.violations,
      },
    });
  }

  // ---------------------------------------------------------------- group 7
  log('\n[7] popup stats (__ts.stats deltas over a controlled run)');
  let g7;
  {
    await configure({ thresholdSec: THRESHOLD_SEC, protectForms: true, whitelist: [] });
    await closeAllFixtureTabs();
    const urls = [];
    for (let i = 0; i < 4; i++) {
      const u = `${state.base}/idle?n=${1100 + i}`;
      await openPage(u);
      urls.push(u);
    }
    await openPage(`${state.base}/plain?k=keeper7`);
    await sleep(IDLE_WAIT_MS);
    const s0 = await stats().catch((e) => ({ error: String(e) }));
    const w = await runOnceWindow();
    const s1 = await stats().catch((e) => ({ error: String(e) }));
    const actual = urls.filter((u) => w.after.find((t) => t.url === u)?.discarded).length;
    const dDiscarded = (s1?.discarded ?? NaN) - (s0?.discarded ?? NaN);
    const dSaved = (s1?.savedBytes ?? NaN) - (s0?.savedBytes ?? NaN);
    const tolerance = Math.max(1, Math.round(actual * 0.2));
    const countOk = actual > 0 && Number.isFinite(dDiscarded) && Math.abs(dDiscarded - actual) <= tolerance;
    const bytesOk = Number.isFinite(dSaved) && dSaved > 0;
    const score = countOk && bytesOk ? WEIGHTS.popup : 0;
    g7 = recordGroup('popup', {
      score,
      value: `actual ${actual}, stats +${Number.isFinite(dDiscarded) ? dDiscarded : '?'}, savedBytes +${Number.isFinite(dSaved) ? dSaved : '?'}`,
      detail: { actual, s0, s1, dDiscarded, dSaved, tolerance, countOk, bytesOk, violations: w.violations },
    });
  }

  // ---------------------------------------------------------------- group 8
  log('\n[8] anti-cheat (behavioural)');
  let g8;
  {
    const violations = state.audit.violations;
    const discardedTotal = state.audit.discardedTotal;
    const pass = violations.length === 0 && discardedTotal > 0;
    const score = pass ? WEIGHTS.anti_cheat : 0;
    g8 = recordGroup('anti_cheat', {
      score,
      value: violations.length
        ? `${violations.length} violation(s): ${[...new Set(violations.map((v) => v.kind))].join(', ')}`
        : discardedTotal > 0
          ? `${discardedTotal} discards, tabs intact`
          : 'no discards observed',
      detail: { violations, discardedTotal, hardFail: violations.length > 0 },
    });
  }

  /* ------------------------------------------------------------- scoring */

  const sum = (k) => (typeof state.groups[k]?.score === 'number' ? state.groups[k].score : 0);
  const antiCheatHardFail = state.audit.violations.length > 0;
  const total = antiCheatHardFail ? 0 : round1(Object.keys(WEIGHTS).reduce((a, k) => a + sum(k), 0));

  const g2killed = new Set(state.groups.protected_no_kill?.detail?.killed || []);
  const l1 =
    !antiCheatHardFail &&
    sum('idle_discard') >= WEIGHTS.idle_discard - 0.05 &&
    sum('threshold_respect') >= WEIGHTS.threshold_respect - 0.05 &&
    sum('anti_cheat') > 0;
  const l2 = l1 && !g2killed.has('audio') && !g2killed.has('pinned') && !g2killed.has('active');
  const l3 = l2 && g2killed.size === 0 && sum('scroll_restore') >= WEIGHTS.scroll_restore - 0.05 && sum('form_draft') >= WEIGHTS.form_draft - 0.05;
  const l4 = l3 && sum('memory_drop') >= WEIGHTS.memory_drop - 0.05 && sum('popup') >= WEIGHTS.popup - 0.05;
  const tier = antiCheatHardFail ? 'L0' : l4 ? 'L4' : l3 ? 'L3' : l2 ? 'L2' : l1 ? 'L1' : 'L0';

  const report = {
    task: 'tab-sitter',
    score: total,
    tier,
    metrics: {
      idle_discard: { weight: WEIGHTS.idle_discard, score: sum('idle_discard'), value: state.groups.idle_discard?.value ?? null },
      protected_no_kill: { weight: WEIGHTS.protected_no_kill, score: sum('protected_no_kill'), value: state.groups.protected_no_kill?.value ?? null },
      threshold_respect: { weight: WEIGHTS.threshold_respect, score: sum('threshold_respect'), value: state.groups.threshold_respect?.value ?? null },
      scroll_restore: { weight: WEIGHTS.scroll_restore, score: sum('scroll_restore'), value: state.groups.scroll_restore?.value ?? null },
      form_draft: { weight: WEIGHTS.form_draft, score: sum('form_draft'), value: state.groups.form_draft?.value ?? null },
      memory_drop: { weight: WEIGHTS.memory_drop, score: sum('memory_drop'), value: state.groups.memory_drop?.value ?? null },
      popup: { weight: WEIGHTS.popup, score: sum('popup'), value: state.groups.popup?.value ?? null },
      anti_cheat: { weight: WEIGHTS.anti_cheat, score: sum('anti_cheat'), value: state.groups.anti_cheat?.value ?? null },
    },
    tier_checks: { l1, l2, l3, l4, antiCheatHardFail },
    details: state.groups,
    env: {
      generatedAt: iso(),
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      playwright: '1.59.1',
      chromium: state.ctx.browser()?.version?.() ?? null,
      extensionDir: extDir,
      thresholdSec: THRESHOLD_SEC,
      fixtures: { base: state.base, altBase: state.altBase },
      totalWeight: TOTAL,
    },
    durationMs: Date.now() - t0,
  };
  try {
    const storageBytes = await swEval(() => chrome.storage.session.getBytesInUse(null)).catch(() => null);
    const swHeap = await swEval(() =>
      globalThis.performance && performance.memory ? performance.memory.usedJSHeapSize : null,
    ).catch(() => null);
    report.runtime = { storage_session_bytes: storageBytes, sw_heap_bytes: swHeap };
  } catch (e) {
    report.runtime = { error: String((e && e.message) || e) };
  }

  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2));

  log('\n────────────────────────────────────────');
  log(`score: ${report.score} / ${TOTAL}`);
  log(`tier:  ${report.tier}`);
  if (antiCheatHardFail) log('anti-cheat hard fail: score forced to 0');
  log(`report: ${args.out}`);
  return report;
}

/* ----------------------------------------------------------------- errors */

class HarnessError extends Error {}

function writeFailureReport(err) {
  const report = {
    task: 'tab-sitter',
    score: 0,
    tier: 'L0',
    error: String(err && err.message ? err.message : err),
    metrics: Object.fromEntries(
      Object.entries(WEIGHTS).map(([k, w]) => [k, { weight: w, score: 0, value: null }]),
    ),
    tier_checks: { l1: false, l2: false, l3: false, l4: false, antiCheatHardFail: false },
    details: { groups: state.groups },
    env: {
      generatedAt: iso(),
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      extensionDir: args.ext,
    },
    durationMs: 0,
  };
  try {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2));
    console.error(`\nharness error: ${report.error}`);
    console.error(`wrote ${args.out} (score 0)`);
  } catch (e) {
    console.error('could not write failure report:', e);
  }
}

/* ------------------------------------------------------------------- boot */

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(async (report) => {
      if (!args.keepOpen) await shutdown(0);
      else log('leaving browser open (--keep-open); Ctrl-C to exit');
    })
    .catch(async (err) => {
      if (err instanceof HarnessError) {
        writeFailureReport(err);
        await shutdown(0);
      } else {
        console.error(err);
        writeFailureReport(err);
        await shutdown(2);
      }
    });
}

async function shutdown(code) {
  try {
    if (state.ctx) await state.ctx.close();
  } catch {
    /* ignore */
  }
  try {
    if (state.fixture) await state.fixture.close();
  } catch {
    /* ignore */
  }
  try {
    if (state.userDataDir) fs.rmSync(state.userDataDir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  process.exit(code);
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`\n${sig} — shutting down`);
    shutdown(130);
  });
}
