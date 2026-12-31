/*
 * CDMS CD Filler — Word converter (v1.11.2).
 * The verified conversion logic of the standalone Word_to_Filler_Converter
 * page, bundled into the extension: printed-format .docx files and text
 * copied from Word (printed CD tables, s.161 prose) -> Filler format.
 * Fully offline; runs only when the officer uses the Word রূপান্তর tab.
 */
(function (global) {
  'use strict';

/* ================= রূপান্তরের মূল logic (word2filler.py-এর হুবহু port) ================= */
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
function bn2en(s) { return String(s).replace(/[০-৯]/g, d => String(BN_DIGITS.indexOf(d))); }
function en2bn(s) { return String(s).replace(/[0-9]/g, d => BN_DIGITS[+d]); }
function decompose(s) {
  return String(s).replace(/\u09df/g, 'য\u09bc').replace(/\u09dc/g, 'ড\u09bc').replace(/\u09dd/g, 'ঢ\u09bc');
}
function detectText(s) { return decompose(s).replace(/[\u200c\u200d]/g, ''); }

const MONTHS = {};
[['জানুয়ারি',1],['জানুয়ারী',1],['জানু',1],['ফেব্রুয়ারি',2],['ফেব্রুয়ারী',2],['ফেব্রু',2],
 ['মার্চ',3],['এপ্রিল',4],['এপ্রি',4],['মে',5],['জুন',6],['জুলাই',7],['জুলা',7],
 ['আগস্ট',8],['আগষ্ট',8],['আগ',8],['সেপ্টেম্বর',9],['সেপ্টে',9],
 ['অক্টোবর',10],['অক্টো',10],['নভেম্বর',11],['নভে',11],['ডিসেম্বর',12],['ডিসে',12]
].forEach(([k, v]) => { MONTHS[decompose(k)] = v; });
const MONTH_RE = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

function parseBnDate(text) {           // '০৭ এপ্রিল, ২০২৫' -> [7, 4, 2025] | null
  const t = bn2en(text);
  const m = t.match(new RegExp('(\\d{1,2})\\s*(' + MONTH_RE + ')\\s*,?\\s*(\\d{4})'));
  if (!m) return null;
  return [parseInt(m[1], 10), MONTHS[m[2]], parseInt(m[3], 10)];
}
function isSerial(s) {
  const x = String(s).trim().replace(/[।.)]+$/, '').trim();
  return /^[০-৯0-9]{1,4}$/.test(x);
}
function splitAfter(text, marker) {
  const i = text.indexOf(marker);
  return i >= 0 ? text.slice(i + marker.length) : null;
}
function escRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/* ছাপানো সিডি: পুরো সিডি (হেডার + এন্ট্রি) একটাই টেবিলে থাকে */
function convertCDs(items) {
  const made = [];
  let current = null;                    // fallback: হেডার/এন্ট্রি আলাদা টেবিলে এলে
  for (const it of items) {
    if (it.type !== 'tbl') continue;
    const rows = it.rows.map(r => r.map(decompose));
    let no = null, date = null, fir = null;
    for (const r of rows) {
      const rowtext = detectText(r.join(' '));
      if (rowtext.includes(decompose('কেস্ ডাইরীর নং'))) {
        for (const c of r) {
          const dc = detectText(c);
          const m = dc.match(/নং-\s*([০-৯0-9]+)/);
          if (m && no === null) no = parseInt(bn2en(m[1]), 10);
          const d = parseBnDate(dc);
          if (d && date === null) date = d;
        }
      }
      if (rowtext.includes(decompose('মামলার সূত্র'))) {
        for (const c of r) {
          const mf = detectText(c).match(/এফ\s?আই\s?আর নং-\s*([০-৯0-9/]+)/);
          if (mf && fir === null) fir = bn2en(mf[1]).replace(/\//g, '-');
        }
      }
    }
    if (no !== null) current = { no, date, fir };
    let hdrIdx = -1;
    for (let i = 0; i < rows.length; i++) {
      if (detectText(rows[i].join(' ')).includes(decompose('লিপিবদ্ধ করণের নং'))) { hdrIdx = i; break; }
    }
    if (hdrIdx < 0) continue;
    const entries = [];
    for (const r of rows.slice(hdrIdx + 1)) {
      if (r.length < 4) continue;
      const lines = r[0].split('\n').map(x => x.trim()).filter(x => x !== '');
      if (!lines.length || !isSerial(lines[0])) continue;
      entries.push([
        lines[0].replace(/[।.)]+$/, ''),
        lines.slice(1).join(' ').trim(),
        r[1].replace(/\n/g, ' ').trim(),
        r[2].replace(/\n/g, ' ').trim(),
        r[3].trim(),
      ]);
    }
    if (!entries.length || !current || current.no === null) continue;
    made.push(formatCD(current, entries));
    current = null;
  }
  return made;
}

/* একটা সিডির Filler-ফরম্যাট লেখা বানায় (docx ও text — দুই পথেই ব্যবহৃত) */
function formatCD(cur, entries) {
  const [d, mo, y] = cur.date || [0, 0, 0];
  const pad = (n, l) => String(n).padStart(l, '0');
  const dateBn = en2bn(pad(d, 2) + '/' + pad(mo, 2) + '/' + pad(y, 4));
  const label = cur.fir ? 'FIR' + cur.fir : 'Case';
  const fname = label + '_CD-' + en2bn(String(cur.no)) + '_' +
                pad(y, 4) + '-' + pad(mo, 2) + '-' + pad(d, 2) + '.txt';
  const out = [decompose('কেস ডায়েরী নং-') + en2bn(String(cur.no)) + ', তারিখ: ' + dateBn];
  for (const e of entries) out.push(e.join(' | '));
  return {
    fname, text: out.join('\n') + '\n', cdNo: cur.no,
    date: pad(d, 2) + '/' + pad(mo, 2) + '/' + pad(y, 4),
    entries: entries.length, serials: entries.map(e => bn2en(e[0])),
  };
}

function parseNumDate(text) {          // '০৫/১১/২০২৬' -> [5, 11, 2026] | null
  const m = bn2en(text).match(/(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})/);
  if (!m) return null;
  const d = +m[1], mo = +m[2], y = +m[3];
  return (d >= 1 && d <= 31 && mo >= 1 && mo <= 12) ? [d, mo, y] : null;
}
function isTimeLike(s) {
  return /^[০-৯0-9]{1,2}\s*[:.]\s*[০-৯0-9]{2}/.test(String(s).trim());
}

/* Word থেকে কপি করা লেখা (টেবিল পেস্ট) থেকে সিডি —
   দুই আকারই চলে: (ক) tab-দিয়ে-ভাগ-করা সারি, (খ) প্রতি সেলে আলাদা লাইন */
function convertCDsFromText(text) {
  return text.includes('\t') ? convertCDsTSV(text) : convertCDsLineMode(text);
}

/* tab-ওয়ালা পেস্ট: tab = নতুন সেল, লাইন-ভাঙা = আগের সেলেরই পরের প্যারা —
   এই নিয়মে এন্ট্রির আসল ৪টা সেল আবার সাজানো যায় (বহু-প্যারার স্থান/শিরোনামসহ) */
function convertCDsTSV(text) {
  const lines = text.split(/\r?\n/).map(ln => ln.split('\t').map(f => decompose(f.trim())));
  const cds = [];
  let cur = null, entries = [], pendingFir = null, tail = false;
  const orphanEntries = [];
  const TAIL = ['সমীপে পাঠান হইল', 'কিভাবে প্রেরিত হইল', 'ডায়রী শেষ', 'বাংলাদেশ ফরম নং'].map(decompose);
  function joinedOf(i) { return detectText(lines[i].join(' ')); }
  function headerAt(i) {
    const joined = joinedOf(i);
    if (!joined || (lines[i].length > 3)) return null;
    const noM = joined.match(/নং-\s*([০-৯0-9]+)/);
    if (!noM) return null;
    const date = parseBnDate(joined) || parseNumDate(joined);
    const marked = joined.length <= 120 &&
      (joined.includes(decompose('ডায়েরী')) || joined.includes(decompose('কেস্')) ||
       (joined.includes('তারিখ') && lines[i].length <= 2 && joined.length <= 60));
    return (date && marked) ? { no: parseInt(bn2en(noM[1]), 10), date } : null;
  }
  function tailAt(i) {
    const joined = joinedOf(i);
    if (!joined) return false;
    return lines[i].some(f => /^_{5,}$/.test(f)) || lines[i].some(f => f === 'স্বাক্ষর') ||
           TAIL.some(mk => joined.includes(mk));
  }
  function entryStartAt(i) {
    const f = lines[i];
    if (!f || !f[0]) return false;
    const comb = f[0].match(/^([০-৯0-9]{1,4})\s+(.+)$/);
    if (comb && isSerial(comb[1]) && isTimeLike(comb[2])) return true;
    if (!isSerial(f[0])) return false;
    if (f.length >= 2 && isTimeLike(f[1])) return true;
    if (f.length >= 4) return true;
    if (f.length === 1) {
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].join('').trim()) continue;
        return isTimeLike(lines[j][0]);
      }
    }
    return false;
  }
  function gatherEntry(start) {
    const cells = [...lines[start]];
    let i = start + 1;
    while (cells.length < 4 && i < lines.length) {
      if (entryStartAt(i) || headerAt(i) || tailAt(i)) break;
      const L = lines[i];
      if (L.join('').trim()) {
        cells[cells.length - 1] += '\n' + L[0];
        for (const f of L.slice(1)) cells.push(f);
      }
      i++;
    }
    const extra = [];
    while (i < lines.length) {
      if (entryStartAt(i) || headerAt(i) || tailAt(i)) break;
      const t = lines[i].filter(x => x !== '').join(' ');
      if (t) extra.push(t);
      i++;
    }
    let serial, time, place, title, bodyCore;
    if (cells.length >= 5 && isTimeLike((cells[1] || '').trim())) {
      // হাতে-বানানো ৫-কলাম টেবিল: ক্রমিক ও সময় আলাদা সেলে
      serial = (cells[0] || '').replace(/\n/g, ' ').trim();
      time = (cells[1] || '').trim();
      place = (cells[2] || '').replace(/\n/g, ' ').trim();
      title = (cells[3] || '').replace(/\n/g, ' ').trim();
      bodyCore = cells.slice(4).join('\n');
    } else {
      // ছাপানো ফরম: ক্রমিক ও সময় একই সেলে
      const c0 = (cells[0] || '').split('\n').map(s => s.trim()).filter(Boolean);
      serial = c0[0] || '';
      time = c0.slice(1).join(' ');
      const comb = serial.match(/^([০-৯0-9]{1,4})\s+(.+)$/);
      if (comb && isTimeLike(comb[2])) { serial = comb[1]; time = comb[2].trim(); }
      place = (cells[1] || '').replace(/\n/g, ' ').trim();
      title = (cells[2] || '').replace(/\n/g, ' ').trim();
      bodyCore = cells[3] || '';
    }
    serial = serial.replace(/[।.)]+$/, '');
    const body = (bodyCore + (extra.length ? '\n' + extra.join('\n') : '')).trim();
    return { entry: [serial, time, place, title, body], next: i };
  }
  function flushCD() {
    if (cur && entries.length) cds.push(formatCD(cur, entries));
    else if (entries.length) for (const e of entries) orphanEntries.push(e);
    entries = [];
    cur = null;
  }
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].join('').trim()) { i++; continue; }
    if (!tail && entryStartAt(i)) {
      const g = gatherEntry(i);
      entries.push(g.entry);
      i = g.next;
      continue;
    }
    const h = headerAt(i);
    if (h) {
      flushCD();
      cur = { no: h.no, date: h.date, fir: pendingFir };
      tail = false;
      i++;
      continue;
    }
    if (tail || !entries.length) {
      const mf = joinedOf(i).match(/এফ\s?আই\s?আর নং-\s*([০-৯0-9/]+)/);
      if (mf) pendingFir = bn2en(mf[1]).replace(/\//g, '-');
    }
    if (!tail && entries.length && tailAt(i)) { tail = true; i++; continue; }
    i++;
  }
  flushCD();
  return { cds, orphans: orphanEntries.length,
           orphanText: orphanEntries.length ? orphanEntries.map(e => e.join(' | ')).join('\n') + '\n' : '' };
}

function convertCDsLineMode(text) {
  const rows = text.split(/\r?\n/).map(ln => ln.split('\t').map(f => decompose(f.trim())));
  const cds = [];
  let cur = null, entries = [], pendingFir = null, tail = false;
  const orphanEntries = [];
  let ent = null;   // তৈরি-হতে-থাকা এন্ট্রি: {parts:[serial,time,place,title], body:[], stage}
  function flushEntry() {
    if (!ent) return;
    while (ent.parts.length < 4) ent.parts.push('');
    entries.push([ent.parts[0], ent.parts[1], ent.parts[2], ent.parts[3], ent.body.join('\n').trim()]);
    ent = null;
  }
  function flushCD() {
    flushEntry();
    if (cur && entries.length) cds.push(formatCD(cur, entries));
    else if (entries.length) for (const e of entries) orphanEntries.push(e);
    entries = [];
    cur = null;
  }
  function startEntry(serial, time, rest) {
    flushEntry();
    ent = { parts: [serial, time || ''], body: [], stage: 2 };
    for (const f of rest) {
      if (ent.stage < 4) { ent.parts.push(f); ent.stage++; }
      else ent.body.push(f);
    }
  }
  const TAIL = ['সমীপে পাঠান হইল', 'কিভাবে প্রেরিত হইল', 'ডায়রী শেষ', 'বাংলাদেশ ফরম নং'].map(decompose);
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri];
    const joined = detectText(row.join(' '));
    if (!joined) continue;
    // --- সিডি হেডার লাইন? (ছাপানো 'নং- ৩, তারিখ- ০৭ এপ্রিল…' বা হাতে লেখা 'কেস ডায়েরী নং-৫, তারিখ: ০৫/১১/২০২৬')
    const noM = joined.match(/নং-\s*([০-৯0-9]+)/);
    if (noM && (!ent || ent.stage >= 4)) {
      const date = parseBnDate(joined) || parseNumDate(joined);
      const marked = joined.length <= 120 &&
                     (joined.includes(decompose('ডায়েরী')) || joined.includes(decompose('কেস্')) ||
                      (joined.includes('তারিখ') && row.length <= 2 && joined.length <= 60));
      if (date && marked) {
        flushCD();
        cur = { no: parseInt(bn2en(noM[1]), 10), date, fir: pendingFir };
        tail = false;
        continue;
      }
    }
    // --- FIR নম্বর (সূত্র এলাকা থেকে; ফাইলের নামের জন্য)
    if (tail || !entries.length) {
      const mf = joined.match(/এফ\s?আই\s?আর নং-\s*([০-৯0-9/]+)/);
      if (mf) pendingFir = bn2en(mf[1]).replace(/\//g, '-');
    }
    // --- প্রেরণ/স্বাক্ষর অংশ শুরু হলে এন্ট্রি ধরা বন্ধ
    if (!tail && (entries.length || ent)) {
      const underscore = row.some(f => /^_{5,}$/.test(f));
      if (underscore || row.some(f => f === 'স্বাক্ষর') || TAIL.some(mk => joined.includes(mk))) {
        flushEntry();
        tail = true;
        continue;
      }
    }
    if (tail) continue;
    // --- এন্ট্রি শুরু?
    const f0 = row[0] || '';
    let started = false;
    const comb = f0.match(/^([০-৯0-9]{1,4})\s+(.+)$/);
    if (comb && isSerial(comb[1]) && isTimeLike(comb[2])) {
      startEntry(comb[1], comb[2].trim(), row.slice(1));
      started = true;
    } else if (isSerial(f0) && row.length >= 2) {
      if (isTimeLike(row[1])) { startEntry(f0.replace(/[।.)]+$/, ''), row[1], row.slice(2)); started = true; }
      else if (row.length >= 4) { startEntry(f0.replace(/[।.)]+$/, ''), '', row.slice(1)); started = true; }
    } else if (isSerial(f0) && row.length === 1) {
      // serial একা লাইনে — পরের লাইনের শুরুতে সময় থাকলে সেটাই এন্ট্রি
      let nx = null;
      for (let j = ri + 1; j < rows.length; j++) if (rows[j].join('').trim()) { nx = rows[j]; break; }
      if (nx && isTimeLike(nx[0])) {
        startEntry(f0.replace(/[।.)]+$/, ''), nx[0], nx.slice(1));
        ri = rows.indexOf(nx, ri + 1);
        started = true;
      }
    }
    if (started) continue;
    // --- চলতি এন্ট্রির বাকি অংশ (স্থান/শিরোনাম slot, তারপর বিবরণ)
    if (ent) {
      if (ent.stage < 4) {
        for (const f of row) {
          if (!f) continue;
          if (ent.stage < 4) { ent.parts.push(f); ent.stage++; }
          else ent.body.push(f);
        }
      } else {
        const line = row.filter(x => x !== '').join(' ');
        if (line) ent.body.push(line);
      }
    }
    // ent না থাকলে লাইনটা হেডার/অভিযুক্ত অংশের — উপেক্ষা
  }
  flushCD();
  return { cds, orphans: orphanEntries.length,
           orphanText: orphanEntries.length ? orphanEntries.map(e => e.join(' | ')).join('\n') + '\n' : '' };
}

/* পেস্ট করা লেখা থেকে ১৬১-এর প্যারা-তালিকা
   (সূত্র লাইন ভেঙে গিয়ে থাকলে 'জবানবন্দি' পর্যন্ত জোড়া লাগায়) */
function parasFromText(text) {
  const raw = text.split(/\r?\n/);
  const paras = [];
  for (let i = 0; i < raw.length; i++) {
    let ln = raw[i];
    if (isSutraStart(ln.trim())) {
      let guard = 0;
      while (!ln.includes('জবানবন্দি') && i + 1 < raw.length && guard < 4) {
        ln += ' ' + raw[++i].trim();
        guard++;
      }
    }
    paras.push({ type: 'p', text: ln });
  }
  return paras;
}

/* ছাপানো ১৬১: বিবৃতি শুরু হয় সূত্র প্যারাগ্রাফ থেকে
   ("সাক্ষীর জবানবন্দি" শিরোনাম কারো কারো ক্ষেত্রে থাকে না) */
function isSutraStart(p) {
  const t = p.replace(/^[\s:ঃ।-]+/, '');
  return t.startsWith('সূত্র') || t.startsWith('সুত্র') || /^.{0,15}সূত্র/.test(t) || /^.{0,15}সুত্র/.test(t);
}
function extractWitnessName(header) {
  let m = header.match(/সাক্ষী\s+(.+?)\s+এর জবানবন্দি/);
  if (m && !/পিতা|সাং-/.test(m[1]) && m[1].length <= 45) return { chunk: m[1], nameMissing: false };
  m = header.match(/সাক্ষী[ঃ:.\-\s]+(.+?)(?:\(|,|পিতা|মাতা|স্বামী|বয়স|মোবাঃ|সাং-|এর জবানবন্দি)/);
  if (m) {
    const nm = m[1].trim();
    const seg = header.slice(header.indexOf('সাক্ষী'));
    return { chunk: seg.split(/\s+এর জবানবন্দি/)[0], name: nm, nameMissing: false };
  }
  const si = header.indexOf('সাক্ষী');
  const chunk = si >= 0 ? header.slice(si + 'সাক্ষী'.length).split(/\s+এর জবানবন্দি/)[0] : header;
  return { chunk, nameMissing: true };
}
function convert161(items) {
  const paras = items.filter(it => it.type === 'p').map(it => decompose(it.text.trim()));
  const blocks = [], witnesses = [];
  let i = 0;
  while (i < paras.length) {
    const p = paras[i];
    let headSkip = 0;
    if (isSutraStart(p) && !p.includes('জবানবন্দি')) {
      // সূত্র প্যারায় 'জবানবন্দি' নেই, কিন্তু পরের ছোট প্যারাটা শিরোনাম হলে সেটাই হেডার
      for (let j = i + 1; j < Math.min(i + 3, paras.length); j++) {
        if (!paras[j]) continue;
        if (paras[j].includes('জবানবন্দি') && paras[j].length <= 80) { headSkip = j - i; break; }
        break;
      }
    }
    if (!(isSutraStart(p) && (p.includes('জবানবন্দি') || headSkip))) { i++; continue; }
    const header = p;
    const body = [];
    let k = i + 1 + headSkip;
    while (k < paras.length && !paras[k].startsWith('লিপিবদ্ধকারী') &&
           !paras[k].startsWith('সাক্ষীর জবানবন্দি') &&
           !isSutraStart(paras[k])) {
      if (paras[k]) body.push(paras[k]);
      if (paras[k].startsWith('এই আমার জবানবন্দি')) { k++; break; }
      k++;
    }
    i = k;
    const ex = extractWitnessName(header);
    const chunk = ex.chunk;
    const name = ex.nameMissing ? 'সাক্ষী' : (ex.name || chunk.split(/[,(]/)[0].trim());
    const ageM = chunk.match(new RegExp(escRe(name) + '\\s*\\(([০-৯0-9]{1,3})\\)'));
    const age = ageM ? ageM[1] : '';
    let father = '';
    const fm = chunk.match(/পিতা[-ঃ:]\s*(.+?)(?=,\s*(মাতা|মোবা|সাং|এ\/পি|বিপি|পেশা)|$)/);
    if (fm) father = fm[1].trim();
    let mother = '';
    const mom = chunk.match(/মাতা[-ঃ:]\s*(.+?)(?=,\s*(পিতা|মোবা|সাং|এ\/পি|বিপি|পেশা)|$)/);
    if (mom) mother = mom[1].trim();
    let mobile = '', mm = null;
    mm = chunk.match(/মোবা(?:ইল)?[-ঃ:]?\s*([০-৯0-9][০-৯0-9\- ]*)/);
    if (mm) mobile = mm[1].trim();
    let bp = '';
    const bm = chunk.match(/বিপি[-ঃ:]\s*([০-৯0-9]+)/) || header.match(/বিপি[-ঃ:]\s*([০-৯0-9]+)/);
    if (bm) bp = bm[1];
    let present = '', permanent = '';
    const sangM = chunk.match(/সাং[-ঃ:]/);
    if (sangM) {
      let rest = chunk.slice(sangM.index + sangM[0].length);
      const cutM = rest.match(/,\s*(মোবা|পেশা)/);
      if (cutM) rest = rest.slice(0, cutM.index);
      if (rest.includes(', এ/পি')) {
        const idx = rest.indexOf(', এ/পি');
        permanent = rest.slice(0, idx).trim();
        present = rest.slice(idx + ', এ/পি'.length).replace(/^[-ঃ:]?\s*সাং[-ঃ:]/, '').trim();
      } else {
        permanent = rest.trim();
        present = permanent;
      }
    } else if (mobile && mm) {
      present = chunk.slice(mm.index + mm[0].length).replace(/^[\s,]+/, '').trim();
    }
    const lines = [decompose('নাম: ') + name];
    if (father) lines.push(decompose('পিতা: ') + father);
    if (mother) lines.push(decompose('মাতা: ') + mother);
    if (age) lines.push(decompose('বয়স: ') + age);
    if (bp) lines.push(decompose('বিপি: ') + bp);
    if (mobile) lines.push(decompose('মোবাইল: ') + mobile);
    if (present) lines.push(decompose('বর্তমান ঠিকানা: ') + present);
    if (permanent) lines.push(decompose('স্থায়ী ঠিকানা: ') + permanent);
    lines.push(decompose('জবানবন্দি:'));
    for (const b of body) lines.push(b);
    blocks.push(lines.join('\n'));
    witnesses.push({
      name, age, mobileEn: bn2en(mobile).replace(/[-\s]/g, ''),
      stmtChars: body.reduce((a, b) => a + b.length, 0),
      nameMissing: !!ex.nameMissing,
    });
  }
  return { blocks, witnesses };
}

/* ================= .docx খোলা (ZIP reader + XML) ================= */
async function unzipEntry(buf, wanted) {
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 22 - 65536); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ফাইলটা .docx (ZIP) মনে হচ্ছে না');
  const count = dv.getUint16(eocd + 10, true);
  let off = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(off, true) !== 0x02014b50) break;
    const method = dv.getUint16(off + 10, true);
    const csize = dv.getUint32(off + 20, true);
    const nlen = dv.getUint16(off + 28, true);
    const elen = dv.getUint16(off + 30, true);
    const clen = dv.getUint16(off + 32, true);
    const lhofs = dv.getUint32(off + 42, true);
    const name = dec.decode(new Uint8Array(buf, off + 46, nlen));
    if (name === wanted) {
      const lnlen = dv.getUint16(lhofs + 26, true);
      const lelen = dv.getUint16(lhofs + 28, true);
      const data = new Uint8Array(buf, lhofs + 30 + lnlen + lelen, csize);
      if (method === 0) return data;
      if (method === 8) {
        if (typeof DecompressionStream === 'undefined')
          throw new Error('এই ব্রাউজারে docx খোলা যাচ্ছে না — Chrome-এর নতুন সংস্করণ ব্যবহার করুন');
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }
      throw new Error('অজানা compression (' + method + ')');
    }
    off += 46 + nlen + elen + clen;
  }
  throw new Error(wanted + ' পাওয়া যায়নি — এটা কি আসলেই Word ফাইল?');
}

function elKids(el, name) { return [...el.children].filter(c => c.localName === name); }
function elDesc(el, name) {
  const out = [];
  (function walk(n) { for (const c of n.children) { if (c.localName === name) out.push(c); walk(c); } })(el);
  return out;
}
function paraText(p) {
  let out = '';
  const tw = document.createTreeWalker(p, NodeFilter.SHOW_ELEMENT);
  let node;
  while ((node = tw.nextNode())) {
    if (node.localName === 't') out += node.textContent || '';
    else if (node.localName === 'br' || node.localName === 'cr') out += '\n';
    else if (node.localName === 'tab') out += '\t';
  }
  return out;
}
function cellText(tc) {
  // descendant paragraphs: ক্রমিক/সময়ের সেলের ভেতরে nested table থাকে
  return elDesc(tc, 'p').map(p => paraText(p).trim()).filter(x => x !== '').join('\n');
}
function tableRows(tbl) {
  return elKids(tbl, 'tr').map(tr => elKids(tr, 'tc').map(cellText));
}
function bodyItems(doc) {
  const body = elKids(doc.documentElement, 'body')[0];
  const items = [];
  for (const child of body.children) {
    if (child.localName === 'p') items.push({ type: 'p', text: paraText(child) });
    else if (child.localName === 'tbl') items.push({ type: 'tbl', rows: tableRows(child) });
  }
  return items;
}


  var api = { convertCDs: convertCDs, convert161: convert161,
              convertCDsFromText: convertCDsFromText, parasFromText: parasFromText,
              unzipEntry: unzipEntry, bodyItems: bodyItems,
              en2bn: en2bn, bn2en: bn2en };
  global.CDFConvert = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
