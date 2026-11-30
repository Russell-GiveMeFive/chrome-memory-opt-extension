/* Tab Sitter — content script.
 *
 * Two jobs:
 *   1. answer `ts:probe` with the page's live state (scroll offset, filled form
 *      fields, playing video, JS heap) so the background scan can decide;
 *   2. on load, ask the service worker whether this URL has a pre-discard
 *      snapshot and, if so, restore the scroll offset and the form draft.
 *
 * (The background normally probes by direct injection; this listener is the
 * fallback path and keeps the extension working without extra permissions.)
 */

'use strict';

(() => {
  if (window.__tsContentLoaded) return;
  window.__tsContentLoaded = true;
  if (window.top !== window) return; // main frame only

  const hasRuntime = (() => {
    try {
      return !!(chrome && chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  })();

  /* ------------------------------------------------------------- probing */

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

  function probe() {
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

  /* ------------------------------------------------------------ restoring */

  function restoreFields(fields, onlyEmpty) {
    if (!Array.isArray(fields) || fields.length === 0) return;
    const els = Array.from(document.querySelectorAll('input, textarea, select'));
    for (const f of fields) {
      if (!f || typeof f !== 'object') continue;
      let el = null;
      if (typeof f.idx === 'number' && els[f.idx]) {
        const cand = els[f.idx];
        const nameOk = !f.name || cand.name === f.name;
        const idOk = !f.id || cand.id === f.id;
        if (nameOk && idOk) el = cand;
      }
      if (!el && f.name) {
        el = els.find((e) => e.name === f.name) || null;
      }
      if (!el && f.id) {
        el = document.getElementById(f.id);
      }
      if (!el) continue;
      try {
        if (f.type === 'checkbox' || f.type === 'radio') {
          if (typeof f.checked === 'boolean' && el.checked !== f.checked) el.checked = f.checked;
        } else if (typeof f.value === 'string') {
          if (!onlyEmpty || !el.value) {
            if (el.value !== f.value) el.value = f.value;
          }
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (_) {
        /* ignore one bad field */
      }
    }
  }

  function applyScroll(y) {
    if (!(y > 0)) return;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    window.addEventListener('wheel', cancel, { passive: true, once: true });
    window.addEventListener('touchstart', cancel, { passive: true, once: true });
    window.addEventListener('keydown', cancel, { once: true });
    const go = () => {
      if (cancelled) return;
      try {
        window.scrollTo(0, y);
      } catch (_) {
        /* ignore */
      }
    };
    go();
    for (const ms of [40, 120, 300, 700, 1400, 2600]) setTimeout(go, ms);
  }

  function applyRestore(snap) {
    if (!snap || typeof snap !== 'object') return;
    const y = Math.max(0, Math.round(Number(snap.scrollY) || 0));
    restoreFields(snap.fields, false);
    window.addEventListener(
      'load',
      () => {
        restoreFields(snap.fields, true);
        if (y > 0) {
          try {
            window.scrollTo(0, y);
          } catch (_) {
            /* ignore */
          }
        }
      },
      { once: true },
    );
    if (y > 0) applyScroll(y);
    // Belt and braces: a late layout pass can reset the offset.
    setTimeout(() => {
      restoreFields(snap.fields, true);
    }, 500);
    setTimeout(() => {
      restoreFields(snap.fields, true);
    }, 1500);
  }

  /* --------------------------------------------------------------- wiring */

  try {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return undefined;
      if (msg.type === 'ts:probe') {
        try {
          sendResponse(probe());
        } catch (e) {
          sendResponse(null);
        }
        return undefined;
      }
      if (msg.type === 'ts:restore') {
        try {
          applyRestore(msg.snapshot);
          sendResponse({ ok: true });
        } catch (_) {
          sendResponse({ ok: false });
        }
        return undefined;
      }
      return undefined;
    });
  } catch (_) {
    /* extension context gone (update/reload) */
  }

  function boot() {
    if (!hasRuntime) return;
    try {
      chrome.runtime.sendMessage({ type: 'ts:hello', url: location.href }).then(
        (res) => {
          if (res && res.snapshot) applyRestore(res.snapshot);
        },
        () => {},
      );
    } catch (_) {
      /* ignore */
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
