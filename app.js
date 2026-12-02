(() => {
  'use strict';

  const PLAY_RATES = [0.7, 0.7, 1];  // speech rate per play: two slow, then normal speed
  const PLAYS_PER_SENTENCE = PLAY_RATES.length;
  const GAP_BETWEEN_PLAYS_MS = 1000;
  const HOLD_TO_PAUSE_MS = 250;
  const READ_VISIBLE_MS = 72 * 60 * 60 * 1000; // read words stay in the row for 72 hours
  const LOG_KEY = 'dv.studyLog';     // { "YYYY-MM-DD": ["word", ...] }
  const READ_KEY = 'dv.readAt';      // { "word": first-read timestamp (ms) }
  const DECK_KEY = 'dv.deck';        // old daily auto-pick (only read once, to migrate into dv.row)
  const ROW_KEY = 'dv.row';          // the Study row: [{ word, addedAt, readAt|null }], added by hand from the Word list
  const REVIEWS_KEY = 'dv.reviews';  // { "word": number of times its story was opened }
  const WORDS_CSV_KEY = 'dv.wordsCsv'; // last words.csv that loaded, for offline use
  const THEME_KEY = 'dv.theme';
  const MUTE_KEY = 'dv.muted';

  // ---------- Storage helpers (never let storage errors break the app) ----------
  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
      if (onStoreSet) onStoreSet(key); // cloud sync listens for changes to learning records
    },
    remove(key) {
      try { localStorage.removeItem(key); } catch { /* ignore */ }
      if (onStoreSet) onStoreSet(key);
    },
  };
  let onStoreSet = null;

  // ---------- CSV ----------
  function parseCSV(text) {
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') inQuotes = false;
        else field += c;
      } else if (c === '"') inQuotes = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.some(f => f.trim())) rows.push(row);
        row = [];
      } else field += c;
    }
    row.push(field);
    if (row.some(f => f.trim())) rows.push(row);
    return rows;
  }

  const esc = s => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Sentence HTML with the studied word highlighted. "[...]" in the data marks what to highlight
  // (needed for conjugated / split forms like "hangt ... af"); otherwise look for the word itself.
  function highlightSentence(raw, word) {
    if (raw.includes('[')) {
      return raw.split(/(\[[^\]]*\])/).map(part =>
        part.startsWith('[') && part.endsWith(']') ? `<mark>${esc(part.slice(1, -1))}</mark>` : esc(part)
      ).join('');
    }
    const mark = (at, len) => esc(raw.slice(0, at)) + `<mark>${esc(raw.slice(at, at + len))}</mark>` + esc(raw.slice(at + len));
    const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Rows typed on the phone have no brackets: try the whole entry (without het/een) as whole words,
    // then its longest single word, then a plain substring search.
    const core = word.replace(/^(het|een)\s+/i, '').replace(/\s*\(.*\)\s*/g, ' ').trim();
    const parts = core.split(/[\s/]+/).filter(p => p.length >= 3).sort((a, b) => b.length - a.length);
    for (const c of [core, ...parts]) {
      const m = new RegExp(`(^|[^\\p{L}])(${escRe(c)})(?![\\p{L}])`, 'iu').exec(raw);
      if (m) return mark(m.index + m[1].length, m[2].length);
    }
    const at = raw.toLowerCase().indexOf(core.toLowerCase());
    return at < 0 ? esc(raw) : mark(at, core.length);
  }

  // Word names drop a leading "de" (so the D section isn't full of nouns); keep the first row of a repeated word.
  const dropDe = w => w.replace(/^de\s+(.)/i, (_, c) => c.toUpperCase());
  const cell = v => (v || '').trim().replace(/;+$/, '').trim();

  function parseWords(text) {
    const rows = parseCSV(text.replace(/^﻿/, '').trim());
    const seen = new Set();
    // Skip the first row only when it is a header ("Words, Example 1, …"); AI-made tables have none.
    const isHeader = r => /^(words?|woord(en)?|nederlands)$/i.test(cell(r[0])) || /^example/i.test(cell(r[1]));
    const body = rows.length && isHeader(rows[0]) ? rows.slice(1) : rows;
    return body.map(r => {
      if (r.slice(1).every(v => !cell(v))) {
        const one = r[0] || '';
        if (/^\s*\|/.test(one)) {
          // A Markdown table row pasted as text: "| word | sentence | English | … |"
          r = one.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
        } else if (/[,;]/.test(one)) {
          // A whole line pasted into column A ("word,sentence,English,…"): split it into its columns.
          const byComma = parseCSV(one)[0] || [];
          r = byComma.length >= 3 ? byComma : one.split(';');
        }
      }
      if (/^[\s:|-]+$/.test(r.join(''))) r = ['']; // a Markdown "| --- | --- |" divider line
      const word = dropDe(cell(r[0]));
      const examples = [];
      for (let i = 1; i < r.length; i += 2) {
        const raw = cell(r[i]);
        if (raw) examples.push({ nl: raw.replace(/[[\]]/g, ''), html: highlightSentence(raw, word), en: cell(r[i + 1]) });
      }
      // Story slides: the word on its own first, then its example sentences.
      const slides = [{ nl: word, html: esc(word), en: '', isWord: true }, ...examples];
      return { word, examples, slides };
    }).filter(w => {
      const key = w.word.toLowerCase();
      if (!w.word || !w.examples.length || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Each word gets a cover picture from a fixed shuffle: looks random, but stays the same between visits.
  const COVER_COUNT = 9;
  // Colour themes: each has its own set of 9 cover pictures. Olive is the original green.
  const PALETTE_KEY = 'dv.palette';
  const PALETTES = {
    olive: { name: 'Olive', dir: 'covers/', swatch: ['#6B7F6E', '#A7B8A7', '#F4EFE8'] },
    lavender: { name: 'Lavender', dir: 'covers/lavender/', swatch: ['#7A6CA8', '#B9AEDB', '#F4F1F8'] },
    blue: { name: 'Pastel Blue', dir: 'covers/blue/', swatch: ['#5F82A8', '#A9C0D9', '#F1F4F8'] },
  };
  let palette = store.get(PALETTE_KEY, 'olive');
  if (!PALETTES[palette]) palette = 'olive';
  const coverFor = i => PALETTES[palette].dir + COVERS[i % COVERS.length];
  const COVERS = (() => {
    const list = Array.from({ length: COVER_COUNT }, (_, i) => `cover-${i + 1}.jpg`);
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  })();

  let WORDS = [];
  function setWords(text) {
    WORDS = parseWords(text || '');
    WORDS.forEach((w, i) => { w.cover = coverFor(i); });
  }

  // The word list comes from the Google Sheet (published as CSV) so words can be added from the phone.
  // If it can't be reached, use words.csv from the site, then the last copy that loaded (offline).
  // Each person links their own published sheet (Profile → Word list); with none, the sample words.csv is used.
  // A signed-in user's link comes from their account. This device used the original sheet before accounts.
  const SHEET_KEY = 'dv.sheetUrl';
  const LEGACY_SHEET = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQ5iNQR0NAour4AAi3x3maT2uUKPDhacQ1DVCUiSqBqY4kqaFIpsMQCc6hLwkKmiJQHqQI9sbYis4WK/pub?output=csv';
  if (store.get(SHEET_KEY, null) === null && store.get(WORDS_CSV_KEY, null)) store.set(SHEET_KEY, LEGACY_SHEET);
  let SHEET_CSV_URL = store.get(SHEET_KEY, '') || '';
  let lastFetch = 0, loadedCsv = '';

  // Fetches one source and returns its text, or null if it can't be reached or holds no words
  // (e.g. a sign-in page instead of CSV). The time stamp gets past Google's few-minute cache.
  async function loadListText(url) {
    try {
      const busted = url.startsWith('http') ? `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}` : url;
      const res = await fetch(busted, { cache: 'no-store' });
      if (!res.ok) return null;
      const text = await res.text();
      return parseWords(text).length ? text : null;
    } catch { return null; }
  }
  function applyList(text) {
    setWords(text);
    store.set(WORDS_CSV_KEY, text);
    loadedCsv = text;
  }

  async function fetchWordList() {
    lastFetch = Date.now();
    for (const url of [SHEET_CSV_URL, 'words.csv'].filter(Boolean)) {
      const text = await loadListText(url);
      if (text) { applyList(text); return; }
    }
    if (!loadedCsv) { loadedCsv = store.get(WORDS_CSV_KEY, ''); setWords(loadedCsv); }
  }

  // ---------- Dates ----------
  const pad = n => String(n).padStart(2, '0');
  const dateKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const todayKey = () => dateKey(new Date());
  function dayLabel(key) {
    const now = new Date();
    if (key === dateKey(now)) return 'Today';
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (key === dateKey(y)) return 'Yesterday';
    const [yy, mm, dd] = key.split('-').map(Number);
    return new Date(yy, mm - 1, dd).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }

  // ---------- Study log ----------
  const getLog = () => store.get(LOG_KEY, {});
  const getReadAt = () => store.get(READ_KEY, {});
  function markStudied(word) {
    const log = getLog();
    const key = todayKey();
    const list = log[key] || [];
    if (!list.includes(word)) { list.push(word); log[key] = list; store.set(LOG_KEY, log); }
    const readAt = getReadAt();
    if (!readAt[word]) { readAt[word] = Date.now(); store.set(READ_KEY, readAt); }
    // In the Study row, finishing the story (after it was added) starts its 72 hours.
    const row = getRow(), entry = row.find(e => e.word === word);
    if (entry && !entry.readAt) {
      entry.readAt = Date.now();
      delete entry.progress; delete entry.quizPick;
      saveRow(row);
    }
  }
  // Where an unfinished story was left (slide index) and which sentence its quiz uses, so it resumes there.
  const unreadEntry = word => getRow().find(e => e.word === word && !e.readAt);
  function saveProgress(word, patch) {
    const row = getRow(), entry = row.find(e => e.word === word && !e.readAt);
    if (!entry) return;
    Object.assign(entry, patch);
    saveRow(row);
  }
  const studiedToday = () => getLog()[todayKey()] || [];

  // Words studied before read times were tracked count as read at the start of the day they were logged.
  function migrateReadAt() {
    if (store.get(READ_KEY, null)) return;
    const readAt = {};
    for (const [key, words] of Object.entries(getLog())) {
      const [y, m, d] = key.split('-').map(Number);
      const t = new Date(y, m - 1, d).getTime();
      for (const w of words) if (!readAt[w] || t < readAt[w]) readAt[w] = t;
    }
    store.set(READ_KEY, readAt);
  }

  const getReviews = () => store.get(REVIEWS_KEY, {});
  function countReview(word) {
    const reviews = getReviews();
    reviews[word] = (reviews[word] || 0) + 1;
    store.set(REVIEWS_KEY, reviews);
  }
  // Before reviews were counted, each logged day counts as one review.
  function migrateReviews() {
    if (store.get(REVIEWS_KEY, null)) return;
    const reviews = {};
    for (const words of Object.values(getLog())) for (const w of words) reviews[w] = (reviews[w] || 0) + 1;
    store.set(REVIEWS_KEY, reviews);
  }

  // Self-rating set by swiping a word in the Word list (+1 / −1), no limits; starts at 0.
  const RATING_KEY = 'dv.ratings';
  const getRatings = () => store.get(RATING_KEY, {});
  function changeRating(word, delta) {
    const ratings = getRatings();
    ratings[word] = (ratings[word] || 0) + delta;
    store.set(RATING_KEY, ratings);
    return ratings[word];
  }

  // Words used to be listed as "De xxx"; the article was dropped. Move saved progress to the new names.
  function migrateDeNames() {
    const ratings = getRatings();
    if (Object.keys(ratings).some(w => dropDe(w) !== w)) {
      for (const w of Object.keys(ratings)) {
        const n = dropDe(w);
        if (n !== w) { ratings[n] = (ratings[n] || 0) + ratings[w]; delete ratings[w]; }
      }
      store.set(RATING_KEY, ratings);
    }
    const readAt = getReadAt(), reviews = getReviews(), log = getLog();
    const deck = store.get(DECK_KEY, null);
    let changed = false;
    for (const w of Object.keys(readAt)) {
      const n = dropDe(w);
      if (n !== w) { readAt[n] = Math.min(readAt[n] || Infinity, readAt[w]); delete readAt[w]; changed = true; }
    }
    for (const w of Object.keys(reviews)) {
      const n = dropDe(w);
      if (n !== w) { reviews[n] = (reviews[n] || 0) + reviews[w]; delete reviews[w]; changed = true; }
    }
    for (const day of Object.keys(log)) {
      const renamed = [...new Set(log[day].map(dropDe))];
      if (renamed.join('\n') !== log[day].join('\n')) { log[day] = renamed; changed = true; }
    }
    if (deck && deck.words.some(w => dropDe(w) !== w)) { deck.words = [...new Set(deck.words.map(dropDe))]; store.set(DECK_KEY, deck); }
    if (changed) { store.set(READ_KEY, readAt); store.set(REVIEWS_KEY, reviews); store.set(LOG_KEY, log); }
  }

  // ---------- Study row: words are added by hand (Word list → swipe left → Study) ----------
  // A word stays until 72 hours after it is first read; after that it can be added again.
  function getRow() { return store.get(ROW_KEY, null) || []; }
  function saveRow(row) { store.set(ROW_KEY, row); }
  const isLive = e => !e.readAt || Date.now() - e.readAt < READ_VISIBLE_MS;
  const inRow = word => getRow().some(e => e.word === word && isLive(e));
  function addToRow(word) {
    if (inRow(word)) return false;
    const row = getRow().filter(e => e.word !== word);
    row.push({ word, addedAt: Date.now(), readAt: null });
    saveRow(row);
    return true;
  }
  // Drop words whose 72 hours are over, and words no longer in the sheet.
  function pruneRow() {
    if (!WORDS.length) return;
    const inList = new Set(WORDS.map(w => w.word));
    const row = getRow();
    const kept = row.filter(e => inList.has(e.word) && isLive(e));
    if (kept.length !== row.length) saveRow(kept);
  }
  // One time: today's unread auto-picks and the words read in the last 72 hours move into the row.
  function migrateRow() {
    if (store.get(ROW_KEY, null)) return;
    const now = Date.now(), readAt = getReadAt(), row = [];
    const deck = store.get(DECK_KEY, null);
    (deck ? deck.words : []).forEach((w, i) => { if (!readAt[w]) row.push({ word: dropDe(w), addedAt: now - i, readAt: null }); });
    for (const [w, t] of Object.entries(readAt)) {
      if (now - t < READ_VISIBLE_MS && !row.some(e => e.word === w)) row.push({ word: w, addedAt: t, readAt: t });
    }
    saveRow(row);
  }

  // One-time sample history so the month list isn't empty on first launch.
  const SEED_KEY = 'dv.seeded';
  const SAMPLE_YESTERDAY = ['vertrouwen op', 'twijfelen aan', 'klagen over', 'deelnemen aan', 'solliciteren naar'];
  function seedSampleHistory() {
    if (store.get(SEED_KEY, false)) return;
    const log = getLog();
    const y = new Date(); y.setDate(y.getDate() - 1);
    const key = dateKey(y);
    log[key] = [...new Set([...SAMPLE_YESTERDAY, ...(log[key] || [])])];
    store.set(LOG_KEY, log);
    store.set(SEED_KEY, true);
  }

  // ---------- Study tab rendering ----------
  const $ = id => document.getElementById(id);

  // Today's unread picks first, then words read in the last 72 hours (oldest read first).
  function storyOrder() {
    const byWord = new Map(WORDS.map(w => [w.word, w]));
    const live = getRow().filter(e => byWord.has(e.word) && isLive(e));
    const unread = live.filter(e => !e.readAt).sort((a, b) => b.addedAt - a.addedAt); // newest added first
    const recent = live.filter(e => e.readAt).sort((a, b) => a.readAt - b.readAt);   // oldest read first
    return [...unread, ...recent].map(e => byWord.get(e.word));
  }

  let renderedOrder = '';
  function renderStories() {
    const readIn = new Set(getRow().filter(e => e.readAt).map(e => e.word));
    const order = storyOrder();
    renderedOrder = order.map(w => w.word).join('|');
    const todayCount = studiedToday().length;
    let html = `
      <div class="story-item today" role="listitem" aria-label="${todayCount} words studied today">
        <div class="ring"><div class="ring-inner">
          <span class="today-num">${todayCount}</span><span class="today-unit">word${todayCount === 1 ? '' : 's'}</span>
        </div></div>
        <div class="story-label">Studied today</div>
      </div>`;
    order.forEach((w, i) => {
      const isSeen = readIn.has(w.word);
      html += `
        <button class="story-item${isSeen ? ' seen' : ''}" role="listitem" data-index="${i}" aria-label="Study ${esc(w.word)}${isSeen ? ' (read)' : ''}">
          <div class="ring"><div class="ring-inner"><img src="${w.cover}" alt="" decoding="async"></div></div>
          <div class="story-label">${esc(w.word)}</div>
        </button>`;
    });
    html += `
      <button class="story-item add" role="listitem" aria-label="Add words from the Word list">
        <div class="ring"><div class="ring-inner">+</div></div>
        <div class="story-label">Add words</div>
      </button>`;
    $('stories').innerHTML = html;
  }

  function renderMonth() {
    const log = getLog();
    const now = new Date();
    const prefix = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
    const days = Object.keys(log).filter(k => k.startsWith(prefix) && log[k].length).sort().reverse();
    const unique = new Set(days.flatMap(k => log[k]));

    $('monthTitle').textContent = `Studied in ${now.toLocaleDateString('en-US', { month: 'long' })}`;
    $('monthCount').textContent = unique.size;

    $('monthList').innerHTML = days.length
      ? days.map(k => `
          <div class="day">
            <div class="day-head"><h3>${dayLabel(k)}</h3><span>${log[k].length}</span></div>
            <ul>${log[k].map(w => `<li>${esc(w)}</li>`).join('')}</ul>
          </div>`).join('')
      : `<p class="empty">No words studied yet this month.<br>Tap a circle above to start.</p>`;
  }

  function renderStudy() { renderStories(); renderMonth(); }

  // ---------- Speech ----------
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
  let dutchVoice = null;
  function pickVoice() {
    if (!synth) return;
    const voices = synth.getVoices();
    dutchVoice = voices.find(v => /^nl[-_]NL/i.test(v.lang)) || voices.find(v => /^nl/i.test(v.lang)) || null;
  }
  if (synth) { pickVoice(); synth.addEventListener?.('voiceschanged', pickVoice); }

  // Rough speaking time at normal speed (rate 1).
  const estimateMs = text => Math.max(1500, text.length * 68);

  // Calls done() once the sentence finished (or a timer stands in when muted / unsupported).
  // force: play even when the story viewer is muted (an explicit tap on a sentence).
  function speak(text, rate, done, force = false) {
    let finished = false, safety = 0;
    const finish = () => { if (!finished) { finished = true; clearTimeout(safety); done(); } };
    const est = estimateMs(text) / rate;
    if ((muted && !force) || !synth) { safety = setTimeout(finish, est); return; }
    safety = setTimeout(finish, est * 3 + 2000); // Some browsers never fire 'end'
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'nl-NL';
    if (dutchVoice) u.voice = dutchVoice;
    u.rate = rate;
    u.onend = finish;
    u.onerror = finish;
    synth.speak(u);
  }

  // ---------- Word list tab ----------
  const openWords = new Set();   // expanded rows survive re-renders
  let listToken = 0;

  // Sort: A–Z with letter headers, newest added first, or lowest self-rating first (grouped by score, A–Z within).
  const SORT_KEY = 'dv.wordSort';
  let wordSort = store.get(SORT_KEY, 'az');
  if (wordSort === 'oldest') { wordSort = 'score'; store.set(SORT_KEY, wordSort); } // that option was replaced
  if (!['az', 'newest', 'score'].includes(wordSort)) wordSort = 'az';

  // "Study" button (left swipe): adds the word to the Study row; shows "In Study" while it's still there.
  const addBtnInner = added => added
    ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg><span>In Study</span>`
    : `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></svg><span>Study</span>`;
  function syncAddBtn(item) {
    const btn = item.querySelector('.wl-act.add');
    const added = inRow(item.dataset.word);
    btn.disabled = added;
    btn.innerHTML = addBtnInner(added);
    btn.setAttribute('aria-label', added ? 'Already in Study' : 'Add to Study');
  }

  const fmtScore = n => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
  const scorePill = n =>
    `<span class="wl-score${n > 0 ? ' pos' : n < 0 ? ' neg' : ''}" aria-label="Self-rating ${n}">${fmtScore(n)}</span>`;

  function renderWordList() {
    const ratings = getRatings();
    const byName = (a, b) => a.word.localeCompare(b.word, 'nl', { sensitivity: 'base' });
    const score = w => ratings[w.word] || 0;
    const sorted = wordSort === 'az' ? [...WORDS].sort(byName)
      : wordSort === 'newest' ? [...WORDS].reverse()
      : [...WORDS].sort((a, b) => score(a) - score(b) || byName(a, b));
    $('wordTotal').textContent = sorted.length;
    document.querySelectorAll('.wl-sort button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.sort === wordSort)));
    let html = wordSort === 'newest' ? '<div class="wl-list-gap"></div>' : '', letter = '', group = null;
    const letters = [];
    sorted.forEach(w => {
      const first = w.word[0].toUpperCase();
      if (wordSort === 'az' && first !== letter) {
        letter = first; letters.push(letter);
        html += `<div class="wl-anchor" id="wl-letter-${letters.length - 1}"></div><h3 class="wl-letter">${esc(letter)}</h3>`;
      }
      if (wordSort === 'score' && score(w) !== group) {
        group = score(w);
        html += `<h3 class="wl-letter">Score ${fmtScore(group)}</h3>`;
      }
      const open = openWords.has(w.word);
      html += `
        <div class="wl-item${open ? ' open' : ''}" data-word="${esc(w.word)}">
          <div class="wl-swipe">
            <button class="wl-act plus" data-delta="1" tabindex="-1" aria-label="Rating +1">+1</button>
            <button class="wl-act add" tabindex="-1">${addBtnInner(false)}</button>
            <button class="wl-act minus" data-delta="-1" tabindex="-1" aria-label="Rating −1">−1</button>
            <button class="wl-row" aria-expanded="${open}">
              <img class="wl-cover" src="${w.cover}" alt="" decoding="async" draggable="false">
              <span class="wl-word">${esc(w.word)}</span>
              ${scorePill(ratings[w.word] || 0)}
              <svg class="wl-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
            </button>
          </div>
          <div class="wl-panel"><div class="wl-panel-inner">
            ${w.examples.map((ex, i) => `
              <button class="wl-sentence" data-ex="${i}" aria-label="Play: ${esc(ex.nl)}">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
                <span><span class="wl-nl">${ex.html}</span><span class="wl-en">${esc(ex.en)}</span></span>
              </button>`).join('')}
          </div></div>
        </div>`;
    });
    $('wordList').innerHTML = html || `<p class="empty">No words yet — add some to words.csv</p>`;
    $('azIndex').innerHTML = letters.map((l, i) =>
      `<button data-i="${i}" aria-label="Jump to ${esc(l)}">${esc(l)}</button>`).join('');
    updateListHelpers();
  }

  // ---------- A–Z jump bar & back-to-top ----------
  const onWordsTab = () => $('view-words').classList.contains('active');
  function updateListHelpers() {
    const az = onWordsTab() && wordSort === 'az' && WORDS.length > 0;
    $('azIndex').hidden = !az;
    document.body.classList.toggle('az-on', az);
    $('toTop').classList.toggle('show', onWordsTab() && window.scrollY > 600);
  }

  function jumpToLetter(i) {
    const anchor = $(`wl-letter-${i}`);
    if (!anchor) return;
    window.scrollTo({ top: anchor.getBoundingClientRect().top + window.scrollY - 4 });
  }

  // Tap or slide a finger along the bar, like the Contacts app; a big letter shows where you are.
  (() => {
    const bar = $('azIndex'), bubble = $('azBubble');
    let current = -1, active = false, hideTimer = 0;
    const pick = y => {
      const btns = bar.querySelectorAll('button');
      if (!btns.length) return;
      const first = btns[0].getBoundingClientRect(), last = btns[btns.length - 1].getBoundingClientRect();
      const step = (last.bottom - first.top) / btns.length;
      const i = Math.max(0, Math.min(btns.length - 1, Math.floor((y - first.top) / step)));
      if (i === current) return;
      current = i;
      bubble.textContent = btns[i].textContent;
      jumpToLetter(i);
    };
    bar.addEventListener('pointerdown', e => {
      active = true; current = -1;
      clearTimeout(hideTimer);
      try { bar.setPointerCapture(e.pointerId); } catch { /* keep going without capture */ }
      bubble.classList.add('show');
      pick(e.clientY);
      e.preventDefault();
    });
    bar.addEventListener('pointermove', e => { if (active) pick(e.clientY); });
    const end = () => {
      if (!active) return;
      active = false;
      hideTimer = setTimeout(() => bubble.classList.remove('show'), 350);
    };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
    // Keyboard users: Enter/Space on a letter.
    bar.addEventListener('keydown', e => {
      const b = e.target.closest('button[data-i]');
      if (b && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); jumpToLetter(Number(b.dataset.i)); }
    });
  })();

  let scrollQueued = false;
  window.addEventListener('scroll', () => {
    if (scrollQueued) return;
    scrollQueued = true;
    requestAnimationFrame(() => { scrollQueued = false; updateListHelpers(); });
  }, { passive: true });
  $('toTop').addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

  document.querySelector('.wl-sort').addEventListener('click', e => {
    const b = e.target.closest('button[data-sort]');
    if (!b || b.dataset.sort === wordSort) return;
    wordSort = b.dataset.sort;
    store.set(SORT_KEY, wordSort);
    stopListSpeech();
    renderWordList();
    window.scrollTo({ top: 0 });
  });

  // ---------- "Check for new words" button ----------
  let toastTimer = 0;
  function showToast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  let pendingList = '';
  async function checkForNewWords() {
    const btn = $('refreshWords');
    if (btn.classList.contains('spinning')) return;
    btn.classList.add('spinning');
    const text = SHEET_CSV_URL ? await loadListText(SHEET_CSV_URL) : await loadListText('words.csv');
    lastFetch = Date.now();
    btn.classList.remove('spinning');
    if (!text) { showToast("Couldn't reach the word list — check your connection"); return; }
    const have = new Set(WORDS.map(w => w.word.toLowerCase()));
    const added = parseWords(text).filter(w => !have.has(w.word.toLowerCase()));
    if (added.length) {
      pendingList = text;
      const n = added.length;
      $('newWordsTitle').textContent = `Load ${n} new word${n === 1 ? '' : 's'}?`;
      const names = added.slice(0, 5).map(w => w.word).join(', ');
      $('newWordsList').textContent = n > 5 ? `${names} + ${n - 5} more` : names;
      $('newWordsModal').hidden = false;
      $('newWordsLoad').focus();
    } else if (text !== loadedCsv) {
      applyList(text);
      renderStudy(); renderWordList();
      showToast('No new words · sentences updated');
    } else {
      showToast('No new words · edits can take ~5 min');
    }
  }
  function closeNewWords() { $('newWordsModal').hidden = true; pendingList = ''; }

  $('refreshWords').addEventListener('click', checkForNewWords);
  $('newWordsLater').addEventListener('click', closeNewWords);
  $('newWordsModal').addEventListener('click', e => { if (e.target === e.currentTarget) closeNewWords(); });
  $('newWordsLoad').addEventListener('click', () => {
    const before = WORDS.length;
    applyList(pendingList);
    closeNewWords();
    renderStudy(); renderWordList();
    const n = WORDS.length - before;
    showToast(`Added ${n} word${n === 1 ? '' : 's'} · tap + on Study to practise`);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('newWordsModal').hidden) closeNewWords(); });

  function stopListSpeech() {
    listToken++;
    document.querySelectorAll('.wl-sentence.playing').forEach(b => b.classList.remove('playing'));
    if (synth) synth.cancel();
  }

  // ---------- Swipe a word: right reveals +1, left reveals −1 ----------
  const ACT_W = 76, OPEN_AT = 52;
  const openWidth = x => (x > 0 ? ACT_W : 2 * ACT_W); // right: +1 · left: Study and −1
  let swipe = null, openSwipe = null, suppressClickUntil = 0, suppressRow = null;
  function setOffset(row, x, animate) {
    row.style.transition = animate ? '' : 'none';
    row.style.transform = x ? `translateX(${x}px)` : '';
  }
  function closeOpenSwipe() {
    if (!openSwipe) return;
    setOffset(openSwipe.row, 0, true);
    openSwipe = null;
  }
  $('wordList').addEventListener('pointerdown', e => {
    const row = e.target.closest('.wl-row');
    if (!row || e.button > 0) return;
    if (openSwipe && openSwipe.row !== row) closeOpenSwipe();
    swipe = { row, id: e.pointerId, x0: e.clientX, y0: e.clientY, axis: null, x: 0,
      base: openSwipe && openSwipe.row === row ? openSwipe.offset : 0 };
  });
  $('wordList').addEventListener('pointermove', e => {
    if (!swipe || e.pointerId !== swipe.id) return;
    const dx = e.clientX - swipe.x0, dy = e.clientY - swipe.y0;
    if (!swipe.axis) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      swipe.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (swipe.axis === 'y') { swipe = null; closeOpenSwipe(); return; }
      try { swipe.row.setPointerCapture(e.pointerId); } catch { /* fine without */ }
      syncAddBtn(swipe.row.closest('.wl-item'));
    }
    let x = swipe.base + dx;
    const w = openWidth(x);
    if (Math.abs(x) > w) x = Math.sign(x) * (w + (Math.abs(x) - w) * 0.3); // rubber band
    swipe.x = x;
    setOffset(swipe.row, x, false);
    e.preventDefault();
  });
  function endSwipe(e) {
    if (!swipe || e.pointerId !== swipe.id) return;
    const s = swipe;
    swipe = null;
    if (s.axis !== 'x') return;
    suppressClickUntil = Date.now() + 400; // releasing a swipe isn't a tap on that row
    suppressRow = s.row;
    const target = Math.abs(s.x) >= OPEN_AT ? Math.sign(s.x) * openWidth(s.x) : 0;
    setOffset(s.row, target, true);
    openSwipe = target ? { row: s.row, offset: target } : null;
  }
  $('wordList').addEventListener('pointerup', endSwipe);
  $('wordList').addEventListener('pointercancel', endSwipe);
  document.addEventListener('pointerdown', e => { if (openSwipe && !e.target.closest?.('.wl-swipe')) closeOpenSwipe(); });
  window.addEventListener('scroll', () => { if (openSwipe && !swipe) closeOpenSwipe(); }, { passive: true });

  $('wordList').addEventListener('click', e => {
    const item = e.target.closest('.wl-item');
    if (!item) return;
    const word = item.dataset.word;
    if (Date.now() < suppressClickUntil && e.target.closest('.wl-row') === suppressRow) return;
    const act = e.target.closest('.wl-act');
    if (act && act.classList.contains('add')) {
      if (act.disabled || !addToRow(word)) return; // still in Study (unread or within its 72 hours)
      syncAddBtn(item);
      closeOpenSwipe();
      renderStories();
      showToast(`Added “${word}” to Study`);
      return;
    }
    if (act) {
      // Change the rating, update the pill in place, then slide the row shut so it can't be tapped twice.
      const n = changeRating(word, Number(act.dataset.delta));
      const pill = item.querySelector('.wl-score');
      pill.outerHTML = scorePill(n);
      item.querySelector('.wl-score').classList.add('pop');
      closeOpenSwipe();
      return;
    }
    if (openSwipe && e.target.closest('.wl-row') === openSwipe.row) { closeOpenSwipe(); return; }
    const sentence = e.target.closest('.wl-sentence');
    if (sentence) {
      // Tap = read once at normal speed; tap the playing sentence again to stop.
      const wasPlaying = sentence.classList.contains('playing');
      stopListSpeech();
      if (wasPlaying) return;
      const ex = WORDS.find(w => w.word === word)?.examples[Number(sentence.dataset.ex)];
      if (!ex) return;
      const tok = listToken;
      sentence.classList.add('playing');
      speak(ex.nl, 1, () => { if (tok === listToken) sentence.classList.remove('playing'); }, true);
      return;
    }
    if (e.target.closest('.wl-row')) {
      const open = item.classList.toggle('open');
      item.querySelector('.wl-row').setAttribute('aria-expanded', open);
      if (open) openWords.add(word); else openWords.delete(word);
    }
  });

  // ---------- Story viewer ----------
  const story = $('story');
  const inner = $('storyInner');
  const body = story.querySelector('.story-body');
  let queue = [], wi = 0, si = 0;
  let slides = [];     // this word's slides for this visit: the word, its sentences, then the quiz
  let token = 0, playIndex = 0, playing = false, playStart = 0, playEst = 0, raf = 0, timer = 0;
  let phaseStart = 0, phaseLen = 0, phaseFrom = 0; // timed part of a quiz slide (drives its bar)
  const QUIZ_QUESTION_MS = 5000; // English only, no audio
  const QUIZ_AFTER_ANSWER_MS = 4000; // after the Dutch answer is read, then on to the next word
  let baseEst = 0;     // measured/estimated duration of the sentence at rate 1
  let paused = false;
  let muted = store.get(MUTE_KEY, false);

  function updateMuteBtn() {
    $('muteBtn').classList.toggle('muted', muted);
    $('muteBtn').setAttribute('aria-label', muted ? 'Unmute audio' : 'Mute audio');
  }

  function stopPlayback() {
    token++;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    playing = false;
    if (synth) synth.cancel();
  }

  function openStory(index) {
    stopListSpeech();
    clearInterval(expiryTimer);
    expiryTimer = setInterval(updateExpiry, 15000);
    queue = storyOrder();
    story.hidden = false;
    story.classList.add('opening');
    setTimeout(() => story.classList.remove('opening'), 300);
    document.body.style.overflow = 'hidden';
    showWord(index, 0);
  }

  // Long-press pause: stop the speech and replay the current play from its start on release
  // (speechSynthesis.pause/resume is unreliable across mobile browsers).
  function pausePlayback() {
    if (paused) return;
    paused = true;
    stopPlayback();
    if (slides[si]?.quiz) setBars(0); else setBars(Math.min(playIndex / PLAYS_PER_SENTENCE, 1));
    story.classList.add('paused');
  }
  function resumePlayback() {
    if (!paused) return;
    paused = false;
    story.classList.remove('paused');
    const tok = token;
    if (slides[si]?.quiz) return runQuiz(tok); // quiz slides restart from their beginning
    tick(tok);
    playNext(tok);
  }
  function clearPause() {
    paused = false;
    story.classList.remove('paused');
  }

  function closeStory() {
    clearInterval(expiryTimer);
    stopPlayback();
    clearPause();
    story.hidden = true;
    document.body.style.overflow = '';
    if (reloadWhenStoryCloses) { location.reload(); return; } // a new app version arrived meanwhile
    renderStudy();
    renderWordList();
  }
  let reloadWhenStoryCloses = false;

  function showWord(index, sentence) {
    wi = index;
    const w = queue[wi];
    countReview(w.word);
    $('storyWord').textContent = w.word;
    updateExpiry();
    $('storyAvatar').style.backgroundImage = `url("${w.cover}")`;
    const entry = unreadEntry(w.word);
    slides = buildSlides(w, entry);
    $('storyBars').innerHTML = slides.map(() => '<div class="bar"><i></i></div>').join('');
    let start = sentence === 'last' ? slides.length - 1 : sentence;
    // An unfinished story carries on from the slide it was left on.
    if (sentence === 0 && entry && entry.progress > 0 && entry.progress < slides.length) start = entry.progress;
    startSentence(start);
  }

  // Quiz at the end of every story: one of the sentences, picked at random.
  // Slide "q" shows its English for a few seconds; slide "a" shows and reads the Dutch, with +1 / −1.
  // An unfinished story keeps its pick, so resuming on the quiz shows the same sentence.
  function buildSlides(w, entry) {
    const withEn = w.examples.map((ex, i) => i).filter(i => w.examples[i].en);
    if (!withEn.length) return w.slides;
    let i = entry && withEn.includes(entry.quizPick) ? entry.quizPick : withEn[Math.floor(Math.random() * withEn.length)];
    if (entry && entry.quizPick !== i) saveProgress(w.word, { quizPick: i });
    const pick = w.examples[i];
    return [...w.slides, { ...pick, quiz: 'q' }, { ...pick, quiz: 'a' }];
  }

  function runQuiz(tok) {
    if (tok !== token) return;
    const ex = slides[si];
    phaseLen = 0;
    const timed = (ms, from) => {
      phaseStart = performance.now(); phaseLen = ms; phaseFrom = from;
      timer = setTimeout(() => { if (tok === token) nextSentence(); }, ms);
    };
    quizTick(tok);
    if (ex.quiz === 'q') return timed(QUIZ_QUESTION_MS, 0);
    playing = true;
    playStart = performance.now();
    playEst = baseEst;
    speak(ex.nl, 1, () => {
      if (tok !== token) return;
      playing = false;
      timed(QUIZ_AFTER_ANSWER_MS, 0.5);
    });
  }
  function quizTick(tok) {
    if (tok !== token) return;
    let f = 0;
    if (phaseLen) f = phaseFrom + (1 - phaseFrom) * Math.min(1, (performance.now() - phaseStart) / phaseLen);
    else if (playing) f = 0.5 * Math.min(0.97, (performance.now() - playStart) / playEst);
    setBars(f);
    raf = requestAnimationFrame(() => quizTick(tok));
  }

  function renderQuizRate(ex) {
    const box = $('quizRate');
    box.hidden = ex.quiz !== 'a';
    box.innerHTML = ex.quiz !== 'a' ? '' : `
      <button class="quiz-btn minus" data-delta="-1" aria-label="Rating −1">−1</button>
      <button class="quiz-btn plus" data-delta="1" aria-label="Rating +1">+1</button>`;
  }
  $('quizRate').addEventListener('click', e => {
    const b = e.target.closest('button[data-delta]');
    if (!b) return;
    // One rating per quiz: the buttons fold into the new score; the slide keeps its own timing.
    const n = changeRating(queue[wi].word, Number(b.dataset.delta));
    $('quizRate').innerHTML = `<span class="quiz-done${n > 0 ? ' pos' : n < 0 ? ' neg' : ''}">Score ${fmtScore(n)}</span>`;
  });

  // "Disappears in 71h 58m" under the title, counting down to the end of the word's 72 hours.
  function updateExpiry() {
    const w = queue[wi];
    const readAt = w && getRow().find(e => e.word === w.word)?.readAt;
    if (!readAt) { $('storyExpiry').textContent = ''; return; }
    const mins = Math.max(0, Math.ceil((readAt + READ_VISIBLE_MS - Date.now()) / 60000));
    const h = Math.floor(mins / 60), m = mins % 60;
    $('storyExpiry').textContent = `Disappears in ${h ? `${h}h ${m}m` : `${m}m`}`;
  }
  let expiryTimer = 0;

  function setBars(fraction) {
    $('storyBars').querySelectorAll('.bar i').forEach((el, i) => {
      el.style.width = i < si ? '100%' : i > si ? '0%' : `${(fraction * 100).toFixed(2)}%`;
    });
  }

  function startSentence(index) {
    stopPlayback();
    clearPause();
    si = index;
    const ex = slides[si];
    if (unreadEntry(queue[wi].word)?.progress !== si) saveProgress(queue[wi].word, { progress: si });
    if (ex.quiz === 'q') { $('storyNl').textContent = ex.en; $('storyEn').textContent = ''; }
    else { $('storyNl').innerHTML = ex.html; $('storyEn').textContent = ex.en; }
    body.classList.toggle('word-slide', !!ex.isWord);
    body.classList.toggle('quiz-q', ex.quiz === 'q');
    body.classList.toggle('quiz-a', ex.quiz === 'a');
    renderQuizRate(ex);
    body.classList.remove('swap'); void body.offsetWidth; body.classList.add('swap');
    playIndex = 0;
    baseEst = estimateMs(ex.nl);
    updatePlays();
    setBars(0);
    const tok = token;
    if (ex.quiz) return runQuiz(tok);
    tick(tok);
    playNext(tok);
  }

  function updatePlays() {
    $('storyPlays').textContent = slides[si]?.quiz ? ''
      : `${Math.min(playIndex + 1, PLAYS_PER_SENTENCE)}/${PLAYS_PER_SENTENCE}`;
  }

  function playNext(tok) {
    if (tok !== token) return;
    if (playIndex >= PLAYS_PER_SENTENCE) {
      timer = setTimeout(() => { if (tok === token) nextSentence(); }, 500);
      return;
    }
    const rate = PLAY_RATES[playIndex];
    playing = true;
    playStart = performance.now();
    playEst = baseEst / rate;
    updatePlays();
    speak(slides[si].nl, rate, () => {
      if (tok !== token) return;
      // Use the real duration of this play to make the bar accurate for the next ones.
      baseEst = Math.max(700, (performance.now() - playStart) * rate);
      playing = false;
      playIndex++;
      timer = setTimeout(() => playNext(tok), playIndex < PLAYS_PER_SENTENCE ? GAP_BETWEEN_PLAYS_MS : 0);
    });
  }

  function tick(tok) {
    if (tok !== token) return;
    const partial = playing ? Math.min((performance.now() - playStart) / playEst, 0.97) : 0;
    setBars(Math.min((playIndex + partial) / PLAYS_PER_SENTENCE, 1));
    raf = requestAnimationFrame(() => tick(tok));
  }

  function nextSentence() {
    if (si < slides.length - 1) return startSentence(si + 1);
    // Got past the last slide: only now does the word count as read (grey circle, 72 hours start).
    markStudied(queue[wi].word);
    nextWord();
  }
  function prevSentence() {
    if (si > 0) startSentence(si - 1);
    else if (wi > 0) changeWord(-1, 'last');
    else startSentence(0);
  }
  function nextWord() {
    if (wi < queue.length - 1) changeWord(1, 0);
    else closeStory();
  }
  function prevWord() {
    if (wi > 0) changeWord(-1, 0);
    else { slideBack(); startSentence(0); }
  }

  function changeWord(dir, sentence) {
    stopPlayback();
    const out = inner.animate(
      [{ transform: inner.style.transform || 'none', opacity: 1 }, { transform: `translateX(${-dir * 100}%)`, opacity: 0.4 }],
      { duration: 200, easing: 'ease-in', fill: 'forwards' });
    out.onfinish = () => {
      out.cancel();
      inner.style.transform = '';
      showWord(wi + dir, sentence);
      inner.animate(
        [{ transform: `translateX(${dir * 100}%)`, opacity: 0.4 }, { transform: 'none', opacity: 1 }],
        { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
    };
  }

  function slideBack() {
    if (!inner.style.transform) return;
    inner.animate([{ transform: inner.style.transform }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
    inner.style.transform = '';
  }

  // Tap left third = previous sentence, rest = next. Swipe left/right = next/previous word, swipe down = close.
  // Press and hold = pause until released.
  let gesture = null;
  inner.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    const g = { x: e.clientX, y: e.clientY, axis: null, held: false };
    g.holdTimer = setTimeout(() => {
      if (gesture === g && !g.axis) { g.held = true; pausePlayback(); }
    }, HOLD_TO_PAUSE_MS);
    gesture = g;
    inner.setPointerCapture(e.pointerId);
  });
  inner.addEventListener('pointermove', e => {
    if (!gesture || gesture.held) return;
    const dx = e.clientX - gesture.x, dy = e.clientY - gesture.y;
    if (!gesture.axis && Math.hypot(dx, dy) > 10) {
      gesture.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      clearTimeout(gesture.holdTimer);
    }
    if (gesture.axis === 'x') inner.style.transform = `translateX(${dx * 0.6}px)`;
    else if (gesture.axis === 'y' && dy > 0) inner.style.transform = `translateY(${dy * 0.6}px) scale(${1 - Math.min(dy / 2000, 0.08)})`;
  });
  const endGesture = e => {
    if (!gesture) return;
    const g = gesture; gesture = null;
    clearTimeout(g.holdTimer);
    if (g.held) return resumePlayback();
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (g.axis === 'x' && Math.abs(dx) > 60) return dx < 0 ? nextWord() : prevWord();
    if (g.axis === 'y' && dy > 110) { inner.style.transform = ''; return closeStory(); }
    if (g.axis) return slideBack();
    const rect = inner.getBoundingClientRect();
    if (e.clientX - rect.left < rect.width / 3) prevSentence(); else nextSentence();
  };
  inner.addEventListener('pointerup', endGesture);
  inner.addEventListener('pointercancel', () => {
    if (gesture) { clearTimeout(gesture.holdTimer); if (gesture.held) resumePlayback(); }
    gesture = null;
    slideBack();
  });
  // Stop the long-press menu (Android) from appearing while holding.
  inner.addEventListener('contextmenu', e => e.preventDefault());

  $('closeBtn').addEventListener('click', closeStory);
  $('muteBtn').addEventListener('click', () => {
    muted = !muted;
    store.set(MUTE_KEY, muted);
    updateMuteBtn();
    startSentence(si);
  });

  document.addEventListener('keydown', e => {
    if (story.hidden) return;
    if (e.key === 'Escape') closeStory();
    else if (e.key === ' ') { e.preventDefault(); paused ? resumePlayback() : pausePlayback(); }
    else if (e.key === 'ArrowRight') nextSentence();
    else if (e.key === 'ArrowLeft') prevSentence();
    else if (e.key === 'ArrowDown' || e.key === 'PageDown') nextWord();
    else if (e.key === 'ArrowUp' || e.key === 'PageUp') prevWord();
  });

  document.addEventListener('visibilitychange', () => {
    if (story.hidden) return;
    if (document.hidden) stopPlayback(); else startSentence(si);
  });

  $('stories').addEventListener('click', e => {
    const item = e.target.closest('button.story-item');
    if (!item) return;
    if (item.classList.contains('add')) {
      document.querySelector('.nav-item[data-view="view-words"]').click();
      window.scrollTo({ top: 0 });
      showToast('Swipe a word left → Study to add it');
      return;
    }
    openStory(Number(item.dataset.index));
  });

  // ---------- Tabs ----------
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      // Tapping Profile again while on it goes back to its list.
      if (btn.dataset.view === 'view-profile' && btn.classList.contains('active')) showPfPage(null);
      stopListSpeech();
      document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === btn.dataset.view));
      updateListHelpers();
      if (btn.dataset.view === 'view-profile') renderProfile();
    });
  });

  // ---------- Theme ----------
  // Light / dark: the saved choice, or follow the phone ("Auto"). Palette: Olive (default), Lavender, Pastel Blue.
  const root = document.documentElement;
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  function applyAppearance() {
    const saved = store.get(THEME_KEY, null);
    root.dataset.theme = saved === 'dark' || saved === 'light' ? saved : (darkQuery.matches ? 'dark' : 'light');
    root.dataset.palette = palette;
    // Status bar colour follows the page background.
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => { m.setAttribute('content', bg); m.removeAttribute('media'); });
    renderThemePage();
  }
  darkQuery.addEventListener?.('change', () => { if (!store.get(THEME_KEY, null)) applyAppearance(); });
  $('themeToggle').addEventListener('click', () => {
    store.set(THEME_KEY, root.dataset.theme === 'dark' ? 'light' : 'dark');
    applyAppearance();
  });

  function setPalette(p) {
    if (!PALETTES[p] || p === palette) return;
    palette = p;
    store.set(PALETTE_KEY, p);
    WORDS.forEach((w, i) => { w.cover = coverFor(i); });
    applyAppearance();
    renderStudy(); renderWordList();
  }

  function renderThemePage() {
    const box = $('paletteList');
    if (!box) return;
    box.innerHTML = Object.entries(PALETTES).map(([id, p]) => `
      <button class="palette${id === palette ? ' on' : ''}" data-palette="${id}" role="radio" aria-checked="${id === palette}">
        <span class="palette-dots">${p.swatch.map(c => `<i style="background:${c}"></i>`).join('')}</span>
        <img src="${p.dir}cover-3.jpg" alt="" class="palette-cover">
        <b>${p.name}</b>
        <svg class="palette-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5L20 7"/></svg>
      </button>`).join('');
    const mode = store.get(THEME_KEY, null) || 'auto';
    document.querySelectorAll('#modeSwitch button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
    $('pfSubTheme').textContent = `${PALETTES[palette].name} · ${mode === 'auto' ? 'Auto' : mode === 'dark' ? 'Dark' : 'Light'}`;
  }
  $('paletteList').addEventListener('click', e => {
    const b = e.target.closest('button[data-palette]');
    if (b) setPalette(b.dataset.palette);
  });
  $('modeSwitch').addEventListener('click', e => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    if (b.dataset.mode === 'auto') store.remove(THEME_KEY); else store.set(THEME_KEY, b.dataset.mode);
    applyAppearance();
  });
  applyAppearance();

  // ---------- Backup & restore (Profile tab) ----------
  // Everything that is the user's own learning record (the word list itself comes from the sheet).
  // The same shape will be the cloud document once accounts exist.
  const APP_VERSION = '2026.12.02-b';
  const STATE_KEYS = ['dv.ratings', 'dv.row', 'dv.readAt', 'dv.studyLog', 'dv.reviews',
    'dv.theme', 'dv.palette', 'dv.muted', 'dv.wordSort', 'dv.seeded', 'dv.sheetEdit'];
  const BACKUP_KEY = 'dv.lastBackup';
  const FLASH_KEY = 'dv.flash'; // a toast to show after a reload

  function exportState() {
    const data = {};
    for (const k of STATE_KEYS) { const v = store.get(k, undefined); if (v !== undefined) data[k] = v; }
    return { app: 'dutch-vocab', version: 1, exportedAt: new Date().toISOString(), sheetUrl: SHEET_CSV_URL, data };
  }
  const isBackup = o => !!o && o.app === 'dutch-vocab' && o.version === 1 && !!o.data && typeof o.data === 'object';
  function importState(o) {
    for (const k of STATE_KEYS) {
      if (k in o.data) store.set(k, o.data[k]);
      else store.remove(k);
    }
    if (o.sheetUrl && !SHEET_CSV_URL) store.set(SHEET_KEY, o.sheetUrl);
  }

  function confirmDialog({ title, text, ok = 'OK', cancel = 'Cancel' }) {
    return new Promise(resolve => {
      const m = $('confirmModal');
      $('confirmTitle').textContent = title;
      $('confirmText').textContent = text;
      $('confirmOk').textContent = ok;
      $('confirmCancel').textContent = cancel;
      m.hidden = false;
      $('confirmOk').focus();
      const done = v => {
        m.hidden = true;
        $('confirmOk').onclick = $('confirmCancel').onclick = m.onclick = null;
        resolve(v);
      };
      $('confirmOk').onclick = () => done(true);
      $('confirmCancel').onclick = () => done(false);
      m.onclick = e => { if (e.target === m) done(false); };
    });
  }

  const daysAgo = t => {
    const d = Math.floor((Date.now() - t) / 86400000);
    return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
  };
  function renderProfile() {
    const ratings = getRatings();
    const rated = Object.values(ratings).filter(n => n).length;
    const inStudy = getRow().filter(isLive).length;
    const days = Object.keys(getLog()).length;
    $('profileStats').innerHTML = [[rated, 'words rated'], [inStudy, 'in Study'], [days, 'days studied']]
      .map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join('');
    const last = store.get(BACKUP_KEY, 0);
    const stale = !last || Date.now() - last > 7 * 86400000;
    $('backupNote').textContent = last ? `Last backup: ${daysAgo(last)}${stale ? ' — time for a new one' : ''}` : 'No backup yet — export one now';
    $('backupNote').classList.toggle('warn', stale);
    $('aboutLine').textContent = `Dutch Vocabulary · version ${APP_VERSION}`;
    $('pfSubBackup').textContent = last ? `Last backup ${daysAgo(last)}` : 'No backup yet';
    $('pfSubWords').textContent = SHEET_CSV_URL ? `${WORDS.length} words from your Google Sheet` : `${WORDS.length} sample words`;
    $('sheetSource').textContent = SHEET_CSV_URL
      ? `Reading ${WORDS.length} words from your Google Sheet.`
      : `Showing ${WORDS.length} sample words. Link your own Google Sheet to use your words.`;
    if (document.activeElement !== $('sheetInput')) $('sheetInput').value = SHEET_CSV_URL;
    renderSheetLinks();
    renderAccount();
  }

  async function exportBackup() {
    const name = `dutch-vocab-backup-${todayKey()}.json`;
    const blob = new Blob([JSON.stringify(exportState(), null, 1)], { type: 'application/json' });
    const done = () => { store.set(BACKUP_KEY, Date.now()); renderProfile(); };
    // On a phone, the share sheet offers "Save to Files"; elsewhere download the file.
    const file = typeof File === 'function' ? new File([blob], name, { type: 'application/json' }) : null;
    if (file && matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); done(); showToast('Backup saved'); return; }
      catch (e) { if (e.name === 'AbortError') return; /* fall back to a download */ }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    done();
    showToast('Backup downloaded');
  }

  $('exportBtn').addEventListener('click', exportBackup);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    let obj = null;
    try { obj = JSON.parse(await f.text()); } catch { /* not JSON */ }
    if (!isBackup(obj)) { showToast("That file isn't a Dutch Vocabulary backup"); return; }
    const when = new Date(obj.exportedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const ok = await confirmDialog({
      title: 'Restore this backup?',
      text: `Your current records on this phone will be replaced by the backup from ${when}.`,
      ok: 'Restore',
    });
    if (!ok) return;
    importState(obj);
    store.set(FLASH_KEY, `Restored the backup from ${when}`);
    location.reload(); // start fresh so every screen and setting uses the restored records
  });

  // Ask the browser to keep this site's data even when the phone runs low on space.
  try { navigator.storage?.persist?.(); } catch { /* not supported */ }

  // ---------- Word list source (Profile → Word list) ----------
  async function useSheet(url, { quiet = false } = {}) {
    url = (url || '').trim();
    if (!url) {
      SHEET_CSV_URL = '';
      store.set(SHEET_KEY, '');
      await fetchWordList();
    } else {
      const text = await loadListText(url);
      if (!text) { if (!quiet) showToast("Couldn't read words from that link — is it the CSV “Publish to web” link?"); return false; }
      SHEET_CSV_URL = url;
      store.set(SHEET_KEY, url);
      applyList(text);
    }
    pruneRow(); renderStudy(); renderWordList(); renderProfile();
    if (cloud.user) cloud.push();
    if (!quiet) showToast(url ? `Word list linked · ${WORDS.length} words` : 'Using the sample words');
    return true;
  }
  $('sheetForm').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = $('sheetSave');
    btn.disabled = true;
    await useSheet($('sheetInput').value);
    btn.disabled = false;
  });

  // "Open Google Sheets": the published CSV link can't be turned back into the sheet's own address,
  // so the sheet's normal link is asked for once and remembered (it also syncs with the account).
  // A normal link to the sheet opens the Google Sheets app on a phone that has it.
  const EDIT_KEY = 'dv.sheetEdit';
  const sheetId = url => (/docs\.google\.com\/spreadsheets\/d\/(?!e\/)([\w-]{20,})/.exec(url || '') || [])[1];
  function renderSheetLinks() {
    const edit = store.get(EDIT_KEY, '');
    const a = $('openSheet');
    if (!SHEET_CSV_URL && !edit) { a.href = 'https://sheets.new'; $('openSheetLabel').textContent = 'Create a Google Sheet'; }
    else { a.href = edit || '#'; $('openSheetLabel').textContent = 'Open Google Sheets'; }
    $('changeEditLink').hidden = !edit;
  }
  $('openSheet').addEventListener('click', e => {
    if (SHEET_CSV_URL && !store.get(EDIT_KEY, '')) {
      e.preventDefault();
      $('editLinkBox').hidden = false;
      $('editInput').focus();
    }
  });
  $('changeEditLink').addEventListener('click', () => {
    $('editLinkBox').hidden = false;
    $('editInput').value = store.get(EDIT_KEY, '');
    $('editInput').focus();
  });
  $('editForm').addEventListener('submit', e => {
    e.preventDefault();
    const raw = $('editInput').value.trim();
    const id = sheetId(raw);
    if (!id) {
      showToast(/\/d\/e\//.test(raw) ? 'That’s the published link — use the sheet’s normal link (Share → Copy link)' : 'That doesn’t look like a Google Sheets link');
      return;
    }
    store.set(EDIT_KEY, `https://docs.google.com/spreadsheets/d/${id}/edit`);
    $('editLinkBox').hidden = true;
    renderSheetLinks();
    showToast('Saved — “Open Google Sheets” now opens your sheet');
  });

  // ---------- Accounts & cloud sync (Firebase) ----------
  // localStorage stays the working copy (fast, works offline). When signed in, changes to the learning
  // records are pushed to Firestore (users/{uid}) a moment later, and newer cloud data is pulled when the
  // app starts or comes back to the front. Signed out, the app works exactly as before.
  const FIREBASE_CONFIG = {
    apiKey: 'AIzaSyDpEzqzdc_km_Yc5IIm5fktLJlYA49zkwo',
    authDomain: 'dutch-vocab-app-van-tina.firebaseapp.com',
    projectId: 'dutch-vocab-app-van-tina',
    storageBucket: 'dutch-vocab-app-van-tina.firebasestorage.app',
    messagingSenderId: '895623715774',
    appId: '1:895623715774:web:6294e5e634a08883c4f7ef',
  };
  const FIREBASE_VERSION = '10.12.2';
  const SYNC_KEYS = ['dv.ratings', 'dv.row', 'dv.readAt', 'dv.studyLog', 'dv.reviews', 'dv.wordSort', 'dv.muted', 'dv.theme', 'dv.palette', 'dv.sheetEdit'];
  const SYNC_UID_KEY = 'dv.syncUid', DIRTY_KEY = 'dv.syncDirty', LAST_SYNC_KEY = 'dv.lastSync';

  const cloud = {
    fb: null, user: null, status: 'off', applying: false, timer: 0,

    async load() {
      if (this.fb) return this.fb;
      const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/`;
      const [appM, A, F] = await Promise.all([
        import(`${base}firebase-app.js`), import(`${base}firebase-auth.js`), import(`${base}firebase-firestore.js`)]);
      const app = appM.initializeApp(FIREBASE_CONFIG);
      this.fb = { A, F, auth: A.getAuth(app), db: F.getFirestore(app) };
      A.onAuthStateChanged(this.fb.auth, u => this.onUser(u));
      return this.fb;
    },
    ref() { return this.fb.F.doc(this.fb.db, 'users', this.user.uid); },

    // Learning records as stored in the cloud: { ratings, row, readAt, studyLog, reviews, wordSort, muted, theme }.
    localData() {
      const d = {};
      for (const k of SYNC_KEYS) { const v = store.get(k, undefined); if (v !== undefined && v !== null) d[k.slice(3)] = v; }
      return d;
    },
    applyData(d) {
      this.applying = true;
      for (const k of SYNC_KEYS) { const v = d[k.slice(3)]; if (v === undefined) store.remove(k); else store.set(k, v); }
      this.applying = false;
      // Settings live in variables too.
      wordSort = store.get(SORT_KEY, 'az');
      muted = store.get(MUTE_KEY, false); updateMuteBtn();
      const p = store.get(PALETTE_KEY, 'olive');
      if (PALETTES[p] && p !== palette) { palette = p; WORDS.forEach((w, i) => { w.cover = coverFor(i); }); }
      applyAppearance();
      if (story.hidden) { pruneRow(); renderStudy(); renderWordList(); }
      renderProfile();
    },
    hasProgress(d) {
      return !!d && ['ratings', 'row', 'studyLog', 'readAt'].some(k => d[k] && Object.keys(d[k]).length);
    },
    // Both sides changed since the last sync: combine instead of losing either side.
    merge(local, remote) {
      const out = { ...remote, ...local };
      out.ratings = { ...(remote.ratings || {}), ...(local.ratings || {}) };
      out.reviews = { ...(remote.reviews || {}) };
      for (const [w, n] of Object.entries(local.reviews || {})) out.reviews[w] = Math.max(n, out.reviews[w] || 0);
      out.readAt = { ...(remote.readAt || {}) };
      for (const [w, t] of Object.entries(local.readAt || {})) out.readAt[w] = Math.min(t, out.readAt[w] || Infinity);
      out.studyLog = { ...(remote.studyLog || {}) };
      for (const [day, words] of Object.entries(local.studyLog || {})) out.studyLog[day] = [...new Set([...(out.studyLog[day] || []), ...words])];
      const byWord = new Map();
      const stamp = e => Math.max(e.addedAt || 0, e.readAt || 0);
      for (const e of [...(remote.row || []), ...(local.row || [])]) {
        const cur = byWord.get(e.word);
        if (!cur || stamp(e) >= stamp(cur)) byWord.set(e.word, e);
      }
      out.row = [...byWord.values()];
      return out;
    },

    async onUser(u) {
      this.user = u;
      if (!u) { this.status = 'off'; renderAccount(); return; }
      this.status = 'syncing'; renderAccount();
      let snap;
      try { snap = await withTimeout(this.fb.F.getDoc(this.ref()), 12000); }
      catch (err) { this.status = err?.code === 'permission-denied' ? 'denied' : 'offline'; renderAccount(); return; }
      const remote = snap.exists() ? snap.data() : null;
      const remoteData = remote?.data || {};
      if (store.get(SYNC_UID_KEY, null) !== u.uid) {
        // First sign-in on this device for this account.
        const localHas = this.hasProgress(this.localData()), remoteHas = this.hasProgress(remoteData);
        let keepLocal = !remoteHas;
        if (localHas && remoteHas) {
          keepLocal = await confirmDialog({
            title: 'Which records to keep?',
            text: 'Your account already has learning records in the cloud, and this phone has its own. Keep this phone’s records (they replace the cloud copy), or use the cloud’s?',
            ok: 'Keep this phone’s', cancel: 'Use the cloud’s',
          });
        }
        store.set(SYNC_UID_KEY, u.uid);
        if (keepLocal) await this.push();
        else { this.applyData(remoteData); store.set(LAST_SYNC_KEY, remote.updatedAt || Date.now()); store.set(DIRTY_KEY, false); }
      } else {
        await this.pull(remote);
      }
      // The word list: the account's sheet wins; otherwise save this device's sheet to the account.
      if (remote?.sheetUrl && remote.sheetUrl !== SHEET_CSV_URL) await useSheet(remote.sheetUrl, { quiet: true });
      else if (!remote?.sheetUrl && SHEET_CSV_URL) await this.push();
      if (this.status === 'syncing') this.status = 'synced';
      renderAccount();
    },

    // Bring in newer cloud data (from another device). If this device also has unsent changes, merge.
    async pull(remote) {
      if (!this.user) return;
      if (remote === undefined) {
        try { const s = await withTimeout(this.fb.F.getDoc(this.ref()), 12000); remote = s.exists() ? s.data() : null; }
        catch { this.status = 'offline'; renderAccount(); return; }
      }
      const dirty = store.get(DIRTY_KEY, false);
      if (remote && (remote.updatedAt || 0) > store.get(LAST_SYNC_KEY, 0)) {
        if (dirty) { this.applyData(this.merge(this.localData(), remote.data || {})); await this.push(); }
        else { this.applyData(remote.data || {}); store.set(LAST_SYNC_KEY, remote.updatedAt); this.status = 'synced'; }
        if (remote.sheetUrl && remote.sheetUrl !== SHEET_CSV_URL) await useSheet(remote.sheetUrl, { quiet: true });
      } else if (dirty || !remote) {
        await this.push();
      } else {
        this.status = 'synced';
      }
      renderAccount();
    },

    async push() {
      if (!this.user || !this.fb) return;
      clearTimeout(this.timer);
      const t = Date.now();
      this.status = 'syncing'; renderAccount();
      try {
        await withTimeout(this.fb.F.setDoc(this.ref(), {
          version: 1, updatedAt: t, email: this.user.email || null,
          sheetUrl: SHEET_CSV_URL || null, data: this.localData(),
        }), 12000);
        store.set(LAST_SYNC_KEY, t);
        store.set(DIRTY_KEY, false);
        this.status = 'synced';
      } catch (err) {
        this.status = err?.code === 'permission-denied' ? 'denied' : 'offline'; // stays "dirty": retried later
      }
      renderAccount();
    },
    schedulePush() {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.push(), 2000);
    },
  };

  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

  // Any change to the learning records marks them as not yet in the cloud.
  onStoreSet = key => {
    if (cloud.applying || !SYNC_KEYS.includes(key) || !store.get(SYNC_UID_KEY, null)) return;
    try { localStorage.setItem(DIRTY_KEY, 'true'); } catch { /* ignore */ }
    if (cloud.user) cloud.schedulePush();
  };

  const AUTH_ERRORS = {
    'auth/invalid-email': 'That email address doesn’t look right.',
    'auth/missing-password': 'Please enter a password.',
    'auth/invalid-credential': 'Email or password is wrong.',
    'auth/wrong-password': 'Email or password is wrong.',
    'auth/user-not-found': 'No account with that email — tap “Create account”.',
    'auth/email-already-in-use': 'There’s already an account with that email — tap “Sign in”.',
    'auth/weak-password': 'Use a password of at least 6 characters.',
    'auth/too-many-requests': 'Too many tries — please wait a moment.',
    'auth/network-request-failed': 'No connection — check your internet.',
    'auth/operation-not-allowed': 'This sign-in method isn’t switched on yet (Firebase → Authentication).',
    'auth/unauthorized-domain': 'This site isn’t allowed yet (Firebase → Authentication → Authorised domains).',
    'auth/popup-blocked': 'The Google window was blocked. Open the app in Safari to use Google sign-in.',
    'auth/operation-not-supported-in-this-environment': 'Google sign-in doesn’t work here. Open the app in Safari, or use email and password.',
  };
  const authError = err => AUTH_ERRORS[err?.code] || (err?.message === 'timeout' ? 'No connection — check your internet.' : 'Something went wrong — please try again.');

  async function authAction(btn, fn) {
    if (btn.disabled) return;
    btn.disabled = true;
    try { const fb = await cloud.load(); await fn(fb); }
    catch (err) { if (err?.code !== 'auth/popup-closed-by-user' && err?.code !== 'auth/cancelled-popup-request') showToast(authError(err)); }
    btn.disabled = false;
  }
  const authFields = () => ({ email: $('authEmail').value.trim(), pass: $('authPass').value });

  $('authForm').addEventListener('submit', e => {
    e.preventDefault();
    const { email, pass } = authFields();
    authAction($('signInBtn'), fb => fb.A.signInWithEmailAndPassword(fb.auth, email, pass));
  });
  $('signUpBtn').addEventListener('click', () => {
    const { email, pass } = authFields();
    authAction($('signUpBtn'), fb => fb.A.createUserWithEmailAndPassword(fb.auth, email, pass));
  });
  $('forgotBtn').addEventListener('click', () => {
    const { email } = authFields();
    if (!email) { showToast('Type your email first, then tap “Forgot password?”'); return; }
    authAction($('forgotBtn'), async fb => {
      await fb.A.sendPasswordResetEmail(fb.auth, email);
      showToast('Password reset email sent — check your inbox');
    });
  });
  $('googleBtn').addEventListener('click', () => {
    authAction($('googleBtn'), fb => fb.A.signInWithPopup(fb.auth, new fb.A.GoogleAuthProvider()));
  });
  $('signOutBtn').addEventListener('click', async () => {
    if (store.get(DIRTY_KEY, false)) await cloud.push();
    await cloud.fb?.A.signOut(cloud.fb.auth);
    store.remove(SYNC_UID_KEY);
    showToast('Signed out · your records stay on this phone');
  });
  $('syncNowBtn').addEventListener('click', () => cloud.pull());

  function renderAccount() {
    const u = cloud.user;
    $('signedOut').hidden = !!u;
    $('signedIn').hidden = !u;
    if (u) {
      $('accountEmail').textContent = u.email || 'your Google account';
      const last = store.get(LAST_SYNC_KEY, 0);
      $('syncLine').textContent = {
        syncing: 'Syncing…',
        synced: `Saved to the cloud${last ? ` · ${new Date(last).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}`,
        offline: 'Offline — changes will sync when you’re back online',
        denied: 'The cloud refused to save (check the Firestore rules)',
      }[cloud.status] || '';
      $('syncLine').className = `sync-line ${cloud.status}`;
    }
    $('recordsSub').textContent = u
      ? 'Ratings, Study words and history are saved on this phone and in your account. A backup file is an extra copy you can always go back to.'
      : 'Ratings, Study words and history are saved on this phone only. Sign in or keep a backup so they can’t get lost.';
    $('pfSubAccount').textContent = u ? (u.email || 'Signed in') : 'Not signed in';
    $('deleteCard').hidden = !u;
    // Google accounts confirm with Google instead of a password.
    $('deletePass').hidden = !!u && !u.providerData.some(p => p.providerId === 'password');
  }

  // Delete the account: confirm, prove it's you again (Firebase requires a recent sign-in),
  // remove the cloud document, then the account itself. Records on this phone are kept.
  $('deleteForm').addEventListener('submit', async e => {
    e.preventDefault();
    const u = cloud.user;
    if (!u || !cloud.fb) return;
    const usesPassword = u.providerData.some(p => p.providerId === 'password');
    const pass = $('deletePass').value;
    if (usesPassword && !pass) { showToast('Enter your password to confirm'); return; }
    const ok = await confirmDialog({
      title: 'Delete your account?',
      text: `${u.email || 'This account'} and its learning records in the cloud will be deleted for good. Records on this phone stay.`,
      ok: 'Delete', cancel: 'Keep my account',
    });
    if (!ok) return;
    const btn = $('deleteBtn');
    btn.disabled = true;
    const { A, F } = cloud.fb;
    try {
      if (usesPassword) await A.reauthenticateWithCredential(u, A.EmailAuthProvider.credential(u.email, pass));
      else await A.reauthenticateWithPopup(u, new A.GoogleAuthProvider());
      clearTimeout(cloud.timer);
      store.remove(SYNC_UID_KEY); // stop syncing before anything else happens
      await F.deleteDoc(cloud.ref());
      await A.deleteUser(u);
      store.remove(DIRTY_KEY); store.remove(LAST_SYNC_KEY);
      $('deletePass').value = '';
      showToast('Your account was deleted · records on this phone stay');
    } catch (err) {
      if (cloud.user) store.set(SYNC_UID_KEY, cloud.user.uid); // still signed in: keep syncing
      showToast(authError(err));
    }
    btn.disabled = false;
  });

  // ---------- Word list guide: copy the AI instructions ----------
  $('copyPrompt').addEventListener('click', async () => {
    const text = $('aiPrompt').textContent;
    try { await navigator.clipboard.writeText(text); showToast('Instructions copied — paste them into the chatbot'); }
    catch {
      // Older browsers: select the text so it can be copied by hand.
      const range = document.createRange(); range.selectNodeContents($('aiPrompt'));
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
      showToast('Text selected — tap Copy');
    }
  });

  // ---------- Voice page ----------
  function renderVoice() {
    if (!synth) { $('voiceNow').textContent = 'This browser has no text-to-speech, so the app can’t play audio.'; $('voiceTest').hidden = true; return; }
    pickVoice();
    $('voiceNow').innerHTML = dutchVoice
      ? `Voice in use: <b>${esc(dutchVoice.name)}</b> (${esc(dutchVoice.lang)})`
      : 'No Dutch voice found on this device — the app falls back to the default voice. Download one below.';
  }
  // Voices can load a moment after start-up; refresh the line if the Voice page is open.
  synth?.addEventListener?.('voiceschanged', () => { if (!$('pf-voice').hidden) renderVoice(); });
  $('voiceTest').addEventListener('click', () => {
    stopListSpeech();
    speak('Goedemorgen! Ik leer elke dag nieuwe Nederlandse woorden.', 1, () => {}, true);
  });

  // ---------- Profile: list → page ----------
  function showPfPage(name) {
    $('pfHome').hidden = !!name;
    document.querySelectorAll('.pf-page').forEach(p => { p.hidden = p.id !== `pf-${name}`; });
    if (name === 'voice') renderVoice();
    window.scrollTo({ top: 0 });
  }
  document.querySelectorAll('.pf-row').forEach(r => r.addEventListener('click', () => showPfPage(r.dataset.page)));
  document.querySelectorAll('.pf-back').forEach(b => b.addEventListener('click', () => showPfPage(null)));

  // Push unsent changes when leaving; pull newer ones when coming back.
  document.addEventListener('visibilitychange', () => {
    if (!cloud.user) return;
    if (document.hidden) { if (store.get(DIRTY_KEY, false)) cloud.push(); }
    else cloud.pull();
  });

  // ---------- Boot ----------
  migrateReadAt();
  migrateReviews();
  migrateDeNames();
  updateMuteBtn();
  renderMonth();
  let lastDay = todayKey();
  migrateRow();
  fetchWordList().then(() => { pruneRow(); renderStudy(); renderWordList(); renderProfile(); });
  // Signed in before on this device: connect to the account in the background.
  if (store.get(SYNC_UID_KEY, null)) cloud.load().catch(() => { cloud.status = 'offline'; renderAccount(); });
  const flash = store.get(FLASH_KEY, '');
  if (flash) { try { localStorage.removeItem(FLASH_KEY); } catch { /* ignore */ } setTimeout(() => showToast(flash), 400); }

  // Check whenever the app is running or comes back to the front: on a new day re-read the word list;
  // drop Study words past their 72 hours. Words added in the sheet show up when the app comes back to
  // the front (re-read at most every 5 minutes). Nothing is added to the Study row automatically.
  async function periodicCheck() {
    pruneRow();
    if (todayKey() !== lastDay) {
      lastDay = todayKey();
      await fetchWordList();
      if (story.hidden) { renderStudy(); renderWordList(); }
    } else if (!document.hidden && Date.now() - lastFetch > 5 * 60000) {
      const before = loadedCsv;
      await fetchWordList();
      if (loadedCsv !== before && story.hidden) { renderStudy(); renderWordList(); }
    } else if (story.hidden && storyOrder().map(w => w.word).join('|') !== renderedOrder) {
      renderStories();
    }
  }
  setInterval(periodicCheck, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) periodicCheck(); });

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // When a newer version takes over, reload once so the screen shows it straight away
    // (not on the very first install, and not in the middle of a story).
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      if (story.hidden) { reloading = true; location.reload(); }
      else reloadWhenStoryCloses = true;
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then(reg => {
        // Look for a new version whenever the app comes back to the front.
        document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
      })
      .catch(() => {});
  }
})();
