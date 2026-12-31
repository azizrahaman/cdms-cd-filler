/*
 * CDMS CD Filler — draft parser (pure functions, no DOM).
 * Parses a case-diary draft in the officer's table format:
 *   ক্রমিক নং | সময় | স্থান | শিরোনাম | মূল বিবরণ
 * one entry per line, Bengali or English digits, and converts values
 * into the exact form CDMS expects (English-digit times, DD-MON-RR dates).
 */
(function (global) {
  'use strict';

  var BN_DIGITS = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
  var EN_TO_BN = { '0': '০', '1': '১', '2': '২', '3': '৩', '4': '৪', '5': '৫', '6': '৬', '7': '৭', '8': '৮', '9': '৯' };
  var MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  function bnToEn(str) {
    return String(str == null ? '' : str).replace(/[০-৯]/g, function (ch) { return BN_DIGITS[ch]; });
  }
  function enToBn(str) {
    return String(str == null ? '' : str).replace(/[0-9]/g, function (ch) { return EN_TO_BN[ch]; });
  }

  /* "১০:২০" / "10.20" / "৯:৩০" / "0930" -> "10:20" / "09:30" (zero-padded HH:MM) */
  function normaliseTime(raw) {
    // v1.9.3: also accept "১০:২০ ঘটিকা", "১০টা ২০" and "10:20 PM".
    var s = bnToEn(String(raw || '')).trim().replace(/ঘটিকা/g, '').trim();
    var ampm = null;
    var apm = s.match(/(AM|PM)\s*$/i);
    if (apm) { ampm = apm[1].toUpperCase(); s = s.slice(0, apm.index).trim(); }
    var tm = s.match(/^(\d{1,2})\s*টা\s*(\d{1,2})(?:\s*মিনিট)?$/);
    if (tm) s = tm[1] + ':' + (tm[2].length === 1 ? '0' + tm[2] : tm[2]);
    var t = s.replace(/\s+/g, '');
    t = t.replace(/(\d)\.(\d)/g, '$1:$2');
    var m = t.match(/^(\d{1,2}):(\d{2})$/) || t.match(/^(\d{2})(\d{2})$/);
    if (!m) return null;
    var hh = parseInt(m[1], 10), mm = parseInt(m[2], 10);
    if (ampm === 'PM' && hh < 12) hh += 12;
    if (ampm === 'AM' && hh === 12) hh = 0;
    if (hh > 23 || mm > 59) return null;
    return (hh < 10 ? '0' : '') + hh + ':' + (mm < 10 ? '0' : '') + mm;
  }

  /* "০৭/১১/২০২৬" or "07/11/2026" -> "07-NOV-26" (CDMS DD-MON-RR) */
  function dateToCdms(raw) {
    var t = bnToEn(String(raw || '')).trim();
    var m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
    if (!m) return null;
    var d = parseInt(m[1], 10), mo = parseInt(m[2], 10), y = parseInt(m[3], 10);
    if (d < 1 || d > 31 || mo < 1 || mo > 12) return null;
    if (y > 99) y = y % 100;
    return (d < 10 ? '0' : '') + d + '-' + MONTHS[mo - 1] + '-' + (y < 10 ? '0' : '') + y;
  }

  function isSerialToken(tok) {
    var t = bnToEn(String(tok || '')).trim();
    return /^\d{1,4}$/.test(t);
  }

  /*
   * Parse the whole pasted draft.
   * Returns { cdNo, cdDate, entries: [{serial, time, place, title, body}], errors: [] }
   * Lines that are not entries (headers, blanks) are collected in `ignored`.
   * A description may itself contain "|" — only the first four pipes split fields.
   */
  function parseDraft(text) {
    var out = { cdNo: null, cdDate: null, entries: [], errors: [], ignored: [], continued: 0, junk: [] };
    var lines = String(text || '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (!line) continue;

      // Header line: "কেস ডায়েরী নং-১০, তারিখ: ০৭/১১/২০২৬" (several spellings seen in the wild).
      // An entry line also mentions ডায়েরী/নং, so a line whose first field is a
      // serial number followed by "|" is ALWAYS an entry, never the header.
      // v1.9.3: a line may be tab-separated instead of '|'-separated
      // (Excel/Word table paste) — '|' wins when present.
      var sep = line.indexOf('|') >= 0 ? '|' : '\t';
      var firstTok = line.split(sep)[0];
      var looksLikeEntry = line.indexOf(sep) > 0 && isSerialToken(firstTok);
      if (!looksLikeEntry && /ডায়েরী|ডায়েরী/.test(line) && /নং/.test(line) && out.entries.length === 0) {
        var noM = line.match(/নং[-\s:：]*([০-৯0-9]+)/);
        if (noM) out.cdNo = parseInt(bnToEn(noM[1]), 10);
        var dateM = line.match(/([০-৯0-9]{1,2}[\/\-.][০-৯0-9]{1,2}[\/\-.][০-৯0-9]{2,4})/);
        if (dateM) out.cdDate = dateToCdms(dateM[1]);
        out.ignored.push(line);
        continue;
      }
      // Column header line
      if (/ক্রমিক/.test(line) && /সময়|সময়/.test(line)) { out.ignored.push(line); continue; }

      var parts = line.split(sep);
      if (!isSerialToken(parts[0])) {
        // A later CD's standalone header line inside a multi-CD paste is not
        // body text. It must START as a header and carry তারিখ/তাং: a narrative
        // continuation may mention "কেস ডায়েরী নং-২৩" mid-sentence and must
        // still be appended to the previous entry (2026-12-08 regression).
        if (/^(কেস্?|কেস)\s*(ডায়েরী|ডাইরী)/.test(line) && /নং/.test(line) && /(তারিখ|তাং)/.test(line)) { out.ignored.push(line); continue; }
        // Not an entry line. Once at least one entry exists, a stray line is
        // the continuation of that entry's description (Word tables break
        // cell text across lines) — append it instead of dropping it.
        if (out.entries.length) {
          var last = out.entries[out.entries.length - 1];
          last.body = (last.body ? last.body + '\n' : '') + line;
          out.continued++;
        } else { out.junk.push(line); out.ignored.push(line); }
        continue;
      }
      if (parts.length < 5) {
        // Looks like an entry (starts with a serial) but columns are missing:
        // surface it as an error, never drop it silently.
        out.errors.push('এন্ট্রি ' + bnToEn(parts[0].trim()) + ': কলাম কম আছে — ক্রমিক | সময় | স্থান | শিরোনাম | বিবরণ (৫টি) দরকার, পাওয়া গেছে ' + parts.length + 'টি');
        out.ignored.push(line);
        continue;
      }

      var serial = parseInt(bnToEn(parts[0].trim()), 10);
      var time = normaliseTime(parts[1]);
      var place = parts[2].trim();
      var title = parts[3].trim();
      var body = parts.slice(4).join('|').trim();
      if (!time) out.errors.push('এন্ট্রি ' + serial + ': সময় বোঝা যায়নি ("' + parts[1].trim() + '")');
      if (!place) out.errors.push('এন্ট্রি ' + serial + ': স্থান খালি');
      if (!title) out.errors.push('এন্ট্রি ' + serial + ': শিরোনাম খালি');
      if (!body) out.errors.push('এন্ট্রি ' + serial + ': বিবরণ খালি');
      out.entries.push({ serial: serial, time: time, place: place, title: title, body: body });
    }
    // Serial sequence check (1..n in order)
    for (var j = 0; j < out.entries.length; j++) {
      if (out.entries[j].serial !== j + 1) {
        out.errors.push('ক্রমিক নং মিলছে না: ' + (j + 1) + ' নম্বর স্থানে ' + out.entries[j].serial + ' পাওয়া গেছে');
        break;
      }
    }
    return out;
  }

  /*
   * Parse a s.161 witness block for the 161 assistant:
   *   নাম: মোঃ ...
   *   পিতা: ...          (পিতার নাম-ও চলবে)
   *   মাতা: ...
   *   বয়স: ১৫
   *   মোবাইল: ০১৭...
   *   বর্তমান ঠিকানা: ...
   *   স্থায়ী ঠিকানা: ...
   *   সাক্ষী নং: ১        (ঐচ্ছিক)
   *   তারিখ: ০৮/০৯/২০২৬   (জবানবন্দির তারিখ, ঐচ্ছিক)
   *   অফিসার: মোঃ ...     (গ্রহণকারী অফিসার, ঐচ্ছিক)
   *   জবানবন্দি:
   *   <বহু লাইনের জবানবন্দির মূল লেখা>
   * Returns { witness: {...}, errors: [] } — digits normalised to English,
   * the date to DD-MON-RR; the statement text itself is left untouched.
   */
  function parseWitness(text) {
    var w = { name: '', father: '', mother: '', age: '', mobile: '', present: '', permanent: '', serial: '', date: '', officer: '', pgid: '', bp: '', statement: '' };
    var errors = [];
    var KEYMAP = [
      [/^নাম$/, 'name'], [/^পিতা(র নাম)?$/, 'father'], [/^মাতা(র নাম)?$/, 'mother'],
      [/^বয়স$/, 'age'], [/^মোবাইল( নম্বর| নং)?$/, 'mobile'],
      [/^বর্তমান ঠিকানা$/, 'present'], [/^স্থায়ী ঠিকানা$/, 'permanent'],
      [/^সাক্ষী নং$/, 'serial'], [/^তারিখ$/, 'date'], [/^অফিসার$/, 'officer'],
      [/^PGID$/i, 'pgid'], [/^বিপি( নম্বর| নং)?$/, 'bp']
    ];
    var lines = String(text || '').split(/\r?\n/);
    var stmtLines = [];
    var inStatement = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (inStatement) { stmtLines.push(line); continue; }
      var m = line.match(/^\s*([^:：]{1,30})\s*[:：]\s*(.*)$/);
      if (m) {
        // The KEYMAP regexes spell nukta letters decomposed (য+় etc.), so
        // normalise the key the same way: "বয়স"/"স্থায়ী" then match whether
        // they were typed with composed য় (U+09DF) or য+়.
        var key = m[1].trim().replace(/\u09DF/g, 'য\u09BC').replace(/\u09DC/g, 'ড\u09BC').replace(/\u09DD/g, 'ঢ\u09BC'), val = m[2].trim();
        if (/^জবানবন্দি/.test(key)) { inStatement = true; if (val) stmtLines.push(val); continue; }
        var matched = false;
        for (var k = 0; k < KEYMAP.length; k++) {
          if (KEYMAP[k][0].test(key)) { w[KEYMAP[k][1]] = val; matched = true; break; }
        }
        if (matched) continue;
      }
      if (/^\s*জবানবন্দি\s*$/.test(line)) { inStatement = true; continue; }
    }
    w.statement = stmtLines.join('\n').trim();
    // Officers write the age inside the name: "শুকুর আলী (৫৯)" — pull it out
    // so the name field gets the clean name and আনুমানিক বয়স gets 59.
    if (w.name) {
      var ageM = w.name.match(/\(\s*([০-৯0-9]{1,3})\s*\)\s*$/);
      if (ageM) {
        if (!w.age) w.age = ageM[1];
        w.name = w.name.replace(/\(\s*[০-৯0-9]{1,3}\s*\)\s*$/, '').trim();
      }
    }
    if (w.age) { var a = bnToEn(w.age).replace(/[^\d]/g, ''); w.age = a || w.age; }
    w.gender = guessGender(w.name);
    if (w.mobile) w.mobile = bnToEn(w.mobile).replace(/[\s-]/g, '');
    if (w.serial) { var s = bnToEn(w.serial).replace(/[^\d]/g, ''); w.serial = s || w.serial; }
    if (w.date) { var d = dateToCdms(w.date); if (d) w.date = d; else errors.push('তারিখ বোঝা যায়নি: "' + w.date + '"'); }
    if (w.pgid) w.pgid = w.pgid.toUpperCase().replace(/\s+/g, '');
    if (!w.name) errors.push('সাক্ষীর নাম নেই (নাম: ...)');
    if (!w.statement) errors.push('জবানবন্দির লেখা নেই (জবানবন্দি: ...)');
    return { witness: w, errors: errors };
  }

  /*
   * Best-effort gender guess from a Bangladeshi name, for the লিঙ্গ dropdown.
   * Returns 'মহিলা', 'পুরুষ', or null when there is no usable signal — the
   * officer verifies; the panel always labels it as a guess.
   */
  /* v1.9.3 (Aziz's approved rule): guess ONLY from strong signals —
     মোঃ/মোহাম্মদ/মুহাম্মদ for male, বেগম/খাতুন/মোসাঃ/মোসাম্মৎ for female.
     Weak surname signals (খান inside খানম, আহমেদ, আক্তার, আলী…) produced
     wrong guesses; with no strong signal the panel leaves লিঙ্গ blank
     for the officer to choose. */
  function guessGender(name) {
    var n = String(name || '');
    if (/বেগম|খাতুন|মোসাঃ|মোসাম্মৎ/.test(n)) return 'মহিলা';
    if (/মোঃ|মোহাম্মদ|মুহাম্মদ/.test(n)) return 'পুরুষ';
    return null;
  }

  var api = { bnToEn: bnToEn, enToBn: enToBn, normaliseTime: normaliseTime, dateToCdms: dateToCdms, parseDraft: parseDraft, parseWitness: parseWitness, guessGender: guessGender };
  global.CDFParser = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
