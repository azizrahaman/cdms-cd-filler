/*
 * CD Filler — MAIN-world bridge (v0.6).
 *
 * The key lesson (from Aziz's own working extension + live tests 2026-11-09):
 * the CDMS rich-text editor keeps its model in the page's JS world, and
 * apex.item('P2031_ACTION_DETAIL').setValue(html) — called from the MAIN
 * world — is the setter that survives a Save. A normal (isolated-world)
 * content script cannot see window.apex at all, so this file is registered
 * as a content script with "world": "MAIN". It exposes no UI; the panel
 * (filler.js, isolated world) talks to it through CustomEvents on document:
 *
 *   request : document.dispatchEvent(new CustomEvent('cdf-bridge-request',
 *               { detail: { id, action, payload } }))
 *   response: document.dispatchEvent(new CustomEvent('cdf-bridge-response',
 *               { detail: { id, result } }))
 */
(function () {
  'use strict';
  if (window.__cdfBridgeInstalled) return;
  window.__cdfBridgeInstalled = true;

  var ITEM = {
    no: 'P2031_ACTION_NO',
    time: 'P2031_ACTION_TIME',
    place: 'P2031_ACTION_PLACE',
    brief: 'P2031_ACTION_BRIEF',
    detail: 'P2031_ACTION_DETAIL'
  };

  function strip(s) { return String(s == null ? '' : s).replace(/<[^>]*>/g, ' '); }
  /* For probe comparisons (v1.9.2): the editor stores HTML — tags,
     &amp;/&nbsp; entities, paragraph gaps — while the probe is raw text,
     so both sides are normalised (entities decoded, whitespace collapsed)
     before comparing; without this, verification fails on text that did
     in fact land. normProbe does NOT strip tags: a plain-text value may
     legitimately contain '<...>' and must survive intact. */
  function normText(s) {
    return strip(s)
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#0?39;|&apos;/gi, "'")
      .replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(+n); })
      .replace(/&amp;/gi, '&')
      .replace(/\s+/g, ' ').trim();
  }
  function normProbe(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function item(id) {
    try { return (window.apex && window.apex.item) ? window.apex.item(id) : null; }
    catch (e) { return null; }
  }
  function setAndCheck(id, value, probe) {
    var it = item(id);
    if (!it || !it.setValue) return false;
    try { it.setValue(value); } catch (e) { return false; }
    if (probe == null) return true;
    try {
      var gv = String(it.getValue() == null ? '' : it.getValue());
      return gv.indexOf(probe) >= 0 || normText(gv).indexOf(normProbe(probe)) >= 0;
    } catch (e) { return false; }
  }

  function setRich(itemId, html, probe) {
    var info = [];
    if (setAndCheck(itemId, html, probe)) {
      return { ok: true, method: 'apex.item setValue (main world)', info: info };
    }
    info.push('apex.item: যাচাই ব্যর্থ/অনুপলব্ধ');
    // Fallback: the item's TinyMCE instance, here in the main world.
    try {
      if (window.tinymce) {
        var host = document.getElementById(itemId);
        var list = [];
        if (window.tinymce.editors) {
          if (Array.isArray(window.tinymce.editors)) list = window.tinymce.editors;
          else Object.keys(window.tinymce.editors).forEach(function (k) { list.push(window.tinymce.editors[k]); });
        }
        for (var i = 0; i < list.length; i++) {
          var ed = list[i], belongs = ed.id === itemId;
          try {
            var ifr = ed.iframeElement || document.getElementById(ed.id + '_ifr');
            if (!belongs && host && ifr && host.contains(ifr)) belongs = true;
          } catch (e) {}
          if (!belongs) continue;
          ed.setContent(html);
          try { ed.fire('change'); ed.setDirty(true); } catch (e) {}
          if (normText(ed.getContent()).indexOf(normProbe(probe)) >= 0) {
            return { ok: true, method: 'TinyMCE (main world, id=' + ed.id + ')', info: info };
          }
        }
        info.push('tinymce: মিলেছে এমন instance নেই/যাচাই ব্যর্থ');
      } else info.push('tinymce: নেই');
    } catch (e) { info.push('tinymce: এরর'); }
    return { ok: false, method: '-', info: info };
  }

  function setDetail(html, probe) { return setRich(ITEM.detail, html, probe); }

  function handle(action, payload) {
    payload = payload || {};
    if (!window.apex || !window.apex.item) {
      return { ok: false, method: '-', info: ['apex main world-এও নেই'] };
    }
    if (action === 'ping') return { ok: true, method: 'bridge', info: [] };
    if (action === 'setDetail') return setDetail(payload.html, payload.probe);
    if (action === 'setRich') {
      if (!payload.id) return { ok: false, method: '-', info: ['setRich: id নেই'] };
      return setRich(payload.id, payload.html, payload.probe);
    }
    if (action === 'setItem') {
      if (!payload.id) return { ok: false, method: '-', info: ['setItem: id নেই'] };
      var okSet = setAndCheck(payload.id, String(payload.value), payload.probe != null ? String(payload.probe) : null);
      return { ok: okSet, method: 'apex.item setValue (main world)', info: okSet ? [] : ['setItem যাচাই ব্যর্থ: ' + payload.id] };
    }
    if (action === 'getItem') {
      if (!payload.id) return { ok: false, method: '-', info: ['getItem: id নেই'] };
      var git = item(payload.id), gv = '';
      try { gv = git ? String(git.getValue() || '') : ''; } catch (e) {}
      return { ok: true, method: 'apex.item getValue', info: [], value: gv };
    }
    if (action === 'setFields') {
      var fields = {};
      if (payload.no != null) fields.no = setAndCheck(ITEM.no, String(payload.no), String(payload.no));
      if (payload.time) fields.time = setAndCheck(ITEM.time, payload.time, payload.time);
      if (payload.place) fields.place = setAndCheck(ITEM.place, payload.place, payload.place);
      if (payload.brief) fields.brief = setAndCheck(ITEM.brief, payload.brief, payload.brief.slice(0, 15));
      var allOk = Object.keys(fields).every(function (k) { return fields[k]; });
      return { ok: allOk, method: 'apex.item setValue (main world)', info: [], fields: fields };
    }
    if (action === 'getDetail') {
      var it = item(ITEM.detail);
      var v = '';
      try { v = it ? String(it.getValue() || '') : ''; } catch (e) {}
      return { ok: true, method: 'apex.item getValue', info: [], length: v.length, text: strip(v).slice(0, 200) };
    }
    return { ok: false, method: '-', info: ['অজানা action'] };
  }

  document.addEventListener('cdf-bridge-request', function (ev) {
    var d = ev && ev.detail;
    if (!d || d.id == null) return;
    var result;
    try { result = handle(d.action, d.payload); }
    catch (e) { result = { ok: false, method: '-', info: ['bridge এরর: ' + (e && e.message)] }; }
    document.dispatchEvent(new CustomEvent('cdf-bridge-response', { detail: { id: d.id, result: result } }));
  });
})();
