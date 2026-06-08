'use strict';

/* ============================================================
   Subs — мини-приложение для изучения языка по YouTube
   Чистая статика, работает на GitHub Pages.
   ============================================================ */

const $ = (id) => document.getElementById(id);

const state = {
  videoId: null,
  cues: [],          // [{start, end, text}]
  idx: -1,           // индекс текущей реплики
  player: null,
  ready: false,
  pollTimer: null,
  subsVisible: true,
  srcLang: 'en',
  dstLang: 'ru',
  ankiDeck: 'Default',
  saved: loadSaved(),
};

/* ---------- утилиты ---------- */

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => (t.hidden = true), 2200);
}

function parseVideoId(url) {
  url = (url || '').trim();
  // youtu.be/ID  |  youtube.com/watch?v=ID  |  /embed/ID  |  /shorts/ID
  const patterns = [
    /youtu\.be\/([\w-]{11})/,
    /[?&]v=([\w-]{11})/,
    /\/embed\/([\w-]{11})/,
    /\/shorts\/([\w-]{11})/,
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  if (/^[\w-]{11}$/.test(url)) return url; // голый ID
  return null;
}

function fmtTime(t) {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/* ---------- localStorage ---------- */

function loadSaved() {
  try { return JSON.parse(localStorage.getItem('subs_words') || '[]'); }
  catch { return []; }
}
function persistSaved() {
  localStorage.setItem('subs_words', JSON.stringify(state.saved));
  updateAnkiBadge();
}
function loadPrefs() {
  state.srcLang = localStorage.getItem('subs_src') || 'en';
  state.dstLang = localStorage.getItem('subs_dst') || 'ru';
  state.ankiDeck = localStorage.getItem('subs_deck') || 'Default';
  $('src-lang').value = state.srcLang;
  $('dst-lang').value = state.dstLang;
  $('anki-deck').value = state.ankiDeck;
}
function savePrefs() {
  state.srcLang = ($('src-lang').value || 'en').trim();
  state.dstLang = ($('dst-lang').value || 'ru').trim();
  state.ankiDeck = ($('anki-deck').value || 'Default').trim();
  localStorage.setItem('subs_src', state.srcLang);
  localStorage.setItem('subs_dst', state.dstLang);
  localStorage.setItem('subs_deck', state.ankiDeck);
}

/* ============================================================
   ЗАГРУЗКА СУБТИТРОВ С YOUTUBE (через CORS-прокси)
   ============================================================ */

// Собственный Cloudflare Worker (best-effort) + публичные прокси на подстраховку.
// Внимание: Google часто блокирует IP дата-центров, поэтому авто-загрузка
// субтитров может не сработать — тогда приложение предложит загрузить файл.
const WORKER_PROXY = 'https://subs-proxy.bondiwest.workers.dev';
const PROXIES = [
  (u) => `${WORKER_PROXY}/?url=${encodeURIComponent(u)}`,
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy/?quest=${encodeURIComponent(u)}`,
];

async function fetchViaProxy(targetUrl) {
  let lastErr;
  for (const make of PROXIES) {
    try {
      const res = await fetch(make(targetUrl), { cache: 'no-store' });
      if (res.ok) return await res.text();
      lastErr = new Error('HTTP ' + res.status);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('proxy failed');
}

async function fetchYouTubeCaptions(videoId, lang) {
  // 1) тянем страницу watch, достаём список дорожек субтитров
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}&hl=en`;
  const html = await fetchViaProxy(watchUrl);

  const m = html.match(/"captionTracks":(\[.*?\])/);
  if (!m) throw new Error('no captionTracks');
  let tracks;
  try { tracks = JSON.parse(m[1].replace(/\\u0026/g, '&')); }
  catch { throw new Error('tracks parse'); }
  if (!tracks.length) throw new Error('empty tracks');

  // 2) выбираем нужный язык (точное совпадение → начинается с → первый)
  let track =
    tracks.find((t) => t.languageCode === lang) ||
    tracks.find((t) => (t.languageCode || '').startsWith(lang)) ||
    tracks[0];

  // 3) тянем сам файл субтитров в json3 (удобно парсить)
  let baseUrl = track.baseUrl.replace(/\\u0026/g, '&');
  if (!/[?&]fmt=/.test(baseUrl)) baseUrl += '&fmt=json3';
  const capText = await fetchViaProxy(baseUrl);

  const cues = parseJson3(capText) || parseXmlCaptions(capText);
  if (!cues || !cues.length) throw new Error('no cues');
  return cues;
}

function parseJson3(text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  if (!data.events) return null;
  const cues = [];
  for (const ev of data.events) {
    if (!ev.segs) continue;
    const txt = ev.segs.map((s) => s.utf8).join('').replace(/\n/g, ' ').trim();
    if (!txt) continue;
    const start = (ev.tStartMs || 0) / 1000;
    const end = start + (ev.dDurationMs || 2000) / 1000;
    cues.push({ start, end, text: txt });
  }
  return cues.length ? cues : null;
}

function parseXmlCaptions(text) {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const nodes = [...doc.querySelectorAll('text')];
  if (!nodes.length) return null;
  const ta = document.createElement('textarea');
  return nodes.map((n) => {
    const start = parseFloat(n.getAttribute('start') || '0');
    const dur = parseFloat(n.getAttribute('dur') || '2');
    ta.innerHTML = n.textContent;
    return { start, end: start + dur, text: ta.value.replace(/\n/g, ' ').trim() };
  }).filter((c) => c.text);
}

/* ---------- парсинг локальных .srt / .vtt ---------- */

function parseTimecode(tc) {
  // 00:01:23,456  или  00:01:23.456  или  01:23.456
  const m = tc.trim().match(/(?:(\d+):)?(\d+):(\d+)[.,](\d+)/);
  if (!m) return null;
  const h = parseInt(m[1] || '0', 10);
  const min = parseInt(m[2], 10);
  const s = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0').slice(0, 3), 10);
  return h * 3600 + min * 60 + s + ms / 1000;
}

function parseSrtVtt(text) {
  text = text.replace(/\r/g, '').replace(/^WEBVTT.*?\n/, '');
  const blocks = text.split(/\n\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    const timeLine = lines.find((l) => l.includes('-->'));
    if (!timeLine) continue;
    const [a, b] = timeLine.split('-->');
    const start = parseTimecode(a);
    const end = parseTimecode(b);
    if (start == null) continue;
    const textLines = lines.slice(lines.indexOf(timeLine) + 1);
    const txt = textLines.join(' ').replace(/<[^>]+>/g, '').trim();
    if (txt) cues.push({ start, end: end ?? start + 2, text: txt });
  }
  return cues;
}

/* ============================================================
   YOUTUBE IFRAME PLAYER
   ============================================================ */

let ytApiReady = false;
window.onYouTubeIframeAPIReady = function () { ytApiReady = true; };

function createPlayer(videoId) {
  const make = () => {
    state.player = new YT.Player('player', {
      videoId,
      playerVars: {
        playsinline: 1,
        rel: 0,
        modestbranding: 1,
        cc_load_policy: 0,
      },
      events: {
        onReady: () => { state.ready = true; startPolling(); },
      },
    });
  };
  if (ytApiReady) make();
  else {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function () { prev && prev(); ytApiReady = true; make(); };
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(syncSubs, 200);
}
function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

function currentTime() {
  try { return state.player && state.player.getCurrentTime ? state.player.getCurrentTime() : 0; }
  catch { return 0; }
}

function findCueAt(t) {
  // линейный поиск от текущего индекса — дёшево и достаточно
  const c = state.cues;
  for (let i = 0; i < c.length; i++) {
    if (t >= c[i].start && t < c[i].end) return i;
  }
  // между репликами — вернём ближайшую прошедшую
  for (let i = c.length - 1; i >= 0; i--) {
    if (t >= c[i].start) return i;
  }
  return -1;
}

function syncSubs() {
  if (!state.cues.length) return;
  const t = currentTime();
  const i = findCueAt(t);
  if (i !== state.idx) {
    state.idx = i;
    renderSubs();
  }
}

/* ---------- рендер субтитров с кликабельными словами ---------- */

function renderSubs() {
  const prev = state.idx > 0 ? state.cues[state.idx - 1] : null;
  const cur = state.idx >= 0 ? state.cues[state.idx] : null;
  const next = state.idx >= 0 && state.idx < state.cues.length - 1 ? state.cues[state.idx + 1] : null;

  $('subs-prev').textContent = prev ? prev.text : '';
  $('subs-next').textContent = next ? next.text : '';

  const curEl = $('subs-current');
  curEl.innerHTML = '';
  if (!cur) { curEl.textContent = '…'; return; }
  // разбиваем на слова, оборачиваем каждое слово в span
  const parts = cur.text.split(/(\s+)/);
  for (const part of parts) {
    if (/^\s+$/.test(part)) { curEl.appendChild(document.createTextNode(part)); continue; }
    const span = document.createElement('span');
    span.className = 'word';
    span.textContent = part;
    span.addEventListener('click', () => onWordTap(part));
    curEl.appendChild(span);
  }
}

/* ---------- управление ---------- */

function gotoCue(i) {
  if (!state.cues.length) return;
  i = Math.max(0, Math.min(state.cues.length - 1, i));
  state.idx = i;
  const cue = state.cues[i];
  try { state.player.seekTo(cue.start + 0.02, true); state.player.playVideo(); } catch {}
  renderSubs();
}

function repeatCue() {
  if (state.idx < 0) { gotoCue(0); return; }
  gotoCue(state.idx);
}

function toggleSubs() {
  state.subsVisible = !state.subsVisible;
  $('subs-area').classList.toggle('hidden', !state.subsVisible);
  $('btn-toggle').classList.toggle('off', !state.subsVisible);
}

/* ============================================================
   ПЕРЕВОД СЛОВА
   ============================================================ */

function cleanWord(w) {
  return w.replace(/^[^\wÀ-ÿ'-]+|[^\wÀ-ÿ'-]+$/g, '');
}

async function translate(text, sl, tl) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
  // сначала пробуем напрямую (этот эндпоинт часто отдаёт CORS-заголовки)
  try {
    const r = await fetch(url, { cache: 'no-store' });
    if (r.ok) return joinTranslation(await r.json());
  } catch {}
  // иначе через прокси
  const txt = await fetchViaProxy(url);
  return joinTranslation(JSON.parse(txt));
}

function joinTranslation(data) {
  if (!data || !data[0]) return '';
  return data[0].map((seg) => seg[0]).join('').trim();
}

let activeWord = { src: '', dst: '' };

async function onWordTap(rawWord) {
  const word = cleanWord(rawWord);
  if (!word) return;
  activeWord = { src: word, dst: '' };
  $('word-original').textContent = word;
  $('word-translation').textContent = '…';
  openSheet('word-sheet');
  try {
    const tr = await translate(word, state.srcLang, state.dstLang);
    activeWord.dst = tr;
    $('word-translation').textContent = tr || '(перевод не найден)';
  } catch {
    $('word-translation').textContent = 'Не удалось перевести 😕';
  }
}

/* ---------- Anki (AnkiMobile x-callback-url) ---------- */

function addToAnki(front, back) {
  const deck = encodeURIComponent(state.ankiDeck || 'Default');
  const f = encodeURIComponent(front);
  const b = encodeURIComponent(back || '');
  const url =
    `anki://x-callback-url/addnote?profile=User%201&type=Basic` +
    `&deck=${deck}&fldFront=${f}&fldBack=${b}&tags=subs`;
  // открываем схему — iOS перехватит и откроет AnkiMobile
  window.location.href = url;
}

/* ---------- список слов + экспорт ---------- */

function saveWord(src, dst) {
  if (!src) return;
  if (state.saved.some((w) => w.src.toLowerCase() === src.toLowerCase())) {
    toast('Уже в списке');
    return;
  }
  state.saved.push({ src, dst, ts: Date.now() });
  persistSaved();
  toast('Добавлено в список');
}

function renderWordList() {
  const ul = $('word-list');
  ul.innerHTML = '';
  if (!state.saved.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Пока пусто';
    ul.appendChild(li);
    return;
  }
  for (const w of [...state.saved].reverse()) {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.className = 'wl-src'; a.textContent = w.src;
    const b = document.createElement('span'); b.className = 'wl-dst'; b.textContent = w.dst;
    li.append(a, b);
    ul.appendChild(li);
  }
}

function exportCsv() {
  if (!state.saved.length) { toast('Список пуст'); return; }
  // формат под импорт Anki: front,back  (разделитель — таб)
  const rows = state.saved.map((w) =>
    `${csvCell(w.src)}\t${csvCell(w.dst)}`
  );
  const blob = new Blob([rows.join('\n')], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'anki-words.txt';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('Файл сохранён');
}
function csvCell(s) { return (s || '').replace(/\t/g, ' ').replace(/\n/g, ' '); }

function updateAnkiBadge() {
  const el = $('anki-count');
  if (state.saved.length) { el.textContent = state.saved.length; el.hidden = false; }
  else el.hidden = true;
}

/* ============================================================
   ПОДЛОЖКИ / НАВИГАЦИЯ
   ============================================================ */

function openSheet(id) { $(id).hidden = false; }
function closeSheet(id) { $(id).hidden = true; }

function showScreen(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(name).classList.add('active');
}

async function openVideo(url) {
  const id = parseVideoId(url);
  if (!id) { toast('Не похоже на ссылку YouTube'); return; }
  savePrefs();
  state.videoId = id;
  state.cues = [];
  state.idx = -1;

  showScreen('player-screen');
  location.hash = 'v=' + id;
  $('status').textContent = 'загрузка видео…';
  createPlayer(id);

  // ссылка на сервис субтитров для этого видео (помощник на шаге 1)
  const watchUrl = `https://www.youtube.com/watch?v=${id}`;
  $('srt-service').href = `https://downsub.com/?url=${encodeURIComponent(watchUrl)}`;

  // best-effort авто-загрузка (часто блокируется Google — это норма)
  $('status').textContent = 'ищу субтитры…';
  try {
    const cues = await fetchYouTubeCaptions(id, state.srcLang);
    state.cues = cues;
    $('status').textContent = `${cues.length} реплик`;
    renderSubs();
    toast('Субтитры загружены автоматически 🎉');
  } catch (e) {
    console.warn('caption fetch failed:', e);
    $('status').textContent = 'нужны субтитры →';
    openSheet('srt-sheet');
  }
}

function applyManualSubs(text, filename) {
  let cues;
  cues = parseSrtVtt(text);
  if (!cues.length) { toast('Не удалось разобрать файл'); return; }
  state.cues = cues;
  state.idx = -1;
  $('status').textContent = `${cues.length} реплик (файл)`;
  closeSheet('srt-sheet');
  renderSubs();
  toast('Субтитры загружены');
}

/* ============================================================
   СОБЫТИЯ
   ============================================================ */

function init() {
  loadPrefs();
  updateAnkiBadge();

  $('url-form').addEventListener('submit', (e) => {
    e.preventDefault();
    openVideo($('url-input').value);
  });

  $('back-btn').addEventListener('click', () => {
    stopPolling();
    try { state.player && state.player.stopVideo(); } catch {}
    location.hash = '';
    showScreen('home');
  });

  // управление
  $('btn-prev').addEventListener('click', () => gotoCue(state.idx - 1));
  $('btn-next').addEventListener('click', () => gotoCue(state.idx + 1));
  $('btn-repeat').addEventListener('click', repeatCue);
  $('btn-toggle').addEventListener('click', toggleSubs);

  // слово
  $('word-close').addEventListener('click', () => closeSheet('word-sheet'));
  $('word-anki').addEventListener('click', () => {
    addToAnki(activeWord.src, activeWord.dst);
    saveWord(activeWord.src, activeWord.dst);
  });
  $('word-save').addEventListener('click', () => {
    saveWord(activeWord.src, activeWord.dst);
    closeSheet('word-sheet');
  });

  // список
  $('anki-list-btn').addEventListener('click', () => { renderWordList(); openSheet('list-sheet'); });
  $('list-close').addEventListener('click', () => closeSheet('list-sheet'));
  $('export-csv').addEventListener('click', exportCsv);
  $('clear-list').addEventListener('click', () => {
    if (!state.saved.length) return;
    state.saved = []; persistSaved(); renderWordList(); toast('Очищено');
  });

  // ручные субтитры
  $('srt-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => applyManualSubs(String(reader.result), file.name);
    reader.readAsText(file);
  });
  $('srt-retry').addEventListener('click', async () => {
    $('status').textContent = 'ищу субтитры…';
    closeSheet('srt-sheet');
    try {
      state.cues = await fetchYouTubeCaptions(state.videoId, state.srcLang);
      $('status').textContent = `${state.cues.length} реплик`;
      renderSubs();
      toast('Субтитры загружены');
    } catch {
      $('status').textContent = 'нет субтитров';
      openSheet('srt-sheet');
    }
  });
  $('srt-close').addEventListener('click', () => closeSheet('srt-sheet'));

  // закрытие подложек по тапу на фон
  document.querySelectorAll('.sheet').forEach((sheet) => {
    sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.hidden = true; });
  });

  // восстановление по hash (если открыли ссылку напрямую)
  const hm = location.hash.match(/v=([\w-]{11})/);
  if (hm) openVideo(hm[1]);
}

document.addEventListener('DOMContentLoaded', init);
