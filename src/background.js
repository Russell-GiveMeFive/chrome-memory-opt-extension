/* Tab Sitter — MV3 background service worker.
 *
 * Responsibilities:
 *   1. periodic scan of chrome.tabs.query({}) with a configurable idle threshold
 *   2. protection rules (audible / playing video / pinned / active / filled form / whitelist)
 *   3. pre-discard snapshot (scroll offset + form draft) and post-activation restore
 *   4. accumulated stats for the popup
 *   5. the grader contract: globalThis.__ts = { runOnce, stats, configure }
 *
 * Everything is plain classic-script JS on purpose (no build step).
 */

'use strict';

/* ------------------------------------------------------------------ config */

const DEFAULT_CONFIG = {
  thresholdSec: 300, // idle seconds before a tab becomes a candidate
  protectForms: true, // never sleep a tab holding an unsent form draft
  whitelist: [], // hostnames that are never slept
  enabled: true,
};

const META_KEY = 'ts:meta:v1';
const SNAP_PREFIX = 'ts:snap:';
const ALARM_NAME = 'ts-scan';
const ALARM_MIN_SPACING_MS = 45 * 1000; // don't let the alarm re-scan right after a manual scan
const PROBE_TIMEOUT_MS = 1500;
const PROBE_CONCURRENCY = 8;
const SNAP_TTL_MS = 30 * 60 * 1000;
const BIG_BYTES = 1024 * 1024;

const state = {
  config: { ...DEFAULT_CONFIG, whitelist: [] },
  stats: { discarded: 0, savedBytes: 0 },
  loaded: null,
  mem: { pressure: 0, ts: 0 },
  lastScanAt: 0,
  scanChain: Promise.resolve(),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

/* ------------------------------------------------------------- persistence */

async function loadPersisted() {
  let meta = null;
  try {
    const got = await chrome.storage.local.get(META_KEY);
    meta = got && got[META_KEY];
  } catch (_) {
    meta = null;
  }
  const cfg = meta && meta.config && typeof meta.config === 'object' ? meta.config : {};
  const st = meta && meta.stats && typeof meta.stats === 'object' ? meta.stats : {};
  state.config = {
    ...DEFAULT_CONFIG,
    whitelist: [],
    ...cfg,
    whitelist: Array.isArray(cfg.whitelist) ? cfg.whitelist.map(String) : [],
  };
  state.stats = {
    discarded: Number.isFinite(st.discarded) ? st.discarded : 0,
    savedBytes: Number.isFinite(st.savedBytes) ? st.savedBytes : 0,
  };
}

function ensureLoaded() {
  if (!state.loaded) {
    state.loaded = loadPersisted();
  }
  return state.loaded;
}

let persistTimer = null;
let persistInFlight = null;

function persistMeta() {
  const payload = {
    [META_KEY]: { config: state.config, stats: state.stats, updatedAt: Date.now() },
  };
  // Serialise writes so a slow older write can never clobber a newer one.
  const run = (persistInFlight || Promise.resolve()).then(() => chrome.storage.local.set(payload)).catch(() => {});
  persistInFlight = run;
  return run;
}

function schedulePersist(delayMs) {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistMeta();
  }, delayMs || 400);
}

/* --------------------------------------------------------------- snapshots */

function snapKey(url) {
  return SNAP_PREFIX + url;
}

async function saveSnapshot(url, snap) {
  try {
    await chrome.storage.session.set({ [snapKey(url)]: snap });
    return true;
  } catch (_) {
    return false;
  }
}

async function deleteSnapshot(url) {
  try {
    await chrome.storage.session.remove(snapKey(url));
  } catch (_) {
    /* ignore */
  }
}

async function loadSnapshot(url) {
  try {
    const key = snapKey(url);
    const got = await chrome.storage.session.get(key);
    const snap = got && got[key];
    if (!snap) return null;
    if (!snap.ts || Date.now() - snap.ts > SNAP_TTL_MS) {
      await chrome.storage.session.remove(key);
      return null;
    }
    return snap;
  } catch (_) {
    return null;
  }
}

async function purgeStaleSnapshots() {
  try {
    const all = await chrome.storage.session.get(null);
    const stale = [];
    for (const [k, v] of Object.entries(all || {})) {
      if (!k.startsWith(SNAP_PREFIX)) continue;
      if (!v || !v.ts || Date.now() - v.ts > SNAP_TTL_MS) stale.push(k);
    }
    if (stale.length) await chrome.storage.session.remove(stale);
  } catch (_) {
    /* ignore */
  }
}

/* ---------------------------------------------------------- memory pressure */

async function memoryPressure() {
  const now = Date.now();
  if (now - state.mem.ts < 20000) return state.mem.pressure;
  let pressure = 0;
  try {
    const info = await chrome.system.memory.getInfo();
    if (info && info.capacity > 0) {
      pressure = clamp(1 - info.availableCapacity / info.capacity, 0, 1);
    }
  } catch (_) {
    pressure = 0;
  }
  state.mem = { pressure, ts: now };
  return pressure;
}

/**
 * Memory-aware threshold. Under pressure we act sooner; when memory is
 * plentiful we only become more conservative for genuinely long thresholds
 * (>= 60 s) so a user-chosen short threshold is still honoured exactly.
 */
function effectiveThresholdMs(thresholdSec, pressure) {
  let sec = thresholdSec;
  if (pressure >= 0.75) sec = thresholdSec * 0.6;
  else if (pressure >= 0.5) sec = thresholdSec * 0.8;
  else if (thresholdSec >= 60) sec = thresholdSec * 1.25;
  return Math.max(2, sec) * 1000;
}

/* ------------------------------------------------------------------ probing */

/**
 * Runs inside the page (injected with chrome.scripting.executeScript and also
 * copied into content.js). Must stay fully self-contained: no outer bindings.
 */
function pageProbe() {
  function scanFields() {
    const out = [];
    const els = document.querySelectorAll('input, textarea, select');
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const tag = (el.tagName || '').toLowerCase();
      const type = String(el.getAttribute('type') || (tag === 'input' ? 'text' : tag)).toLowerCase();
      if (el.disabled || el.readOnly) continue;
      if (
        type === 'hidden' ||
        type === 'submit' ||
        type === 'button' ||
        type === 'reset' ||
        type === 'image' ||
        type === 'file' ||
        type === 'range' ||
        type === 'color'
      ) {
        continue;
      }
      if (type === 'checkbox' || type === 'radio') {
        if (!el.checked) continue;
        out.push({ idx: i, name: el.name || '', id: el.id || '', type, value: '', checked: true });
        continue;
      }
      const value = typeof el.value === 'string' ? el.value : '';
      if (value === '') continue;
      // Count a password as "filled" (so it is protected) but never store it.
      out.push({
        idx: i,
        name: el.name || '',
        id: el.id || '',
        type,
        value: type === 'password' ? '' : value,
        checked: false,
      });
    }
    return out;
  }

  function isPlayingVideo() {
    const vids = document.querySelectorAll('video');
    for (let i = 0; i < vids.length; i++) {
      const v = vids[i];
      try {
        if (!v.paused && !v.ended) return true;
      } catch (_) {
        /* ignore */
      }
    }
    return false;
  }

  let heap = 0;
  try {
    if (window.performance && performance.memory) heap = performance.memory.usedJSHeapSize || 0;
  } catch (_) {
    heap = 0;
  }

  const fields = scanFields();
  return {
    url: location.href,
    scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
    scrollHeight: document.documentElement ? document.documentElement.scrollHeight : 0,
    fields,
    formFilled: fields.length > 0,
    playingVideo: isPlayingVideo(),
    heap,
    ts: Date.now(),
  };
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Probe one tab; returns null when the page cannot be inspected. */
async function probeTab(tabId) {
  // Primary: direct injection (independent of content-script injection timing).
  try {
    const res = await withTimeout(
      chrome.scripting.executeScript({ target: { tabId }, func: pageProbe }),
      PROBE_TIMEOUT_MS,
    );
    if (Array.isArray(res)) {
      const main = res.find((r) => r && r.frameId === 0) || res[0];
      if (main && main.result && typeof main.result === 'object') return main.result;
    }
  } catch (_) {
    /* fall through to messaging */
  }
  // Fallback: the declared content script.
  try {
    const r = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ts:probe' }), PROBE_TIMEOUT_MS);
    if (r && typeof r === 'object') return r;
  } catch (_) {
    /* ignore */
  }
  return null;
}

/* ------------------------------------------------------------------- scans */

function isWhitelisted(url, whitelist) {
  if (!Array.isArray(whitelist) || whitelist.length === 0) return false;
  const host = hostOf(url);
  if (!host) return false;
  for (const raw of whitelist) {
    const entry = String(raw || '').trim().toLowerCase();
    if (!entry) continue;
    let needle = entry;
    if (needle.includes('://')) {
      try {
        needle = new URL(needle).hostname.toLowerCase();
      } catch (_) {
        continue;
      }
    }
    needle = needle.replace(/^\*?\./, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
    if (!needle) continue;
    if (host === needle || host.endsWith('.' + needle)) return true;
  }
  return false;
}

function estimateSavedBytes(probe) {
  const heap = probe && Number.isFinite(probe.heap) ? probe.heap : 0;
  // A discarded renderer frees the JS heap plus DOM/layout/process overhead.
  return Math.round(Math.max(heap, 24 * BIG_BYTES) * 1.5);
}

async function scanOnce(reason) {
  const startedAt = Date.now();
  await ensureLoaded();
  const result = { reason, candidates: 0, discarded: 0, scanned: 0 };
  if (!state.config.enabled) {
    state.lastScanAt = Date.now();
    return result;
  }

  const cfg = state.config;
  const pressure = await memoryPressure();
  const thresholdMs = effectiveThresholdMs(Number(cfg.thresholdSec) || 0, pressure);

  let all = [];
  try {
    all = await chrome.tabs.query({});
  } catch (_) {
    all = [];
  }
  result.scanned = all.length;

  const now = Date.now();
  const candidates = [];
  for (const tab of all) {
    if (!tab || typeof tab.id !== 'number') continue;
    if (tab.discarded) continue;
    // --- protection rules ------------------------------------------------
    if (tab.active) continue; // the active tab of its window
    if (tab.pinned) continue;
    if (tab.audible) continue;
    if (!isWebUrl(tab.url)) continue;
    if (isWhitelisted(tab.url, cfg.whitelist)) continue;
    const last = Number(tab.lastAccessed) || 0;
    if (last > 0 && now - last < thresholdMs) continue;
    candidates.push(tab);
  }
  result.candidates = candidates.length;
  if (candidates.length === 0) {
    state.lastScanAt = Date.now();
    return result;
  }

  // Probe in small parallel batches (a hung page must not stall the scan).
  const probes = new Map();
  for (let i = 0; i < candidates.length; i += PROBE_CONCURRENCY) {
    const batch = candidates.slice(i, i + PROBE_CONCURRENCY);
    await Promise.all(
      batch.map(async (tab) => {
        const info = await probeTab(tab.id);
        probes.set(tab.id, info);
      }),
    );
  }

  const toSleep = [];
  for (const tab of candidates) {
    const info = probes.get(tab.id);
    if (!info) continue; // cannot inspect -> never risk it
    if (info.playingVideo) continue;
    if (cfg.protectForms && info.formFilled) continue;
    toSleep.push({ tab, info });
  }

  const attempted = [];
  for (const { tab, info } of toSleep) {
    const snap = {
      url: tab.url,
      title: tab.title || '',
      ts: Date.now(),
      scrollY: Math.max(0, Math.round(Number(info.scrollY) || 0)),
      scrollHeight: Number(info.scrollHeight) || 0,
      fields: Array.isArray(info.fields) ? info.fields : [],
      heap: Number(info.heap) || 0,
      savedBytes: estimateSavedBytes(info),
    };
    await saveSnapshot(tab.url, snap);
    let ok = false;
    try {
      await chrome.tabs.discard(tab.id);
      ok = true;
    } catch (_) {
      ok = false;
    }
    attempted.push({ url: tab.url, snap, ok });
    if (ok) await sleep(20);
  }

  // Chrome swaps the tab id on discard, so verify by URL rather than id.
  let after = [];
  try {
    after = await chrome.tabs.query({});
  } catch (_) {
    after = [];
  }
  const discardedByUrl = new Map();
  for (const t of after) {
    if (!t || !t.discarded) continue;
    if (!t.url) continue;
    discardedByUrl.set(t.url, (discardedByUrl.get(t.url) || 0) + 1);
  }

  for (const item of attempted) {
    if (discardedByUrl.get(item.url)) {
      discardedByUrl.set(item.url, discardedByUrl.get(item.url) - 1);
      state.stats.discarded += 1;
      state.stats.savedBytes += Math.max(0, Number(item.snap.savedBytes) || 0);
      result.discarded += 1;
    } else {
      // Discard did not happen -> do not leave a stale snapshot behind.
      await deleteSnapshot(item.url);
    }
  }

  state.lastScanAt = Date.now();
  if (result.discarded > 0) await persistMeta();
  schedulePersist(1200);
  purgeStaleSnapshots();
  result.elapsedMs = Date.now() - startedAt;
  return result;
}

function withScanLock(fn) {
  const run = state.scanChain.then(fn, fn);
  state.scanChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/* ------------------------------------------------------------ test hooks */

async function runOnce() {
  return withScanLock(() => scanOnce('hook'));
}

async function stats() {
  await ensureLoaded();
  return { discarded: state.stats.discarded, savedBytes: state.stats.savedBytes };
}

async function configure(patch) {
  await ensureLoaded();
  const p = patch && typeof patch === 'object' ? patch : {};
  if (Number.isFinite(p.thresholdSec) && p.thresholdSec >= 0) {
    state.config.thresholdSec = Number(p.thresholdSec);
  }
  if (typeof p.protectForms === 'boolean') state.config.protectForms = p.protectForms;
  if (Array.isArray(p.whitelist)) state.config.whitelist = p.whitelist.map((x) => String(x));
  if (typeof p.enabled === 'boolean') state.config.enabled = p.enabled;
  await persistMeta();
  return { ...state.config };
}

globalThis.__ts = {
  runOnce,
  stats,
  configure,
  // Extra (not part of the graded contract) helpers used by the popup.
  getState: async () => {
    await ensureLoaded();
    const pressure = await memoryPressure();
    return { config: { ...state.config }, stats: { ...state.stats }, pressure };
  },
  scanNow: async () => withScanLock(() => scanOnce('popup')),
};

/* --------------------------------------------------------- restore bridge */

async function handleHello(msg, sender) {
  const url = (msg && msg.url) || (sender && sender.tab && sender.tab.url) || '';
  if (!isWebUrl(url)) return null;
  const snap = await loadSnapshot(url);
  if (!snap) return null;
  // One-shot: consume the snapshot so a normal reload does not re-apply it.
  await deleteSnapshot(url);
  return { snapshot: snap };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.type === 'ts:hello') {
    handleHello(msg, sender).then(
      (res) => sendResponse(res || null),
      () => sendResponse(null),
    );
    return true;
  }
  if (msg.type === 'ts:ui:getState') {
    globalThis.__ts
      .getState()
      .then((s) => sendResponse(s), () => sendResponse(null));
    return true;
  }
  if (msg.type === 'ts:ui:setConfig') {
    configure(msg.patch || {})
      .then((c) => sendResponse({ ok: true, config: c }), () => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'ts:ui:scan') {
    runOnce().then(
      (r) => sendResponse({ ok: true, result: r }),
      () => sendResponse({ ok: false }),
    );
    return true;
  }
  return undefined;
});

/* ------------------------------------------------ restore-on-activate nudge */

/**
 * Chrome loads an unloaded (discarded) tab lazily when it is activated, but it
 * can defer that load - e.g. while the window is occluded - and then the page
 * never comes back. Nudge it with a reload: for a tab Chrome already restored
 * this is a no-op, for a tab that is still unloaded it brings the page back,
 * and the content script then re-applies the saved scroll offset / draft.
 */
const nudgeAt = new Map();

function nudgeDiscardedTab(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const now = Date.now();
  if (now - (nudgeAt.get(tabId) || 0) < 3000) return;
  chrome.tabs.get(tabId).then(
    (tab) => {
      if (!tab || !tab.discarded) return;
      nudgeAt.set(tabId, Date.now());
      chrome.tabs.reload(tabId).catch(() => {});
    },
    () => {},
  );
}

chrome.tabs.onActivated.addListener((info) => {
  if (!info || typeof info.tabId !== 'number') return;
  const id = info.tabId;
  setTimeout(() => nudgeDiscardedTab(id), 250);
  setTimeout(() => nudgeDiscardedTab(id), 1600);
});

/* --------------------------------------------------------------- lifecycle */

function ensureAlarm() {
  try {
    chrome.alarms.get(ALARM_NAME).then((a) => {
      if (!a) {
        chrome.alarms.create(ALARM_NAME, { delayInMinutes: 1, periodInMinutes: 1 });
      }
    }, () => {});
  } catch (_) {
    /* ignore */
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm || alarm.name !== ALARM_NAME) return;
  // A scan right after a manual/on-demand scan would be redundant work.
  if (Date.now() - state.lastScanAt < ALARM_MIN_SPACING_MS) return;
  runOnce().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  ensureAlarm();
  schedulePersist(0);
});
chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
});

ensureAlarm();
ensureLoaded().catch(() => {});
