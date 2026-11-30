/* Tab Sitter — popup UI. Talks to the service worker over runtime messages. */

'use strict';

const $ = (id) => document.getElementById(id);

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
  if (v >= 1024 * 1024) return Math.round(v / (1024 * 1024)) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return Math.round(v) + ' B';
}

function send(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        void chrome.runtime.lastError;
        resolve(res || null);
      });
    } catch (_) {
      resolve(null);
    }
  });
}

function setStatus(text) {
  $('status').textContent = text || '';
}

function renderState(s) {
  if (!s || !s.config) return;
  const cfg = s.config;
  const st = s.stats || { discarded: 0, savedBytes: 0 };
  $('discarded').textContent = String(st.discarded || 0);
  $('saved').textContent = fmtBytes(st.savedBytes);
  $('enabled').checked = cfg.enabled !== false;
  $('protectForms').checked = cfg.protectForms !== false;
  if (document.activeElement !== $('threshold')) {
    $('threshold').value = String(cfg.thresholdSec ?? 300);
  }
  if (document.activeElement !== $('whitelist')) {
    $('whitelist').value = Array.isArray(cfg.whitelist) ? cfg.whitelist.join('\n') : '';
  }
  const p = Math.max(0, Math.min(1, Number(s.pressure) || 0));
  $('pressureBar').style.width = Math.round(p * 100) + '%';
  $('pressureText').textContent = Math.round(p * 100) + '% used';
  $('pressureTag').textContent =
    p >= 0.75 ? 'memory tight' : p >= 0.5 ? 'memory busy' : 'memory ok';
}

function readPatch() {
  const patch = {};
  patch.enabled = !!$('enabled').checked;
  patch.protectForms = !!$('protectForms').checked;
  const t = Number($('threshold').value);
  if (Number.isFinite(t) && t >= 5) patch.thresholdSec = t;
  patch.whitelist = $('whitelist')
    .value.split('\n')
    .map((x) => x.trim())
    .filter(Boolean);
  return patch;
}

async function refresh() {
  const s = await send({ type: 'ts:ui:getState' });
  renderState(s);
  return s;
}

async function save(silent) {
  const res = await send({ type: 'ts:ui:setConfig', patch: readPatch() });
  if (!silent) setStatus(res && res.ok ? 'Saved.' : 'Could not save.');
  await refresh();
  // Clear the transient message so the popup does not look stuck.
  if (!silent) setTimeout(() => setStatus(''), 1400);
}

async function init() {
  await refresh();
  $('save').addEventListener('click', () => save(false));
  $('enabled').addEventListener('change', () => save(true));
  $('protectForms').addEventListener('change', () => save(true));
  $('threshold').addEventListener('change', () => save(true));
  $('whitelist').addEventListener('change', () => save(true));
  $('scan').addEventListener('click', async () => {
    const btn = $('scan');
    btn.disabled = true;
    setStatus('Scanning…');
    const res = await send({ type: 'ts:ui:scan' });
    const n = res && res.result ? res.result.discarded : 0;
    setStatus(`Put ${n} tab${n === 1 ? '' : 's'} to sleep.`);
    await refresh();
    btn.disabled = false;
    setTimeout(() => setStatus(''), 2500);
  });
  // Keep the counters live while the popup stays open.
  setInterval(refresh, 2000);
}

init();
