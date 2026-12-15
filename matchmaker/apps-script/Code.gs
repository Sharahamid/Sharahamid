/**
 * Matchmaker — Google Apps Script backend
 * ---------------------------------------
 * Paste this file into: Google Sheet → Extensions → Apps Script.
 * Run `setup` once, then Deploy → New deployment → Web app.
 *
 * What it does
 *  1. Rebuilds "Match Suggestions" and "Mutual Top Picks" whenever
 *     "All Profiles Master List" changes (checked every 5 minutes, plus
 *     instantly when the app asks for new cards).
 *  2. Keeps every Yes / No / Shared decision in a "Decisions" sheet.
 *     A pair marked No is never suggested again.
 *  3. Serves the app: the card queue, decisions and profile pictures.
 */

const CFG = {
  SHEET_ID: '17UWJj77AhZfmJv_B2KeAbfSbl55fhjVyfRVx0NcqOOg',
  MASTER: 'All Profiles Master List',
  SUGG: 'Match Suggestions',
  MUTUAL: 'Mutual Top Picks',
  DEC: 'Decisions',
  TOP_N: 3,            // suggestions per person
  MAX_AGE_GAP: 10,     // he may be up to 10 years older
  MIN_AGE_GAP: 0,      // she may not be older than him
};

/* ============================== MENU & SETUP ============================== */

/** Works whether this code lives inside the sheet or in a separate Apps Script project. */
function ss_() {
  return SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(CFG.SHEET_ID);
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Matchmaker')
    .addItem('Rebuild match suggestions now', 'rebuildNow')
    .addItem('Run setup again', 'setup')
    .addToUi();
}

/** Run once. Creates the Decisions sheet, installs triggers, rebuilds matches. */
function setup() {
  const ss = ss_();
  [CFG.SUGG, CFG.MUTUAL].forEach(function (name) {
    const sh = ss.getSheetByName(name);
    const backup = name + ' (backup)';
    if (sh && !ss.getSheetByName(backup)) sh.copyTo(ss).setName(backup).hideSheet();
  });
  decisionsSheet_();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (['onSheetEdit_', 'onSheetChange_', 'rebuildIfDirty'].indexOf(t.getHandlerFunction()) > -1) {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('onSheetEdit_').forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger('onSheetChange_').forSpreadsheet(ss).onChange().create();
  ScriptApp.newTrigger('rebuildIfDirty').timeBased().everyMinutes(5).create();
  rebuildNow();
}

function onSheetEdit_(e) {
  if (!e || !e.range || e.range.getSheet().getName() === CFG.MASTER) markDirty_();
}
function onSheetChange_() { markDirty_(); }
function markDirty_() { PropertiesService.getScriptProperties().setProperty('dirty', '1'); }

/** Rebuilds when the master list was edited by hand OR changed by another script. */
function rebuildIfDirty() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('dirty') === '1' || masterHash_() !== props.getProperty('masterHash')) rebuildNow();
}

function masterHash_() {
  const vals = ss_().getSheetByName(CFG.MASTER).getDataRange().getValues();
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(vals));
  return Utilities.base64Encode(bytes);
}

function rebuildNow() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(60000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    props.deleteProperty('dirty');
    const ss = ss_();
    const master = ss.getSheetByName(CFG.MASTER).getDataRange().getValues();
    props.setProperty('masterHash', Utilities.base64Encode(
      Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(master))));
    const decided = decidedKeys_();
    const result = buildMatches(master, decided, CFG);
    writeSuggestions_(ss, result.suggestions);
    writeMutual_(ss, result.mutual);
    props.setProperty('builtAt', new Date().toISOString());
  } finally {
    lock.releaseLock();
  }
}

/* ============================== MATCHING (pure) ============================== */

const COUNTRIES = [
  ['USA', /\b(usa|u\.s\.a|united states|america|new york|texas|california|virginia|florida|michigan|chicago|boston)\b/],
  ['Canada', /\b(canada|toronto|montreal|ottawa|calgary|vancouver|ontario)\b/],
  ['UK', /\b(uk|u\.k|united kingdom|england|london|scotland|manchester|birmingham)\b/],
  ['Australia', /\b(australia|sydney|melbourne|wollongong|brisbane|perth|adelaide)\b/],
  ['Germany', /\bgermany\b/], ['UAE', /\b(uae|dubai|abu dhabi)\b/], ['Malaysia', /\bmalaysia\b/],
  ['Japan', /\bjapan\b/], ['China', /\b(china|beijing|shanghai)\b/], ['Finland', /\bfinland\b/],
  ['New Zealand', /\bnew zealand\b/], ['Denmark', /\bdenmark\b/], ['Norway', /\bnorway\b/],
  ['France', /\bfrance\b/], ['Qatar', /\bqatar\b/], ['Netherlands', /\bnetherlands\b/],
  ['Saudi Arabia', /\b(saudi|ksa|riyadh|jeddah)\b/], ['Singapore', /\bsingapore\b/], ['Italy', /\bitaly\b/],
  ['Sweden', /\bsweden\b/], ['Ireland', /\bireland\b/], ['Korea', /\bkorea\b/], ['Kuwait', /\bkuwait\b/],
  ['Oman', /\boman\b/], ['Turkey', /\b(turkey|turkiye)\b/], ['Belgium', /\bbelgium\b/], ['Austria', /\baustria\b/],
];
const DHAKA = /\b(dhaka|uttara|mirpur|dhanmondi|banani|gulshan|mohammadpur|khilgaon|badda|khilkhet|bashundhara|rampura|motijheel|baridhara|shyamoli|lalmatia|tejgaon|wari|mohakhali|malibagh|moghbazar|shantinagar|jatrabari|keraniganj|savar|cantonment|azimpur|farmgate|niketan|nikunja|basabo|kalabagan|green road|segunbagicha|paltan|elephant road|ganabhaban|airport)\b/;
const CTG = /\b(chittagong|chattogram|chattagram|ctg|patenga|halishahar|agrabad|nasirabad|khulshi|bahaddarhat|panchlaish|sugandha)\b/;

function placeOf_(text) {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return { city: '', abroad: false };
  for (let i = 0; i < COUNTRIES.length; i++) {
    if (COUNTRIES[i][1].test(t)) return { city: COUNTRIES[i][0], abroad: true };
  }
  if (CTG.test(t)) return { city: 'Chittagong', abroad: false };
  if (DHAKA.test(t)) return { city: 'Dhaka', abroad: false };
  if (/\bbangladesh\b/.test(t) && t.replace(/bangladesh/, '').replace(/[^a-z]/g, '') === '') return { city: '', abroad: false };
  const parts = t.split(/[,;/]/).map(function (s) { return s.trim(); }).filter(Boolean);
  const last = (parts[parts.length - 1] || '').replace(/-\d+$/, '').replace(/\b(sadar|district)\b/g, '').trim();
  if (!last || /\d/.test(last)) return { city: '', abroad: false };
  return { city: titleCase_(last), abroad: false };
}

function titleCase_(s) {
  return String(s).replace(/\w\S*/g, function (w) { return w.charAt(0).toUpperCase() + w.slice(1); });
}

function heightIn_(v) {
  const s = String(v || '').replace(/[’‘`´]/g, "'").replace(/[”“]/g, '"');
  let m = s.match(/(\d)\s*(?:'|ft|feet|foot)\s*(\d{1,2}(?:\.\d+)?)?/i);
  if (m) return Number(m[1]) * 12 + (m[2] ? Number(m[2]) : 0);
  m = s.match(/^\s*(\d)\.(\d{1,2})\s*$/);   // 5.4 → 5'4"
  if (m) return Number(m[1]) * 12 + Number(m[2]);
  return null;
}

function fmtHeight_(inch) {
  if (!inch) return '';
  const ft = Math.floor(inch / 12), r = Math.round((inch - ft * 12) * 10) / 10;
  return ft + "'" + r + '"';
}

function eduLevel_(t) {
  t = String(t || '').toLowerCase();
  if (/ph\.?\s?d|doctor of philosophy|doctorate/.test(t)) return 4;
  if (/master|m\.\s?sc|\bmsc\b|\bmba\b|\bm\.?a\b|\bmss\b|\bm\.?s\b|mphil|\bmd\b|\bms\b|\bmds\b|\bllm\b|m\.?eng|fcps|mph\b|\bmcom\b|m\.?pharm/.test(t)) return 3;
  if (/bachelor|b\.\s?sc|\bbsc\b|\bbba\b|\bb\.?a\b|\bbss\b|hons|honours|mbbs|\bbds\b|b\.?arch|\bllb\b|b\.?eng|b\.?pharm|\bbcom\b|\bbs\b|graduat|degree|\bbe\b/.test(t)) return 2;
  if (/hsc|a.?level|alim|diploma/.test(t)) return 1;
  return 0;
}
const EDU_NAME = ['', 'HSC', "Bachelor's", "Master's", 'PhD'];

const SECTORS = [
  ['medicine', /doctor|mbbs|physician|medical|hospital|dental|\bbds\b|surgeon|clinic|pharma|nurs/],
  ['finance', /bank|finance|financial|accounts?\b|accountant|audit|chartered|\bacca\b|\bca\b|insurance|investment|treasury/],
  ['tech', /software|developer|\bit\b|programmer|data (scien|analy|engineer)|devops|cloud|cyber|machine learning|\bai\b|web|tech/],
  ['engineering', /engineer|engineering|architect|\bbuet\b|\bruet\b|\bkuet\b|\bcuet\b/],
  ['academia', /lecturer|professor|teacher|research|postdoc|phd (student|candidate|fellow)|faculty|university/],
  ['government', /govt|government|\bbcs\b|civil service|ministry|magistrate|police|army|navy|air force/],
  ['law', /lawyer|advocate|barrister|\blaw\b|legal|judge/],
  ['business', /business|entrepreneur|proprietor|owner|founder|director|trader/],
];
function sector_(t) {
  t = String(t || '').toLowerCase();
  for (let i = 0; i < SECTORS.length; i++) if (SECTORS[i][1].test(t)) return SECTORS[i][0];
  return '';
}

function maritalOf_(t) {
  t = String(t || '').toLowerCase();
  if (/divorc|widow|separat/.test(t)) return 'prev';
  if (/^\s*married\s*$/.test(t)) return 'married';
  if (/single|never|unmarried/.test(t)) return 'never';
  return '';
}

function parseWishes_(req, nowYear) {
  const t = String(req || '').toLowerCase().replace(/[’‘`´]/g, "'").replace(/[”“]/g, '"').replace(/–|—/g, '-');
  const w = {};
  let m = t.match(/\bage[^.;0-9]{0,30}?(\d{2})\s*(?:-|to|and)\s*(\d{2})/) ||
          t.match(/\baged?\s+between\s+(\d{2})\s*(?:-|to|and)\s*(\d{2})/) ||
          t.match(/(\d{2})\s*(?:-|to)\s*(\d{2})\s*(?:years|yrs)/);
  if (m && +m[1] >= 18 && +m[2] <= 70 && +m[1] <= +m[2]) { w.ageMin = +m[1]; w.ageMax = +m[2]; }
  if (!w.ageMax) {
    m = t.match(/\bage[^.;0-9]{0,30}?(?:up to|upto|below|under|maximum|max|within|not more than|limit)\s*(\d{2})/) ||
        t.match(/(?:up to|upto|below|under|maximum|max)\s*(\d{2})\s*(?:years|yrs)/);
    if (m && +m[1] >= 20 && +m[1] <= 70) w.ageMax = +m[1];
  }
  m = t.match(/\b(19[5-9]\d|20[0-1]\d)\s*(?:-|to)\s*(19[5-9]\d|20[0-1]\d)\b/);
  if (m) { w.byMin = Math.min(+m[1], +m[2]); w.byMax = Math.max(+m[1], +m[2]); }
  m = t.match(/height[^.;]{0,40}?(\d)\s*(?:'|ft|feet|foot)\s*(\d{1,2}(?:\.\d+)?)?/);
  if (m) w.hMin = Number(m[1]) * 12 + (m[2] ? Number(m[2]) : 0);
  const loc = [];
  if (/abroad|outside (of )?bangladesh|overseas|foreign|settled out|move abroad|migrat|\bpr\b|citizen/.test(t)) loc.push('abroad');
  COUNTRIES.forEach(function (c) { if (c[1].test(t)) loc.push(c[0]); });
  if (/\b(in|from|within|based in|living in|settled in) bangladesh\b|bangladesh.?based|stay in bangladesh|bd based/.test(t)) loc.push('bd');
  if (/\b(in|based in|settled in|living in) dhaka\b|dhaka.?based|settled in dhaka/.test(t)) loc.push('Dhaka');
  if (loc.length) w.loc = loc;
  if (/never married|unmarried|not (been )?married before|first marriage/.test(t)) w.neverMarried = true;
  if (/divorc(ed|ee)s? (is |are )?(ok|okay|acceptable|welcome|fine)|divorced or|widow(er)? (is )?(ok|acceptable)/.test(t)) w.prevOk = true;
  return w;
}

function driveId_(url) {
  const m = String(url || '').match(/(?:\/d\/|[?&]id=)([-\w]{20,})/);
  return m ? m[1] : '';
}

function parseProfiles_(values, nowYear) {
  const head = values[0].map(function (h) { return String(h || '').toLowerCase().trim(); });
  function col(re, fallback) {
    for (let i = 0; i < head.length; i++) if (re.test(head[i])) return i;
    return fallback;
  }
  const C = {
    gender: 0,
    name: col(/^name/, 1), by: col(/year of birth|birth/, 2), h: col(/^height/, 3),
    home: col(/hometown/, 4), link: col(/profile link/, 5), src: col(/^source/, 6),
    mar: col(/mar+it+al/, 7), req: col(/requirement/, 8), job: col(/profession/, 9),
    edu: col(/education/, 10),
  };
  const out = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const g = String(row[C.gender] || '').trim().toLowerCase();
    if (g !== 'male' && g !== 'female') continue;
    const raw = String(row[C.name] || '').trim();
    const pm = raw.match(/\(([^()]*)\)\s*$/);
    const loc = pm ? pm[1] : '';
    const name = (pm ? raw.slice(0, pm.index) : raw).trim();
    const by = parseInt(String(row[C.by] || '').match(/(19|20)\d\d/) ? String(row[C.by]).match(/(19|20)\d\d/)[0] : '', 10);
    const link = String(row[C.link] || '').trim();
    const place = placeOf_(loc);
    const home = placeOf_(String(row[C.home] || '').split('/')[0]);
    const p = {
      row: r + 1,
      male: g === 'male',
      name: name || (loc ? '(' + loc + ')' : 'Unnamed'),
      loc: loc,
      city: place.city, abroad: place.abroad,
      home: home.abroad ? '' : home.city,
      by: by || null,
      h: heightIn_(row[C.h]),
      link: link, id: driveId_(link),
      src: String(row[C.src] || '').trim(),
      mar: maritalOf_(row[C.mar]),
      edu: eduLevel_(row[C.edu]),
      sector: sector_(row[C.job]),
      w: parseWishes_(row[C.req], nowYear),
    };
    p.key = p.id || ('row:' + p.name.toLowerCase().replace(/\s+/g, ' ') + ':' + (p.by || ''));
    p.age = p.by ? nowYear - p.by : null;
    out.push(p);
  }
  return out;
}

function pairKey_(m, f) { return m.key + '|' + f.key; }

/** Checks one wish list of `who` against `other`. Returns null if a hard rule fails. */
function wishCheck_(who, other, whoWord, otherWord, reasons) {
  const w = who.w;
  let pts = 0;
  if (other.age != null && (w.ageMin || w.ageMax)) {
    const lo = w.ageMin || 18, hi = w.ageMax || 99;
    if (other.age < lo - 1 || other.age > hi + 1) return null;
    pts += 10; reasons.push('fits ' + whoWord + ' age wish (' + (w.ageMin ? lo + '-' : 'up to ') + hi + ')');
  }
  if (other.by && w.byMin) {
    if (other.by < w.byMin - 1 || other.by > w.byMax + 1) return null;
    pts += 10; reasons.push('fits ' + whoWord + ' birth-year wish');
  }
  if (w.hMin && other.h) {
    if (other.h + 0.5 < w.hMin) return null;
    pts += 8; reasons.push('meets ' + whoWord + ' height wish');
  }
  if (w.loc) {
    const ok = w.loc.some(function (l) {
      if (l === 'abroad') return other.abroad;
      if (l === 'bd') return other.city && !other.abroad;
      return other.city === l;
    });
    if (ok) {
      pts += 10;
      reasons.push(other.abroad ? otherWord + ' lives abroad (' + other.city + '), as wished'
                                : otherWord + ' is based in ' + (other.city || 'Bangladesh') + ', as wished');
    } else if (other.city) {
      pts -= 20;
    }
  }
  if (w.neverMarried && other.mar === 'prev') return null;
  return pts;
}

function scorePair_(m, f) {
  if (!m.by || !f.by) return null;
  if (m.mar === 'married' || f.mar === 'married') return null;
  const gap = f.by - m.by;                         // years he is older
  if (gap < CFG.MIN_AGE_GAP || gap > CFG.MAX_AGE_GAP) return null;
  if (m.h && f.h && m.h <= f.h) return null;       // he must be taller
  const reasons = [];
  let s = 50;
  reasons.push(gap === 0 ? 'same age' : gap + (gap === 1 ? ' yr' : ' yrs') + ' age gap');
  s += gap >= 2 && gap <= 5 ? 18 : gap <= 7 ? (gap <= 1 ? 10 : 12) : 5;
  if (m.h && f.h) {
    const d = Math.round((m.h - f.h) * 10) / 10;
    s += d >= 3 && d <= 8 ? 10 : 5;
    reasons.push('he is ' + d + ' in taller');
  }
  const wm = wishCheck_(m, f, 'his', 'she', reasons); if (wm === null) return null;
  const wf = wishCheck_(f, m, 'her', 'he', reasons); if (wf === null) return null;
  s += wm + wf;
  if (m.city && m.city === f.city) { s += 10; reasons.push('both in ' + m.city); }
  if (m.home && m.home === f.home) { s += 6; reasons.push('same hometown (' + m.home + ')'); }
  if (m.edu && f.edu) {
    if (m.edu === f.edu) { s += 6; reasons.push('both ' + EDU_NAME[m.edu]); }
    else if (m.edu - f.edu === 1) { s += 3; reasons.push('he ' + EDU_NAME[m.edu] + ', she ' + EDU_NAME[f.edu]); }
    else if (f.edu - m.edu >= 2) s -= 4;
  }
  if (m.sector && m.sector === f.sector) { s += 5; reasons.push('both in ' + m.sector); }
  if (m.mar === 'prev' && f.mar === 'prev') { s += 8; reasons.push('both previously married'); }
  else if ((m.mar === 'prev') !== (f.mar === 'prev')) {
    const other = m.mar === 'prev' ? f : m;
    if (!other.w.prevOk) s -= 10;
  }
  return {
    score: s, gap: gap,
    hGap: m.h && f.h ? Math.round((m.h - f.h) * 10) / 10 : null,
    both: m.h && f.h ? 'Yes' : 'Height missing',
    why: reasons.join('; '),
  };
}

/** Pure: master sheet values → suggestions + mutual picks. */
function buildMatches(values, decided, cfg) {
  const nowYear = new Date().getFullYear();
  const people = parseProfiles_(values, nowYear);
  const men = people.filter(function (p) { return p.male; });
  const women = people.filter(function (p) { return !p.male; });
  const topFor = {};      // key → [{other, res}]
  function push(list, item) {
    list.push(item);
    if (list.length > cfg.TOP_N * 4) { list.sort(byScore_); list.length = cfg.TOP_N; }
  }
  men.forEach(function (m) { topFor[m.key + '#' + m.row] = []; });
  women.forEach(function (f) { topFor[f.key + '#' + f.row] = []; });
  for (let i = 0; i < men.length; i++) {
    const m = men[i], ml = topFor[m.key + '#' + m.row];
    for (let j = 0; j < women.length; j++) {
      const f = women[j];
      if (m.key === f.key) continue;
      if (decided[pairKey_(m, f)]) continue;
      const res = scorePair_(m, f);
      if (!res) continue;
      push(ml, { self: m, other: f, res: res });
      push(topFor[f.key + '#' + f.row], { self: f, other: m, res: res });
    }
  }
  const suggestions = [];
  const inTop = {};
  people.forEach(function (p) {
    const list = topFor[p.key + '#' + p.row].sort(byScore_).slice(0, cfg.TOP_N);
    list.forEach(function (it, idx) {
      suggestions.push({ self: p, other: it.other, rank: idx + 1, res: it.res });
      inTop[p.row + '>' + it.other.row] = true;
    });
  });
  const mutual = [];
  suggestions.forEach(function (s) {
    if (s.self.male && inTop[s.other.row + '>' + s.self.row]) mutual.push({ m: s.self, f: s.other, res: s.res });
  });
  mutual.sort(function (a, b) { return b.res.score - a.res.score; });
  return { suggestions: suggestions, mutual: mutual, people: people };
}
function byScore_(a, b) { return b.res.score - a.res.score; }

/* ============================== SHEET OUTPUT ============================== */

function link_(url) {
  return url ? '=HYPERLINK("' + String(url).replace(/"/g, '""') + '","Open profile")' : '';
}
function byAge_(p) { return p.by ? p.by + ' (' + p.age + ')' : ''; }

function writeSuggestions_(ss, rows) {
  const head = ['Profile Row', 'Profile Name', 'Profile Link', 'Gender', 'Birth Year (Age)', 'Height', 'Lives In',
    'Rank', 'Suggested Match', 'Match Link', 'Match Row', 'Match Birth Year (Age)', 'Match Height', 'Match Lives In',
    'Age Gap', 'Height Gap', 'Score', 'Both Rules Checked', 'Why It Fits', 'Check First'];
  const data = rows.map(function (s) {
    const p = s.self, o = s.other, r = s.res;
    return [p.row, p.name, link_(p.link), p.male ? 'Male' : 'Female', byAge_(p), fmtHeight_(p.h), p.city || 'Not given',
      s.rank, o.name, link_(o.link), o.row, byAge_(o), fmtHeight_(o.h), o.city || 'Not given',
      r.gap + (r.gap === 1 ? ' yr' : ' yrs'), r.hGap != null ? r.hGap + ' in' : '', r.score, r.both, r.why, ''];
  });
  writeTable_(ss, CFG.SUGG, head, data);
}

function writeMutual_(ss, rows) {
  const head = ['Groom', 'Groom Link', 'Groom Row', 'Groom Birth Year (Age)', 'Groom Height', 'Groom Lives In',
    'Bride', 'Bride Link', 'Bride Row', 'Bride Birth Year (Age)', 'Bride Height', 'Bride Lives In',
    'Age Gap', 'Score', 'Why It Fits', 'Check First'];
  const data = rows.map(function (x) {
    const m = x.m, f = x.f, r = x.res;
    return [m.name, link_(m.link), m.row, byAge_(m), fmtHeight_(m.h), m.city || 'Not given',
      f.name, link_(f.link), f.row, byAge_(f), fmtHeight_(f.h), f.city || 'Not given',
      r.gap + (r.gap === 1 ? ' yr' : ' yrs'), r.score, r.why, ''];
  });
  writeTable_(ss, CFG.MUTUAL, head, data);
}

function writeTable_(ss, name, head, data) {
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clearContents();
  const all = [head].concat(data);
  if (sh.getMaxRows() < all.length) sh.insertRowsAfter(sh.getMaxRows(), all.length - sh.getMaxRows());
  if (sh.getMaxColumns() < head.length) sh.insertColumnsAfter(sh.getMaxColumns(), head.length - sh.getMaxColumns());
  sh.getRange(1, 1, all.length, head.length).setValues(all);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold');
  sh.setFrozenRows(1);
}

/* ============================== DECISIONS ============================== */

const DEC_HEAD = ['Pair Key', 'Decision', 'Date', 'Man', 'Man Link', 'Man Source', 'Woman', 'Woman Link', 'Woman Source'];

function decisionsSheet_() {
  const ss = ss_();
  let sh = ss.getSheetByName(CFG.DEC);
  if (!sh) {
    sh = ss.insertSheet(CFG.DEC);
    sh.getRange(1, 1, 1, DEC_HEAD.length).setValues([DEC_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function decidedKeys_() {
  const vals = decisionsSheet_().getDataRange().getValues();
  const out = {};
  for (let i = 1; i < vals.length; i++) if (vals[i][0]) out[vals[i][0]] = String(vals[i][1]).toLowerCase();
  return out;
}

function decide_(p) {
  const key = String(p.k || '');
  const d = String(p.d || '').toLowerCase();
  if (!key || ['yes', 'no', 'shared', 'clear'].indexOf(d) < 0) throw new Error('Bad decision');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = decisionsSheet_();
    const vals = sh.getDataRange().getValues();
    let at = -1;
    for (let i = 1; i < vals.length; i++) if (vals[i][0] === key) { at = i + 1; break; }
    if (d === 'clear') {
      if (at > 0) sh.deleteRow(at);
    } else {
      const row = [key, titleCase_(d), new Date(), p.mn || '', p.ml || '', p.ms || '', p.fn || '', p.fl || '', p.fs || ''];
      if (at > 0) {
        const old = vals[at - 1];
        for (let c = 3; c < row.length; c++) if (!row[c]) row[c] = old[c];
        sh.getRange(at, 1, 1, row.length).setValues([row]);
      } else {
        sh.appendRow(row);
      }
    }
  } finally {
    lock.releaseLock();
  }
  markDirty_();   // the freed slot gets a fresh suggestion on the next rebuild
  return { ok: true };
}

/* ============================== WEB APP API ============================== */

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    let out;
    switch (p.action || 'queue') {
      case 'queue': out = queue_(); break;
      case 'decide': out = decide_(p); break;
      case 'img': out = image_(p.id); break;
      case 'rebuild': rebuildNow(); out = { ok: true }; break;
      default: throw new Error('Unknown action');
    }
    return json_(out);
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function person_(p) {
  return { n: p.name, s: p.src, u: p.link, id: p.id, c: p.city || '' };
}

function queue_() {
  rebuildIfDirty();
  const ss = ss_();
  const master = ss.getSheetByName(CFG.MASTER).getDataRange().getValues();
  const people = parseProfiles_(master, new Date().getFullYear());
  const byRow = {};
  people.forEach(function (p) { byRow[p.row] = p; });
  const decided = decidedKeys_();

  const sug = ss.getSheetByName(CFG.SUGG);
  const vals = sug ? sug.getDataRange().getValues() : [];
  const seen = {};
  const pending = [];
  for (let i = 1; i < vals.length; i++) {
    const a = byRow[vals[i][0]], b = byRow[vals[i][10]];
    if (!a || !b || a.male === b.male) continue;
    const m = a.male ? a : b, f = a.male ? b : a;
    const k = pairKey_(m, f);
    if (seen[k] || decided[k]) continue;
    seen[k] = true;
    pending.push({ k: k, sc: Number(vals[i][16]) || 0, m: person_(m), f: person_(f) });
  }
  pending.sort(function (x, y) { return y.sc - x.sc; });

  const dvals = decisionsSheet_().getDataRange().getValues();
  const yes = [], shared = [];
  for (let i = dvals.length - 1; i >= 1; i--) {
    const r = dvals[i];
    const d = String(r[1]).toLowerCase();
    if (d !== 'yes' && d !== 'shared') continue;
    const item = {
      k: r[0], at: r[2] instanceof Date ? r[2].toISOString() : String(r[2]),
      m: { n: r[3], u: r[4], s: r[5], id: driveId_(r[4]) },
      f: { n: r[6], u: r[7], s: r[8], id: driveId_(r[7]) },
    };
    (d === 'yes' ? yes : shared).push(item);
  }
  return {
    ok: true,
    builtAt: PropertiesService.getScriptProperties().getProperty('builtAt') || '',
    pending: pending, yes: yes, shared: shared,
  };
}

/** Returns a picture of the profile file (photo, collage or the first page of a PDF). */
function image_(id) {
  if (!/^[-\w]{20,}$/.test(String(id || ''))) throw new Error('Bad id');
  let blob = null;
  try {
    const r = UrlFetchApp.fetch('https://drive.google.com/thumbnail?sz=w1400&id=' + id, {
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true, followRedirects: true,
    });
    if (r.getResponseCode() === 200 && /^image\//.test(r.getBlob().getContentType() || '')) blob = r.getBlob();
  } catch (err) { /* fall through */ }
  if (!blob) {
    const f = DriveApp.getFileById(id);
    if (/^image\//.test(f.getMimeType()) && f.getSize() < 8 * 1024 * 1024) blob = f.getBlob();
    else blob = f.getThumbnail();
  }
  if (!blob) throw new Error('No picture for this file');
  return { ok: true, mime: blob.getContentType() || 'image/jpeg', b64: Utilities.base64Encode(blob.getBytes()) };
}
