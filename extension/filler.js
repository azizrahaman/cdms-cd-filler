/*
 * CDMS CD Filler — prototype v0.2 (content script)
 *
 * v0.2 changes (from the first live Diagnostics report, page 2031):
 *  - Field ids are now pinned from the real page:
 *      serial P2031_ACTION_NO, time P2031_ACTION_TIME, place P2031_ACTION_PLACE,
 *      brief  P2031_ACTION_BRIEF, detail P2031_ACTION_DETAIL,
 *      Save button P2031_CREATE, Detail Refresh P465_DETAIL_REFRESH,
 *      header P2031_CD_NO / P2031_CD_DATE_NEW / P2031_PO_VISIT_DATE / P2031_PO_VISIT_TIME.
 *    (Bengali-label lookup remains as a fallback.)
 *  - The বিস্তারিত এন্ট্রি editor is NOT CKEditor — v0.1's generic iframe write
 *    did not stick and the field stayed empty. v0.2 sets the content through
 *    the platform APIs in order (TinyMCE -> APEX item API -> CKEditor ->
 *    scoped iframe -> textarea) and READS BACK the editor content to verify
 *    the text actually landed before claiming success.
 *  - Description paragraphs are built justified (text-align: justify) and the
 *    Remove Format / Justify editor commands are also attempted; the log says
 *    honestly which of them could be confirmed.
 *
 * Hard safety rules (enforced in code):
 *  - NEVER clicks Confirm CD, Send to Court, Delete or similar final actions.
 *  - Dry-run (default OFF — Aziz's decision 2026-11-13; tick the box to
 *    use it) fills only the first entry and never Saves.
 *  - Fully offline; runs inside the officer's own logged-in session.
 */
(function () {
  'use strict';
  if (window.__cdfInstalled) return;
  window.__cdfInstalled = true;

  var P = window.CDFParser;
  var CV = window.CDFConvert;
  var BLOCKED = /confirm|send|court|delete|কোর্ট|প্রেরণ|ফাইনাল/i;
  var ID = {
    serial: 'P2031_ACTION_NO', time: 'P2031_ACTION_TIME', place: 'P2031_ACTION_PLACE',
    brief: 'P2031_ACTION_BRIEF', detail: 'P2031_ACTION_DETAIL',
    save: 'P2031_CREATE', refresh: 'P465_DETAIL_REFRESH'
  };

  /* ---------------- helpers ---------------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function norm(s) {
    return String(s || '')
      // Bengali nukta letters exist in two encodings (e.g. য় = U+09DF, or
      // য + ় = U+09AF U+09BC). Pages mix them per field, which silently
      // broke label matching for "আনুমানিক বয়স" (v1.2–v1.4). Normalise
      // both sides of every comparison to the composed forms.
      .replace(/য\u09BC/g, '\u09DF').replace(/ড\u09BC/g, '\u09DC').replace(/ঢ\u09BC/g, '\u09DD')
      .replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function visible(el) { return !!el && !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length); }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function stripTags(html) { var d = document.createElement('div'); d.innerHTML = html || ''; return d.textContent || ''; }

  /* Probe comparison with whitespace collapsed on both sides (v1.9.2):
     a multi-paragraph body's probe can contain '\n' while the editor's
     text has spaces/paragraph gaps — without this, verification reports
     a false "বসানো যায়নি" for text that did land. */
  function probeHit(text, probe) {
    return String(text || '').replace(/\s+/g, ' ').indexOf(String(probe || '').replace(/\s+/g, ' ')) >= 0;
  }

  function setNativeValue(el, value) {
    if (!el) return false;
    el.focus();
    if (el.tagName === 'SELECT') {
      el.value = String(value);
    } else {
      var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value); else el.value = value;
    }
    ['input', 'change', 'blur'].forEach(function (t) { el.dispatchEvent(new Event(t, { bubbles: true })); });
    if (window.jQuery) { try { window.jQuery(el).trigger('change'); } catch (e) {} }
    return true;
  }

  /* Fire input/change on an element whose value was set directly (used by
     the 5899 mobile-type fallback when the bridge setItem fails). */
  function fireChange(el) {
    if (!el) return;
    ['input', 'change', 'blur'].forEach(function (t) { try { el.dispatchEvent(new Event(t, { bubbles: true })); } catch (e) {} });
    if (window.jQuery) { try { window.jQuery(el).trigger('change'); } catch (e) {} }
  }

  function setItemById(id, value) {
    var el = document.getElementById(id);
    if (el) return setNativeValue(el, value);
    if (window.apex && window.apex.item) { try { window.apex.item(id).setValue(value); return true; } catch (e) {} }
    return false;
  }

  function findByLabel(keywords) {
    var labels = $all('label');
    for (var i = 0; i < labels.length; i++) {
      var txt = norm(labels[i].textContent);
      for (var k = 0; k < keywords.length; k++) {
        if (txt.indexOf(norm(keywords[k])) >= 0) {
          var id = labels[i].getAttribute('for');
          if (id) { var byId = document.getElementById(id); if (byId) return byId; }
          var wrap = labels[i].closest('td, div, li, tr');
          var ctl = wrap ? wrap.querySelector('input, select, textarea') : null;
          if (ctl) return ctl;
        }
      }
    }
    return null;
  }

  function findButtonByText(wanted, root) {
    var btns = $all('button, input[type="button"], input[type="submit"]', root || document);
    for (var i = 0; i < btns.length; i++) {
      var t = norm(btns[i].textContent || btns[i].value);
      if (t.toLowerCase() === wanted.toLowerCase() && visible(btns[i])) return btns[i];
    }
    return null;
  }

  function safeClick(btn, what) {
    if (!btn) throw new Error(what + ' বাটন পাওয়া যায়নি');
    var t = norm(btn.textContent || btn.value);
    if (BLOCKED.test(t)) throw new Error('নিরাপত্তা: "' + t + '" বাটন চাপা নিষেধ — থামানো হলো');
    btn.click();
  }

  /* ---------------- entry form fields ---------------- */
  function entryFields() {
    return {
      serial: document.getElementById(ID.serial) || findByLabel(['লিপিবদ্ধ করণের নং']),
      time: document.getElementById(ID.time) || findByLabel(['লিপিবদ্ধ করণের সময়', 'লিপিবদ্ধ করণের সময়']),
      place: document.getElementById(ID.place) || findByLabel(['লিপিবদ্ধকরণের স্থান']),
      title: document.getElementById(ID.brief) || findByLabel(['লিপিবদ্ধকরণের সারাংশ', 'সারাংশ'])
    };
  }

  /* ---------------- detail editor ---------------- */
  function justifiedHtml(text) {
    return String(text).split(/\n+/).filter(function (s) { return s.trim(); }).map(function (line) {
      return '<p style="text-align: justify;">' + esc(line.trim()) + '</p>';
    }).join('');
  }

  /*
   * v0.4: the page has TWO rich-text editors — the header's
   * P2031_ENTRY_BY_DETAIL (IO details) comes first in the DOM, and v0.2's
   * document-wide iframe search wrote into THAT one and verified against it,
   * while the visible বিস্তারিত এন্ট্রি editor (P2031_ACTION_DETAIL) stayed
   * empty. v0.4 therefore targets P2031_ACTION_DETAIL by identity only:
   * its TinyMCE instance / APEX item / its own "<id>_ifr" iframe / an iframe
   * inside its own item container — never a page-wide first match. Every
   * attempt is verified, then re-verified after a pause (an editor that
   * re-syncs from its model can wipe a raw DOM write on focus).
   */
  /* Talk to bridge.js (MAIN world) via CustomEvents on document. */
  var cdfReqSeq = 0;
  function bridgeCall(action, payload, timeoutMs) {
    return new Promise(function (resolve) {
      var id = 'cdf' + (++cdfReqSeq) + '_' + Date.now();
      var done = false;
      function onResp(ev) {
        var d = ev && ev.detail;
        if (!d || d.id !== id) return;
        done = true;
        document.removeEventListener('cdf-bridge-response', onResp);
        resolve(d.result || null);
      }
      document.addEventListener('cdf-bridge-response', onResp);
      try {
        document.dispatchEvent(new CustomEvent('cdf-bridge-request', { detail: { id: id, action: action, payload: payload || {} } }));
      } catch (e) { /* listener timeout will resolve null */ }
      setTimeout(function () {
        if (!done) { document.removeEventListener('cdf-bridge-response', onResp); resolve(null); }
      }, timeoutMs || 6000);
    });
  }

  async function detailSet(text) {
    var html = justifiedHtml(text);
    var probe = text.trim().slice(0, 18);
    var res = { set: false, method: '-', cleared: false, justified: false, attempts: [] };

    function has(v) { try { return probeHit(stripTags(v || ''), probe); } catch (e) { return false; } }

    // 0) MAIN-world bridge (v0.6): apex.item setValue from the page's own JS
    // world — the method Aziz's own extension proves, and the only setter
    // shown live to survive a Save. bridge.js lives in the MAIN world.
    try {
      var bridged = await bridgeCall('setDetail', { html: html, probe: probe });
      if (bridged) {
        (bridged.info || []).forEach(function (s) { res.attempts.push('bridge: ' + s); });
        if (bridged.ok) {
          res.set = true; res.method = bridged.method; res.justified = true;
          res.attempts.push('bridge: ' + bridged.method + ' — যাচাই হয়েছে');
          return res;
        }
        res.attempts.push('bridge: ব্যর্থ');
      } else res.attempts.push('bridge: সাড়া নেই');
    } catch (e) { res.attempts.push('bridge: এরর'); }

    // 1) TinyMCE instance bound to the exact item id
    try {
      if (window.tinymce && window.tinymce.get) {
        var ed = window.tinymce.get(ID.detail);
        if (ed) {
          ed.setContent(html);
          try { ed.execCommand('SelectAll'); ed.execCommand('RemoveFormat'); res.cleared = true; } catch (e) {}
          try { ed.execCommand('SelectAll'); ed.execCommand('JustifyFull'); } catch (e) {}
          try { ed.undoManager && ed.undoManager.add(); } catch (e) {}
          await sleep(300);
          res.set = has(ed.getContent());
          res.justified = /justify/i.test(ed.getContent() || '');
          res.method = 'TinyMCE';
          res.attempts.push('TinyMCE: ' + (res.set ? 'যাচাই হয়েছে' : 'ব্যর্থ'));
          if (res.set) return res;
        } else res.attempts.push('TinyMCE: instance নেই');
      } else res.attempts.push('TinyMCE: লাইব্রেরি নেই');
    } catch (e) { res.attempts.push('TinyMCE: এরর'); }

    // 2) APEX item API for the exact item
    try {
      if (window.apex && window.apex.item) {
        var item = window.apex.item(ID.detail);
        if (item && item.setValue) {
          item.setValue(html);
          await sleep(300);
          res.set = has(item.getValue());
          res.method = 'APEX item API';
          res.justified = res.set;
          res.attempts.push('APEX API: ' + (res.set ? 'যাচাই হয়েছে' : 'ব্যর্থ'));
          if (res.set) return res;
        } else res.attempts.push('APEX API: item নেই');
      } else res.attempts.push('APEX API: apex নেই');
    } catch (e) { res.attempts.push('APEX API: এরর'); }

    // 3) CKEditor instance for the exact item id
    try {
      if (window.CKEDITOR && window.CKEDITOR.instances && window.CKEDITOR.instances[ID.detail]) {
        var inst = window.CKEDITOR.instances[ID.detail];
        inst.setData(html);
        try { inst.execCommand('selectAll'); inst.execCommand('removeFormat'); res.cleared = true; } catch (e) {}
        try { inst.execCommand('selectAll'); inst.execCommand('justifyblock'); } catch (e) {}
        try { inst.updateElement(); } catch (e) {}
        await sleep(300);
        res.set = has(inst.getData());
        res.justified = /justify/i.test(inst.getData() || '');
        res.method = 'CKEditor';
        res.attempts.push('CKEditor: ' + (res.set ? 'যাচাই হয়েছে' : 'ব্যর্থ'));
        if (res.set) return res;
      }
    } catch (e) { res.attempts.push('CKEditor: এরর'); }

    // 4) The item's OWN editor iframe: id "<itemId>_ifr", else an iframe inside
    //    the item element's own container (walk up from the element itself).
    try {
      var frame = document.getElementById(ID.detail + '_ifr');
      var how = 'id=_ifr';
      if (!frame) {
        var el = document.getElementById(ID.detail);
        var node = el;
        for (var up = 0; node && up < 6 && !frame; up++) {
          node = node.parentElement;
          if (node) { var cand = node.querySelector('iframe'); if (cand) { frame = cand; how = 'container'; } }
        }
      }
      if (frame) {
        var doc = null;
        try { doc = frame.contentDocument; } catch (e) {}
        if (doc && doc.body) {
          // v0.5: go through the editing pipeline (selectAll + insertHTML),
          // like real typing — a raw innerHTML write is discarded by the
          // component at save time (proven live 2026-11-09).
          try {
            frame.focus();
            doc.body.focus();
            var okIns = false;
            try {
              doc.execCommand('selectAll', false, null);
              okIns = doc.execCommand('insertHTML', false, html);
            } catch (e) {}
            if (!okIns || !probeHit(doc.body.innerText, probe)) {
              doc.body.innerHTML = html; // fallback only
            }
            var sel2 = doc.getSelection();
            if (sel2) {
              sel2.selectAllChildren(doc.body);
              res.cleared = !!doc.execCommand('removeFormat', false, null);
              sel2.selectAllChildren(doc.body);
              doc.execCommand('justifyFull', false, null);
            }
            try {
              doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keyup', { bubbles: true }));
              doc.body.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
            } catch (e) {}
          } catch (e) {}
          await sleep(900); // catch an editor that wipes DOM writes on sync/focus
          res.set = probeHit(doc.body.innerText, probe);
          res.justified = /justify/i.test(doc.body.innerHTML || '');
          res.method = 'iframe (' + how + ', id=' + (frame.id || '-') + ')';
          res.attempts.push(res.method + ': ' + (res.set ? 'যাচাই হয়েছে' : 'ব্যর্থ'));
          if (res.set) return res;
        } else res.attempts.push('iframe: body পাওয়া যায়নি');
      } else res.attempts.push('iframe: নিজস্ব iframe নেই');
    } catch (e) { res.attempts.push('iframe: এরর'); }

    // 5) Raw textarea value (last resort — the item may submit from it)
    var el5 = document.getElementById(ID.detail);
    if (el5 && (el5.tagName === 'TEXTAREA' || el5.tagName === 'INPUT')) {
      setNativeValue(el5, text);
      res.set = probeHit(el5.value, probe);
      res.method = 'textarea (সরাসরি)';
      res.attempts.push('textarea: ' + (res.set ? 'মান বসেছে' : 'ব্যর্থ'));
    }
    return res;
  }

  /* ---------------- saved-list verification ---------------- */
  function savedListText() {
    var best = '';
    $all('table').forEach(function (el) {
      var t = el.innerText || '';
      if (t.indexOf('লিপিবদ্ধকরণের সারাংশ') >= 0 && t.length > best.length) best = t;
    });
    return best;
  }

  /* v1.9.2: an entry counts as saved only when ONE row of the saved list
     carries its title AND its time together. (The old check matched the
     title prefix and the time independently anywhere in the whole list,
     so an entry could be skipped as "আগেই ছিল" because another entry
     shared its title prefix and some entry shared its time.) Digits are
     normalised to English and both '.' and ':' time separators are
     accepted, since the list's rendering is not pinned. If the row starts
     with a number, it must be this entry's serial. */
  function entryIsSaved(entry) {
    var text = savedListText();
    if (!text) return false;
    var titleKey = entry.title.slice(0, 10);
    var timeDot = entry.time ? entry.time.replace(':', '.') : '';
    var lines = text.split(/\n+/);
    for (var i = 0; i < lines.length; i++) {
      var L = P.bnToEn(lines[i]);
      if (L.indexOf(titleKey) < 0) continue;
      if (entry.time && L.indexOf(entry.time) < 0 && L.indexOf(timeDot) < 0) continue;
      var firstNum = L.match(/^\s*(\d{1,3})\b/);
      if (firstNum && parseInt(firstNum[1], 10) !== entry.serial) continue;
      return true;
    }
    return false;
  }

  async function waitSaved(entry, timeoutMs) {
    var end = Date.now() + timeoutMs;
    var refreshed = false;
    while (Date.now() < end) {
      if (entryIsSaved(entry)) return true;
      var s = document.getElementById(ID.serial);
      if (s && String(s.value) === String(entry.serial + 1)) return true;
      if (!refreshed && Date.now() > end - timeoutMs / 2) {
        var rb = document.getElementById(ID.refresh);
        if (rb) { try { safeClick(rb, 'Detail Refresh'); } catch (e) {} }
        refreshed = true;
      }
      await sleep(700);
    }
    return entryIsSaved(entry);
  }

  /* ---------------- panel ---------------- */
  var state = { parsed: null, running: false, stop: false };

  /* Compact status line (v1.0): one short message at a time, no big log box.
     Full detail still goes to the browser console for troubleshooting. */
  function bnNum(n) { return String(n).replace(/\d/g, function (d) { return '০১২৩৪৫৬৭৮৯'[+d]; }); }
  /* v1.10: the status line shows one message, but the last 40 messages
     are kept in a history (session storage) and shown under "লগ" — page
     loads no longer wipe what the filler said. */
  var logHist = [];
  function renderLog() {
    var box = $('#cdf-logbox');
    if (!box) return;
    box.innerHTML = '';
    logHist.forEach(function (it) {
      var d = document.createElement('div');
      d.textContent = it;
      box.appendChild(d);
    });
    box.scrollTop = box.scrollHeight;
  }
  function log(msg) {
    var el = $('#cdf-status');
    if (el) {
      el.textContent = msg;
      el.classList.toggle('cdf-err', /^(❌|⚠)/.test(msg));
    }
    try {
      var now = new Date();
      var hh = ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2) + ':' + ('0' + now.getSeconds()).slice(-2);
      logHist.push(hh + '  ' + msg);
      if (logHist.length > 40) logHist = logHist.slice(-40);
      storeSet('cdf_log_v1', JSON.stringify(logHist));
      renderLog();
    } catch (e) {}
    try { console.log('[CD Filler] ' + msg); } catch (e) {}
  }
  function buildChips(entries) {
    var box = $('#cdf-progress');
    if (!box) return;
    box.innerHTML = '';
    (entries || []).forEach(function (e) {
      var c = document.createElement('span');
      c.className = 'cdf-chip';
      c.id = 'cdf-chip-' + e.serial;
      c.textContent = bnNum(e.serial);
      c.title = 'এই এন্ট্রি আবার ভরতে চাপুন';
      c.addEventListener('click', function () { retryEntry(e.serial); });
      box.appendChild(c);
    });
  }
  function markChip(serial, cls) {
    var c = document.getElementById('cdf-chip-' + serial);
    if (!c) return;
    c.classList.remove('cdf-active', 'cdf-done', 'cdf-fail');
    if (cls) c.classList.add(cls);
    c.textContent = bnNum(serial) + (cls === 'cdf-done' ? ' ✓' : (cls === 'cdf-fail' ? ' ✗' : ''));
  }

  /* The panel stays minimised everywhere; it auto-expands ONLY on the
     CD entry/edit page (APEX page 2031, "কেস ডায়েরী এন্ট্রি/এডিট ফরম").
     The header pill can be clicked to open/close it manually on any page. */
  function isEntryPage() {
    if (/f\?p=\d+:2031:/.test(location.href)) return true;
    return (document.title || '').indexOf('এন্ট্রি/এডিট') >= 0;
  }

  function setMinimized(min) {
    var wrap = $('#cdf-panel'), body = $('#cdf-body'), btn = $('#cdf-min');
    if (!wrap || !body || !btn) return;
    body.style.display = min ? 'none' : '';
    wrap.classList.toggle('cdf-min', !!min);
    btn.textContent = min ? '+' : '–';
  }

  /* v1.9.3 privacy: the CD draft and the witness block hold case details
     (names, statements, addresses) and used to sit in plain localStorage
     on the CDMS origin, surviving logout on a shared office PC. They now
     live in chrome.storage.session — kept across page loads and reloads
     within this browser session, wiped when the browser closes. The
     PGID alone stays in localStorage: it is only a 5-char code and must
     survive across sittings. On a Chrome too old for storage.session,
     the old localStorage path is used unchanged. Any residue an older
     version left in localStorage is wiped when the session store loads. */
  /* v1.11.4: the old sessAvail() only proved the session object EXISTS.
     On a Chrome where storage.session is not actually usable from a
     content script, every set/get failed silently (lastError was never
     checked) while the object check kept the localStorage fallback from
     ever engaging — and sessInit still wiped the localStorage copies on
     every load. Net effect: draft/witness/log vanished at EVERY page
     change (Aziz's report, 2026-12-01: the loaded 161 block kept
     disappearing between the ব্যক্তি এন্ট্রি / ব্যক্তি যোগ / জবানবন্দি
     pages). sessInit now PROBES the store with a write+read round-trip
     and trusts session mode only when the probe verifies; otherwise the
     whole page life uses localStorage, like the old-Chrome path. */
  var sessMirror = {}, sessReady = false, sessMode = 'local';
  function sessRaw() { try { return (window.chrome && chrome.storage && chrome.storage.session) || null; } catch (e) { return null; } }
  function sessLastError() { try { return !!(window.chrome && chrome.runtime && chrome.runtime.lastError); } catch (e) { return false; } }
  function sessInit(done) {
    var finish = function () { if (done) done(); };
    var raw = sessRaw();
    if (!raw) { sessMode = 'local'; sessReady = true; finish(); return; }
    var token = 'probe-' + Date.now() + '-' + Math.floor(Math.random() * 1e9);
    try {
      raw.set({ cdf_probe_v1: token }, function () {
        if (sessLastError()) { sessMode = 'local'; sessReady = true; finish(); return; }
        try {
          raw.get(['cdf_probe_v1', 'cdf_draft_v1', 'cdf_wit_v1', 'cdf_log_v1'], function (items) {
            if (sessLastError() || !items || items.cdf_probe_v1 !== token) {
              sessMode = 'local'; sessReady = true; finish(); return;
            }
            sessMode = 'session';
            sessMirror = items || {};
            delete sessMirror.cdf_probe_v1;
            sessReady = true;
            try { raw.remove('cdf_probe_v1'); } catch (e) {}
            try { localStorage.removeItem('cdf_draft_v1'); localStorage.removeItem('cdf_wit_v1'); } catch (e) {}
            finish();
          });
        } catch (e) { sessMode = 'local'; sessReady = true; finish(); }
      });
    } catch (e) { sessMode = 'local'; sessReady = true; finish(); }
  }
  function storeGet(key) {
    if (sessMode === 'session') return sessReady ? (sessMirror[key] || null) : null;
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function storeSet(key, val) {
    if (sessMode === 'session') {
      sessMirror[key] = val;
      try { var o = {}; o[key] = val; sessRaw().set(o); } catch (e) {}
      return;
    }
    try { localStorage.setItem(key, val); } catch (e) {}
  }
  function storeRemove(key) {
    if (sessMode === 'session') {
      delete sessMirror[key];
      try { sessRaw().remove(key); } catch (e) {}
      return;
    }
    try { localStorage.removeItem(key); } catch (e) {}
  }

  /* v1.11.8 keep-alive (Aziz's request, 2026-12-09): CDMS (APEX) kills the
     session after ~5 idle minutes — even while the officer is busy in
     another tab. While any CDMS tab is open, re-read the current page in
     the background every 2.5 minutes so the server keeps seeing activity.
     Read-only GET of the page he is already on: it never clicks, submits
     or sends anything. Toggle in ⚙ সেটিংস (default on). If a ping lands
     on the login page, the session is already gone — say so once. */
  var kaTimer = null, kaDead = false;
  function kaOn() {
    try { var s = JSON.parse(localStorage.getItem('cdf_settings_v1') || '{}'); return s.keepalive !== false; } catch (e) { return true; }
  }
  function kaPing() {
    if (typeof fetch !== 'function') return;
    try {
      fetch(location.href, { credentials: 'same-origin', cache: 'no-store' }).then(function (resp) {
        if (resp && resp.url && /LOGIN/i.test(resp.url) && !kaDead) {
          kaDead = true;
          log('⚠ Keep-alive: CDMS সেশন শেষ হয়ে গেছে মনে হচ্ছে — আবার লগইন করে নিন।');
        }
      }).catch(function () {});
    } catch (e) {}
  }
  function kaApply() {
    if (kaOn()) {
      if (!kaTimer) kaTimer = setInterval(kaPing, 150000);
    } else if (kaTimer) { clearInterval(kaTimer); kaTimer = null; }
  }

  function buildPanel() {
    var wrap = document.createElement('div');
    wrap.id = 'cdf-panel';
    wrap.innerHTML =
      '<div id="cdf-head">CD Filler <span id="cdf-ver">v1.11.8</span><button id="cdf-min" type="button">+</button></div>' +
      '<div id="cdf-body">' +
      '<div class="cdf-tabs">' +
      '<button id="cdf-tab-cd" type="button" class="cdf-tab cdf-on">সিডি এন্ট্রি</button>' +
      '<button id="cdf-tab-161" type="button" class="cdf-tab">১৬১ সহায়ক</button>' +
      '<button id="cdf-tab-conv" type="button" class="cdf-tab">🔄 Word রূপান্তর</button>' +
      '</div>' +
      '<label class="cdf-check"><input type="checkbox" id="cdf-ddsearch"> 🔍 বড় ড্রপডাউনে খোঁজার বাক্স (গ্রাম/ইউনিয়ন খোঁজা সহজ হবে)</label>' +
      '<div id="cdf-view-cd">' +
      '<label>সিডির খসড়া (এক লাইনে এক এন্ট্রি: নং | সময় | স্থান | শিরোনাম | বিবরণ)</label>' +
      '<textarea id="cdf-draft" rows="7" placeholder="১ | ১০:২০ | থানা | ডায়েরী পত্তন | ..."></textarea>' +
      '<div id="cdf-parsed" class="cdf-note">খসড়া পেস্ট করে "যাচাই" চাপুন।</div>' +
      '<label class="cdf-check"><input type="checkbox" id="cdf-dry"> Dry-run (শুধু প্রথম এন্ট্রি ভরবে, Save চাপবে না)</label>' +
      '<div class="cdf-row">' +
      '<button id="cdf-check" type="button">যাচাই</button>' +
      '<button id="cdf-fill" type="button">এন্ট্রি ভরো</button>' +
      '<button id="cdf-stop" type="button" disabled>থামাও</button>' +
      '<button id="cdf-clear" type="button" class="cdf-clear">মুছুন</button>' +
      '</div>' +
      '</div>' +
      '<div id="cdf-view-161" style="display:none">' +
      '<label>সাক্ষীর তথ্য ও জবানবন্দি</label>' +
      '<textarea id="cdf-wit" rows="8" placeholder="নাম: মোঃ ...&#10;পিতা: ...&#10;মাতা: ...&#10;বয়স: ১৫&#10;মোবাইল: ০১...&#10;বর্তমান ঠিকানা: ...&#10;স্থায়ী ঠিকানা: ...&#10;সাক্ষী নং: ১&#10;তারিখ: ০৮/০৯/২০২৬&#10;অফিসার: মোঃ ...&#10;জবানবন্দি:&#10;..."></textarea>' +
      '<div class="cdf-row">' +
      '<button id="cdf-wit-check" type="button">যাচাই</button>' +
      '<button id="cdf-wit-fill" type="button">এই ধাপের ঘর ভরো</button>' +
      '<button id="cdf-wit-clear" type="button" class="cdf-clear">মুছুন</button>' +
      '</div>' +
      '<div id="cdf-steps"><span data-step="person">১) ব্যক্তি এন্ট্রি</span><span data-step="add">২) ব্যক্তি যোগ</span><span data-step="statement">৩) জবানবন্দি</span></div>' +
      '<div id="cdf-wit-info" class="cdf-note">ধাপ: ১) ব্যক্তি এন্ট্রি → ২) তদন্তেপ্রাপ্ত ব্যক্তি যোগ → ৩) ১৬১ জবানবন্দি। প্রতিটি পেজে গিয়ে "এই ধাপের ঘর ভরো" চাপুন। ধাপ ৩-এ রাখা PGID ধরে ব্যক্তি বাছাই হবে, তারিখ ফাঁকা থাকবে, জবানবন্দি বসবে ও তদন্তকারী কর্মকর্তা বাছাই হবে। Create/Save নিজে করবেন।</div>' +
      '<div class="cdf-row"><label style="margin:0">PGID</label>' +
      '<input id="cdf-pgid" size="11" placeholder="যেমন MYNC5">' +
      '<button id="cdf-pgid-find" type="button">খোঁজো</button>' +
      '<button id="cdf-pgid-save" type="button">রাখো</button></div>' +
      '</div>' +
      '<div id="cdf-view-conv" style="display:none">' +
      '<label>Word (.docx) ফাইল বাছুন অথবা Word থেকে লেখা কপি করে নিচে পেস্ট করুন</label>' +
      '<input type="file" id="cdf-conv-file" accept=".docx" multiple>' +
      '<textarea id="cdf-conv-text" rows="6" placeholder="সিডি হলে টেবিল থেকে সূত্রসহ পুরো সিডিটা, জবানবন্দি হলে সূত্রসহ পুরোটা পেস্ট করুন"></textarea>' +
      '<div class="cdf-row">' +
      '<button id="cdf-conv-go" type="button">রূপান্তর করো</button>' +
      '<button id="cdf-conv-clear" type="button" class="cdf-clear">মুছুন</button>' +
      '</div>' +
      '<div id="cdf-conv-results"><div class="cdf-note">ছাপানো ফরম্যাটের সিডি/১৬১ রূপান্তর হয়ে নিচে তালিকা আসবে। প্রতি আইটেমের "বসাও" চাপলেই সংশ্লিষ্ট বাক্সে চলে যাবে।</div></div>' +
      '</div>' +
      '<div id="cdf-progress"></div>' +
      '<div id="cdf-status">প্রস্তুত।</div>' +
      '<details id="cdf-logwrap"><summary>লগ (আগের বার্তাগুলো)</summary><div id="cdf-logbox"></div></details>' +
      '<div class="cdf-note">নিরাপত্তা: এই টুল Confirm CD / Send to Court / Delete কখনো চাপে না।</div>' +
      '<div class="cdf-row"><button id="cdf-selftest" type="button">সিস্টেম যাচাই</button><button id="cdf-settings-btn" type="button">⚙ সেটিংস</button></div>' +
      '<div id="cdf-settings" style="display:none">' +
      '<label>তদন্তকারী কর্মকর্তার নাম (১৬১ ধাপ ৩-এ ডিফল্ট)</label>' +
      '<input id="cdf-set-officer" placeholder="যেমন: আজিজুর রহমান">' +
      '<label>BP নম্বর</label>' +
      '<input id="cdf-set-bp" placeholder="যেমন: 9000000000">' +
      '<label class="cdf-check"><input type="checkbox" id="cdf-set-keepalive" checked> 🔄 CDMS সেশন জাগিয়ে রাখো (অন্য ট্যাবে থাকলেও লগআউট হবে না; প্রতি আড়াই মিনিটে শুধু পেজ-রিড, কোনো ক্লিক নয়)</label>' +
      '<div class="cdf-row"><button id="cdf-set-save" type="button">রাখো</button></div>' +
      '<div class="cdf-note">খালি রাখলে আজিজুর রহমানের নাম/BP-ই ডিফল্ট থাকবে। সহকর্মীরা নিজের নাম/BP বসিয়ে নিলে ধাপ ৩-এ নিজের নামই বাছাই হবে।</div>' +
      '<div class="cdf-row"><button id="cdf-about-btn" type="button">ⓘ তৈরিকারীদের সম্পর্কে</button></div>' +
      '</div>' +
      '</div>' +
      '<div id="cdf-about" style="display:none"><div class="cdf-about-card">' +
      '<div class="cdf-about-title">CDMS CD Filler</div>' +
      '<div class="cdf-about-line">💡 <b>উদ্ভাবন ও পরিকল্পনা</b></div>' +
      '<div class="cdf-about-name">আজিজুর রহমান</div>' +
      '<div class="cdf-about-sub">সাব-ইন্সপেক্টর (নিরস্ত্র)<br>সিটি সাইবার ক্রাইম ইনভেস্টিগেশন বিভাগ, ডিএমপি</div>' +
      '<div class="cdf-about-line">🛠 <b>উন্নয়ন সহযোগী</b></div>' +
      '<div class="cdf-about-name">Muse</div>' +
      '<div class="cdf-about-sub">Meta-র AI সহকারী</div>' +
      '<div class="cdf-about-foot">সম্পূর্ণ অফলাইন · কোনো তথ্য কোথাও পাঠায় না</div>' +
      '<button id="cdf-about-close" type="button">বন্ধ করুন</button>' +
      '</div></div>';
    document.body.appendChild(wrap);
    try {
      var lh = storeGet('cdf_log_v1');
      if (lh) { logHist = JSON.parse(lh) || []; renderLog(); }
    } catch (e) {}

    $('#cdf-min').addEventListener('click', function () {
      setMinimized($('#cdf-body').style.display !== 'none');
    });
    // v1.11.5: developer credit card — header ⓘ button, or type "aziz"
    // anywhere outside a text field (Aziz's flex easter egg for colleagues).
    function showAbout() {
      var a = $('#cdf-about');
      if (a) a.style.display = 'flex';
      setMinimized(false);
    }
    function hideAbout() { var a = $('#cdf-about'); if (a) a.style.display = 'none'; }
    $('#cdf-about-btn').addEventListener('click', function (ev) {
      ev.stopPropagation();
      var a = $('#cdf-about');
      if (a && a.style.display !== 'none') hideAbout(); else showAbout();
    });
    $('#cdf-about-close').addEventListener('click', hideAbout);
    $('#cdf-about').addEventListener('click', function (ev) { if (ev.target === this) hideAbout(); });
    (function () {
      var buf = '';
      document.addEventListener('keydown', function (ev) {
        var t = ev.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) { buf = ''; return; }
        if (!ev.key || ev.key.length !== 1) return;
        buf = (buf + ev.key.toLowerCase()).slice(-4);
        if (buf === 'aziz') { buf = ''; showAbout(); }
      });
    })();
    $('#cdf-head').addEventListener('click', function (ev) {
      if (wrap.dataset.cdfDragged) return; // a drag just ended, not a click
      if (ev.target && ev.target.id !== 'cdf-min' && $('#cdf-body').style.display === 'none') setMinimized(false);
    });
    // v1.10: drag the panel by its header (it can cover form fields).
    (function () {
      var head = $('#cdf-head'), drag = null;
      head.addEventListener('mousedown', function (ev) {
        if (ev.target && ev.target.id === 'cdf-min') return;
        var r = wrap.getBoundingClientRect();
        drag = { dx: ev.clientX - r.left, dy: ev.clientY - r.top, moved: false };
        wrap.style.left = r.left + 'px'; wrap.style.top = r.top + 'px'; wrap.style.right = 'auto';
        ev.preventDefault();
      });
      document.addEventListener('mousemove', function (ev) {
        if (!drag) return;
        drag.moved = true;
        wrap.style.left = Math.max(0, ev.clientX - drag.dx) + 'px';
        wrap.style.top = Math.max(0, ev.clientY - drag.dy) + 'px';
      });
      document.addEventListener('mouseup', function () {
        if (drag && drag.moved) {
          wrap.dataset.cdfDragged = '1';
          setTimeout(function () { delete wrap.dataset.cdfDragged; }, 80);
        }
        drag = null;
      });
    })();
    // Default state: expanded only on the CD entry page, minimised elsewhere.
    setMinimized(!isEntryPage());
    // Draft persistence (idea from Aziz's own extension): page reloads must
    // not lose the pasted draft. v1.9.3: stored via storeSet (session
    // storage), no longer plain localStorage — see the privacy note above.
    try {
      var savedDraft = storeGet('cdf_draft_v1');
      if (savedDraft && !$('#cdf-draft').value) $('#cdf-draft').value = savedDraft;
      $('#cdf-draft').addEventListener('input', function () {
        storeSet('cdf_draft_v1', $('#cdf-draft').value);
        state.parsed = null;
      });
    } catch (e) {}
    $('#cdf-check').addEventListener('click', doParse);
    $('#cdf-fill').addEventListener('click', fillAll);
    $('#cdf-stop').addEventListener('click', function () { state.stop = true; log('থামানো হচ্ছে…'); });
    // ---- 161 assistant wiring ----
    $('#cdf-tab-cd').addEventListener('click', function () { showView('cd'); });
    $('#cdf-tab-161').addEventListener('click', function () { showView('161'); });
    $('#cdf-tab-conv').addEventListener('click', function () { showView('conv'); });
    if (window.CDFConvert) {
      $('#cdf-conv-go').addEventListener('click', function () {
        var text = $('#cdf-conv-text').value;
        if (!text.trim()) { renderConvResults('আগে বাক্সে লেখা পেস্ট করুন, অথবা ওপরে .docx ফাইল বাছুন।'); return; }
        var res = CV.convertCDsFromText(text);
        var w = CV.convert161(CV.parasFromText(text));
        if (!res.cds.length && !w.blocks.length && !res.orphans &&
            (text.indexOf('জবানবন্দি:') >= 0 || /\S+\s*\|\s*\S+/.test(text))) {
          convState.cds = []; convState.wits = []; convState.orphanText = '';
          renderConvResults('এটা ইতিমধ্যে Filler ফরম্যাটে আছে — সরাসরি সিডি/১৬১ বাক্সে পেস্ট করলেই চলবে।');
          return;
        }
        convShow(res.cds, w, res.orphans, res.orphanText);
      });
      $('#cdf-conv-clear').addEventListener('click', function () {
        $('#cdf-conv-text').value = '';
        convState.cds = []; convState.wits = []; convState.orphanText = '';
        renderConvResults('ছাপানো ফরম্যাটের সিডি/১৬১ রূপান্তর হয়ে নিচে তালিকা আসবে। প্রতি আইটেমের "বসাও" চাপলেই সংশ্লিষ্ট বাক্সে চলে যাবে।');
      });
      $('#cdf-conv-file').addEventListener('change', function () {
        var files = Array.prototype.slice.call(this.files || []);
        this.value = '';
        if (!files.length) return;
        var allCds = [], allW = { blocks: [], witnesses: [] }, left = files.length;
        files.forEach(function (f) {
          f.arrayBuffer().then(function (ab) { return CV.unzipEntry(ab, 'word/document.xml'); })
            .then(function (xmlBytes) {
              var doc = new DOMParser().parseFromString(new TextDecoder('utf-8').decode(xmlBytes), 'text/xml');
              var items = CV.bodyItems(doc);
              allCds = allCds.concat(CV.convertCDs(items));
              var w = CV.convert161(items);
              allW.blocks = allW.blocks.concat(w.blocks);
              allW.witnesses = allW.witnesses.concat(w.witnesses);
            })
            .catch(function () { log('⚠ ফাইল পড়া যায়নি: ' + f.name); })
            .then(function () { if (--left === 0) convShow(allCds, allW, 0, ''); });
        });
      });
    }
    try {
      var savedWit = storeGet('cdf_wit_v1');
      if (savedWit && !$('#cdf-wit').value) $('#cdf-wit').value = savedWit;
      var savedPg = localStorage.getItem('cdf_pgid_v1');
      if (savedPg) $('#cdf-pgid').value = savedPg;
      $('#cdf-wit').addEventListener('input', function () {
        storeSet('cdf_wit_v1', $('#cdf-wit').value);
        witState.parsed = null;
      });
    } catch (e) {}
    $('#cdf-clear').addEventListener('click', function () {
      if (!window.confirm('পেস্ট করা খসড়া মুছে ফেলবেন?')) return;
      $('#cdf-draft').value = '';
      state.parsed = null;
      $('#cdf-parsed').textContent = 'খসড়া পেস্ট করে "যাচাই" চাপুন।';
      buildChips([]);
      storeRemove('cdf_draft_v1');
      log('খসড়া মোছা হয়েছে।');
    });
    $('#cdf-wit-check').addEventListener('click', doParseWitness);
    $('#cdf-wit-fill').addEventListener('click', fill161Step);
    $('#cdf-wit-clear').addEventListener('click', function () {
      if (!window.confirm('সাক্ষীর তথ্য ও রাখা PGID মুছে ফেলবেন?')) return;
      $('#cdf-wit').value = '';
      $('#cdf-pgid').value = '';
      witState.parsed = null;
      $('#cdf-wit-info').textContent = 'ধাপ: ১) ব্যক্তি এন্ট্রি → ২) তদন্তেপ্রাপ্ত ব্যক্তি যোগ → ৩) ১৬১ জবানবন্দি। প্রতিটি পেজে গিয়ে "এই ধাপের ঘর ভরো" চাপুন। ধাপ ৩-এ রাখা PGID ধরে ব্যক্তি বাছাই হবে, তারিখ ফাঁকা থাকবে, জবানবন্দি বসবে ও তদন্তকারী কর্মকর্তা বাছাই হবে। Create/Save নিজে করবেন।';
      storeRemove('cdf_wit_v1');
      try { localStorage.removeItem('cdf_pgid_v1'); } catch (e) {}
      log('সাক্ষীর তথ্য মোছা হয়েছে।');
    });
    $('#cdf-pgid-find').addEventListener('click', findPgid);
    $('#cdf-pgid-save').addEventListener('click', function () {
      var v = $('#cdf-pgid').value.trim().toUpperCase();
      if (!v) { log('⚠ PGID ঘর খালি।'); return; }
      try { localStorage.setItem('cdf_pgid_v1', v); } catch (e) {}
      log('PGID রাখা হলো: ' + v);
    });
    $('#cdf-selftest').addEventListener('click', selfTest);
    $('#cdf-settings-btn').addEventListener('click', function () {
      var s = $('#cdf-settings');
      s.style.display = s.style.display === 'none' ? '' : 'none';
      if (s.style.display !== 'none') {
        try {
          var cur = JSON.parse(localStorage.getItem('cdf_settings_v1') || '{}');
          $('#cdf-set-officer').value = cur.officer || '';
          $('#cdf-set-bp').value = cur.bp || '';
          $('#cdf-set-keepalive').checked = cur.keepalive !== false;
        } catch (e) {}
      }
    });
    $('#cdf-set-save').addEventListener('click', function () {
      var o = { officer: $('#cdf-set-officer').value.trim(), bp: P.bnToEn($('#cdf-set-bp').value.trim()).replace(/[^\d]/g, ''), keepalive: $('#cdf-set-keepalive').checked };
      try { localStorage.setItem('cdf_settings_v1', JSON.stringify(o)); } catch (e) {}
      kaApply();
      log(o.officer ? ('সেটিংস রাখা হলো — ডিফল্ট অফিসার: ' + o.officer) : 'সেটিংস রাখা হলো — ডিফল্ট অফিসার: আজিজুর রহমান (আগের মতোই)।');
      log(o.keepalive ? '🔄 Keep-alive চালু — CDMS সেশন জাগিয়ে রাখা হবে।' : 'Keep-alive বন্ধ রাখা হলো।');
    });
    kaApply();
  }

  /* v1.10: highlight which of the three 161 pages the officer is on. */
  function updateStepIndicator() {
    var box = $('#cdf-steps');
    if (!box) return;
    var s = null;
    try { s = detect161Step(); } catch (e) {}
    Array.prototype.forEach.call(box.children, function (sp) {
      sp.classList.toggle('cdf-step-on', sp.getAttribute('data-step') === s);
    });
  }

  function showView(which) {
    var cd = $('#cdf-view-cd'), w = $('#cdf-view-161'), cv = $('#cdf-view-conv');
    if (cd) cd.style.display = which === 'cd' ? '' : 'none';
    if (w) w.style.display = which === '161' ? '' : 'none';
    if (cv) cv.style.display = which === 'conv' ? '' : 'none';
    var tc = $('#cdf-tab-cd'), tw = $('#cdf-tab-161'), tv = $('#cdf-tab-conv');
    if (tc) tc.classList.toggle('cdf-on', which === 'cd');
    if (tw) tw.classList.toggle('cdf-on', which === '161');
    if (tv) tv.classList.toggle('cdf-on', which === 'conv');
    if (which === '161') updateStepIndicator();
  }

  function doParse() {
    state.parsed = P.parseDraft($('#cdf-draft').value);
    var p = state.parsed;
    var msg = 'এন্ট্রি: ' + p.entries.length + 'টি' +
      (p.cdNo ? ' · সিডি নং-' + p.cdNo : '') +
      (p.cdDate ? ' · তারিখ ' + p.cdDate : '') +
      (p.continued ? ' · ' + p.continued + 'টি বাড়তি লাইন আগের এন্ট্রির বিবরণে যোগ হয়েছে' : '');
    if (p.junk && p.junk.length) msg += '\n⚠ চেনা যায়নি এমন লাইন ' + p.junk.length + 'টি (এন্ট্রির আগে): ' + p.junk.map(function (s) { return '"' + s.slice(0, 40) + '"'; }).join(', ');
    if (p.errors.length) msg += '\n⚠ ' + p.errors.join('\n⚠ ');
    $('#cdf-parsed').textContent = msg;
    buildChips(p.entries);
    log(p.errors.length ? ('⚠ ' + p.errors[0]) : ('যাচাই হয়েছে — ' + bnNum(p.entries.length) + 'টি এন্ট্রি প্রস্তুত।'));
    return p;
  }

  /* One entry's full fill (v1.10: extracted from fillAll so a single
     entry can be retried by clicking its chip). Returns
     'done' | 'skip' | 'dry' | 'fail'. */
  async function fillOneEntry(e, dry) {
    var f = entryFields();
    if (!f.time || !f.place || !f.title) { log('❌ এন্ট্রি ফরমের ঘর পাওয়া যায়নি — এটি সিডি এন্ট্রির পেজ তো?'); return 'fail'; }
    // v0.6: simple fields via the MAIN-world bridge first (apex.item keeps
    // the page's item state in sync — the method that survives Save).
    var viaBridge = false;
    try {
      var bf = await bridgeCall('setFields', { no: e.serial, time: e.time, place: e.place, brief: e.title });
      if (bf && bf.fields && bf.fields.no && bf.fields.time && bf.fields.place && bf.fields.brief) viaBridge = true;
    } catch (err2) {}
    if (!viaBridge) {
      if (f.serial && String(f.serial.value) !== String(e.serial)) {
        setNativeValue(f.serial, e.serial);
        await sleep(400);
        if (String(f.serial.value) !== String(e.serial)) { log('❌ ক্রমিক নং ' + e.serial + ' সেট করা যায়নি — থামানো হলো।'); return 'fail'; }
      }
      setNativeValue(f.time, e.time);
      setNativeValue(f.place, e.place);
      setNativeValue(f.title, e.title);
    }
    markChip(e.serial, 'cdf-active');
    log('এন্ট্রি ' + bnNum(e.serial) + ' চলছে…');
    var fmt = await detailSet(e.body);
    try { console.log('[CD Filler] detail:', fmt.method, fmt.attempts.join(' / ')); } catch (err3) {}
    if (!fmt.set) { markChip(e.serial, 'cdf-fail'); log('❌ এন্ট্রি ' + bnNum(e.serial) + ' — বিবরণ বসানো যায়নি, থামানো হলো।'); return 'fail'; }
    if (dry) { log('Dry-run শেষ — এন্ট্রি ' + bnNum(e.serial) + ' ভরা হয়েছে, Save চাপা হয়নি। ঘরগুলো দেখে নিন।'); markChip(e.serial, ''); return 'dry'; }
    if (entryIsSaved(e)) { markChip(e.serial, 'cdf-done'); log('এন্ট্রি ' + bnNum(e.serial) + ' আগেই ছিল — বাদ দেওয়া হলো।'); return 'skip'; }
    safeClick(document.getElementById(ID.save) || findButtonByText('Save'), 'Save');
    var ok = await waitSaved(e, 14000);
    if (!ok && !entryIsSaved(e)) {
      safeClick(document.getElementById(ID.save) || findButtonByText('Save'), 'Save');
      ok = await waitSaved(e, 14000);
    }
    if (ok) { markChip(e.serial, 'cdf-done'); log('এন্ট্রি ' + bnNum(e.serial) + ' সম্পন্ন ✓'); }
    else { markChip(e.serial, 'cdf-fail'); log('❌ এন্ট্রি ' + bnNum(e.serial) + ' যাচাই হয়নি — থামানো হলো, হাতে দেখুন।'); }
    if (!ok) return 'fail';
    await sleep(600);
    return 'done';
  }

  /* v1.10 settings: the officer whose name/BP the 161 statement step
     selects by default. Stored in localStorage (not sensitive; must
     survive across sittings). Empty -> the built-in default (Aziz). */
  function stmtSettingsOfficer() {
    try {
      var s = JSON.parse(localStorage.getItem('cdf_settings_v1') || '{}');
      if (s && s.officer) return { name: s.officer, bp: s.bp || '' };
    } catch (e) {}
    return null;
  }

  /* v1.10 self-test: parser present + a parse round-trip, bridge/APEX
     reachability, storage mode, default officer — one status line. */
  async function selfTest() {
    var parts = [];
    parts.push('Parser: ' + ((window.CDFParser && P && P.parseDraft) ? 'আছে ✓' : 'নেই ❌'));
    try {
      var d = P.parseDraft('১ | ০৯.৩০ | থানা | পরীক্ষা | বিবরণ');
      parts.push('Parse: ' + ((d.entries.length === 1 && !d.errors.length) ? 'ঠিক ✓' : 'ব্যর্থ ❌'));
    } catch (e) { parts.push('Parse: এরর ❌'); }
    var br = null;
    try { br = await bridgeCall('ping', {}, 2500); } catch (e) {}
    parts.push(br == null ? 'Bridge: সাড়া নেই ❌' : (br.ok ? 'Bridge+APEX: চলছে ✓' : 'Bridge আছে, এই পেজে APEX নেই ⚠'));
    parts.push('সংরক্ষণ: ' + (sessMode === 'session' ? 'session (browser বন্ধে মুছবে) ✓' : 'localStorage (fallback)'));
    var off = stmtSettingsOfficer();
    parts.push('ডিফল্ট অফিসার: ' + (off ? off.name : 'আজিজুর রহমান'));
    log('🔎 Self-test — ' + parts.join(' · '));
  }

  /* Click a chip: fill just that entry again (resume / per-entry retry). */
  async function retryEntry(serial) {
    if (state.running) { log('⚠ এখন ভরা চলছে — শেষ হলে আবার চাপুন।'); return; }
    var p = state.parsed || doParse();
    if (!p.entries.length || p.errors.length) { log('⚠ আগে খসড়া যাচাই করুন।'); return; }
    var e = null;
    p.entries.forEach(function (x) { if (x.serial === serial) e = x; });
    if (!e) return;
    state.running = true; state.stop = false;
    $('#cdf-fill').disabled = true; $('#cdf-stop').disabled = false;
    try { await fillOneEntry(e, $('#cdf-dry').checked); }
    catch (err) { log('❌ ' + (err && err.message ? err.message : err)); }
    finally { state.running = false; $('#cdf-fill').disabled = false; $('#cdf-stop').disabled = true; }
  }

  async function fillAll() {
    if (state.running) return;
    var p = state.parsed || doParse();
    if (!p.entries.length) { log('কোনো এন্ট্রি নেই — আগে খসড়া পেস্ট করে যাচাই করুন।'); return; }
    if (p.errors.length) { log('⚠ ভুল আছে, আগে ঠিক করুন: ' + p.errors.join(' / ')); return; }
    // v1.9.2: if the draft names a CD number, it must match the CD open on
    // this page (P2031_CD_NO) — otherwise the paste is going into the
    // WRONG CD. Stop before filling anything; if the page's number cannot
    // be read, proceed as before.
    if (p.cdNo) {
      var pageCdNo = null;
      try {
        var gi = await bridgeCall('getItem', { id: 'P2031_CD_NO' });
        if (gi && gi.value != null && String(gi.value).trim() !== '') pageCdNo = parseInt(P.bnToEn(String(gi.value)).replace(/[^\d]/g, ''), 10);
      } catch (e) {}
      if (pageCdNo == null || isNaN(pageCdNo)) {
        var cdEl = document.getElementById('P2031_CD_NO');
        if (cdEl && String(cdEl.value || '').trim() !== '') pageCdNo = parseInt(P.bnToEn(String(cdEl.value)).replace(/[^\d]/g, ''), 10);
      }
      if (pageCdNo != null && !isNaN(pageCdNo) && pageCdNo !== p.cdNo) {
        log('⚠ থামানো হলো — খসড়ায় সিডি নং-' + bnNum(p.cdNo) + ', কিন্তু এই পেজে খোলা আছে সিডি নং-' + bnNum(pageCdNo) + '। ভুল সিডিতে পেস্ট হচ্ছে কিনা মিলিয়ে নিন।');
        return;
      }
    }
    var dry = $('#cdf-dry').checked;
    state.running = true; state.stop = false;
    var runFailed = false;
    $('#cdf-fill').disabled = true; $('#cdf-stop').disabled = false;
    try {
      var limit = dry ? 1 : p.entries.length;
      for (var i = 0; i < limit; i++) {
        if (state.stop) { log('থামানো হয়েছে।'); break; }
        var st = await fillOneEntry(p.entries[i], dry);
        if (st === 'fail') { runFailed = true; break; }
        if (st === 'dry') break;
      }
    } catch (err) {
      runFailed = true;
      log('❌ ' + (err && err.message ? err.message : err));
    } finally {
      state.running = false;
      $('#cdf-fill').disabled = false; $('#cdf-stop').disabled = true;
      if (!state.stop) log(runFailed ? '❌ রান মাঝপথে থেমেছে — লাল চিপের এন্ট্রিটা আটকেছে, Console-এ বিস্তারিত। Confirm CD / Send to Court চাপা হয়নি।' : 'শেষ। Confirm CD / Send to Court চাপা হয়নি — ওটা আপনার কাজ।');
    }
  }

  /* ---------------- 161 assistant (v1.1) ----------------
   * Guided, human-in-the-loop: parses a witness block, detects which of the
   * three 161 pages the officer is on, fills the fields that can be filled
   * safely by label (via the MAIN-world bridge where possible), captures the
   * PGID, and leaves address dropdowns/shuttles and the Create/Save clicks
   * to the officer — those pages' exact field maps are not yet verified. */
  var witState = { parsed: null };

  /* v1.11: Word রূপান্তর ট্যাব — ছাপানো .docx / পেস্ট করা Word লেখা থেকে
     Filler ফরম্যাট বানিয়ে সংশ্লিষ্ট বাক্সে বসিয়ে দেয় (converter.js)। */
  var convState = { cds: [], wits: [], orphanText: '' };

  function renderConvResults(msg) {
    var box = $('#cdf-conv-results');
    if (!box) return;
    box.innerHTML = '';
    if (msg) {
      var d = document.createElement('div');
      d.className = 'cdf-note';
      d.textContent = msg;
      box.appendChild(d);
    }
    if (convState.orphanText) {
      var orow = document.createElement('div');
      orow.className = 'cdf-conv-item';
      var os = document.createElement('span');
      var n = convState.orphanText.split('\n').filter(function (x) { return x.trim(); }).length;
      os.textContent = '✂️ হেডারছাড়া ' + CV.en2bn(String(n)) + 'টি এন্ট্রি (সিডি নম্বর/তারিখ ছিল না — CDMS-এ সিডি তৈরি থাকলে শুধু এন্ট্রিই লাগে)';
      var ob = document.createElement('button');
      ob.type = 'button';
      ob.textContent = 'সিডি বাক্সে বসাও';
      ob.addEventListener('click', loadConvOrphan);
      var odel = document.createElement('button');
      odel.type = 'button';
      odel.className = 'cdf-conv-del';
      odel.textContent = '✕';
      odel.title = 'এই আইটেম মুছুন';
      odel.addEventListener('click', function () {
        convState.orphanText = '';
        renderConvResults(convCountMsg());
      });
      orow.appendChild(os); orow.appendChild(ob); orow.appendChild(odel);
      box.appendChild(orow);
    }
    convState.cds.forEach(function (cd, i) {
      var row = document.createElement('div');
      row.className = 'cdf-conv-item';
      var s = document.createElement('span');
      s.textContent = '📘 কেস ডায়েরী নং-' + CV.en2bn(String(cd.cdNo)) + ' · ' + CV.en2bn(cd.date) + ' · ' + CV.en2bn(String(cd.entries)) + 'টি এন্ট্রি';
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'সিডি বাক্সে বসাও';
      b.addEventListener('click', function () { loadConvCD(i); });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'cdf-conv-del';
      del.textContent = '✕';
      del.title = 'এই আইটেম মুছুন';
      del.addEventListener('click', function () {
        convState.cds.splice(i, 1);
        renderConvResults(convCountMsg());
      });
      row.appendChild(s); row.appendChild(b); row.appendChild(del);
      box.appendChild(row);
    });
    convState.wits.forEach(function (w, i) {
      var row = document.createElement('div');
      row.className = 'cdf-conv-item';
      var s = document.createElement('span');
      s.textContent = '🗣 ' + w.name + (w.mobileEn ? ' · ' + CV.en2bn(w.mobileEn) : '') +
        (w.nameMissing ? ' ⚠ নাম মেলেনি — বসানোর পর নামটা ঠিক করে নিন' : '');
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = '১৬১ বাক্সে বসাও';
      b.addEventListener('click', function () { loadConvWit(i); });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'cdf-conv-del';
      del.textContent = '✕';
      del.title = 'এই আইটেম মুছুন';
      del.addEventListener('click', function () {
        convState.wits.splice(i, 1);
        renderConvResults(convCountMsg());
      });
      row.appendChild(s); row.appendChild(b); row.appendChild(del);
      box.appendChild(row);
    });
  }

  function convCountMsg() {
    if (!convState.cds.length && !convState.wits.length && !convState.orphanText) return '';
    return CV.en2bn(String(convState.cds.length)) + 'টি সিডি, ' + CV.en2bn(String(convState.wits.length)) + ' জন সাক্ষী পাওয়া গেছে:';
  }

  function loadConvOrphan() {
    if (!convState.orphanText) return;
    var ta = $('#cdf-draft');
    ta.value = convState.orphanText;
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    showView('cd');
    doParse();
    log('হেডারছাড়া এন্ট্রি বসানো হলো — সিডি নম্বর/তারিখ CDMS-এর তৈরি সিডিতেই থাকে, এন্ট্রি ভরতে ওগুলো লাগে না। যাচাই দেখে "এন্ট্রি ভরো" চাপুন।');
  }

  function loadConvCD(i) {
    var cd = convState.cds[i];
    if (!cd) return;
    var ta = $('#cdf-draft');
    ta.value = cd.text;
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    showView('cd');
    doParse();
    log('Word রূপান্তর থেকে সিডি নং-' + cd.cdNo + ' বসানো হলো — যাচাই দেখে "এন্ট্রি ভরো" চাপুন।');
  }

  function loadConvWit(i) {
    var w = convState.wits[i];
    if (!w) return;
    var ta = $('#cdf-wit');
    ta.value = w.block;
    ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    showView('161');
    doParseWitness();
    log('Word রূপান্তর থেকে সাক্ষী "' + w.name + '" বসানো হলো।');
  }

  function convShow(cds, w161, orphans, orphanText) {
    convState.cds = cds;
    convState.orphanText = orphanText || '';
    convState.wits = w161.blocks.map(function (b, i) {
      var w = w161.witnesses[i] || {};
      return { name: w.name || ('সাক্ষী ' + (i + 1)), mobileEn: w.mobileEn || '', block: b, nameMissing: !!w.nameMissing };
    });
    if (!cds.length && !convState.wits.length && !convState.orphanText) {
      renderConvResults('এই লেখায় ছাপানো ফরম্যাটের সিডি বা ১৬১ পাইনি। সিডি হলে সূত্রসহ পুরো টেবিলটা, জবানবন্দি হলে সূত্র লাইনসহ পুরোটা দিন।');
      return;
    }
    renderConvResults(CV.en2bn(String(cds.length)) + 'টি সিডি, ' + CV.en2bn(String(convState.wits.length)) + ' জন সাক্ষী পাওয়া গেছে:');
  }

  function doParseWitness() {
    var r = P.parseWitness($('#cdf-wit').value);
    witState.parsed = r;
    var w = r.witness;
    var info = [];
    if (w.name) info.push('সাক্ষী: ' + w.name);
    if (w.age) info.push('বয়স: ' + bnNum(w.age));
    if (w.gender) info.push('লিঙ্গ: ' + w.gender + ' (অনুমান)');
    if (w.pgid) { info.push('PGID: ' + w.pgid); $('#cdf-pgid').value = w.pgid; }
    if (w.bp) info.push('বিপি: ' + w.bp + ' (পুলিশ সাক্ষী — ব্যক্তি এন্ট্রিতে আগে বিপি বসিয়ে সার্ভারের PGID হিন্ট দেখুন)');
    if (w.date) info.push('তারিখ: ' + w.date);
    if (w.statement) info.push('জবানবন্দি: ' + bnNum(w.statement.length) + ' অক্ষর');
    $('#cdf-wit-info').textContent = (info.length ? info.join(' · ') : 'কিছু পাওয়া যায়নি।') +
      (r.errors.length ? '\n⚠ ' + r.errors.join('\n⚠ ') : '');
    log(r.errors.length ? ('⚠ ' + r.errors[0]) : 'সাক্ষীর তথ্য যাচাই হয়েছে।');
    return r;
  }

  /* Page text WITHOUT the filler's own panel: the panel's status lines
     contain strings like "Person (XXXXX)" and "জবানবন্দি", which otherwise
     match the PGID search and the 161 step detection (self-match bug). */
  function pageText() {
    if (!document.body) return '';
    var panel = document.getElementById('cdf-panel');
    if (!panel) return document.body.innerText || '';
    var prev = panel.style.display;
    panel.style.display = 'none';
    var t = document.body.innerText || '';
    panel.style.display = prev;
    return t;
  }

  function currentPageNo() {
    var m = location.href.match(/f\?p=\d+:(\d+):/);
    return m ? m[1] : null;
  }

  /* Page numbers mapped live 2026-11-09 (see FIELD_MAP_161.md):
     5899 = ব্যক্তি এন্ট্রি, 2042 = ব্যক্তি যোগ, 2140 = ১৬১ জবানবন্দি ফরম. */
  function detect161Step() {
    var pg = currentPageNo();
    if (pg === '5899') return 'person';
    if (pg === '2042') return 'add';
    if (pg === '2140') return 'statement';
    var t = pageText();
    if (t.indexOf('ব্যক্তির আইডি') >= 0 || t.indexOf('তদন্তেপ্রাপ্ত ব্যক্তি যোগ') >= 0) return 'add';
    if (t.indexOf('জবানবন্দি') >= 0) return 'statement';
    if (t.indexOf('ব্যক্তি এন্ট্রি') >= 0 || (t.indexOf('মোবাইল') >= 0 && t.indexOf('পিতা') >= 0)) return 'person';
    return null;
  }

  async function setFieldSmart(el, value, probe) {
    if (!el || value == null || value === '') return false;
    if (el.id) {
      var r = await bridgeCall('setItem', { id: el.id, value: String(value), probe: probe != null ? String(probe) : null });
      if (r && r.ok) return true;
    }
    try { setNativeValue(el, value); } catch (e) { return false; }
    return el.value === String(value);
  }

  function chooseOption(el, needle) {
    if (!el || el.tagName !== 'SELECT' || !needle) return false;
    for (var i = 0; i < el.options.length; i++) {
      if (norm(el.options[i].textContent).indexOf(norm(needle)) >= 0) {
        setNativeValue(el, el.options[i].value);
        return el.value === el.options[i].value;
      }
    }
    return false;
  }

  /* Select an option by its visible text, going through the page's own item
     API when the control has an id (APEX select lists do not always react to
     a bare DOM value change); verifies by reading the value back. */
  async function chooseOptionAsync(el, needle) {
    if (!el || el.tagName !== 'SELECT' || !needle) return false;
    var opt = null;
    for (var i = 0; i < el.options.length; i++) {
      if (norm(el.options[i].textContent).indexOf(norm(needle)) >= 0) { opt = el.options[i]; break; }
    }
    if (!opt) return false;
    if (el.id) {
      var r = await bridgeCall('setItem', { id: el.id, value: String(opt.value), probe: null });
      if (r && r.ok) {
        var back = await bridgeCall('getItem', { id: el.id });
        if (back && String(back.value) === String(opt.value)) return true;
        if (el.value === String(opt.value)) return true;
      }
    }
    setNativeValue(el, opt.value);
    return el.value === String(opt.value);
  }

  /* Longest dropdown option whose text appears inside a free-text address. */
  function matchOptionInText(sel, text) {
    if (!sel || sel.tagName !== 'SELECT' || !text) return null;
    var best = null;
    for (var i = 0; i < sel.options.length; i++) {
      var t = norm(sel.options[i].textContent);
      if (t.length >= 3 && norm(text).indexOf(t) >= 0 && (!best || t.length > best.length)) best = t;
    }
    return best;
  }

  /* All controls whose label contains any keyword (a page can carry more
     than one element for one label — e.g. a display-only span plus the real
     input). */
  function findControlsByLabel(keywords) {
    var out = [];
    var labels = $all('label');
    for (var i = 0; i < labels.length; i++) {
      var txt = norm(labels[i].textContent);
      var hit = false;
      for (var k = 0; k < keywords.length; k++) if (txt.indexOf(norm(keywords[k])) >= 0) { hit = true; break; }
      if (!hit) continue;
      var id = labels[i].getAttribute('for');
      if (id) { var byId = document.getElementById(id); if (byId && out.indexOf(byId) < 0) out.push(byId); }
      var wrap = labels[i].closest('td, div, li, tr');
      if (wrap) {
        var ctls = wrap.querySelectorAll('input, select, textarea');
        for (var j = 0; j < ctls.length; j++) if (out.indexOf(ctls[j]) < 0) out.push(ctls[j]);
      }
    }
    return out;
  }

  function isEditable(el) {
    return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') && !el.disabled && !el.readOnly;
  }

  /* আনুমানিক বয়স on page 5899 is item P5899_PERSON_AGE (HTML supplied by
     Aziz, 2026-11-09) — a plain text input. It resisted filling in
     v1.2–v1.4 because (a) the label's য় encoding differs from the code's,
     so label search missed it (now fixed in norm()), and (b) v1.4 clicked
     the "Edit Age" link, which is a popupURL (page 48) — never click it.
     Strategy: pinned id first, then every label candidate, then the API. */
  async function fillAgeField(age) {
    var pinned = document.getElementById('P5899_PERSON_AGE');
    if (pinned && await setFieldSmart(pinned, age)) return true;
    var cands = findControlsByLabel(['আনুমানিক বয়স']);
    for (var i = 0; i < cands.length; i++) {
      if (isEditable(cands[i]) && await setFieldSmart(cands[i], age)) return true;
    }
    for (var z = 0; z < cands.length; z++) {
      if (cands[z].id) {
        var res = await bridgeCall('setItem', { id: cands[z].id, value: String(age), probe: String(age) });
        if (res && res.ok) return true;
      }
    }
    return false;
  }

  /* মোবাইল নং resisted the single-label fill. APEX item ids are uppercase
     English (cf. P5899_PERSON_AGE), so scan the DOM for an input whose id
     mentions MOBILE; otherwise try every মোবাইল-labelled control,
     preferring this page's own items (ids starting P5899_). */
  async function fillMobileField(mobile) {
    var scanned = $all('input').filter(function (el) { return /MOBILE/i.test(el.id || ''); });
    for (var i = 0; i < scanned.length; i++) {
      if (isEditable(scanned[i]) && await setFieldSmart(scanned[i], mobile)) return true;
    }
    var cands = findControlsByLabel(['মোবাইল নং', 'মোবাইল']);
    cands.sort(function (a, b) {
      var pa = /^P5899_/.test(a.id || '') ? 0 : 1, pb = /^P5899_/.test(b.id || '') ? 0 : 1;
      return pa - pb;
    });
    for (var j = 0; j < cands.length; j++) {
      if (isEditable(cands[j]) && await setFieldSmart(cands[j], mobile)) return true;
    }
    for (var z = 0; z < cands.length; z++) {
      if (cands[z].id) {
        var res = await bridgeCall('setItem', { id: cands[z].id, value: String(mobile), probe: String(mobile) });
        if (res && res.ok) return true;
      }
    }
    return false;
  }

  /* The mobile number actually lives in the নম্বর সমুহ section (HTML from
     Aziz): a type select P5899_NUMBER_TYPE whose মোবাইল option is value
     312, a number textbox beside it, and a Save checkbox. Set the type,
     fill the number box in the same region, tick Save. */
  async function fillMobileViaNumberType(mobile) {
    var sel = document.getElementById('P5899_NUMBER_TYPE');
    if (!sel) return false;
    var optVal = null;
    for (var i = 0; i < sel.options.length; i++) {
      if (norm(sel.options[i].textContent) === 'মোবাইল') { optVal = sel.options[i].value; break; }
    }
    if (optVal === null || optVal === '') return false;
    var res = await bridgeCall('setItem', { id: 'P5899_NUMBER_TYPE', value: String(optVal), probe: String(optVal) });
    var okType = !!(res && res.ok);
    if (!okType) { sel.value = String(optVal); fireChange(sel); okType = sel.value === String(optVal); }
    if (!okType) return false;
    await sleep(300);
    var root = sel;
    for (var up = 0; up < 6 && root.parentElement; up++) {
      root = root.parentElement;
      if (/t-Region/.test(root.className || '') || root.tagName === 'FIELDSET') break;
    }
    var inputs = Array.prototype.slice.call(root.querySelectorAll('input')).filter(function (el) {
      return (el.type === 'text' || el.type === 'tel') && /NUMBER/i.test(el.id || '') && !/TYPE/i.test(el.id || '');
    });
    if (!inputs.length) {
      inputs = Array.prototype.slice.call(root.querySelectorAll('input')).filter(function (el) {
        return (el.type === 'text' || el.type === 'tel') && visible(el);
      });
    }
    var filled = false;
    for (var k = 0; k < inputs.length; k++) {
      if (await setFieldSmart(inputs[k], mobile)) { filled = true; break; }
    }
    if (!filled) return false;
    var boxes = root.querySelectorAll('input[type="checkbox"]');
    for (var b = 0; b < boxes.length; b++) {
      var lab = boxes[b].id ? document.querySelector('label[for="' + boxes[b].id + '"]') : null;
      var txt = norm((lab ? lab.textContent : '') + ' ' + (boxes[b].parentElement ? boxes[b].parentElement.textContent : ''));
      if (/^Save/i.test(txt)) { if (!boxes[b].checked) boxes[b].click(); break; }
    }
    return true;
  }

  function findTextboxByLabel(keywords) {
    var labels = $all('label');
    for (var i = 0; i < labels.length; i++) {
      var txt = norm(labels[i].textContent);
      for (var k = 0; k < keywords.length; k++) {
        if (txt.indexOf(norm(keywords[k])) >= 0) {
          var id = labels[i].getAttribute('for');
          if (id) { var byId = document.getElementById(id); if (byId && byId.tagName !== 'SELECT') return byId; }
          var wrap = labels[i].closest('td, div, li, tr');
          var ctl = wrap ? wrap.querySelector('input[type="text"], input:not([type]), textarea') : null;
          if (ctl) return ctl;
        }
      }
    }
    return null;
  }

  /* ==== STMT2140 v1.9 begin ====
   * Page 2140 (১৬১ জবানবন্দি ফরম) — Aziz's rule, restated 2026-11-14:
   * (1) ব্যক্তি is selected by the SAVED PGID (the panel PGID field, which
   *     is restored from localStorage — the option text is "(PGID) নাম(বয়স)
   *     >>>ভূমিকা", so matching "(PGID)" in the option text is the reliable
   *     key); (2) তারিখ is left BLANK — the parsed block's date is NOT used
   *     here, and a pre-filled date is cleared at the end; (3) the জবানবন্দি
   *     goes into the বিস্তারিত বিবরণ editor (NEVER "অফিসারের বিস্তারিত");
   *     (4) তদন্তকারী কর্মকর্তা is selected — the block's "অফিসার:" name when
   *     given, otherwise Aziz himself (the recording IO).
   * The v1.7 statement code failed live with "এডিটর পাওয়া যায়নি": it only
   * accepted a <label for=> target whose tag was exactly A-RICH-TEXT-EDITOR
   * and whose label was exactly "বিস্তারিত বিবরণ". findStatementRich() below
   * instead SCORES every rich-text editor / textarea on the page (label,
   * item id, DOM order), hard-excluding anything officer-related. */
  var STMT_DEFAULT_OFFICER = 'আজিজুর রহমান';
  var STMT_DEFAULT_OFFICER_BP_EN = '9000000000';
  var STMT_DEFAULT_OFFICER_BP_BN = '৯২২০২২৬৮৯১';

  function stmtCleanPgid(x) { return String(x || '').trim().toUpperCase().replace(/\s+/g, ''); }

  function stmtOptionText(o) { return String((o && (o.textContent || o.text)) || ''); }

  function stmtFindPgidOption(sel, pgid) {
    if (!sel || !sel.options || !pgid) return null;
    var pg = stmtCleanPgid(pgid);
    if (!pg) return null;
    for (var i = 0; i < sel.options.length; i++) {
      var t = stmtOptionText(sel.options[i]).toUpperCase();
      if (t.indexOf('(' + pg + ')') >= 0 || t.indexOf(pg) >= 0) return sel.options[i];
    }
    return null;
  }

  /* Needles for the officer dropdown. When the block names an officer, ONLY
     that name is used; with no name, the recording IO is Aziz himself, so
     his name / BP (both digit scripts) are the needles. */
  function stmtOfficerNeedles(officerText) {
    var out = [];
    function add(x) { var n = norm(x); if (n && out.indexOf(n) < 0) out.push(n); }
    var raw = String(officerText || '').trim();
    if (raw) {
      add(raw);
      add(raw.replace(/^মোঃ\s*/, ''));
      add(raw.replace(/^মোঃ\s*/, '').slice(0, 10));
      var digits = (P && P.bnToEn ? P.bnToEn(raw) : raw).replace(/[^\d]/g, '');
      if (digits.length >= 6) add(digits);
      return out;
    }
    // v1.10: a settings officer (সেটিংসে নাম/BP রাখা থাকলে) replaces the
    // built-in default. typeof-guarded so this block also runs standalone.
    var custom = (typeof stmtSettingsOfficer === 'function') ? stmtSettingsOfficer() : null;
    if (custom && custom.name) {
      add(custom.name);
      add(custom.name.replace(/^মোঃ\s*/, ''));
      if (custom.bp) { add(custom.bp); add(P && P.enToBn ? P.enToBn(custom.bp) : custom.bp); }
      return out;
    }
    add(STMT_DEFAULT_OFFICER);
    add(STMT_DEFAULT_OFFICER_BP_EN);
    add(STMT_DEFAULT_OFFICER_BP_BN);
    return out;
  }

  function stmtFindOfficerOption(sel, officerText) {
    if (!sel || !sel.options) return null;
    var needles = stmtOfficerNeedles(officerText);
    for (var n = 0; n < needles.length; n++) {
      var nd = needles[n];
      var ndDigits = (P && P.bnToEn ? P.bnToEn(nd) : nd).replace(/\s+/g, '');
      for (var i = 0; i < sel.options.length; i++) {
        var t = norm(stmtOptionText(sel.options[i]));
        if (t.indexOf(nd) >= 0) return sel.options[i];
        if (/^\d+$/.test(ndDigits)) {
          var tDigits = (P && P.bnToEn ? P.bnToEn(t) : t).replace(/\s+/g, '');
          if (tDigits.indexOf(ndDigits) >= 0) return sel.options[i];
        }
      }
    }
    return null;
  }

  /* Select a specific option through the bridge (APEX item API) first,
     verifying by read-back; native value change as fallback. */
  async function stmtSelectOption(sel, opt) {
    if (!sel || !opt) return false;
    if (sel.id) {
      var r = await bridgeCall('setItem', { id: sel.id, value: String(opt.value), probe: null });
      if (r && r.ok) {
        var back = await bridgeCall('getItem', { id: sel.id });
        if (back && String(back.value) === String(opt.value)) return true;
        if (String(sel.value) === String(opt.value)) return true;
      }
    }
    try { setNativeValue(sel, opt.value); } catch (e) {}
    return String(sel.value) === String(opt.value);
  }

  function stmtInPanel(el) { return !!(el && el.closest && el.closest('#cdf-panel')); }

  async function stmtSelectPerson(pgid) {
    var pg = stmtCleanPgid(pgid);
    if (!pg) return false;
    var candidates = [];
    var labelled = null;
    try { labelled = findByLabel(['ব্যক্তি']); } catch (e) {}
    if (labelled && labelled.tagName === 'SELECT' && !stmtInPanel(labelled)) candidates.push(labelled);
    $all('select').forEach(function (sel) {
      if (stmtInPanel(sel)) return;
      if (candidates.indexOf(sel) < 0 && stmtFindPgidOption(sel, pg)) candidates.push(sel);
    });
    for (var i = 0; i < candidates.length; i++) {
      var opt = stmtFindPgidOption(candidates[i], pg);
      if (opt && await stmtSelectOption(candidates[i], opt)) return true;
    }
    return false;
  }

  async function stmtSelectOfficer(officerText, pgid) {
    var candidates = [];
    var tryLabels = ['তদন্তকারী কর্মকর্তা', 'অফিসারের নাম', 'অফিসার'];
    for (var li = 0; li < tryLabels.length; li++) {
      var el = null;
      try { el = findByLabel([tryLabels[li]]); } catch (e) {}
      if (el && el.tagName === 'SELECT' && !stmtInPanel(el) && candidates.indexOf(el) < 0) candidates.push(el);
    }
    $all('select').forEach(function (sel) {
      if (stmtInPanel(sel)) return;
      if (pgid && stmtFindPgidOption(sel, pgid)) return; // the ব্যক্তি list itself
      if (candidates.indexOf(sel) < 0 && stmtFindOfficerOption(sel, officerText)) candidates.push(sel);
    });
    for (var i = 0; i < candidates.length; i++) {
      var opt = stmtFindOfficerOption(candidates[i], officerText);
      if (opt && await stmtSelectOption(candidates[i], opt)) return true;
    }
    return false;
  }

  /* তারিখ ফাঁকা: never fill the statement date on 2140 (Aziz, 2026-11-14).
     A date the page pre-filled is cleared, via the bridge then natively. */
  async function stmtClearDate() {
    // v1.9.2: the pinned P2140 *_DATE id is tried FIRST — the label search
    // can hit another তারিখ field on the page and clear the wrong date.
    var el = null;
    var inputs = $all('input');
    for (var i = 0; i < inputs.length; i++) {
      if (/^P2140_/i.test(inputs[i].id || '') && /DATE/i.test(inputs[i].id || '')) { el = inputs[i]; break; }
    }
    if (!el) {
      try { el = findByLabel(['তারিখ']); } catch (e) {}
      if (el && (stmtInPanel(el) || el.tagName === 'SELECT')) el = null;
    }
    if (!el) return true; // no date field found — nothing to leave filled
    if (!String(el.value || '').trim()) return true; // already blank
    if (el.id) { try { await bridgeCall('setItem', { id: el.id, value: '', probe: null }); } catch (e) {} }
    try { setNativeValue(el, ''); } catch (e) {}
    return String(el.value || '') === '';
  }

  function stmtRichLabel(el) {
    if (!el || !el.id) return '';
    var lab = null;
    try { lab = document.querySelector('label[for="' + el.id + '"]'); } catch (e) {}
    return lab ? norm(lab.textContent) : '';
  }

  function stmtRichScore(el, idx) {
    var lt = stmtRichLabel(el);
    var id = String(el.id || '');
    var score = 0;
    if (lt.indexOf('অফিসার') >= 0) return -1000;
    if (/OFFICER/i.test(id)) return -1000;
    if (lt === 'বিস্তারিত বিবরণ') score += 100;
    else if (lt.indexOf('বিস্তারিত') >= 0 || lt.indexOf('জবানবন্দি') >= 0) score += 60;
    if (/DETAIL|DESCRIPTION|STATEMENT/i.test(id)) score += 30;
    if (/^P2140_/i.test(id)) score += 15;
    if (el.tagName === 'A-RICH-TEXT-EDITOR') score += 20;
    score += Math.max(0, 10 - idx); // the statement editor comes before অফিসারের বিস্তারিত
    return score;
  }

  function findStatementRich() {
    var cands = [];
    $all('a-rich-text-editor, textarea').forEach(function (el) { if (!stmtInPanel(el)) cands.push(el); });
    if (!cands.length) {
      $all('[id]').forEach(function (el) {
        if (stmtInPanel(el)) return;
        if (el.tagName === 'A-RICH-TEXT-EDITOR') cands.push(el);
      });
    }
    var best = null, bestScore = 0;
    for (var i = 0; i < cands.length; i++) {
      var sc = stmtRichScore(cands[i], i);
      try { console.log('[CD Filler] 2140 editor candidate:', cands[i].tagName, cands[i].id || '(no id)', 'label=' + stmtRichLabel(cands[i]), 'score=' + sc); } catch (e) {}
      if (sc > bestScore) { best = cands[i]; bestScore = sc; }
    }
    return best;
  }

  async function stmtSetStatement(el, statement) {
    if (!el || !statement) return false;
    var html = justifiedHtml(statement);
    var probe = statement.trim().slice(0, 18);
    if (el.id) {
      var rr = await bridgeCall('setRich', { id: el.id, html: html, probe: probe });
      if (rr && rr.ok) return true;
    }
    // Fallback 1: the editor's own iframe (id "<item>_ifr", else inside its
    // container) through the editing pipeline, like detailSet() step 4.
    try {
      var frame = el.id ? document.getElementById(el.id + '_ifr') : null;
      var node = el;
      for (var up = 0; node && up < 6 && !frame; up++) {
        node = node.parentElement;
        if (node) frame = node.querySelector ? node.querySelector('iframe') : null;
      }
      if (frame && frame.contentDocument && frame.contentDocument.body) {
        var doc = frame.contentDocument;
        frame.focus(); doc.body.focus();
        var okIns = false;
        try {
          doc.execCommand('selectAll', false, null);
          okIns = doc.execCommand('insertHTML', false, html);
        } catch (e) {}
        if (!okIns || !probeHit(doc.body.innerText, probe)) doc.body.innerHTML = html;
        await sleep(400);
        if (probeHit(doc.body.innerText, probe)) return true;
      }
    } catch (e) {}
    // Fallback 2: a plain textarea holds the submitted value itself.
    if (el.tagName === 'TEXTAREA') {
      try { setNativeValue(el, html); } catch (e) {}
      return probeHit(el.value, probe);
    }
    return false;
  }
  /* ==== STMT2140 v1.9 end ==== */

  async function fill161Step() {
    var r = witState.parsed || doParseWitness();
    var w = r.witness;
    if (!w.name) { log('⚠ আগে সাক্ষীর তথ্য পেস্ট করে যাচাই করুন।'); return; }
    var step = detect161Step();
    var done = [];
    if (step === 'person') {
      // Per Aziz (live test, 2026-11-09): ধরণ = অন্যান্য (not সাক্ষী); the age
      // may ride inside the name "(৫৯)" — the parser already split it out;
      // লিঙ্গ from a name-based guess (labelled as a guess); one address
      // (স্থায়ী preferred) gets প্রকার + free text + জেলা, then উপজেলা after
      // the cascade loads (country pre-selected, district list ready).
      if (await chooseOptionAsync(findByLabel(['ব্যক্তির ধরণ', 'ধরণ']), 'অন্যান্য')) done.push('ধরণ=অন্যান্য');
      if (await setFieldSmart(findByLabel(['ব্যক্তির নাম বাংলায়', 'ব্যক্তির নাম', 'নাম বাংলায়', 'নাম']), w.name)) done.push('নাম');
      if (w.father && await setFieldSmart(findByLabel(['পিতার নাম', 'পিতা']), w.father)) done.push('পিতা');
      if (w.mother && await setFieldSmart(findByLabel(['মাতার নাম', 'মাতা']), w.mother)) done.push('মাতা');
      if (w.age && await fillAgeField(w.age)) done.push('বয়স ' + bnNum(w.age));
      if (w.gender && await chooseOptionAsync(findByLabel(['লিঙ্গ']), w.gender)) done.push('লিঙ্গ=' + w.gender + ' (অনুমান — মিলিয়ে নিন)');
      if (w.mobile) {
        var mobOk = await fillMobileField(w.mobile);
        if (await fillMobileViaNumberType(w.mobile)) mobOk = true;
        if (mobOk) done.push('মোবাইল');
      }
      var addrText = w.permanent || w.present;
      if (addrText) {
        var typeLabel = w.permanent ? 'স্থায়ী ঠিকানা' : 'বর্তমান ঠিকানা';
        if (await chooseOptionAsync(findByLabel(['ঠিকানার প্রকার', 'ঠিকানার ধরন']), typeLabel)) done.push('ঠিকানার প্রকার');
        var addrBox = findTextboxByLabel(['ঠিকানার গ্রাম', 'ঠিকানা']);
        if (addrBox && await setFieldSmart(addrBox, addrText)) done.push('ঠিকানা');
        var distSel = findByLabel(['জেলা']);
        var distName = matchOptionInText(distSel, addrText);
        if (distSel && distName && await chooseOptionAsync(distSel, distName)) {
          done.push('জেলা: ' + distName);
          await sleep(1700); // let the উপজেলা cascade load
          var upSel = findByLabel(['উপজেলা / থানা', 'উপজেলা', 'থানা']);
          var upName = matchOptionInText(upSel, addrText);
          if (upSel && upName && await chooseOptionAsync(upSel, upName)) done.push('উপজেলা: ' + upName);
        }
      }
      log(done.length
        ? ('ধাপ ১ — ' + done.join(', ') + ' বসানো হয়েছে। বাকি ঠিকানা/বিভাগ নিজে মিলিয়ে Create চাপুন; তৈরি হলে পেজের ওপরে বামে "Person (PGID)" দেখা যাবে — তখন "PGID খোঁজো" চাপলেই ধরা পড়বে।')
        : '❌ কোনো ঘর বসানো যায়নি — এটি ব্যক্তি এন্ট্রি পেজ (5899) তো?');
    } else if (step === 'add') {
      // Per Aziz: PGID বসিয়ে ফিল্ডটা আনফোকাস করলেই ডাটাবেজ থেকে তথ্য
      // আমদানি হয়; তারপর নাম বাছাই, ভূমিকা, গ্রেফতারকৃত=না। ঠিকানা ডানে
      // নেওয়া ও Create নিজে; সিরিয়াল ব্যবহারকারী নিজে ভরেন।
      var pg = ($('#cdf-pgid').value || w.pgid || '').trim();
      var pgEl = findByLabel(['ব্যক্তির আইডি']);
      if (pg && await setFieldSmart(pgEl, pg)) {
        done.push('PGID');
        try {
          ['change', 'blur', 'focusout'].forEach(function (t) { pgEl.dispatchEvent(new Event(t, { bubbles: true })); });
          var roleSel0 = findByLabel(['ভূমিকা']);
          if (roleSel0) roleSel0.focus(); else if (pgEl.blur) pgEl.blur();
        } catch (e) {}
      }
      var nmSel = findByLabel(['ব্যক্তির নাম', 'নাম']);
      var loaded = false;
      for (var tries = 0; tries < 9 && nmSel && nmSel.tagName === 'SELECT'; tries++) {
        var realOpts = 0;
        for (var oi = 0; oi < nmSel.options.length; oi++) if (norm(nmSel.options[oi].textContent)) realOpts++;
        if (realOpts > 0) { loaded = true; break; }
        await sleep(700);
      }
      if (loaded && await chooseOptionAsync(nmSel, w.name.replace(/^মোঃ\s*/, '').slice(0, 8))) done.push('নাম');
      if (await chooseOptionAsync(findByLabel(['ভূমিকা']), 'সাক্ষী (প্রসিকিউশন)')) done.push('ভূমিকা=সাক্ষী (প্রসিকিউশন)');
      if (await chooseOptionAsync(findByLabel(['গ্রেফতারকৃত', 'গ্রেফতার']), 'না')) done.push('গ্রেফতারকৃত=না');
      log(done.length
        ? ('ধাপ ২ — ' + done.join(', ') + ' বসানো হয়েছে।' + (loaded ? '' : ' নামের তালিকা লোড হয়নি — PGID ঘর থেকে ফোকাস সরিয়ে আবার দেখুন।') + ' এবার ঠিকানা বাম থেকে ডানে নিয়ে Create চাপুন; সিরিয়াল নিজে ভরবেন।')
        : '❌ ঘর বসানো যায়নি — এটি তদন্তেপ্রাপ্ত ব্যক্তি যোগ পেজ (2042) তো?');
    } else if (step === 'statement') {
      // Per Aziz (restated 2026-11-14, superseding the v1.7 "only the
      // statement" scope): (1) ব্যক্তি selected by the saved PGID, (2) তারিখ
      // left BLANK — w.date is deliberately NOT used on this page, and the
      // field is cleared LAST so nothing re-fills it, (3) জবানবন্দি into
      // বিস্তারিত বিবরণ as justified paragraphs via the editor's own API
      // (NEVER the "অফিসারের বিস্তারিত" editor), (4) তদন্তকারী কর্মকর্তা
      // selected (block's অফিসার, else Aziz himself). Apply Changes stays his.
      var missed = [];
      var pgid = stmtCleanPgid(($('#cdf-pgid') && $('#cdf-pgid').value) || w.pgid || '');
      try { if (!pgid) pgid = stmtCleanPgid(localStorage.getItem('cdf_pgid_v1') || ''); } catch (e) {}
      if (pgid) {
        if (await stmtSelectPerson(pgid)) done.push('ব্যক্তি (' + pgid + ')');
        else missed.push('ব্যক্তি সিলেক্ট হয়নি — তালিকায় (' + pgid + ') আছে তো?');
      } else missed.push('PGID নেই — আগে ধাপ ১-এ "PGID খোঁজো → রাখো" করুন');
      if (w.statement) {
        var richEl = findStatementRich();
        if (richEl && await stmtSetStatement(richEl, w.statement)) done.push('জবানবন্দি (বিস্তারিত বিবরণ)');
        else missed.push('❌ জবানবন্দির এডিটর পাওয়া যায়নি/বসানো যায়নি — এটি ১৬১ জবানবন্দির পেজ (2140) তো?');
      } else missed.push('জবানবন্দির লেখা ব্লকে নেই');
      if (await stmtSelectOfficer(w.officer, pgid)) done.push('তদন্তকারী কর্মকর্তা');
      else missed.push('তদন্তকারী কর্মকর্তা সিলেক্ট হয়নি');
      if (await stmtClearDate()) done.push('তারিখ ফাঁকা রাখা হয়েছে');
      else missed.push('তারিখ ফাঁকা করা যায়নি — হাতে মুছে দিন');
      log(done.length
        ? ('ধাপ ৩ — ' + done.join(', ') + ' বসানো হয়েছে।' + (missed.length ? ' বাকি: ' + missed.join(' · ') + '।' : '') + ' সব যাচাই করে Apply Changes চাপুন।')
        : ('ধাপ ৩ — কিছুই বসানো যায়নি। ' + missed.join(' · ')));
    } else {
      log('⚠ এই পেজটা ১৬১-এর তিন ধাপের কোনোটা মনে হচ্ছে না — সংশ্লিষ্ট পেজে যান (5899 / 2042 / 2140)।');
    }
  }

  function findPgid() {
    // After a person is created, the page header (top-left, ব্যক্তির
    // প্রাথমিক তথ্য) reads: "Person (MYVKB) শুকুর আলী (৫৯) (), পিতা- ...,
    // মাতা- ..., মোবাইল :..." — the PGID is the 5-char alphanumeric token
    // in parentheses right after "Person". (The looser v1.2 search once
    // "found" the word CDMS — hence the strict anchor now.)
    var t = pageText();
    var m = t.match(/Person\s*\(\s*([A-Z0-9]{5})\s*\)/i);
    if (!m && witState.parsed && witState.parsed.witness.name) {
      var idx = t.indexOf(witState.parsed.witness.name);
      if (idx > 0) {
        var near = t.slice(Math.max(0, idx - 80), idx);
        var m2 = near.match(/\(([A-Z0-9]{5})\)/);
        if (m2) m = m2;
      }
    }
    if (!m) m = t.match(/\(([A-Z0-9]{5})\)/);
    if (m) {
      $('#cdf-pgid').value = m[1].toUpperCase();
      log('PGID পাওয়া গেছে: ' + m[1].toUpperCase() + ' — ঠিক থাকলে "রাখো" চাপুন।');
    } else {
      log('⚠ PGID খুঁজে পাওয়া যায়নি — পেজের ওপরে বামে "Person (XXXXX)" দেখে হাতে লিখে "রাখো" চাপুন।');
    }
  }

  /* ==== DDSEARCH v1.8 begin ==== */
  var DD_MIN_OPTIONS = 20;
  var ddCache = new WeakMap();
  var ddState = new WeakMap();
  function ddEnabled() { try { return localStorage.getItem('cdf_ddsearch_off') !== '1'; } catch (e) { return true; } }
  function ddKey(t) { return norm(t).replace(/\s+/g, ''); }
  function ddSig(list) { return list.length + '|' + (list.length ? list[0].v : '') + '|' + (list.length ? list[list.length - 1].v : ''); }
  function ddAllOptions(sel) {
    return Array.prototype.map.call(sel.options, function (o) { return { v: o.value, t: o.text }; });
  }
  function ddRebuild(sel, list, keepValue) {
    var st = ddState.get(sel); if (!st) { st = {}; ddState.set(sel, st); }
    st.building = true;
    sel.innerHTML = '';
    list.forEach(function (o) {
      var op = document.createElement('option');
      op.value = o.v; op.textContent = o.t;
      sel.appendChild(op);
    });
    if (keepValue != null && list.some(function (o) { return o.v === keepValue; })) sel.value = keepValue;
    st.sig = ddSig(list);
    setTimeout(function () { st.building = false; }, 0);
  }
  function ddApply(sel) {
    var st = ddState.get(sel); if (!st) return;
    var all = ddCache.get(sel) || ddAllOptions(sel);
    var q = ddKey(st.q || '');
    var cur = sel.value;
    if (!q) { ddRebuild(sel, all, cur); return; }
    var hits = all.filter(function (o) { return ddKey(o.t).indexOf(q) >= 0; });
    if (cur && !hits.some(function (o) { return o.v === cur; })) {
      var curOpt = null;
      all.forEach(function (o) { if (o.v === cur) curOpt = o; });
      if (curOpt) hits = [curOpt].concat(hits);
    }
    ddRebuild(sel, hits, cur);
  }
  function ddAttach(sel) {
    if (sel.dataset.cdfSearch || sel.multiple) return;
    if (sel.closest && sel.closest('#cdf-panel')) return;
    if (sel.querySelector && sel.querySelector('optgroup')) return;
    if (!sel.options || sel.options.length < DD_MIN_OPTIONS) return;
    sel.dataset.cdfSearch = '1';
    ddCache.set(sel, ddAllOptions(sel));
    ddState.set(sel, { q: '', sig: '' });
    var box = document.createElement('span');
    box.className = 'cdf-ddbox';
    box.innerHTML = '<input type="text" class="cdf-ddq" placeholder="🔍 খুঁজুন… যেমন: দুবলা">' +
      '<span class="cdf-ddn"></span>' +
      '<button type="button" class="cdf-ddx" title="ফিল্টার সরিয়ে সব দেখাও">✖</button>';
    sel.parentNode.insertBefore(box, sel);
    var input = box.querySelector('.cdf-ddq');
    var cnt = box.querySelector('.cdf-ddn');
    input.addEventListener('input', function () {
      var st = ddState.get(sel); st.q = input.value; ddState.set(sel, st);
      ddApply(sel);
      var total = (ddCache.get(sel) || []).length;
      cnt.textContent = input.value.trim() ? bnNum(sel.options.length) + '/' + bnNum(total) : '';
    });
    box.querySelector('.cdf-ddx').addEventListener('click', function () {
      input.value = '';
      var st = ddState.get(sel); st.q = ''; ddState.set(sel, st);
      ddApply(sel); cnt.textContent = ''; input.focus();
    });
    new MutationObserver(function () {
      var st = ddState.get(sel);
      if (!st || st.building) return;
      var now = ddAllOptions(sel);
      if (ddSig(now) === st.sig) return;
      ddCache.set(sel, now);
      if (st.q) ddApply(sel); else st.sig = ddSig(now);
    }).observe(sel, { childList: true });
  }
  function ddDetachAll() {
    $all('.cdf-ddbox').forEach(function (b) { b.remove(); });
    $all('select').forEach(function (sel) {
      if (sel.dataset.cdfSearch) {
        var st = ddState.get(sel); if (st) { st.q = ''; }
        ddApply(sel);
        delete sel.dataset.cdfSearch;
      }
    });
  }
  function ddScan() {
    var cb = document.getElementById('cdf-ddsearch');
    if (cb && !cb.dataset.cdfBound) {
      cb.dataset.cdfBound = '1';
      cb.checked = ddEnabled();
      cb.addEventListener('change', function () {
        try { localStorage.setItem('cdf_ddsearch_off', cb.checked ? '0' : '1'); } catch (e) {}
        if (cb.checked) ddScan(); else ddDetachAll();
      });
    }
    if (!ddEnabled()) return;
    $all('select').forEach(ddAttach);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ddScan);
  else ddScan();
  setInterval(ddScan, 2000);
  /* ==== DDSEARCH v1.8 end ==== */
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { sessInit(buildPanel); });
  else sessInit(buildPanel);
})();
