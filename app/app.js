import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/+esm';
import { Upload as TusUpload } from 'https://cdn.jsdelivr.net/npm/tus-js-client@4.3.1/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, SCHOOL_NAME, PLANS, CONTACT, BOOKING_URL, HACOMONO_PLAN_URLS, MEETING_URL, ACTIVATION_ETA, MEETING_BOOKING_MODE } from './config.js';
import { helpPage, HELP_TABS, wordOfDay } from './help.js';

// 撮影アプリ SwingFrame（会員ページの中の swing/ に入っている。ログインなしでだれでも使える）
// 撮影画面（SwingFrame）。#shoot を付けると、トップ画面を通らずにカメラが開く
const SWINGFRAME_URL = './swing/#shoot';

// SwingFrame の「コーチに送る」で渡された動画（同じサイトの IndexedDB に一時保存されている）
function handoffDb() {
  return new Promise((resolve, reject) => {
    const rq = indexedDB.open('atg-handoff', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('files');
    rq.onsuccess = () => resolve(rq.result);
    rq.onerror = () => reject(rq.error);
  });
}
async function getHandoff() {
  try {
    const db = await handoffDb();
    return await new Promise((resolve) => {
      const q = db.transaction('files').objectStore('files').get('swing');
      q.onsuccess = () => { db.close(); resolve(q.result?.blob ? q.result : null); };
      q.onerror = () => { db.close(); resolve(null); };
    });
  } catch { return null; }
}
async function clearHandoff() {
  state.handoff = null;
  try {
    const db = await handoffDb();
    await new Promise((resolve) => {
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').delete('swing');
      tx.oncomplete = tx.onerror = () => { db.close(); resolve(); };
    });
  } catch { /* noop */ }
}

const configured = !SUPABASE_URL.includes('YOUR-PROJECT') && !SUPABASE_ANON_KEY.includes('YOUR-');
const sb = configured ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;
const $app = document.getElementById('app');
const $toast = document.getElementById('toast');

const state = { session: null, profile: null, recovery: false, authTab: 'login', authMessage: '', unread: 0, drillUnread: 0, historyClub: '', adminPending: 0, adminMeetingTodo: 0, adminTodo: 0, meetingTab: 'upcoming', memberFilter: 'all' };
let renderSeq = 0;
let paintedRoute = null; // 直前に表示した画面（同じ画面の再表示ではふわっと出さない）

// ---------- ユーティリティ ----------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}
const fmtDate = (d) => (d ? String(d).slice(0, 10).replaceAll('-', '.') : '');
const today = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD（端末の日付）

let toastTimer;
// 困ったときの案内文（docs/案内文の一覧.md の A1・A4・A5・A6）
const MSG = {
  net: '通信できませんでした。電波のよいところで、もう一度お試しください。',
  login: 'しばらく操作がなかったため、ログインが切れました。もう一度ログインしてください。',
  server: 'いま一時的につながりにくくなっています。少し時間をおいて、もう一度お試しください。',
  other: 'うまくいきませんでした。もう一度お試しください。続くときは、コンシェルジュサポートかLINEでお知らせください。',
};
const HAS_JA = /[\u3040-\u30ff\u3400-\u9fff]/;
// 英語のエラー（Failed to fetch・JWT expired など）を、お客様に分かる日本語にする。日本語のメッセージはそのまま
function friendlyMsg(e) {
  const msg = String(e?.message ?? e ?? ''); const code = String(e?.code || ''); const status = Number(e?.status || 0);
  if (msg && HAS_JA.test(msg)) return msg;
  if (!navigator.onLine || /failed to fetch|networkerror|network request failed|load failed|fetch failed|internet|timed? ?out|timeout/i.test(msg)) return MSG.net;
  if (status === 401 || ['PGRST301', 'PGRST303'].includes(code) || /jwt|token.*(expired|invalid)|invalid.*token|not authenticated|refresh token|session.*(missing|expired)/i.test(msg)) return MSG.login;
  if (status >= 500 || /upstream|unavailable|bad gateway|gateway|internal server|\b50[0234]\b/i.test(msg)) return MSG.server;
  return MSG.other;
}
// 操作のエラーを、案内文にする（日本語のメッセージはそのまま。スタッフには元の文も添える）
function errText(e) {
  const raw = String(e?.message ?? e ?? '');
  const f = friendlyMsg(e);
  return f !== raw && state.profile?.role === 'admin' && raw ? `${f}（${raw.slice(0, 80)}）` : f;
}
function toast(msg, bad = false) {
  // エラーのときは、技術的な英語の文を日本語の案内にする（スタッフには元の文も小さく添える）
  if (bad) {
    const raw = String(msg || '');
    const f = friendlyMsg(raw);
    msg = f !== raw && state.profile?.role === 'admin' && raw ? `${f}（${raw.slice(0, 80)}）` : f;
  }
  $toast.textContent = msg;
  $toast.classList.toggle('bad', bad);
  $toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.add('hidden'), 3500);
}

// 確認画面（「変更する」を押すと true、「キャンセル」・背景・Esc で false）
function confirmDialog({ title, body, ok = '変更する', cancel = 'キャンセル', onOpen }) {
  return new Promise((resolve) => {
    const prev = document.activeElement;
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
      <h2 id="modal-title">${esc(title)}</h2>
      <div class="modal-body">${body}</div>
      <div class="modal-actions">
        <button type="button" class="btn-sub" data-modal="cancel">${esc(cancel)}</button>
        <button type="button" class="btn-gold" data-modal="ok">${esc(ok)}</button>
      </div></div>`;
    const close = (result) => {
      document.removeEventListener('keydown', onKey, true);
      wrap.remove();
      prev?.focus?.();
      resolve(result);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(false); }
      if (e.key === 'Tab') { // フォーカスを確認画面の中に留める
        const btns = [...wrap.querySelectorAll('button, input, select, textarea')];
        const i = btns.indexOf(document.activeElement);
        e.preventDefault();
        btns[(i + (e.shiftKey ? btns.length - 1 : 1)) % btns.length].focus();
      }
    };
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap || e.target.dataset.modal === 'cancel') close(false);
      else if (e.target.dataset.modal === 'ok') {
        // 入力欄があるときは、その値をまとめて返す（必須の欄が空なら閉じない）
        const fields = [...wrap.querySelectorAll('[name]')];
        if (!fields.length) return close(true);
        const empty = fields.find((f) => f.required && !String(f.value).trim());
        if (empty) { empty.focus(); empty.classList.add('invalid'); return; }
        close(Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? f.checked : f.value])));
      }
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    (wrap.querySelector('.modal-body [name]') || wrap.querySelector('[data-modal="ok"]')).focus();
    onOpen?.(wrap);
  });
}

// この端末だけの設定（文字の大きさ・ホーム画面追加の案内を閉じたか）。保存できない環境でも動くようにする
const local = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* noop */ } },
  del(key) { try { localStorage.removeItem(key); } catch { /* noop */ } },
};
// ページの最初の説明：3回見たら「このページについて」としてたたむ（毎回同じ説明で中身が下がらないように）
function foldPageLead() {
  const lead = $app.querySelector('.content > .page-lead');
  if (!lead || state.profile?.role === 'admin') return;
  const key = `atg-lead:${getRoute()[0]}`;
  const n = Number(local.get(key) || 0) + 1;
  local.set(key, String(Math.min(n, 99)));
  if (n <= 3) return;
  const d = document.createElement('details');
  d.className = 'page-lead-fold';
  d.innerHTML = `<summary>ⓘ このページについて</summary><p>${lead.innerHTML}</p>`;
  lead.replaceWith(d);
}

// 統計用の記録（画面が開かれた・用語集で見つからなかった・アップロード失敗・エラー）。失敗しても何もしない
let eventErrors = 0;
function logEvent(kind, name = '') {
  if (!sb || !state.profile) return;
  sb.from('app_events').insert({ member_id: state.profile.id, kind, name: String(name).slice(0, 200) }).then(() => {}, () => {});
}
const logError = (msg) => { if (eventErrors++ < 5) logEvent('error', msg); };
window.addEventListener('error', (e) => logError(`${e.message || 'error'} @${(e.filename || '').split('/').pop()}:${e.lineno || ''}`));
window.addEventListener('unhandledrejection', (e) => logError(`promise: ${e.reason?.message || e.reason || ''}`));

const FONT_SIZES = [['m', '標準'], ['l', '大きめ'], ['xl', '特大']];
function applyFontSize(size = local.get('atg-font-size') || 'm') {
  document.documentElement.dataset.fs = FONT_SIZES.some(([k]) => k === size) ? size : 'm';
}
applyFontSize();

// 効果音（カップイン）。音源ファイルは使わず、その場で合成する。アカウント画面で消せる
//   参考にした音：アイアンショットの「バシッ」→ 約1秒あいて → カップの中で「コン、コンコンコンコン」と跳ねる
let audioCtx = null;
const soundOn = () => local.get('atg-sound') !== 'off';
function unlockAudio() {
  if (!soundOn()) return;
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { audioCtx = null; }
}
// 音の高さ（1＝参考の音と同じ高さ。大きくするほど高い音）
const CUP_PITCH = 1;
// 打音を1つ鳴らす：partials＝[周波数, 強さ]、decay＝余韻の長さ（秒）、noise＝当たった瞬間の「カツッ」の高さ
function knockTone(ctx, out, t, { partials, decay, vol, attack = 0.002, noise = 3000 }) {
  partials.forEach(([f, g0], k) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    const f0 = f * CUP_PITCH; const d = decay * (k ? 0.6 : 1); // 高い成分ほど早く消える
    o.type = 'sine';
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f0 * 0.985, t + d);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol * g0, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d);
    o.connect(g).connect(out); o.start(t); o.stop(t + d + 0.02);
  });
  const len = Math.floor(ctx.sampleRate * 0.015);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate); const ch = buf.getChannelData(0);
  for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const n = ctx.createBufferSource(); n.buffer = buf;
  const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = noise * CUP_PITCH; bp.Q.value = 1.4;
  const ng = ctx.createGain(); ng.gain.value = vol * 0.25;
  n.connect(bp).connect(ng).connect(out); n.start(t);
}
// アイアンショット「バシッ」（参考の音を測って再現）
//   ① 振り下ろしの「シュッ」（500〜1000Hz が約60ミリ秒で大きくなる）
//   ② 当たった瞬間の高く鋭い「バシッ」（3000〜4000Hz 中心の明るい音・約40ミリ秒）
//   ③ 小さく短い余韻（200〜500Hz）
function ironShot(ctx, dest, t) {
  const hit = t + 0.065;
  const out = ctx.createBiquadFilter(); out.type = 'lowpass'; out.frequency.value = 4600; out.Q.value = 0.7; out.connect(dest);
  const noise = (dur, shape) => {
    const len = Math.floor(ctx.sampleRate * dur);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate); const ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * shape(i / len);
    const n = ctx.createBufferSource(); n.buffer = buf; return n;
  };
  const band = (start, dur, shape, freq, q, gain) => {
    const n = noise(dur, shape); const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.value = gain; n.connect(f).connect(g).connect(out); n.start(start);
  };
  const tone = (start, f, g0, d, attack = 0.001) => {
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.setValueAtTime(f, start);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(g0, start + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, start + d);
    o.connect(g).connect(out); o.start(start); o.stop(start + d + 0.02);
  };
  // ① シュッ
  band(t, 0.065, (x) => 0.03 + x ** 2.5, 700, 2.2, 1.4);
  tone(t, 760, 0.12, 0.07, 0.06);
  // ② バシッ（高い音を中心に、いくつかの帯域を重ねる）
  const crack = (x) => (1 - x) ** 2.2;
  band(hit, 0.04, crack, 3500, 1.9, 2.4);
  band(hit, 0.04, crack, 2600, 2.2, 0.8);
  band(hit, 0.035, crack, 1250, 1.4, 1.5);
  band(hit, 0.035, crack, 620, 1.6, 1.7);
  tone(hit, 3340, 0.12, 0.06); tone(hit, 2920, 0.1, 0.07);
  tone(hit, 800, 0.12, 0.08); tone(hit, 540, 0.1, 0.09);
  // ③ 余韻
  band(hit + 0.03, 0.16, (x) => (1 - x) ** 3, 330, 0.9, 0.8);
}
function cupInSound(ctx, t0) {
  const master = ctx.createGain(); master.gain.value = 0.7;
  // 音が大きくなりすぎて割れないように、最後に軽く抑える
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6; limiter.knee.value = 4; limiter.ratio.value = 12; limiter.attack.value = 0.001; limiter.release.value = 0.12;
  master.connect(limiter).connect(ctx.destination);
  // アイアンショットの「バシッ」（キレのある音）
  ironShot(ctx, master, t0);
  // 約1秒後、カップの中で跳ねる「コン、コンコンコンコン」（硬いカップの響き）
  const cup = [[840, 0.5], [1680, 0.1], [3060, 0.16], [3560, 0.18], [4120, 0.2]];
  [[0.99, 0.18, 0.9], [1.13, 0.8, 0.55], [1.205, 0.9, 0.4], [1.275, 1, 0.26], [1.32, 0.42, 0.28], [1.38, 0.24, 0.2]]
    .forEach(([dt, v, d]) => knockTone(ctx, master, t0 + dt, { partials: cup, decay: d, vol: v, noise: 3800 }));
}
function playCupIn() {
  if (!soundOn()) return;
  unlockAudio();
  if (audioCtx) try { cupInSound(audioCtx, audioCtx.currentTime + 0.05); } catch { /* 音が鳴らなくても続ける */ }
}
// 「ピコン」：明るい3つの音（練習の記録・用語のチェック・連続のお祝い）
function chime(ctx, dest, t, notes = [660, 880, 1320], gap = 0.09, vol = 0.25) {
  notes.forEach((f, i) => {
    const o = ctx.createOscillator(); const g = ctx.createGain(); const s0 = t + i * gap;
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, s0); g.gain.exponentialRampToValueAtTime(vol, s0 + 0.02); g.gain.exponentialRampToValueAtTime(0.001, s0 + 0.25);
    o.connect(g).connect(dest); o.start(s0); o.stop(s0 + 0.26);
  });
}
function playChime(notes, gap, vol) {
  if (!soundOn()) return;
  unlockAudio();
  if (audioCtx) try { chime(audioCtx, audioCtx.destination, audioCtx.currentTime + 0.02, notes, gap, vol); } catch { /* noop */ }
}
// ドリルの「今日練習した」：ボールを打つ「バシッ」→ 少しあとに「ピコン」
function playShot() {
  if (!soundOn()) return;
  unlockAudio();
  if (!audioCtx) return;
  try {
    const t = audioCtx.currentTime + 0.02;
    const master = audioCtx.createGain(); master.gain.value = 0.7; master.connect(audioCtx.destination);
    ironShot(audioCtx, master, t);
    chime(audioCtx, audioCtx.destination, t + 0.35);
  } catch { /* noop */ }
}

// 振動：対応するスマホだけ軽く震える。アカウント画面で消せる（この端末だけ）
//   Android など：navigator.vibrate
//   iPhone（iOS 18 以降）：スイッチ型のチェックボックスを押したときの振動を使う（Apple 公式の方法ではないため、今後効かなくなることがある）
const vibOn = () => local.get('atg-vib') !== 'off';
let hapEl = null;
function haptic(ms = 10) {
  if (!vibOn()) return;
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return; // まだ画面に触れていないときは鳴らさない
  try { if (typeof navigator.vibrate === 'function') { navigator.vibrate(ms); return; } } catch { /* noop */ }
  try {
    if (!isIOS()) return;
    if (!hapEl) {
      hapEl = document.createElement('label');
      hapEl.setAttribute('aria-hidden', 'true');
      hapEl.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
      hapEl.innerHTML = '<input type="checkbox" switch tabindex="-1">';
      ['click', 'change', 'input'].forEach((t) => hapEl.addEventListener(t, (e) => e.stopPropagation()));
      document.body.appendChild(hapEl);
    }
    hapEl.click();
  } catch { /* noop */ }
}

// ホーム画面に追加（Android の Chrome などはボタンから追加できる。iPhone は共有メニューから）
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// YouTube の URL から動画 ID を取り出し、https://youtu.be/ID の形にそろえる
function normalizeYoutube(input) {
  let u;
  try { u = new URL(String(input).trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^(www|m)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/]+)/);
      if (m) id = m[2];
    }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? `https://youtu.be/${id}` : null;
}
function youtubeId(url) {
  const n = normalizeYoutube(url);
  return n ? n.slice(-11) : null;
}
// ---------- お客様のスイング動画（Storage に保存） ----------
// Myクラブセッティングで選べる一般的なクラブ（自由入力で追加もできる）
const CLUB_PRESETS = ['ドライバー', '3W', '5W', '7W', '2U', '3U', '4U', '5U', '3I', '4I', '5I', '6I', '7I', '8I', '9I', 'PW', 'AW', 'SW', '48°', '52°', '58°', '60°', 'パター'];
// Myクラブセッティングを登録していない会員に出す、これまでの選択肢
const DEFAULT_CLUB_OPTIONS = ['ドライバー', 'フェアウェイウッド', 'ユーティリティ', 'アイアン', 'ウェッジ', 'パター', 'その他'];

function clubChip(name, checked) {
  return `<label class="chip"><input type="checkbox" name="club" value="${esc(name)}"${checked ? ' checked' : ''}><span>${esc(name)}</span></label>`;
}

const VIDEO_BUCKET = 'swing-videos';
const RETENTION_LABEL = '3か月';

// 動画ファイルを再開できる方式（tus）でアップロードする。大きな動画や途切れやすい回線でも送れる。
// 途中で止まった送信を続きから送るときは、最初に決めた保存先（objectName）のまま保存される。
// そのため、実際に保存した場所を返す（呼んだ側は、返った場所を記録に使う）
async function uploadVideo(file, path, onProgress, bucket = VIDEO_BUCKET) {
  const { data } = await sb.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('ログインし直してください');
  let used = path;
  await new Promise((resolve, reject) => {
    const upload = new TusUpload(file, {
      endpoint: `${SUPABASE_URL}/storage/v1/upload/resumable`,
      retryDelays: [0, 3000, 5000, 10000, 20000],
      headers: { authorization: `Bearer ${token}`, 'x-upsert': 'false' },
      // 長い送信の途中でログインの鍵が新しくなっても失敗しないように、送るたびに今の鍵を使う
      onBeforeRequest: async (req) => {
        const t = (await sb.auth.getSession()).data.session?.access_token;
        if (t) req.setHeader('authorization', `Bearer ${t}`);
      },
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      metadata: { bucketName: bucket, objectName: path, contentType: file.type || 'video/mp4', cacheControl: '3600' },
      chunkSize: 6 * 1024 * 1024, // Supabase の決まり（6MB 単位）
      onError: (e) => reject(new Error('動画を送信できませんでした。電波のよい場所でもう一度お試しください。')),
      onProgress: (sent, total) => onProgress(total ? sent / total : 0),
      onSuccess: () => resolve(),
    });
    upload.findPreviousUploads().then((prev) => {
      // 同じ保存場所（バケット）の、途中で止まった送信だけを続ける
      const p = prev.find((x) => x.metadata?.bucketName === bucket && x.metadata?.objectName);
      if (p) { upload.resumeFromPreviousUpload(p); used = p.metadata.objectName; }
      upload.start();
    }, () => upload.start());
  });
  return used;
}

function videoFileName(file) {
  // 保存できる拡張子だけにする（それ以外や拡張子なしは mp4 として保存。保存場所の決まりと同じ一覧）
  const raw = file.name.includes('.') ? file.name.split('.').pop().toLowerCase() : '';
  const ext = ['mp4', 'mov', 'm4v', 'webm', '3gp', '3g2', 'qt', 'mkv', 'avi'].includes(raw) ? raw : 'mp4';
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
}

// 再生用の一時的なリンク（1時間有効）をまとめて作る
async function signedVideoUrls(subs) {
  const paths = subs.filter((x) => x && x.video_path && !x.video_deleted_at).map((x) => x.video_path);
  if (!paths.length) return {};
  const { data, error } = await sb.storage.from(VIDEO_BUCKET).createSignedUrls(paths, 3600);
  if (error) throw error;
  return Object.fromEntries((data || []).filter((d) => d.signedUrl).map((d) => [d.path, d.signedUrl]));
}

// コーチの解説動画（アプリで作った、音声と線入りの動画）の再生用リンク
const LESSON_VIDEO_BUCKET = 'lesson-videos';
const COACH_VIDEO_RETENTION_LABEL = '3か月'; // 解説動画はレッスンを送ってから3か月で自動削除（お気に入り3つまでは残す）
async function coachVideoUrl(l) {
  if (!l?.coach_video_path || l.coach_video_deleted_at) return '';
  const { data } = await sb.storage.from(LESSON_VIDEO_BUCKET).createSignedUrl(l.coach_video_path, 3600);
  return data?.signedUrl || '';
}
// 録った解説動画を保存して、レッスンに付ける（失敗したら動画を残して「もう一度保存する」を出す）
let cvPreviewUrl = null;
async function saveCoachVideo(box, el, blob) {
  const status = box.querySelector('.cv-status');
  const ext = /mp4/.test(blob.type) ? 'mp4' : 'webm';
  const path = `${el.dataset.member || box.querySelector('[data-member]')?.dataset.member}/${Date.now()}-coach.${ext}`;
  const file = new File([blob], `coach.${ext}`, { type: blob.type || `video/${ext}` });
  box._blob = blob;
  el.disabled = true;
  try {
    const saved = await uploadVideo(file, path, (r) => { status.textContent = `解説動画を保存しています… ${Math.round(r * 100)}%`; }, LESSON_VIDEO_BUCKET);
    // 作り直したときは、保存前の作りかけを消す（保存済みのものはレッスンを保存したときに置き換わる）
    const prev = box.querySelector('[name="coach_video_path"]').value;
    if (prev && prev !== box.dataset.saved) sb.storage.from(LESSON_VIDEO_BUCKET).remove([prev]).then(() => {}, () => {});
    box.querySelector('[name="coach_video_path"]').value = saved;
    if (cvPreviewUrl) URL.revokeObjectURL(cvPreviewUrl);
    box.querySelector('.cv-preview').innerHTML = coachVideoTag(cvPreviewUrl = URL.createObjectURL(blob));
    status.textContent = `✓ 解説動画を付けました（${Math.round(file.size / 1048576 * 10) / 10}MB）。「レッスンを保存」で会員に届きます。`;
    el.textContent = '🎙 解説動画を作り直す';
    box._blob = null;
    // 書きかけにも残す（保存の前に画面を離れても、付けた解説動画が戻るように）
    const lf = box.closest('form[data-form="lesson"]'); if (lf) saveLessonDraft(lf);
  } catch (e) {
    status.innerHTML = `${esc(friendlyMsg(e))} <button type="button" class="btn-sm btn-sub" data-action="cv-retry">もう一度保存する</button>`;
  }
  el.disabled = false;
}

// 動画を読み込めなかったとき（D1・H2）
const VIDEO_FAIL = '<p class="video-fail muted small">動画を読み込めませんでした。<button type="button" class="btn-sm btn-sub" data-action="retry-render">もう一度読み込む</button><br>続くときは、電波のよいところでお試しください。</p>';
// 再生の途中で読み込めなくなった動画にも、同じ案内を出す
document.addEventListener('error', (e) => {
  const v = e.target;
  if (!(v instanceof HTMLVideoElement) || !v.matches('.swing-video') || v.nextElementSibling?.classList.contains('video-fail')) return;
  if (!v.currentSrc && !v.getAttribute('src')) return;
  v.insertAdjacentHTML('afterend', VIDEO_FAIL);
}, true);
const coachVideoTag = (url) => `<video class="swing-video coach-video" src="${esc(url)}#t=0.1" controls playsinline preload="metadata"></video>
  <p class="sound-hint muted small">🔈 音が出ないときは、スマホの消音（マナーモード）を切って、音量を上げてください。</p>`;

function swingVideo(sub, urls, { tools = false, preload = 'metadata' } = {}) {
  if (!sub) return '';
  if (sub.video_deleted_at) return `<p class="muted small">保存期間（${RETENTION_LABEL}）を過ぎたため、動画は削除されました。</p>`;
  const url = urls[sub.video_path];
  if (!url) return VIDEO_FAIL;
  // 「#t=0.1」を付けると、再生前でも最初の場面が表示される（真っ黒な四角にしない）
  const video = `<video class="swing-video" src="${esc(url)}#t=0.1" controls playsinline preload="${preload}"></video>`;
  return tools ? `<div class="vid-wrap">${video}${videoTools()}</div>` : video;
}
// コマ送りのボタン（左に戻す、右に進める）。◀・▶ は長押しで一定の速さ、◀◀・▶▶ は長押しでそれより少し速い一定の速さ
const stepButtons = (action, who) => [[-1, 1, '◀◀', '速く戻す'], [-1, 0, '◀', '1コマ戻す'], [1, 0, '▶', '1コマ進める'], [1, 1, '▶▶', '速く進める']]
  .map(([d, f, l, a]) => `<button type="button" data-action="${action}" data-dir="${d}"${f ? ' data-fast="1"' : ''} aria-label="${who}${a}（長押しで連続）">${l}</button>`).join('');
// スロー再生とコマ送り（1コマ＝1/30秒）
const videoTools = () => `<div class="vid-tools" role="group" aria-label="再生の速さとコマ送り">
    <span class="vt-group">${[[0.25, '¼'], [0.5, '½'], [1, '等速']].map(([r, l]) => `<button type="button" data-action="vid-rate" data-rate="${r}" aria-pressed="${r === 1}" class="${r === 1 ? 'on' : ''}">${l}</button>`).join('')}</span>
    <span class="vt-group vt-step">${stepButtons('vid-step', '')}</span>
  </div>`;

// ---------- ドリル動画（コーチが作る「ドリル集」。契約中はずっと見られる） ----------
const DRILL_BUCKET = 'drill-videos';
// ドリルの種類（対応表の列）。20261203000000_drill_library.sql を実行すると使える
const DRILL_KINDS = [['image', 'イメージ'], ['tool', '道具'], ['home', '家トレ'], ['towel', 'タオル'], ['body', '体だけ'], ['approach', 'アプローチ'], ['other', 'そのほか']];
const drillKindLabel = (k) => (DRILL_KINDS.find(([v]) => v === k) || [, ''])[1];
const drillCodeBadge = (d) => {
  const t = [d.code, d.kind && d.kind !== 'other' ? drillKindLabel(d.kind) : ''].filter(Boolean).join('・');
  return t ? `<span class="drill-code">${esc(t)}</span>` : '';
};
const DRILL_FAV_MAX = 5;
// 会員のお気に入りのドリル（5つまで）。設定前（表がない）なら null
async function loadDrillFavs(memberId) {
  return sb.from('drill_favorites').select('drill_id').eq('member_id', memberId)
    .then((r) => (r.error ? null : new Set((r.data || []).map((x) => x.drill_id))), () => null);
}
async function signedDrillUrls(drills) {
  const paths = drills.filter(Boolean).flatMap((d) => [d.video_path, d.clip_path]).filter(Boolean);
  if (!paths.length) return {};
  const { data, error } = await sb.storage.from(DRILL_BUCKET).createSignedUrls([...new Set(paths)], 3600);
  if (error) throw error;
  return Object.fromEntries((data || []).filter((d) => d.signedUrl).map((d) => [d.path, d.signedUrl]));
}
// ドリルの動画：お手本（短い・くり返し再生）があれば先に出し、長い解説は「解説を見る」で開く
// （長い解説は開くまで読み込まない＝通信量を節約）
function drillMedia(d, urls) {
  const longVideo = (preload) => {
    if (d.video_path) {
      const url = urls[d.video_path];
      return url ? `<video class="swing-video" src="${esc(url)}#t=0.1" controls playsinline preload="${preload}"></video>`
        : VIDEO_FAIL;
    }
    return d.video_url ? videoEmbed(d.video_url) : '';
  };
  const clip = d.clip_path && urls[d.clip_path];
  if (!clip) return longVideo('metadata');
  const long = longVideo('none');
  return `<div class="drill-clip"><span class="dc-label">お手本</span>
      <video class="swing-video" src="${esc(clip)}#t=0.1" controls loop muted playsinline preload="metadata"></video></div>
    ${long ? `<details class="drill-long"><summary>解説を見る（長い動画）</summary>${long}</details>` : ''}`;
}
function drillCard(d, urls, extra = '') {
  // お気に入り（会員のページで state.drillFavs を読み込んであるときだけ）
  const favOn = state.drillFavs?.has?.(d.id);
  const fav = state.drillFavs && state.profile?.role !== 'admin'
    ? `<button type="button" class="drill-fav${favOn ? ' on' : ''}" data-action="drill-fav" data-id="${d.id}" aria-pressed="${!!favOn}">${favOn ? '★ お気に入り' : '☆ お気に入り'}</button>` : '';
  return `<article class="drill-card">
    <div class="drill-card-head"><h3>${esc(d.title)}</h3>${fav}</div>${drillCodeBadge(d)}${tagPills(d.tags)}
    ${d.description ? `<p class="pre">${esc(d.description)}</p>` : ''}
    ${drillMedia(d, urls)}
    ${DRILL_INFO.filter(([n, , , , member]) => member && d[n]).map(([n, label]) => `<div class="drill-info-row"><b>${label}</b><p class="pre">${esc(d[n])}</p></div>`).join('')}${extra}
  </article>`;
}
// ドリルの区分（複数選べる）。グループ名：区分の一覧
const DRILL_TAGS = [
  ['スイング（P1〜P10）', ['P1 アドレス', 'P2 テークバック', 'P3 左腕水平', 'P4 トップ', 'P5 切り返し', 'P6 シャフト水平（ダウン）', 'P7 インパクト', 'P8 シャフト水平（フォロー）', 'P9 右腕水平', 'P10 フィニッシュ']],
  ['クラブ', ['ドライバー', 'FW・UT', 'アイアン', 'ウェッジ', 'パター']],
  ['球筋', ['ドロー', 'フェード', 'ストレート', '高い球', '低い球']],
  ['ミス・悩み', ['スライス', 'フック', 'ダフリ', 'トップ', 'シャンク', '飛距離アップ', '方向性']],
  ['ショット', ['フルスイング', 'ハーフスイング', 'アプローチ', 'バンカー', '傾斜']],
  ['そのほか', ['グリップ', 'リズム・テンポ', '体の使い方', '自宅でできる']],
];
const DRILL_TAG_ORDER = DRILL_TAGS.flatMap(([, list]) => list);
const sortTags = (tags = []) => [...tags].sort((a, b) => DRILL_TAG_ORDER.indexOf(a) - DRILL_TAG_ORDER.indexOf(b));
const tagPills = (tags = []) => (tags.length ? `<span class="tag-pills">${sortTags(tags).map((t) => `<span class="tag-pill">${esc(t)}</span>`).join('')}</span>` : '');
// ドリルを探すための絞り込み（名前＋区分。区分は複数選ぶと「すべて当てはまる」もの）
function drillFilter(drills) {
  const used = new Set(drills.flatMap((d) => d.tags || []));
  const groups = DRILL_TAGS.map(([g, list]) => [g, list.filter((t) => used.has(t))]).filter(([, list]) => list.length);
  return `<div class="drill-filter" data-drill-filter>
    <input type="search" class="drill-search" placeholder="ドリル名・説明で探す" data-action="filter-drills" aria-label="ドリル名・説明で探す">
    ${groups.length ? `<div class="tag-groups">${groups.map(([g, list]) => `<div class="tag-group"><span>${g}</span><div>${list.map((t) => `<button type="button" class="tag-chip" data-action="drill-tag" data-tag="${esc(t)}" aria-pressed="false">${esc(t)}</button>`).join('')}</div></div>`).join('')}</div>` : ''}
    <div class="between small drill-filter-foot"><span class="drill-hit" aria-live="polite"></span><button type="button" class="link hidden" data-action="drill-tag-clear">絞り込みを解除</button></div>
  </div>`;
}
const drillSearchAttrs = (d) => `data-text="${esc(`${d.title} ${d.description || ''} ${d.use_for || ''} ${d.for_who || ''}`.toLowerCase())}" data-tags="${esc((d.tags || []).join('|'))}"`;
function applyDrillFilter() {
  const box = document.querySelector('[data-drill-filter]');
  if (!box) return;
  const q = box.querySelector('.drill-search').value.trim().toLowerCase();
  const on = [...box.querySelectorAll('.tag-chip[aria-pressed="true"]')].map((b) => b.dataset.tag);
  let hit = 0; let all = 0;
  document.querySelectorAll('[data-tags]').forEach((el) => {
    const tags = el.dataset.tags ? el.dataset.tags.split('|') : [];
    const show = (!q || el.dataset.text.includes(q)) && on.every((t) => tags.includes(t));
    el.classList.toggle('hidden', !show);
    all++; if (show) hit++;
  });
  box.querySelector('.drill-hit').textContent = q || on.length ? `${all}件中 ${hit}件` : '';
  box.querySelector('[data-action="drill-tag-clear"]').classList.toggle('hidden', !(q || on.length));
}
// 区分を選ぶチェック（登録・編集で共通）
const tagChecks = (name, selected = []) => `<div class="tag-groups pick">${DRILL_TAGS.map(([g, list]) => `<div class="tag-group"><span>${g}</span><div>${list.map((t) => `<label class="tag-check"><input type="checkbox" name="${name}" value="${esc(t)}"${selected.includes(t) ? ' checked' : ''}><span>${esc(t)}</span></label>`).join('')}</div></div>`).join('')}</div>`;

// 管理者：ドリル（動画ファイル または YouTube）を1件追加して、その id を返す
async function createDrill({ title, description, file, url, tags = [], info = {}, clip = null, code = '', kind = 'other' }, onProgress) {
  if (!title) throw new Error('ドリル名を入力してください');
  let video_path = null; let video_url = null;
  if (file) {
    if (file.type && !file.type.startsWith('video/')) throw new Error('ドリルは動画ファイルを選んでください');
    video_path = `drills/${videoFileName(file)}`;
    await uploadVideo(file, video_path, onProgress, DRILL_BUCKET);
  } else if (url) {
    video_url = normalizeYoutube(url);
    if (!video_url) throw new Error('ドリルの動画は YouTube のリンクを入力してください');
  } else {
    throw new Error('ドリルの動画ファイルを選ぶか、YouTube のリンクを入力してください');
  }
  if (code && !/^[A-Z]{1,3}-[0-9]{1,4}$/.test(code)) throw new Error('番号は「D-001」のように入力してください');
  let clip_path = null;
  if (clip) {
    if (clip.type && !clip.type.startsWith('video/')) throw new Error('お手本は動画ファイルを選んでください');
    clip_path = `drills/${videoFileName(clip)}`;
    await uploadVideo(clip, clip_path, onProgress, DRILL_BUCKET);
  }
  // 番号・種類・お手本は、データベースの設定（20261203000000_drill_library.sql）のあとで使える
  const lib = { ...(code ? { code } : {}), ...(kind && kind !== 'other' ? { kind } : {}), ...(clip_path ? { clip_path } : {}) };
  const row = await must(sb.from('drills').insert({ title, description, video_path, video_url, ...(tags.length ? { tags } : {}), ...info, ...lib }).select('id').single());
  if (Object.keys(info).length) await saveDrillRevision(row.id, { title, description, ...info });
  return row.id;
}
// ドリルの「選ぶための情報」（20261111000000_chart_drill_details.sql を実行すると使える）
// member：会員のドリル画面にも出す項目（出さないものはスタッフがドリルを選ぶときの参考）
const DRILL_INFO = [
  ['use_for', 'どんな悩みに使うか', '例：スライス。切り返しで上体が先に回る', 500, false],
  ['for_who', 'どんな人に向くか', '例：初級〜中級。体が硬い人は回数を減らす', 500, false],
  ['how_to', '練習方法', '例：トップで1秒止めてから、左足を踏み込んで切り返す。10回×毎日', 1000, true],
  ['next_step', 'できたら次へ（進む目安）', '例：止めても形が崩れずに10回続けてできたら、次のドリルへ', 500, true],
  ['caution', '注意点', '例：腰に痛みがあるときは行わない。力いっぱい振らない', 500, true],
];
const drillInfoInputs = (prefix, d = {}) => `<fieldset class="drill-info"><legend>選ぶための情報・練習のしかた（任意）</legend>
    ${DRILL_INFO.map(([n, label, ph, max, member]) => `<label for="${prefix}${n}">${label}${member ? '' : ' <span class="muted">（スタッフ用）</span>'}</label><textarea id="${prefix}${n}" name="${prefix}${n}" rows="2" maxlength="${max}" placeholder="${ph}">${esc(d[n] || '')}</textarea>`).join('')}
  </fieldset>`;
const drillInfoOf = (f, prefix) => Object.fromEntries(DRILL_INFO.filter(([n]) => f[`${prefix}${n}`]).map(([n]) => [n, f[`${prefix}${n}`].value.trim()]));
// ドリルを保存したら、その時点の内容を更新の履歴に残す（設定前は何もしない）
const saveDrillRevision = (id, d) => sb.from('drill_revisions').insert({ drill_id: id, title: d.title, description: d.description || '',
  ...Object.fromEntries(DRILL_INFO.map(([n]) => [n, d[n] || ''])) }).then(() => {}, () => {});
// 新しいドリルの入力欄（ドリル集の画面とレッスン作成画面で共通）
function drillFields(prefix, info = false) {
  return `<label for="${prefix}title">ドリル名</label><input id="${prefix}title" name="${prefix}title" maxlength="100" placeholder="例：左足踏み込みドリル">
    <label for="${prefix}desc">説明（任意）</label><textarea id="${prefix}desc" name="${prefix}desc" rows="3" maxlength="1000" placeholder="例：トップで一瞬止めてから、左足を踏み込んで切り返します。10回×2セット"></textarea>
    <div class="drill-code-row"><span><label for="${prefix}code">番号（任意）</label><input id="${prefix}code" name="${prefix}code" maxlength="10" placeholder="例：D-001" autocapitalize="characters"></span>
      <span><label for="${prefix}kind">種類</label><select id="${prefix}kind" name="${prefix}kind">${DRILL_KINDS.map(([v, l]) => `<option value="${v}"${v === 'other' ? ' selected' : ''}>${l}</option>`).join('')}</select></span></div>
    <label for="${prefix}file">動画ファイル（長い解説）</label><input id="${prefix}file" name="${prefix}file" type="file" accept="video/*">
    <label for="${prefix}clip">お手本の動画（15〜30秒・任意）</label><input id="${prefix}clip" name="${prefix}clip" type="file" accept="video/*">
    <p class="muted small" style="margin:2px 0 0">お手本は、長い解説から動きの部分だけを切り出したものです。会員はお手本をくり返し見て、長い解説は「解説を見る」で開きます。</p>
    <div class="ed-entry"><button type="button" class="btn-sm btn-sub" data-action="ed-open" data-prefix="${prefix}">🎬 動画を編集して作る</button><span class="muted small">撮った動画にテロップ・線・ナレーション・BGM を入れて、ここに付けます（パソコン向け）</span></div>
    <p class="ed-status small hidden" id="${prefix}edstatus" aria-live="polite"></p>
    <label for="${prefix}url">または YouTube のリンク</label><input id="${prefix}url" name="${prefix}url" type="url" placeholder="https://youtu.be/...">
    <fieldset class="tag-field"><legend>区分（複数選べます・任意）</legend>${tagChecks(`${prefix}tag`)}</fieldset>
    ${info ? drillInfoInputs(prefix) : ''}
    <div id="${prefix}progress" class="hidden" aria-live="polite"><div class="between small"><span>アップロード中…</span><span class="pct">0%</span></div><div class="meter"><i style="width:0%"></i></div></div>`;
}
function drillFromForm(f, prefix) {
  return {
    title: f[`${prefix}title`].value.trim(), description: f[`${prefix}desc`].value.trim(),
    file: f[`${prefix}file`].files[0] || null, url: f[`${prefix}url`].value.trim(),
    clip: f[`${prefix}clip`]?.files[0] || null, code: (f[`${prefix}code`]?.value || '').trim().toUpperCase(), kind: f[`${prefix}kind`]?.value || 'other',
    tags: [...f.querySelectorAll(`input[name="${prefix}tag"]:checked`)].map((i) => i.value),
    info: drillInfoOf(f, prefix),
  };
}
function drillProgress(prefix) {
  const box = document.getElementById(`${prefix}progress`);
  box?.classList.remove('hidden');
  return (r) => {
    if (!box) return;
    const v = Math.round(r * 100);
    box.querySelector('i').style.width = `${v}%`; box.querySelector('.pct').textContent = `${v}%`;
  };
}

// 送った動画の保存期限（送信から3か月）
function videoExpiry(createdAt) {
  const d = new Date(createdAt);
  d.setMonth(d.getMonth() + 3);
  return d;
}
function daysLeft(date) {
  return Math.max(0, Math.ceil((date.getTime() - Date.now()) / 86400000));
}

function formatBytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)}GB`;
  return `${Math.max(1, Math.round(n / 1024 ** 2))}MB`;
}

function videoEmbed(url) {
  const id = youtubeId(url);
  if (!id) return '';
  return `<div class="video"><iframe src="https://www.youtube-nocookie.com/embed/${id}" title="YouTube 動画" allow="accelerometer; encrypted-media; gyroscope; picture-in-picture; fullscreen" allowfullscreen loading="lazy"></iframe></div>
    <a class="muted small" href="https://youtu.be/${id}" target="_blank" rel="noopener">YouTube で開く ↗</a>`;
}

const STATUS_LABEL = {
  active: ['契約中', 'ok'], trialing: ['お試し中', 'ok'], past_due: ['支払い遅延', 'warn'],
  unpaid: ['未払い', 'bad'], canceled: ['解約済み', 'bad'], incomplete: ['手続き中', 'warn'],
  incomplete_expired: ['期限切れ', 'bad'], paused: ['一時停止', 'warn'], none: ['未契約', ''],
};
function statusPill(status) {
  const [label, cls] = STATUS_LABEL[status] ?? [status, ''];
  return `<span class="pill ${cls}">${esc(label)}</span>`;
}
// 利用できる会員：Stripe で契約中、または管理者が設定した利用期限内（LINE・電話で申し込んだ会員）
const isActive = (p) => ['active', 'trialing'].includes(p?.subscription_status)
  || (!!p?.access_until && p.access_until >= new Date().toLocaleDateString('sv-SE'));
// 利用期限が切れた会員（以前は使えていた人。まだ一度も使えるようになっていない人は含まない）
const isExpired = (p) => !!p?.access_until && !!p?.plan && !isActive(p) && p.role !== 'admin';
// アカウント削除：申し込みから30日後に完全に削除（それまではログインして元に戻せる）
const DELETE_GRACE_DAYS = 30;
const deleteOn = (p) => new Date(new Date(p.deletion_requested_at).getTime() + DELETE_GRACE_DAYS * 86400000).toISOString();
function memberPill(p) {
  if (!['active', 'trialing'].includes(p.subscription_status) && isActive(p)) return '<span class="pill ok">利用中</span>';
  return statusPill(p.subscription_status);
}
const planOf = (id) => PLANS.find((pl) => pl.id === id);
const planLabel = (id) => planOf(id)?.name ?? id ?? '';
const WEEK = ['日', '月', '火', '水', '木', '金', '土'];
// <input type="datetime-local"> 用の値（端末の時刻）
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 日時はいつも日本時間で出す（予約の画面と同じ。日本以外の時間帯のスマホでも時刻がずれないように）
function jstParts(t) {
  const d = new Date(new Date(t).getTime() + 9 * 3600000);
  return { mo: d.getUTCMonth() + 1, day: d.getUTCDate(), w: d.getUTCDay(), h: d.getUTCHours(), mi: d.getUTCMinutes() };
}
function fmtShort(iso) {
  const j = jstParts(iso);
  return `${j.mo}/${j.day}（${WEEK[j.w]}）${String(j.h).padStart(2, '0')}:${String(j.mi).padStart(2, '0')}`;
}
function meetingWhen(iso, min = 20) {
  const j = jstParts(iso); const t = new Date(iso).getTime();
  return `<b class="when">${j.mo}/${j.day}<small>（${WEEK[j.w]}）</small><em>${hhmm(t)}〜${hhmm(t + min * 60000)}</em></b>`;
}
// 時刻（18:55）と、ミーティングの時間帯（11/27（金）18:55〜19:15）。お客様が終わりの時刻も分かるように、ミーティングは必ず「〜終わり」まで出す
const hhmm = (t) => { const j = jstParts(t); return `${String(j.h).padStart(2, '0')}:${String(j.mi).padStart(2, '0')}`; };
const meetRange = (m) => `${fmtShort(m.scheduled_at)}〜${hhmm(new Date(m.scheduled_at).getTime() + (m.duration_min || 20) * 60000)}`;
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString(); };
// 今月の1日（YYYY-MM-01）。追加本数が有効な月の判定に使う
// 日付（YYYY-MM-DD）に月を足す。日は28日までにそろえる（どの月にもある日）
function addMonths(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(y, m - 1 + n, Math.min(d, 28));
  return t.toLocaleDateString('sv-SE');
}
// ロードマップの公開日：1つ目のお題は入会（作成）した日に公開。
// 10日までに始めた人は、2つ目を翌月1日に。11日以降に始めた人は、1つ目を翌月も続けて、2つ目は翌々月の1日に。
// 3つ目からは毎月1日
function rmDates(start, months) {
  const first = `${start.slice(0, 7)}-01`;
  const base = addMonths(first, Number(start.slice(8, 10)) <= 10 ? 1 : 2);
  return Array.from({ length: months }, (_, i) => (i === 0 ? start : addMonths(base, i - 1)));
}
const rmDatesText = (start, months) => rmDates(start, Math.min(months, 4)).map((d, i) => `${i + 1}つ目 ${fmtMD(d)}`).join('、') + (months > 4 ? ' …' : '');
// 毎月1日が基本：今日が1日なら今日、それ以外は来月の1日
function nextFirst() {
  const t = today();
  return t.slice(8, 10) === '01' ? t : addMonths(`${t.slice(0, 7)}-01`, 1);
}
function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d + n).toLocaleDateString('sv-SE');
}
const fmtMonth = (ymd) => `${Number(ymd.slice(0, 4))}年${Number(ymd.slice(5, 7))}月`;
const fmtMD = (ymd) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
// ロードマップの月が会員に公開済みか（公開日が来た、または前倒しで公開した）
// 取り消した月（hidden）は、公開日を過ぎていても公開しない
const rmOpen = (r) => !r.hidden && (Boolean(r.published_at) || r.publish_on <= today());
// ロードマップの今の位置（何か月目か）と、これから公開する月の設定もれ。
// soon＝今月・来月に公開なのにテーマかドリルが未定、later＝再来月に公開で未定
function rmStatus(items) {
  const list = (items || []).filter((r) => !r.hidden).sort((a, b) => (a.publish_on < b.publish_on ? -1 : 1));
  if (!list.length) return null;
  // 月単位で数える：来月中に公開＝1か月以内、再来月中＝2か月以内
  const [y, mo] = today().slice(0, 7).split('-').map(Number);
  const firstOf = (k) => { const d = new Date(Date.UTC(y, mo - 1 + k, 1)); return d.toISOString().slice(0, 10); };
  const in1 = firstOf(2); const in2 = firstOf(3);
  const unset = (r) => !r.theme || !r.drill_id;
  const ahead = list.filter((r) => !rmOpen(r));
  const mm = rmMonths(list);
  return {
    cur: mm.cur, total: mm.total,
    soon: ahead.filter((r) => r.publish_on < in1 && unset(r)),
    later: ahead.filter((r) => r.publish_on >= in1 && r.publish_on < in2 && unset(r)),
  };
}
// ロードマップを月で数える：1つ目のお題を公開した月を1か月目として、今が何か月目か・全部で何か月か。
// （11日以降に入会した人は1つ目のお題が2か月続くので、お題の数と月の数はずれる）
const monthGap = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
function rmMonths(items) {
  const list = (items || []).filter((r) => !r.hidden).sort((a, b) => (a.publish_on < b.publish_on ? -1 : 1));
  if (!list.length) return null;
  const first = list[0].publish_on;
  const total = monthGap(first, list[list.length - 1].publish_on) + 1;
  const cur = today() < first ? 0 : Math.min(total, monthGap(first, today()) + 1);
  // お題ごとの月の範囲（例：1〜2か月目）
  const label = (r) => {
    const i = list.indexOf(r); if (i < 0) return '';
    const a = monthGap(first, r.publish_on) + 1;
    const b = i + 1 < list.length ? monthGap(first, list[i + 1].publish_on) : a;
    return b > a ? `${a}〜${b}か月目` : `${a}か月目`;
  };
  return { cur, total, label };
}
// ロードマップの節目：各年の3・6か月目は「中間目標」、12か月目は「目標」。13か月目からは2年目として同じ形をくり返す
// （何か月目かは、ロードマップの並び順＝編集画面の「◯か月目」で数える）
const RM_MS = { 3: '中間目標', 6: '中間目標', 12: '目標' };
const rmCycleOf = (i) => ({ year: Math.floor(i / 12) + 1, month: (i % 12) + 1 });
const rmMsLabel = (i) => { const { year, month } = rmCycleOf(i); return RM_MS[month] ? `${year > 1 ? `${year}年目・` : ''}${month}か月目の${RM_MS[month]}` : ''; };
const rmNoLabel = (i) => (i < 12 ? `${i + 1}か月目` : `${Math.floor(i / 12) + 1}年目・${(i % 12) + 1}か月目`);
// 次の節目（今の月から先で、目標が書かれている最初の節目）
function rmNextMs(items, fromIndex) {
  for (let i = Math.max(0, fromIndex); i < items.length; i++) if (rmMsLabel(i) && items[i].milestone && !items[i].hidden) return { i, r: items[i] };
  return null;
}
const rmMissing = (r) => [!r.theme && 'テーマ', !r.drill_id && 'ドリル'].filter(Boolean).join('・') + '未定';
// ホームに出す「今月のテーマ」：スタッフがその月に書いたテーマがあればそれ、なければロードマップのその月のテーマ。
// 書いたテーマは書いた月だけ出す（月が変わると自動でロードマップのテーマに戻る）
function themeOfMonth(p, rmNow) {
  const set = p.theme_set_on;
  const manual = p.theme && (set === undefined || (set && String(set).slice(0, 7) === today().slice(0, 7)));
  return manual ? p.theme : (rmNow?.theme || '');
}
// ---------- 権利（動画・ミーティングの回数）----------
// 毎月プランごとの回数が付与され、付与された月の翌々月末まで使える（2か月持ち越し）。使うときは期限が近いものから
const planCredits = (planId) => (planOf(planId)?.credits ? (state.quotas?.[planId] || planOf(planId).credits) : null);
const hasMeetingPlan = (planId) => (planCredits(planId)?.meeting || 0) > 0;
// 権利の一覧を読み込む（自分の分は、今月の分をまだ受け取っていなければ先に受け取る）。設定前（表がない）なら null
async function loadCredits(memberId, { self = false } = {}) {
  // 今月分の受け取りは月に1回確かめれば足りる（画面を開くたびに待たない）
  //（プランや契約の状態が変わったときは、もう一度確かめる）
  const ensureKey = [monthKey(), state.profile?.plan, state.profile?.subscription_status, state.profile?.access_until].join('|');
  if (self && state.creditsEnsured !== ensureKey) {
    await sb.rpc('ensure_my_credits').then(({ error }) => { if (!error) state.creditsEnsured = ensureKey; }, () => {});
  }
  const { data, error } = await sb.from('credits').select('*').eq('member_id', memberId).order('expires_on').order('granted_on');
  return error ? null : data;
}
function creditSummary(rows) {
  const t = today();
  const live = (rows || []).filter((c) => !c.used_at && c.expires_on >= t);
  // 使わないまま、この30日以内に期限が切れた回数（ホームで1回だけ知らせる）
  const since = isoDaysFrom(-30).slice(0, 10);
  const expired = (rows || []).filter((c) => !c.used_at && c.expires_on < t && c.expires_on >= since);
  return { video: live.filter((c) => c.kind === 'video'), meeting: live.filter((c) => c.kind === 'meeting'), live, expired };
}
// 「4/30まで 2回・5/31まで 1回」のように期限ごとにまとめる
function expiryText(list) {
  const by = new Map();
  list.forEach((c) => by.set(c.expires_on, (by.get(c.expires_on) || 0) + 1));
  return [...by].map(([d, n]) => `${fmtDate(d)}まで ${n}回`).join('・');
}
// 権利の明細（会員・スタッフ共通）：使える権利と、最近使った・期限切れの権利
function creditDetails(rows, { admin = false } = {}) {
  if (!rows?.length) return '';
  const t = today();
  const live = rows.filter((c) => !c.used_at && c.expires_on >= t);
  const past = rows.filter((c) => c.used_at || c.expires_on < t).sort((a, b) => ((a.used_at || a.expires_on) < (b.used_at || b.expires_on) ? 1 : -1)).slice(0, 12);
  const kindLabel = (k) => (k === 'video' ? '動画' : 'ミーティング');
  const line = (c) => {
    const state = c.used_at ? `<span class="pill">使用 ${fmtDate(c.used_at)}</span>` : c.expires_on < t ? '<span class="pill mute">期限切れ</span>' : `<span class="pill ok">${fmtDate(c.expires_on)}まで</span>`;
    return `<li><span class="cr-kind ${c.kind}">${kindLabel(c.kind)}</span><span class="grow">${esc(CREDIT_SOURCE[c.source] || '')}${c.note ? `<small>${esc(c.note)}</small>` : ''}</span>${state}
      ${admin && !c.used_at && c.expires_on >= t ? `<button type="button" class="link inline" data-action="credit-delete" data-id="${c.id}">取り消す</button>` : ''}</li>`;
  };
  return `<details class="credit-list"${admin ? ' open' : ''}><summary>回数の明細を見る（${['video', 'meeting'].map((k) => `${kindLabel(k)} ${live.filter((c) => c.kind === k).length}回`).join('・')} 使えます）</summary>
    <ul>${live.map(line).join('')}</ul>${past.length ? `<p class="muted small" style="margin:8px 0 4px">最近使った・期限切れ</p><ul>${past.map(line).join('')}</ul>` : ''}</details>`;
}
const CREDIT_SOURCE = { monthly: '毎月の付与', first_free: '初回無料', purchase: '追加（都度購入など）', manual: '手動', gift: '🎁 無料プレゼント' };
const GIFT_REASONS = [['こちらのミスのお詫び', 'お詫び'], ['特典・キャンペーン', '特典'], ['その他', 'その他']];
const lineBtn = (label) => `<a class="btn btn-block btn-line" href="${esc(CONTACT.lineUrl)}" target="_blank" rel="noopener">${label}</a>`;
// ミーティングの予約ボタン：予約は hacomono（LINE から開く予約ページと同じ画面）で行う
const bookBtn = ({ note = true, label = 'ミーティングを予約する' } = {}) => `<div class="book-box"><a class="btn btn-block btn-gold book-go" href="${BOOK_ON ? '#/book' : esc(MEETING_URL)}"${BOOK_ON ? '' : ' target="_blank" rel="noopener"'}>${icon('calendar')}${esc(label)}</a>
  ${note ? '<p class="muted small book-note">予約はhacomono（LINEの予約と同じ画面）で行います。日時の変更も同じ画面からできます。</p>' : ''}</div>`;

function getRoute() {
  return location.hash.replace(/^#\/?/, '').split('?')[0].split('/').filter(Boolean);
}
function go(path) {
  if (location.hash === `#/${path}`) render();
  else location.hash = `/${path}`;
}

// ページの種類（色分け）：今開いているページから決める
const PAGE_CAT = {
  home: 'home', submit: 'video', submission: 'video', history: 'lesson', lesson: 'lesson', drills: 'drill', scores: 'score',
  celebrations: 'celebrate', badges: 'celebrate', help: 'help', menu: 'menu', account: 'menu', guide: 'help', install: 'help', plans: 'menu',
  'admin/dashboard': 'home', 'admin/inbox': 'video', 'admin/lesson': 'video', 'admin/meetings': 'meeting', 'admin/prep': 'meeting',
  'admin/members': 'member', 'admin/member': 'member', 'admin/roadmap': 'drill', 'admin/drills': 'drill', 'admin/drill': 'drill',
  'admin/report': 'score', 'admin/stats': 'score', 'admin/templates': 'video', 'admin/quotas': 'menu', survey: 'menu',
  concierge: 'meeting', 'admin/concierge': 'meeting', 'meeting-pre': 'meeting', meetings: 'meeting',
  swing: 'lesson', 'admin/swing': 'member',
};
const CAT_LABEL = { home: 'Home', video: 'Swing Video', lesson: 'Lesson', drill: 'Drill', score: 'Score', celebrate: 'Celebration', help: 'Guide', menu: 'Menu', meeting: 'Meeting', member: 'Members' };
function pageCat() {
  const r = getRoute();
  return PAGE_CAT[r[0] === 'admin' ? `admin/${r[1]}` : r[0]] || 'home';
}
function header(title, back) {
  const cat = pageCat();
  return `<div class="top cat-${cat}">
    <div class="row">${back ? `<a class="back" href="#/${back}" aria-label="戻る">‹</a>` : ''}
      <div><div class="brand">${esc(title)}</div><div class="muted top-cat">${/^#\/admin\/(stats|report)/.test(location.hash) ? 'Statistics' : CAT_LABEL[cat]}</div></div></div>
    <div class="top-right">${helpButton()}${shootButton()}
      <a href="../" aria-label="${esc(SCHOOL_NAME)} トップページへ"><img class="top-logo" src="../assets/logo-mark.png" width="200" height="170" alt="${esc(SCHOOL_NAME)}"></a></div>
  </div>`;
}
// どの画面からでも「はじめての方へ・用語集」を開ける「？」（会員の画面だけ。A9）
function helpButton() {
  if (!state.profile || state.profile.role === 'admin' || /^#\/help/.test(location.hash)) return '';
  return '<a class="top-help" href="#/help" aria-label="使い方・用語集を見る">？</a>';
}
// どの画面からでも、すぐにスイング撮影へ（動画を送らず撮影だけでもOK）。会員の画面だけに出す
function shootButton() {
  if (!state.profile || state.profile.role === 'admin') return '';
  return `<a class="top-shoot" href="${SWINGFRAME_URL}" aria-label="スイングを撮影する（撮影だけでもOK）">${icon('video')}<span>撮影</span></a>`;
}
const ICON = {
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 9.5h17"/><path d="M8 3v4M16 3v4"/><path d="M8 13.5h3v3H8z"/>',
  chart: '<path d="M4 20h16"/><rect x="6" y="11" width="3" height="7" rx="1"/><rect x="11" y="6" width="3" height="12" rx="1"/><rect x="16" y="13" width="3" height="5" rx="1"/>',
  gauge: '<path d="M4 16a8 8 0 1 1 16 0"/><path d="M12 16l4-5"/><circle cx="12" cy="16" r="1.3"/>',
  target: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1"/>',
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-6h4v6"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/><path d="M8 7h7"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  inbox: '<path d="M3 13l3-8h12l3 8"/><path d="M3 13v6h18v-6h-5l-1 3H9l-1-3z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c1-3.5 3.5-5 6.5-5s5.5 1.5 6.5 5"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14.5c2.5 0 4.5 1.5 5.5 4.5"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/><path d="M7 15h4"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4"/><path d="M12 13v4M9 20h6M10 17h4"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.6 2.6 0 1 1 3.6 2.4c-.7.3-1.1.9-1.1 1.6v.5"/><circle cx="12" cy="17" r=".6"/>',
  flag: '<path d="M6 21V4"/><path d="M6 4l11 4-11 4"/><ellipse cx="9" cy="20.5" rx="5" ry="1.2"/>',
  club: '<path d="M8 3l7 14"/><path d="M15 17l4-1 1 3-5 1z"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9.5h8M8 12.5h5"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1"/>',
  pen: '<path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/>',
  star: '<circle cx="12" cy="9" r="6"/><path d="M8.5 13.8 7 22l5-3 5 3-1.5-8.2"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;
function nav(items, active) {
  return `<nav class="nav" style="grid-template-columns:repeat(${items.length},1fr)">${items
    .map(([path, ic, label, badge, cat]) => `<a href="#/${path}" class="${active === path ? 'active' : ''}${cat ? ` cat-${cat}` : ''}"${active === path ? ' aria-current="page"' : ''}>${icon(ic)}<span>${label}</span>${badge ? `<em class="nav-badge" aria-label="未読${badge}件">${badge}</em>` : ''}</a>`)
    .join('')}</nav>`;
}
// 画面の色分け：機能ごとに色を決め、メニュー・ページの上部・見出しに使う（style.css の --c-*）
const memberNav = (active) => nav([['home', 'home', 'ホーム', 0, 'home'], ['submit', 'video', '撮影・提出', 0, 'video'], ['history', 'book', 'レッスン', state.unread, 'lesson'], ['drills', 'target', 'ドリル', state.drillUnread, 'drill'], ['menu', 'grid', 'メニュー', (state.celebrateUnread || 0) + (state.ccUnread || 0), 'menu']], active);
// 契約前の会員（プランを選ぶ前）のメニュー
const guestNav = (active) => nav([['plans', 'card', 'プラン', 0, 'menu'], ['help', 'help', 'はじめての方へ', 0, 'help'], ['account', 'user', 'アカウント', 0, 'menu']], active);
// 契約中の会員には会員用の下メニュー、未契約・期限切れの人にはプラン・はじめての方へ・アカウントの下メニューを出す
const myNav = (active) => (isActive(state.profile) ? memberNav(active) : guestNav('account'));
const newBadge = (l) => (l.read_at ? '' : '<span class="new-badge">NEW</span>');
const adminNav = (active) => nav([['admin/dashboard', 'gauge', 'やること', state.adminTodo, 'home'], ['admin/inbox', 'inbox', '提出動画', state.adminPending, 'video'], ['admin/meetings', 'calendar', 'ミーティング', state.adminMeetingTodo, 'meeting'], ['admin/concierge', 'chat', 'コンシェルジュ', state.adminCcWait, 'meeting'], ['admin/members', 'users', '会員一覧', 0, 'member'], ['admin/drills', 'target', 'ドリル集', 0, 'drill'], ['admin/stats', 'chart', '統計', 0, 'score'], ['account', 'user', 'アカウント', 0, 'menu']], active);

async function must(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}
// Supabase は1回に1000件までしか返さないため、1000件ずつ続けて取る（make は毎回新しい問い合わせを作る関数）
// 返り値は { data, error } なので、must() や .then((r) => …) にそのまま渡せる
async function fetchAll(make, { page = 1000, max = 200000 } = {}) {
  const out = [];
  for (let from = 0; from < max; from += page) {
    const { data, error } = await make().range(from, from + page - 1);
    if (error) return { data: null, error };
    out.push(...(data || []));
    if (!data || data.length < page) break;
  }
  return { data: out, error: null };
}

async function loadProfile() {
  const uid = state.session?.user?.id;
  if (!uid) { state.profile = null; return; }
  const [prof] = await Promise.all([must(sb.from('profiles').select('*').eq('id', uid).single()), loadQuotas()]);
  state.profile = prof;
}
// プランごとの毎月の回数（データベースの plan_quotas）。設定画面で変えると、アプリの表示もこの数になる
async function loadQuotas() {
  const rows = await sb.from('plan_quotas').select('plan, video, meeting').then((r) => (r.error ? null : r.data), () => null);
  if (rows) state.quotas = Object.fromEntries(rows.map((q) => [q.plan, { video: q.video, meeting: q.meeting }]));
}

async function callFunction(name, body) {
  const { data, error } = await sb.functions.invoke(name, { body });
  if (error) {
    let msg = 'エラーが発生しました';
    try { msg = (await error.context.json()).error || msg; } catch { /* noop */ }
    throw new Error(msg);
  }
  return data;
}

// ---------- 画面：未設定・ログイン ----------

const LEGAL_LINKS = `<nav class="legal-links" aria-label="規約・ポリシー"><a href="../legal/terms.html" target="_blank" rel="noopener">利用規約</a><a href="../legal/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a><a href="../legal/tokushoho.html" target="_blank" rel="noopener">特定商取引法に基づく表記</a></nav>`;

function authShell(inner) {
  return `<div class="auth-page"><div class="auth">
    <a class="auth-logo" href="../" aria-label="${esc(SCHOOL_NAME)} トップページへ"><img src="../assets/logo.png" width="880" height="626" alt="オルタイムゴルフ"><small>MEMBERS</small></a>
    <div class="auth-card">${inner}</div>
    <a class="auth-back" href="../">‹ トップページへ戻る</a>
    ${LEGAL_LINKS}
  </div></div>`;
}

// この端末で最後にログインしたメールアドレス（次回のログイン欄に入れておく。パスワードは保存しない）
const LAST_EMAIL_KEY = 'atg-last-email';
const rememberEmail = () => { const e = state.session?.user?.email; if (e) local.set(LAST_EMAIL_KEY, e); };

// 撮影画面の「オンラインレッスン」から来たとき：ログイン済みならボタン1つでホームへ
function viewContinue() {
  const p = state.profile;
  const email = state.session?.user?.email || '';
  return authShell(`
    <h1>オンラインレッスン</h1>
    <div class="continue-card">
      <span class="continue-ava" aria-hidden="true">${esc((p?.name || email || '?').slice(0, 1))}</span>
      <div><b>${esc(p?.name || '会員')} さん</b><small>${esc(email)}</small></div>
    </div>
    <button type="button" class="btn-block btn-gold" data-action="continue-go">ログインする</button>
    <button type="button" class="link continue-switch" data-action="switch-account">別のアカウントでログイン</button>`);
}

// 専用リンク（?from=… または ?src=…）でアプリに来た人：どこから来たかを覚える（登録したときに記録する）
// 演者のリンク（?from=bunbu-コード）は、最後に来たものを覚える。ページを見た回数も、きっかけ別に数える
// ホームページで選んだプラン（?plan=UME / SUB＝サブスクリプション制のどれか）。登録のあと、そのプランをすぐ申し込めるようにする
const PLAN_PICKS = ['SUB', ...PLANS.filter((pl) => !pl.hidden).map((pl) => pl.id)];
(() => {
  try {
    const pk = (new URLSearchParams(location.search).get('plan') || '').toUpperCase();
    if (PLAN_PICKS.includes(pk)) local.set('atg-plan-pick', pk);
  } catch { /* noop */ }
})();
const planPick = () => {
  const pk = local.get('atg-plan-pick') || state.session?.user?.user_metadata?.plan_pick || '';
  return PLAN_PICKS.includes(pk) ? pk : '';
};
const LANDING_FROM = (() => {
  let f = '';
  try { const q = new URLSearchParams(location.search); f = (q.get('from') || q.get('src') || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40); } catch { return ''; }
  if (!f) return '';
  if (!local.get('atg-from')) local.set('atg-from', JSON.stringify({ source: f, ts: Date.now() }));
  if (f.startsWith('bunbu-') && f.length > 6) local.set('atg-partner', JSON.stringify({ code: f.slice(6), ts: Date.now() }));
  try {
    if (sb && !sessionStorage.getItem('atg-app-viewed')) { sessionStorage.setItem('atg-app-viewed', '1'); sb.from('site_events').insert({ kind: 'view', source: f }).then(() => {}, () => {}); }
  } catch { /* 記録できなくても何もしない */ }
  return f;
})();
// どこから来たか（演者のリンクを優先）。登録の記録と、申込みボタンの記録に使う
const landingSource = () => {
  let partner = null; let src = null;
  try { partner = JSON.parse(local.get('atg-partner') || 'null'); } catch { /* noop */ }
  try { src = JSON.parse(local.get('atg-from') || 'null'); } catch { /* noop */ }
  if (partner?.code) return { source: `bunbu-${partner.code}`, ts: partner.ts };
  if (src?.source) return src;
  const meta = state.session?.user?.user_metadata?.source;
  return meta ? { source: String(meta).slice(0, 40), ts: null } : null;
};
// 新規登録の画面の上に出す、オンラインレッスンの案内（YouTubeなどから直接来た人が、何のサービスか分かるように）
// 入力欄がすぐ見えるように、ふだんはたたんでおく（タップで開く）
const signupIntro = () => `<details class="signup-intro">
  <summary><b class="si-title">オンラインレッスンとは？</b><small>内容・料金を見る</small></summary>
  <ul class="si-points"><li>コーチが、スイング動画の添削とZoomのミーティングで上達をサポートします</li><li>ミーティングは毎時55分から20分（例：18:55〜19:15）</li><li>月額のプランは、初回カウンセリングが無料です</li></ul>
  <div class="si-plans">${PLANS.filter((pl) => !pl.hidden).map((pl) => `<div><span>${esc(pl.name)}</span><b>${esc(pl.price)}</b></div>`).join('')}</div>
  <p class="small muted" style="margin:6px 0 0">登録は無料です。登録のあと、プランを選んでお申し込みいただけます（お支払いは hacomono の画面で行います）。</p>
  <a class="si-more" href="../">レッスンの内容・コーチ・料金をくわしく見る<span aria-hidden="true">›</span></a>
</details>`;
// ログイン・登録・パスワードのエラーを、わかりやすい日本語にする（Supabase の英語のエラーをそのまま出さない）
function authErrorJa(e) {
  const code = e?.code || ''; const msg = String(e?.message || ''); const status = e?.status || 0;
  const wait = msg.match(/after (\d+) seconds?/i);
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return 'メールアドレスまたはパスワードが正しくありません。もう一度お確かめください。';
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(msg)) return 'メールアドレスの確認がまだ済んでいません。登録のときに届いた確認メールのリンクを押してください。';
  if (code === 'user_already_exists' || /already registered|already been registered/i.test(msg)) return 'このメールアドレスはすでに登録されています。「ログイン」からお入りください（パスワードを忘れた方は「パスワードをお忘れの方」から）。';
  if (code === 'weak_password' || /password should be|weak password|at least \d+ characters/i.test(msg)) return 'パスワードが短すぎるか、簡単すぎます。8文字以上で、英字と数字をまぜて決めてください。';
  if (code === 'same_password' || /should be different from the old/i.test(msg)) return '今と同じパスワードです。別のパスワードを決めてください。';
  if (code === 'email_address_invalid' || /invalid format|unable to validate email/i.test(msg)) return 'メールアドレスの形が正しくありません。もう一度お確かめください。';
  if (wait) return `続けて操作されたため、少しお待ちください（あと${wait[1]}秒ほどで、もう一度お試しいただけます）。`;
  if (code === 'over_email_send_rate_limit' || /email rate limit/i.test(msg)) return '短い時間にメールの送信が続いたため、いまは送れません。しばらく（1時間ほど）たってからお試しください。';
  if (code === 'over_request_rate_limit' || status === 429 || /rate limit|too many/i.test(msg)) return '短い時間に何度も操作されたため、いまは受け付けられません。少し時間をおいてお試しください。';
  if (code === 'signup_disabled' || /signups not allowed/i.test(msg)) return 'いまは新規登録を受け付けていません。LINE またはお電話でお問い合わせください。';
  if (code === 'otp_expired' || /expired|invalid.*(link|token)/i.test(msg)) return 'メールのリンクの期限が切れています。もう一度メールを送り直してください。';
  if (/failed to fetch|network|load failed/i.test(msg)) return '通信できませんでした。電波のよいところで、もう一度お試しください。';
  return 'うまくいきませんでした。時間をおいてもう一度お試しいただくか、LINE またはお電話でお問い合わせください。';
}
const authFail = (e) => new Error(authErrorJa(e));
// 確認メールの送り直し（登録のあと・確認がまだのままログインしたとき）
const resendBox = () => (state.resendEmail ? `<div class="auth-resend"><p class="small muted">メールが届かないときは、迷惑メールフォルダもご確認ください。受信の設定で、オルタイムゴルフからのメールを受け取れるようにしてください。それでも見つからなければ、送り直せます。</p>
  <button type="button" class="btn btn-sm btn-sub" data-action="auth-resend">確認メールを送り直す</button></div>` : '');

function viewAuth() {
  const t = state.authTab;
  const notice = !configured
    ? '<div class="notice">会員ログインは現在準備中です。開設まで今しばらくお待ちください。</div>'
    : state.authMessage ? `<div class="notice">${esc(state.authMessage)}${resendBox()}</div>`
    : state.handoff && t !== 'reset' ? '<div class="notice">📹 SwingFrame で撮った動画をコーチに送るには、ログインしてください（初めての方は「新規登録」から）。ログインすると、そのまま送れます。</div>' : '';
  const forms = {
    login: `<form class="form" data-form="login">
        <label for="email">メールアドレス</label><input id="email" name="email" type="email" autocomplete="username" inputmode="email" value="${esc(local.get(LAST_EMAIL_KEY) || '')}" required>
        <label for="password">パスワード</label>
        <div class="pw"><input id="password" name="password" type="password" autocomplete="current-password" required>
          <button type="button" class="pw-toggle" data-action="toggle-password" aria-label="パスワードを表示">表示</button></div>
        <button class="btn-block btn-gold" type="submit">ログイン</button>
        <button type="button" class="link" data-action="auth-tab" data-tab="reset">パスワードをお忘れの方</button>
      </form>`,
    signup: `<form class="form" data-form="signup">
        <label for="name">お名前</label><input id="name" name="name" autocomplete="name" maxlength="50" required>
        <label for="email">メールアドレス</label><input id="email" name="email" type="email" autocomplete="email" inputmode="email" required>
        <label for="password">パスワード（8文字以上）</label>
        <div class="pw"><input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
          <button type="button" class="pw-toggle" data-action="toggle-password" aria-label="パスワードを表示">表示</button></div>
        <p class="small muted" style="margin:4px 0 0">登録すると、<a href="../legal/terms.html" target="_blank" rel="noopener">利用規約</a>と<a href="../legal/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a>に同意したものとみなします。</p>
        <button class="btn-block btn-gold" type="submit">登録する</button>
      </form>`,
    reset: `<form class="form" data-form="reset">
        <p class="muted">ご登録のメールアドレスに、パスワード再設定用のリンクをお送りします。</p>
        <label for="email">メールアドレス</label><input id="email" name="email" type="email" autocomplete="email" inputmode="email" required>
        <button class="btn-block btn-gold" type="submit">再設定メールを送る</button>
        <button type="button" class="link" data-action="auth-tab" data-tab="login">ログイン画面に戻る</button>
      </form>`,
  };
  const heading = { login: '会員ログイン', signup: '新規会員登録', reset: 'パスワードの再設定' }[t];
  return authShell(`
    ${t === 'reset' ? '' : `<a class="auth-shoot${t === 'signup' ? ' compact' : ''}" href="${SWINGFRAME_URL}"><span class="ico" aria-hidden="true">●</span>
      <span><b>スイングを撮影する</b><small>無料・登録不要。SwingFrame でスイングを撮って見返せます</small></span><i aria-hidden="true">›</i></a>
    <div class="seg" role="tablist">
      <button type="button" role="tab" aria-selected="${t === 'login'}" data-action="auth-tab" data-tab="login" class="${t === 'login' ? 'active' : ''}">ログイン</button>
      <button type="button" role="tab" aria-selected="${t === 'signup'}" data-action="auth-tab" data-tab="signup" class="${t === 'signup' ? 'active' : ''}">新規登録</button>
    </div>`}
    <h1>${heading}</h1>
    ${t === 'signup' ? signupIntro() : ''}
    ${notice}
    ${forms[t]}`);
}

function viewRecovery() {
  return authShell(`<h1>新しいパスワード</h1>
    <form class="form" data-form="new-password">
      <label for="password">新しいパスワード（8文字以上）</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
      <button class="btn-block btn-gold" type="submit">パスワードを変更する</button>
    </form>`);
}

// ---------- 画面：未契約（プラン選択） ----------

// 申込み（形1）：hacomono のプランの申込み画面を開く。押したことを記録し、スタッフが hacomono で確かめてからプランを有効にする
const planUrl = (id) => HACOMONO_PLAN_URLS?.[id] || BOOKING_URL;
// 申込み中の案内（プランを選ぶ画面の上）
const planAppBox = (a) => {
  if (a && !a.confirmed_at) {
    const pl = PLANS.find((x) => x.id === a.plan);
    return `<div class="card plan-app"><b>お申し込みの確認中です</b>
      <p class="small" style="margin:4px 0 0">${esc(pl?.name || a.plan)}（${fmtDate(a.applied_at)}に「hacomonoで手続きを済ませた」を押しました）。hacomono でのお支払いが確認でき次第、スタッフがご利用できる状態にします。<b>目安は${esc(ACTIVATION_ETA)}です。</b>使えるようになると、このアプリを開いたときに使い方ガイドが表示されます。</p>
      <p class="small muted" style="margin:4px 0 0">まだ手続きをしていない・間違えて押した場合は、取り消してください。</p>
      <button type="button" class="btn-sm btn-sub" data-action="plan-app-cancel">取り消す</button></div>`;
  }
  // hacomono を開いたあと：手続きを済ませたかを聞く
  const opened = state.profile && local.get(`atg-hc-opened:${state.profile.id}`);
  const op = opened && PLANS.find((x) => x.id === opened);
  if (!op || (a && a.confirmed_at)) return '';
  return `<div class="card plan-app"><b>hacomono でのお手続きは済みましたか？</b>
    <p class="small" style="margin:4px 0 0">${esc(op.name)}の申込み画面（hacomono）を開きました。契約とお支払いまで済んだら「済ませた」を押してください。スタッフが確認して、ご利用できる状態にします。</p>
    <div class="plan-ask"><button type="button" class="btn-sm btn-gold" data-action="plan-app-done" data-plan="${esc(op.id)}">済ませた</button><button type="button" class="btn-sm btn-sub" data-action="plan-app-not">まだ・やめた</button></div></div>`;
};

// プランの詳細（閉じるボタン・背景・Esc で閉じる）
function showPlanDetail(pl) {
  const d = pl.detail;
  const prev = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal plan-sheet" role="dialog" aria-modal="true" aria-labelledby="plan-sheet-title">
    <button type="button" class="sheet-close" data-sheet="close" aria-label="閉じる">×</button>
    <span class="eyebrow">${esc(pl.en)}</span>
    <h2 id="plan-sheet-title">${esc(pl.name)}</h2>
    <p class="lead">${esc(pl.lead)}</p>
    <dl class="spec">${pl.target ? `<div><dt>対象</dt><dd>${esc(pl.target)}</dd></div>` : ''}<div><dt>お支払い</dt><dd>${esc(pl.payment)}</dd></div><div><dt>料金</dt><dd>${esc(pl.price)}</dd></div></dl>
    ${d.forWho?.length ? `<h3>こんな方におすすめ</h3>
    <ul class="ps-check">${d.forWho.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    <h3>内容</h3>
    <div class="ps-contents">${d.contents.map(([t, x]) => `<div><b>${esc(t)}</b><p>${esc(x)}</p></div>`).join('')}</div>
    <h3>1か月の流れ</h3>
    <ol class="ps-flow">${d.flow.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>
    <h3>お支払い・ご契約について</h3>
    <ul class="ps-terms">${d.terms.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
    <p class="muted small">※ 料金・内容は変更になる場合があります。ご不明な点は LINE またはお電話（${esc(CONTACT.telDisplay)}・${esc(CONTACT.hours)}）でお気軽にご相談ください。</p>
    <div class="ps-apply"><button type="button" class="btn-block btn-gold" data-sheet-select="${esc(pl.id)}">このプランを選ぶ</button></div>
    <button type="button" class="btn-block btn-sub" data-sheet="close">閉じる</button>
  </div>`;
  const close = () => { document.removeEventListener('keydown', onKey, true); wrap.remove(); prev?.focus?.(); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') {
      const items = [...wrap.querySelectorAll('button, a[href]')];
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
    }
  };
  wrap.addEventListener('click', (e) => {
    const pick = e.target.closest('[data-sheet-select]');
    if (pick) {
      close(); openPlanApply(pick.dataset.sheetSelect);
      return;
    }
    if (e.target === wrap || e.target.closest('[data-sheet="close"]')) close();
  });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(wrap);
  wrap.querySelector('.sheet-close').focus();
}

// プランを選んだら、画面の中央に申し込みの画面を出す（うしろは少し暗く）
function openPlanApply(id) {
  const pl = PLANS.find((x) => x.id === id); if (!pl) return;
  const prev = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  const meet = pl.credits?.meeting ? `毎月${pl.credits.meeting}回` : 'オプション（1回6,000円）';
  const video = pl.credits?.video ? `毎月${pl.credits.video}回` : '—';
  wrap.innerHTML = `<div class="modal plan-apply-modal" role="dialog" aria-modal="true" aria-labelledby="pam-title">
    <span class="eyebrow">${esc(pl.en)}</span>
    <h2 id="pam-title">${esc(pl.name)}</h2>
    <div class="pam-price">${esc(pl.price)}</div>
    <dl class="spec"><div><dt>ミーティング</dt><dd>${meet}</dd></div><div><dt>動画の添削</dt><dd>${video}</dd></div><div><dt>お支払い</dt><dd>${esc(pl.payment)}</dd></div></dl>
    ${pl.checkout ? `<button class="btn-block plan-go" data-action="checkout" data-plan="${esc(pl.id)}">${esc(pl.name)}を申し込む</button>`
      : `<a class="btn btn-block plan-go" href="${esc(planUrl(pl.id))}" target="_blank" rel="noopener" data-plan-apply="${esc(pl.id)}">${esc(pl.name)}を申し込む</a>
    <p class="muted small" style="margin:8px 0 0">押すと hacomono（LINEの予約と同じ画面）が開きます。${HACOMONO_PLAN_URLS?.[pl.id] ? '' : `そこで「${esc(pl.name)}」を選んで、`}契約とお支払いをしてください。</p>`}
    <div class="plan-ask"><a class="btn btn-sm btn-line" href="${esc(CONTACT.lineUrl)}" target="_blank" rel="noopener">LINEで相談</a><a class="btn btn-sm btn-sub" href="tel:${esc(CONTACT.tel)}">電話で相談</a></div>
    <button type="button" class="btn-block btn-sub pam-cancel" data-pam="close">ほかのプランも見る</button>
  </div>`;
  const close = () => { document.removeEventListener('keydown', onKey, true); wrap.remove(); prev?.focus?.(); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') {
      const items = [...wrap.querySelectorAll('button, a[href]')];
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
    }
  };
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap || e.target.closest('[data-pam="close"]')) return close();
    // hacomono を開いたら閉じて、画面の上の「お手続きは済みましたか？」が見えるようにする
    if (e.target.closest('[data-plan-apply]')) { close(); setTimeout(() => window.scrollTo({ top: 0, behavior: 'smooth' }), 450); }
  });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(wrap);
  wrap.querySelector('.plan-go')?.focus();
}

// 利用期限が切れた会員への案内（プラン画面のいちばん上）
function expiredBox(p) {
  const pl = PLANS.find((x) => x.id === p.plan);
  const monthly = pl && !/一括/.test(pl.payment || '');
  return `<section class="card plan-expired">
    <b>ご利用期限（${esc(fmtDate(p.access_until))}）が過ぎています</b>
    <p class="small">いまは、動画の提出・オンラインミーティングの予約・ドリルなどが使えません。続けるときは、hacomono でお手続きをしてください。お手続きが確認でき次第、また使えるようになります（これまでの記録はそのまま残っています）。</p>
    ${pl ? `<a class="btn btn-block btn-gold" href="${esc(planUrl(pl.id))}" target="_blank" rel="noopener" data-plan-apply="${esc(pl.id)}">${esc(pl.name)}を続ける（hacomono）</a>` : ''}
    <p class="small muted" style="margin:8px 0 0">別のプランに変えるときは、下の「プランを選ぶ」から選んでください。</p>
    ${monthly ? '<p class="small muted" style="margin:6px 0 0">hacomono で月額のお支払いが続いているのにこの表示が出ている場合は、お手数ですがコンシェルジュサポートからご連絡ください。</p>' : ''}
    <div class="plan-ask"><a class="btn btn-sm btn-sub" href="#/history">これまでのレッスンを見る</a><a class="btn btn-sm btn-sub" href="#/concierge">コンシェルジュに連絡</a></div>
  </section>`;
}

function viewPlans() {
  const p = state.profile;
  const troubled = ['past_due', 'unpaid', 'incomplete', 'paused'].includes(p.subscription_status);
  // サイト上でカード決済できるプランがあるときだけ、Stripe・「アカウント」からの解約の案内を出す
  const anyCheckout = PLANS.some((pl) => !pl.hidden && pl.checkout);
  const plans = PLANS.filter((pl) => !pl.hidden);
  const meetTxt = (pl) => (pl.credits?.meeting ? `毎月${pl.credits.meeting}回` : 'オプション（1回6,000円）');
  const videoTxt = (pl) => (pl.credits?.video ? `毎月${pl.credits.video}回` : '—');
  // 月額のプラン（サブスク）と、期間を選んで一括で払うプラン（UCAN）を分けて、くらべ表とカードを並べる
  const subs = plans.filter((pl) => !/一括/.test(pl.payment));
  const lumps = plans.filter((pl) => /一括/.test(pl.payment));
  const shortName = (pl) => pl.name.replace('上達プログラム', '').replace('プラン', '');
  const cmpTable = (list) => `<div class="tbl-wrap"><table class="pc-tbl"><thead><tr><th></th>${list.map((pl) => `<th>${esc(shortName(pl))}</th>`).join('')}</tr></thead><tbody>
        <tr><th>料金</th>${list.map((pl) => `<td><b>${esc(pl.price.replace('（税込）', ''))}</b></td>`).join('')}</tr>
        <tr><th>動画の添削</th>${list.map((pl) => `<td>${videoTxt(pl)}</td>`).join('')}</tr>
        <tr><th>ミーティング</th>${list.map((pl) => `<td>${pl.credits?.meeting ? meetTxt(pl) : 'オプション'}</td>`).join('')}</tr>
      </tbody></table></div>`;
  // 申し込みの確認中は、プランの説明と一覧をたたむ（確認中の案内だけを目立たせる）
  const appPending = !!state.planApp?.applied_at && !state.planApp?.confirmed_at;
  return header('プランを選ぶ') + `<div class="content">
    <div class="hero"><span class="pill">${isExpired(p) ? 'WELCOME BACK' : 'WELCOME'}</span><h1>${esc(p.name || 'ようこそ')}さん</h1>
      <div class="muted">${isExpired(p) ? 'お手続きをすると、また動画の添削・オンラインミーティング・ドリルなどが使えるようになります。' : `${anyCheckout ? 'プランを選んで決済が完了すると' : 'お申し込みが完了すると'}、動画の添削・オンラインミーティング・ドリルなどが使えるようになります。`}</div></div>
    ${!troubled && isExpired(p) ? expiredBox(p) : ''}
    ${troubled ? '' : planAppBox(state.planApp)}
    ${troubled ? `<div class="notice">お支払いの確認ができていません（${esc(STATUS_LABEL[p.subscription_status]?.[0] ?? p.subscription_status)}）。
        カード情報を更新してください。<button class="btn-block" data-action="portal">お支払い情報を更新する</button></div>` : `
    ${appPending ? '<details class="plans-fold"><summary>プランの一覧を見る</summary>' : ''}
    <section class="card plans-flow"><h2>オンラインレッスンの流れ</h2>
      <ol class="pf-steps">
        <li><b>プランを選んで申し込む</b><span>このページでプランを選んで「申し込む」を押します。お支払いは hacomono（LINEの予約と同じ画面）で行います。</span></li>
        <li><b>ご利用開始のご連絡</b><span>お支払いを確認できたら、スタッフがアプリを使える状態にします（目安：${esc(ACTIVATION_ETA)}）。</span></li>
        <li><b>初回カウンセリング</b><span>Zoomで20分。担当のコーチが今の悩みと目標を聞いて、目標と上達の計画を決めます（月額のプランは無料）。</span></li>
        <li><b>毎月の動画の添削</b><span>スイング動画を送ると、コーチが線と声で解説します。ミーティングで進み具合を確かめ、計画に沿ってドリルが届きます。</span></li>
      </ol>
      <p class="small muted" style="margin:6px 0 0">ミーティングは毎時55分から20分（例：18:55〜19:15）。使わなかった回数は、翌々月末まで持ち越せます。</p>
    </section>
    <section class="card plans-compare"><h2>プランのくらべ</h2>
      ${subs.length ? `<h3 class="pc-h">サブスクシステム <small>月額制個別指導プログラム</small></h3>${cmpTable(subs)}` : ''}
      ${lumps.length ? `<h3 class="pc-h">UCANシステム <small>期間選択型上達プログラム・一括払い</small></h3>${cmpTable(lumps)}` : ''}
      <p class="small muted" style="margin:6px 0 0">月額のプランは、初回カウンセリングが無料です。追加は、ミーティング1回6,000円・動画の添削1回5,500円（どちらのシステムでも追加できます）。料金はすべて税込です。</p>
    </section>
    <h2 class="plans-h">プランを選ぶ</h2>
    <div class="plan-cards">
    ${[[subs, 'サブスクシステム（月額制）'], [lumps, 'UCANシステム（期間選択・一括払い）']].filter(([list]) => list.length).map(([list, title]) => `<h3 class="pc-group">${title}</h3>${list.map((pl) => `<div class="card plan${pl.recommended ? ' plan-rec' : ''}">
        <div class="between"><span class="eyebrow">${esc(pl.en)}</span>${pl.recommended ? '<span class="pill">おすすめ</span>' : ''}</div>
        <h3>${esc(pl.name)}</h3>
        <p class="lead">${esc(pl.lead)}</p>
        <dl class="spec">${pl.target ? `<div><dt>対象</dt><dd>${esc(pl.target)}</dd></div>` : ''}<div><dt>お支払い</dt><dd>${esc(pl.payment)}</dd></div></dl>
        <div class="price">${esc(pl.price)}</div>
        <ul>${pl.features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
        ${pl.detail ? `<button type="button" class="btn-block btn-sub plan-detail-btn" data-action="plan-detail" data-plan="${esc(pl.id)}">詳細を見る</button>` : ''}
        <button type="button" class="btn-block btn-gold plan-pick-btn" data-action="plan-select" data-plan="${esc(pl.id)}">このプランを選ぶ</button>
      </div>`).join('')}`).join('')}
    </div>
    ${appPending ? '</details>' : ''}
    <div class="plan-ask plan-ask-page"><span class="small muted">決める前に相談したい方</span><a class="btn btn-sm btn-line" href="${esc(CONTACT.lineUrl)}" target="_blank" rel="noopener">LINEで相談</a><a class="btn btn-sm btn-sub" href="tel:${esc(CONTACT.tel)}">電話で相談</a></div>
`}
    ${anyCheckout ? '<p class="muted small">カード決済は Stripe の安全な決済ページで行います。解約・プラン変更はいつでも「アカウント」から行えます。</p>'
      : `<p class="muted small">わからないことは、LINEまたはお電話（${esc(CONTACT.telDisplay)}・${esc(CONTACT.hours)}）でご相談ください。ご契約後の変更・解約は、コンシェルジュサポート（アプリ内の連絡）またはお電話で承ります。</p>`}
  </div>` + guestNav('plans');
}

// ---------- 画面：会員 ----------

// 何もないときの表示：アイコン＋説明＋次にやることのボタン
const emptyBox = (ic, text, href = '', btn = '') => `<div class="empty empty-ill"><span class="em-ic" aria-hidden="true">${ic}</span><p>${text}</p>${href ? `<a class="btn btn-sm btn-sub" href="${href}">${btn} ›</a>` : ''}</div>`;

// ホームをはじめて開いた日だけ「ようこそ」、次の日からは「おかえりなさい」（端末に覚えられないときは「おかえりなさい」）
function firstHomeVisit(id) {
  const key = `atg-first-home:${id}`;
  const day = local.get(key);
  if (!day) { local.set(key, today()); return local.get(key) === today(); }
  return day === today();
}
// はじめの一歩：入会したばかりの人向けのチェックリスト（全部終わるか、閉じると出なくなる）
// 練習は「レッスンの練習チェック」「ドリルの練習の記録」「今月の課題のチェック」のどれかをしたら完了
// 一度でも中の項目を開いた人は、ホームのいつもの位置（下のほう）に戻す。端末に覚えられないときは上に出したまま
const FS_SEEN_KEY = 'atg-firststeps-seen';
const firstStepsSeen = () => local.get(FS_SEEN_KEY) === '1';
// 初回カウンセリングの予約画面をアプリから開いたか（hacomono での予約はアプリからは分からないため、開いたことで代わりにする）
const firstBookOpened = () => !!state.profile && local.get(`atg-first-book:${state.profile.id}`) === '1';
function firstSteps({ firstMeetDone, subCount, latest, readCount, practiced }) {
  if (local.get('atg-firststeps-hide')) return '';
  const p = state.profile;
  // 初回の流れ：まず動画を1本送る → その動画をもとに初回カウンセリング
  const steps = [
    ['使い方ガイドを見る', true, '#/guide'],
    ['Myクラブを登録する', !!(p.clubs || []).length, '#/account/clubs'],
    ['1本目の動画を撮って送る', subCount > 0, '#/submit'],
    ['初回カウンセリングを予約する', !!firstMeetDone, MEETING_URL],
    ['届いたレッスンを見る', readCount > 0 || !!latest?.read_at, latest ? `#/lesson/${latest.id}` : ''],
    ['練習をチェックする', practiced, latest?.practice ? `#/lesson/${latest.id}` : '#/drills'],
    ['ホーム画面に追加する', isStandalone() || !!local.get('atg-install-dismissed'), '#/install'],
  ];
  const done = steps.filter((x) => x[1]).length;
  if (done === steps.length) return '';
  const nextI = steps.findIndex((x) => !x[1]);
  return `<section class="card first-steps">
    <button type="button" class="fs-close" data-action="hide-firststeps" aria-label="はじめの一歩を閉じる">×</button>
    <div class="eyebrow">First Steps</div>
    <h2>はじめの一歩 <small>${done}/${steps.length}</small></h2>
    <div class="pbar-wrap"><div class="pbar" role="progressbar" aria-valuemin="0" aria-valuemax="${steps.length}" aria-valuenow="${done}" aria-label="はじめの一歩の進み具合"><i style="width:${Math.round(done / steps.length * 100)}%"></i></div></div>
    <ol class="fs-list">${steps.map(([label, ok, href], i) => {
      const inner = `<span class="fs-n">${ok ? '✓' : i + 1}</span><span class="fs-t">${label}</span>${i === nextI ? '<span class="fs-go">次はこれ ›</span>' : ''}`;
      const cls = ok ? 'done' : i === nextI ? 'next' : '';
      const ext = /^https?:/.test(href);
      return `<li class="${cls}">${href && !ok ? `<a href="${esc(href)}"${ext ? ' target="_blank" rel="noopener" data-first-book' : ''}>${inner}</a>` : `<span class="fs-row">${inner}</span>`}</li>`;
    }).join('')}</ol>
  </section>`;
}

// ホームの一番上に出す「次にやること」（そのときいちばん大事なことを1つだけ）
function nextAction({ latest, rmNow, practicedToday, cr, pending, tasks, done, nextMeet, firstMeetDone = true, subCount = 1 }) {
  const p = state.profile;
  const meetAt = nextMeet?.scheduled_at || p.next_meeting_at;
  const meetSoon = meetAt && new Date(meetAt).getTime() > Date.now() - 2 * 3600000 && new Date(meetAt).getTime() < Date.now() + 36 * 3600000;
  // 事前アンケートがまだ（アンケートの仕組みがあるときだけ）
  const preTodo = nextMeet && 'pre_at' in nextMeet && !nextMeet.pre_at;
  const left = cr ? cr.video.length : 0;
  const soon = cr ? cr.live.filter((c) => c.expires_on <= isoDaysFrom(7).slice(0, 10)) : []; // 期限の1週間前から知らせる
  const card = (icon, title, sub, href, btn, cat = 'home', ext = false) => {
    const body = `<span class="na-ico" aria-hidden="true">${icon}</span>
      <span class="na-body"><span class="na-eyebrow">次にやること</span><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</span>`;
    return href ? `<a class="next-action cat-${cat}" href="${esc(href)}"${ext ? ' target="_blank" rel="noopener"' : ''}>${body}<span class="na-btn">${btn} <i aria-hidden="true">›</i></span></a>`
      : `<div class="next-action cat-${cat}">${body}</div>`;
  };
  // ミーティングの5分前から終わるまでは、何よりも先に「ミーティングに参加する」を大きく出す
  if (nextMeet && meetingLive(nextMeet)) return joinNow(nextMeet);
  if (state.handoff) return card('📹', 'SwingFrame で撮った動画を送りましょう', 'このままコーチに送れます', '#/submit/swingframe', '送る', 'video');
  // 初回カウンセリングがまだ：まず1本目の動画を送ってもらい、その動画をもとにカウンセリングする
  if (!firstMeetDone && !subCount) return card('📹', 'まずは1本目の動画を送りましょう', '送っていただいた動画をもとに、初回カウンセリングで目標とロードマップを決めます', '#/submit', '撮影・提出へ', 'video');
  if (!firstMeetDone) return card('🗓', '初回カウンセリングを予約しましょう', '送っていただいた動画をもとに、Zoomで担当のコーチと目標とロードマップを決めます', MEETING_URL, '予約する', 'meeting', true).replace('<a class="next-action', '<a data-first-book class="next-action');
  // 初回の決まり（原則、動画が先）：予約はあるのに動画がまだ1本もない → 初回までに1本送ってもらう（間に合わなくても初回は行う）
  if (nextMeet && !subCount) return card('📹', `初回までに動画を1本送りましょう`, `${esc(fmtShort(nextMeet.scheduled_at))} の初回カウンセリングの前に送っていただくと、スイングを見たうえでお話しできます。間に合わなくても大丈夫です（初回で撮り方をお伝えします）`, '#/submit', '撮影・提出へ', 'video');
  if (latest && !latest.read_at) return card('✉', '新しいレッスンが届いています', `「${esc(latest.title)}」`, `#/lesson/${latest.id}`, '見る', 'lesson');
  if (rmNow && !rmNow.seen_at) return card('🎯', '今月のドリルが公開されました', esc(rmNow.theme || rmNow.drills?.title || ''), '#/drills', '見る', 'drill');
  if (meetSoon) return preTodo
    ? card('📝', `ミーティングは ${esc(fmtShort(meetAt))} からです`, '事前アンケート（3分）に答えておくと、ミーティングがスムーズです。「ミーティングに参加する」ボタンは、開始の5分前に出ます', `#/meeting-pre/${nextMeet.id}`, '答える', 'meeting')
    : card('◷', `ミーティングは ${esc(fmtShort(meetAt))} からです`, '「ミーティングに参加する」ボタンは、開始の5分前にここに出ます。聞きたいことをメモしておくとスムーズです', '', '', 'meeting');
  // 先月までに期限が切れた回数（ホームに1回だけ知らせる）。F2
  const gone = (cr?.expired || []);
  const goneKey = `atg-expired-seen:${p.id}:${monthKey()}`;
  if (gone.length && !local.get(goneKey)) {
    const last = gone.reduce((a, c) => (c.expires_on > a ? c.expires_on : a), '');
    // 「見た」の印は、画面に4秒出たあとに付ける（描き直しが重なって、見る前に消えないように。⑩）
    return card('⌛', `${esc(fmtMD(last))}で期限が切れた回数が${gone.length}回ありました`, '回数は、付与された月の翌々月末まで使えます。期限が近い回数は、ホームでお知らせします', '#/submit', '撮影・提出へ', 'video')
      .replace('class="next-action', `data-seen-key="${esc(goneKey)}" class="next-action`);
  }
  if (soon.length) {
    // 何の回数か（動画・ミーティング）を分けて伝える。動画が残っていれば撮影へ、ミーティングだけなら予約の画面へ
    const sv = soon.filter((c) => c.kind === 'video'); const sm = soon.filter((c) => c.kind === 'meeting');
    const kinds = [sv.length && `動画を送れる回数 ${sv.length}回`, sm.length && `ミーティングの回数 ${sm.length}回`].filter(Boolean).join('・');
    return sv.length
      ? card('⏳', `期限が近い回数があります（${kinds}）`, `${expiryText(soon)}。期限を過ぎると使えなくなります`, SWINGFRAME_URL, '撮影する', 'video')
      : card('⏳', `期限が近い回数があります（${kinds}）`, `${expiryText(soon)}。期限を過ぎると使えなくなります`, MEETING_URL, 'ミーティングを予約する', 'meeting', true);
  }
  if (preTodo && new Date(nextMeet.scheduled_at).getTime() - Date.now() < 8 * DAY) return card('📝', `${esc(meetRange(nextMeet))} のミーティングの事前アンケート`, '3分ほどで終わります。前日までにお答えください', `#/meeting-pre/${nextMeet.id}`, '答える', 'meeting');
  if (cr && left > 0 && !pending.length) return card('●', `動画をあと ${left} 回 送れます`, rmNow ? 'ドリルに取り組んだスイングを撮って、コーチに見てもらいましょう' : '撮影して、そのままコーチに送れます', SWINGFRAME_URL, '撮影する', 'video');
  if (rmNow && !practicedToday) return card('✓', '今日の練習を記録しましょう', `今月のドリル：${esc(rmNow.drills?.title || rmNow.theme || '')}`, '#/drills', '記録する', 'drill').replace('<a class="next-action', '<a data-action="go-shot" class="next-action');
  if (tasks.length && done < tasks.length) return card('☐', `コーチからの課題があと ${tasks.length - done} 件あります`, '下の「今月の練習」で、終わったらタップしてチェック', '', '', 'lesson');
  return card('⛳', 'ラウンドしたらスコアを記録しましょう', 'ベスト・平均が自動で計算されます', '#/scores', '記録する', 'score');
}

// 会員の次のミーティング（会員に見せる列だけを読む。スタッフ用のメモは読まない）
// 事前アンケートの列がまだないデータベースでは、参加リンクだけで読み直す
const NEXT_MEET_COLS = 'id, scheduled_at, duration_min, status, join_url, join_info';
async function loadNextMeeting(memberId) {
  const q = (cols) => sb.from('meetings').select(cols).eq('member_id', memberId).eq('status', 'scheduled')
    .gte('scheduled_at', new Date(Date.now() - 2 * 3600000).toISOString()).order('scheduled_at').limit(1)
    .then((r) => (r.error ? undefined : r.data?.[0] || null), () => undefined);
  let m = await q(`${NEXT_MEET_COLS}, pre_at`);
  if (m === undefined) m = await q(NEXT_MEET_COLS);
  // 終わったミーティング（終了時刻を過ぎたもの）は「次のミーティング」にしない
  if (m && Date.now() > meetEnd(m) + 30 * 60000) m = null;
  return m ?? null;
}
// ミーティングの5分前・終わった時刻になったら、ホームを開いたままでも「ミーティングに参加する」を出し入れする
let joinTimer;
function scheduleJoinRefresh(m) {
  clearTimeout(joinTimer);
  if (!m) return;
  const start = new Date(m.scheduled_at).getTime() - JOIN_BEFORE_MIN * 60000;
  const next = [start, meetEnd(m) + 1000].find((t) => t > Date.now());
  if (!next || next - Date.now() > 3 * 3600000) return;
  joinTimer = setTimeout(() => {
    if (location.hash !== '#/home' && location.hash !== '') return;
    // 入力中のメモなどを消さないように、入力中は書きかえない（ボタンだけ差し込む）
    const el = document.activeElement;
    if (el && /^(TEXTAREA|INPUT|SELECT)$/.test(el.tagName) && el.value) {
      const na = document.querySelector('.hero-home .next-action');
      if (na && meetingLive(m)) na.outerHTML = joinNow(m);
      return;
    }
    render();
  }, next - Date.now());
}

async function viewMemberHome() {
  const p = state.profile;
  const since = monthStart();
  const headCount = (q) => q.then((r) => r.count || 0, () => 0);
  // 互いに関係のないデータは、まとめて同時に取りに行く（順番待ちを減らして表示を速くする）
  let [tasks, lessons, subs, monthSubs, monthLessons, roadmap,
    rounds, myMeetings, subCount, readCount, checkedLessons, myPractice,
    celes, , creditRows, asks, lastMemo, nextMeet, meetCount, swingRows] = await Promise.all([
    must(sb.from('tasks').select('*').eq('member_id', p.id).order('sort_order').order('created_at')),
    must(sb.from('lessons').select('id, lesson_date, title, point, practice, practice_done, read_at').eq('member_id', p.id).order('lesson_date', { ascending: false }).order('created_at', { ascending: false }).limit(1)),
    must(sb.from('submissions').select('id, created_at, club, status').eq('member_id', p.id).eq('status', 'pending').order('created_at', { ascending: false })),
    must(sb.from('submissions').select('*').eq('member_id', p.id).gte('created_at', since)),
    must(sb.from('lessons').select('id').eq('member_id', p.id).gte('created_at', since)),
    must(sb.from('roadmap_items').select('id, publish_on, theme, published_at, hidden, seen_at, drills(title)').eq('member_id', p.id).order('publish_on')),
    must(sb.from('rounds').select('played_on, score, holes').eq('member_id', p.id)),
    sb.from('meetings').select('scheduled_at, summary').eq('member_id', p.id).eq('status', 'done').neq('summary', '').order('scheduled_at', { ascending: false }).limit(1)
      .then((r) => r.data || [], () => []),
    sb.from('submissions').select('id', { count: 'exact', head: true }).eq('member_id', p.id).then((r) => r.count || 0, () => 0),
    headCount(sb.from('lessons').select('id', { count: 'exact', head: true }).eq('member_id', p.id).not('read_at', 'is', null)),
    headCount(sb.from('lessons').select('id', { count: 'exact', head: true }).eq('member_id', p.id).neq('practice_done', '{}')),
    // 練習した日（今月のドリルの日数と、はじめの一歩の判定の両方に使う）
    sb.from('roadmap_practice').select('item_id, practiced_on').eq('member_id', p.id).then((r) => r.data || [], () => []),
    sb.from('celebrations').select('*').eq('member_id', p.id).order('created_at', { ascending: false }).limit(20).then((r) => r.data || [], () => []),
    loadWordDays(),
    planCredits(p.plan) ? loadCredits(p.id, { self: true }) : Promise.resolve(null),
    loadAsks(p),
    // 自分のメモのいちばん新しい1件（ホームのメモ欄。データベースの設定前は欄ごと出さない）
    sb.from('member_memos').select('id, body, created_at').eq('member_id', p.id).order('created_at', { ascending: false }).limit(1)
      .then((r) => (r.error ? null : r.data?.[0] || false), () => null),
    // 次のミーティングの参加リンク・案内（データベースの設定前は出さない）
    loadNextMeeting(p.id),
    // ミーティングの記録があるか（予定・済み）。初回カウンセリングの案内に使う
    headCount(sb.from('meetings').select('id', { count: 'exact', head: true }).eq('member_id', p.id).in('status', ['scheduled', 'done'])),
    // スイング採点（最新と前回。データベースの設定前は出さない）
    loadSwingScores(p.id, 2),
  ]);
  // 初回カウンセリング：記録がある、またはアプリから予約画面を開いたことがあれば「予約した」とみなす
  const firstMeetDone = meetCount > 0 || firstBookOpened();
  const practiceLogs = myPractice.length;
  const lastMeeting = myMeetings[0];
  const newCeles = celes.filter((c) => !c.seen_at);
  // 「回数外」（コーチ側で戻した動画）は本数に数えない
  const exemptN = monthSubs.filter((x) => x.quota_exempt).length;
  monthSubs = monthSubs.filter((x) => !x.quota_exempt);
  const st = scoreStats(rounds, p);
  const rmOpened = roadmap.filter(rmOpen);
  const rmNow = rmOpened[rmOpened.length - 1];
  const rmPractice = rmNow ? myPractice.filter((x) => x.item_id === rmNow.id) : [];
  const rmDays = rmPractice.length;
  const practicedToday = rmPractice.some((x) => x.practiced_on === today());
  const pop = !!state.practicePop; state.practicePop = false;
  const latest = lessons[0];
  // スタッフが入れた課題は、入れてから1か月（30日）だけホームに出す
  tasks = tasks.filter((t) => !t.created_at || daysAgo(t.created_at) < TASK_DAYS);
  const done = tasks.filter((t) => t.done).length;
  const plan = planOf(p.plan);
  const cr = planCredits(p.plan) ? creditSummary(creditRows) : null;
  // ミーティングが回数に含まれないプラン（12か月上達プログラム）：ミーティングはオプション
  const optMeeting = planCredits(p.plan)?.meeting === 0;
  const hasNext = p.next_meeting_at && new Date(p.next_meeting_at).getTime() > Date.now() - 2 * 3600000;
  scheduleJoinRefresh(nextMeet);
  // はじめの一歩：まだ一度も開いていない人には、スマホでも見えるようにホームの上のほうに出す
  const fsHtml = firstSteps({ firstMeetDone, subCount, latest, readCount, practiced: checkedLessons > 0 || practiceLogs > 0 || done > 0 || !!(latest?.practice_done || []).length });
  const fsTop = fsHtml && !firstStepsSeen();
  // ホーム：ようこそ（次にやること）→ 今月の練習 → 今月のサポート → アカウント
  // メモ・今日のゴルフ用語・スコア・はじめての方へ・最新のレッスンは、メニューと各ページへ（ホームを短く）
  return header('ホーム') + `<div class="content home-v2">
    <div class="blk" style="--o:1">
    <div class="hero hero-home">
      <div class="hh-top">${plan ? `<span class="pill">${esc(plan.name)}</span>` : ''}<a class="hh-badge" href="#/badges">🏅 バッジ</a>${celes.length ? `<a class="hh-badge" href="#/celebrations">🏆 お祝い ${celes.length}</a>` : ''}${(() => { const d = new Date(); return `<time class="hh-date" datetime="${today()}">${d.getMonth() + 1}/${d.getDate()}<small>（${WEEK[d.getDay()]}）</small></time>`; })()}</div>
      <h1>${esc(p.name)}さん、${firstHomeVisit(p.id) ? 'ようこそ。' : 'おかえりなさい。'}</h1>
      ${(() => {
        const dS = currentStreak(myPractice.map((x) => x.practiced_on)); const wS = currentStreak(state.wordDays || []);
        return dS || wS ? `<a class="hh-streak" href="#/badges">${dS ? `<span>🔥 練習 <b>${dS}</b>日連続</span>` : ''}${wS ? `<span>📖 用語 <b>${wS}</b>日連続</span>` : ''}</a>` : '';
      })()}
      <div class="hh-goal"><span>目標</span><b>${esc(p.goal || '未設定')}</b>${themeOfMonth(p, rmNow) ? `<small>今月のテーマ：${esc(themeOfMonth(p, rmNow))}</small>` : ''}</div>
      ${nextAction({ latest, rmNow, practicedToday, cr, pending: subs, tasks, done, nextMeet, firstMeetDone, subCount })}
    </div>
    ${swingHomeCard(swingRows)}
    </div>
    ${subs.length ? `<div class="notice">確認待ちの動画が ${subs.length} 件あります。コーチからのレッスンをお待ちください。
        <a href="#/submission/${subs[0].id}">間違えて送った場合はこちら</a></div>` : ''}
    ${fsTop ? `<div class="blk fs-top" style="--o:2">${fsHtml}</div>` : ''}
    ${newCeles.length ? `<div class="blk cele-new" style="--o:2">
      <div class="confetti" aria-hidden="true">${'<i></i>'.repeat(14)}</div>
      ${celeCard(newCeles[0], true)}
      ${newCeles.length > 1 ? `<p class="small center" style="margin:6px 0 0">ほかにも ${newCeles.length - 1} 件のお祝いが届いています</p>` : ''}
      <div class="cele-actions"><button type="button" class="btn btn-cat cat-celebrate" data-action="celebrate-thanks">ありがとう！</button>
        <a class="btn btn-sub" href="#/celebrations">お祝いをすべて見る</a></div>
    </div>` : ''}
    ${(() => { const h = askCards(asks); return h.trim() ? `<div class="blk" style="--o:2">${h}</div>` : ''; })()}
    <div class="blk" style="--o:3">
    ${(() => {
      // 今月の練習：今月のドリル・最新のレッスンの「次回までの練習」・コーチが追加した課題を1か所に
      const lp = latest ? practiceLines(latest.practice) : [];
      const lpDone = latest ? (latest.practice_done || []).filter((i) => i < lp.length).length : 0;
      const total = lp.length + tasks.length, fin = lpDone + done;
      const any = rmNow || lp.length || tasks.length;
      return `<div class="section-title cat-drill"><div><div class="eyebrow">Practice</div><h2>${icon('pen')}今月の練習</h2></div>${total ? `<span class="muted">${fin}/${total}</span>` : ''}</div>
      ${rmNow ? `<a class="mp-drill" href="#/drills"><span class="mp-ic" aria-hidden="true">🎯</span><span><small>今月のドリル${rmNow.seen_at ? '' : ' <span class="new-badge">NEW</span>'}</small><b>${esc(rmNow.drills?.title || rmNow.theme || 'ドリル')}</b></span><em>${rmDays ? `今月 ${rmDays}日` : 'まだ0日'}</em><i aria-hidden="true">›</i></a>
        ${practicedToday ? `<div class="rm-practice">
          <span class="rmp-done${pop ? ' pop' : ''}">✓ 今日は練習済み${rmDays ? `<small>今月 ${rmDays}日目</small>` : ''}</span><button type="button" class="rmp-undo" data-action="rm-practice" data-item="${rmNow.id}" data-day="${today()}" data-on="0">取り消す</button>
          <button type="button" class="rmp-cal" data-action="practice-cal">📅 詳細</button>
        </div>` : ''}
        ${practicedToday ? '' : `${shotPad(rmNow.id, today(), rmDays)}<button type="button" class="rmp-cal-link" data-action="practice-cal">📅 練習した日のカレンダー</button>`}` : ''}
      ${lp.length ? `<div class="mp-group"><p class="mp-h">レッスン「${esc(latest.title)}」の練習 <a href="#/lesson/${latest.id}">レッスンを見る ›</a></p>${drillList(latest.practice, latest.practice_done || [], latest.id)}</div>` : ''}
      ${tasks.length ? `<div class="mp-group"><p class="mp-h">コーチからの課題</p>${tasks.map((t) => `<button type="button" class="task${t.done ? ' done' : ''}" data-action="toggle-task" data-id="${t.id}" data-done="${t.done}" aria-pressed="${t.done}">
        <span class="check">${t.done ? '✓' : ''}</span><span><b>${esc(t.title)}</b><div class="muted">${esc(t.detail)}</div></span></button>`).join('')}</div>` : ''}
      ${any ? '' : emptyBox('📝', 'ドリルやレッスンの練習が届くと、ここにまとめて表示されます。<br>終わったらタップしてチェックできます。')}`;
    })()}
    </div>
    <div class="blk" style="--o:4">
    <div class="section-title cat-meeting"><div><div class="eyebrow">This Month</div><h2>${icon('calendar')}今月のサポート</h2></div></div>
    <div class="card cat-meeting card-cat">
      <div class="support">
        ${cr ? `<div><span class="label">動画（残り）</span><b>${cr.video.length}<small>回</small></b></div>
        ${optMeeting ? '' : `<div><span class="label">ミーティング（残り）</span><b>${cr.meeting.length}<small>回</small></b>${cr.meeting.some((c) => c.source === 'first_free') ? '<small class="cr-note">うち1回は初回カウンセリング（無料）</small>' : ''}</div>`}`
          : `<div><span class="label">動画提出</span><b>${monthSubs.length}<small>本</small></b></div>
        <div><span class="label">解説動画</span><b>${monthLessons.length}<small>本</small></b></div>`}
        ${optMeeting && !hasNext ? '<div class="sup-opt"><span class="label">オンラインミーティング</span><b class="none">オプション（1回6,000円）</b></div>'
          : `<div><span class="label">次回のミーティング</span>${hasNext ? meetingWhen(p.next_meeting_at) : '<b class="none">未定</b>'}</div>`}
      </div>
      ${nextMeet && (nextMeet.join_url || nextMeet.join_info || 'pre_at' in nextMeet) ? joinBox(nextMeet) : ''}
      ${lastMeeting ? `<details class="last-meeting"><summary>前回のミーティング（${fmtShort(lastMeeting.scheduled_at)}）のまとめ</summary><p class="pre">${esc(lastMeeting.summary)}</p>
        <a class="lm-all" href="#/meetings">これまでのミーティングのまとめを見る ›</a></details>` : ''}
      ${optMeeting && !hasNext ? '<p class="small sup-opt-note">12か月上達プログラムのオンラインミーティングは、オプション（1回6,000円・Zoomで20分）です。初回カウンセリングは無料です。</p>' : ''}
      <div class="meeting-book">${bookBtn()}</div>
      <a class="cc-entry" href="#/concierge"><span class="cc-ic">${icon('chat')}</span><span class="grow"><b>コンシェルジュサポート</b><small>アプリ・お支払い・ご契約のご質問</small></span>${state.ccUnread ? `<em class="mt-badge">${state.ccUnread}</em>` : ''}<i aria-hidden="true">›</i></a>
      <details class="support-more"><summary>回数・有効期限・予約のしかた</summary>
        ${cr && cr.live.length ? `<p class="small credit-exp">有効期限：${expiryText(cr.live)}（期限が近いものから使われます）</p>` : ''}
        ${exemptN ? `<p class="small quota-free-note">回数外の動画 ${exemptN}本（コーチ側で戻した分）は数えていません。</p>` : ''}
        ${plan?.credits ? `<p class="muted small">毎月1日に、動画${plan.credits.video}回${plan.credits.meeting ? `・オンラインミーティング${plan.credits.meeting}回` : ''}の回数が付与されます。使わなかった分は翌々月まで持ち越せます（付与された月の翌々月末まで有効）${p.plan === 'YOUCAN' ? '。12か月目の分は14か月目の月末まで使えます' : ''}。</p>` : ''}
        <p class="muted small">ミーティングのご予約は、上の「ミーティングを予約する」から（LINEの予約と同じhacomonoの画面です）。オンラインミーティングはZoomで20分、毎時55分に始まります（例：18:55〜19:15）。終わりの時刻もご確認ください。日時が決まると「次回のミーティング」に表示されます。</p>
        <p class="muted small">回数を使い切ったときは追加できます（ミーティング1回6,000円・動画添削1回5,500円）。ご希望は<a href="#/concierge">コンシェルジュサポート</a>へ。</p>
        <p class="small">${zoomHelpLink()}</p>
      </details>
    </div>
    </div>
    <div class="blk" style="--o:5">
    ${!isStandalone() && !local.get('atg-install-dismissed') ? `<div class="install-banner">
        <div><b>ホーム画面に追加しませんか？</b><span>アプリのようにワンタップで開けます</span></div>
        <a class="btn btn-sm btn-gold" href="#/install">やり方</a>
        <button type="button" class="install-close" data-action="dismiss-install" aria-label="閉じる">×</button></div>` : ''}
    <a class="card home-account" href="#/account">
      <span class="ha-ic" aria-hidden="true">${icon('user')}</span>
      <span class="ha-body"><small>アカウント</small><b>${esc(p.name || '')}さん</b>
        <span class="ha-meta">${esc(planLabel(p.plan) || 'プラン未設定')}　${memberPill(p)}${p.cancel_at ? `　利用期限 ${fmtDate(p.cancel_at)}` : p.current_period_end ? `　次回更新 ${fmtDate(p.current_period_end)}` : p.access_until ? `　利用期限 ${fmtDate(p.access_until)}` : ''}</span>
        <span class="ha-sub">お名前・ご契約・Myクラブ・お知らせメール・文字の大きさ</span></span>
      <i aria-hidden="true">›</i></a>
    </div>
  </div>` + memberNav('home');
}

// ドリルの「今日練習した」：ボールを下に引っ張って離すと、炎をまとって飛んでいき、記録される
//   引っ張るほど炎が大きくなる。少ししか引っ張らずに離すと元に戻る（記録しない）
//   引っ張る操作が苦手な人のために「タップで記録」も置く
const SHOT_MAX = 74, SHOT_TH = 38;
const SHOT_FIRE = '<svg class="shot-fire" width="140" height="240" viewBox="0 0 140 240" aria-hidden="true"><defs><linearGradient id="shot-gr" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff6c8"/><stop offset="0.18" stop-color="#ffc23a"/><stop offset="0.45" stop-color="#ff7417"/><stop offset="0.75" stop-color="#c8321a" stop-opacity="0.6"/><stop offset="1" stop-color="#5a1208" stop-opacity="0"/></linearGradient><filter id="shot-wisp" x="-40%" y="-20%" width="180%" height="140%"><feTurbulence type="fractalNoise" baseFrequency="0.07 0.018" numOctaves="2" seed="1" result="n"><animate attributeName="seed" values="1;2;3;4;5;6" dur="0.6s" repeatCount="indefinite"/></feTurbulence><feDisplacementMap in="SourceGraphic" in2="n" scale="22" xChannelSelector="R" yChannelSelector="G" result="d"/><feGaussianBlur in="d" stdDeviation="1.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="d"/></feMerge></filter><filter id="shot-glow" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="4"/></filter></defs><g filter="url(#shot-wisp)" fill="url(#shot-gr)"><path d="M44.0,29.3 C38.0,77.3 37.0,113.3 39.0,149.3 C41.0,113.3 54.0,77.3 54.0,29.3 Z"/><path d="M47.0,31.0 C41.6,97.0 47.2,146.5 50.0,196.0 C52.8,146.5 64.0,97.0 61.0,31.0 Z"/><path d="M55.0,32.0 C53.2,88.0 64.6,130.0 67.0,172.0 C69.4,130.0 72.4,88.0 67.0,32.0 Z"/><path d="M60.0,32.4 C54.6,106.4 62.8,161.9 66.0,217.4 C69.2,161.9 80.2,106.4 76.0,32.4 Z"/><path d="M69.0,32.3 C67.8,92.3 80.6,137.3 83.0,182.3 C85.4,137.3 87.0,92.3 81.0,32.3 Z"/><path d="M75.0,31.7 C71.7,99.7 82.2,150.7 85.0,201.7 C87.8,150.7 94.1,99.7 89.0,31.7 Z"/><path d="M83.0,30.5 C83.6,80.5 98.0,118.0 100.0,155.5 C102.0,118.0 99.6,80.5 93.0,30.5 Z"/><path d="M88.0,28.0 C83.8,66.0 84.4,94.5 86.0,123.0 C87.6,94.5 96.6,66.0 96.0,28.0 Z"/><path d="M43.0,28.0 C41.8,64.0 49.4,91.0 51.0,118.0 C52.6,91.0 54.6,64.0 51.0,28.0 Z"/></g><circle cx="70" cy="32" r="24" fill="none" stroke="#ff8a1e" stroke-width="6" filter="url(#shot-glow)"/><circle cx="70" cy="32" r="23" fill="none" stroke="#ffd36a" stroke-width="2" opacity="0.9" filter="url(#shot-wisp)"/></svg>';
function shotPad(item, day, n = null) {
  const guide = !local.get('atg-guide-shot');
  return `<div class="shot${guide ? ' guide' : ''}" data-item="${esc(item)}" data-day="${esc(day)}" style="--p:0;--dy:0">
    <div class="shot-scene" aria-hidden="true">
      <span class="shot-light l"></span><span class="shot-light r"></span>
      <svg class="shot-target" width="160" height="70" viewBox="0 0 160 70"><ellipse cx="80" cy="52" rx="74" ry="14" fill="#1d4a31"/><ellipse cx="80" cy="52" rx="50" ry="9.5" fill="#24583a"/><ellipse cx="80" cy="52" rx="26" ry="5" fill="#2d6a45"/><line x1="80" y1="52" x2="80" y2="10" stroke="#f3ead2" stroke-width="1.6"/><path d="M80 10 L100 16 L80 22 Z" fill="#d9b56a"/><text x="146" y="40" fill="#9fb8a6" font-size="10" text-anchor="end" font-family="sans-serif">100Y</text></svg>
      <span class="shot-turf"></span>
    </div>
    <div class="shot-dark" aria-hidden="true"></div>
    <div class="shot-top"><span class="shot-chip">⛳ 今日の1球</span>${n != null ? `<span class="shot-count">今月 <b>${n}</b> 日練習</span>` : ''}</div>
    <div class="shot-stage">
      <div class="shot-gauge" aria-hidden="true"><span>POWER</span><i></i></div>
      <div class="shot-trail" aria-hidden="true"></div><div class="shot-burst" aria-hidden="true"></div>
      <div class="shot-tee" aria-hidden="true"></div><div class="shot-arrow" aria-hidden="true"><svg width="56" height="66" viewBox="0 0 44 52"><path class="a1" d="M8 8 L22 21 L36 8"/><path class="a2" d="M8 26 L22 39 L36 26"/></svg></div>
      ${guide ? '<div class="shot-hand" aria-hidden="true">👆<small>下に引っ張る</small></div>' : ''}
      <div class="shot-mover">${SHOT_FIRE}<div class="shot-embers" aria-hidden="true"><i style="--x:2px;--y:30px;--dx:-14.4px;--d:0.60s;--dl:0.00s"></i><i style="--x:32px;--y:36px;--dx:9.6px;--d:0.75s;--dl:0.09s"></i><i style="--x:14px;--y:42px;--dx:-4.8px;--d:0.90s;--dl:0.18s"></i><i style="--x:40px;--y:30px;--dx:16.0px;--d:1.05s;--dl:0.27s"></i><i style="--x:-2px;--y:36px;--dx:-17.6px;--d:0.60s;--dl:0.36s"></i><i style="--x:24px;--y:42px;--dx:3.2px;--d:0.75s;--dl:0.45s"></i><i style="--x:36px;--y:30px;--dx:12.8px;--d:0.90s;--dl:0.54s"></i><i style="--x:8px;--y:36px;--dx:-9.6px;--d:1.05s;--dl:0.63s"></i></div><div class="shot-ball" aria-hidden="true"></div></div>
    </div>
    <p class="shot-msg" aria-live="polite"></p>
    <p class="shot-cap"><b>ボールを下に引っ張って離す</b>と、今日の練習を記録</p>
    <button type="button" class="shot-tap" data-action="shot-tap">引っ張らずにタップで記録</button>
  </div>`;
}
function setShot(pad, dy) {
  const p = Math.min(dy / SHOT_MAX, 1);
  pad.style.setProperty('--dy', dy.toFixed(1));
  pad.style.setProperty('--p', p.toFixed(3));
  pad.classList.toggle('warm', p >= 0.4);
  pad.classList.toggle('max', p >= 1);
  pad.classList.toggle('ready', dy >= SHOT_TH);
  const msg = pad.querySelector('.shot-msg');
  if (msg) msg.textContent = !pad.classList.contains('dragging') ? '' : p >= 1 ? '最大火力！離して打つ！' : dy >= SHOT_TH ? '離して打つ！' : 'もう少し引っ張って';
}
async function fireShot(pad) {
  if (!pad || pad.classList.contains('flying')) return;
  pad.classList.remove('dragging');
  local.set('atg-guide-shot', '1');
  pad.style.setProperty('--p', '1');
  pad.classList.add('flying', 'warm', 'max');
  pad.querySelector('.shot-msg').textContent = 'ナイスショット！';
  haptic(35); playShot();
  await new Promise((r) => setTimeout(r, 650));
  const ok = await recordPractice(pad.dataset.item, pad.dataset.day, true, true);
  if (!ok && pad.isConnected) { pad.classList.remove('flying', 'warm', 'max', 'ready'); setShot(pad, 0); }
}
let shotDrag = null;
document.addEventListener('pointerdown', (e) => {
  const ball = e.target.closest?.('.shot-ball');
  if (!ball) return;
  const pad = ball.closest('.shot');
  if (!pad || pad.classList.contains('flying')) return;
  e.preventDefault();
  try { ball.setPointerCapture(e.pointerId); } catch { /* noop */ }
  unlockAudio();
  shotDrag = { pad, y0: e.clientY, dy: 0, step: 0, id: e.pointerId };
  pad.classList.add('dragging');
  if (pad.classList.contains('guide')) { local.set('atg-guide-shot', '1'); pad.classList.remove('guide'); pad.querySelector('.shot-hand')?.remove(); }
  setShot(pad, 0);
});
document.addEventListener('pointermove', (e) => {
  if (!shotDrag || e.pointerId !== shotDrag.id) return;
  const dy = Math.max(0, Math.min(SHOT_MAX, e.clientY - shotDrag.y0));
  const step = Math.floor(dy / 15);
  if (step > shotDrag.step) haptic(6 + step * 4); // 引っ張るほど「コツコツ」が強くなる
  shotDrag.step = step; shotDrag.dy = dy;
  setShot(shotDrag.pad, dy);
});
const endShot = (e) => {
  if (!shotDrag || e.pointerId !== shotDrag.id) return;
  const { pad, dy } = shotDrag;
  shotDrag = null;
  if (dy >= SHOT_TH && e.type === 'pointerup') { fireShot(pad); return; }
  pad.classList.remove('dragging');
  setShot(pad, 0);
};
document.addEventListener('pointerup', endShot);
document.addEventListener('pointercancel', endShot);
// 練習の記録（ホームのボール・ボタン共通）
async function recordPractice(item, day, on, fromShot = false) {
  try {
    if (on) await must(sb.from('roadmap_practice').insert({ item_id: item, member_id: state.profile.id, practiced_on: day }));
    else await must(sb.from('roadmap_practice').delete().eq('item_id', item).eq('practiced_on', day));
    if (on && !fromShot) { haptic(20); playChime(); }
    toast(on ? 'ナイス練習！記録しました⛳' : '今日の練習の記録を取り消しました');
    state.practicePop = on;
    if (on) checkNewBadges('drill');
    render();
    return true;
  } catch (e) { toast('記録できませんでした。電波のよいところで、もう一度お試しください。', true); return false; }
}

// 今日のゴルフ用語：ホームに毎日1つ。「わかった！」を押した日を記録し、連続日数とバッジに使う
// 記録は会員ごとにサーバーへ（端末を変えても続く）。この端末の記録も合わせて数える
function localWordDays() {
  try { return JSON.parse(local.get('atg-word-days') || '[]'); } catch { return []; }
}
async function loadWordDays() {
  let server = [];
  try { server = (await must(sb.from('word_checks').select('checked_on').eq('member_id', state.profile.id))).map((x) => x.checked_on); } catch { /* 未設定でも端末の記録で動く */ }
  state.wordDays = [...new Set([...server, ...localWordDays()])].sort();
  return state.wordDays;
}
function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// 今日（まだなら昨日）までさかのぼって続いている日数
function currentStreak(days) {
  const set = new Set(days);
  const d = new Date();
  if (!set.has(ymd(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  for (; set.has(ymd(d)); d.setDate(d.getDate() - 1)) n++;
  return n;
}
// これまでの最長の連続と、それぞれの日数に初めて届いた日
function streakHistory(days) {
  const list = [...new Set(days)].sort();
  const reached = {};
  let run = 0, prev = null, best = 0;
  for (const s of list) {
    const d = new Date(`${s}T00:00:00`);
    run = prev && (d - prev) / 864e5 === 1 ? run + 1 : 1;
    prev = d;
    best = Math.max(best, run);
    if (!reached[run]) reached[run] = s;
  }
  return { best, reached };
}

// バッジ：続けた日数で増えていく
const BADGES = [
  { id: 'word7', kind: 'word', n: 7, ic: '📖', title: '用語 7日連続', desc: '今日のゴルフ用語を7日続けてチェック' },
  { id: 'word30', kind: 'word', n: 30, ic: '📚', title: '用語 30日連続', desc: '今日のゴルフ用語を30日続けてチェック' },
  { id: 'word100', kind: 'word', n: 100, ic: '🎓', title: '用語 100日連続', desc: '今日のゴルフ用語を100日続けてチェック' },
  { id: 'drill7', kind: 'drill', n: 7, ic: '🔥', title: '練習 7日連続', desc: 'ドリルの練習を7日続けて記録' },
  { id: 'drill30', kind: 'drill', n: 30, ic: '🏅', title: '練習 30日連続', desc: 'ドリルの練習を30日続けて記録' },
  { id: 'survey', kind: 'once', n: 1, ic: '📝', title: 'アンケート回答', desc: 'かんたんアンケートに答えてくれた' },
];
async function loadBadges() {
  const [wordDays, practice, survey] = await Promise.all([
    state.wordDays ? Promise.resolve(state.wordDays) : loadWordDays(),
    sb.from('roadmap_practice').select('practiced_on').eq('member_id', state.profile.id).then((r) => (r.data || []).map((x) => x.practiced_on)),
    sb.from('member_survey').select('created_at').eq('member_id', state.profile.id).maybeSingle().then((r) => r.data, () => null),
  ]);
  const src = { word: wordDays, drill: practice };
  // 1回でもらえるバッジ（アンケート）
  const once = survey ? { best: 1, reached: { 1: survey.created_at.slice(0, 10) } } : { best: 0, reached: {} };
  const hist = { word: streakHistory(wordDays), drill: streakHistory(practice), once };
  const now = { word: currentStreak(wordDays), drill: currentStreak(practice) };
  return {
    now, src,
    list: BADGES.map((b) => ({ ...b, got: hist[b.kind].best >= b.n, on: hist[b.kind].reached[b.n] || null, best: hist[b.kind].best })),
  };
}
// 新しく取れたバッジを知らせる（この端末で一度知らせたものは出さない）
// 連続記録の節目：この日数に届いた日は、特別なお祝いを出す
const STREAK_MARKS = [3, 7, 14, 30, 50, 100, 200, 365];
function streakCelebrate(kind, n, badge) {
  const drill = kind === 'drill';
  const box = Object.assign(document.createElement('div'), { className: `streak-pop ${drill ? 'sp-drill' : 'sp-word'}`, role: 'status' });
  box.innerHTML = `<div class="sp-card"><div class="sp-orb" aria-hidden="true"><span>${drill ? '🔥' : '📖'}</span></div>
    <b class="sp-n">${n}<small>日連続</small></b>
    <span class="sp-t">${drill ? 'ドリルの練習' : '今日のゴルフ用語'}を${n}日続けました！</span>
    ${badge ? `<span class="sp-badge">${badge.ic} バッジ獲得：${esc(badge.title)}</span>` : ''}
    <div class="sp-actions">${badge ? '<a class="btn btn-sm btn-sub" href="#/badges">バッジを見る</a>' : ''}<button type="button" class="btn btn-sm btn-gold sp-close">やったね！</button></div></div>`;
  box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('a,.sp-close')) box.remove(); });
  document.body.appendChild(box);
  window.addEventListener('hashchange', () => box.remove(), { once: true });
  haptic([20, 60, 20, 60, 40]);
  playChime([660, 880, 1100, 1320, 1760], 0.1, 0.22);
}
async function checkNewBadges(kind = null) {
  const { list, now } = await loadBadges();
  let seen = [];
  try { seen = JSON.parse(local.get('atg-badges-seen') || '[]'); } catch { /* noop */ }
  const fresh = list.filter((b) => b.got && !seen.includes(b.id));
  if (fresh.length) local.set('atg-badges-seen', JSON.stringify([...seen, ...fresh.map((b) => b.id)]));
  // 今日ちょうど節目の日数に届いたら（この端末で1日1回）
  const n = kind ? now[kind] : 0;
  const markKey = `atg-mark-${kind}`;
  if (kind && STREAK_MARKS.includes(n) && local.get(markKey) !== `${ymd(new Date())}:${n}`) {
    local.set(markKey, `${ymd(new Date())}:${n}`);
    streakCelebrate(kind, n, fresh.filter((b) => b.kind === kind).pop());
    return;
  }
  if (!fresh.length) return;
  const b = fresh[fresh.length - 1];
  const box = Object.assign(document.createElement('div'), { className: 'badge-pop', role: 'status' });
  box.innerHTML = `<div class="bp-card"><span class="bp-medal">${b.ic}</span><b>バッジ獲得！</b><span>${esc(b.title)}</span>
    <a class="btn btn-sm btn-gold" href="#/badges">バッジを見る</a></div>`;
  box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('a')) box.remove(); });
  document.body.appendChild(box);
  window.addEventListener('hashchange', () => box.remove(), { once: true });
  setTimeout(() => box.remove(), 6000);
}
function wordCard() {
  const wd = wordOfDay();
  const days = state.wordDays || localWordDays();
  const got = days.includes(ymd(new Date()));
  const streak = currentStreak(days);
  const now = new Date();
  // まだのとき：カードの下の「上にスワイプ」をつかんで持ち上げると、本のページのようにめくれて記録される
  return `<div class="wd-stack" id="word-day">${got ? '' : '<div class="wd-under" aria-hidden="true"></div>'}<section class="word-day cat-help${got ? '' : ' wd-swipe'}" aria-label="今日のゴルフ用語" style="--p:0;--lift:0">
    ${got ? `<span class="wd-sparks" aria-hidden="true"><i style="--sx:-90px;--sy:-60px;--c:#7aa7ff;animation-delay:0.00s"></i><i style="--sx:90px;--sy:-70px;--c:#ffd36a;animation-delay:0.02s"></i><i style="--sx:-120px;--sy:10px;--c:#a8d8b9;animation-delay:0.04s"></i><i style="--sx:120px;--sy:0px;--c:#7aa7ff;animation-delay:0.06s"></i><i style="--sx:-60px;--sy:80px;--c:#ffd36a;animation-delay:0.08s"></i><i style="--sx:70px;--sy:85px;--c:#a8d8b9;animation-delay:0.10s"></i><i style="--sx:0px;--sy:-100px;--c:#7aa7ff;animation-delay:0.12s"></i><i style="--sx:-30px;--sy:110px;--c:#ffd36a;animation-delay:0.14s"></i><i style="--sx:140px;--sy:-40px;--c:#a8d8b9;animation-delay:0.16s"></i><i style="--sx:-140px;--sy:-30px;--c:#7aa7ff;animation-delay:0.18s"></i></span>` : '<span class="wd-stamp" aria-hidden="true">覚えた！</span>'}
    <div class="wd-head"><span class="wd-badge">${icon('book')}今日のゴルフ用語</span><span class="wd-date">${now.getMonth() + 1}/${now.getDate()}</span></div>
    <span class="wd-tag c-${wd.cat}">${esc(wd.label)}</span>
    <h3>${esc(wd.w)}${wd.kana ? `<small>${esc(wd.kana)}</small>` : ''}</h3>
    <p>${esc(wd.d)}</p>
    ${got || local.get('atg-guide-word') ? '' : '<div class="wd-hand" aria-hidden="true">👆<small>上にスワイプ</small></div>'}
    ${got ? '' : '<div class="wd-grab" aria-hidden="true"><i>↑</i><b class="wd-grab-t">上にスワイプで「覚えた！」</b></div><button type="button" class="wd-tap" data-action="word-flip">スワイプせずにタップで記録</button>'}
    <div class="wd-foot">
      ${got ? `<span class="wd-done">✓ 覚えた！${streak > 1 ? `　<b>${streak}</b>日連続` : ''}</span>`
        : `<span class="wd-keep">${streak ? `${streak}日連続中` : ''}</span>`}
      <a class="wd-more" href="#/help/words">用語集を見る ›</a>
    </div>
  </section></div>`;
}
// ページをめくる「パサッ」→「ピコン」
function playPageFlip() {
  if (!soundOn()) return;
  unlockAudio();
  if (!audioCtx) return;
  try {
    const c = audioCtx, t = c.currentTime + 0.02;
    const len = Math.floor(c.sampleRate * 0.22), buf = c.createBuffer(1, len, c.sampleRate), ch = buf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = (Math.random() * 2 - 1) * Math.sin(Math.PI * i / len) ** 1.5;
    const n = c.createBufferSource(); n.buffer = buf;
    const f = c.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 0.9;
    f.frequency.setValueAtTime(4200, t); f.frequency.exponentialRampToValueAtTime(1200, t + 0.22);
    const g = c.createGain(); g.gain.value = 0.55;
    n.connect(f).connect(g).connect(c.destination); n.start(t);
    chime(c, c.destination, t + 0.28, [880, 1320], 0.08, 0.22);
  } catch { /* noop */ }
}
const WD_MAX = 120, WD_TH = 60;
function setWordLift(card, lift, dragging) {
  const p = Math.min(lift / WD_MAX, 1);
  card.style.setProperty('--lift', lift.toFixed(1));
  card.style.setProperty('--p', p.toFixed(3));
  card.classList.toggle('ready', lift >= WD_TH);
  const t = card.querySelector('.wd-grab-t');
  if (t) t.textContent = lift >= WD_TH ? '離すとめくれます！' : dragging ? 'もう少し上へ' : '上にスワイプで「覚えた！」';
}
function flipWord(card) {
  if (!card || card.classList.contains('flipping')) return;
  card.classList.remove('dragging');
  local.set('atg-guide-word', '1');
  card.classList.add('flipping');
  haptic(25); playPageFlip();
  state.wordFlip = true;
  setTimeout(() => actions['word-got'](), 620);
}
let wdDrag = null;
document.addEventListener('pointerdown', (e) => {
  const grab = e.target.closest?.('.wd-grab');
  if (!grab) return;
  const card = grab.closest('.word-day');
  if (!card || card.classList.contains('flipping')) return;
  e.preventDefault();
  try { grab.setPointerCapture(e.pointerId); } catch { /* noop */ }
  unlockAudio();
  wdDrag = { card, y0: e.clientY, lift: 0, step: 0, id: e.pointerId };
  card.classList.add('dragging');
  if (!local.get('atg-guide-word')) { local.set('atg-guide-word', '1'); card.querySelector('.wd-hand')?.remove(); }
});
document.addEventListener('pointermove', (e) => {
  if (!wdDrag || e.pointerId !== wdDrag.id) return;
  const lift = Math.max(0, Math.min(WD_MAX, wdDrag.y0 - e.clientY));
  const step = Math.floor(lift / 30);
  if (step > wdDrag.step) haptic(step === 2 ? 18 : 8); // 「覚えた！」のハンコが押されるところで少し強く
  wdDrag.step = step; wdDrag.lift = lift;
  setWordLift(wdDrag.card, lift, true);
});
const endWord = (e) => {
  if (!wdDrag || e.pointerId !== wdDrag.id) return;
  const { card, lift } = wdDrag;
  wdDrag = null;
  if (lift >= WD_TH && e.type === 'pointerup') { flipWord(card); return; }
  card.classList.remove('dragging');
  setWordLift(card, 0, false);
};
document.addEventListener('pointerup', endWord);
document.addEventListener('pointercancel', endWord);
async function viewBadges() {
  const { list, now } = await loadBadges();
  const got = list.filter((b) => b.got).length;
  const medal = (b) => `<div class="badge-item${b.got ? ' got' : ''}">
      <span class="bi-medal" aria-hidden="true">${b.ic}</span>
      <b>${esc(b.title)}</b><small>${esc(b.desc)}</small>
      <em>${b.got ? `${fmtDate(b.on)} 獲得` : b.kind === 'once' ? '<a href="#/survey">アンケートに答える ›</a>' : `あと ${Math.max(1, b.n - Math.max(b.best, 0))}日（最長 ${b.best}日）`}</em></div>`;
  return header('バッジ', 'menu') + `<div class="content">
    <p class="page-lead">毎日の「今日のゴルフ用語」と、ドリルの練習を続けるともらえます。アンケートに答えてももらえます。</p>
    <div class="badge-now">
      <div><span>用語の連続</span><b>${now.word}<small>日</small></b></div>
      <div><span>練習の連続</span><b>${now.drill}<small>日</small></b></div>
      <div><span>バッジ</span><b>${got}<small>/${list.length}</small></b></div>
    </div>
    <h2 class="badge-h">今日のゴルフ用語</h2>
    <div class="badge-grid">${list.filter((b) => b.kind === 'word').map(medal).join('')}</div>
    <h2 class="badge-h">ドリルの練習</h2>
    <div class="badge-grid">${list.filter((b) => b.kind === 'drill').map(medal).join('')}</div>
    <h2 class="badge-h">そのほか</h2>
    <div class="badge-grid">${list.filter((b) => b.kind === 'once').map(medal).join('')}</div>
    <p class="muted small">連続は、1日でも空くと0から数え直しになります。一度もらったバッジはなくなりません。</p>
  </div>` + memberNav('menu');
}

// ---------- スイング採点 ----------
// 店舗の「可視化カルテ評価基準」のチェック項目で採点する。コーチは「できている」項目にチェックを付けるだけで、点数は自動で計算される
//   ・採点基準（チェック項目・配点・お客様向けの言い方）は、データベースの swing_criteria に置く。スタッフだけが読める（オルタイム独自の基準のため、プログラムには書かない）
//   ・会員の画面には、コーチが保存するときに計算した結果（swing_scores.summary）だけを出す
//   ・必須の免除（体の事情のメモを含む）は swing_private に置く。スタッフだけが読める
//   ・P1〜P10 の合計が「スイング点（100点満点）」。総合点＝スイング点80％＋飛距離20％。総合点と必須項目で10段階のレベルを決める
//   ・アプローチ・バンカーは点数に入れず、できたらバッジにする
const SWING_P = [['P1', 'アドレス'], ['P2', 'テークバック（シャフトが地面と平行）'], ['P3', 'バックスイング（左腕が地面と平行）'], ['P4', 'トップ'], ['P5', '切り返し（左腕が地面と平行）'],
  ['P6', 'ダウンスイング（シャフトが地面と平行）'], ['P7', 'インパクト'], ['P8', 'フォロー（シャフトが地面と平行）'], ['P9', 'フォロー（右腕が地面と平行）'], ['P10', 'フィニッシュ']];
const swingPName = (id) => SWING_P.find(([x]) => x === id)?.[1] || '';
// 採点基準（スタッフの画面を開いたときに、データベースから読む）
let SWING_CHECK = [];
let SWING_MAX = {};
async function loadSwingCriteria() {
  if (SWING_CHECK.length) return true;
  const r = await sb.from('swing_criteria').select('id, p, part, pts, text, easy, sort').order('sort').then((x) => x, () => ({ error: true }));
  if (r.error || !r.data?.length) return false;
  SWING_CHECK = r.data.map((x) => ({ id: x.id, p: x.p, part: x.part, pts: Number(x.pts), text: x.text, easy: x.easy }));
  SWING_MAX = Object.fromEntries(SWING_P.map(([id]) => [id, SWING_CHECK.filter((c) => c.p === id).reduce((s, c) => s + c.pts, 0)]));
  return true;
}
// アプローチ・バンカー：点数には入れず、バッジにする
const SWING_SHORT = [
  { id: 'A-1', ic: '🎯', title: '打ち分け', text: '低い球・高い球を打ち分けられる' },
  { id: 'A-2', ic: '🌿', title: 'ラフから寄せる', text: 'ラフから安定して寄せられる' },
  { id: 'A-3', ic: '🏖', title: 'バンカー脱出', text: 'バンカーから1回で出せる' },
];
// スイングレベル（10段階・区切りは仮。店舗のお客様で確かめてから見直す）
const SWING_LEVELS = [['初級者1', 0], ['初級者2', 25], ['初級者3', 35], ['中級者1', 45], ['中級者2', 53], ['中級者3', 61], ['上級者1', 69], ['上級者2', 77], ['上級者3', 85], ['プロ', 93]];
const SWING_DOWN_MARGIN = 3; // 下がるのは、今のレベルの区切りより3点以上下回ったときだけ（1回に1段まで）
const SWING_PATTERNS = [['P2〜P7', 2, 7], ['P2〜P8', 2, 8], ['P3〜P9', 3, 9], ['P4〜P10', 4, 10]];
const swingImg = (i) => `img/swing-p/p${i + 1}.png`;
function swingTier(n) {
  if (n >= 90) return { name: '虹', bg: 'linear-gradient(90deg,#e8505b,#f5a623,#3fb56a,#3b82f6,#8b5cf6)', fg: '#1c1c1a', glow: '#7c4ddb' };
  if (n >= 75) return { name: '青', bg: '#2563c9', fg: '#fff', glow: '#2563c9' };
  if (n >= 60) return { name: '緑', bg: '#23874c', fg: '#fff', glow: '#23874c' };
  if (n >= 40) return { name: '黄', bg: '#e9b53a', fg: '#2b2100', glow: '#d39a12' };
  return { name: '赤', bg: '#c8263a', fg: '#fff', glow: '#c8263a' };
}
const swingLevelOf = (n) => { let i = 0; SWING_LEVELS.forEach(([, min], k) => { if (n >= min) i = k; }); return i; };

// ===== ここから下の計算は、スタッフの画面（採点基準を読めるとき）だけで使う =====
const swingIsV2 = (row) => row?.scores?.v === 2;
const swingChecks = (row) => new Set(swingIsV2(row) ? row.scores.checks || [] : []);
function swingPPts(row, id) {
  if (!swingIsV2(row) || !SWING_MAX[id]) return null;
  const ch = swingChecks(row);
  return { got: SWING_CHECK.filter((c) => c.p === id && ch.has(c.id)).reduce((s, c) => s + c.pts, 0), max: SWING_MAX[id] };
}
const swingPPct = (row, id) => { const x = swingPPts(row, id); return x ? Math.round(x.got / x.max * 100) : null; };
const swingTotal = (row) => (swingIsV2(row) && SWING_CHECK.length ? SWING_P.reduce((s, [id]) => s + swingPPts(row, id).got, 0) : null);
// レベルごとの必須項目（案。そのレベルより上でも必要）。中級者1〜上級者1は項目を決めて、上級者2から上は場面の全項目
const SWING_REQUIRED_NAMED = { 3: ['P1-1', 'P1-5', 'P7-3'], 4: ['P2-1'], 5: ['P7-1', 'P7-2'], 6: ['P4-1', 'P4-2', 'P6-1'] };
function swingRequired() {
  const all = (ps) => SWING_CHECK.filter((c) => ps.includes(c.p)).map((c) => c.id);
  return { ...SWING_REQUIRED_NAMED, 7: all(['P5', 'P6', 'P7']), 8: all(['P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8']), 9: all(SWING_P.map(([x]) => x)) };
}
const swingReqLevel = (id) => { const R = swingRequired(); const k = Object.keys(R).map(Number).sort((x, y) => x - y).find((kk) => R[kk].includes(id)); return k ?? null; };
const swingReqUpTo = (lv) => { const R = swingRequired(); return [...new Set(Object.entries(R).filter(([k]) => Number(k) <= lv).flatMap(([, v]) => v))]; };
// 必須の免除：身体的な特徴（ケガ・痛み、体の柔らかさ・体格、年齢・体力）でどうしてもできない場合だけ
//   ・免除しても点数は入らない（レベルの条件から外すだけ）・1人2項目まで・上級者1までのレベルにだけ効く・3か月ごとに見直す
const SWING_EXEMPT_MAX = 2;
const SWING_EXEMPT_UPTO = 6; // 上級者1
const SWING_EXEMPT_DAYS = 90;
const SWING_EXEMPT_REASONS = [['injury', 'ケガ・痛み'], ['body', '体の柔らかさ・体格'], ['age', '年齢・体力']];
// その日に効いている免除（項目の番号の集まり）
// その日に効いていた免除（始めた日より前・終わった日より後の採点には使わない。過去の採点のレベルが変わらないように。㉑）
const swingExemptOn = (list, day) => new Set((list || []).filter((x) => x?.id && (!x.since || x.since <= day) && (!x.until || x.until >= day) && (!x.ended_on || x.ended_on > day)).map((x) => x.id));
const swingReqMissing = (row, lv, ex = new Set()) => {
  if (!swingIsV2(row)) return [];
  const ch = swingChecks(row); const e = lv <= SWING_EXEMPT_UPTO ? ex : new Set();
  return swingReqUpTo(lv).filter((id) => !ch.has(id) && !e.has(id)).map((id) => SWING_CHECK.find((c) => c.id === id)).filter(Boolean);
};
// 飛距離：初回カウンセリングで決めた目標にどれだけ届いたか（店舗の基準表と同じ考え方。目標に届いたら100点）
const SWING_DIST_W = 0.2;
function swingDistPts(row) {
  if (!swingIsV2(row)) return null;
  const t = row.scores.target || {}; const d = row.scores.dist || {};
  const one = (tg, v, perYd) => (tg > 0 && v > 0 ? Math.max(0, Math.min(100, Math.round(100 - Math.max(0, tg - v) * perYd))) : null);
  const a = [one(t.driver, d.driver, 2), one(t.iron7, d.iron7, 100 / 30)].filter((x) => x != null);
  return a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null;
}
function swingOverall(row) {
  const sw = swingTotal(row); if (sw == null) return null;
  const dp = swingDistPts(row);
  return dp == null ? sw : Math.round(sw * (1 - SWING_DIST_W) + dp * SWING_DIST_W);
}
// 点数と必須項目から見た「届いているレベル」
//   ・足りない必須が1つだけ（または上級者2から上の「全項目」の分だけ）→ 点数で届いたレベルから1段だけ下げる
//   ・中級者1〜上級者1で決めた必須が2つ以上足りない → 足りないいちばん下のレベルの1つ下まで下げる
function swingEligible(row, ex) {
  const lv = swingLevelOf(swingOverall(row) ?? 0);
  const miss = lv > 0 ? swingReqMissing(row, lv, ex) : [];
  const rule = (m) => {
    if (!m.length) return lv;
    const named = m.filter((c) => swingReqLevel(c.id) <= SWING_EXEMPT_UPTO);
    if (named.length < 2) return lv - 1;
    return Math.max(0, Math.min(lv - 1, Math.min(...named.map((c) => swingReqLevel(c.id))) - 1));
  };
  // 免除は上級者1までの決まり。点数が上級者2から上でも、免除した項目が足りないだけなら上級者1で止める
  //（免除した項目を「できていない」と数えて、大きく下げない。⑮）
  if (lv > SWING_EXEMPT_UPTO && ex?.size) {
    const exMiss = miss.filter((c) => ex.has(c.id));
    if (exMiss.length) return Math.min(rule(miss.filter((c) => !ex.has(c.id))), SWING_EXEMPT_UPTO);
  }
  return rule(miss);
}
// 前回のレベルから今回のレベルを決める（上がるときはすぐ、下がるときは1回に1段まで）
function swingNextLevel(row, prevLv, ex) {
  const s = swingOverall(row); const by = swingEligible(row, ex);
  if (prevLv == null || by > prevLv) return by;
  if (by < prevLv && (s < SWING_LEVELS[prevLv][1] - SWING_DOWN_MARGIN || swingReqMissing(row, prevLv, ex).length)) return prevLv - 1;
  return prevLv;
}
// 次に取りたい項目：割合の低い場面から、点数の大きい未チェックの項目
function swingNext(row, n = 3) {
  if (!swingIsV2(row)) return [];
  const ch = swingChecks(row);
  return SWING_CHECK.filter((c) => !ch.has(c.id)).sort((a, b) => (swingPPct(row, a.p) - swingPPct(row, b.p)) || (b.pts - a.pts)).slice(0, n);
}
// 「これから直していきたいところ」：スタッフが選んだもの（scores.focus）があればそれを、なければ自動で3つ。できるようになった項目は出さない
function swingFocusList(row) {
  const ch = swingChecks(row);
  const f = swingIsV2(row) ? (row.scores.focus || []).filter((x) => x && (x.id || x.text) && !(x.id && ch.has(x.id))) : [];
  if (!f.length) return swingNext(row, 3).map((c) => ({ p: c.p, easy: c.easy }));
  return f.map((x) => { const c = SWING_CHECK.find((y) => y.id === x.id); return c ? { p: c.p, easy: x.text || c.easy } : { p: null, easy: x.text }; });
}
// 中間目標：次のレベルまでに足りない総合点と必須項目、それを埋める項目（必須→惜しい→点数の大きい順）
function swingNextGoal(row, lv, ex) {
  const next = lv + 1; if (!SWING_LEVELS[next] || !swingIsV2(row)) return null;
  const overall = swingOverall(row) ?? 0;
  const need = Math.max(0, SWING_LEVELS[next][1] - overall);
  const req = swingReqMissing(row, next, ex);
  const ch = swingChecks(row); const near = new Set(row.scores.near || []);
  const w = swingDistPts(row) == null ? 1 : 1 - SWING_DIST_W;
  const reqIds = new Set(req.map((c) => c.id));
  const pool = SWING_CHECK.filter((c) => !ch.has(c.id) && !reqIds.has(c.id)).sort((a, b) => (near.has(b.id) - near.has(a.id)) || (b.pts - a.pts));
  const plan = [...req]; let gain = req.reduce((x, c) => x + c.pts * w, 0);
  for (const c of pool) { if (gain >= need) break; plan.push(c); gain += c.pts * w; }
  return { name: SWING_LEVELS[next][0], need, reqCount: req.length, plan: plan.map((c) => ({ p: c.p, easy: c.easy, req: reqIds.has(c.id), near: near.has(c.id) })) };
}
// 会員の画面に出す結果をまとめる（採点基準の文・配点は入れない。お客様向けの言い方と、割合・点数だけ）
function swingBuildSummary(row, prevRow, prevSummary, exList) {
  const ex = swingExemptOn(exList, row.scored_on);
  const ch = swingChecks(row);
  const overall = swingOverall(row);
  const level = swingNextLevel(row, prevSummary?.level ?? null, ex);
  const pc = Object.fromEntries(SWING_P.map(([id]) => [id, swingPPct(row, id)]));
  const prevCh = swingIsV2(prevRow) ? swingChecks(prevRow) : null;
  const pat = (a, b) => { const ps = SWING_P.slice(a - 1, b).map(([pid]) => swingPPts(row, pid)).filter(Boolean); return ps.length ? Math.round(ps.reduce((x, y) => x + y.got, 0) / ps.reduce((x, y) => x + y.max, 0) * 100) : null; };
  return {
    v: 1, total: swingTotal(row), dist: swingDistPts(row), overall, level,
    best: Math.max(prevSummary?.best ?? 0, overall ?? 0),
    up: prevSummary?.overall != null && overall > prevSummary.overall ? overall - prevSummary.overall : 0,
    p: pc,
    pfix: Object.fromEntries(SWING_P.map(([id]) => [id, SWING_CHECK.filter((c) => c.p === id && !ch.has(c.id)).sort((a, b) => b.pts - a.pts).slice(0, 2).map((c) => c.easy)])),
    focus: swingFocusList(row),
    gained: prevCh ? SWING_CHECK.filter((c) => ch.has(c.id) && !prevCh.has(c.id)).map((c) => ({ p: c.p, easy: c.easy })) : [],
    near: SWING_CHECK.filter((c) => (row.scores.near || []).includes(c.id) && !ch.has(c.id)).map((c) => ({ p: c.p, easy: c.easy })),
    goal: swingNextGoal(row, level, ex),
    patterns: SWING_PATTERNS.map(([name, a, b]) => ({ name, pct: pat(a, b) })),
    short: [...ch].filter((x) => x.startsWith('A-')),
  };
}
// その会員の採点を古い順にたどって、結果（summary）を作り直す（採点を消したとき・結果のない古い採点があるとき）
async function swingRecompute(memberId, exList) {
  const rows = await must(sb.from('swing_scores').select('*').eq('member_id', memberId).order('scored_on').order('created_at'));
  rows.sort((a, b) => (a.scored_on === b.scored_on ? String(a.created_at).localeCompare(String(b.created_at)) : String(a.scored_on).localeCompare(String(b.scored_on))));
  let prevRow = null; let prevSum = null;
  for (const r of rows) {
    if (!swingIsV2(r)) continue;
    const sum = swingBuildSummary(r, prevRow, prevSum, exList);
    // 書けなかったら知らせる（会員の画面の結果が古いままにならないように）
    if (JSON.stringify(sum) !== JSON.stringify(r.summary)) await must(sb.from('swing_scores').update({ summary: sum }).eq('id', r.id));
    r.summary = sum; prevRow = r; prevSum = sum;
  }
}

// ===== 会員の画面（結果 summary だけを使う）=====
const swingSum = (row) => (row?.summary?.v === 1 ? row.summary : null);
const swingLowestP = (s) => SWING_P.map(([id]) => id).filter((id) => s?.p?.[id] != null).sort((a, b) => s.p[a] - s.p[b])[0] || 'P1';
async function loadSwingScores(memberId, limit = 2) {
  return sb.from('swing_scores').select('id, scored_on, created_at, summary, comments, drills, note').eq('member_id', memberId)
    .order('scored_on', { ascending: false }).order('created_at', { ascending: false }).limit(limit)
    .then((r) => (r.error ? null : r.data || []), () => null);
}
// シルエット：P1〜P10 を薄く重ね、選んだ場面だけ濃く、点数の色でふちどる
function swingGhost(s, sel, cls = '') {
  const pi = SWING_P.findIndex(([id]) => id === sel);
  const t = swingTier(s?.p?.[sel] ?? 0);
  return `<div class="sw-ghost ${cls}" aria-hidden="true">${SWING_P.map((_, i) => i === pi ? '' : `<img src="${swingImg(i)}" alt="">`).join('')}${pi >= 0 ? `<img class="on" src="${swingImg(pi)}" alt="" style="--glow:${t.glow}">` : ''}</div>`;
}
// 一枚の絵：P1〜P10 を薄く重ね、まわりに P1〜P10 のラベルを円形に並べる。各クラブヘッドから線でラベルにつなぐ
//   [クラブヘッドの位置 x, y, ラベルの位置 x, y]（シルエットの絵 1007×850 の座標。ラベルは中心(503,440)・半径545の円の上に36°ずつ）
const SWING_HEADS = { P1: [467, 830, 446, 982], P2: [25, 515, 138, 845], P3: [240, 92, 230, -32], P4: [602, 62, 560, -102], P5: [252, 118, 5, 218],
  P6: [45, 472, -30, 553], P7: [515, 830, 776, 912], P8: [985, 415, 1001, 662], P9: [738, 68, 1036, 327], P10: [575, 145, 868, 35] };
const SWING_MAP_BOX = { x: -125, y: -185, w: 1257, h: 1290, cx: 503, cy: 440, r: 545, lr: 58 };
const SWING_RAINBOW = ['#e8505b', '#f5a623', '#3fb56a', '#3b82f6', '#8b5cf6'];
const swingMapLows = (s) => SWING_P.map(([id]) => id).filter((id) => s?.p?.[id] != null).sort((a, b) => s.p[a] - s.p[b]).slice(0, 2);
function swingMapLine(id) {
  const [hx, hy, lx, ly] = SWING_HEADS[id]; const d = Math.hypot(lx - hx, ly - hy) || 1; const k = (d - SWING_MAP_BOX.lr - 4) / d;
  return [hx, hy, Math.round(hx + (lx - hx) * k), Math.round(hy + (ly - hy) * k)];
}
function swingMap(s, sel = null) {
  const B = SWING_MAP_BOX; const lows = swingMapLows(s);
  return `<div class="sw-map" aria-label="P1〜P10 の色分け"><svg viewBox="${B.x} ${B.y} ${B.w} ${B.h}" aria-hidden="true">
    <defs><linearGradient id="sw-rb" x1="0" y1="0" x2="1" y2="0">${SWING_RAINBOW.map((c, k) => `<stop offset="${k / 4}" stop-color="${c}"/>`).join('')}</linearGradient></defs>
    <circle cx="${B.cx}" cy="${B.cy}" r="${B.r}" fill="none" stroke="#e6dfcf" stroke-width="3" stroke-dasharray="10 10"/>
    ${SWING_P.map((_, i) => `<image href="${swingImg(i)}" x="0" y="0" width="1007" height="850" opacity="0.22"/>`).join('')}
    ${SWING_P.map(([id]) => {
      const [, , lx, ly] = SWING_HEADS[id]; const [x1, y1, x2, y2] = swingMapLine(id); const pct = s?.p?.[id] ?? null; const t = swingTier(pct ?? 0);
      const col = pct == null ? '#cfc8b6' : t.glow; const fill = pct == null ? '#cfc8b6' : t.name === '虹' ? 'url(#sw-rb)' : t.bg; const fg = pct == null ? '#55524a' : t.fg;
      return `<g class="sw-lab${lows.includes(id) ? ' low' : ''}${sel === id ? ' sel' : ''}" data-action="swing-pick" data-p="${id}" role="button" aria-label="${id} ${esc(swingPName(id))}（${pct == null ? '未採点' : t.name}）"><line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="4"/><circle cx="${x1}" cy="${y1}" r="9" fill="${col}" stroke="#fff" stroke-width="3"/>
        ${lows.includes(id) ? `<circle class="ring" cx="${lx}" cy="${ly}" r="${B.lr + 10}" fill="none" stroke="${col}" stroke-width="6"/>` : ''}
        <circle class="sel-ring" cx="${lx}" cy="${ly}" r="${B.lr + 9}" fill="none" stroke="#10261b" stroke-width="7"/>
        <circle cx="${lx}" cy="${ly}" r="${B.lr}" fill="${fill}" stroke="#fff" stroke-width="5"/><text x="${lx}" y="${ly + 17}" text-anchor="middle" font-size="${id === 'P10' ? 42 : 50}" font-weight="800" fill="${fg}">${id}</text>
        ${pct == null ? '' : `<text x="${lx}" y="${ly + B.lr + 34}" text-anchor="middle" font-size="28" font-weight="700" fill="${t.glow}">${t.name}</text>`}</g>`;
    }).join('')}</svg></div>`;
}
// 一枚の絵を画像として保存（iPhone は共有メニューから「画像を保存」、パソコンはダウンロード）
async function swingMapSave(row) {
  const s = swingSum(row); if (!s) return;
  const B = SWING_MAP_BOX; const F = 150;
  const cv = Object.assign(document.createElement('canvas'), { width: B.w, height: B.h + F });
  const g = cv.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, B.w, B.h + F);
  const imgs = await Promise.all(SWING_P.map((_, i) => new Promise((ok, ng) => { const im = new Image(); im.onload = () => ok(im); im.onerror = ng; im.src = swingImg(i); })));
  g.save(); g.translate(-B.x, -B.y);
  g.strokeStyle = '#e6dfcf'; g.lineWidth = 3; g.setLineDash([10, 10]); g.beginPath(); g.arc(B.cx, B.cy, B.r, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
  g.globalAlpha = 0.22; imgs.forEach((im) => g.drawImage(im, 0, 0, 1007, 850)); g.globalAlpha = 1;
  const lows = swingMapLows(s);
  SWING_P.forEach(([id]) => {
    const [, , lx, ly] = SWING_HEADS[id]; const [x1, y1, x2, y2] = swingMapLine(id); const pct = s.p?.[id] ?? null; const t = swingTier(pct ?? 0);
    const col = pct == null ? '#cfc8b6' : t.glow;
    g.strokeStyle = col; g.lineWidth = 4; g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke();
    g.fillStyle = col; g.beginPath(); g.arc(x1, y1, 9, 0, Math.PI * 2); g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 3; g.stroke();
    if (lows.includes(id)) { g.strokeStyle = col; g.lineWidth = 6; g.beginPath(); g.arc(lx, ly, B.lr + 10, 0, Math.PI * 2); g.stroke(); }
    if (pct != null && t.name === '虹') { const gr = g.createLinearGradient(lx - B.lr, 0, lx + B.lr, 0); SWING_RAINBOW.forEach((c, k) => gr.addColorStop(k / 4, c)); g.fillStyle = gr; } else g.fillStyle = pct == null ? '#cfc8b6' : t.bg;
    g.beginPath(); g.arc(lx, ly, B.lr, 0, Math.PI * 2); g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 5; g.stroke();
    g.fillStyle = pct == null ? '#55524a' : t.fg; g.font = `800 ${id === 'P10' ? 42 : 50}px sans-serif`; g.textAlign = 'center'; g.fillText(id, lx, ly + 17);
    if (pct != null) { g.fillStyle = t.glow; g.font = '700 28px sans-serif'; g.fillText(t.name, lx, ly + B.lr + 34); }
  });
  g.restore();
  g.fillStyle = '#10261b'; g.fillRect(0, B.h, B.w, F);
  g.fillStyle = '#f3ead2'; g.textAlign = 'left'; g.font = '700 38px sans-serif';
  g.fillText(`${fmtDate(row.scored_on)}　総合点 ${s.overall ?? '—'}点　${SWING_LEVELS[s.level]?.[0] || ''}`, 40, B.h + 64);
  g.fillStyle = '#d9b56a'; g.font = '500 28px sans-serif'; g.fillText('All Time Golf　スイング採点（P1〜P10）', 40, B.h + 114);
  const blob = await new Promise((ok) => cv.toBlob(ok, 'image/png'));
  const file = new File([blob], `swing-${row.scored_on}.png`, { type: 'image/png' });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: 'スイング採点' }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: file.name });
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('画像を保存しました');
}
function swingLevelBar(total, lv) {
  const next = SWING_LEVELS[lv + 1];
  if (!next) return '<div class="sw-lvbar"><span>最高レベルです</span></div>';
  const lo = SWING_LEVELS[lv][1]; const pct = Math.max(0, Math.min(100, Math.round((total - lo) / (next[1] - lo) * 100)));
  return `<div class="sw-lvbar"><div class="sw-bar"><i style="width:${pct}%;background:linear-gradient(90deg,#d9b56a,#ffd36a)"></i></div><span>${esc(next[0])} まで 総合点あと <b>${Math.max(0, next[1] - total)}</b> 点</span></div>`;
}
// レベルが上がったら、一度だけお祝いを出す（この端末で）
function swingLevelUpCheck(rows) {
  const [cur, prev] = rows; const a = swingSum(cur); const b = swingSum(prev);
  if (!a || !b || a.level <= b.level) return;
  const key = `atg-swing-lvup:${cur.id}`; if (local.get(key)) return;
  local.set(key, '1');
  const name = SWING_LEVELS[a.level][0];
  const box = Object.assign(document.createElement('div'), { className: 'streak-pop sp-drill', role: 'status' });
  box.innerHTML = `<div class="sp-card"><div class="sp-orb" aria-hidden="true"><span>⛳</span></div><b class="sp-n" style="font-size:30px">レベルアップ！</b>
    <span class="sp-t">スイングレベルが「${esc(name)}」になりました</span><div class="sp-actions"><button type="button" class="btn btn-sm btn-gold sp-close">やったね！</button></div></div>`;
  box.addEventListener('click', (e) => { if (e.target === box || e.target.closest('.sp-close')) box.remove(); });
  document.body.appendChild(box);
  window.addEventListener('hashchange', () => box.remove(), { once: true });
  haptic([20, 60, 20, 60, 40]); playChime([660, 880, 1100, 1320, 1760], 0.1, 0.22);
}
// 点数の横に出す言葉：下がったときは数字を出さず、ベストを並べる
const swingUpText = (s) => (s.up > 0 ? `<em class="up">前回から +${s.up}点</em>` : '');
const swingBestText = (s) => (s.overall != null && s.overall >= s.best && s.up > 0 ? '<em class="sw-best new">ベスト更新！</em>' : `<em class="sw-best">ベスト ${s.best}点</em>`);
// ホーム：ようこその下の小さなカード（採点があるときだけ）
function swingHomeCard(rows) {
  const [cur] = rows || []; const s = swingSum(cur);
  if (!s) return '';
  setTimeout(() => swingLevelUpCheck(rows), 300);
  const next = s.focus?.[0];
  return `<a class="sw-home" href="#/swing">
    ${swingGhost(s, swingLowestP(s), 'small')}
    <span class="swh-body"><small>あなたのスイング採点・${fmtMD(cur.scored_on)}</small>
      <span class="swh-lv">${esc(SWING_LEVELS[s.level][0])}</span>
      <span class="swh-total"><small>総合点</small><b style="--c:${swingTier(s.overall ?? 0).glow}">${s.overall ?? '—'}</b>点${s.up > 0 ? `<em class="up">+${s.up}</em>` : ''}</span>
      ${s.gained?.length ? `<span class="swh-low">✓ できるようになった項目 <b>${s.gained.length}</b></span>` : next ? `<span class="swh-low">次は：${esc(next.p || '')} ${esc(next.easy.slice(0, 18))}${next.easy.length > 18 ? '…' : ''}</span>` : ''}
    </span><i class="swh-go" aria-hidden="true">›</i></a>`;
}
// 会員：スイング採点の画面
async function viewSwing(id) {
  const p = state.profile;
  const all = await loadSwingScores(p.id, 30);
  const empty = (msg, href = '', btn = '') => header('スイング採点', 'menu') + `<div class="content">${emptyBox('📊', msg, href, btn)}</div>` + memberNav('menu');
  if (all === null) return empty('スイング採点は準備中です。');
  const rows = all.filter(swingSum);
  const i = Math.max(0, id ? rows.findIndex((r) => r.id === id) : 0);
  const cur = rows[i]; const s = swingSum(cur);
  if (!s) return empty('まだスイング採点はありません。<br>送っていただいた動画をもとに、コーチが P1〜P10 の場面ごとにチェックします。', '#/submit', '動画を送る');
  const ids = [...new Set(Object.values(cur.drills || {}).filter(Boolean))];
  const drills = ids.length ? await sb.from('drills').select('id, title, code').in('id', ids).then((r) => r.data || [], () => []) : [];
  state.swing = { cur, s, drills, sel: state.swing?.cur?.id === cur.id ? state.swing.sel : swingLowestP(s) };
  const lv = s.level;
  const goal = s.goal;
  const shortGot = new Set(rows.flatMap((r) => swingSum(r).short || []));
  const legend = [[0, '0〜39% これから伸ばしたいところ'], [40, '40〜59%'], [60, '60〜74%'], [75, '75〜89%'], [90, '90〜100%']];
  if (i === 0) setTimeout(() => swingLevelUpCheck(rows), 300);
  // やること：中間目標の項目 → コーチの「これから直していきたいところ」→ あと少し、を1つにまとめる（同じ文は1回だけ）
  const todo = []; const seen = new Set();
  const add = (c, tag) => { const k = `${c.p}|${c.easy}`; if (seen.has(k)) { const t0 = todo.find((x) => `${x.p}|${x.easy}` === k); if (t0 && tag && !t0.tags.includes(tag)) t0.tags.push(tag); return; } seen.add(k); todo.push({ ...c, tags: tag ? [tag] : [] }); };
  (goal?.plan || []).forEach((c) => add(c, c.req ? '必須' : c.near ? 'あと少し' : ''));
  (s.focus || []).forEach((c) => add(c, 'コーチから'));
  (s.near || []).forEach((c) => add(c, 'あと少し'));
  const commented = new Set();
  const todoHtml = todo.slice(0, 6).map((c, k) => {
    const d = c.p && drills.find((x) => x.id === cur.drills?.[c.p]);
    const cm = c.p && cur.comments?.[c.p] && !commented.has(c.p) ? (commented.add(c.p), cur.comments[c.p]) : '';
    const tags = c.tags.map((t) => `<em class="${t === '必須' ? 'req' : t === 'あと少し' ? 'near' : 'coach'}">${t}</em>`).join('');
    const head = `<span class="swx-n">${k + 1}</span><span>${c.p ? `<small>${esc(c.p)} ${esc(swingPName(c.p))}${tags}</small>` : (tags ? `<small>${tags}</small>` : '')}<b>${esc(c.easy)}</b></span>`;
    return `<div class="swx-item">${c.p ? `<button type="button" class="swx-head" data-action="swing-pick" data-p="${c.p}">${head}</button>` : `<div class="swx-head">${head}</div>`}
      ${cm ? `<p class="swx-c"><b>コーチより：</b>${esc(cm)}</p>` : ''}
      ${d ? `<a class="swd-drill" href="#/drills"><span><small>おすすめドリル</small><b>${esc(d.code ? `${d.code} ` : '')}${esc(d.title)}</b></span><i aria-hidden="true">›</i></a>` : ''}</div>`;
  }).join('');
  return header('スイング採点', 'menu') + `<div class="content sw-page">
    <section class="sw-head">
      <small>${fmtDate(cur.scored_on)}の採点・最終目標</small>
      <h1>総合点 <span class="sw-sub">ゴルファー全体の中での今の位置</span></h1>
      <div class="sw-total"><span class="sw-lv">${esc(SWING_LEVELS[lv][0])}</span><b>${s.overall ?? '—'}</b><span>点</span></div>
      <div class="sw-meta">${swingUpText(s)}${swingBestText(s)}</div>
      <div class="sw-break"><span>スイング <b>${s.total ?? '—'}</b></span><span>飛距離 <b>${s.dist ?? '未入力'}</b></span></div>
      ${s.overall != null ? swingLevelBar(s.overall, lv) : ''}
    </section>
    <section class="sw-todo">
      <small>やること</small>
      ${goal ? `<h2>${esc(goal.name)} を目指そう <span>総合点 あと <b>${goal.need}</b> 点${goal.reqCount ? `・必須 ${goal.reqCount}つ` : ''}</span></h2>` : '<h2>この形をキープしよう</h2>'}
      ${todo.length ? `<p class="swx-lead">上から順に、ひとつずつ取り組んでいきましょう。</p>${todoHtml}` : '<p class="swx-lead">今はすべての場面がよくできています。</p>'}
      ${goal ? `<p class="swt-note">「必須」がついた項目と、上のほうの項目ができれば、${esc(goal.name)} に届く目安です。</p>` : ''}
    </section>
    <h2 class="sw-h">スイング全体の色分け <small>P〇を押すと、その場面の説明が出ます</small></h2>
    <div class="sw-stage">${swingMap(s, state.swing.sel)}</div>
    <button type="button" class="btn-block btn-sub sw-save" data-action="swing-save">📥 色分けの絵を画像で保存</button>
    <div class="sw-legend mini" aria-label="色の見方">${[[0, '赤'], [40, '黄'], [60, '緑'], [75, '青'], [90, '虹']].map(([n, l]) => `<span><i style="background:${swingTier(n).bg}"></i>${l}</span>`).join('')}<button type="button" class="sw-legend-link" data-action="swing-legend">色の見方 ›</button></div>
    <div id="sw-detail">${swingDetail()}</div>
    <details class="sw-scenes"><summary>🎞 10の場面でチェック <small>シルエットで1つずつ見る</small></summary>
      <div class="sw-stage" id="sw-stage">${swingGhost(s, state.swing.sel)}</div>
      <div class="sw-ps" role="group" aria-label="場面を選ぶ" id="sw-ps">${swingPButtons(s, state.swing.sel)}</div>
      <div id="sw-detail2">${swingDetail()}</div>
    </details>
    ${s.gained?.length ? `<section class="sw-gain"><b>🎉 今回できるようになったこと</b>${s.gained.map((c) => `<span>✓ ${esc(c.p)} ${esc(c.easy)}</span>`).join('')}</section>` : ''}
    ${cur.note ? `<div class="sw-note"><b>コーチより</b><p class="pre">${esc(cur.note)}</p></div>` : ''}
    <h2 class="sw-h">ショートゲームのバッジ <small>アプローチ・バンカーの動画でコーチが確認します</small></h2>
    <div class="sw-short">${SWING_SHORT.map((b) => `<div class="${shortGot.has(b.id) ? 'got' : ''}"><span>${b.ic}</span><b>${esc(b.title)}</b><small>${shortGot.has(b.id) ? '獲得！' : esc(b.text)}</small></div>`).join('')}</div>
    <details class="sw-more" id="sw-more"><summary>くわしく見る <small>色の見方・レベル・これまでの採点など</small></summary>
      <h3 class="sw-h sm" id="sw-more-legend">色の見方（場面ごとに取れた点数の割合）</h3>
      <div class="sw-legend">${legend.map(([n, l]) => { const t = swingTier(n); return `<span><i style="background:${t.bg}"></i>${t.name}　${l}</span>`; }).join('')}</div>
      <h3 class="sw-h sm">スイングレベル</h3>
      <div class="sw-levels">${SWING_LEVELS.map(([name, min], k) => `<span class="${k === lv ? 'on' : ''}">${esc(name)}<small>${min}〜</small></span>`).join('')}</div>
      ${rows.length > 1 ? `<h3 class="sw-h sm">これまでの採点</h3><div class="sw-hist">${rows.slice(0, 12).map((r) => { const x = swingSum(r); return `<a href="#/swing/${r.id}" class="${r.id === cur.id ? 'on' : ''}"><span>${fmtMD(r.scored_on)}</span><b style="color:${swingTier(x.overall ?? 0).glow}">${x.overall ?? '—'}</b><small>${esc(SWING_LEVELS[x.level]?.[0] || '')}</small></a>`; }).join('')}</div>` : ''}
      <h3 class="sw-h sm">4つのパターン <small>それぞれの範囲で取れた点数の割合</small></h3>
      ${(s.patterns || []).map(({ name, pct }) => { const t = swingTier(pct ?? 0); return `<div class="sw-pat"><div><b>${esc(name)}</b><span>${pct ?? '—'}<small>%・${pct == null ? '未採点' : t.name}</small></span></div><div class="sw-bar"><i style="width:${pct ?? 0}%;background:${t.bg}"></i></div></div>`; }).join('')}
      <h3 class="sw-h sm">点数のしくみ</h3>
      <p class="muted small">総合点は、スイング点（80％）と飛距離（20％）で出しています。飛距離は、動画を送るときに入力していただいた推定飛距離と、初回カウンセリングで決めた目標飛距離をもとにしています。中級者1から上は、点数のほかに、そのレベルで必ずできてほしい項目（必須）があります。</p>
      <p class="muted small">スイング点は、オルタイムゴルフの店舗と同じ基準で、P1〜P10 の場面ごとにコーチが採点しています（100点満点）。毎回の添削で、送っていただいた動画をもとに付け直します。</p>
    </details>
  </div>` + memberNav('menu');
}
// 「これから直していきたいところ」：採点基準（項目の一覧・配点）は見せず、「どこを直して、何を練習するか」だけを出す
function swingFixCard(cur, s, drills) {
  const list = s.focus || [];
  if (!list.length) return '<section class="sw-fix"><h2>これから直していきたいところ</h2><p>今はすべての場面がよくできています。この形をキープしましょう。</p></section>';
  return `<section class="sw-fix"><h2>これから直していきたいところ</h2><p class="swx-lead">ひとつずつ、できるところから取り組んでいきましょう。</p>${list.map((c, k) => {
    const d = c.p && drills.find((x) => x.id === cur.drills?.[c.p]);
    if (!c.p) return `<div class="swx-item"><div class="swx-head"><span class="swx-n">${k + 1}</span><span><b>${esc(c.easy)}</b></span></div></div>`;
    return `<div class="swx-item"><button type="button" class="swx-head" data-action="swing-pick" data-p="${c.p}"><span class="swx-n">${k + 1}</span><span><small>${esc(c.p)} ${esc(swingPName(c.p))}</small><b>${esc(c.easy)}</b></span></button>
      ${cur.comments?.[c.p] ? `<p class="swx-c"><b>コーチより：</b>${esc(cur.comments[c.p])}</p>` : ''}
      ${d ? `<a class="swd-drill" href="#/drills"><span><small>おすすめドリル</small><b>${esc(d.code ? `${d.code} ` : '')}${esc(d.title)}</b></span><i aria-hidden="true">›</i></a>` : ''}</div>`;
  }).join('')}</section>`;
}
function swingPButtons(s, sel) {
  return SWING_P.map(([id, name]) => {
    const pct = s?.p?.[id] ?? null; const t = swingTier(pct ?? 0); const on = id === sel;
    return `<button type="button" data-action="swing-pick" data-p="${id}" aria-pressed="${on}" aria-label="${id} ${esc(name)}（${pct == null ? '未採点' : t.name}）" class="${on ? 'on' : ''}" style="--bg:${pct == null ? '#e6e0d0' : t.bg};--fg:${pct == null ? '#55524a' : t.fg}">${id}</button>`;
  }).join('');
}
function swingDetail() {
  const { cur, s, drills, sel } = state.swing;
  const pct = s.p?.[sel] ?? null; const t = swingTier(pct ?? 0);
  const d = drills.find((y) => y.id === cur.drills?.[sel]);
  const fix = s.pfix?.[sel] || [];
  return `<section class="sw-detail">
    <div class="swd-top"><b>${sel}</b><span>${esc(swingPName(sel))}</span><em class="swd-tier" style="--bg:${pct == null ? '#e6e0d0' : t.bg};--fg:${pct == null ? '#55524a' : t.fg}">${pct == null ? '未採点' : t.name}</em></div>
    ${fix.length ? `<div class="swd-fix"><small>この場面で直していきたいところ</small>${fix.map((x) => `<p>・${esc(x)}</p>`).join('')}</div>` : '<p class="swd-good">この場面はよくできています 👍</p>'}
    ${cur.comments?.[sel] ? `<p class="swd-comment"><b>コーチより：</b>${esc(cur.comments[sel])}</p>` : ''}
    ${d ? `<a class="swd-drill" href="#/drills"><span><small>おすすめドリル（これまでにもらったドリルから）</small><b>${esc(d.code ? `${d.code} ` : '')}${esc(d.title)}</b></span><i aria-hidden="true">›</i></a>` : ''}
  </section>`;
}

// ===== スタッフ：スイング採点をつける（前回のチェックが入った状態から、変わったところだけ直して保存）=====
// 動画を送るときに入力された推定飛距離から、ドライバーと7番アイアン（換算）の直近3回の中央値を出す
//   アイアンは1番手ちがうごとに10ヤードとして7番に換算（PW＝10番、AW＝11番、SW＝12番として数える。度数のウェッジ・FW・UT は使わない）
function swingDistFromSubs(subs) {
  const ironNo = (club) => { const m = /^(\d)I$/.exec(club || ''); return m ? Number(m[1]) : { PW: 10, AW: 11, SW: 12 }[club] || null; };
  const med = (a) => { if (!a.length) return null; const b = a.slice(0, 3).sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const ok = (subs || []).filter((x) => Number(x.est_distance) > 0);
  return {
    driver: med(ok.filter((x) => x.club === 'ドライバー').map((x) => Number(x.est_distance))),
    iron7: med(ok.filter((x) => ironNo(x.club)).map((x) => Number(x.est_distance) + (ironNo(x.club) - 7) * 10)),
  };
}
const swingIsCustom = (row) => swingIsV2(row) && (row.scores.focus || []).some((x) => x && (x.id || x.text));
// スタッフの決まり（採点画面のいちばん上に出す）
const SWING_STAFF_RULES = [
  '初回カウンセリングで、目標飛距離（ドライバー・7番アイアン）を必ず決めて入力する（決めないと、総合点の中身が人によって変わってしまう）',
  'はじめての採点は、正面と後方の両方の動画で全部の項目を見る。2回目からは、送られた動画で見られる項目だけ付け直す',
  '迷ったら「できていない」にする（厳しめにそろえる）',
  '「惜しい」は、あと少しでできそうな項目だけに付ける（点数には入らない）',
  '必須の免除は、身体的な特徴（ケガ・痛み、体の柔らかさ・体格、年齢・体力）でどうしてもできない場合だけ。苦手なだけの項目は免除しない',
  '採点基準（チェック項目と配点）はオルタイム独自のもの。お客様や外部に見せない',
];
async function viewSwingAdmin(memberId, again = false) {
  const back = `admin/member/${memberId}`;
  const hasCriteria = await loadSwingCriteria();
  if (!state.staffNames) state.staffNames = await sb.from('profiles').select('id, name').eq('role', 'admin').then((r) => Object.fromEntries((r.data || []).map((x) => [x.id, x.name])), () => ({}));
  const [m, rows, lessons, recv, subDist, priv] = await Promise.all([
    must(sb.from('profiles').select('id, name').eq('id', memberId).maybeSingle()),
    sb.from('swing_scores').select('*').eq('member_id', memberId).order('scored_on', { ascending: false }).order('created_at', { ascending: false }).limit(20)
      .then((r) => (r.error ? null : r.data || []), () => null),
    sb.from('lessons').select('id, title, lesson_date').eq('member_id', memberId).order('lesson_date', { ascending: false }).limit(20).then((r) => r.data || [], () => []),
    // その会員に届いたドリル（レッスン・ロードマップ）
    Promise.all([
      sb.from('lesson_drills').select('drills(id, title, code), lessons!inner(member_id)').eq('lessons.member_id', memberId).then((r) => (r.data || []).map((x) => x.drills), () => []),
      sb.from('roadmap_items').select('drills(id, title, code)').eq('member_id', memberId).then((r) => (r.data || []).map((x) => x.drills), () => []),
    ]).then(([a, b]) => [...new Map([...a, ...b].filter(Boolean).map((d) => [d.id, d])).values()]),
    // 推定飛距離（データベースの設定前は空）
    sb.from('submissions').select('club, est_distance, created_at').eq('member_id', memberId).order('created_at', { ascending: false }).limit(30)
      .then((r) => (r.error ? null : swingDistFromSubs(r.data)), () => null),
    // 必須の免除（スタッフだけが読める）
    sb.from('swing_private').select('exempt').eq('member_id', memberId).maybeSingle().then((r) => (r.error ? undefined : r.data?.exempt || []), () => undefined),
  ]);
  if (!m) return header('スイング採点', back) + '<div class="content"><div class="empty">会員が見つかりません</div></div>' + adminNav('admin/members');
  const sqlNote = (file) => `<div class="content"><div class="notice warn-box">スイング採点のデータベースがまだ設定されていません。Supabase の SQL Editor で <b>${file}</b> を実行してください。</div></div>`;
  if (rows === null) return header('スイング採点', back) + sqlNote('supabase/migrations/20261223000000_swing_scores.sql') + adminNav('admin/members');
  if (priv === undefined || !hasCriteria) return header('スイング採点', back) + sqlNote('supabase/migrations/20261225000000_swing_criteria_private.sql と、採点基準の登録用のSQL（橋本さんの手元にあるもの）') + adminNav('admin/members');
  // 結果（summary）のない採点があれば、ここで作り直す
  if (!again && rows.some((r) => swingIsV2(r) && !swingSum(r))) { await swingRecompute(memberId, priv); return viewSwingAdmin(memberId, true); }
  const last = rows.find(swingIsV2);
  state.swingAdmin = { memberId, last, priv };
  const ch = swingChecks(last);
  const near = new Set(last?.scores?.near || []);
  // いま続いている免除だけ（終わった免除は、過去の採点のために残してある）
  const exPrev = new Map((priv || []).filter((x) => x?.id && !x.ended_on).map((x) => [x.id, x]));
  const reqIds = swingReqUpTo(SWING_EXEMPT_UPTO);
  const tg = last?.scores?.target || {};
  const dd = { driver: subDist?.driver ?? last?.scores?.dist?.driver ?? '', iron7: subDist?.iron7 ?? last?.scores?.dist?.iron7 ?? '' };
  const noTarget = !(tg.driver > 0 || tg.iron7 > 0);
  return header(`スイング採点：${m.name || ''}`, back) + `<div class="content wide">
    <details class="sw-rules card"${last ? '' : ' open'}><summary><b>📋 スタッフの決まり</b></summary><ol>${SWING_STAFF_RULES.map((x) => `<li>${esc(x)}</li>`).join('')}</ol></details>
    ${noTarget ? '<div class="notice warn-box">目標飛距離がまだ入っていません。初回カウンセリングで決めて、下の「飛距離」の欄に入れてください。</div>' : ''}
    <p class="page-lead">店舗の可視化カルテと同じ項目です。「できている」項目にチェックを付けてください。${last ? `前回（${fmtDate(last.scored_on)}）のチェックが入っているので、<b>送られた動画で見られる項目だけ</b>付け直してください。` : 'はじめての採点は、正面と後方の両方の動画で、全部の項目を見てください。'}迷ったら「できていない」にします。</p>
    <form class="card form sw-form" data-form="swing-score" data-member="${m.id}">
      <div class="sw-form-top">
        <label>採点日<input type="date" name="scored_on" value="${today()}" required></label>
        <label>レッスン（任意）<select name="lesson_id"><option value="">—</option>${lessons.map((l, k) => `<option value="${l.id}"${k === 0 ? ' selected' : ''}>${fmtMD(l.lesson_date)} ${esc(l.title)}</option>`).join('')}</select></label>
      </div>
      <div class="swc-total" aria-live="polite">スイング点 <b id="swc-sum">${last ? swingTotal(last) : 0}</b>　総合点 <b id="swc-all">—</b>　<span id="swc-lv"></span></div>
      <div class="swf-dist${noTarget ? ' warn' : ''}">
        <b>飛距離（総合点の20％）</b>
        <p class="muted small" style="margin:2px 0 6px">目標飛距離は初回カウンセリングで決めた数字です。推定飛距離は、会員が動画を送るときに入力した数字の直近3回の中央値${subDist ? '' : '（推定飛距離の入力欄はデータベースの設定後に使えます）'}です。明らかにおかしいときは直してください。目標か推定が空欄なら、飛距離は総合点に入りません。</p>
        <div class="swf-dist-grid">
          <span></span><span>目標</span><span>推定</span>
          <span>ドライバー</span><input type="number" name="t_driver" min="50" max="400" inputmode="numeric" value="${esc(String(tg.driver ?? ''))}" placeholder="例：230"><input type="number" name="e_driver" min="20" max="400" inputmode="numeric" value="${esc(String(dd.driver))}" placeholder="—">
          <span>7番アイアン</span><input type="number" name="t_iron7" min="30" max="300" inputmode="numeric" value="${esc(String(tg.iron7 ?? ''))}" placeholder="例：140"><input type="number" name="e_iron7" min="10" max="300" inputmode="numeric" value="${esc(String(dd.iron7))}" placeholder="—">
        </div>
      </div>
      ${SWING_P.map(([id, name]) => `<details class="swc-p"${!last || id === 'P1' ? ' open' : ''}>
        <summary><b>${id}</b><span>${esc(name)}</span><em data-swc-p="${id}">${last ? swingPPts(last, id).got : 0}/${SWING_MAX[id]}</em></summary>
        ${[...new Set(SWING_CHECK.filter((c) => c.p === id).map((c) => c.part))].map((part) => `<div class="swc-part">${esc(part)}</div>
          ${SWING_CHECK.filter((c) => c.p === id && c.part === part).map((c) => `<div class="swc-row"><label class="swc-item"><input type="checkbox" name="chk" value="${c.id}" data-pts="${c.pts}" data-p="${c.p}"${ch.has(c.id) ? ' checked' : ''}><span>${esc(c.text)}${swingReqLevel(c.id) != null && swingReqLevel(c.id) <= SWING_EXEMPT_UPTO ? `<em class="swc-req">${esc(SWING_LEVELS[swingReqLevel(c.id)][0])}〜必須</em>` : ''}<small class="swc-easy">お客様には：${esc(c.easy)}</small></span><em>${c.pts}点</em></label><label class="swc-near"><input type="checkbox" name="near" value="${c.id}"${near.has(c.id) ? ' checked' : ''}>惜しい</label></div>`).join('')}`).join('')}
        <div class="swg-more">
          <label>コメント（会員に表示・任意）<textarea name="c_${id}" rows="2" maxlength="300" placeholder="例：右肘が体から離れています。わきを締めたまま下ろしましょう">${esc(last?.comments?.[id] || '')}</textarea></label>
          <label>おすすめドリル（この会員に届いたドリルから）<select name="d_${id}"><option value="">—</option>${recv.map((d) => `<option value="${d.id}"${last?.drills?.[id] === d.id ? ' selected' : ''}>${esc(d.code ? `${d.code} ` : '')}${esc(d.title)}</option>`).join('')}</select></label>
        </div></details>`).join('')}
      <details class="swc-p"><summary><b>⛳</b><span>アプローチ・バンカー（バッジ・点数には入りません）</span></summary>
        ${SWING_SHORT.map((b) => `<label class="swc-item"><input type="checkbox" name="chk" value="${b.id}"${ch.has(b.id) ? ' checked' : ''}><span>${b.ic} ${esc(b.text)}</span></label>`).join('')}
      </details>
      <details class="swf-exempt"${exPrev.size ? ' open' : ''}><summary><b>必須の免除</b> <span class="muted small">身体的な特徴でどうしてもできない場合だけ</span><span class="swf-mode${exPrev.size ? ' on' : ''}" id="swf-ex-mode">${exPrev.size ? `免除あり（${exPrev.size}）` : 'なし'}</span></summary>
        <p class="muted small" style="margin:4px 0 8px">ケガ・痛み、体の柔らかさ・体格、年齢・体力で、どうしてもできない項目だけ免除できます。<b>苦手なだけの項目は免除しません</b>（「これから直していきたいところ」に入れてください）。免除しても点数は入らず、レベルの条件から外れるだけです。1人${SWING_EXEMPT_MAX}項目まで、上級者1までのレベルに効きます。3か月ごとに見直します。会員の画面には「免除」とは出ません。理由とメモはスタッフだけが見られます。</p>
        ${reqIds.map((rid) => {
          const c = SWING_CHECK.find((x) => x.id === rid); if (!c) return ''; const pv = exPrev.get(rid); const expired = pv?.until && pv.until < today();
          return `<div class="swe-row${pv ? ' on' : ''}"><label class="swc-item"><input type="checkbox" name="ex" value="${rid}"${pv && !expired ? ' checked' : ''}><span>${esc(rid)} ${esc(c.text)}<em class="swc-req">${esc(SWING_LEVELS[swingReqLevel(rid)][0])}〜必須</em>
              ${pv ? `<small class="swc-easy">${expired ? `<b class="swe-exp">見直しの期限が切れています（${fmtDate(pv.until)}）。続けるならチェックし直してください</b>` : `免除中：${fmtDate(pv.until)} まで${pv.by ? `・${esc((state.staffNames || {})[pv.by] || 'スタッフ')}` : ''}`}</small>` : ''}</span></label>
            <div class="swe-why"><select name="ex_r_${rid}" aria-label="${rid} の免除の理由"><option value="">理由を選ぶ</option>${SWING_EXEMPT_REASONS.map(([v, l]) => `<option value="${v}"${pv?.reason === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
              <input name="ex_m_${rid}" maxlength="200" value="${esc(pv?.memo || '')}" placeholder="具体的に（例：右肩の手術歴があり、トップで肘が上がらない）"></div></div>`;
        }).join('')}
      </details>
      <div class="swf-focus">
        <b>これから直していきたいところ（会員の画面のいちばん目立つところに出ます）</b> <span class="swf-mode" id="swf-mode"></span>
        <p class="muted small" style="margin:2px 0 6px">「自動」のままなら、点数の低い場面から、まだできていない項目を3つ自動で出します。選んだときは、選んだものだけを出します。言い方は、そのままでも、書き換えてもかまいません。</p>
        ${[0, 1, 2].map((k) => {
          const cur = (swingIsV2(last) && last.scores.focus?.[k]) || {};
          const sel = cur.id || (cur.text ? '__free' : '');
          return `<div class="swf-row"><span class="swx-n">${k + 1}</span>
            <select name="f_id_${k}" aria-label="${k + 1}つ目の項目"><option value="">自動</option><option value="__free"${sel === '__free' ? ' selected' : ''}>自由に書く</option>
              ${SWING_P.map(([pid, pname]) => `<optgroup label="${pid} ${esc(pname)}">${SWING_CHECK.filter((c) => c.p === pid).map((c) => `<option value="${c.id}"${sel === c.id ? ' selected' : ''}>${esc(c.easy)}</option>`).join('')}</optgroup>`).join('')}</select>
            <input name="f_text_${k}" maxlength="120" value="${esc(cur.text || '')}" placeholder="言い方を変える・自由に書く（任意）"></div>`;
        }).join('')}
      </div>
      <label for="sw-note">全体のコメント（任意・会員に表示）</label>
      <textarea id="sw-note" name="note" rows="3" maxlength="1000">${esc(last?.note || '')}</textarea>
      <button class="btn-block btn-gold" type="submit">採点を保存して会員に表示する</button>
    </form>
    ${rows.length ? `<div class="section-title"><h2>これまでの採点</h2></div><div class="card">${rows.map((r) => { const x = swingSum(r); return `<div class="list-item small"><span>${fmtDate(r.scored_on)}　スイング点 <b>${x?.total ?? '—'}</b>・総合点 <b>${x?.overall ?? '—'}</b>${x ? `・${esc(SWING_LEVELS[x.level][0])}` : ''}${swingIsCustom(r) ? ' <span class="swf-mode on">✎ カスタム中</span>' : ''}</span><button type="button" class="btn-sm btn-sub" data-action="swing-del" data-id="${r.id}" data-member="${m.id}">削除</button></div>`; }).join('')}</div>` : ''}
  </div>` + adminNav('admin/members');
}
function swingFocusMode(f) {
  const custom = [0, 1, 2].some((k) => f[`f_id_${k}`]?.value);
  const el = f.querySelector('#swf-mode'); if (!el) return;
  el.textContent = custom ? '✎ カスタム中' : '自動';
  el.classList.toggle('on', custom);
  f.querySelector('.swf-focus')?.classList.toggle('custom', custom);
}
// 入力中の内容から、採点の行と同じ形を作る（総合点・レベルの計算に使う）
function swingFormRow(f) {
  const num = (n) => { const v = Number(f[n]?.value); return v > 0 ? Math.round(v) : null; };
  return { scored_on: f.scored_on?.value || today(), scores: { v: 2, checks: [...f.querySelectorAll('input[name="chk"]:checked')].map((x) => x.value),
    near: [...f.querySelectorAll('input[name="near"]:checked')].map((x) => x.value),
    target: { driver: num('t_driver'), iron7: num('t_iron7') }, dist: { driver: num('e_driver'), iron7: num('e_iron7') } } };
}
const swingFormExempt = (f) => [...f.querySelectorAll('input[name="ex"]:checked')].map((x) => ({ id: x.value }));
// 入力中：チェックを付け外しするたびに、場面の点数・スイング点・総合点・レベルを出し直す
function swingFormSum(f) {
  const got = {}; let sum = 0;
  f.querySelectorAll('input[name="chk"][data-pts]:checked').forEach((x) => { const n = Number(x.dataset.pts); sum += n; got[x.dataset.p] = (got[x.dataset.p] || 0) + n; });
  f.querySelector('#swc-sum').textContent = sum;
  const row = swingFormRow(f); const ex = swingExemptOn(swingFormExempt(f), row.scored_on);
  const prevLv = swingSum(state.swingAdmin?.last)?.level ?? null;
  const lv = swingNextLevel(row, prevLv, ex); const ptsLv = swingLevelOf(swingOverall(row) ?? 0); const miss = swingReqMissing(row, ptsLv, ex);
  f.querySelector('#swc-all').textContent = swingOverall(row) ?? '—';
  f.querySelector('#swc-lv').textContent = `（${SWING_LEVELS[lv][0]}${miss.length ? `・点数は${SWING_LEVELS[ptsLv][0]}だが必須があと${miss.length}つ` : ''}）`;
  f.querySelectorAll('[data-swc-p]').forEach((e) => { e.textContent = `${got[e.dataset.swcP] || 0}/${SWING_MAX[e.dataset.swcP]}`; });
}
document.addEventListener('change', (ev) => {
  const f = ev.target.closest?.('.sw-form'); if (!f) return;
  if (['chk', 'near', 'ex', 't_driver', 't_iron7', 'e_driver', 'e_iron7', 'scored_on'].includes(ev.target.name)) swingFormSum(f);
  if (/^f_id_/.test(ev.target.name)) swingFocusMode(f);
  if (ev.target.name === 'ex') {
    const n = f.querySelectorAll('input[name="ex"]:checked').length;
    const el = f.querySelector('#swf-ex-mode'); if (el) { el.textContent = n ? `免除あり（${n}）` : 'なし'; el.classList.toggle('on', !!n); }
    ev.target.closest('.swe-row')?.classList.toggle('on', ev.target.checked);
  }
});

// 動画を送る：1画面ずつ順番に進む（動画 → クラブ → 撮影方向 → お悩み → 確認・送信）
// 送信の途中で止まった動画があるか（再開できる送信の記録が、この端末に残っている）。C5
// 再開できるのは24時間まで（保存先の決まり）。それより古い記録は消して、案内も出さない（⑪）
function tusLeftover() {
  try {
    const limit = Date.now() - 24 * 3600000;
    return Object.keys(localStorage).filter((k) => k.startsWith('tus::')).some((k) => {
      let t = 0; try { t = Date.parse(JSON.parse(localStorage.getItem(k) || '{}').creationTime || '') || 0; } catch { /* 読めない記録 */ }
      if (t && t >= limit) return true;
      localStorage.removeItem(k); return false;
    });
  } catch { return false; }
}
const WIZ_STEPS = ['動画を選ぶ', 'クラブを選ぶ', '撮影方向を選ぶ', 'お悩み・質問', '確認して送る'];
function submitWizard(myClubs, videoLeft = null) {
  const h = state.handoff;
  const clubs = myClubs.length ? [...myClubs, 'その他'] : DEFAULT_CLUB_OPTIONS;
  const last = { club: local.get('atg-last-club'), angle: local.get('atg-last-angle') };
  const pick = (field, value, inner, cls = '') => `<button type="button" class="wiz-pick ${cls}${value === last[field] ? ' last' : ''}" data-action="wiz-pick" data-field="${field}" data-value="${esc(value)}">${inner}${value === last[field] ? '<em>前回</em>' : ''}</button>`;
  return `<div class="wiz hidden" id="wiz" role="dialog" aria-modal="true" aria-labelledby="wiz-title" data-step="1">
  <form class="wiz-box form" data-form="submit">
    <div class="wiz-head">
      <button type="button" class="wiz-back" data-action="wiz-back" aria-label="前へ戻る">‹</button>
      <div class="wiz-ttl"><small id="wiz-count">1 / ${WIZ_STEPS.length}</small><b id="wiz-title">${WIZ_STEPS[0]}</b></div>
      <button type="button" class="wiz-close" data-action="wiz-close" aria-label="閉じる">×</button>
    </div>
    <div class="wiz-dots" aria-hidden="true">${WIZ_STEPS.map((_, i) => `<i data-dot="${i + 1}"></i>`).join('')}</div>
    <input type="hidden" name="club"><input type="hidden" name="angle"><input type="hidden" name="use_handoff" value="">

    <section class="wiz-step" data-step="1">
      <p class="wiz-lead">コーチに送るスイング動画を選んでください。</p>
      ${h ? `<button type="button" class="wiz-big" data-action="wiz-use-handoff"><span class="wb-ic">📹</span>
          <span><b>SwingFrame で撮った動画を提出する</b><small>${new Date(h.ts).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}・${formatBytes(h.blob.size)}</small></span></button>
        <video class="swing-video wiz-handoff-preview" controls playsinline muted src="${URL.createObjectURL(h.blob)}"></video>
        <button type="button" class="link" data-action="handoff-clear">この動画は使わない</button>` : ''}
      <input id="video" name="video" type="file" accept="video/*" class="visually-hidden">
      <label class="wiz-big" for="video"><span class="wb-ic">🎞</span>
        <span><b>${h ? 'ほかの動画を選ぶ' : '動画を選ぶ・撮影する'}</b><small>スマホのカメラロールから選ぶか、その場で撮影できます</small></span></label>
      <a class="wiz-sf" href="${SWINGFRAME_URL}">SwingFrame で撮影する ›</a>
      <button type="button" class="link wiz-guide" data-action="shoot-guide">撮り方の見本を見る</button>
      ${tusLeftover() ? '<p class="notice small">送信の途中で止まった動画があります。同じ動画をもう一度選んで送ると、続きから送ります。</p>' : ''}
    </section>

    <section class="wiz-step" data-step="2" hidden>
      <div class="wiz-chosen" id="wiz-chosen"></div>
      <p class="wiz-lead">打ったクラブを選んでください。</p>
      <div class="wiz-grid">${clubs.map((c) => pick('club', c, `<b>${esc(c)}</b>`)).join('')}</div>
      ${myClubs.length ? '' : '<p class="tip">アカウントの<a href="#/account/clubs">「Myクラブセッティング」</a>を登録すると、お使いのクラブから選べるようになります。</p>'}
    </section>

    <section class="wiz-step" data-step="3" hidden>
      <p class="wiz-lead">どちらから撮影しましたか？</p>
      <div class="wiz-angles">
        ${pick('angle', '正面', '<img src="img/guide-front.jpg" alt=""><b>正面から</b><small>体の前（おなか側）から</small>', 'angle')}
        ${pick('angle', '後方', '<img src="img/guide-dtl.jpg" alt=""><b>後方から</b><small>打つ方向の真後ろから</small>', 'angle')}
      </div>
      ${pick('angle', 'その他', '<b>その他の向き</b>', 'wide')}
    </section>

    <section class="wiz-step" data-step="4" hidden>
      <p class="wiz-lead">お悩みや質問を書いてください。<span class="muted small">（書かなくても送れます）</span></p>
      <label class="wiz-dist" for="est_distance">このクラブの推定飛距離 <span class="muted small">（だいたいで大丈夫です・書かなくても送れます）</span>
        <span><input id="est_distance" name="est_distance" type="number" inputmode="numeric" min="10" max="400" placeholder="例：150"> ヤード</span></label>
      <textarea id="question" name="question" rows="6" maxlength="2000" placeholder="例：最近ドライバーが右に出ます。前回の課題はだいぶできるようになりました。">${esc(h?.note || '')}</textarea>
      <p class="voice-hint small muted">🎙 文字を打つのが大変なときは、キーボードの<b>マイクのボタン</b>を押して話すと、そのまま文字になります。</p>
      <button type="button" class="btn-block btn-cat cat-video" data-action="wiz-next">確認へ進む ›</button>
    </section>

    <section class="wiz-step" data-step="5" hidden>
      <p class="wiz-lead">この内容で送ります。</p>
      <dl class="wiz-sum" id="wiz-sum"></dl>
      ${videoLeft ? `<p class="wiz-use">動画の添削の回数を1回使います（残り ${videoLeft}回 → ${videoLeft - 1}回）</p>` : ''}
      <div id="upload-progress" class="hidden" aria-live="polite">
        <div class="between small"><span>送信中…</span><span id="upload-percent">0%</span></div>
        <div class="meter"><i id="upload-bar" style="width:0%"></i></div>
        <p class="muted small" style="margin:6px 0 0">送信が終わるまで、この画面を閉じないでください。</p>
      </div>
      <p id="upload-error" class="error small" role="alert" hidden></p>
      <button class="btn-block btn-gold" type="submit">動画を送信する</button>
    </section>
  </form></div>`;
}
let wizPreviewUrl = null;
function wizGo(n) {
  const w = document.getElementById('wiz');
  if (!w) return;
  const f = w.querySelector('form');
  if (n === 5) {
    const file = f.video.files[0];
    const name = file ? `${file.name}（${formatBytes(file.size)}）` : 'SwingFrame で撮った動画';
    document.getElementById('wiz-sum').innerHTML = [['動画', esc(name)], ['クラブ', esc(f.club.value)], ...(Number(f.est_distance?.value) > 0 ? [['推定飛距離', `${esc(String(Math.round(Number(f.est_distance.value))))}ヤード`]] : []), ['撮影方向', esc(f.angle.value)],
      ['お悩み・質問', f.question.value.trim() ? `<span class="pre">${esc(f.question.value.trim())}</span>` : '<span class="muted">なし</span>']]
      .map(([k, v], i) => `<div><dt>${k}</dt><dd>${v}</dd><button type="button" class="link" data-action="wiz-goto" data-step="${[1, 2, 3, 4][i]}">変更</button></div>`).join('');
  }
  w.dataset.step = n;
  w.querySelectorAll('.wiz-step').forEach((sec) => { sec.hidden = Number(sec.dataset.step) !== n; });
  w.querySelectorAll('[data-dot]').forEach((d) => d.classList.toggle('on', Number(d.dataset.dot) <= n));
  document.getElementById('wiz-title').textContent = WIZ_STEPS[n - 1];
  document.getElementById('wiz-count').textContent = `${n} / ${WIZ_STEPS.length}`;
  w.querySelector('.wiz-back').style.visibility = n === 1 ? 'hidden' : '';
  w.querySelector('.wiz-box').scrollTop = 0;
}
function openWizard() {
  const w = document.getElementById('wiz');
  if (!w) return;
  w.classList.remove('hidden');
  document.body.classList.add('wiz-open');
  wizGo(1);
}
// 動画を選んだときの確かめ（docs/案内文の一覧.md の C2・C3・C11）
const VIDEO_MAX_SEC = 50; // 送れる動画の長さの上限（秒）
// 動画の長さ（秒）。読めない形式のときは null（そのときは確かめずに進める）
function videoDuration(file) {
  return new Promise((res) => {
    const v = document.createElement('video'); const url = URL.createObjectURL(file); let done = false;
    const end = (d) => { if (done) return; done = true; URL.revokeObjectURL(url); res(d); };
    v.preload = 'metadata'; v.muted = true;
    v.onloadedmetadata = () => end(Number.isFinite(v.duration) && v.duration > 0 ? v.duration : null);
    v.onerror = () => end(null);
    setTimeout(() => end(null), 5000);
    v.src = url;
  });
}
const videoKey = (file) => `${file.name}|${file.size}|${file.lastModified}`;
async function checkChosenVideo(file) {
  if (file.type && !file.type.startsWith('video/')) { toast('選んだファイルは動画ではないようです。スイングの動画を選んでください。', true); return false; }
  const sec = await videoDuration(file);
  if (sec && sec > VIDEO_MAX_SEC + 0.5) {
    await confirmDialog({
      title: `動画が${Math.round(sec)}秒あります`,
      body: `<p>スイングの前後を切って、<b>${VIDEO_MAX_SEC}秒以内</b>にしてからお送りください。</p>
        <p class="small"><b>iPhone</b>：「写真」で動画を開く →「編集」→ 下の帯の左右の端を動かして、スイングの前後を切る →「完了」</p>
        <p class="small"><b>Android</b>：「フォト」や「ギャラリー」で動画を開く →「編集」→ 長さを調整して保存</p>
        <p class="small muted">SwingFrame で撮ると、スイングの前後だけが自動で残ります。</p>`,
      ok: 'わかった', cancel: '閉じる',
    });
    return false;
  }
  if (local.get('atg-last-sent') === videoKey(file)) {
    return confirmDialog({ title: 'さっき送った動画と同じようです', body: '<p>このまま、もう一度送りますか？</p>', ok: 'このまま送る', cancel: '選び直す' });
  }
  return true;
}
// 撮り方の見本（C10）
async function showShootGuide() {
  await confirmDialog({
    title: '撮り方の見本',
    body: `<div class="shoot-guide"><figure><img src="img/guide-front.jpg" alt="正面から撮った見本"><figcaption><b>正面から</b>体の前（おなか側）から。体全体とクラブが入るように</figcaption></figure>
      <figure><img src="img/guide-dtl.jpg" alt="後方から撮った見本"><figcaption><b>後方から</b>打つ方向の真後ろから。手の高さくらいにスマホを置く</figcaption></figure></div>
      <ul class="small"><li>スマホは縦向きで、動かないように置く</li><li>頭の上から足元まで、クラブも入るように</li><li>動画の長さは${VIDEO_MAX_SEC}秒まで（スイングの前後を切ると送りやすい）</li></ul>`,
    ok: 'わかった', cancel: '閉じる',
  });
}

// 選んだ動画を、クラブを選ぶ画面の上に小さく表示する
function wizShowChosen(file) {
  const box = document.getElementById('wiz-chosen');
  if (!box) return;
  if (wizPreviewUrl) { URL.revokeObjectURL(wizPreviewUrl); wizPreviewUrl = null; }
  const src = file ? (wizPreviewUrl = URL.createObjectURL(file)) : state.handoff ? URL.createObjectURL(state.handoff.blob) : '';
  box.innerHTML = src ? `<video src="${src}" muted playsinline preload="metadata"></video><span>${file ? esc(file.name) : 'SwingFrame で撮った動画'}<button type="button" class="link" data-action="wiz-goto" data-step="1">選び直す</button></span>` : '';
}

// 次の毎月1日（「12月1日」のように）
function nextMonthFirst() {
  const d = new Date(); d.setMonth(d.getMonth() + 1, 1);
  return `${d.getMonth() + 1}月1日`;
}
async function viewSubmit() {
  const p = state.profile;
  const myClubs = p.clubs || [];
  const pc = planCredits(p.plan);
  const rows = pc ? await loadCredits(p.id, { self: true }) : null;
  const cr = rows ? creditSummary(rows) : null;
  const usage = cr ? `<div class="card credit-card"><div class="between"><span>動画を送れる残り</span><b>${cr.video.length} 回</b></div>
      ${cr.video.length ? `<p class="small credit-exp">${expiryText(cr.video)}（期限が近いものから使います）</p>` : ''}
      ${creditDetails(rows)}</div>` : '';
  if (cr && !cr.video.length) {
    return header('撮影・提出') + `<div class="content">${usage}
      <div class="card limit">
        <b>動画を送れる回数が残っていません</b>
        <p>次は<b>${nextMonthFirst()}</b>に、動画${pc.video}回分が付与されます（毎月1日）。それより前に送りたい場合は、追加でお送りいただけます。</p>
        <p class="limit-price">追加は1回5,500円（プランの方のみ）</p>
        <p class="muted small"><a href="#/concierge">コンシェルジュサポート</a>で、ご用件の「回数の追加」を選んでお送りください。お支払いの確認後、コーチが回数を追加すると、この画面から送れるようになります。</p>
        <a class="btn btn-block btn-gold" href="#/concierge">コンシェルジュサポートで申し込む</a>
        ${lineBtn('LINEで申し込む')}
      </div>
    </div>` + memberNav('submit');
  }
  return header('撮影・提出') + `<div class="content">
    <p class="page-lead">撮影したスイング動画をコーチに送るページです。送ると、コーチが解説（レッスン）を作って返します。</p>
    ${usage}
    <a class="shoot-cta" href="${SWINGFRAME_URL}"><span class="ico" aria-hidden="true">●</span>
      <span><b>SwingFrame で撮影する</b><small>ガイドに合わせて撮影。撮ったあと再生画面の「⛳ コーチへ」を押すと、そのままここに届きます</small></span><i aria-hidden="true">›</i></a>
    <div class="notice">正面または後方から、全身とクラブが入るように撮影してください。<a href="#/guide">撮り方ガイドを見る</a><br>送った動画は<b>${RETENTION_LABEL}</b>保存され、その後自動で削除されます。<b>お気に入り（3つまで）</b>にした動画は消えずに残せます。</div>
    <button type="button" class="btn-block btn-gold send-start" data-action="wiz-open">${icon('video')} 撮影・提出をはじめる</button>
    ${submitWizard(myClubs, cr ? cr.video.length : null)}
  </div>` + memberNav('submit');
}

// レッスンのカード（動画あり・練習の進み具合・NEW が一目で分かる）
function lessonCard(l) {
  const yt = l.video_url ? youtubeId(l.video_url) : null;
  return `<a class="lesson-card${l.read_at ? '' : ' unread'}" href="#/lesson/${l.id}">
    <div class="lc-top"><span class="lc-date">${mmdd(l.lesson_date)}に届いた解説</span>${newBadge(l)}</div>
    <h3>${esc(l.title)}</h3>
    ${l.point ? `<p class="lc-point">${esc(l.point)}</p>` : ''}
    ${yt ? `<div class="lc-video">
        <img src="https://i.ytimg.com/vi/${yt}/hqdefault.jpg" alt="" loading="lazy" onerror="this.remove()">
        <span class="lc-play" aria-hidden="true"></span>
        <span class="lc-video-label">▶ コーチの解説動画を見る</span>
      </div>` : ''}
    ${l.coach_video_path && !l.coach_video_deleted_at ? '<div class="lc-coachvid">🎙 音声と線のコーチ解説動画つき</div>' : ''}
    <div class="lc-foot">${practiceProgress(l)}<span class="go">${yt ? 'レッスンの詳細' : 'レッスンを見る'} <i aria-hidden="true">›</i></span></div>
  </a>`;
}
function keepLabel(s) {
  if (s.favorite_at && !s.video_deleted_at) return '★ お気に入り（自動では消えません）';
  const left = daysLeft(videoExpiry(s.created_at));
  return s.video_deleted_at || left === 0 ? '保存期間終了' : `あと${left}日見られます`;
}
// 1回の相談を1枚のカードにまとめる：何の相談か（クラブ・角度・相談内容）と今の状態を一番上に、
// その下に ① 送った動画 → ② コーチの解説 の順で並べる。どの解説がどの動画への答えかが一目で分かる
const mmdd = (d) => { const t = String(d).slice(0, 10).split('-'); return `${Number(t[1])}/${Number(t[2])}`; };
function caseStatus(lessons) {
  if (!lessons.length) return '<span class="case-st wait"><i aria-hidden="true"></i>コーチが確認中</span>';
  if (lessons.some((l) => !l.read_at)) return '<span class="case-st new">解説が届きました</span>';
  return '<span class="case-st done">✓ 解説あり</span>';
}
function swingPair(s, lessons) {
  const unread = lessons.some((l) => !l.read_at);
  return `<article class="case${lessons.length ? '' : ' waiting'}${unread ? ' unread' : ''}">
    <div class="case-head">
      <span class="case-title"><span class="case-date">${mmdd(s.created_at)}</span>${esc(s.club || 'スイング')}<small>・${esc(s.angle || '')}</small></span>
      ${caseStatus(lessons)}
    </div>
    ${s.question ? `<p class="case-q"><b>相談</b>${esc(s.question)}</p>` : ''}
    <a class="case-mine" href="#/submission/${s.id}">
      <span class="case-n" aria-hidden="true">1</span>
      <span class="pair-icon" aria-hidden="true">▶</span>
      <span class="grow"><b>あなたのスイング</b>${s.favorite_at && !s.video_deleted_at ? ' <span class="pill fav-pill">★ お気に入り</span>' : ''}${s.quota_exempt ? ' <span class="pill quota-free">回数外</span>' : ''}<br>
        <span class="muted small">${mmdd(s.created_at)}に送信・${keepLabel(s)}</span></span>
      <span class="pair-go" aria-hidden="true">›</span>
    </a>
    <div class="case-coach">
      <div class="case-label"><span class="case-n" aria-hidden="true">2</span><b>コーチの解説</b></div>
      ${lessons.length ? lessons.map(lessonCard).join('')
        : '<div class="pair-wait"><span class="dot" aria-hidden="true"></span>確認中です。解説が届くとここに表示され、お知らせします。</div>'}
    </div>
  </article>`;
}
// 動画なしでコーチから直接届いたレッスン
function looseCase(l) {
  return `<article class="case${l.read_at ? '' : ' unread'}">
    <div class="case-head"><span class="case-title"><span class="case-date">${mmdd(l.lesson_date)}</span>コーチからのレッスン</span>${caseStatus([l])}</div>
    <div class="case-coach">${lessonCard(l)}</div>
  </article>`;
}
const monthLabel = (iso) => `${iso.slice(0, 4)}年${Number(iso.slice(5, 7))}月`;

async function viewHistory() {
  const p = state.profile;
  const [lessons, subs] = await Promise.all([
    must(sb.from('lessons').select('*').eq('member_id', p.id).order('lesson_date', { ascending: false }).order('created_at', { ascending: false })),
    must(sb.from('submissions').select('*').eq('member_id', p.id).order('created_at', { ascending: false }).limit(200)),
  ]);
  // 送った動画ごとにレッスンをまとめ、動画のないレッスン（コーチから直接届いたもの）も並べる
  const bySub = new Map(subs.map((s) => [s.id, []]));
  const loose = [];
  lessons.forEach((l) => (bySub.has(l.submission_id) ? bySub.get(l.submission_id).push(l) : loose.push(l)));
  const items = [
    ...subs.map((s) => ({ date: s.created_at.slice(0, 10), club: s.club, html: swingPair(s, bySub.get(s.id)) })),
    ...loose.map((l) => ({ date: String(l.lesson_date), club: '', html: looseCase(l) })),
  ].sort((x, y) => (x.date < y.date ? 1 : x.date > y.date ? -1 : 0));

  const clubs = [...new Set(subs.map((s) => s.club).filter(Boolean))];
  const filter = clubs.includes(state.historyClub) ? state.historyClub : '';
  const shown = filter ? items.filter((it) => it.club === filter) : items;
  let month = '';
  const list = shown.map((it) => {
    const m = monthLabel(it.date);
    const head = m !== month ? `<h3 class="month">${m}</h3>` : '';
    month = m;
    return head + it.html;
  }).join('');

  return header('レッスン・送った動画') + `<div class="content wide">
    <p class="page-lead">1枚のカードが1回の相談です。<b>① あなたのスイング</b> と、それへの <b>② コーチの解説</b> がセットになっています。</p>
    <p class="muted small" style="margin:0 0 8px">新しい順に並んでいます。送った動画は送信から${RETENTION_LABEL}見られます。お気に入り（3つまで）にした動画は、そのあとも消えません。</p>
    ${clubs.length > 1 ? `<div class="filter-chips" role="group" aria-label="クラブで絞り込む">
      ${[['', 'すべて'], ...clubs.map((c) => [c, c])].map(([v, label]) => `<button type="button" data-action="history-filter" data-club="${esc(v)}" class="${filter === v ? 'on' : ''}" aria-pressed="${filter === v}">${esc(label)}</button>`).join('')}
    </div>` : ''}
    ${list ? `<div class="history-list">${list}</div>` : (filter ? '<div class="empty">このクラブの動画はまだありません</div>' : emptyBox('🎬', 'まだ履歴はありません。<br>送った動画と、届いたレッスンがここにたまっていきます。'))}
    ${items.length ? '' : '<a class="btn btn-block btn-gold" href="#/submit">撮影・提出へ</a>'}
  </div>` + memberNav('history');
}

// コーチの文章を読みやすく整形する（空行で段落、「・」などで始まる行は箇条書き、箇条書き直前の短い行は小見出し）
const BULLET = /^[・•●◆■\-*]\s*/;
// ---------- お知らせ（スタッフ → 会員全体） ----------
const ANN_KIND = { update: ['アップデート', 'video'], apology: ['お詫び', 'celebrate'], info: ['お知らせ', 'help'], question: ['アンケート', 'score'] };
const annTag = (k) => `<span class="ann-tag cat-${(ANN_KIND[k] || ANN_KIND.info)[1]}">${(ANN_KIND[k] || ANN_KIND.info)[0]}</span>`;
// まだ確認していないお知らせ（入会より前に送られたものは出さない）
async function loadAnnouncements(p) {
  const [list, reads] = await Promise.all([
    sb.from('announcements').select('*').eq('active', true).order('created_at').then((r) => r.data || [], () => []),
    sb.from('announcement_reads').select('announcement_id').eq('member_id', p.id).then((r) => r.data || [], () => []),
  ]);
  const done = new Set(reads.map((x) => x.announcement_id));
  return list.filter((a) => !done.has(a.id) && a.created_at >= p.created_at && (a.audience === 'all' || isActive(p)));
}
function viewAnnouncement() {
  const q = state.annQueue; const a = q[0];
  const choices = a.choices || [];
  return `<div class="content ann-page">
    <div class="ann-card card">
      <div class="ann-head">${annTag(a.kind)}<span class="muted small">${fmtDate(a.created_at)}${q.length > 1 ? `・${q.length}件のうち1件目` : ''}</span></div>
      <h1>${esc(a.title)}</h1>
      ${a.body ? `<div class="ann-body">${richText(a.body)}</div>` : ''}
      <form class="form" data-form="ann-ack" data-id="${a.id}">
        ${choices.length ? `<fieldset class="ann-choices"><legend>あてはまるものを選んでください</legend>${choices.map((c, i) => `<label class="ann-choice"><input type="radio" name="choice" value="${esc(c)}"${i === 0 ? ' required' : ''}><span>${esc(c)}</span></label>`).join('')}</fieldset>` : ''}
        ${a.allow_comment ? '<label for="ann-comment">ひと言あればどうぞ（任意）</label><textarea id="ann-comment" name="comment" rows="3" maxlength="1000"></textarea>' : ''}
        <button class="btn-block btn-gold" type="submit">${choices.length ? '回答して進む' : '確認しました'}</button>
      </form>
    </div>
    <p class="muted small center">確認すると、次からは表示されません。あとから「メニュー」→「お知らせ」で見返せます。</p>
  </div>`;
}
async function viewNotices() {
  const p = state.profile;
  const [list, reads] = await Promise.all([
    sb.from('announcements').select('*').eq('active', true).order('created_at', { ascending: false }).then((r) => r.data || [], () => []),
    sb.from('announcement_reads').select('announcement_id, choice').eq('member_id', p.id).then((r) => r.data || [], () => []),
  ]);
  const ans = new Map(reads.map((x) => [x.announcement_id, x.choice]));
  const mine = list.filter((a) => a.created_at >= p.created_at && (a.audience === 'all' || isActive(p)));
  return header('お知らせ', 'menu') + `<div class="content">
    <p class="page-lead">運営からのお知らせ（アップデート・お詫びなど）です。</p>
    ${mine.length ? mine.map((a) => `<details class="card ann-past"><summary><span>${annTag(a.kind)} <b>${esc(a.title)}</b></span><span class="muted small">${fmtDate(a.created_at)}</span></summary>
      ${a.body ? `<div class="ann-body">${richText(a.body)}</div>` : ''}${ans.get(a.id) ? `<p class="small muted">あなたの回答：${esc(ans.get(a.id))}</p>` : ''}</details>`).join('') : emptyBox('📣', 'お知らせはまだありません。')}
  </div>` + myNav('menu');
}
async function viewAnnounceAdmin() {
  const [list, reads, people] = await Promise.all([
    sb.from('announcements').select('*').order('created_at', { ascending: false }).then((r) => r, (e) => ({ error: e })),
    sb.from('announcement_reads').select('announcement_id, member_id, choice, comment, read_at').then((r) => r.data || [], () => []),
    must(sb.from('profiles').select('id, name, role, plan, subscription_status, access_until, created_at')),
  ]);
  if (list.error) return header('お知らせを送る', 'admin/dashboard') + '<div class="content"><div class="error">データベースの設定（20261102000000_announcements_feedback.sql）がまだのため使えません。</div></div>' + adminNav('admin/dashboard');
  const members = people.filter((m) => m.role !== 'admin');
  const nameOf = new Map(people.map((m) => [m.id, m.name || '（名前未設定）']));
  const byAnn = reads.reduce((a, x) => a.set(x.announcement_id, [...(a.get(x.announcement_id) || []), x]), new Map());
  const card = (a) => {
    const rs = byAnn.get(a.id) || [];
    const target = members.filter((m) => m.created_at <= a.created_at && (a.audience === 'all' || isActive(m))).length;
    const tally = (a.choices || []).map((c) => [c, rs.filter((x) => x.choice === c).length]);
    const comments = rs.filter((x) => x.comment);
    return `<div class="card ann-admin${a.active ? '' : ' off'}">
      <div class="between"><span>${annTag(a.kind)} <b>${esc(a.title)}</b>${a.active ? '' : ' <span class="pill mute">取り下げ済み</span>'}</span><span class="muted small">${fmtShort(a.created_at)}</span></div>
      <p class="small" style="margin:6px 0">確認 <b>${rs.length}</b> / ${target}名（${a.audience === 'all' ? '全員' : '契約中の会員'}）</p>
      ${tally.length ? `<div class="ann-tally">${tally.map(([c, n]) => `<div><span>${esc(c)}</span><b>${n}</b><i style="width:${rs.length ? Math.round((n / rs.length) * 100) : 0}%"></i></div>`).join('')}</div>` : ''}
      ${comments.length ? `<details><summary class="small">ひと言 ${comments.length}件</summary>${comments.map((x) => `<p class="small"><b>${esc(nameOf.get(x.member_id) || '')}</b>：${esc(x.comment)}</p>`).join('')}</details>` : ''}
      ${a.body ? `<details><summary class="small">本文を見る</summary><div class="ann-body small">${richText(a.body)}</div></details>` : ''}
      ${a.active ? `<button type="button" class="btn-sm btn-sub" data-action="ann-stop" data-id="${a.id}" data-title="${esc(a.title)}">取り下げる</button>` : ''}
    </div>`;
  };
  return header('お知らせを送る', 'admin/dashboard') + `<div class="content wide"><div class="cols"><div class="col-main">
    <p class="page-lead">会員全体にアプリでお知らせを送ります。送ると、会員がアプリを開いたときに必ずこの内容の画面を通ります（確認すると次からは出ません）。</p>
    <form class="card form" data-form="ann-create">
      <label for="ann-kind">種類</label>
      <select id="ann-kind" name="kind">${Object.entries(ANN_KIND).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('')}</select>
      <label for="ann-title">見出し</label><input id="ann-title" name="title" maxlength="80" required placeholder="例：アプリを新しくしました">
      <label for="ann-body">本文</label><textarea id="ann-body" name="body" rows="6" maxlength="3000" placeholder="例：レッスンの画面が見やすくなりました。&#10;・送った動画とコーチの解説が1枚のカードに&#10;・コマ送りが長押しで連続に"></textarea>
      <label for="ann-choices">選んで答えてもらう（任意・1行に1つ）</label>
      <textarea id="ann-choices" name="choices" rows="3" maxlength="500" placeholder="例：使いたい&#10;どちらでもない&#10;使わない"></textarea>
      <label class="switch small"><input type="checkbox" name="allow_comment"><span>ひと言の自由記入欄を出す</span></label>
      <label for="ann-aud">送る相手</label>
      <select id="ann-aud" name="audience"><option value="active">契約中の会員</option><option value="all">登録している全員</option></select>
      <p class="muted small" style="margin:0">これから入会する人には、送った日より前のお知らせは出ません。</p>
      <button class="btn-block btn-gold" type="submit">📣 お知らせを送る</button>
    </form>
  </div><div class="col-side">
    <div class="section-title"><h2>送ったお知らせ</h2></div>
    ${list.data.length ? list.data.map(card).join('') : '<div class="card muted">まだ送っていません。</div>'}
  </div></div></div>` + adminNav('admin/dashboard');
}

// ---------- メモ（会員が自分で書く。コーチも見られる） ----------
async function viewMemo() {
  const p = state.profile;
  const list = await sb.from('member_memos').select('*').eq('member_id', p.id).order('created_at', { ascending: false }).limit(200).then((r) => (r.error ? null : r.data || []), () => null);
  return header('メモ', 'menu') + `<div class="content">
    <p class="page-lead">練習で気づいたこと、レッスンで覚えておきたいこと、ラウンドの反省などを自由に書いておけます。</p>
    ${list === null ? '<div class="card muted">ただいま準備中です。</div>' : `
    <form class="card form" data-form="memo-add">
      <label for="memo-body">新しいメモ</label>
      <textarea id="memo-body" name="body" rows="4" maxlength="2000" required placeholder="例：アプローチは右足体重のまま打つと、ざっくりしにくい"></textarea>
      <button class="btn-block" type="submit">メモを残す</button>
      <p class="muted small" style="margin:0">書いたメモはコーチも見ることができます（レッスンの参考にさせていただきます）。</p>
    </form>
    ${list.length ? `<div class="section-title"><h2>書いたメモ</h2><span class="muted small">${list.length}件・新しい順</span></div>
    ${list.map((n) => `<div class="card memo-item">
      <p class="pre">${esc(n.body)}</p>
      <div class="note-foot"><span class="muted small">${fmtShort(n.created_at)}${n.updated_at && n.updated_at.slice(0, 16) !== n.created_at.slice(0, 16) ? '（直しました）' : ''}</span>
        <button type="button" class="link" data-action="memo-edit" data-id="${n.id}">直す</button>
        <button type="button" class="link" data-action="memo-delete" data-id="${n.id}">削除</button></div>
      <form class="form memo-edit" data-form="memo-save" data-id="${n.id}" hidden>
        <textarea name="body" rows="4" maxlength="2000" required aria-label="メモを直す">${esc(n.body)}</textarea>
        <div class="row" style="gap:8px;justify-content:flex-end"><button type="button" class="btn-sm btn-sub" data-action="memo-edit" data-id="${n.id}">やめる</button><button class="btn-sm" type="submit">保存する</button></div>
      </form></div>`).join('')}` : '<p class="muted small center">まだメモはありません。</p>'}`}
  </div>` + myNav('menu');
}

// ---------- 不具合・ご要望（会員 → スタッフ） ----------
const FB_KIND = { bug: '不具合', request: 'ご要望', other: 'その他' };
async function viewFeedback() {
  const p = state.profile;
  // 送った内容は、送ってから1か月（30日）たつと会員の画面には出さない（スタッフ側の記録は残る）
  const mine = await sb.from('feedback').select('*').eq('member_id', p.id).gte('created_at', isoDaysFrom(-30)).order('created_at', { ascending: false }).limit(20).then((r) => r.data || [], () => null);
  return header('不具合・ご要望', 'menu') + `<div class="content">
    <p class="page-lead">アプリの不具合や「こうなったらいいな」を送ってください。いただいた内容はスタッフが確認し、改善に使わせていただきます。</p>
    ${mine === null ? '<div class="card muted">ただいま準備中です。お急ぎの場合は LINE でお問い合わせください。</div>' : `
    <form class="card form" data-form="feedback-send">
      <label>種類</label>
      <div class="fb-kinds">${Object.entries(FB_KIND).map(([k, l], i) => `<label class="fb-kind"><input type="radio" name="kind" value="${k}"${i === 0 ? ' checked' : ''}><span>${l}</span></label>`).join('')}</div>
      <label for="fb-body">内容</label>
      <textarea id="fb-body" name="body" rows="6" maxlength="2000" required placeholder="例：レッスンの画面で動画が再生されません。&#10;（どの画面で・何をしたら・どうなったか を書いていただくと助かります）"></textarea>
      <p class="muted small" style="margin:0">不具合を調べるため、お使いの端末の種類も一緒に送られます。</p>
      <button class="btn-block" type="submit">送る</button>
    </form>
    ${mine.length ? `<div class="section-title"><h2>送った内容</h2><span class="muted small">送ってから1か月表示されます</span></div>${mine.map((f) => `<div class="card fb-item">
      <div class="between"><span><span class="pill">${FB_KIND[f.kind] || ''}</span> <span class="muted small">${fmtDate(f.created_at)}</span></span>${f.status === 'done' ? '<span class="pill ok">対応しました</span>' : '<span class="pill mute">確認中</span>'}</div>
      <p class="pre small">${esc(f.body)}</p>${f.status === 'open' ? `<div class="fb-cancel"><button type="button" class="link" data-action="feedback-cancel" data-id="${f.id}">送った内容を取り消す</button></div>` : ''}${f.reply ? `<div class="fb-reply"><b>スタッフより</b><p class="pre">${esc(f.reply)}</p></div>` : ''}</div>`).join('')}` : ''}`}
    <p class="muted small">アプリの使い方などで、すぐにお返事が必要なときは<a href="#/concierge">コンシェルジュサポート</a>からどうぞ。</p>
  </div>` + myNav('menu');
}
async function viewFeedbackAdmin() {
  const res = await sb.from('feedback').select('*, profiles(name)').order('created_at', { ascending: false }).limit(200).then((r) => r, (e) => ({ error: e }));
  if (res.error) return header('不具合・要望', 'admin/dashboard') + '<div class="content"><div class="error">データベースの設定（20261102000000_announcements_feedback.sql）がまだのため使えません。</div></div>' + adminNav('admin/dashboard');
  const open = res.data.filter((f) => f.status === 'open'); const done = res.data.filter((f) => f.status !== 'open');
  const item = (f) => `<div class="card fb-item${f.status === 'open' ? ' open' : ''}">
    <div class="between"><span>${f.status === 'open' ? '<span class="pill fb-new">未対応</span> ' : ''}<span class="pill fb-k-${esc(f.kind)}">${FB_KIND[f.kind] || ''}</span> ${f.member_id ? memberLink(f.member_id, f.profiles?.name) : '（退会済み）'}</span><span class="muted small">${fmtShort(f.created_at)}</span></div>
    <p class="pre">${esc(f.body)}</p>
    ${f.device ? `<details><summary class="small muted">端末の情報</summary><p class="small muted">${esc(f.device)}</p></details>` : ''}
    <form class="form" data-form="feedback-reply" data-id="${f.id}">
      <label class="small">会員への返事（任意・会員のアプリに表示されます）</label>
      <textarea name="reply" rows="2" maxlength="1000" placeholder="例：ご連絡ありがとうございます。修正しました。">${esc(f.reply || '')}</textarea>
      <div class="row" style="gap:8px">${f.status === 'open' ? '<button class="btn-sm btn-gold" type="submit" name="done" value="1">対応済みにする</button>' : '<button class="btn-sm btn-sub" type="submit">返事を保存</button>'}</div>
    </form></div>`;
  return header('不具合・要望', 'admin/dashboard') + `<div class="content">
    <p class="page-lead">会員がアプリから送った不具合・ご要望です。</p>
    <div class="section-title${open.length ? ' fb-open-title' : ''}"><h2>未対応（${open.length}件）</h2></div>
    ${open.length ? open.map(item).join('') : '<div class="card muted">未対応のものはありません。</div>'}
    ${done.length ? `<div class="section-title"><h2>対応済み</h2></div>${done.map(item).join('')}` : ''}
  </div>` + adminNav('admin/dashboard');
}

function richText(text) {
  return text.replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/).map((block) => {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    let html = ''; let para = []; let list = [];
    const flushPara = () => { if (para.length) html += `<p>${para.map(esc).join('<br>')}</p>`; para = []; };
    const flushList = () => { if (list.length) html += `<ul>${list.map((li) => `<li>${esc(li)}</li>`).join('')}</ul>`; list = []; };
    lines.forEach((line, i) => {
      if (BULLET.test(line)) { flushPara(); list.push(line.replace(BULLET, '')); return; }
      flushList();
      if (line.length <= 20 && !/[。．.!！?？、]$/.test(line) && BULLET.test(lines[i + 1] || '')) {
        flushPara(); html += `<h4>${esc(line)}</h4>`; return;
      }
      para.push(line);
    });
    flushPara(); flushList();
    return html;
  }).join('');
}
// 練習メニューを1行ずつ番号付きで表示。行末の「20球」「10回」などは量として右に出す
const practiceLines = (text) => (text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
// 練習のチェック数（例：練習 1/3）
function practiceProgress(l) {
  const total = practiceLines(l.practice).length;
  if (!total) return '';
  const done = (l.practice_done || []).filter((i) => i < total).length;
  return `<div class="practice-progress${done === total ? ' all' : ''}">練習 ${done}/${total}${done === total ? ' ✓ 完了' : ''}</div>`;
}
// lessonId を渡すと、会員が1行ずつチェックできる
function drillList(text, done = [], lessonId = null) {
  return `<ol class="drill">${practiceLines(text).map((line, i) => {
    const body = line.replace(/^(?:[①-⑳]|\d{1,2}[.)．）])\s*/, '');
    const m = body.match(/^(.+?)[\s　]+(\d+\s*(?:球|回|分|秒|本|セット|set))$/i);
    const on = done.includes(i);
    const inner = `<span class="n">${on ? '✓' : i + 1}</span><span class="t">${esc(m ? m[1] : body)}</span>${m ? `<span class="amt">${esc(m[2])}</span>` : ''}`;
    return lessonId
      ? `<li class="${on ? 'done' : ''}"><button type="button" class="drill-btn" data-action="toggle-practice" data-lesson="${esc(lessonId)}" data-index="${i}" aria-pressed="${on}">${inner}</button></li>`
      : `<li>${inner}</li>`;
  }).join('')}</ol>`;
}
const secTitle = (icon, label) => `<h2 class="sec-h"><i aria-hidden="true">${icon}</i>${label}</h2>`;
// 練習の進み具合バー（チェックするたびに伸びる）
function practiceBar(l) {
  const total = practiceLines(l.practice).length;
  const done = (l.practice_done || []).filter((i) => i < total).length;
  return `<div class="pbar-wrap${done === total ? ' all' : ''}"><div class="pbar" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}" aria-label="練習の進み具合"><i style="width:${total ? Math.round(done / total * 100) : 0}%"></i></div><b class="pbar-n">${done}/${total}</b></div>`;
}
// 自分の動画（今回）と、前回の動画・コーチの解説動画・ドリル動画を横に並べて見比べる
// cands：右側に出せる動画 [{ label, small, url }]（YouTube の動画はコマ送りできないので入れない）
function compareBlock(cands, cur, urls, ytCount = 0) {
  if (!cur || !urls[cur.video_path] || !cands.length) return '';
  const md = (iso) => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()}`; };
  const vid = (url, cls = '') => `<video class="swing-video${cls}" src="${esc(url)}#t=0.1" controls playsinline preload="metadata" muted></video>`;
  const one = (who) => `<span class="vt-group vt-step vt-mini" role="group" aria-label="${who}の動画だけコマ送り">
      <button type="button" data-action="cmp-one" data-dir="-1" aria-label="${who}の動画を1コマ戻す（長押しで連続）">◀</button>
      <button type="button" data-action="cmp-one" data-dir="1" aria-label="${who}の動画を1コマ進める（長押しで連続）">▶</button></span>`;
  const c0 = cands[0];
  const kinds = [...new Set(cands.map((c) => c.kind))];
  const kindLabel = { prev: '前回', coach: '解説', drill: 'ドリル' };
  return `<div class="cmp-box">
    <button type="button" class="cmp-open" data-action="cmp-toggle" aria-expanded="false">⇆ ${kinds.map((k) => kindLabel[k]).join('・')}の動画と見比べる<small>自分の動画と横に並べて、コマ送りで比べられます</small></button>
    <div class="cmp" hidden>
      ${cands.length > 1 ? `<div class="cmp-pick" role="group" aria-label="右に出す動画">${cands.map((c, i) => `<button type="button" data-action="cmp-pick" data-url="${esc(c.url)}" data-label="${esc(c.label)}" data-small="${esc(c.small)}" aria-pressed="${i === 0}" class="${i === 0 ? 'on' : ''}">${esc(c.label)}<small>${esc(c.small)}</small></button>`).join('')}</div>` : ''}
      <div class="cmp-grid">
        <figure><figcaption class="now">自分（今回） <small>${md(cur.created_at)}</small></figcaption>${vid(urls[cur.video_path])}${one('自分')}</figure>
        <figure class="cmp-right"><figcaption><span class="cmp-r-label">${esc(c0.label)}</span> <small class="cmp-r-small">${esc(c0.small)}</small></figcaption>${vid(c0.url)}${one('右')}</figure>
      </div>
      <div class="cmp-both" role="group" aria-label="2本まとめてコマ送り"><span class="vt-group vt-step">${stepButtons('cmp-step', '2本とも')}</span><small>2本いっしょに</small></div>
      <p class="muted small">それぞれをアドレスなど同じ姿勢に合わせてから「同時に再生」を押すと、違いがよくわかります。${ytCount ? '<br>YouTube の動画は、見比べには使えません。' : ''}</p>
      <div class="vid-tools" role="group" aria-label="2本まとめて操作">
        <span class="vt-group">${[[0.25, '¼'], [0.5, '½'], [1, '等速']].map(([r, l]) => `<button type="button" data-action="cmp-rate" data-rate="${r}" aria-pressed="${r === 1}" class="${r === 1 ? 'on' : ''}">${l}</button>`).join('')}</span>
        <span class="vt-group"><button type="button" data-action="cmp-play">▶ 同時に再生</button></span>
      </div>
    </div>
  </div>`;
}

async function viewLesson(id, back = 'history') {
  const l = await must(sb.from('lessons').select('*, submissions(id, club, angle, created_at, video_path, video_deleted_at, question)').eq('id', id).maybeSingle());
  if (!l) return header('レッスン詳細', back) + '<div class="content"><div class="empty">レッスンが見つかりません</div></div>';
  const cur = l.submissions;
  const mine = l.member_id === state.profile.id;
  // 同じクラブ・同じ撮影方向で、ひとつ前に送った動画（見比べ用）
  const prevP = cur?.club && cur.video_path && !cur.video_deleted_at ? sb.from('submissions').select('id, club, angle, created_at, video_path, video_deleted_at')
    .eq('member_id', l.member_id).eq('club', cur.club).eq('angle', cur.angle).lt('created_at', cur.created_at).is('video_deleted_at', null)
    .order('created_at', { ascending: false }).limit(1).then((r) => r.data?.[0] || null) : Promise.resolve(null);
  const linksP = must(sb.from('lesson_drills').select('sort_order, drills(*)').eq('lesson_id', l.id).order('sort_order'));
  // 残りはまとめて同時に取りに行く（動画とドリルの再生リンクは、それぞれ必要な情報が届きしだい続けて取る）
  const [prev, urls, links, drillUrls, rated, cvUrl] = await Promise.all([
    prevP,
    prevP.then((pv) => signedVideoUrls([cur, pv])),
    linksP,
    linksP.then((lk) => signedDrillUrls(lk.map((x) => x.drills).filter(Boolean))),
    sb.from('lesson_ratings').select('rating, comment').eq('lesson_id', l.id).maybeSingle(),
    coachVideoUrl(l),
    mine && !l.read_at ? sb.rpc('mark_lesson_read', { p_lesson: l.id }).then(({ error }) => { if (!error) state.unread = Math.max(0, state.unread - 1); }, () => {}) : null,
  ]);
  const drills = links.map((x) => x.drills).filter(Boolean);
  const hasCv = !!l.coach_video_path;
  const jumps = [(l.video_url || hasCv) && ['ls-video', '▶ 解説動画'], l.feedback && ['ls-fb', '✎ フィードバック'], l.practice && ['ls-practice', '✓ 練習'], cur && ['ls-mine', '◉ 送った動画']].filter(Boolean);
  return header('レッスン詳細', back) + `<div class="content wide lesson-page">
    <div class="blk" style="--o:0">
    <div class="lesson-head">
      <span class="date">${fmtDate(l.lesson_date)}</span>
      <h1>${esc(l.title)}</h1>
      ${l.point ? `<div class="diag"><span>今回の診断</span><p>${esc(l.point)}</p></div>` : ''}
      ${jumps.length > 1 ? `<nav class="ls-jump" aria-label="このページの中を移動">${jumps.map(([to, label]) => `<button type="button" data-action="jump" data-to="${to}">${label}</button>`).join('')}</nav>` : ''}
    </div>
    ${mine ? glossaryLink() : ''}
    </div>
  <div class="cols">
  <div class="col-main">
    <div class="blk" style="--o:1">
    ${l.video_url || hasCv ? `<section class="card lesson-sec" id="ls-video">${secTitle('▶', 'コーチの解説動画')}
        ${cvUrl ? coachVideoTag(cvUrl) : hasCv ? `<p class="muted small">保存期間（${COACH_VIDEO_RETENTION_LABEL}）を過ぎたため、解説動画は削除されました。下の文章のフィードバックはいつでも見られます。</p>` : ''}
        ${mine && cvUrl && 'coach_video_favorite_at' in l ? `<div class="fav-row">${l.coach_video_favorite_at
          ? `<button type="button" class="btn-sm fav-btn on" data-action="cv-fav" data-id="${l.id}" data-on="0">★ お気に入り中</button><span class="muted small">お気に入りの解説動画は、${COACH_VIDEO_RETENTION_LABEL}たっても消えません</span>`
          : `<button type="button" class="btn-sm fav-btn" data-action="cv-fav" data-id="${l.id}" data-on="1">☆ お気に入りにする</button><span class="muted small">解説動画は${COACH_VIDEO_RETENTION_LABEL}で消えます。お気に入りにすると残ります（3つまで）</span>`}</div>` : ''}
        ${l.video_url ? videoEmbed(l.video_url) : ''}</section>` : ''}
    </div>
    <div class="blk" style="--o:2">
    ${drills.length ? `<section class="card lesson-sec">${secTitle('◎', 'ドリル動画')}
        ${mine ? '<p class="muted small" style="margin:-4px 0 6px">ドリルは「ドリル」のページにもたまっていきます。契約中はいつでも見返せます。</p>' : ''}
        ${drills.map((d) => drillCard(d, drillUrls)).join('')}</section>` : ''}
    </div>
    <div class="blk" style="--o:5">
    ${cur ? `<section class="card lesson-sec" id="ls-mine">${secTitle('◉', '送った動画')}${swingVideo(cur, urls, { tools: true })}
        ${(() => {
          // 右に出せる動画：前回の動画（同じクラブ・同じ向き）・コーチの解説動画・ドリル動画（動画ファイルのもの）
          const md = (iso) => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()}`; };
          const cands = [
            ...(prev && urls[prev.video_path] ? [{ kind: 'prev', label: '前回', small: `${md(prev.created_at)}・${prev.club}`, url: urls[prev.video_path] }] : []),
            ...(cvUrl ? [{ kind: 'coach', label: '解説動画', small: 'コーチ', url: cvUrl }] : []),
            ...drills.filter((d) => d.video_path && drillUrls[d.video_path]).map((d) => ({ kind: 'drill', label: 'ドリル', small: d.title, url: drillUrls[d.video_path] })),
          ];
          const yt = (l.video_url ? 1 : 0) + drills.filter((d) => !d.video_path && d.video_url).length;
          return compareBlock(cands, cur, urls, yt);
        })()}
        ${mine ? `<a class="muted small" href="#/submission/${l.submission_id}">送った動画の詳細（保存期限など）›</a>` : ''}
        ${l.submissions.question ? `<div class="my-q"><span>送ったときのお悩み・質問</span><p class="pre">${esc(l.submissions.question)}</p></div>` : ''}</section>` : ''}
    </div>
  </div>
  <div class="col-side">
    <div class="blk" style="--o:3">
    ${l.feedback ? `<section class="card lesson-sec" id="ls-fb">${secTitle('✎', 'コーチからのフィードバック')}<div class="fb">${richText(l.feedback)}</div>
        ${mine ? '<button type="button" class="gl-inline" data-action="open-glossary">📖 わからない言葉は「用語集」で調べる ›</button>' : ''}</section>` : ''}
    </div>
    <div class="blk" style="--o:4">
    ${l.practice ? `<section class="card lesson-sec practice" id="ls-practice">${secTitle('✓', '次回までの練習')}
        ${mine ? '<p class="muted small" style="margin:-4px 0 4px">練習したらタップしてチェックしましょう。</p>' : ''}
        ${practiceBar(l)}
        ${drillList(l.practice, l.practice_done || [], mine ? l.id : null)}</section>` : ''}
    </div>
    <div class="blk" style="--o:6">
    ${mine && !rated.error ? ratingCard(l, rated.data)
      : !mine && rated.data ? `<section class="card lesson-sec">${secTitle('★', '会員の評価')}<p><b>${RATINGS.find(([v]) => v === rated.data.rating)?.slice(1).join(' ')}</b></p>${rated.data.comment ? `<p class="pre small">${esc(rated.data.comment)}</p>` : ''}</section>` : ''}
    </div>
  </div>
  </div>
  </div>` + (state.profile.role === 'admin' ? '' : memberNav('history'));
}

async function viewSubmission(id) {
  const sub = await must(sb.from('submissions').select('*').eq('id', id).maybeSingle());
  if (!sub) return header('送った動画', 'history') + '<div class="content"><div class="empty">動画が見つかりません</div></div>' + memberNav('history');
  const [lessons, urls] = await Promise.all([
    must(sb.from('lessons').select('*').eq('submission_id', sub.id).order('lesson_date', { ascending: false })),
    signedVideoUrls([sub]),
  ]);
  const expiry = videoExpiry(sub.created_at);
  const fav = !!sub.favorite_at;
  const deleted = sub.video_deleted_at || (!fav && daysLeft(expiry) === 0);
  const favOn = 'favorite_at' in sub && !sub.video_deleted_at && sub.member_id === state.profile.id;
  return header('送った動画', 'history') + `<div class="content">
    <div class="between"><div><div class="muted">送信日</div><b style="font-size:18px">${fmtDate(sub.created_at)}</b></div>
      <span>${sub.quota_exempt ? '<span class="pill quota-free">回数外</span> ' : ''}${sub.status === 'pending' ? '<span class="pill warn">確認待ち</span>' : '<span class="pill ok">解説済み</span>'}</span></div>
    ${sub.quota_exempt ? '<div class="notice quota-note">この動画は<b>提出回数に数えていません</b>（コーチ側で1本分を戻しました）。使った回数は戻っています。</div>' : ''}
    <div class="card">
      ${deleted ? `<p class="muted">保存期間（${RETENTION_LABEL}）を過ぎたため、動画は削除されました。</p>` : swingVideo(sub, urls)}
      <div class="list-item"><span class="muted">クラブ・撮影方向</span><span>${esc(sub.club)} / ${esc(sub.angle)}</span></div>
      <div class="list-item"><span class="muted">保存期限</span><span>${deleted ? '終了' : fav ? '★ お気に入りのため、自動では消えません' : `${fmtDate(expiry.toISOString())}（あと${daysLeft(expiry)}日）`}</span></div>
      ${favOn ? `<div class="fav-row">${fav
        ? `<button type="button" class="btn-sm fav-btn on" data-action="fav-off" data-id="${sub.id}" data-created="${sub.created_at}">★ お気に入り中</button><span class="muted small">お気に入りの動画は、3か月たっても消えません</span>`
        : `<button type="button" class="btn-sm fav-btn" data-action="fav-on" data-id="${sub.id}">☆ お気に入りにする</button><span class="muted small">お気に入りにすると、3か月たっても消えません（3つまで）</span>`}</div>` : ''}
    </div>
    ${sub.question ? `<div class="card"><b>送ったお悩み・質問</b><p class="pre" style="margin:6px 0 0">${esc(sub.question)}</p></div>` : ''}
    ${sub.status !== 'pending' ? '' : sub.cancel_requested_at
      ? `<div class="notice cancel-box"><b>取り消しを依頼中です</b>（${esc(fmtShort(sub.cancel_requested_at))}）<br>コーチが確認して削除すると、使った回数が1回戻ります。
          <button type="button" class="link" data-action="sub-cancel-withdraw" data-id="${sub.id}">依頼をやめる</button></div>`
      : `<div class="cancel-ask"><button type="button" class="btn-sm btn-sub" data-action="sub-cancel-request" data-id="${sub.id}">間違えて送った場合（取り消しを依頼）</button>
          <p class="muted small">コーチが確認する前なら取り消せます。削除されると、使った回数が1回戻ります。</p></div>`}
    <div class="section-title"><div><div class="eyebrow">Coach</div><h2>この動画への解説</h2></div></div>
    ${lessons.length ? lessons.map(lessonCard).join('')
      : '<div class="pair-wait"><span class="dot" aria-hidden="true"></span>コーチが確認中です。解説が届くと、ここと「レッスン」に表示され、メールでもお知らせします。</div>'}
  </div>` + memberNav('history');
}

// 削除の手続き中：元に戻すか、ログアウトするだけの画面
function viewDeletionPending() {
  const p = state.profile;
  return `<div class="auth-page"><div class="auth-card card">
    <h1 style="font-size:20px;margin:0 0 10px">アカウントの削除手続き中です</h1>
    <p><b>${fmtDate(deleteOn(p))}</b> に、アカウントと動画・レッスン・スコアなどの記録がすべて削除されます。</p>
    <p class="muted small">それまでは、下のボタンで元に戻せます（記録もそのまま残っています）。</p>
    <button class="btn-block btn-gold" data-action="account-restore">元に戻す（削除を取り消す）</button>
    <button class="btn-block btn-sub" data-action="logout" style="margin-top:10px">ログアウト</button>
  </div></div>`;
}

function viewAccount() {
  const p = state.profile;
  const admin = p.role === 'admin';
  const navHtml = admin ? adminNav('account') : isActive(p) ? memberNav('menu') : guestNav('account');
  return header('アカウント') + `<div class="content">
    <form class="card form" data-form="profile-name">
      <label for="name">お名前</label><input id="name" name="name" value="${esc(p.name)}" maxlength="50" required>
      <label>メールアドレス</label><div>${esc(p.email || state.session.user.email)}</div>
      <button class="btn-block btn-sub" type="submit">名前を保存</button>
    </form>
    ${admin ? '<div class="card"><span class="pill">ADMIN</span> 管理者アカウントです</div>' : `<div class="card">
      <div class="between"><b>ご契約</b>${memberPill(p)}</div>
      <div class="list-item"><span>プラン</span><b>${esc(planLabel(p.plan) || '—')}</b></div>
      ${p.cancel_at ? `<div class="list-item"><span>解約済み・利用期限</span><b>${fmtDate(p.cancel_at)}</b></div>`
        : p.current_period_end ? `<div class="list-item"><span>${p.subscription_status === 'canceled' ? '利用期限' : '次回更新日'}</span><b>${fmtDate(p.current_period_end)}</b></div>` : ''}
      ${p.access_until && /一括/.test(planOf(p.plan)?.payment || '') ? `<div class="list-item"><span>受講期限</span><b>${fmtDate(p.access_until)}</b></div>` : ''}
      ${p.stripe_customer_id ? `<button class="btn-block" data-action="portal">契約・お支払い（プラン変更・解約）</button>
        <p class="muted small" style="margin:8px 0 0">${p.cancel_at ? '解約の取り消しも、上のボタンからできます。' : '解約はいつでもこのボタンから、ご自身で手続きできます。解約しても、お支払い済みの期間の終わりまでご利用いただけます。'}</p>`
        : isActive(p) ? `<p class="muted small" style="margin:10px 0 0">ご契約内容の変更・解約は、<a href="#/concierge">コンシェルジュサポート</a>（アプリ内の連絡）またはお電話（${esc(CONTACT.telDisplay)}・${esc(CONTACT.hours)}）で承ります。</p>`
        : '<a class="btn btn-block" href="#/plans">プランを選ぶ</a>'}
    </div>`}
    ${admin || !isActive(p) ? '' : '<a class="beginner-card survey-card" href="#/survey"><span class="bc-ic" aria-hidden="true">📝</span><span><b>かんたんアンケート</b><small>30秒ほどで終わります。回答の確認・変更もこちらからできます</small></span><i aria-hidden="true">›</i></a>'}
    ${admin ? '' : (() => {
      const mine = p.clubs || [];
      const custom = mine.filter((c) => !CLUB_PRESETS.includes(c));
      return `<form class="card form" data-form="clubs" id="clubs">
        <div class="between"><b>Myクラブセッティング</b><span class="muted small">${mine.length ? `${mine.length}本登録中` : '未登録'}</span></div>
        <p class="muted small" style="margin:6px 0 0">お使いのクラブを選んで保存すると、撮影・提出のときにこのクラブから選べるようになります。</p>
        <div class="club-grid" id="club-grid">${CLUB_PRESETS.map((c) => clubChip(c, mine.includes(c))).join('')}${custom.map((c) => clubChip(c, true)).join('')}</div>
        <label for="club-custom">リストにないクラブを追加</label>
        <div class="row"><input id="club-custom" class="grow" maxlength="20" placeholder="例：9W、ドライビングアイアン、LW">
          <button type="button" class="btn-sub" data-action="add-club" style="flex:none">追加</button></div>
        <button class="btn-block btn-gold" type="submit">Myクラブセッティングを保存</button>
      </form>`;
    })()}
    <details class="acc-fold"><summary>設定<small>お知らせメール・文字の大きさ${admin ? '' : '・効果音・振動'}・パスワード</small></summary>
    ${admin ? '' : `<form class="card form" data-form="notify">
      <b>お知らせメール</b>
      <label class="switch"><input type="checkbox" name="email_notify"${p.email_notify !== false ? ' checked' : ''}>
        <span>レッスン（動画の解説）が届いたとき・オンラインミーティングの前日に、メールでお知らせする</span></label>
      <button class="btn-block btn-sub" type="submit">保存</button>
    </form>`}
    <div class="card">
      <b>文字の大きさ</b> <span class="muted small">（この端末だけに反映）</span>
      <div class="fs-seg" role="group" aria-label="文字の大きさ">${FONT_SIZES.map(([k, label]) => `<button type="button" data-action="font-size" data-size="${k}" aria-pressed="${document.documentElement.dataset.fs === k}" class="${document.documentElement.dataset.fs === k ? 'on' : ''}">${label}</button>`).join('')}</div>
    </div>
    <div class="card">
      <b>文字の大きさ</b> <span class="muted small">（この端末だけに反映）</span>
      <label class="switch"><input type="checkbox" name="text_toggle"${local.get('atg-text') === 'big' ? ' checked' : ''}>
        <span>文字を大きめにする</span></label>
    </div>
    ${admin ? '' : `<div class="card">
      <b>効果音</b> <span class="muted small">（この端末だけに反映）</span>
      <label class="switch"><input type="checkbox" name="sound_toggle"${soundOn() ? ' checked' : ''}>
        <span>ログインしたとき・動画を送ったとき・練習を記録したときに音を鳴らす</span></label>
      <button type="button" class="btn-sm btn-sub" data-action="sound-test" style="margin-top:8px">♪ 試しに鳴らす</button>
    </div>
    <div class="card">
      <b>振動</b> <span class="muted small">（この端末だけに反映）</span>
      <label class="switch"><input type="checkbox" name="vib_toggle"${vibOn() ? ' checked' : ''}>
        <span>練習を記録したときなどに、スマホを軽く振動させる</span></label>
      <p class="muted small" style="margin:6px 0 0">振動しないスマホもあります。iPhone は iOS 18 以降で、軽く振動します。</p>
    </div>`}
    <form class="card form" data-form="change-password">
      <b>パスワード変更</b>
      <label for="password">新しいパスワード（8文字以上）</label>
      <input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
      <button class="btn-block btn-sub" type="submit">パスワードを変更</button>
    </form>
    </details>
    <button class="btn-block btn-danger acc-logout" data-action="logout">ログアウト</button>
    ${admin ? '' : `<details class="acc-fold"><summary>その他<small>${isActive(p) ? '使い方ガイド・' : ''}ホーム画面に追加・アカウントの削除</small></summary>
    <div class="card links">
      ${isActive(p) ? '<a class="list-item" href="#/guide"><span>使い方ガイド（動画の撮り方・送り方）</span><span aria-hidden="true">›</span></a>' : ''}
      <a class="list-item" href="#/install"><span>ホーム画面に追加する方法</span><span aria-hidden="true">›</span></a>
    </div>
    <div class="card account-delete">
      <b>アカウントの削除</b>
      <p class="muted small">アカウントと、これまでの動画・レッスン・スコアなどの記録をすべて削除します。削除を申し込んでから${DELETE_GRACE_DAYS}日間は、ログインすると元に戻せます。</p>
      <button type="button" class="btn-sm btn-sub" data-action="account-delete">アカウントを削除する</button>
    </div></details>`}
  </div>` + navHtml;
}

// 会員：これまでに届いたドリル（契約中はずっと見られる）
// ロードマップのマス目：段の端に折り返しの矢印を付け、開いた月の詳細をその段のすぐ下に差し込む
const RM_COLS = () => (window.matchMedia('(min-width:700px)').matches ? 4 : 3);
function rmLayout(openIndex) {
  const grid = document.getElementById('rm-grid');
  if (!grid) return;
  const cols = RM_COLS();
  grid.style.setProperty('--cols', cols);
  const tiles = [...grid.querySelectorAll('.rm-tile')];
  const store = grid.parentElement.querySelector('.rm-panels');
  grid.querySelectorAll('.rm-panel').forEach((p) => store.appendChild(p));
  tiles.forEach((t, i) => {
    t.classList.toggle('rowend', (i + 1) % cols === 0 || i === tiles.length - 1);
    t.classList.toggle('last', i === tiles.length - 1);
    t.classList.toggle('active', i === openIndex);
    t.setAttribute('aria-expanded', String(i === openIndex));
    t.classList.remove('has-panel');
  });
  if (openIndex == null || openIndex < 0 || !tiles[openIndex]) { grid.dataset.open = ''; return; }
  const endIndex = Math.min(tiles.length - 1, Math.floor(openIndex / cols) * cols + cols - 1);
  const panel = store.querySelector(`.rm-panel[data-i="${openIndex}"]`);
  panel.style.setProperty('--px', `${(((openIndex % cols) + 0.5) / cols) * 100}%`);
  tiles[endIndex].after(panel);
  tiles[endIndex].classList.add('has-panel');
  grid.dataset.open = String(openIndex);
}
window.addEventListener('resize', () => {
  const grid = document.getElementById('rm-grid');
  if (grid && Number(grid.style.getPropertyValue('--cols')) !== RM_COLS()) rmLayout(grid.dataset.open === '' ? null : Number(grid.dataset.open));
});

// ---------- スコア記録 ----------
// ベストは18ホールの全ラウンドから、平均は18ホールの直近10ラウンドから計算する
const AVG_ROUNDS = 10;
function scoreStats(rounds, p = {}) {
  const full = rounds.filter((r) => r.holes === 18)
    .sort((a, b) => (a.played_on < b.played_on ? 1 : a.played_on > b.played_on ? -1 : 0));
  if (!full.length) return { best: p.best_score ?? null, avg: p.avg_score ?? null, count: 0, recent: 0 };
  const recent = full.slice(0, AVG_ROUNDS);
  const avg = recent.reduce((t, r) => t + r.score, 0) / recent.length;
  return { best: Math.min(...full.map((r) => r.score)), avg: Math.round(avg * 10) / 10, count: full.length, recent: recent.length };
}

// スコアの推移（18ホールのみ・古い順）。上に行くほど良いスコア
function scoreChart(rounds) {
  const list = rounds.filter((r) => r.holes === 18).slice().sort((p, q) => (p.played_on < q.played_on ? -1 : p.played_on > q.played_on ? 1 : 0)).slice(-20);
  if (list.length < 2) return '';
  const W = 320, H = 150, L = 42, R = 14, T = 18, B = 26;
  const scores = list.map((r) => r.score);
  const lo = Math.min(...scores), hi = Math.max(...scores);
  const pad = Math.max(2, Math.round((hi - lo) * 0.15));
  const min = lo - pad, max = hi + pad;
  const x = (i) => L + (i * (W - L - R)) / (list.length - 1);
  const y = (v) => T + ((v - min) / (max - min || 1)) * (H - T - B);
  const pts = list.map((r, i) => `${x(i).toFixed(1)},${y(r.score).toFixed(1)}`).join(' ');
  const best = Math.min(...scores);
  const md = (d) => { const [, m, dd] = d.split('-'); return `${Number(m)}/${Number(dd)}`; };
  return `<section class="card score-chart" aria-label="スコアの推移">
    <div class="between"><b>スコアの推移</b><span class="muted small">上に行くほど良いスコア</span></div>
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="直近${list.length}ラウンドのスコア。最初 ${scores[0]}、最新 ${scores[scores.length - 1]}、ベスト ${best}">
      ${[lo, hi].map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="sc-grid"/><text x="${L - 6}" y="${y(v) + 4}" class="sc-ax" text-anchor="end">${v}</text>`).join('')}
      <polyline points="${pts}" class="sc-line"/>
      ${list.map((r, i) => `<circle cx="${x(i)}" cy="${y(r.score)}" r="${r.score === best ? 5.5 : 4}" class="sc-dot${r.score === best ? ' best' : ''}"><title>${md(r.played_on)} ${esc(r.course_name)}：${r.score}</title></circle>`).join('')}
      <text x="${x(0)}" y="${H - 6}" class="sc-ax" text-anchor="start">${md(list[0].played_on)}</text>
      <text x="${x(list.length - 1)}" y="${H - 6}" class="sc-ax" text-anchor="end">${md(list[list.length - 1].played_on)}</text>
      <text x="${x(list.length - 1)}" y="${y(scores[scores.length - 1]) - 9}" class="sc-last" text-anchor="end">${scores[scores.length - 1]}</text>
    </svg>
    <p class="muted small" style="margin:4px 0 0">● 大きい点がベストスコア（${best}）。点を長押しすると日付とゴルフ場が出ます。</p>
  </section>`;
}

async function viewScores() {
  const p = state.profile;
  const rounds = await must(sb.from('rounds').select('*').eq('member_id', p.id).order('played_on', { ascending: false }).order('created_at', { ascending: false }));
  const st = scoreStats(rounds, p);
  const last = rounds.find((r) => r.holes === 18);
  return header('スコア記録', 'menu') + `<div class="content">
    <p class="page-lead">ラウンド（コースを回ったとき）のスコアを記録するページです。ベスト・平均は自動で計算されます。<a href="#/help/zukai#zk-score">スコアの数え方</a></p>
    <div class="grid score-sum">
      <div class="stat"><div class="label">ベストスコア</div><b>${esc(st.best ?? '—')}</b></div>
      <div class="stat"><div class="label">平均スコア${st.count ? `<small>直近${st.recent}R</small>` : ''}</div><b>${esc(st.avg ?? '—')}</b></div>
    </div>
    <p class="muted small" style="margin:6px 0 0">18ホールのラウンドから自動で計算します（ベストは全ラウンド、平均は直近${AVG_ROUNDS}ラウンド）。${st.count ? `記録：${st.count}ラウンド` : ''}</p>
    ${scoreChart(rounds)}

    <form class="card form" data-form="round">
      <b>ラウンドのスコアを記録</b>
      <label for="played_on">日付</label><input id="played_on" name="played_on" type="date" value="${today()}" max="${today()}" required>
      <label for="course_name">ゴルフ場</label>
      <input id="course_name" name="course_name" list="course-list" maxlength="100" required autocomplete="off" data-action="course-search" placeholder="ゴルフ場名を入力（候補が出ます）" value="${esc(last?.course_name || '')}">
      <datalist id="course-list"></datalist>
      <div class="halves">
        <div><label for="out_score">前半</label><input id="out_score" name="out_score" type="number" inputmode="numeric" min="10" max="125" required placeholder="例：47" data-action="round-total"></div>
        <span class="plus" aria-hidden="true">＋</span>
        <div><label for="in_score">後半</label><input id="in_score" name="in_score" type="number" inputmode="numeric" min="10" max="125" placeholder="例：48" data-action="round-total"></div>
        <span class="plus" aria-hidden="true">＝</span>
        <div class="total"><span class="lbl">18H</span><b id="round-total">—</b></div>
      </div>
      <p class="muted small" style="margin:4px 0 0">ハーフだけ回ったときは、後半を空欄にすると9ホールとして記録します（ベスト・平均の計算には入りません）。</p>
      <label for="putts">パット数（任意）</label><input id="putts" name="putts" type="number" inputmode="numeric" min="0" max="150" placeholder="例：36">
      <label for="note">ひとこと（任意）</label><input id="note" name="note" maxlength="300" placeholder="例：ドライバーが安定してきた">
      <button class="btn-block btn-gold" type="submit">記録する</button>
    </form>

    <div class="section-title"><div><div class="eyebrow">Rounds</div><h2>これまでのラウンド</h2></div></div>
    ${rounds.length ? `<div class="card">${rounds.map((r) => `<div class="list-item round-row">
        <div class="grow"><b>${fmtDate(r.played_on)}</b>　${esc(r.course_name)}${r.holes === 9 ? '<span class="pill">9H</span>' : ''}
          <div class="muted small">${r.out_score != null ? `${r.out_score}${r.in_score != null ? ` / ${r.in_score}` : ''}　` : ''}${r.putts != null ? `パット ${r.putts}　` : ''}${esc(r.note)}</div></div>
        <b class="round-score${st.count && r.holes === 18 && r.score === st.best ? ' best' : ''}">${r.score}</b>
        <button type="button" class="btn-sm btn-sub" data-action="delete-round" data-id="${r.id}" data-label="${esc(`${fmtDate(r.played_on)} ${r.course_name}（${r.score}）`)}" aria-label="削除">×</button>
      </div>`).join('')}</div>` : emptyBox('⛳', 'まだ記録はありません。<br>ラウンドしたら、上のフォームでスコアを記録しましょう。<br>ベスト・平均が自動で計算されます。')}
  </div>` + memberNav('menu');
}

// ---------- 練習した日のカレンダー（ホームのドリル欄の「詳細」） ----------
// 付け忘れた日もあとから付けられる（PRACTICE_BACK_DAYS 日前まで。データベースの決まりと同じ日数）
const PRACTICE_BACK_DAYS = 60;
async function openPracticeCalendar() {
  const p = state.profile;
  const [items, log] = await Promise.all([
    must(sb.from('roadmap_items').select('id, publish_on, published_at, hidden').eq('member_id', p.id).order('publish_on')),
    must(sb.from('roadmap_practice').select('item_id, practiced_on').eq('member_id', p.id)),
  ]);
  const open = items.filter(rmOpen);
  // その日がどの月のドリルの期間か（公開日がその日以前で、いちばん新しいもの）
  const itemOf = (d) => open.filter((r) => r.publish_on <= d).at(-1);
  const days = new Map(log.map((x) => [x.practiced_on, x.item_id]));
  let ym = today().slice(0, 7);
  let changed = false;
  const minDay = addDays(today(), -PRACTICE_BACK_DAYS);
  const prev = document.activeElement;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  const draw = () => {
    const [y, m] = ym.split('-').map(Number);
    const first = `${ym}-01`;
    const nDays = new Date(y, m, 0).getDate();
    const lead = new Date(y, m - 1, 1).getDay();
    const t = today();
    const cells = [];
    for (let i = 0; i < lead; i++) cells.push('<span class="pc-cell blank"></span>');
    let count = 0;
    for (let d = 1; d <= nDays; d++) {
      const ymd = `${ym}-${String(d).padStart(2, '0')}`;
      const on = days.has(ymd);
      if (on) count++;
      const can = ymd <= t && ymd >= minDay && !!itemOf(ymd);
      const cls = ['pc-cell', on ? 'on' : '', ymd === t ? 'today' : '', ymd > t ? 'future' : '', can ? '' : 'off'].filter(Boolean).join(' ');
      cells.push(`<button type="button" class="${cls}" data-day="${ymd}"${can ? '' : ' disabled'} aria-pressed="${on}" aria-label="${m}月${d}日${on ? '（練習した）' : ''}">${d}${on ? '<i>✓</i>' : ''}</button>`);
    }
    const prevYm = addMonths(first, -1).slice(0, 7);
    const nextYm = addMonths(first, 1).slice(0, 7);
    wrap.innerHTML = `<div class="modal pc-sheet" role="dialog" aria-modal="true" aria-labelledby="pc-title">
      <button type="button" class="sheet-close" data-sheet="close" aria-label="閉じる">×</button>
      <span class="eyebrow">Practice</span>
      <h2 id="pc-title">練習した日</h2>
      <div class="pc-nav">
        <button type="button" class="pc-move" data-ym="${prevYm}" aria-label="前の月"${prevYm < minDay.slice(0, 7) && ![...days.keys()].some((k) => k.slice(0, 7) <= prevYm) ? ' disabled' : ''}>‹</button>
        <b>${y}年${m}月</b>
        <button type="button" class="pc-move" data-ym="${nextYm}" aria-label="次の月"${nextYm > t.slice(0, 7) ? ' disabled' : ''}>›</button>
      </div>
      <p class="pc-count">この月の練習 <b>${count}</b>日</p>
      <div class="pc-week">${WEEK.map((w) => `<span>${w}</span>`).join('')}</div>
      <div class="pc-grid">${cells.join('')}</div>
      <p class="muted small" style="margin:10px 0 0">日付を押すと、練習した日に記録できます。もう一度押すと取り消せます。付け忘れた日は${PRACTICE_BACK_DAYS}日前までさかのぼって付けられます。</p>
      <button type="button" class="btn-block btn-sub" data-sheet="close">閉じる</button>
    </div>`;
  };
  const close = () => { document.removeEventListener('keydown', onKey, true); wrap.remove(); prev?.focus?.(); if (changed) render(); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
  wrap.addEventListener('click', async (e) => {
    if (e.target === wrap || e.target.closest('[data-sheet="close"]')) return close();
    const mv = e.target.closest('.pc-move');
    if (mv && !mv.disabled) { ym = mv.dataset.ym; draw(); return; }
    const c = e.target.closest('.pc-cell[data-day]');
    if (!c || c.disabled) return;
    const d = c.dataset.day;
    c.disabled = true;
    try {
      if (days.has(d)) {
        await must(sb.from('roadmap_practice').delete().eq('item_id', days.get(d)).eq('practiced_on', d));
        days.delete(d);
      } else {
        const it = itemOf(d);
        await must(sb.from('roadmap_practice').insert({ item_id: it.id, member_id: p.id, practiced_on: d }));
        days.set(d, it.id);
        toast(`${fmtMD(d)} を練習した日に記録しました⛳`);
        checkNewBadges();
      }
      changed = true;
    } catch (err) {
      toast(d < addDays(today(), -1) ? '過去の日の記録は、データベースの設定のあとで使えるようになります' : '記録できませんでした。電波のよいところで、もう一度お試しください。', true);
    }
    draw();
  });
  document.addEventListener('keydown', onKey, true);
  draw();
  document.body.appendChild(wrap);
  wrap.querySelector('.sheet-close').focus();
}

// 会員：ロードマップ（毎月1本のドリルの定期公開）
// その月の期間（公開日〜次の月の公開日の前日。最大31日）
function rmPeriod(items, i) {
  const start = items[i].publish_on;
  const next = items[i + 1]?.publish_on;
  const days = [];
  for (let d = start; days.length < 31 && (!next || d < next); d = addDays(d, 1)) days.push(d);
  return days;
}
function practiceBlock(r, days, log) {
  const done = new Set(log);
  const t = today();
  const did = done.has(t);
  const pop = did && !!state.practicePop;
  if (pop) state.practicePop = false;
  return `<div class="practice-log" data-item="${r.id}">
    <div class="between"><b class="small">練習した日 <span class="pl-count">${done.size}</span>日</b>
      <button type="button" class="btn-sm btn-sub" data-action="practice-cal">📅 カレンダー</button></div>
    <div class="pl-days" aria-label="練習した日">${days.map((d) => `<i class="${done.has(d) ? 'on' : ''}${d === t ? ' today' : ''}${d > t ? ' future' : ''}" data-day="${d}" title="${fmtMD(d)}"></i>`).join('')}</div>
    ${days.includes(t) ? (did
      ? `<button type="button" class="btn-block btn-sub pl-today${pop ? ' pop' : ''}" data-action="practice-today" data-item="${r.id}" aria-pressed="true">✓ 今日は練習済み</button>
    <p class="muted small" style="margin:6px 0 0">もう一度押すと、今日の記録を取り消せます。</p>`
      : `${shotPad(r.id, t, done.size)}<p class="muted small" style="margin:0">練習した日は、ここかホームのドリル欄から記録できます。</p>`) : ''}
  </div>`;
}
function reflectionForm(r, body) {
  return `<form class="reflection form" data-form="reflection" data-item="${r.id}">
    <label for="rf-${r.id}">今月のふり返り</label>
    <textarea id="rf-${r.id}" name="body" rows="3" maxlength="1000" placeholder="例：トップで止める意識で、切り返しが少しゆっくりになった。まだ右に出ることがある。">${esc(body || '')}</textarea>
    <button class="btn-sm btn-sub" type="submit">ふり返りを保存</button>
  </form>`;
}
function roadmapView(items, urls, extra = {}) {
  if (!items.length) return '';
  const { practice = [], reflections = [], goal = '' } = extra;
  const logOf = (id) => practice.filter((x) => x.item_id === id).map((x) => x.practiced_on);
  const refOf = (id) => reflections.find((x) => x.item_id === id)?.body || '';
  const open = items.filter(rmOpen);
  const current = open[open.length - 1];
  const mm = rmMonths(items);
  const step = mm?.cur || 0;
  const last = items[items.length - 1];
  const ci = Math.max(0, items.indexOf(current));
  const nextMs = rmNextMs(items, ci);
  const multi = items.length > 12;
  return `<section class="roadmap" data-current="${items.indexOf(current)}">
    <div class="rm-head">
      <div><div class="eyebrow">Roadmap</div><h2>あなたのロードマップ</h2></div>
      <div class="rm-step">${multi && current ? `<small class="rm-year">${rmCycleOf(ci).year}年目</small>` : ''}<b>${step}</b><small>/${mm?.total || items.length}か月</small></div>
    </div>
    <div class="meter"><i style="width:${Math.round((step / (mm?.total || items.length)) * 100)}%"></i></div>
    ${goal ? `<p class="rm-goal-top">🏁 ゴール：<b>${esc(goal)}</b></p>` : ''}
    ${nextMs ? `<p class="rm-ms-next">🚩 次の節目：${rmMsLabel(nextMs.i)}「<b>${esc(nextMs.r.milestone)}</b>」${nextMs.i > ci ? `<small>（${fmtMonth(nextMs.r.publish_on)}）</small>` : '<small>（今月）</small>'}</p>` : ''}
    <p class="muted small" style="margin:8px 0 0">毎月1本、あなた専用のドリルが公開されます。3か月目・6か月目に中間目標、12か月目に目標があります。ご契約中はいつでも見返せます。</p>
    <div class="rm-grid" id="rm-grid">${items.map((r, i) => {
      const isOpen = rmOpen(r);
      const isCurrent = r === current;
      const isNew = isOpen && !r.seen_at;
      const cls = isCurrent ? 'current' : isOpen ? 'done' : 'locked';
      const icon = isCurrent ? '▶' : isOpen ? '✓' : '🔒';
      return `<button type="button" class="rm-tile ${cls}" data-action="rm-open" data-i="${i}" aria-expanded="false" aria-controls="rm-panel-${i}">
          ${isCurrent ? '<span class="now">今月</span>' : ''}<span class="no">${mm?.label(r) || `${i + 1}か月目`}</span><span class="st" aria-hidden="true">${icon}</span>
          ${isNew ? '<span class="dot" aria-label="NEW"></span>' : ''}
          <b>${esc(r.theme || (r.drills?.title ?? 'テーマ準備中'))}</b>${rmMsLabel(i) && r.milestone ? `<span class="rm-ms-tag">🚩 ${RM_MS[rmCycleOf(i).month]}</span>` : ''}</button>`;
    }).join('')}
      <div class="rm-goal-tile">🏁 ゴール：${esc(goal || '目標達成')}</div>
    </div>
    <div class="rm-panels" hidden>${items.map((r, i) => {
      const isOpen = rmOpen(r);
      const isCurrent = r === current;
      const isNew = isOpen && !r.seen_at;
      const days = logOf(r.id).length;
      const head = `${isCurrent ? '<span class="rm-badge">今月のドリル</span>' : ''}
        <div class="rm-month">${mm?.label(r) || `${i + 1}か月目`}・${fmtMonth(r.publish_on)}${isNew ? '<span class="new-badge">NEW</span>' : ''}${!isCurrent && isOpen && days ? `<span class="rm-days">練習 ${days}日</span>` : ''}</div>
        <h3>${esc(r.theme || (r.drills?.title ?? 'テーマ準備中'))}</h3>
        ${rmMsLabel(i) && r.milestone ? `<p class="rm-ms-box">🚩 ${rmMsLabel(i)}<b>${esc(r.milestone)}</b>${r.milestone_check ? `<small>達成の目安：${esc(r.milestone_check)}</small>` : ''}</p>` : ''}`;
      const body = isOpen
        ? `${r.note ? `<p class="rm-note pre">${esc(r.note)}</p>` : ''}${r.drills ? drillCard(r.drills, urls) : '<p class="muted small">ドリルは準備中です。もうしばらくお待ちください。</p>'}
           ${isCurrent ? practiceBlock(r, rmPeriod(items, i), logOf(r.id)) : ''}${reflectionForm(r, refOf(r.id))}`
        : `<p class="rm-lock">🔒 ${r.hidden ? '公開準備中' : `${fmtMD(r.publish_on)} に公開予定`}</p>`;
      return `<section class="rm-panel ${isCurrent ? 'current' : isOpen ? 'done' : 'locked'}" id="rm-panel-${i}" data-i="${i}">
          <button type="button" class="rm-close" data-action="rm-open" data-i="${i}" aria-label="閉じる">×</button>${head}${body}</section>`;
    }).join('')}</div>
    <p class="muted small" style="margin:10px 0 0">各月を押すと、その下にドリルが表示されます。</p>
  </section>`;
}

async function viewMemberDrills() {
  const p = state.profile;
  // まとめて同時に取りに行く（練習した日・ふり返り・ゴールは、ロードマップがなければ空のまま）
  const ok = (q) => q.then((r) => (r.error ? [] : r.data || []), () => []);
  const [rows, roadmap, practice, reflections, goals, favIds] = await Promise.all([
    must(sb.from('lesson_drills')
      .select('sort_order, drills(*), lessons!inner(id, title, lesson_date, member_id)')
      .eq('lessons.member_id', p.id)),
    must(sb.from('roadmap_items').select('*, drills(*)').eq('member_id', p.id).order('publish_on')),
    ok(sb.from('roadmap_practice').select('item_id, practiced_on').eq('member_id', p.id)),
    ok(sb.from('roadmap_reflections').select('item_id, body').eq('member_id', p.id)),
    ok(sb.from('roadmap_goals').select('goal').eq('member_id', p.id)),
    loadDrillFavs(p.id),
  ]);
  state.drillFavs = favIds; // null＝お気に入りの設定前（ボタンを出さない）
  const favDrills = favIds?.size ? await sb.from('drills').select('*').in('id', [...favIds]).then((r) => r.data || [], () => []) : [];
  // 同じドリルが何度か届いた場合は、いちばん新しいレッスンにまとめる
  const byDrill = new Map();
  rows.filter((r) => r.drills).sort((a, b) => (a.lessons.lesson_date < b.lessons.lesson_date ? 1 : -1))
    .forEach((r) => { if (!byDrill.has(r.drills.id)) byDrill.set(r.drills.id, r); });
  const list = [...byDrill.values()];
  // 動画の再生リンクと、見たので既読にする処理（今回の表示では NEW を出したまま）を同時に
  const [urls] = await Promise.all([
    signedDrillUrls([...favDrills, ...list.map((r) => r.drills), ...roadmap.filter(rmOpen).map((r) => r.drills)]),
    roadmap.some((r) => rmOpen(r) && !r.seen_at)
      ? sb.rpc('mark_roadmap_seen').then(({ error }) => { if (!error) state.drillUnread = 0; }, () => {}) : null,
  ]);
  return header('ドリル') + `<div class="content wide">
    <p class="page-lead">毎月の練習メニュー（ドリル）と、1年間の練習計画（ロードマップ）です。練習したら記録しましょう。</p>
    ${glossaryLink()}
    ${favIds ? `<div class="section-title"><div><div class="eyebrow">Favorites</div><h2>★ お気に入りのドリル <small class="muted">${favIds.size}/${DRILL_FAV_MAX}</small></h2></div></div>
      ${favDrills.length ? `<div class="drill-list fav-drills">${favDrills.map((d) => drillCard(d, urls)).join('')}</div>`
        : `<p class="muted small fav-empty">よく見るドリルの「☆ お気に入り」を押すと、ここにまとまります（${DRILL_FAV_MAX}つまで）。</p>`}` : ''}
    ${roadmapView(roadmap, urls, { practice, reflections, goal: goals[0]?.goal || p.goal })}
    <div class="section-title"><div><div class="eyebrow">From Lessons</div><h2>レッスンで届いたドリル</h2></div></div>
    ${list.length ? `<div class="drill-list">${list.map((r) => drillCard(r.drills, urls,
      `<a class="drill-from" href="#/lesson/${r.lessons.id}">${fmtDate(r.lessons.lesson_date)} のレッスン「${esc(r.lessons.title)}」より ›</a>`)).join('')}</div>`
      : emptyBox('🎯', 'コーチからレッスンでドリルが届くと、ここにたまっていきます。<br>契約中はいつでも見返せます。')}
  </div>` + memberNav('drills');
}

// 使い方ガイド（初回ログイン時に自動で表示。アカウント画面からいつでも見られる）
function viewGuide() {
  const first = !state.profile.onboarded_at;
  return header('使い方ガイド', first ? '' : 'menu') + `<div class="content guide">
    ${first ? `<div class="hero"><div class="eyebrow">Welcome</div><h1>${esc(state.profile.name || '')}さん、ようこそ。</h1>
      <p style="margin:0">ご利用いただけるようになりました。レッスンの受け方を4つのステップでご紹介します。<br>まずは<b>スイング動画を1本</b>撮って送りましょう。その動画をもとに、初回カウンセリングで目標とロードマップを決めます。</p></div>` : ''}
    <section class="card guide-step">
      <div class="step-no"><span>STEP</span>1</div>
      <h2>動画を撮る <small>このアプリの撮影機能「SwingFrame」を使います</small></h2>
      <ol>
        <li>下のメニューの「<b>撮影・提出</b>」→「<b>SwingFrame で撮影する</b>」を押します</li>
        <li>ガイドの枠に体が入るようにスマホを置き、録画ボタンで録画を始めて止めます（設定で「自動録画」にすると、構えたら始まり、打球音のあとに自動で止まります。オフにするまで続けて撮れます）</li>
        <li>撮った動画の再生画面で「<b>⛳ コーチへ</b>」を押すと、提出画面にそのまま届きます</li>
      </ol>
      <a class="btn btn-sm btn-sub" href="${SWINGFRAME_URL}" style="margin:0 0 10px">SwingFrame を開く ›</a>
      <div class="tip-box"><b>撮影の向き（この2つだけ）</b>
        <ul>
          <li><b>正面</b>（体の正面・おなか側）か、<b>後方</b>（目標方向の後方線上・打つ方向の真後ろ）から撮る</li>
          <li>頭から足先まで、クラブ全体が画面に入るようにする</li>
          <li>スマホは胸の少し下あたりの高さで固定する（三脚などがあると安定します）</li>
        </ul></div>
    </section>
    <section class="card guide-step">
      <div class="step-no"><span>STEP</span>2</div>
      <h2>撮影・提出 <small>最初の1本は、初回カウンセリングの前に送ります</small></h2>
      <ol>
        <li>下のメニューの「<b>撮影・提出</b>」を開く</li>
        <li>SwingFrame から届いた動画を確認する（カメラロールの動画を提出するときは「<b>動画を選ぶ</b>」から選ぶ）</li>
        <li>クラブ・撮影方向・お悩みを入力して「<b>動画を送信する</b>」</li>
      </ol>
      <p class="muted small" style="margin:0">送れる本数はプラン・コースによって決まっています（残りの回数はホームで確認できます）。送った動画は3か月間、履歴から見返せます。残しておきたい動画は、送った動画の画面で「☆ お気に入り」にすると消えません（3つまで）。</p>
    </section>
    <section class="card guide-step">
      <div class="step-no"><span>STEP</span>3</div>
      <h2>初回カウンセリングを予約する <small>送った動画をもとに、Zoom（ビデオ通話アプリ）で担当のコーチと話します</small></h2>
      <ol>
        <li>下のボタンか、ホームの「<b>ミーティングを予約する</b>」から予約します（LINEの予約と同じhacomonoの画面が開きます）</li>
        <li>1本目の動画を送ったら予約します。初回カウンセリングでは、送っていただいた動画をもとに今の悩みと目標を聞いて、<b>3・6・12か月の目標とロードマップ</b>を一緒に決めます</li>
        <li>ミーティングは毎時55分に始まります（例：18:55〜19:15）。日時が決まると、ホームの「次回のミーティング」に、終わりの時刻まで表示されます</li>
        <li>ミーティングの5分前になると、ホームのいちばん上に「<b>▶ ミーティングに参加する</b>」が出ます。2回目からは、お好きなタイミングで予約できます。ミーティングのまとめはメニューの「ミーティングのまとめ」で見返せます</li>
      </ol>
      ${bookBtn()}
      <p class="small" style="margin:8px 0 0">${zoomHelpLink()}</p>
    </section>
    <section class="card guide-step">
      <div class="step-no"><span>STEP</span>4</div>
      <h2>レッスンを見て練習する</h2>
      <ol>
        <li>コーチからレッスンが届くと、<b>メールでお知らせ</b>が届き、「レッスン」に <span class="new-badge">NEW</span> が付きます</li>
        <li>解説動画とフィードバックを確認し、「次回までの練習」は練習したらタップして<b>チェック</b>しましょう</li>
        <li>ロードマップのドリルが公開されると、ホームに「<b>今月のドリル</b>」が表示されます。練習した日は「<b>✓ 今日練習した</b>」を押して記録します</li>
      </ol>
    </section>
    <button class="btn-block btn-gold" data-action="finish-guide">${first ? 'はじめる' : 'ホームへ'}</button>
  </div>` + (first ? '' : memberNav('menu'));
}

// はじめての方へ・図解・用語集（契約前でも見られる）
function viewHelp(tab) {
  const key = tab ? `help/${tab}` : 'help';
  const title = key === 'help/zoom' ? 'Zoomの入り方' : HELP_TABS.find(([k]) => k === key)?.[1] || 'はじめての方へ';
  const p = state.profile;
  const back = state.helpFrom && tab === 'words' ? state.helpFrom : isActive(p) ? 'menu' : '';
  return header(title, back) + `<div class="content help">
    ${back && back !== 'menu' ? `<a class="help-back" href="#/${back}">‹ ${back.startsWith('lesson') ? 'レッスン' : back.startsWith('drills') ? 'ドリル' : '前の画面'}に戻る</a>` : ''}
    <div class="help-sticky">
      <div class="help-tabs" role="tablist">${HELP_TABS.map(([k, l]) => `<a role="tab" href="#/${k}" class="${k === key ? 'on' : ''}"${k === key ? ' aria-selected="true"' : ''}>${l}</a>`).join('')}</div>
      ${tab === 'words' ? '<input type="search" class="gl-input" data-glossary-search placeholder="🔍 言葉を入力して探す（例：トップ、バンカー）" aria-label="用語を検索" autocomplete="off">' : ''}
    </div>
    ${helpPage(tab, icon)}
    <div class="card help-ask"><b>分からないことがあれば</b>
      <ul class="help-ask-list">
        <li><b>アプリ・お支払い・ご契約のこと</b>${isActive(p) && p.role !== 'admin' ? '<a href="#/concierge">コンシェルジュサポート ›</a>' : `<span>LINEまたはお電話（${esc(CONTACT.telDisplay)}）</span>`}</li>
        <li><b>ミーティングの予約・変更</b><a href="${esc(MEETING_URL)}" target="_blank" rel="noopener">hacomono（LINEの予約と同じ画面） ›</a></li>
        <li><b>スイングのご質問</b><span>撮影・提出の「質問」欄に書いてください。動画を見ながらお答えします</span></li>
      </ul>${isActive(p) && p.role !== 'admin' ? '' : lineBtn('LINEで質問する')}</div>
  </div>` + (p.role === 'admin' ? adminNav('') : isActive(p) ? memberNav('menu') : guestNav('help'));
}

// レッスン・ドリルの画面から用語集へ（戻るボタンで元の画面に戻れるようにする）
const glossaryLink = () => `<button type="button" class="glossary-link" data-action="open-glossary">
    <span class="gll-ic" aria-hidden="true">📖</span><span><b>わからない言葉は「用語集」で</b><small>レッスンやドリルに出てくるゴルフの言葉を、やさしく説明しています</small></span><i aria-hidden="true">›</i></button>`;
let glossaryMissTimer; const glossaryMissSent = new Set();
// 用語集の絞り込み（文字・分類）
function filterGlossary() {
  const q = (document.querySelector('[data-glossary-search]')?.value || '').trim().toLowerCase();
  const cat = document.querySelector('.gl-cat.on')?.dataset.cat || '';
  let n = 0;
  document.querySelectorAll('.gl-item').forEach((it) => {
    const show = (!cat || it.dataset.cat === cat) && (!q || it.dataset.key.toLowerCase().includes(q));
    it.hidden = !show; if (show) n++;
  });
  // 分類ごとのまとまり：探している間は当てはまる分類だけ開く。何も指定しないときはたたむ
  document.querySelectorAll('.gl-group').forEach((g) => {
    const vis = g.querySelectorAll('.gl-item:not([hidden])').length;
    g.hidden = vis === 0;
    g.open = !!(q || cat) && vis > 0;
    const c = g.querySelector('.gl-count');
    if (c) c.textContent = q ? `${vis}語が見つかりました` : `${c.dataset.total}語${g.dataset.cat === 'rule' ? '・マナーの心得' : ''}`;
  });
  // 言葉を探している間は、マナーの心得はしまっておく（言葉の結果を見やすく）
  document.querySelectorAll('.gl-manners').forEach((b) => { b.hidden = !!q; });
  const none = document.querySelector('.gl-none');
  if (none) none.hidden = n > 0;
  // 見つからなかった言葉は、入力が止まってから記録する（用語を追加するときの参考に）
  clearTimeout(glossaryMissTimer);
  if (!n && q.length >= 2) glossaryMissTimer = setTimeout(() => { if (!glossaryMissSent.has(q)) { glossaryMissSent.add(q); logEvent('glossary_miss', q); } }, 1500);
  // 下までスクロールしてから探したときも、結果の先頭が見えるようにする
  const list = document.querySelector('.gl-list');
  const stick = document.querySelector('.help-sticky');
  if (list && stick) {
    const top = list.getBoundingClientRect().top + window.scrollY - stick.getBoundingClientRect().bottom - 8;
    if (window.scrollY > top) window.scrollTo(0, Math.max(0, top));
  }
}

// メニュー：すべての機能を、色分けしたグループで一覧にする
function viewMenu() {
  const tile = (cat, ic, label, desc, href, badge = 0, ext = false) => `<a class="menu-tile cat-${cat}" href="${href}"${ext ? ' target="_blank" rel="noopener"' : ''}>
      <span class="mt-ic">${icon(ic)}</span><span class="mt-body"><b>${label}</b><small>${desc}</small></span>
      ${badge ? `<em class="mt-badge">${badge}</em>` : ''}<i aria-hidden="true">›</i></a>`;
  // よく使うものは説明付きの大きな行、補助的なものは2列の小さなタイルにする
  const mini = (cat, ic, label, href, badge = 0) => `<a class="menu-mini cat-${cat}" href="${href}"><span class="mt-ic">${icon(ic)}</span><b>${label}</b>${badge ? `<em class="mt-badge">${badge}</em>` : ''}</a>`;
  const group = (title, tiles, small = false) => `<section class="menu-group"><h2>${title}</h2><div class="menu-grid${small ? ' small' : ''}">${tiles.join('')}</div></section>`;
  return header('メニュー') + `<div class="content">
    <p class="page-lead">このアプリでできることの一覧です。</p>
    ${state.profile?.role !== 'admin' ? `<div class="menu-word">${wordCard()}</div>` : ''}
    ${group('アカウント', [
      tile('menu', 'user', 'アカウント', 'お名前・ご契約・Myクラブ・通知・文字の大きさ', '#/account'),
    ])}
    ${group('レッスンを受ける', [
      tile('video', 'video', '撮影する', 'スイングを撮影（SwingFrame）。撮るだけでもOK', SWINGFRAME_URL),
      tile('video', 'inbox', '撮影・提出', '撮った動画をコーチに送る', '#/submit'),
      tile('lesson', 'book', 'レッスン', '届いたレッスンと、送った動画の一覧', '#/history', state.unread),
      tile('drill', 'target', 'ドリル', '毎月のドリルと1年間の練習計画', '#/drills', state.drillUnread),
      tile('lesson', 'chart', 'スイング採点', 'P1〜P10 の場面ごとの点数と、これから直していきたいところ', '#/swing'),
      tile('meeting', 'calendar', 'ミーティングを予約する', 'Zoomでコーチと20分話す（予約はLINEの予約と同じhacomonoの画面）', MEETING_URL, 0, true),
      tile('meeting', 'book', 'ミーティングのまとめ', 'これまでのミーティングで、コーチがまとめた内容', '#/meetings'),
    ])}
    ${group('記録・お祝い', [
      mini('score', 'pen', 'メモ', '#/memo'),
      mini('score', 'flag', 'スコア記録', '#/scores'),
      mini('celebrate', 'trophy', 'お祝い', '#/celebrations', state.celebrateUnread),
      mini('celebrate', 'star', 'バッジ', '#/badges'),
    ], true)}
    ${group('はじめての方へ・使い方', [
      mini('help', 'help', 'はじめての方へ', '#/help'),
      mini('help', 'flag', '図解で見る', '#/help/zukai'),
      mini('help', 'book', '用語集', '#/help/words'),
      mini('help', 'video', '使い方ガイド', '#/guide'),
      mini('help', 'home', 'ホーム画面に追加', '#/install'),
      mini('help', 'chat', 'お知らせ', '#/notices'),
      mini('help', 'video', 'Zoomの入り方', '#/help/zoom'),
    ], true)}
    ${group('お問い合わせ', [
      tile('meeting', 'chat', 'コンシェルジュサポート', 'アプリ・お支払い・ご契約のご質問（アプリ内の連絡）', '#/concierge', state.ccUnread),
      tile('line', 'chat', 'LINEで問い合わせる', '店舗（オルタイムゴルフ）のことなど', CONTACT.lineUrl, 0, true),
      tile('menu', 'help', '不具合・ご要望を送る', 'アプリの不具合や「こうなったらいいな」をお知らせください', '#/feedback'),
    ])}
    <p class="muted small menu-rule">ご連絡先の目安：アプリ・お支払い・ご契約 → コンシェルジュサポート ／ ミーティングの予約・変更 → 「ミーティングを予約する」（hacomono）／ スイングのご質問 → 撮影・提出の質問欄</p>
    ${LEGAL_LINKS.replace('legal-links', 'legal-links in-app')}
  </div>` + memberNav('menu');
}

// お祝い：コーチから届いたお祝いを見返す
const STAMP = { trophy: '🏆', party: '🎉', flag: '⛳', clap: '👏', fire: '🔥', star: '⭐' };
const celeCard = (c, big = false) => `<article class="cele-card${big ? ' big' : ''}${c.seen_at ? '' : ' unseen'}">
    <span class="cele-stamp" aria-hidden="true">${STAMP[c.stamp] || '🏆'}</span>
    <div class="cele-body"><span class="cele-from">コーチからのお祝い・${fmtDate(c.created_at)}${c.seen_at ? '' : ' <span class="new-badge">NEW</span>'}</span>
      <h3>${esc(c.title)}</h3>${c.message ? `<p class="pre">${esc(c.message)}</p>` : ''}</div></article>`;
async function viewCelebrations() {
  const list = await sb.from('celebrations').select('*').eq('member_id', state.profile.id).order('created_at', { ascending: false }).then((r) => r.data || []);
  const html = header('お祝い', 'menu') + `<div class="content">
    <p class="page-lead">ベストスコア更新など、コーチから届いたお祝いです。</p>
    ${list.length ? `<div class="cele-shelf"><b>${list.length}</b><span>これまでのお祝い</span></div>${list.map((c) => celeCard(c)).join('')}`
      : '<div class="empty">まだお祝いはありません。ラウンドのスコアを記録すると、ベスト更新のときにコーチからお祝いが届きます。</div>'}
  </div>` + memberNav('menu');
  if (list.some((c) => !c.seen_at)) { sb.rpc('mark_celebrations_seen').then(() => {}, () => {}); state.celebrateUnread = 0; }
  return html;
}

// ホーム画面に追加する方法
function viewInstall() {
  const done = isStandalone();
  return header('ホーム画面に追加', isActive(state.profile) ? 'menu' : 'account') + `<div class="content">
    <div class="card"><p style="margin:0">ホーム画面に追加すると、アプリのようにアイコンをタップするだけで会員ページが開けます。</p></div>
    ${done ? '<div class="notice">すでにホーム画面から開いています。</div>' : ''}
    ${installPrompt ? '<button class="btn-block btn-gold" data-action="install-app">ホーム画面に追加する</button>' : ''}
    <section class="card guide-step${isIOS() ? ' current' : ''}">
      <h2>iPhone（Safari）の場合</h2>
      <ol>
        <li>Safari でこのページを開く</li>
        <li>画面下の <b>共有ボタン</b>（四角から矢印が出ているマーク）をタップ</li>
        <li>「<b>ホーム画面に追加</b>」をタップ →「<b>追加</b>」</li>
      </ol>
    </section>
    <section class="card guide-step${!isIOS() ? ' current' : ''}">
      <h2>Android（Chrome）の場合</h2>
      <ol>
        <li>Chrome でこのページを開く</li>
        <li>右上の <b>︙</b>（メニュー）をタップ</li>
        <li>「<b>ホーム画面に追加</b>」または「<b>アプリをインストール</b>」をタップ</li>
      </ol>
    </section>
  </div>` + myNav('menu');
}

// ---------- 画面：管理者 ----------

// 日付の計算（日本時間）
const DAY = 86400000;
// コーチが入れた課題を会員のホームに出す日数（入れた日から）
const TASK_DAYS = 30;
const daysAgo = (iso) => Math.floor((Date.now() - new Date(iso).getTime()) / DAY);
const isoDaysFrom = (n) => new Date(Date.now() + n * DAY).toISOString();
const monthStartIso = () => monthStart();
const MEETING_STATUS = { scheduled: ['予定', ''], done: ['完了', 'ok'], no_show: ['欠席', 'warn'], canceled: ['キャンセル', 'mute'] };
// オンラインミーティング：1回20分、毎時55分に始める（例：18:55〜19:15）。1人のコーチは1時間の枠に1件まで（もう1枠は店舗のレッスン）
const MEETING_MIN = 20;
// 結果の入力待ち：始まる時刻＋ミーティングの長さを過ぎても「予定」のまま（ダッシュボード・ミーティング・メニューの件数で同じ決まり）
const isLateMeeting = (m, now = Date.now()) => m.status === 'scheduled' && new Date(m.scheduled_at).getTime() + (m.duration_min || MEETING_MIN) * 60000 < now;
// 次の「:55」の枠（5分以上先）。日付と時刻（端末の時刻）を返す
function nextMeetingSlot(from = Date.now()) {
  const d = new Date(from + 5 * 60000);
  d.setSeconds(0, 0);
  if (d.getMinutes() > 55) d.setHours(d.getHours() + 1);
  d.setMinutes(55);
  return splitLocal(d.toISOString());
}
// 同じコーチの、同じ1時間の枠にあるミーティング。:55 開始のミーティングは、次の時間の枠（例：18:55 → 19時台）として数える
const meetingHourKey = (iso) => { const d = new Date(new Date(iso).getTime() + 10 * 60000); return `${d.toDateString()} ${d.getHours()}`; };
async function meetingClash(staffId, iso, exceptId = null) {
  if (!staffId) return [];
  const t = new Date(iso).getTime();
  const list = await sb.from('meetings').select('id, scheduled_at, duration_min, status, profiles!member_id(name)').eq('staff_id', staffId).neq('status', 'canceled')
    .gte('scheduled_at', new Date(t - 3 * 3600000).toISOString()).lte('scheduled_at', new Date(t + 3 * 3600000).toISOString())
    .then((r) => (r.error ? [] : r.data || []), () => []);
  return list.filter((m) => m.id !== exceptId && (meetingHourKey(m.scheduled_at) === meetingHourKey(iso)
    || Math.abs(new Date(m.scheduled_at).getTime() - t) < (m.duration_min || MEETING_MIN) * 60000));
}
// 二重予約の確認（同じコーチが同じ1時間に別のミーティングを持っているとき）。続けるなら true
async function confirmClash(staffId, iso, exceptId, staff) {
  const clash = await meetingClash(staffId, iso, exceptId);
  if (!clash.length) return true;
  return confirmDialog({
    title: '同じ時間に別のミーティングがあります',
    body: `<p><b>${esc(staffName(staff, staffId))}</b>さんは、同じ1時間の枠に別のミーティングが入っています。オンラインミーティングは、1人のコーチにつき1時間に1件までです。</p>
      <ul class="small">${clash.map((m) => `<li>${meetRange(m)}（${m.duration_min || MEETING_MIN}分）${esc(m.profiles?.name || '')}さん</li>`).join('')}</ul>
      <p class="small">このまま登録しますか？（2人で対応するときなど）</p>`,
    ok: '登録する',
  });
}
const meetingPill = (m) => {
  const late = isLateMeeting(m);
  const [label, cls] = late ? ['結果未入力', 'warn'] : MEETING_STATUS[m.status] || ['—', ''];
  return `<span class="pill ${cls}">${label}</span>`;
};
// ミーティングの支払い方法（権利を使う／都度払い）
const PAY_TYPE = { credit: ['権利', 'ok'], unpaid: ['都度払い・未払い', 'warn'], paid: ['都度払い・支払済', ''], free: ['無料', 'mute'] };
const payPill = (m) => (PAY_TYPE[m.pay_type] ? `<span class="pill ${PAY_TYPE[m.pay_type][1]}">${PAY_TYPE[m.pay_type][0]}</span>` : '');
// 管理画面のお知らせの種類
const NOTICE_KIND = {
  cancel_scheduled: ['Webで解約', 'warn'], cancel_withdrawn: ['解約を取り消し', 'ok'], canceled: ['契約終了', 'bad'],
  delete_requested: ['アカウント削除の申し込み', 'bad'], delete_restored: ['削除を取り消し', 'ok'], deleted: ['アカウント削除済み', 'mute'],
  rejoined: ['再登録', 'ok'],
};
// 動画の返信目標（提出から何時間以内に返すか）
const REPLY_TARGET_H = 48;
// 平均スコアより何打以上良ければ「好スコア」としてお知らせするか
const GREAT_MARGIN = 5;
// レッスンを送ってから何日見ていなければ「未読」としてお知らせするか
const UNREAD_DAYS = 3;
const hoursText = (h) => (h >= 48 ? `${Math.floor(h / 24)}日` : `${h}時間`);
// 返信目標までの残り時間（過ぎていれば超過時間）
const replyDue = (iso) => {
  const left = Math.ceil(REPLY_TARGET_H - (Date.now() - new Date(iso).getTime()) / 3600000);
  if (left <= 0) return { over: true, cls: 'late', text: `返信目標を${hoursText(Math.max(1, -left))}超過` };
  return { over: false, cls: left <= 12 ? 'soon' : '', text: `返信目標まであと${hoursText(left)}` };
};
// ---------- 対応者の共有（担当を固定しない運用で、二重対応・対応漏れを防ぐ）----------
// 20261112000000_staff_assign.sql を実行すると使える（実行前は表示しない）
const CLAIM_STALE_H = 6;  // 「対応中」のまま、これ以上たったら知らせる
const UNCLAIMED_H = 24;   // だれも手を付けないまま、これ以上たったら知らせる
let staffCache = null;
async function staffList() {
  if (!staffCache) staffCache = await sb.from('profiles').select('id, name').eq('role', 'admin').order('name').then((r) => r.data || [], () => []);
  return staffCache;
}
const staffName = (list, id) => list.find((x) => x.id === id)?.name || 'スタッフ';
const hoursSince = (iso) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 3600000));
const claimOn = (s) => s && 'claimed_by' in s;
const claimStale = (s) => claimOn(s) && s.claimed_by && hoursSince(s.claimed_at) >= CLAIM_STALE_H;
const claimIdle = (s) => claimOn(s) && !s.claimed_by && hoursSince(s.created_at) >= UNCLAIMED_H;
function claimBadge(s, staff) {
  if (!claimOn(s)) return '';
  if (!s.claimed_by) return `<span class="claim none">未着手${claimIdle(s) ? `（提出から${hoursText(hoursSince(s.created_at))}）` : ''}</span>`;
  const mine = s.claimed_by === state.profile.id;
  return `<span class="claim ${mine ? 'mine' : 'other'}${claimStale(s) ? ' stale' : ''}">🙋 ${mine ? 'あなた' : esc(staffName(staff, s.claimed_by))}が対応中（${fmtShort(s.claimed_at)}〜${claimStale(s) ? `・${hoursText(hoursSince(s.claimed_at))}` : ''}）</span>`;
}
function claimButton(s) {
  if (!claimOn(s)) return '';
  if (!s.claimed_by) return `<button type="button" class="btn btn-sm btn-gold" data-action="sub-claim" data-id="${s.id}">🙋 私が対応する</button>`;
  if (s.claimed_by === state.profile.id) return `<button type="button" class="btn btn-sm btn-sub" data-action="sub-release" data-id="${s.id}">対応をやめる</button>`;
  return `<button type="button" class="btn btn-sm btn-sub" data-action="sub-claim" data-id="${s.id}" data-other="1">代わりに対応する</button>`;
}
// 「自分の担当だけ」の切り替え（やること・提出動画・ミーティングの画面で共通）
const mineOnly = () => local.get('atg-mine') === '1';
const mineToggle = () => `<button type="button" class="btn btn-sm ${mineOnly() ? 'btn-gold' : 'btn-sub'}" data-action="mine-toggle" aria-pressed="${mineOnly()}">${mineOnly() ? '✓ ' : ''}自分の担当だけ表示</button>`;
const staffOptions = (list, sel) => `<option value="">（未定）</option>${list.map((x) => `<option value="${x.id}"${x.id === sel ? ' selected' : ''}>${esc(x.name || 'スタッフ')}</option>`).join('')}`;
const meetingStaffOn = () => sb.from('meetings').select('staff_id').limit(1).then((r) => !r.error, () => false);
// ミーティングの参加リンク・案内（20261115000000_concierge.sql を実行すると使える）
const meetingLinkOn = () => sb.from('meetings').select('join_url').limit(1).then((r) => !r.error, () => false);
const MEET_URL_KEY = 'atg-meet-url'; // 前に使った参加リンク（コーチのZoomが未登録のときだけ、入力を省くのに使う）
// コーチごとのZoomの部屋（20261123100000_staff_tools.sql を実行すると使える。スタッフだけが見られる）
let staffZoomCache = null;
async function staffZoom() {
  if (!staffZoomCache) staffZoomCache = await sb.from('staff_settings').select('staff_id, zoom_url, zoom_note').then((r) => (r.error ? null : new Map((r.data || []).map((x) => [x.staff_id, x]))), () => null);
  return staffZoomCache || new Map();
}
// ミーティングの登録・変更の画面で、コーチを選んだら、その人のZoomを参加リンクに入れる
function fillZoomFromStaff(wrap, zoom, force = false) {
  const sel = wrap.querySelector('select[name="staff_id"]'); const url = wrap.querySelector('[name="join_url"]'); const info = wrap.querySelector('[name="join_info"]');
  if (!sel || !url) return;
  const z = zoom.get(sel.value);
  const hint = wrap.querySelector('[data-zoom-hint]');
  if (z?.zoom_url) {
    if (force || !url.value.trim() || url.dataset.auto === '1') { url.value = z.zoom_url; url.dataset.auto = '1'; if (info && (force || !info.value.trim() || info.dataset.auto === '1')) { info.value = z.zoom_note || ''; info.dataset.auto = '1'; } }
    if (hint) hint.textContent = 'このコーチのZoomを入れました。';
  } else {
    // 前のコーチのZoomを自動で入れていたら、消しておく（別の人の部屋に案内しないように）
    if (url.dataset.auto === '1') { url.value = ''; delete url.dataset.auto; if (info?.dataset.auto === '1') { info.value = ''; delete info.dataset.auto; } }
    if (hint) hint.textContent = sel.value ? 'このコーチのZoomは未登録です（スタッフの「基本情報」で登録できます）。' : '';
  }
}
const meetLinkFields = (url = '', info = '') => `<label>参加リンク <span class="muted">（Zoom・Google Meet などのURL。任意）</span></label>
  <input name="join_url" type="url" maxlength="500" inputmode="url" placeholder="https://zoom.us/j/..." value="${esc(url)}">
  <label>案内 <span class="muted">（ミーティングID・パスコード・ひとこと。任意）</span></label>
  <textarea name="join_info" rows="3" maxlength="1000" placeholder="ミーティングID：123 456 7890&#10;パスコード：abc123&#10;開始5分前から入れます">${esc(info)}</textarea>
  <p class="muted small" style="margin:4px 0 0">会員のホームの「次回のミーティング」に「ミーティングに参加する」ボタンと案内が出ます。<span data-zoom-hint></span></p>`;
function meetLinkRow(v) {
  let url = String(v.join_url || '').trim();
  if (url && !/^https?:\/\//i.test(url) && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(url)) url = `https://${url}`; // 「zoom.us/j/…」のように https:// を省いたとき
  if (url && !/^https?:\/\/\S+$/i.test(url)) throw new Error('参加リンクは https:// から始まるURLを入れてください');
  if (url) local.set(MEET_URL_KEY, url);
  return { join_url: url || null, join_info: String(v.join_info || '').trim() };
}
// 会員のホームに出す「ミーティングに参加する」
// 参加リンクは http(s) のものだけ使う（それ以外は出さない）
const joinUrl = (m) => (m?.join_url && /^https?:\/\/\S+$/i.test(String(m.join_url).trim()) ? String(m.join_url).trim() : '');
const MEET_MIN = 20; // オンラインミーティングの長さ（分）。会員の画面の表示に使う
const meetEnd = (m) => new Date(m.scheduled_at).getTime() + (m.duration_min || MEET_MIN) * 60000;
// ミーティングの5分前から、終わる時刻まで
const JOIN_BEFORE_MIN = 5; // ミーティングの何分前から「ミーティングに参加する」を出すか（Zoom に入れる時刻）
const meetingLive = (m) => m?.status !== 'canceled' && Date.now() >= new Date(m.scheduled_at).getTime() - JOIN_BEFORE_MIN * 60000 && Date.now() <= meetEnd(m);
const zoomHelpLink = () => '<a class="zoom-help" href="#/help/zoom">Zoomの入り方を見る ›</a>';
// ホームのいちばん上に出す「ミーティングに参加する」（ミーティングの5分前〜終わるまで）
const joinNow = (m) => {
  const url = joinUrl(m);
  const started = Date.now() >= new Date(m.scheduled_at).getTime();
  return `<div class="next-action join-now cat-meeting"><span class="na-ico" aria-hidden="true">${icon('video')}</span>
    <span class="na-body"><span class="na-eyebrow">${started ? 'ミーティングの時間です' : 'まもなくミーティングです'}</span><b>${meetRange(m)} のオンラインミーティング（${m.duration_min || MEET_MIN}分）</b>
      ${url ? '' : `<small>参加のリンクがまだ表示されていません。お手数ですが、<a href="#/concierge">コンシェルジュサポート</a>かお電話（<a href="tel:${esc(CONTACT.tel)}">${esc(CONTACT.telDisplay)}</a>）でお知らせください。</small>`}</span>
    ${url ? `<a class="btn btn-gold btn-block join-go join-big" href="${esc(url)}" target="_blank" rel="noopener">▶ ミーティングに参加する</a>` : ''}
    ${m.join_info ? `<p class="pre small join-info">${esc(m.join_info)}</p>` : ''}
    ${Date.now() >= new Date(m.scheduled_at).getTime() + 5 * 60000 ? '<p class="small join-late">コーチの入室が遅れているときは、少しお待ちいただくか、LINEでお知らせください。</p>' : ''}
    <p class="small muted join-app">Zoomのアプリが入っていないときは、先にインストールしてください（iPhone は App Store、Android は Google Play）。</p>
    ${zoomHelpLink()}</div>`;
};
const joinBox = (m) => `<div class="join-box"><div class="join-h">${icon('video')}<b>${meetRange(m)} のミーティング</b><small>${m.duration_min || MEET_MIN}分</small></div>
  ${joinUrl(m) ? `<a class="btn btn-gold btn-block join-go" href="${esc(joinUrl(m))}" target="_blank" rel="noopener">▶ ミーティングに参加する</a>` : ''}
  ${m.join_info ? `<p class="pre small join-info">${esc(m.join_info)}</p>` : ''}
  ${'pre_at' in m ? (m.pre_at ? `<a class="join-pre done" href="#/meeting-pre/${m.id}">✓ 事前アンケートに回答済み（直す）</a>`
    : new Date(m.scheduled_at).getTime() - Date.now() < 8 * DAY ? `<a class="btn btn-sub btn-block join-pre" href="#/meeting-pre/${m.id}">📝 事前アンケートに答える（3分・前日までに）</a>` : '') : ''}
  ${zoomHelpLink()}</div>`;

// ---------- コンシェルジュサポート（会員とスタッフの連絡）----------
// スイングの質問は受けない（動画の質問欄・ミーティングへ案内する）。会員は用件を選んでから送る
// （ミーティングの予約・日時の変更は hacomono で行う。ここでは参加のしかたなどを受ける）
const CC_CATS = [['meeting', 'ミーティングの参加のしかた'], ['credits', '回数の追加'], ['payment', 'お支払い・ご契約'], ['app', 'アプリの使い方'], ['other', 'その他']];
// 用件ごとの入力例
const CC_PLACEHOLDER = {
  meeting: '例：ミーティングの参加リンクを押しても、Zoomが開きません',
  credits: '例：動画の添削を1回追加したいです',
  payment: '例：支払いのカードを変更したいです',
  app: '例：撮影・提出のボタンが見つかりません',
  other: 'ご用件をお書きください',
};
const CC_HOURS = '受付時間 11:00〜20:00　1〜2営業日以内にお返事します';
const CC_TEMPLATES = [
  ['スイングの質問への返信', 'ご質問ありがとうございます。\nスイングや練習のご相談は、次の撮影・提出の「質問」欄に書いていただくと、動画を見ながら詳しくお答えできます。オンラインミーティングでもお受けしていますので、ぜひご活用ください。'],
  ['ミーティングの案内', '次回のオンラインミーティングのご案内です。\nホームの「次回のミーティング」にある「▶ ミーティングに参加する」から入れます。開始5分前から入室できます。当日はよろしくお願いいたします。'],
  ['受け付けました', 'ご連絡ありがとうございます。内容を確認して、改めてご連絡いたします。'],
  ['日程変更の受付', 'ご連絡ありがとうございます。日程の変更を承りました。ご都合のよい日時の候補を2〜3つ教えていただけますか？'],
];
const ccCat = (k) => (k === 'quick' ? '' : (CC_CATS.find(([v]) => v === k) || [, ''])[1]);
// やりとりの表示（staffView：スタッフが見るとき。会員の連絡が左、スタッフが右）
function ccThread(list, staffView, nameOf = () => '') {
  if (!list.length) return '';
  let day = '';
  return list.map((m) => {
    const d = fmtDate(m.created_at); const head = d !== day ? `<div class="cc-day">${d}</div>` : ''; day = d;
    const mine = staffView ? m.from_staff : !m.from_staff;
    const who = m.from_staff ? (staffView ? (nameOf(m.sender_id) || 'スタッフ') : 'コンシェルジュ') : (staffView ? '会員' : '');
    const t = new Date(m.created_at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const read = mine && m.read_at ? '<span class="cc-read">既読</span>' : '';
    return `${head}<div class="cc-msg ${mine ? 'me' : 'them'}${m.from_staff ? ' staff' : ''}">
      ${who ? `<div class="cc-who">${esc(who)}${ccCat(m.category) ? ` <span class="cc-tag">${ccCat(m.category)}</span>` : ''}</div>` : (ccCat(m.category) ? `<div class="cc-who"><span class="cc-tag">${ccCat(m.category)}</span></div>` : '')}
      <div class="cc-bubble">${esc(m.body).replace(/\n/g, '<br>')}</div><div class="cc-meta">${read}${t}</div></div>`;
  }).join('');
}
const ccScroll = () => setTimeout(() => { const t = document.querySelector('.cc-thread'); if (t?.lastElementChild) t.lastElementChild.scrollIntoView({ block: 'center' }); }, 60);
async function viewConcierge() {
  const p = state.profile;
  const r = await sb.from('concierge_messages').select('*').eq('member_id', p.id).order('created_at').limit(300).then((x) => x, (e) => ({ error: e }));
  if (r.error) {
    return header('コンシェルジュサポート', 'menu') + `<div class="content"><div class="card"><p>コンシェルジュサポートは準備中です。ご連絡はLINEでお願いします。ミーティングの予約・変更は、下の「ミーティングを予約する」からできます。</p>${lineBtn('LINEで連絡する')}${bookBtn()}</div></div>` + memberNav('menu');
  }
  const list = r.data || [];
  if (list.some((m) => m.from_staff && !m.read_at)) sb.rpc('concierge_mark_read', { p_member: p.id }).then(() => { state.ccUnread = 0; }, () => {});
  if (list.length) ccScroll();
  return header('コンシェルジュサポート', 'menu') + `<div class="content cc-page">
    <div class="card cc-guide">
      <b>こちらでお受けしていること</b>
      <ul><li>アプリの使い方</li><li>お支払い・ご契約の手続き</li><li>ミーティングの参加のしかた（Zoomの入り方など）</li></ul>
      <p class="cc-note">ミーティングの<b>予約・日時の変更</b>は、hacomono（LINEの予約と同じ画面）からお願いします。</p>
      ${bookBtn({ note: false })}
      <p class="cc-note">スイングや練習のご質問は、<a class="cc-sub-link" href="#/submit">撮影・提出のとき</a>の「質問」欄か、オンラインミーティングでお受けしています（動画を見ながらお答えできるため）。</p>
      <p class="muted small" style="margin:6px 0 0">${CC_HOURS}</p>
    </div>
    <div class="cc-thread">${list.length ? ccThread(list, false) : '<p class="muted small cc-empty">まだやりとりはありません。ミーティングの案内なども、ここに届きます。</p>'}</div>
    <form class="form card cc-form" data-form="concierge">
      <p class="cc-hint">ご用件を選ぶと入力欄が出ます</p>
      <fieldset class="cc-cats"><legend>ご用件を選んでください</legend>${CC_CATS.map(([k, l]) => `<label class="chip"><input type="radio" name="category" value="${k}" required data-cc-cat><span>${l}</span></label>`).join('')}</fieldset>
      <div class="cc-compose hidden">
        <label for="cc-body">内容</label><textarea id="cc-body" name="body" rows="4" maxlength="1000" required></textarea>
        <button class="btn-block" type="submit">送る</button>
      </div>
    </form>
  </div>` + memberNav('menu');
}
// スタッフ：お返事待ちを探す。会員の最後の連絡が、スタッフの最後の返信と「対応不要」にした日時より新しいもの
// 自動で送った連絡（事前アンケートのお願い・ミーティングのお礼など。is_auto）は、返信として数えない
// done：会員ID → 「対応不要」にした日時
const tms = (iso) => (iso ? new Date(iso).getTime() : 0);
function ccPending(msgs, done = new Map()) {
  const lastMember = new Map(); const lastStaff = new Map();
  msgs.forEach((m) => { if (!m.is_auto) (m.from_staff ? lastStaff : lastMember).set(m.member_id, m); });
  return [...lastMember.values()].filter((m) => tms(m.created_at) > Math.max(tms(lastStaff.get(m.member_id)?.created_at), tms(done.get(m.member_id))));
}
// コンシェルジュサポートの連絡と「対応不要」を読み込む（設定前は null）
async function loadConcierge(days = 60) {
  const [r, t] = await Promise.all([
    fetchAll(() => sb.from('concierge_messages').select('*').gte('created_at', isoDaysFrom(-days)).order('created_at')).catch((e) => ({ error: e })),
    sb.from('concierge_threads').select('member_id, done_at').then((x) => (x.error ? [] : x.data || []), () => []),
  ]);
  if (r.error) return null;
  const done = new Map(t.filter((x) => x.done_at).map((x) => [x.member_id, x.done_at]));
  return { msgs: r.data || [], done, pending: ccPending(r.data || [], done) };
}
// ダッシュボードから「声をかける」：定型文を入れた状態で、その会員との連絡を開く
const HACOMONO_URL = 'https://alltimegolf.hacomono.jp';
const ccNudgeBtn = (memberId, text, label = '声をかける') => `<button type="button" class="btn btn-sm btn-sub" data-action="cc-nudge" data-member="${memberId}" data-text="${esc(text)}">${label}</button>`;
// ミーティングの案内（次回のミーティングの日時・参加リンクを入れる）
function ccMeetingGuide(mt) {
  if (!mt) return CC_TEMPLATES[1][1];
  const end = new Date(new Date(mt.scheduled_at).getTime() + (mt.duration_min || MEETING_MIN) * 60000);
  const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return ['次回のオンラインミーティングのご案内です。',
    `日時：${fmtShort(mt.scheduled_at)}〜${hm(end)}（${mt.duration_min || MEETING_MIN}分）`,
    mt.join_url ? `参加リンク（Zoom）：${mt.join_url}` : '',
    (mt.join_info || '').trim(),
    'ホームの「次回のミーティング」にある「▶ ミーティングに参加する」からも入れます。開始5分前から入室できます。当日はよろしくお願いいたします。'].filter(Boolean).join('\n');
}
async function viewConciergeAdmin(memberId) {
  const staff = await staffList();
  const nameOf = (id) => staff.find((x) => x.id === id)?.name || '';
  if (!memberId) {
    const [cc, people] = await Promise.all([
      loadConcierge(180),
      must(fetchAll(() => sb.from('profiles').select('id, name, role, email, plan, subscription_status, access_until').order('name'))),
    ]);
    if (!cc) return header('コンシェルジュサポート', 'admin/dashboard') + '<div class="content"><div class="error">データベースの設定（20261115000000_concierge.sql）がまだのため使えません。</div></div>' + adminNav('admin/concierge');
    const members = people.filter((m) => m.role !== 'admin'); const nm = new Map(members.map((m) => [m.id, m.name || '（名前未設定）']));
    ccMembers = members; // 「会員に新しく送る」の検索に使う
    const waiting = new Map(cc.pending.map((m) => [m.member_id, m]));
    const last = new Map(); cc.msgs.forEach((m) => last.set(m.member_id, m));
    // お返事待ちを上に（お返事待ちは、会員からの連絡を表示する）
    const threads = [...last.values()].map((m) => waiting.get(m.member_id) || m)
      .sort((a, b) => Number(waiting.has(b.member_id)) - Number(waiting.has(a.member_id)) || (a.created_at < b.created_at ? 1 : -1));
    const stateOf = (m) => {
      if (waiting.has(m.member_id)) return `<span class="pill warn">お返事待ち</span>${ccCat(m.category) ? ` <span class="cc-tag">${ccCat(m.category)}</span>` : ''}`;
      if (!m.from_staff && tms(cc.done.get(m.member_id)) >= tms(m.created_at)) return '<span class="pill mute">対応不要</span>';
      if (m.is_auto) return '<span class="pill mute">自動の連絡</span>';
      return '<span class="pill">返信済み</span>';
    };
    return header('コンシェルジュサポート', 'admin/dashboard') + `<div class="content">
      <p class="page-lead">会員とのご連絡です。<b>お返事待ち</b>は、会員から届いてまだ返していないものです（自動で送った連絡は、返信に数えません）。返信がいらない連絡は、開いて「対応不要」にできます。</p>
      <form class="form card cc-new" data-form="cc-open"><label for="cc-member-q">会員に新しく送る</label>
        <div class="cc-pick"><input type="search" id="cc-member-q" class="member-search" data-member-search data-list="cc" placeholder="名前・メールで検索" aria-label="会員を名前・メールで検索" autocomplete="off">
        <div class="row-inline"><select name="member_id" required aria-label="会員を選ぶ">${memberOptionsHtml(members)}</select><button type="submit" class="btn btn-sm">開く</button></div></div></form>
      ${threads.length ? threads.map((m) => `<a class="card cc-row${waiting.has(m.member_id) ? ' wait' : ''}" href="#/admin/concierge/${m.member_id}">
        <div class="between"><b>${esc(nm.get(m.member_id) || '（削除された会員）')}</b><span class="muted small">${fmtShort(m.created_at)}</span></div>
        <div class="small">${stateOf(m)} ${esc(m.body.slice(0, 60))}</div></a>`).join('') : emptyBox('💬', 'まだやりとりはありません')}
    </div>` + adminNav('admin/concierge');
  }
  const [r, m, nextMt, thread] = await Promise.all([
    sb.from('concierge_messages').select('*').eq('member_id', memberId).order('created_at').limit(500).then((x) => x, (e) => ({ error: e })),
    must(sb.from('profiles').select('id, name, email, plan').eq('id', memberId).maybeSingle()),
    sb.from('meetings').select('*').eq('member_id', memberId).eq('status', 'scheduled').gte('scheduled_at', new Date(Date.now() - 2 * 3600000).toISOString()).order('scheduled_at').limit(1)
      .then((x) => (x.error ? null : x.data?.[0] || null), () => null),
    sb.from('concierge_threads').select('done_at').eq('member_id', memberId).maybeSingle().then((x) => (x.error ? undefined : x.data), () => undefined),
  ]);
  if (r.error) return header('コンシェルジュサポート', 'admin/concierge') + '<div class="content"><div class="error">データベースの設定（20261115000000_concierge.sql）がまだのため使えません。</div></div>' + adminNav('admin/concierge');
  if (!m) return header('コンシェルジュサポート', 'admin/concierge') + '<div class="content"><div class="empty">会員が見つかりません</div></div>' + adminNav('admin/concierge');
  const list = r.data || [];
  const doneAt = thread?.done_at || null;
  const waiting = ccPending(list, new Map(doneAt ? [[memberId, doneAt]] : [])).length > 0;
  const lastMember = list.filter((x) => !x.from_staff).at(-1);
  // 定型文（ミーティングの案内は、次回のミーティングの日時と参加リンクを入れる）
  state.ccTpls = CC_TEMPLATES.map(([l, t]) => [l, l === 'ミーティングの案内' ? ccMeetingGuide(nextMt) : t]);
  // ダッシュボードの「声をかける」から来たときは、その文を入れておく
  const draft = state.ccDraft?.member === memberId ? state.ccDraft.text : '';
  state.ccDraft = null;
  if (list.some((x) => !x.from_staff && !x.read_at)) sb.rpc('concierge_mark_read', { p_member: memberId }).then(() => {}, () => {});
  if (list.length) ccScroll();
  return header(`${m.name || '会員'}さんとの連絡`, 'admin/concierge') + `<div class="content cc-page">
    <div class="card cc-meta-card"><div class="between"><div>${memberLink(m.id, m.name)}<span class="muted small">　${esc(planLabel(m.plan))}</span></div>
      ${nextMt ? `<span class="small">次回のミーティング <b>${fmtShort(nextMt.scheduled_at)}</b>　参加リンク：${nextMt.join_url ? '<span class="pill ok">あり</span>' : `<span class="pill warn">なし</span>`}
        <button type="button" class="btn btn-sm btn-sub" data-action="meeting-move" data-id="${nextMt.id}" data-at="${nextMt.scheduled_at}" data-min="${nextMt.duration_min}" data-staff="${esc(nextMt.staff_id || '')}">リンク・日時</button></span>` : '<span class="muted small">次回のミーティングは未定</span>'}</div></div>
    <div class="cc-thread">${list.length ? ccThread(list, true, nameOf) : '<p class="muted small cc-empty">まだやりとりはありません。</p>'}</div>
    ${waiting ? `<div class="card cc-wait-bar"><span class="pill warn">お返事待ち</span><span class="small grow">返信がいらない連絡（「ありがとうございました」など）は、「対応不要」にするとお返事待ちから外れます。</span>
        <button type="button" class="btn btn-sm btn-sub" data-action="cc-done" data-member="${m.id}">対応不要にする</button></div>`
      : doneAt && lastMember && tms(doneAt) >= tms(lastMember.created_at) ? `<p class="muted small cc-done-note">${fmtShort(doneAt)} に「対応不要」にしました。会員から新しい連絡が届くと、またお返事待ちになります。</p>` : ''}
    <form class="form card cc-form" data-form="cc-reply"><input type="hidden" name="member_id" value="${m.id}">
      <div class="cc-tpls"><span class="muted small">定型文：</span>${state.ccTpls.map(([l], i) => `<button type="button" class="btn btn-sm btn-sub" data-action="cc-tpl" data-i="${i}">${esc(l)}</button>`).join('')}</div>
      <label for="cc-reply">返信</label><textarea id="cc-reply" name="body" rows="5" maxlength="1000" required>${esc(draft)}</textarea>
      <label class="chk-line"><input type="checkbox" name="email" checked> 会員にメールでも知らせる <span class="muted small">（お知らせメールを止めている会員と、1時間以内にメールを送った会員には送りません）</span></label>
      <button class="btn-block" type="submit">送る</button>
    </form>
  </div>` + adminNav('admin/concierge');
}

// ベスト更新・ベストタイ・平均より大きく良いスコアを探す（18ホールのみ）
// お祝いを送る（ダッシュボードのベスト更新・会員詳細から）。会員のアプリのホームに届く
const CELE_TEMPLATES = {
  best: (n, sc) => [`ベストスコア更新！ ${sc}`, `${n}さん、ベストスコア更新おめでとうございます！\n${sc}は、これまでの練習の成果です。この調子で次の目標に向かっていきましょう！`, 'trophy'],
  tie: (n, sc) => [`ベストスコアタイ！ ${sc}`, `${n}さん、ベストスコアタイ、おめでとうございます！\n安定して良いスコアが出せるようになってきましたね。次は更新を狙いましょう！`, 'flag'],
  great: (n, sc) => [`ナイスラウンド！ ${sc}`, `${n}さん、ナイスラウンドでした！\n${sc}は平均より大きく良いスコアです。練習の成果がしっかり出ていますね。`, 'fire'],
  free: (n) => ['', `${n}さん、`, 'party'],
};
async function sendCelebration(d) {
  const [title, message, stamp] = (CELE_TEMPLATES[d.kind] || CELE_TEMPLATES.free)(d.name || '', d.score || '');
  const v = await confirmDialog({
    title: 'お祝いを送る',
    body: `${d.label ? `<p class="small" style="margin:0 0 6px">${esc(d.label)}</p>` : ''}<div class="form modal-form">
      <label>スタンプ</label><div class="stamp-pick">${Object.entries(STAMP).map(([k, e]) => `<label><input type="radio" name="stamp_r" value="${k}"${k === stamp ? ' checked' : ''} data-stamp-radio><span>${e}</span></label>`).join('')}</div>
      <input type="hidden" name="stamp" value="${stamp}">
      <label>タイトル</label><input name="title" maxlength="60" required value="${esc(title)}" placeholder="例：入会1か月おめでとうございます！">
      <label>メッセージ <span class="muted">（会員のアプリに届きます）</span></label>
      <textarea name="message" rows="5" maxlength="1000">${esc(message)}</textarea>
    </div>`,
    ok: 'アプリに送る',
  });
  if (!v) return;
  await must(sb.from('celebrations').insert({ member_id: d.member, round_id: d.round || null, stamp: v.stamp, title: v.title.trim(), message: v.message.trim() }));
  if (d.round) await sb.from('admin_acks').upsert({ kind: 'celebration', ref_id: d.round }).then(() => {}, () => {});
  toast('🏆 お祝いを送りました'); render();
}

function findCelebrations(rounds, people, acked = new Set(), days = 14) {
  const byMember = new Map();
  rounds.filter((r) => r.holes === 18).forEach((r) => {
    if (!byMember.has(r.member_id)) byMember.set(r.member_id, []);
    byMember.get(r.member_id).push(r);
  });
  const out = [];
  for (const [mid, list] of byMember) {
    list.sort((a, b) => (a.played_on !== b.played_on ? (a.played_on < b.played_on ? -1 : 1) : (a.created_at < b.created_at ? -1 : 1)));
    const p = people.find((x) => x.id === mid) || {};
    list.forEach((r, i) => {
      if (daysAgo(r.created_at) > days || acked.has(r.id)) return;
      const prev = list.slice(0, i);
      const best = prev.length ? Math.min(...prev.map((x) => x.score)) : p.best_score ?? null;
      const recent = prev.slice(-AVG_ROUNDS);
      const avg = recent.length ? recent.reduce((t, x) => t + x.score, 0) / recent.length : p.avg_score ?? null;
      const tags = [];
      if (best != null && r.score < best) tags.push(['best', `ベストスコア更新！（これまで ${best}）`]);
      else if (best != null && r.score === best) tags.push(['tie', 'ベストスコアタイ']);
      if (avg != null && avg - r.score >= GREAT_MARGIN) tags.push(['great', `平均（${Math.round(avg * 10) / 10}）より ${Math.round((avg - r.score) * 10) / 10}打 良い`]);
      if (tags.length) out.push({ r, tags, name: p.name });
    });
  }
  return out.sort((a, b) => (a.r.created_at < b.r.created_at ? 1 : -1));
}
// 取り消し依頼への対応ボタン（削除する／断る）
const subCancelButtons = (x) => `<button type="button" class="btn btn-sm btn-danger" data-action="sub-delete" data-id="${x.id}" data-path="${esc(x.video_deleted_at ? '' : x.video_path)}" data-label="${esc(`${x.profiles?.name || ''}さん ${fmtDate(x.created_at)} ${x.club} / ${x.angle}`)}">削除する</button>
  <button type="button" class="btn btn-sm btn-sub" data-action="sub-cancel-reject" data-id="${x.id}">削除しない</button>`;
const memberLink = (id, name) => `<a href="#/admin/member/${id}">${esc(name || '（名前未設定）')}</a>`;

// 日本時間の日付（YYYY-MM-DD）と、今月の1日・月末
const JST_MS = 9 * 3600000;
const jstYmd = (d = new Date()) => new Date(new Date(d).getTime() + JST_MS).toISOString().slice(0, 10);
const jstMonthFirst = () => `${jstYmd().slice(0, 7)}-01`;
const jstMonthEnd = () => { const [y, m] = jstYmd().split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
const jstMonthStartIso = () => new Date(`${jstMonthFirst()}T00:00:00+09:00`).toISOString();

// 「対応が必要」の数え方（ダッシュボードとメニューの件数で同じ決まりを使う）
function adminTodoParts({ pending, meetings, allMeetings, people, notices, ccWait, rmSoon }) {
  const active = people.filter(isActive);
  const now = Date.now();
  const lateMeetings = meetings.filter((m) => isLateMeeting(m, now));
  const monthFrom = new Date(monthStartIso()).getTime();
  const metThisMonth = new Set(allMeetings.filter((m) => ['scheduled', 'done'].includes(m.status) && new Date(m.scheduled_at).getTime() >= monthFrom).map((m) => m.member_id));
  const needMeeting = active.filter((m) => hasMeetingPlan(m.plan) && !metThisMonth.has(m.id));
  const unpaid = allMeetings.filter((m) => m.pay_type === 'unpaid' && m.status !== 'canceled');
  const soonExpire = people.filter((m) => m.access_until && m.access_until >= today() && m.access_until <= isoDaysFrom(14).slice(0, 10));
  const pastDue = people.filter((m) => m.subscription_status === 'past_due');
  const cancelReq = pending.filter((x) => x.cancel_requested_at);
  const todo = ccWait + notices + cancelReq.length + pending.length + lateMeetings.length + needMeeting.length + unpaid.length + rmSoon + pastDue.length + soonExpire.length;
  return { active, lateMeetings, needMeeting, unpaid, soonExpire, pastDue, cancelReq, todo };
}

// メニューの件数（やること・確認待ちの動画・結果未入力のミーティング・コンシェルジュのお返事待ち）
// 画面を開くたびに読み直すと重いので、20秒以内は前の数を使う（操作したあと・1分ごとの更新では読み直す）
let badgeAt = 0;
async function loadAdminBadges(force = false) {
  if (!force && Date.now() - badgeAt < 20000) return;
  badgeAt = Date.now();
  const soft = (q, empty = []) => q.then((r) => (r.error ? empty : r.data ?? empty), () => empty);
  const [pendAll, meetingsAll, people, rmSoon, notices, cc] = await Promise.all([
    soft(sb.from('submissions').select('*').eq('status', 'pending')),
    soft(sb.from('meetings').select('*').gte('scheduled_at', isoDaysFrom(-45))),
    soft(fetchAll(() => sb.from('profiles').select('id, role, plan, subscription_status, access_until').neq('role', 'admin'))),
    sb.from('roadmap_items').select('id', { count: 'exact', head: true }).is('drill_id', null).eq('hidden', false).gte('publish_on', today()).lte('publish_on', isoDaysFrom(14).slice(0, 10)).then((r) => r.count || 0, () => 0),
    sb.from('member_notices').select('id', { count: 'exact', head: true }).is('acked_at', null).then((r) => Math.min(50, r.count || 0), () => 0),
    loadConcierge(60).catch(() => null),
  ]);
  const me = state.profile.id;
  const mine = mineOnly();
  const pending = mine ? pendAll.filter((x) => x.claimed_by === me) : pendAll;
  const meetings = mine ? meetingsAll.filter((m) => m.staff_id === me) : meetingsAll;
  const parts = adminTodoParts({ pending, meetings, allMeetings: meetingsAll, people, notices, ccWait: cc?.pending.length || 0, rmSoon });
  state.adminPending = pendAll.length;
  state.adminMeetingTodo = parts.lateMeetings.length;
  state.adminCcWait = cc?.pending.length || 0;
  state.adminTodo = parts.todo;
}
// メニューの件数だけを書き換える（入力中の画面を作り直さないように）
function paintNavBadges() {
  const counts = { 'admin/dashboard': state.adminTodo, 'admin/inbox': state.adminPending, 'admin/meetings': state.adminMeetingTodo, 'admin/concierge': state.adminCcWait };
  Object.entries(counts).forEach(([path, n]) => {
    const a = document.querySelector(`.nav a[href="#/${path}"]`); if (!a) return;
    let em = a.querySelector('.nav-badge');
    if (!n) { em?.remove(); return; }
    if (!em) { em = document.createElement('em'); em.className = 'nav-badge'; a.appendChild(em); }
    em.textContent = n; em.setAttribute('aria-label', `未読${n}件`);
  });
}
// スタッフの画面を開いている間は、1分ごとに件数を読み直す
setInterval(() => {
  if (document.visibilityState !== 'visible' || !state.session || state.profile?.role !== 'admin' || getRoute()[0] !== 'admin') return;
  loadAdminBadges(true).then(paintNavBadges, () => {});
}, 60000);

// ダッシュボード：対応が必要なことを1画面にまとめる
async function viewDashboard() {
  // 今月の権利をまだ受け取っていない会員に付与する（自動付与の予備。1回のログインにつき1回だけ）
  if (!state.creditsGranted) { state.creditsGranted = true; await sb.rpc('grant_monthly_credits').then(() => {}, () => {}); }
  const today0 = new Date(); today0.setHours(0, 0, 0, 0);
  let [members, pending, meetings, rmSoon, rmAll, subs30, practice30, rounds30, refs7, rounds18, acks, notices, unread] = await Promise.all([
    must(fetchAll(() => sb.from('profiles').select('id, name, email, role, plan, subscription_status, access_until, current_period_end, created_at, best_score, avg_score').order('created_at', { ascending: false }))),
    must(sb.from('submissions').select('*, profiles!member_id(name)').eq('status', 'pending').order('created_at')),
    must(sb.from('meetings').select('*, profiles!member_id(name)').gte('scheduled_at', isoDaysFrom(-45)).order('scheduled_at')),
    must(sb.from('roadmap_items').select('id, member_id, publish_on, theme, profiles(name)').is('drill_id', null).eq('hidden', false).gte('publish_on', today()).lte('publish_on', isoDaysFrom(14).slice(0, 10)).order('publish_on')),
    must(fetchAll(() => sb.from('roadmap_items').select('member_id, publish_on, theme, drill_id, hidden, published_at'))),
    must(sb.from('submissions').select('member_id, created_at').gte('created_at', isoDaysFrom(-30))),
    must(sb.from('roadmap_practice').select('member_id, practiced_on').gte('practiced_on', isoDaysFrom(-30).slice(0, 10))),
    must(sb.from('rounds').select('member_id, played_on, created_at, score, course_name, profiles(name)').gte('created_at', isoDaysFrom(-30)).order('created_at', { ascending: false })),
    must(sb.from('roadmap_reflections').select('member_id, body, updated_at, profiles(name)').gte('updated_at', isoDaysFrom(-7)).order('updated_at', { ascending: false })),
    must(fetchAll(() => sb.from('rounds').select('id, member_id, played_on, created_at, score, holes, course_name').eq('holes', 18))),
    sb.from('admin_acks').select('ref_id').eq('kind', 'celebration').then((r) => r.data || []), // 設定前でも動くように
    sb.from('member_notices').select('*').is('acked_at', null).order('created_at', { ascending: false }).limit(50).then((r) => r.data || []),
    must(sb.from('lessons').select('id, member_id, title, created_at, profiles!member_id(name)').is('read_at', null).lte('created_at', isoDaysFrom(-UNREAD_DAYS)).gte('created_at', isoDaysFrom(-60)).order('created_at')),
  ]);
  const soft = (q) => q.then((r) => (r.error ? null : r.data || []), () => null);
  // コンシェルジュのお返事待ち・権利（今月末の期限・動画の残り）・今月の提出・毎月の付与・自動処理の失敗（どれも設定前でも動くように）
  const [cc, liveCredits, subsMonth, lastGrant, monthGrant, jobFails, planApps] = await Promise.all([
    loadConcierge(60).catch(() => null),
    soft(fetchAll(() => sb.from('credits').select('member_id, kind, expires_on').is('used_at', null).gte('expires_on', today()))),
    soft(fetchAll(() => sb.from('submissions').select('member_id').gte('created_at', jstMonthStartIso()))),
    soft(sb.from('credit_grants').select('granted_at').order('granted_at', { ascending: false }).limit(1)),
    soft(sb.from('credit_grants').select('member_id').eq('period', jstMonthFirst()).limit(1)),
    soft(sb.from('job_runs').select('*').eq('ok', false).gte('ran_at', isoDaysFrom(-14)).order('ran_at', { ascending: false }).limit(20)),
    // hacomono での申込み（確認待ち）
    soft(sb.from('plan_applications').select('member_id, plan, applied_at').is('confirmed_at', null).order('applied_at')),
  ]);
  const ccWait = cc?.pending || [];
  const people = members.filter((m) => m.role !== 'admin');
  const staff = members.filter((m) => m.role === 'admin');
  const nameOf = (id) => people.find((m) => m.id === id)?.name || '（名前未設定）';
  const now = Date.now();
  // 自分の担当だけ：自分が対応中の動画・自分が対応するミーティングに絞る
  const me = state.profile.id;
  const mine = mineOnly();
  const allPending = pending;
  const allMeetings = meetings;
  if (mine) {
    pending = pending.filter((x) => x.claimed_by === me);
    meetings = meetings.filter((m) => m.staff_id === me);
  }
  const idleSubs = allPending.filter(claimIdle);
  const staleSubs = allPending.filter(claimStale);
  const { active, lateMeetings, needMeeting, unpaid, soonExpire, pastDue, cancelReq, todo } = adminTodoParts({ pending, meetings, allMeetings, people, notices: notices.length, ccWait: ccWait.length, rmSoon: rmSoon.length });
  const upcoming = meetings.filter((m) => m.status === 'scheduled' && new Date(m.scheduled_at).getTime() >= now - 30 * 60000 && new Date(m.scheduled_at).getTime() < now + 7 * DAY);
  const todayMeetings = upcoming.filter((m) => new Date(m.scheduled_at).toDateString() === new Date().toDateString());
  const withRoadmap = new Set(rmAll.map((r) => r.member_id));
  const noRoadmap = active.filter((m) => !withRoadmap.has(m.id));
  const newcomers = people.filter((m) => !isActive(m) && daysAgo(m.created_at) <= 30);
  // 今月末で切れる回数がある会員（日本時間の月末までに期限が来る、まだ使っていない権利）
  const monthEndYmd = jstMonthEnd();
  const creditBy = (rows, fn) => (rows || []).filter(fn).reduce((a, c) => { const x = a.get(c.member_id) || { video: 0, meeting: 0 }; x[c.kind] = (x[c.kind] || 0) + 1; return a.set(c.member_id, x); }, new Map());
  const expiring = creditBy(liveCredits, (c) => c.expires_on <= monthEndYmd);
  const expiringList = active.filter((m) => expiring.has(m.id));
  const videoLeft = creditBy(liveCredits, (c) => c.kind === 'video');
  const sentThisMonth = new Set((subsMonth || []).map((x) => x.member_id));
  const noVideo = liveCredits && subsMonth ? active.filter((m) => !sentThisMonth.has(m.id) && videoLeft.get(m.id)?.video > 0) : [];
  const mdEnd = fmtMD(monthEndYmd);
  const expText = (x) => [x.video && `動画${x.video}回`, x.meeting && `ミーティング${x.meeting}回`].filter(Boolean).join('・');
  const nudgeMeeting = `今月のオンラインミーティングのご予約がまだのようです。\nhacomono（${HACOMONO_URL}）から、ご都合のよい日時をご予約ください（1回20分・Zoom）。\nご不明な点があれば、こちらにご連絡ください。`;
  const nudgeExpire = (x) => `今月末（${mdEnd}）で、${expText(x)}の権利の期限が切れます。期限までにぜひご利用ください。\n${x.video ? '動画は、アプリの「撮影・提出」から送れます。\n' : ''}${x.meeting ? `ミーティングは、hacomono（${HACOMONO_URL}）からご予約ください。\n` : ''}ご不明な点があれば、こちらにご連絡ください。`;
  const nudgeVideo = (n) => `今月はまだスイング動画が届いていないようです。動画を送れる回数が、あと${n}回あります。\nアプリの「撮影・提出」から送っていただくと、コーチが解説をお返しします。お待ちしています。`;
  // 毎月の付与：最後に付与した日と、今月分が付与されていないときの注意（1日の 1:00 を過ぎても今月分がないとき）
  const grantLate = monthGrant && !monthGrant.length && Date.now() > new Date(`${jstMonthFirst()}T01:00:00+09:00`).getTime() && active.some((m) => planCredits(m.plan));
  const moved = new Set([...subs30.map((x) => x.member_id), ...practice30.map((x) => x.member_id), ...rounds30.map((x) => x.member_id)]);
  const quiet = active.filter((m) => !moved.has(m.id) && daysAgo(m.created_at) > 14);
  const oldestWait = pending.length ? daysAgo(pending[0].created_at) : 0;
  const overdue = pending.filter((x) => replyDue(x.created_at).over);
  const celebrations = findCelebrations(rounds18, people, new Set(acks.map((a) => a.ref_id)));
  state.adminTodo = todo;
  state.adminMeetingTodo = lateMeetings.length;
  state.adminCcWait = ccWait.length;

  // kind: todo=対応が必要（赤・「対応が必要」の数に含む） / watch=様子を見る（黄） / info=お知らせ（青）
  const section = (title, icon, list, empty, more = '', kind = 'todo') => `<section class="card dash-sec ${kind}${list.length ? ' has' : ''}">
      <div class="dash-h"><span class="dash-i" aria-hidden="true">${icon}</span><b>${title}</b><span class="dash-n">${list.length}</span>${more}</div>
      ${list.length ? `<div class="dash-list">${list.join('')}</div>` : `<p class="dash-ok">✓ ${empty}</p>`}
    </section>`;
  const row = (main, sub = '', right = '') => `<div class="dash-row"><div class="grow">${main}${sub ? `<small>${sub}</small>` : ''}</div>${right}</div>`;
  const left = [
    ...(ccWait.length ? [section('コンシェルジュサポート：お返事待ち', '✉', ccWait.map((x) => row(`${memberLink(x.member_id, nameOf(x.member_id))}${ccCat(x.category) ? `　<span class="cc-tag">${ccCat(x.category)}</span>` : ''}`,
      `${esc(x.body.slice(0, 50))}${x.body.length > 50 ? '…' : ''}<br>${fmtShort(x.created_at)}`,
      `<span class="dash-btns"><button type="button" class="btn btn-sm btn-sub" data-action="cc-done" data-member="${x.member_id}">対応不要</button><a class="btn btn-sm" href="#/admin/concierge/${x.member_id}">返信する</a></span>`)), '', '<a class="dash-more" href="#/admin/concierge">すべての連絡 ›</a>')] : []),
    ...(notices.length ? [section('解約・退会のお知らせ', '!', notices.map((n) => row(`${n.member_id ? memberLink(n.member_id, n.member_name) : esc(n.member_name || '（削除済みの会員）')}　<span class="pill ${NOTICE_KIND[n.kind]?.[1] || ''}">${NOTICE_KIND[n.kind]?.[0] || ''}</span>`,
      `${esc(n.detail)}<br>${fmtShort(n.created_at)}`,
      `<button type="button" class="btn btn-sm btn-sub" data-action="notice-ack" data-id="${n.id}">確認済み</button>`)), '')] : []),
    ...(cancelReq.length ? [section('動画の取り消し依頼', '×', cancelReq.map((x) => row(`${memberLink(x.member_id, x.profiles?.name)}　${esc(x.club)} / ${esc(x.angle)}`,
      `${fmtDate(x.created_at)} 提出・${fmtShort(x.cancel_requested_at)} 依頼${x.cancel_reason ? `<br>理由：${esc(x.cancel_reason)}` : ''}`,
      subCancelButtons(x))), '')] : []),
    section(mine ? '自分が対応中の提出動画' : '確認待ちの提出動画', '▶', pending.map((x) => row(`${memberLink(x.member_id, x.profiles?.name)}　${esc(x.club)} / ${esc(x.angle)}`,
      `${fmtDate(x.created_at)} 提出・<b class="${replyDue(x.created_at).cls}">${replyDue(x.created_at).text}</b>${claimOn(x) ? `<br>${claimBadge(x, staff)}` : ''}`,
      `<span class="dash-btns">${claimButton(x)}<a class="btn btn-sm" href="#/admin/lesson/new/s/${x.id}">レッスンを書く</a></span>`)), mine ? '自分が対応中の動画はありません' : '確認待ちの動画はありません', '<a class="dash-more" href="#/admin/inbox">一覧 ›</a>'),
    ...(idleSubs.length ? [section(`だれも手を付けていない動画（${UNCLAIMED_H}時間以上）`, '?', idleSubs.map((x) => row(`${memberLink(x.member_id, x.profiles?.name)}　${esc(x.club)} / ${esc(x.angle)}`,
      `${fmtDate(x.created_at)} 提出・${hoursText(hoursSince(x.created_at))}たっています`, claimButton(x))), '', '', 'watch')] : []),
    ...(staleSubs.length ? [section(`「対応中」のまま止まっている動画（${CLAIM_STALE_H}時間以上）`, '…', staleSubs.map((x) => row(`${memberLink(x.member_id, x.profiles?.name)}　${esc(x.club)} / ${esc(x.angle)}`,
      claimBadge(x, staff), claimButton(x))), '', '', 'watch')] : []),
    ...(planApps?.length ? [section('hacomonoでの申込み（確認待ち）', '✎', planApps.map((x) => {
      const m = members.find((y) => y.id === x.member_id);
      const pl = PLANS.find((y) => y.id === x.plan);
      return row(memberLink(x.member_id, m?.name), `${esc(pl?.name || x.plan)}・${fmtShort(x.applied_at)} に「手続きを済ませた」${m && isActive(m) ? '・<b>もう利用できる状態です</b>' : ''}`,
        `<button type="button" class="btn btn-sm btn-gold" data-action="app-confirm" data-member="${x.member_id}" data-plan="${esc(x.plan)}">プランを有効にする</button>`);
    }), '', '<span class="muted small dash-note">hacomono で支払いを確かめてから</span>', 'info')] : []),
    section('ミーティング：結果の入力待ち', '!', lateMeetings.map((m) => row(`${memberLink(m.member_id, m.profiles?.name)}`, `${fmtShort(m.scheduled_at)} のミーティング`,
      `<a class="btn btn-sm" href="#/admin/prep/${m.id}">結果を入力</a>`)), '入力待ちのミーティングはありません'),
    section(mine ? '自分が対応するミーティング（7日）' : '今後7日のミーティング', '◷', upcoming.map((m) => row(`<b>${meetRange(m)}</b>　${memberLink(m.member_id, m.profiles?.name)}`, `${m.duration_min}分${todayMeetings.includes(m) ? '・<b class="today">今日</b>' : ''}${'staff_id' in m ? `・${m.staff_id ? `対応：${esc(staffName(staff, m.staff_id))}` : '<b class="late">対応者未定</b>'}` : ''}`,
      `<a class="btn btn-sm btn-sub" href="#/admin/prep/${m.id}">ミーティングモード</a>`)), '予定はありません', '<a class="dash-more" href="#/admin/meetings">ミーティング管理 ›</a>', 'info'),
    ...(unpaid.length ? [section('ミーティング：都度払いの未払い', '¥', unpaid.map((m) => row(memberLink(m.member_id, m.profiles?.name), `${fmtShort(m.scheduled_at)} のミーティング`,
      `<button type="button" class="btn btn-sm" data-action="meeting-paid" data-id="${m.id}">支払い済みにする</button>`)), '')] : []),
    section('今月まだミーティングの予約がない会員（hacomonoで未予約）', '◎', needMeeting.map((m) => row(memberLink(m.id, m.name), `${esc(planLabel(m.plan))}（ミーティングの権利つき）`,
      ccNudgeBtn(m.id, nudgeMeeting, '予約をお願いする'))), '全員、今月のミーティングの予約が入っています'),
    ...(liveCredits ? [section(`今月末（${mdEnd}）で切れる回数がある会員`, '⌛', expiringList.map((m) => row(memberLink(m.id, m.name), `${expText(expiring.get(m.id))} が今月末で期限切れ`,
      ccNudgeBtn(m.id, nudgeExpire(expiring.get(m.id))))), '今月末で切れる回数がある会員はいません', '', 'watch')] : []),
    ...(liveCredits && subsMonth ? [section('今月まだ動画を送っていない会員', '▶', noVideo.map((m) => row(memberLink(m.id, m.name), `動画の残り ${videoLeft.get(m.id).video}回`,
      ccNudgeBtn(m.id, nudgeVideo(videoLeft.get(m.id).video)))), '動画の回数が残っている会員は、全員今月送っています', '', 'watch')] : []),
  ];
  // 自動の処理の状態（毎月の付与・自動処理の失敗。データベースの設定前は出さない）
  const sysLines = [
    ...(lastGrant ? [`<div class="dash-row"><div class="grow">最終付与：<b>${lastGrant[0] ? jstYmd(lastGrant[0].granted_at).replaceAll('-', '/') : 'まだありません'}</b><small>毎月1日に、プランの回数（動画・ミーティング）を自動で付与します</small></div></div>`] : []),
    ...(grantLate ? [`<div class="dash-row"><div class="grow"><b class="late">今月分の付与がまだ行われていません</b><small>自動の付与が止まっている可能性があります。会員の「プラン・権利」から「今月分を付与」できます。続くときは管理者に連絡してください</small></div></div>`] : []),
    ...(jobFails || []).map((j) => `<div class="dash-row"><div class="grow"><b class="late">自動の処理に失敗：${esc(j.job)}</b><small>${fmtShort(j.ran_at)}${j.detail ? `・${esc(String(j.detail).slice(0, 120))}` : ''}</small></div></div>`),
  ];
  const sysSec = lastGrant || jobFails ? `<section class="card dash-sec sys-sec ${grantLate || jobFails?.length ? 'todo has' : 'info'}"><div class="dash-h"><span class="dash-i" aria-hidden="true">⚙</span><b>自動の処理</b>${grantLate || jobFails?.length ? `<span class="dash-n">${(grantLate ? 1 : 0) + (jobFails?.length || 0)}</span>` : ''}</div>
      <div class="dash-list">${sysLines.join('') || '<p class="dash-ok">✓ 問題はありません</p>'}</div></section>` : '';
  const right = [
    section('ロードマップ：ドリル未定（2週間以内に公開）', '◎', rmSoon.map((r) => row(memberLink(r.member_id, r.profiles?.name), `${fmtDate(r.publish_on)} 公開・${esc(r.theme || 'テーマ未定')}`,
      `<a class="btn btn-sm btn-sub" href="#/admin/roadmap/${r.member_id}">編集</a>`)), 'ドリル未定の月はありません'),
    section('ロードマップ未作成の契約中会員', '+', noRoadmap.map((m) => row(memberLink(m.id, m.name), `${esc(planLabel(m.plan))}・登録 ${fmtDate(m.created_at)}`)), '全員作成済みです', '', 'watch'),
    section('契約・支払い', '¥', [
      ...pastDue.map((m) => row(memberLink(m.id, m.name), '<b class="late">支払い遅延</b>')),
      ...soonExpire.map((m) => row(memberLink(m.id, m.name), `利用期限 ${fmtDate(m.access_until)}（あと${Math.max(0, Math.ceil((new Date(m.access_until) - today0) / DAY))}日）`)),
    ], '支払い遅延・期限切れ間近の会員はいません'),
    section('新規登録（未契約・30日以内）', '☆', newcomers.map((m) => row(memberLink(m.id, m.name), `${esc(m.email)}・${fmtDate(m.created_at)} 登録`)), '新しい登録はありません', '', 'info'),
    section(`レッスンを見ていない会員（${UNREAD_DAYS}日以上）`, '✉', unread.map((l) => row(memberLink(l.member_id, l.profiles?.name), `「${esc(l.title)}」${fmtDate(l.created_at)} 送付・${daysAgo(l.created_at)}日未読`)), '送ったレッスンはすべて見られています', '', 'watch'),
    section('30日間動きがない契約中会員', '…', quiet.map((m) => row(memberLink(m.id, m.name), '動画提出・練習記録・スコア記録がありません')), '全員、何かしら動きがあります', '', 'watch'),
  ];
  // お祝いは一番下に表示する
  const celebrateSec = section('お祝い（ベスト更新・好スコア）', '★', celebrations.map((c) => row(`${memberLink(c.r.member_id, c.name)}　<b class="score-big">${c.r.score}</b>`,
      `${c.tags.map(([k, t]) => `<span class="cele ${k}">${esc(t)}</span>`).join('')}<br>${fmtDate(c.r.played_on)} ${esc(c.r.course_name)}`,
      `<button type="button" class="btn btn-sm btn-cat cat-celebrate" data-action="cele-send" data-round="${c.r.id}" data-member="${c.r.member_id}" data-name="${esc(c.name || '')}" data-score="${c.r.score}" data-kind="${c.tags[0][0]}" data-label="${esc(`${c.name || ''}さん ${c.r.score}（${c.tags.map((t) => t[1]).join('・')}）`)}">お祝いを送る</button>`)), '新しいお祝いはありません', '', 'celebrate');
  const feed = [
    ...refs7.map((x) => ({ t: x.updated_at, html: `💬 ${memberLink(x.member_id, x.profiles?.name)} がふり返りを書きました<small>${esc(x.body.slice(0, 60))}</small>` })),
    ...rounds30.filter((x) => daysAgo(x.created_at) <= 7).map((x) => ({ t: x.created_at, html: `⛳ ${memberLink(x.member_id, x.profiles?.name)} がスコアを記録：<b>${x.score}</b><small>${fmtDate(x.played_on)} ${esc(x.course_name)}</small>` })),
    ...people.filter((m) => daysAgo(m.created_at) <= 7).map((m) => ({ t: m.created_at, html: `☆ ${memberLink(m.id, m.name)} が新規登録しました` })),
  ].sort((a, b) => (a.t < b.t ? 1 : -1)).slice(0, 12);

  // 会員からの不具合・要望（未対応の件数。データベースの更新前でも動くように）
  const fbOpen = await sb.from('feedback').select('id', { count: 'exact', head: true }).eq('status', 'open').then((r) => r.count || 0, () => 0);
  // 月末（25日〜）のお知らせ：来月の設定に変更がないかの確認。「確認しました」でその月は出さない
  const monthKey = today().slice(0, 7);
  let monthEnd = '';
  if (Number(today().slice(8, 10)) >= 25 && local.get('atg-monthend') !== monthKey) {
    const byMember = rmAll.reduce((a, r) => a.set(r.member_id, [...(a.get(r.member_id) || []), r]), new Map());
    const nameOf = new Map(members.map((m) => [m.id, m.name || '（名前未設定）']));
    const missing = [...byMember].map(([id, items]) => [id, rmStatus(items)]).filter(([, rs]) => rs && (rs.soon.length || rs.later.length));
    const manual = await sb.from('profiles').select('id, name, theme, theme_set_on').neq('theme', '').then((r) => (r.data || []).filter((x) => x.theme && x.theme_set_on && String(x.theme_set_on).slice(0, 7) === monthKey), () => []);
    monthEnd = `<section class="card month-end">
      <div class="dash-h"><span class="dash-i" aria-hidden="true">📅</span><b>月末のお知らせ：来月の設定に変更はありませんか？</b></div>
      <ul class="me-check">
        <li>来月のロードマップの<b>テーマ・ドリル</b>は決まっていますか？</li>
        <li>プランの変更・<b>利用期限</b>・ミーティングの予定に変更はありませんか？</li>
        <li>今月のテーマを手で書いた会員は、来月は自動で<b>ロードマップのテーマ</b>に戻ります。</li>
      </ul>
      ${missing.length ? `<p class="me-h">設定がまだの会員（${missing.length}名）</p><div class="dash-list">${missing.map(([id, rs]) => `<div class="dash-row"><div class="grow">${memberLink(id, nameOf.get(id))}<small>${[...rs.soon, ...rs.later].map((r) => `${fmtMD(r.publish_on)} ${rmMissing(r)}`).join('、')}</small></div><a class="btn btn-sm" href="#/admin/roadmap/${id}">設定する</a></div>`).join('')}</div>` : '<p class="muted small">2か月先までのロードマップは、すべて設定されています。</p>'}
      ${manual.length ? `<p class="me-h">今月のテーマを手で書いた会員（${manual.length}名）</p><div class="dash-list">${manual.map((x) => `<div class="dash-row"><div class="grow">${memberLink(x.id, x.name)}<small>「${esc(x.theme)}」</small></div></div>`).join('')}</div>` : ''}
      <button type="button" class="btn btn-sm btn-sub" data-action="monthend-ok" data-month="${monthKey}">確認しました（今月は表示しない）</button>
    </section>`;
  }
  return header('やること') + `<div class="content wide">
    ${monthEnd}
    <div class="kpis">
      <a class="kpi${pending.length ? ' alert' : ''}" href="#/admin/inbox"><span>確認待ちの動画</span><b>${pending.length}</b><small>${overdue.length ? `<b class="late">返信目標（${REPLY_TARGET_H}時間）超過 ${overdue.length}件</b>` : pending.length ? `いちばん古いもの ${oldestWait}日前` : 'なし'}</small></a>
      <a class="kpi" href="#/admin/meetings"><span>今日のミーティング</span><b>${todayMeetings.length}</b><small>今後7日で ${upcoming.length}件</small></a>
      <div class="kpi${todo ? ' alert' : ''}"><span>対応が必要</span><b>${todo}</b><small>下の一覧で確認</small></div>
      <a class="kpi" href="#/admin/members"><span>契約中の会員</span><b>${active.length}</b><small>登録 ${people.length}名</small></a>
    </div>
    ${allPending.some(claimOn) || meetings.some((m) => 'staff_id' in m) || mine ? `<div class="mine-bar">${mineToggle()}${mine ? '<span class="muted small">自分が対応中の動画・自分が対応するミーティングだけを表示しています</span>' : ''}</div>` : ''}
    <div class="dash-top"><p class="dash-legend"><span class="lg todo">対応が必要</span><span class="lg watch">様子を見る</span><span class="lg info">お知らせ</span><span class="lg celebrate">お祝い</span></p>
      <span class="dash-links"><a class="btn btn-sm btn-sub" href="#/admin/templates">✎ テンプレート</a><a class="btn btn-sm btn-sub" href="#/admin/quotas">⚙ プランの回数</a><a class="btn btn-sm btn-sub" href="#/admin/hacomono">🔗 hacomono 連携</a><a class="btn btn-sm btn-sub" href="#/admin/booking">📅 オンラインミーティングの受付</a><a class="btn btn-sm btn-sub" href="#/admin/announce">📣 お知らせを送る</a><a class="btn btn-sm ${fbOpen ? 'btn-alert' : 'btn-sub'}" href="#/admin/feedback">🛠 不具合・要望${fbOpen ? ` <em>${fbOpen}件</em>` : ''}</a></span></div>
    <div class="cols">
      <div class="col-main">${left.map((h, i) => `<div class="blk" style="--o:${i}">${h}</div>`).join('')}</div>
      <div class="col-side">${sysSec ? `<div class="blk" style="--o:9">${sysSec}</div>` : ''}${right.map((h, i) => `<div class="blk" style="--o:${10 + i}">${h}</div>`).join('')}
        <div class="blk" style="--o:20"><section class="card dash-sec"><div class="dash-h"><span class="dash-i" aria-hidden="true">↻</span><b>最近の動き（7日）</b></div>
          ${feed.length ? `<div class="dash-list">${feed.map((f) => `<div class="dash-row feed"><div class="grow">${f.html}</div><span class="muted small">${fmtShort(f.t)}</span></div>`).join('')}</div>` : '<p class="dash-ok">まだ動きはありません</p>'}</section></div>
        <div class="blk" style="--o:30">${celebrateSec}</div>
      </div>
    </div>
  </div>` + adminNav('admin/dashboard');
}

// ミーティングの管理
async function viewMeetings() {
  const tab = state.meetingTab;
  let [list, members, staff] = await Promise.all([
    must(sb.from('meetings').select('*, profiles!member_id(name)').gte('scheduled_at', isoDaysFrom(-120)).order('scheduled_at')),
    must(sb.from('profiles').select('id, name, role, plan, subscription_status, access_until').neq('role', 'admin').order('name')),
    staffList(),
  ]);
  meetingMembers = members;
  const staffOn = list.some((m) => 'staff_id' in m);
  if (mineOnly()) list = list.filter((m) => m.staff_id === state.profile.id);
  const now = Date.now();
  const late = list.filter((m) => isLateMeeting(m, now));
  const upcoming = list.filter((m) => m.status === 'scheduled' && !late.includes(m));
  const past = list.filter((m) => m.status !== 'scheduled').reverse();
  const shown = { upcoming, late, past }[tab] || upcoming;
  // 日付ごとにまとめる
  let day = '';
  const rows = shown.map((m) => {
    const d = new Date(m.scheduled_at).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short' });
    const head = d !== day ? `<h3 class="month">${d}</h3>` : '';
    day = d;
    const t = new Date(m.scheduled_at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
    const actions = m.status === 'scheduled'
      ? `<a class="btn btn-sm btn-gold" href="#/admin/prep/${m.id}">ミーティングモード</a>
         <a class="btn btn-sm" href="#/admin/prep/${m.id}/rec">結果を入力</a>
         <button type="button" class="btn btn-sm btn-sub" data-action="meeting-move" data-id="${m.id}" data-at="${m.scheduled_at}" data-min="${m.duration_min}" data-staff="${esc(m.staff_id || '')}">${m.join_url ? '🔗 ' : ''}日時・リンク</button>
         ${late.includes(m) ? `<button type="button" class="btn btn-sm btn-sub" data-action="meeting-status" data-id="${m.id}" data-status="no_show">欠席</button>` : ''}
         <button type="button" class="btn btn-sm btn-sub" data-action="meeting-status" data-id="${m.id}" data-status="canceled">キャンセル</button>`
      : `<a class="btn btn-sm btn-sub" href="#/admin/prep/${m.id}/rec">記録を見る・直す</a>`;
    return `${head}<div class="card meeting-row">
      <div class="mt-time"><b>${t}</b><small>〜${hhmm(new Date(m.scheduled_at).getTime() + (m.duration_min || MEETING_MIN) * 60000)}（${m.duration_min}分）</small></div>
      <div class="grow"><div>${memberLink(m.member_id, m.profiles?.name)} ${meetingPill(m)}${m.status === 'scheduled' && 'pre_at' in m ? (m.pre_at ? ' <span class="pill ok">事前アンケート✓</span>' : ' <span class="pill mute">事前アンケート未</span>') : ''}${staffOn ? ` <span class="claim ${m.staff_id ? (m.staff_id === state.profile.id ? 'mine' : 'other') : 'none'}">${m.staff_id ? `対応：${m.staff_id === state.profile.id ? 'あなた' : esc(staffName(staff, m.staff_id))}` : '対応者未定'}</span>` : ''}</div>
        ${m.summary ? `<p class="mt-sum">${esc(m.summary)}</p>` : ''}
        <div class="mt-actions">${actions}</div></div>
    </div>`;
  }).join('');
  const tabBtn = (k, label, n) => `<button type="button" data-action="meeting-tab" data-tab="${k}" class="${tab === k ? 'on' : ''}" aria-pressed="${tab === k}">${label}${n ? `<em>${n}</em>` : ''}</button>`;
  return header('ミーティング') + `<div class="content wide">
    <div class="between" style="flex-wrap:wrap;gap:10px">
      <div class="filter-chips" role="group" aria-label="表示するミーティング">${tabBtn('upcoming', 'これから', upcoming.length)}${tabBtn('late', '結果入力待ち', late.length)}${tabBtn('past', '過去', 0)}</div>
      <span class="row" style="gap:8px">${staffOn || mineOnly() ? mineToggle() : ''}<a class="btn btn-sm btn-sub" href="#/admin/member/${state.profile.id}/info">⚙ 自分のZoom</a><button type="button" class="btn btn-gold btn-sm" data-action="meeting-add">＋ hacomonoの予約を登録</button></span>
    </div>
    <p class="muted small">ミーティングの予約は、会員がhacomono（LINE）から入れます。hacomonoに入った予約を、ここに登録してください。登録すると会員の「次回のミーティング」に表示され、前日にお知らせメールが届きます（メール設定後）。オンラインミーティングは1回20分・毎時55分開始（例：18:55〜19:15）で、1人のコーチにつき1時間の枠に1件までです（もう1枠は店舗のレッスン）。終わりの時刻を守れるよう、時間に気をつけてください。</p>
    ${rows ? `<div class="meeting-list">${rows}</div>` : `<div class="empty">${tab === 'late' ? '結果の入力待ちはありません 🎉' : tab === 'past' ? '過去のミーティングはまだありません' : 'これからのミーティングはありません'}</div>`}
  </div>` + adminNav('admin/meetings');
}
let meetingMembers = [];
// ミーティング予約：会員のミーティングの権利の残りを見て、支払い方法の初期値を決める
let creditsReady = null;
const payTypeOptions = (sel) => [['credit', '権利を使う'], ['unpaid', '都度払い（未払い）'], ['paid', '都度払い（支払い済み）'], ['free', '無料']]
  .map(([k, l]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${l}</option>`).join('');
async function refreshPayType(wrap) {
  const sel = wrap.querySelector('[data-pay-type]');
  const hint = wrap.querySelector('[data-pay-hint]');
  const mid = wrap.querySelector('select[name="member_id"]')?.value;
  if (!sel || !mid) return;
  const seq = (wrap._paySeq = (wrap._paySeq || 0) + 1);
  const { count, error } = await sb.from('credits').select('id', { count: 'exact', head: true })
    .eq('member_id', mid).eq('kind', 'meeting').is('used_at', null).gte('expires_on', today());
  // 会員を続けて切り替えたとき、前の会員の答えで上書きしない
  if (seq !== wrap._paySeq || wrap.querySelector('select[name="member_id"]')?.value !== mid) return;
  creditsReady = !error;
  if (error) { sel.closest('.modal-form').querySelectorAll('[data-pay-type], [data-pay-hint]').forEach((x) => x.remove()); return; }
  sel.options[0].textContent = `権利を使う（残り${count}回）`;
  sel.options[0].disabled = !count;
  sel.value = count ? 'credit' : 'unpaid';
  hint.textContent = count ? '予約した時点で権利を1回使います（キャンセルにすると戻ります。欠席は戻りません）。' : 'ミーティングの権利が残っていないため、都度払いになります。';
}
let ccMembers = []; // コンシェルジュの「会員に新しく送る」の候補
async function meetingMemberOptions(selected) {
  if (!meetingMembers.length || !('email' in meetingMembers[0])) meetingMembers = await must(sb.from('profiles').select('id, name, email, role, plan, subscription_status, access_until').neq('role', 'admin').order('name'));
  return memberOptionsHtml(meetingMembers, selected);
}
// 会員の選択肢（契約中／未契約に分ける）。q を渡すと名前・メールで絞り込む
function memberOptionsHtml(list, selected, q = '') {
  const key = q.trim().toLowerCase();
  const hit = key ? list.filter((m) => `${m.name || ''} ${m.email || ''}`.toLowerCase().includes(key)) : list;
  if (key && !hit.length) return '<option value="">見つかりません</option>';
  const act = hit.filter(isActive);
  const rest = hit.filter((m) => !isActive(m));
  const sel = selected && hit.some((m) => m.id === selected) ? selected : key && hit.length === 1 ? hit[0].id : '';
  const opt = (m) => `<option value="${m.id}"${m.id === sel ? ' selected' : ''}>${esc(m.name || '（名前未設定）')}</option>`;
  return `<option value="">${key ? `会員を選ぶ（${hit.length}件）` : '会員を選ぶ'}</option>${act.length ? `<optgroup label="契約中">${act.map(opt).join('')}</optgroup>` : ''}${rest.length ? `<optgroup label="未契約">${rest.map(opt).join('')}</optgroup>` : ''}`;
}
const splitLocal = (iso) => { const v = toLocalInput(iso); return [v.slice(0, 10), v.slice(11, 16)]; };


// 会員詳細に出すロードマップの流れ（確認用）
function adminRoadmapSummary(items, extra = {}) {
  const done = items.filter(rmOpen).length;
  const { practice = [], reflections = [], goal = '' } = extra;
  const days = (id) => practice.filter((x) => x.item_id === id).length;
  const ref = (id) => reflections.find((x) => x.item_id === id)?.body;
  return `${goal ? `<p class="rm-goal-top" style="margin-top:0">🏁 ゴール：<b>${esc(goal)}</b></p>` : '<p class="muted small" style="margin-top:0">ゴール未設定（「編集する」から設定できます）</p>'}
    <div class="between small"><span>${done}/${items.length}か月 公開済み</span><span class="muted">次回：${(() => { const n = items.find((r) => !rmOpen(r) && !r.hidden); return n ? fmtDate(n.publish_on) : '—'; })()}</span></div>
    <div class="meter"><i style="width:${Math.round((done / items.length) * 100)}%"></i></div>
    <ol class="rm-mini">${items.map((r, i) => `<li class="${rmOpen(r) ? 'open' : ''}">
      <span class="n">${i < 12 ? i + 1 : `${rmCycleOf(i).year}-${rmCycleOf(i).month}`}</span>
      <span class="grow"><b>${esc(r.theme || '（テーマ未定）')}</b><small>${fmtDate(r.publish_on)}・${r.drills ? esc(r.drills.title) : '<em>ドリル未定</em>'}${rmOpen(r) ? `・練習 ${days(r.id)}日${r.seen_at ? '' : '・<em>未読</em>'}` : ''}</small>
        ${rmMsLabel(i) ? `<span class="rm-ms-mini">🚩 ${rmMsLabel(i)}：${r.milestone ? esc(r.milestone) : '<em>未設定</em>'}${r.milestone_check ? `（達成の目安：${esc(r.milestone_check)}）` : ''}</span>` : ''}
        ${ref(r.id) ? `<span class="rm-ref">💬 ${esc(ref(r.id))}</span>` : ''}</span>
      <span class="rm-act"><span class="pill ${rmOpen(r) ? 'ok' : r.hidden ? 'warn' : ''}">${rmOpen(r) ? '公開済み' : r.hidden ? '取り消し中' : '予定'}</span>
        ${rmOpen(r) ? `<button type="button" class="btn-sm btn-danger" data-action="rm-unpublish" data-id="${r.id}" data-title="${esc(r.theme || `${i + 1}か月目`)}">取り消す</button>`
          : r.hidden ? `<button type="button" class="btn-sm btn-sub" data-action="rm-republish" data-id="${r.id}" data-date="${r.publish_on}">再公開</button>` : ''}</span></li>`).join('')}</ol>`;
}

// ロードマップの編集（保存するまで画面の中だけで変更できる）
let rmLibrary = [];
function rmPreview(date, theme, drill) {
  return `${date ? fmtDate(date) : '公開日未定'}・${esc(theme || 'テーマ未定')}${drill ? '' : '・<em>ドリル未定</em>'}`;
}
function rmRow(r, i, expand = false) {
  const open = r.id && rmOpen(r);
  return `<details class="rm-edit" data-row data-id="${esc(r.id || '')}"${expand ? ' open' : ''}>
    <summary class="rm-edit-head"><b class="rm-no">${rmNoLabel(i)}</b>
      <span class="pill ${open ? 'ok' : r.hidden ? 'warn' : ''}">${open ? '公開済み' : r.hidden ? '取り消し中' : r.id ? '予定' : '新規'}</span>
      <span class="rm-tools">
        <button type="button" class="btn-sm btn-sub" data-action="rm-move" data-dir="-1" aria-label="上の月と入れ替える">↑</button>
        <button type="button" class="btn-sm btn-sub" data-action="rm-move" data-dir="1" aria-label="下の月と入れ替える">↓</button>
        <button type="button" class="btn-sm btn-danger" data-action="rm-remove">削除</button>
      </span>
      <span class="rm-prev">${rmPreview(r.publish_on, r.theme, r.drill_id)}</span><span class="rm-ms-flag"${rmMsLabel(i) ? '' : ' hidden'}>🚩</span></summary>
    <div class="grid">
      <div><label>公開日</label><input type="date" name="publish_on" value="${esc(r.publish_on)}" required></div>
      <div><label>ドリル</label><select name="drill_id"><option value="">（未定）</option>${rmLibrary.map((d) => `<option value="${d.id}"${d.id === r.drill_id ? ' selected' : ''}>${esc(d.title)}</option>`).join('')}</select></div>
    </div>
    <label>テーマ・目標</label><input name="theme" maxlength="100" value="${esc(r.theme || '')}" placeholder="例：アドレスと前傾角度を安定させる">
    <label>会員へのひとこと（任意）</label><textarea name="note" rows="2" maxlength="1000" placeholder="例：今月は毎日5分、鏡の前で確認しましょう">${esc(r.note || '')}</textarea>
    <div class="rm-ms"${rmMsLabel(i) ? '' : ' hidden'}><label class="rm-ms-label">🚩 ${rmMsLabel(i)}</label>
      <input name="milestone" maxlength="200" value="${esc(r.milestone || '')}" placeholder="例：アドレスが毎回同じ形でできる／100切り">
      <div class="rm-ms2"><label>何ができれば達成？</label><input name="milestone_check" maxlength="200" value="${esc(r.milestone_check || '')}" placeholder="例：後方の動画で、10球中8球アドレスの前傾が同じ"></div></div>
    <div class="rm-edit-foot">
      <button type="button" class="link" data-action="rm-shift">この月から後ろを1か月ずらす</button>
      ${open ? '<label class="switch small"><input type="checkbox" name="unpublish"><span>公開を取り消す（会員に見えなくする）</span></label>'
        : r.hidden ? '<label class="switch small"><input type="checkbox" name="republish"><span>取り消しをやめて、再び公開する</span></label>'
        : r.id ? '<label class="switch small"><input type="checkbox" name="publish_now"><span>公開日を待たずに今すぐ公開する</span></label>' : ''}
    </div>
  </details>`;
}
// 折りたたんだ見出しの内容を、入力に合わせて更新する
function rmRefresh(row) {
  const v = (n) => row.querySelector(`[name="${n}"]`).value;
  row.querySelector('.rm-prev').innerHTML = rmPreview(v('publish_on'), v('theme').trim(), v('drill_id'));
}
async function viewRoadmapEdit(memberId) {
  const [m, items, library, goals, msOk, ms2Ok] = await Promise.all([
    must(sb.from('profiles').select('id, name, goal').eq('id', memberId).maybeSingle()),
    must(sb.from('roadmap_items').select('*').eq('member_id', memberId).order('publish_on')),
    must(sb.from('drills').select('id, title').order('title')),
    must(sb.from('roadmap_goals').select('goal').eq('member_id', memberId)),
    // 節目の目標の列（20261110000000_chart_and_milestones.sql）があるか
    sb.from('roadmap_items').select('milestone').limit(1).then((r) => !r.error, () => false),
    sb.from('roadmap_items').select('milestone_check').limit(1).then((r) => !r.error, () => false),
  ]);
  rmLibrary = library;
  const back = `admin/member/${memberId}/drill`;
  if (!m) return header('ロードマップ', back) + '<div class="content"><div class="empty">会員が見つかりません</div></div>';
  return header(`ロードマップ：${m.name || ''}`, back) + `<div class="content">
    <p class="muted small" style="margin:0 0 8px">公開日になると、その月のドリルが会員ページに自動で公開されます。変更は「保存する」を押すまで反映されません。</p>
    ${library.length ? '' : '<div class="notice">ドリル集にドリルがありません。先に<a href="#/admin/drills">ドリル集</a>で登録すると、ここで選べます。</div>'}
    ${msOk ? '' : '<div class="notice">節目の目標（3・6・12か月目）を使うには、データベースの設定（20261110000000_chart_and_milestones.sql）を実行してください。</div>'}
    <form class="form${msOk ? '' : ' no-ms'}${ms2Ok ? '' : ' no-ms2'}" data-form="roadmap" data-member="${esc(memberId)}" data-deleted="" data-ms="${msOk ? '1' : ''}" data-ms2="${ms2Ok ? '1' : ''}">
      <div class="card" style="margin-top:0"><label for="rm-goal" style="margin-top:0">ロードマップのゴール</label>
        <input id="rm-goal" name="goal" maxlength="100" value="${esc(goals[0]?.goal ?? '')}" placeholder="${esc(m.goal ? `例：${m.goal}` : '例：12か月後に90切り')}">
        <p class="muted small" style="margin:4px 0 0">何年かかけて目指す、いちばん大きな目標です。会員のロードマップの一番上と最後に表示されます。空欄のときは会員情報の「目標」を表示します。</p>
        <p class="muted small" style="margin:6px 0 0">🚩 各年の<b>3か月目・6か月目に中間目標</b>、<b>12か月目に目標</b>を、その月の欄で設定できます。13か月目からは2年目として同じ形をくり返します。</p></div>
      <p class="muted small" style="margin:0 0 8px">各月を押すと開いて編集できます。</p>
      <div id="rm-rows">${(() => { const next = items.findIndex((r) => !rmOpen(r)); return items.map((r, i) => rmRow(r, i, i === next)).join(''); })()}</div>
      <div class="rm-add-btns"><button type="button" class="btn-block btn-sub" data-action="rm-add">＋ 1か月追加</button>
        <button type="button" class="btn-block btn-sub" data-action="rm-add-year">＋ 次の1年（12か月）を追加</button></div>
      <div class="rm-save"><span id="rm-dirty" class="small hidden">未保存の変更があります</span>
        <button class="btn-block btn-gold" type="submit">保存する</button></div>
    </form>
  </div>` + adminNav('admin/members');
}
function rmRenumber() {
  document.querySelectorAll('#rm-rows [data-row]').forEach((row, i) => {
    row.querySelector('.rm-no').textContent = rmNoLabel(i);
    const ms = row.querySelector('.rm-ms'); const lb = rmMsLabel(i);
    ms.hidden = !lb; ms.querySelector('.rm-ms-label').textContent = `🚩 ${lb}`;
    row.querySelector('.rm-ms-flag').hidden = !lb;
  });
}
function rmDirty() { document.getElementById('rm-dirty')?.classList.remove('hidden'); }

// ドリル集（何人の会員にも使い回せる）
async function viewDrills() {
  const [drills, links, infoOk] = await Promise.all([
    must(sb.from('drills').select('*').order('created_at', { ascending: false })),
    must(sb.from('lesson_drills').select('drill_id')),
    sb.from('drills').select('use_for').limit(1).then((r) => !r.error, () => false),
  ]);
  const used = links.reduce((m, x) => m.set(x.drill_id, (m.get(x.drill_id) || 0) + 1), new Map());
  return header('ドリル集') + `<div class="content">
    <p class="muted small" style="margin:0 0 8px">ここに登録したドリルは、レッスン作成画面の「ドリル動画」の欄にチェックで選べるようになり、会員に送れます。同じドリルを何人にでも使い回せるので、保存容量を節約できます。</p>
    <a class="card link drill-map-link" href="#/admin/drill-map"><b>🗂 ドリル対応表（評価項目 → ドリル）</b><span class="muted small">評価項目（F番号）ごとに、どのドリルを出すかを決めます。レッスン作成で項目を選ぶと、そのドリルだけにしぼれます</span></a>
    <details class="card add-drill"${drills.length ? '' : ' open'}><summary><b>＋ 新しいドリルを登録</b></summary>
      ${infoOk ? '' : '<div class="notice">「どんな悩みに使うか」「練習方法」などの項目を使うには、データベースの設定（20261111000000_chart_drill_details.sql）を実行してください。</div>'}
      <form class="form" data-form="drill-new">${drillFields('nd_', infoOk)}
        <button class="btn-block" type="submit">ドリルを登録する</button></form>
    </details>
    <div class="section-title"><h2>登録済み（${drills.length}件）</h2></div>
    ${drills.length ? drillFilter(drills) : ''}
    ${drills.map((d) => `<a class="card link drill-row" href="#/admin/drill/${d.id}" ${drillSearchAttrs(d)}>
        <div class="grow"><b>${esc(d.title)}</b>${drillCodeBadge(d)}${tagPills(d.tags)}
          ${d.use_for ? `<div class="small drill-usefor">悩み：${esc(d.use_for)}</div>` : ''}
          <div class="muted small">${d.video_path ? '動画ファイル' : 'YouTube'}${d.clip_path ? '＋お手本' : ''}・${used.get(d.id) || 0}件のレッスンで使用・${d.updated_at && d.updated_at.slice(0, 10) !== d.created_at.slice(0, 10) ? `更新 ${fmtDate(d.updated_at)}` : fmtDate(d.created_at)}</div></div>
        <span class="drill-go" aria-hidden="true">›</span>
      </a>`).join('') || '<div class="empty">まだドリルはありません</div>'}
  </div>` + adminNav('admin/drills');
}

// ドリル対応表：評価項目（F番号）ごとに、出すドリル（D・H・T・B・A番号）を決める
// 表計算ソフトの表をそのまま貼り付けて取り込める（仮の形。ドリルの撮影が進んだら運用に合わせて直す）
async function viewDrillMap() {
  const soft = (q) => q.then((r) => (r.error ? null : r.data || []), () => null);
  const [focus, links, drills] = await Promise.all([
    soft(sb.from('drill_focus').select('*').order('sort').order('code')),
    soft(sb.from('drill_focus_links').select('focus_code, drill_id')),
    must(sb.from('drills').select('id, title, code, kind').order('code')),
  ]);
  const back = 'admin/drills';
  if (!focus || !links) return header('ドリル対応表', back) + `<div class="content"><div class="notice">ドリル対応表を使うには、データベースの設定（20261203000000_drill_library.sql）を実行してください。</div></div>` + adminNav('admin/drills');
  const byId = new Map(drills.map((d) => [d.id, d]));
  const linked = links.reduce((m, x) => m.set(x.focus_code, [...(m.get(x.focus_code) || []), byId.get(x.drill_id)].filter(Boolean)), new Map());
  const groups = focus.reduce((m, f) => m.set(f.position || '（ポジションなし）', [...(m.get(f.position || '（ポジションなし）') || []), f]), new Map());
  const noCode = drills.filter((d) => !d.code).length;
  return header('ドリル対応表', back) + `<div class="content">
    <p class="muted small" style="margin:0 0 8px">評価項目（F番号）ごとに出すドリルを決めておくと、レッスン作成画面で項目を選ぶだけで、そのドリルにしぼれます。<b>イメージドリル</b>がある場合は先に出ます。</p>
    ${noCode ? `<div class="notice">番号がついていないドリルが <b>${noCode}件</b> あります。対応表で使うには、ドリルの編集画面で番号（例：D-001）をつけてください。</div>` : ''}
    <details class="card"${focus.length ? '' : ' open'}><summary><b>表を貼り付けて取り込む</b></summary>
      <form class="form" data-form="drill-map-import">
        <label for="dm-focus">評価項目（1行に1つ：番号, ポジション, 項目名, キーワード）</label>
        <textarea id="dm-focus" name="focus" rows="5" placeholder="F-001, P1, アドレスで前傾が浅い, 前傾&#10;F-002, P2, テークバックでフェースが開く, フェース"></textarea>
        <label for="dm-links">対応（1行に1つ：評価項目の番号, ドリルの番号, ドリルの番号…）</label>
        <textarea id="dm-links" name="links" rows="5" placeholder="F-001, D-001, D-041, H-003&#10;F-002, D-002"></textarea>
        <p class="muted small" style="margin:4px 0 0">区切りはカンマ・タブ（表計算ソフトからのコピー）どちらでも大丈夫です。同じ評価項目の番号は上書きされます。対応の行は、その評価項目のドリルを入れ替えます。</p>
        <button class="btn-block" type="submit">取り込む</button></form>
    </details>
    <div class="section-title"><h2>評価項目（${focus.length}件）</h2></div>
    ${[...groups].map(([pos, list]) => `<section class="card dm-group"><h3>${esc(pos)}</h3>
      ${list.map((f) => `<div class="dm-row"><div class="dm-f"><span class="drill-code">${esc(f.code)}</span> <b>${esc(f.title)}</b>${f.keyword ? `<small class="muted">（${esc(f.keyword)}）</small>` : ''}</div>
        <div class="dm-d">${(linked.get(f.code) || []).sort((a, b) => (a.kind === 'image' ? -1 : 0) - (b.kind === 'image' ? -1 : 0)).map((d) => `<a class="dm-chip${d.kind === 'image' ? ' img' : ''}" href="#/admin/drill/${d.id}">${esc(d.code)} ${esc(d.title)}</a>`).join('') || '<span class="muted small">まだドリルがありません</span>'}</div></div>`).join('')}
    </section>`).join('') || '<div class="empty">まだ評価項目がありません。上の「表を貼り付けて取り込む」から入れてください。</div>'}
  </div>` + adminNav('admin/drills');
}

// ドリルの詳細：動画・説明・区分の確認と編集、どの会員に使ったか
async function viewDrillDetail(id) {
  const d = await must(sb.from('drills').select('*').eq('id', id).maybeSingle());
  if (!d) return header('ドリル', 'admin/drills') + '<div class="content"><div class="empty">ドリルが見つかりません</div></div>' + adminNav('admin/drills');
  const infoOk = 'use_for' in d;
  const [urls, links, rms, revs] = await Promise.all([
    signedDrillUrls([d]),
    must(sb.from('lesson_drills').select('lesson_id, lessons(id, title, lesson_date, member_id, profiles!member_id(name))').eq('drill_id', id)),
    must(sb.from('roadmap_items').select('id, publish_on, member_id, profiles(name)').eq('drill_id', id).order('publish_on')),
    sb.from('drill_revisions').select('*').eq('drill_id', id).order('created_at', { ascending: false }).then((r) => (r.error ? null : r.data || []), () => null),
  ]);
  const lessons = links.map((x) => x.lessons).filter(Boolean).sort((a, b) => (a.lesson_date < b.lesson_date ? 1 : -1));
  // その日に会員に渡した説明が、いつ保存した内容か（更新の履歴から探す）
  const verOf = (ymd) => { if (!revs || !revs.length) return ''; const v = revs.find((r) => r.created_at.slice(0, 10) <= ymd); return v ? `<span class="muted small">（${fmtDate(v.created_at)} 版の説明）</span>` : ''; };
  return header(d.title, 'admin/drills') + `<div class="content wide"><div class="cols"><div class="col-main">
    <div class="card drill-detail">
      ${drillMedia(d, urls)}
      <h2>${esc(d.title)}</h2>
      ${tagPills(d.tags)}
      ${d.description ? `<p class="pre">${esc(d.description)}</p>` : '<p class="muted small">説明はありません</p>'}
      ${DRILL_INFO.filter(([n]) => d[n]).map(([n, label, , , member]) => `<div class="drill-info-row"><b>${label}${member ? '' : ' <span class="muted">（スタッフ用）</span>'}</b><p class="pre">${esc(d[n])}</p></div>`).join('')}
      <p class="muted small" style="margin:8px 0 0">${d.video_path ? '動画ファイル' : 'YouTube'}・登録 ${fmtDate(d.created_at)}${d.updated_at && d.updated_at.slice(0, 16) !== d.created_at.slice(0, 16) ? `・更新 ${fmtDate(d.updated_at)}` : ''}</p>
    </div>
    <div class="section-title"><h2>使った会員</h2><span class="muted small">レッスン ${lessons.length}件・ロードマップ ${rms.length}件</span></div>
    <div class="card">
      ${lessons.map((l) => `<div class="list-item small"><span>${fmtDate(l.lesson_date)}　${memberLink(l.member_id, l.profiles?.name)}　<a class="muted" href="#/admin/lesson/${l.id}">「${esc(l.title)}」</a></span><span class="pill">レッスン</span></div>`).join('')}
      ${rms.map((r) => `<div class="list-item small"><span>${fmtDate(r.publish_on)}　${memberLink(r.member_id, r.profiles?.name)} ${verOf(r.publish_on)}</span><span class="pill">ロードマップ</span></div>`).join('')}
      ${lessons.length || rms.length ? '' : '<p class="muted small" style="margin:0">まだ使われていません</p>'}
    </div>
    ${revs && revs.length ? `<div class="section-title"><h2>更新の履歴</h2><span class="muted small">保存するたびに残ります</span></div>
    <div class="card">${revs.map((v) => `<details class="drill-rev"><summary>${fmtShort(v.created_at)} に保存</summary>
        <p class="small"><b>${esc(v.title)}</b></p>${v.description ? `<p class="pre small">${esc(v.description)}</p>` : ''}
        ${DRILL_INFO.filter(([n]) => v[n]).map(([n, label]) => `<p class="small"><span class="muted">${label}：</span>${esc(v[n])}</p>`).join('')}</details>`).join('')}</div>` : ''}
  </div><div class="col-side">
    <form class="card form" data-form="drill-edit" data-id="${d.id}" data-clip="${esc(d.clip_path || '')}">
      <b>ドリルを編集</b>
      <label for="de-title">ドリル名</label><input id="de-title" name="title" maxlength="100" value="${esc(d.title)}" required>
      <label for="de-desc">説明</label><textarea id="de-desc" name="description" rows="4" maxlength="1000">${esc(d.description || '')}</textarea>
      ${'kind' in d ? `<div class="drill-code-row"><span><label for="de-code">番号</label><input id="de-code" name="code" maxlength="10" value="${esc(d.code || '')}" placeholder="例：D-001" autocapitalize="characters"></span>
        <span><label for="de-kind">種類</label><select id="de-kind" name="kind">${DRILL_KINDS.map(([v, l]) => `<option value="${v}"${(d.kind || 'other') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></span></div>
      <label for="de-clip">お手本の動画（15〜30秒）${d.clip_path ? '<span class="muted">：登録済み（選ぶと差し替え）</span>' : ''}</label><input id="de-clip" name="clip" type="file" accept="video/*">` : ''}
      ${d.video_url ? `<label for="de-url">YouTube のリンク</label><input id="de-url" name="video_url" type="url" value="${esc(d.video_url)}" required>` : '<p class="muted small" style="margin:8px 0 0">動画ファイルを差し替えたいときは、新しいドリルとして登録してください。</p>'}
      <fieldset class="tag-field"><legend>区分（複数選べます）</legend>${tagChecks('tag', d.tags || [])}</fieldset>
      ${infoOk ? drillInfoInputs('de_', d) : '<p class="muted small">「どんな悩みに使うか」「練習方法」などの項目を使うには、データベースの設定（20261111000000_chart_drill_details.sql）を実行してください。</p>'}
      <button class="btn-block" type="submit">保存する</button>
    </form>
    <button class="btn-block btn-danger" data-action="delete-drill" data-id="${d.id}" data-path="${esc(d.video_path || '')}" data-title="${esc(d.title)}" data-used="${lessons.length}">このドリルを削除</button>
  </div></div></div>` + adminNav('admin/drills');
}

// 提出動画の絞り込み（超過・未着手・自分の担当）
const INBOX_FILTERS = [['all', 'すべて'], ['over', `超過（${REPLY_TARGET_H}時間を過ぎた）`], ['unclaimed', '未着手（担当なし）'], ['mine', '自分の担当']];
const INBOX_TEST = {
  all: () => true,
  over: (s) => replyDue(s.created_at).over,
  unclaimed: (s) => claimOn(s) && !s.claimed_by,
  mine: (s) => s.claimed_by === state.profile.id,
};
async function viewInbox() {
  const all = await must(sb.from('submissions').select('*, profiles!member_id(name, plan)').eq('status', 'pending').order('created_at'));
  const staff = await staffList();
  const on = all.some(claimOn);
  const saved = local.get('atg-inbox-filter');
  let k = INBOX_TEST[saved] ? saved : mineOnly() ? 'mine' : 'all';
  if (!on && (k === 'unclaimed' || k === 'mine')) k = 'all';
  const subs = all.filter(INBOX_TEST[k]);
  // レッスンを保存したあとの「次の動画へ」で使う（いまの絞り込みの順番）
  state.inboxOrder = subs.map((s) => s.id);
  const urls = await signedVideoUrls(subs);
  const chips = INBOX_FILTERS.filter(([x]) => on || x === 'all' || x === 'over').map(([x, label]) => `<button type="button" data-action="inbox-filter" data-filter="${x}" class="${k === x ? 'on' : ''}" aria-pressed="${k === x}">${label}<em>${all.filter(INBOX_TEST[x]).length}</em></button>`).join('');
  const emptyText = { all: '確認待ちの動画はありません 🎉', over: `${REPLY_TARGET_H}時間を過ぎた動画はありません`, unclaimed: '担当が決まっていない動画はありません', mine: '自分が対応中の動画はありません' }[k];
  return header('提出動画（確認待ち）') + `<div class="content wide">
    <div class="filter-chips inbox-chips" role="group" aria-label="提出動画の絞り込み">${chips}</div>
    ${on ? '<p class="muted small">「私が対応する」を押すと、ほかのスタッフに対応中と表示されます。</p>' : ''}
    ${subs.length ? `<div class="inbox-list">` + subs.map((s) => `<div class="card${s.claimed_by && s.claimed_by !== state.profile.id ? ' claimed-other' : ''}">
        <div class="between"><div><b>${esc(s.profiles?.name || '（名前未設定）')}</b> <span class="pill">${esc(planLabel(s.profiles?.plan))}</span></div>
          <span class="muted">${fmtDate(s.created_at)}</span></div>
        <div class="muted">${esc(s.club)} / ${esc(s.angle)}　<b class="due ${replyDue(s.created_at).cls}">${replyDue(s.created_at).text}</b></div>
        ${claimOn(s) ? `<div class="claim-line">${claimBadge(s, staff)}${claimButton(s)}</div>` : ''}
        ${swingVideo(s, urls, { tools: true })}
        ${s.question ? `<p class="pre">${esc(s.question)}</p>` : ''}
        ${s.cancel_requested_at ? `<div class="notice cancel-box"><b>会員から取り消しの依頼があります</b>（${esc(fmtShort(s.cancel_requested_at))}）${s.cancel_reason ? `<br>理由：${esc(s.cancel_reason)}` : ''}
            <div class="row" style="margin-top:8px">${subCancelButtons(s)}</div></div>` : ''}
        <div class="row" style="margin-top:10px">
          <a class="btn grow" href="#/admin/lesson/new/s/${s.id}">レッスンを書く</a>
          <button class="btn-sub" data-action="mark-reviewed" data-id="${s.id}">対応済みにする</button>
        </div>
        <a class="muted small" href="#/admin/member/${s.member_id}">会員ページを見る</a>
      </div>`).join('') + '</div>' : `<div class="empty">${emptyText}</div>`}
  </div>` + adminNav('admin/inbox');
}

// 会員一覧の絞り込み（検索の文字＋「契約中」などのボタン）
// 並べ替え：最後の利用日（新しい順）・残り回数（多い順）・プラン・名前・登録日（新しい順）
const MEMBER_SORTS = [['created', '登録が新しい順'], ['seen', '最後の利用日（新しい順）'], ['left', '残り回数（多い順）'], ['plan', 'プラン'], ['name', '名前']];
const MEMBER_FLAG_FILTERS = ['cancel', 'pastdue', 'expiring', 'noroadmap'];
function applyMemberFilter() {
  const q = (document.getElementById('member-search')?.value || '').trim().toLowerCase();
  const k = state.memberFilter;
  const list = document.getElementById('member-list');
  if (!list) return;
  const sort = MEMBER_SORTS.some(([x]) => x === state.memberSort) ? state.memberSort : 'created';
  const cards = [...list.querySelectorAll('[data-search]')];
  const num = (a, n) => Number(a.dataset[n] || 0);
  const cmp = {
    created: (a, b) => num(a, 'i') - num(b, 'i'),
    seen: (a, b) => num(b, 'seen') - num(a, 'seen') || num(a, 'i') - num(b, 'i'),
    left: (a, b) => num(b, 'left') - num(a, 'left') || num(a, 'i') - num(b, 'i'),
    plan: (a, b) => num(a, 'plan') - num(b, 'plan') || a.dataset.name.localeCompare(b.dataset.name, 'ja'),
    name: (a, b) => a.dataset.name.localeCompare(b.dataset.name, 'ja'),
  }[sort];
  cards.sort(cmp).forEach((a) => list.appendChild(a));
  let n = 0;
  cards.forEach((a) => {
    const byKind = k === 'all' || (k === 'todo' ? a.dataset.todo === '1' : MEMBER_FLAG_FILTERS.includes(k) ? (a.dataset.flags || '').split(' ').includes(k) : a.dataset.kind === k);
    const show = (!q || a.dataset.search.includes(q)) && byKind;
    a.classList.toggle('hidden', !show); if (show) n++;
  });
  const c = document.getElementById('member-count'); if (c) c.textContent = `${n} 名を表示中`;
}

async function viewMembers() {
  const [members, pend, mtgs, rms, liveCredits] = await Promise.all([
    must(fetchAll(() => sb.from('profiles').select('*').order('created_at', { ascending: false }))),
    must(fetchAll(() => sb.from('submissions').select('member_id').eq('status', 'pending'))),
    must(fetchAll(() => sb.from('meetings').select('member_id, status').gte('scheduled_at', monthStart()).in('status', ['scheduled', 'done']))),
    fetchAll(() => sb.from('roadmap_items').select('member_id, publish_on, theme, drill_id, hidden, published_at')).then((r) => r.data || []),
    // まだ使っていない権利（残り回数の並べ替え・期限が近い会員の絞り込み。設定前は空）
    fetchAll(() => sb.from('credits').select('member_id, expires_on').is('used_at', null).gte('expires_on', today())).then((r) => r.data || [], () => []),
  ]);
  const leftBy = liveCredits.reduce((a, c) => a.set(c.member_id, (a.get(c.member_id) || 0) + 1), new Map());
  const monthEndYmd = jstMonthEnd();
  const expiringIds = new Set(liveCredits.filter((c) => c.expires_on <= monthEndYmd).map((c) => c.member_id));
  const planIdx = (id) => { const i = PLANS.findIndex((pl) => pl.id === id); return i < 0 ? 99 : i; };
  const flagKeys = (m) => {
    if (m.role === 'admin') return '';
    return [(m.cancel_at || m.deletion_requested_at) && 'cancel', m.subscription_status === 'past_due' && 'pastdue',
      expiringIds.has(m.id) && 'expiring', isActive(m) && !rmBy.has(m.id) && 'noroadmap'].filter(Boolean).join(' ');
  };
  const rmBy = rms.reduce((a, r) => a.set(r.member_id, [...(a.get(r.member_id) || []), r]), new Map());
  const pendBy = pend.reduce((a, x) => a.set(x.member_id, (a.get(x.member_id) || 0) + 1), new Map());
  const metBy = new Set(mtgs.map((x) => x.member_id));
  const flags = (m) => {
    if (m.role === 'admin') return '';
    const f = [];
    if (pendBy.get(m.id)) f.push(`<span class="flag red">動画 ${pendBy.get(m.id)}件 確認待ち</span>`);
    if (isActive(m) && hasMeetingPlan(m.plan) && !metBy.has(m.id)) f.push('<span class="flag yellow">今月のミーティング 未予約</span>');
    if (m.next_meeting_at && new Date(m.next_meeting_at).getTime() > Date.now()) f.push(`<span class="flag">ミーティング ${fmtShort(m.next_meeting_at)}</span>`);
    if (m.access_until && m.access_until >= today() && m.access_until <= isoDaysFrom(14).slice(0, 10)) f.push(`<span class="flag yellow">期限 ${fmtDate(m.access_until)}</span>`);
    if (m.subscription_status === 'past_due') f.push('<span class="flag red">支払い遅延</span>');
    if (m.deletion_requested_at) f.push(`<span class="flag red">削除予定 ${fmtDate(deleteOn(m))}</span>`);
    else if (m.cancel_at) f.push(`<span class="flag yellow">解約予定 ${fmtDate(m.cancel_at)}</span>`);
    if (!isActive(m) && daysAgo(m.created_at) <= 30) f.push('<span class="flag blue">新規登録</span>');
    // ロードマップ：何か月目か。1か月以内に公開する月の設定もれは赤、2か月以内は黄
    const rs = rmStatus(rmBy.get(m.id));
    if (rs) {
      f.push(`<span class="flag rm">ロードマップ ${rs.cur ? `${rs.cur}/${rs.total}か月目` : `開始前（全${rs.total}か月）`}${rs.cur >= rs.total ? '・最終月' : ''}</span>`);
      if (rs.soon.length) f.push(`<span class="flag red">来月の設定もれ：${rs.soon.map((r) => `${fmtMD(r.publish_on)} ${rmMissing(r)}`).join('、')}</span>`);
      if (rs.later.length) f.push(`<span class="flag yellow">再来月の設定もれ：${rs.later.map((r) => `${fmtMD(r.publish_on)} ${rmMissing(r)}`).join('、')}</span>`);
    }
    return f.length ? `<div class="flags">${f.join('')}</div>` : '';
  };
  const needs = (m) => /flag (red|yellow)/.test(flags(m));
  const people = members.filter((m) => m.role !== 'admin');
  const counts = { all: members.length, active: people.filter(isActive).length, inactive: people.filter((m) => !isActive(m)).length, todo: people.filter(needs).length };
  MEMBER_FLAG_FILTERS.forEach((k) => { counts[k] = people.filter((m) => flagKeys(m).split(' ').includes(k)).length; });
  const chip = (k, label) => `<button type="button" data-action="member-filter" data-filter="${k}" class="${state.memberFilter === k ? 'on' : ''}" aria-pressed="${state.memberFilter === k}">${label}<em>${counts[k]}</em></button>`;
  const sort = state.memberSort || 'created';
  return header('会員一覧') + `<div class="content wide">
    <div class="form member-tools"><input type="search" id="member-search" placeholder="名前・メールで検索" data-action="filter-members">
      <label class="member-sort"><span>並べ替え</span><select data-member-sort aria-label="並べ替え">${MEMBER_SORTS.map(([k, l]) => `<option value="${k}"${sort === k ? ' selected' : ''}>${l}</option>`).join('')}</select></label></div>
    <div class="filter-chips member-chips" role="group" aria-label="会員の絞り込み">${chip('all', '全員')}${chip('active', '契約中')}${chip('inactive', '未契約')}${chip('todo', '対応が必要')}</div>
    <div class="filter-chips member-chips sub" role="group" aria-label="会員の絞り込み（くわしく）">${chip('cancel', '解約予定')}${chip('pastdue', '支払い遅延')}${chip('expiring', '回数の期限が近い（今月末）')}${chip('noroadmap', 'ロードマップ未設定')}</div>
    <p class="muted" id="member-count"></p>
    <div id="member-list">${members.map((m, i) => `<a class="card link" href="#/admin/member/${m.id}" data-search="${esc(`${m.name} ${m.email}`.toLowerCase())}" data-kind="${m.role === 'admin' ? 'admin' : isActive(m) ? 'active' : 'inactive'}" data-todo="${m.role !== 'admin' && needs(m) ? 1 : 0}"
        data-i="${i}" data-name="${esc(m.name || '')}" data-seen="${m.last_seen_at ? new Date(m.last_seen_at).getTime() : 0}" data-left="${leftBy.get(m.id) || 0}" data-plan="${m.role === 'admin' ? 100 : planIdx(m.plan)}" data-flags="${flagKeys(m)}">
        <div class="between"><div><b>${esc(m.name || '（名前未設定）')}</b>${m.role === 'admin' ? ' <span class="pill">ADMIN</span>' : ''}
          <div class="muted">${esc(m.email)}</div></div>
          <div style="text-align:right">${m.role === 'admin' ? '' : memberPill(m)}<div class="muted">${esc(planLabel(m.plan))}</div>
            ${m.role === 'admin' ? '' : `<div class="muted small">${m.last_seen_at ? `最後の利用 ${fmtDate(jstYmd(m.last_seen_at))}` : '利用の記録なし'}・残り${leftBy.get(m.id) || 0}回</div>`}</div></div>
        ${flags(m)}
      </a>`).join('')}</div>
  </div>` + adminNav('admin/members');
}

// 会員詳細：動画・ミーティングの権利（残り・期限・明細）と、付与・追加のボタン
function creditCard(m, rows) {
  if (m.role === 'admin') return '';
  if (!rows) return `<div class="card"><b>権利（動画・ミーティングの回数）</b><p class="muted small">データベースの設定（20261018000000_credits.sql）がまだのため表示できません。</p></div>`;
  const cs = creditSummary(rows);
  const pc = planCredits(m.plan);
  const granted = rows.some((c) => c.source === 'monthly' && c.granted_on >= monthStart().slice(0, 10));
  return `<div class="card credit-card">
    <div class="between"><b>権利（動画・ミーティングの回数）</b><span class="muted small">${pc ? `毎月 動画${pc.video}回${pc.meeting ? `・ミーティング${pc.meeting}回` : ''}` : '毎月の付与なし'}</span></div>
    <div class="credit-nums"><div><span>動画</span><b>${cs.video.length}<small>回</small></b></div><div><span>ミーティング</span><b>${cs.meeting.length}<small>回</small></b></div></div>
    ${cs.live.length ? `<p class="small credit-exp">${expiryText(cs.live)}</p>` : ''}
    <div class="credit-btns">
      ${pc && !granted ? `<button type="button" class="btn btn-sm btn-gold" data-action="credit-grant-month" data-member="${m.id}">今月分を付与</button>` : ''}
      <button type="button" class="btn btn-sm btn-sub" data-action="credit-add" data-member="${m.id}" data-kind="video">＋ 動画1回</button>
      <button type="button" class="btn btn-sm btn-sub" data-action="credit-add" data-member="${m.id}" data-kind="meeting">＋ ミーティング1回</button>
      <button type="button" class="btn btn-sm credit-gift" data-action="credit-gift" data-member="${m.id}" data-name="${esc(m.name || '')}">🎁 動画1回を無料で付与</button>
    </div>
    ${pc && !granted ? '<p class="muted small" style="margin:6px 0 0">今月分はまだ付与されていません（11日以降に契約した会員は、初月は自動で付与されません）。</p>' : ''}
    ${creditDetails(rows, { admin: true })}
  </div>`;
}

async function viewMemberDetail(id, tab) {
  // すべて同時に取りに行く（提出動画の再生リンクだけは、提出の一覧が届きしだい続けて取る）
  const ok = (q) => q.then((r) => (r.error ? [] : r.data || []), () => []);
  const subsP = must(sb.from('submissions').select('*').eq('member_id', id).order('created_at', { ascending: false }).limit(20));
  const [m, tasks, lessons, subs, monthSubs, roadmap, rmPractice, rmRefs, rmGoals,
    mRounds, mMeetings, mNotes, mPractice, karte, mSurvey, mCredits, mExits, mMemos, mCeles, subUrls, chartEntries, admins, chartMore, mSwing] = await Promise.all([
    must(sb.from('profiles').select('*').eq('id', id).maybeSingle()),
    must(sb.from('tasks').select('*').eq('member_id', id).order('sort_order').order('created_at')),
    must(sb.from('lessons').select('*').eq('member_id', id).order('lesson_date', { ascending: false }).order('created_at', { ascending: false })),
    subsP,
    must(sb.from('submissions').select('*').eq('member_id', id).gte('created_at', monthStart())),
    must(sb.from('roadmap_items').select('*, drills(title)').eq('member_id', id).order('publish_on')),
    ok(sb.from('roadmap_practice').select('item_id').eq('member_id', id)),
    ok(sb.from('roadmap_reflections').select('item_id, body, updated_at').eq('member_id', id)),
    ok(sb.from('roadmap_goals').select('goal').eq('member_id', id)),
    must(sb.from('rounds').select('played_on, course_name, score, holes, created_at').eq('member_id', id).order('played_on', { ascending: false })),
    must(sb.from('meetings').select('*').eq('member_id', id).order('scheduled_at', { ascending: false })),
    must(sb.from('staff_notes').select('id, body, pinned, created_at').eq('member_id', id).order('pinned', { ascending: false }).order('created_at', { ascending: false })),
    must(sb.from('roadmap_practice').select('practiced_on').eq('member_id', id).gte('practiced_on', isoDaysFrom(-30).slice(0, 10))),
    sb.from('member_karte').select('*').eq('member_id', id).maybeSingle().then((r) => r.data, () => null),
    // アンケートの回答に、紹介の記録（契約のとき）と演者の一覧をつける
    Promise.all([
      sb.from('member_survey').select('*').eq('member_id', id).maybeSingle().then((r) => (r.error ? undefined : r.data), () => undefined),
      sb.from('referral_records').select('*').eq('member_id', id).maybeSingle().then((r) => (r.error ? undefined : r.data), () => undefined),
      sb.from('referral_partners').select('id, name').order('sort').order('name').then((r) => (r.error ? [] : r.data || []), () => []),
    ]).then(([sv, rec, parts]) => (sv ? { ...sv, _rec: rec, _parts: parts } : sv)),
    loadCredits(id).catch(() => null),
    sb.from('exit_reasons').select('*').eq('member_id', id).order('created_at', { ascending: false }).then((r) => (r.error ? null : r.data || []), () => null),
    sb.from('member_memos').select('id, body, created_at, updated_at').eq('member_id', id).order('created_at', { ascending: false }).limit(100).then((r) => (r.error ? null : r.data || []), () => null),
    sb.from('celebrations').select('id, stamp, title, created_at, seen_at').eq('member_id', id).order('created_at', { ascending: false }).limit(5).then((r) => r.data || [], () => []),
    subsP.then((list) => signedVideoUrls(list.filter((x) => !x.video_deleted_at))).catch(() => ({})),
    // 電子カルテの指導記録（設定前＝表がないときは null）と、記入したスタッフの名前
    sb.from('chart_entries').select('*').eq('member_id', id).order('entry_date', { ascending: false }).order('created_at', { ascending: false }).limit(300)
      .then((r) => (r.error ? null : r.data || []), () => null),
    sb.from('profiles').select('id, name').eq('role', 'admin').then((r) => r.data || [], () => []),
    // カルテの追加項目（20261111000000_chart_drill_details.sql）があるか
    sb.from('chart_entries').select('changes').limit(1).then((r) => !r.error, () => false),
    // スイング採点の最新（「カスタム中」「必須免除」の表示に使う）
    Promise.all([
      sb.from('swing_scores').select('scores').eq('member_id', id).order('scored_on', { ascending: false }).order('created_at', { ascending: false }).limit(1).then((r) => r.data || [], () => []),
      sb.from('swing_private').select('exempt').eq('member_id', id).maybeSingle().then((r) => r.data?.exempt || [], () => []),
    ]).then(([rows, exempt]) => ({ last: rows[0], exempt })),
  ]);
  const mst = scoreStats(mRounds, m || {});
  if (!m) return header('会員詳細', 'admin/members') + '<div class="content"><div class="empty">会員が見つかりません</div></div>';
  // スタッフのZoomの部屋（設定前は undefined）
  const zoomRow = m.role === 'admin' ? await sb.from('staff_settings').select('zoom_url, zoom_note').eq('staff_id', m.id).maybeSingle().then((r) => (r.error ? undefined : r.data), () => undefined) : null;
  const self = m.id === state.profile.id;
  const staff = m.role === 'admin';
  const rmCur = roadmap.filter(rmOpen).at(-1);
  const rmMm = rmMonths(roadmap);
  const rmSt = rmStatus(roadmap);
  const counted = monthSubs.filter((x) => !x.quota_exempt).length;
  const pendingSubs = subs.filter((x) => x.status === 'pending').length;
  const unreadLessons = lessons.filter((l) => !l.read_at).length;
  const pinned = mNotes.filter((n) => n.pinned);
  const nextMt = mMeetings.filter((x) => x.status === 'scheduled' && new Date(x.scheduled_at).getTime() > Date.now() - 30 * 60000).at(-1);
  const cs = mCredits ? creditSummary(mCredits) : null;
  const showExit = mExits && (mExits.length || m.cancel_at || !isActive(m));

  // ---- タブ：基本情報 ----
  const paneInfo = `<form class="card form" data-form="admin-profile" data-id="${m.id}" data-role="${esc(m.role)}">
      <b>会員情報</b>
      <label for="name">会員名</label><input id="name" name="name" value="${esc(m.name)}" maxlength="50">
      <label for="plan">プラン <span class="muted">（通常は Stripe から自動で反映）</span></label>
      <select id="plan" name="plan"><option value="">—</option>${PLANS.map((pl) => `<option value="${esc(pl.id)}" ${m.plan === pl.id ? 'selected' : ''}>${esc(pl.name)}</option>`).join('')}</select>
      <label for="goal">目標</label><input id="goal" name="goal" value="${esc(m.goal)}" maxlength="50">
      <div class="admin-scores">
        <div><span>ベストスコア</span><b>${esc(mst.best ?? '—')}</b></div>
        <div><span>平均スコア${mst.count ? `（直近${mst.recent}R）` : ''}</span><b>${esc(mst.avg ?? '—')}</b></div>
        <div><span>記録</span><b>${mst.count}<small>R</small></b></div>
      </div>
      ${mRounds.length ? `<details class="admin-rounds"><summary>最近のラウンドを見る</summary>${mRounds.slice(0, 10).map((r) => `<div class="list-item small"><span>${fmtDate(r.played_on)}　${esc(r.course_name)}${r.holes === 9 ? '（9H）' : ''}</span><b>${r.score}</b></div>`).join('')}</details>`
        : '<p class="muted small" style="margin:4px 0 0">スコアは会員がラウンドごとに入力すると、自動で計算されます。</p>'}
      ${(() => {
        const stale = m.theme && m.theme_set_on && String(m.theme_set_on).slice(0, 7) !== today().slice(0, 7);
        // 欄には、今月ホームに出ているテーマ（手で書いたものがなければ、ロードマップの今月のテーマ）を入れておく。
        // ロードマップのテーマのまま保存したときは「手で書いた」扱いにしない
        const shown = stale || !m.theme ? (rmCur?.theme || '') : m.theme;
        return `<label for="theme">今月のテーマ <span class="muted">（ロードマップの今月のテーマ。書き換えると、今月だけそちらが出ます）</span></label>
      ${m.theme_set_on !== undefined ? '<input type="hidden" name="theme_month" value="1">' : ''}<input type="hidden" name="theme_rm" value="${esc(rmCur?.theme || '')}">
      <input id="theme" name="theme" value="${esc(shown)}" maxlength="100" placeholder="例：アドレスと前傾角度を安定させる">
      <p class="muted small" style="margin:2px 0 0">${!rmCur ? 'ロードマップがないため、ここに書いたテーマがホームに出ます。' : 'ロードマップのテーマから書き換えた場合は、その月だけホームに出ます。月が変わると、自動でロードマップのテーマに戻ります。'}</p>`;
      })()}
      <label for="access_until">利用期限 <span class="muted">（LINE・電話で申し込んだ会員用。カード決済の会員は空欄。12か月上達プログラムは14か月目の月末に）</span></label>
      <input id="access_until" name="access_until" type="date" value="${esc(m.access_until || '')}">
      ${self ? '' : `<label for="role">権限</label><select id="role" name="role">
        <option value="member" ${m.role === 'member' ? 'selected' : ''}>会員</option>
        <option value="admin" ${m.role === 'admin' ? 'selected' : ''}>管理者（コーチ）</option></select>`}
      <button class="btn-block" type="submit">保存する</button>
    </form>
    ${staff ? (zoomRow === undefined ? '<div class="card"><b>オンラインミーティングのZoom</b><p class="muted small">データベースの更新（20261123100000_staff_tools.sql）を実行すると、コーチごとのZoomを登録できます。</p></div>'
      : `<form class="card form staff-zoom" data-form="staff-zoom" data-id="${m.id}">
      <b>オンラインミーティングのZoom${self ? '（自分）' : ''}</b>
      <p class="muted small" style="margin:4px 0 0">ミーティングを登録するとき、このコーチを選ぶと、参加リンクと案内に自動で入ります。会員には、ミーティングの参加リンクとしてだけ表示されます。</p>
      <label for="zoom_url">Zoomのリンク <span class="muted">（いつも使う個人の部屋）</span></label>
      <input id="zoom_url" name="zoom_url" type="text" maxlength="500" inputmode="url" autocomplete="off" placeholder="https://zoom.us/j/..." value="${esc(zoomRow?.zoom_url || '')}">
      <label for="zoom_note">案内 <span class="muted">（ミーティングID・パスコードなど）</span></label>
      <textarea id="zoom_note" name="zoom_note" rows="3" maxlength="1000" placeholder="ミーティングID：123 456 7890&#10;パスコード：abc123">${esc(zoomRow?.zoom_note || '')}</textarea>
      <button class="btn-block btn-sub" type="submit">Zoomを保存する</button>
    </form>`) : ''}
    ${showExit ? exitCard(m, mExits) : ''}`;

  // ---- タブ：プラン・権利 ----
  const exempt = monthSubs.length - counted;
  const panePlan = `<div class="card">
      <div class="between"><b>プラン</b>${memberPill(m)}</div>
      <p style="margin:6px 0 0"><b class="md-plan">${esc(planLabel(m.plan) || '—')}</b></p>
      ${m.current_period_end ? `<p class="muted small" style="margin:4px 0 0">次回更新日 ${fmtDate(m.current_period_end)}</p>` : ''}
      ${m.access_until ? `<p class="muted small" style="margin:4px 0 0">利用期限 ${fmtDate(m.access_until)}</p>` : ''}
      ${m.cancel_at ? `<p class="muted small" style="margin:4px 0 0">解約済み（${fmtDate(m.cancel_at)} まで利用できます）</p>` : ''}
      <p class="muted small" style="margin:6px 0 0">プランと利用期限の変更は「基本情報」から行えます。</p>
      <div class="quota-line"><p class="muted small" style="margin:8px 0 0">今月の提出：${counted}本${exempt ? `（回数に数えない ${exempt}本は別）` : ''}</p>
        ${counted ? `<button type="button" class="btn-sm btn-sub" data-action="quota-reset" data-member="${m.id}" data-count="${counted}">今月の提出回数を0に戻す</button>` : ''}</div>
    </div>
    ${creditCard(m, mCredits)}`;

  // ---- タブ：ミーティング ----
  const recentMt = mMeetings.filter((x) => x !== nextMt).slice(0, 10);
  const paneMeeting = `<div class="section-title" style="margin-top:0"><h2>ミーティング</h2><button type="button" class="btn btn-sm" data-action="meeting-add" data-member="${m.id}">＋ hacomonoの予約を登録</button></div>
    <div class="card">
      ${nextMt ? `<div class="next-meeting"><span>次回</span><b>${meetRange(nextMt)}</b><small>${nextMt.duration_min}分</small>
          <a class="btn btn-sm btn-gold" href="#/admin/prep/${nextMt.id}">ミーティングモード</a>
          <button type="button" class="btn btn-sm btn-sub" data-action="meeting-move" data-id="${nextMt.id}" data-at="${nextMt.scheduled_at}" data-min="${nextMt.duration_min}" data-staff="${esc(nextMt.staff_id || '')}">${nextMt.join_url ? '🔗 ' : ''}日時・リンク</button></div>`
        : '<p class="muted small" style="margin:0">次回のミーティングは入っていません。会員がhacomono（LINE）で予約したら、「＋ hacomonoの予約を登録」から登録します。</p>'}
      ${nextMt ? `<p class="small" style="margin:6px 0 0">支払い：${payPill(nextMt) || '—'}${nextMt.pay_type === 'unpaid' ? ` <button type="button" class="link inline" data-action="meeting-paid" data-id="${nextMt.id}">支払い済みにする</button>` : ''}</p>` : ''}
      ${recentMt.length ? `<div class="mt-history">${recentMt.map((x) => `<div class="list-item small"><div class="grow">${fmtShort(x.scheduled_at)} ${meetingPill(x)} ${payPill(x)}${x.pay_type === 'unpaid' && x.status !== 'canceled' ? ` <button type="button" class="link inline" data-action="meeting-paid" data-id="${x.id}">支払い済みにする</button>` : ''}${x.summary ? `<div class="muted">${esc(x.summary.slice(0, 60))}</div>` : ''}</div>
          <a class="btn btn-sm btn-sub" href="#/admin/prep/${x.id}/rec">${x.status === 'scheduled' ? '結果' : '記録'}</a></div>`).join('')}</div>` : ''}
    </div>`;

  // ---- タブ：レッスン ----
  const paneLesson = `<div class="section-title" style="margin-top:0"><h2>レッスン</h2><a class="btn btn-sm" href="#/admin/lesson/new/m/${m.id}">＋ 追加</a></div>
    <div class="card">${lessons.map((l) => `<div class="list-item"><div class="grow">${fmtDate(l.lesson_date)}　<b>${esc(l.title)}</b>
          ${l.read_at ? `<span class="pill ok">既読 ${fmtMD(l.read_at.slice(0, 10))}</span>` : `<span class="pill ${daysAgo(l.created_at) >= UNREAD_DAYS ? 'warn' : 'mute'}">未読${daysAgo(l.created_at) >= 1 ? `（${daysAgo(l.created_at)}日）` : ''}</span>`}</div>
        <span class="row" style="gap:6px"><a class="btn btn-sm btn-sub" href="#/admin/lesson/${l.id}">編集</a>
          <button type="button" class="btn-sm btn-danger" data-action="delete-lesson" data-id="${l.id}" data-member="${m.id}" data-title="${esc(l.title)}" data-stay="1">取り消し</button></span></div>`).join('') || '<div class="muted">レッスンはまだありません</div>'}</div>`;

  // ---- タブ：ドリル（定期公開・今月の課題）----
  const paneDrill = `<div class="section-title" style="margin-top:0"><h2>ドリル定期公開</h2>${roadmap.length ? `<a class="btn btn-sm" href="#/admin/roadmap/${m.id}">編集する</a>` : ''}</div>
    <div class="card">${roadmap.length ? adminRoadmapSummary(roadmap, { practice: rmPractice, reflections: rmRefs, goal: rmGoals[0]?.goal }) : `
      <p class="muted small" style="margin:0">初回カウンセリングで決めた内容をもとに、毎月1本ずつ公開するドリルの計画を作ります。あとから自由に変更できます。</p>
      <form class="form" data-form="roadmap-create" data-id="${m.id}">
        <div class="grid">
          <div><label for="rm-start">1つ目の公開日 <span class="muted">（入会した日）</span></label><input id="rm-start" name="start" type="date" value="${today()}" required data-action="rm-dates"></div>
          <div><label for="rm-months">月数</label><input id="rm-months" name="months" type="number" min="1" max="36" value="12" required></div>
        </div>
        <p class="muted small" style="margin:2px 0 8px">1つ目のお題は入会した日に公開します。10日までの入会なら2つ目は翌月1日、11日以降の入会なら1つ目を翌月も続けて、2つ目は翌々月の1日に公開します。3つ目からは毎月1日です。公開日はあとから1か月ずつ変えられます。<br><b id="rm-dates-preview">${rmDatesText(today(), 12)}</b></p>
        <button class="btn-block" type="submit">ロードマップを作成する</button>
      </form>`}</div>

    <div class="section-title"><h2>コーチからの課題</h2>${tasks.length ? '<button class="btn-sm btn-sub" data-action="reset-tasks" data-id="' + m.id + '">完了をリセット</button>' : ''}</div>
    <div class="card">
      <p class="muted small" style="margin:0 0 6px">レッスンの練習や毎月のドリルとは別に、追加で取り組んでほしいことがあるときに書きます。会員のホームの「今月の練習」に、入れた日から${TASK_DAYS}日間表示されます。</p>
      ${tasks.map((t) => { const old = t.created_at && daysAgo(t.created_at) >= TASK_DAYS; return `<div class="list-item${old ? ' task-old' : ''}"><div class="grow">${t.done ? '✅' : '⬜️'} <b>${esc(t.title)}</b> <span class="muted">${esc(t.detail)}</span>
          <div class="muted small">${t.created_at ? `${fmtDate(t.created_at)} 追加` : ''}${old ? '・<span class="pill mute">表示終了</span>' : ''}</div></div>
          <button class="btn-sm btn-danger" data-action="delete-task" data-id="${t.id}">削除</button></div>`; }).join('') || '<div class="muted">課題はまだありません</div>'}
      <form class="form" data-form="add-task" data-id="${m.id}" data-count="${tasks.length}">
        <div class="row" style="align-items:flex-end">
          <div class="grow"><label for="task-title">練習内容</label><input id="task-title" name="title" maxlength="100" placeholder="例：ドライバー ハーフスイング" required></div>
          <div style="width:90px"><label for="task-detail">量</label><input id="task-detail" name="detail" maxlength="200" placeholder="20球"></div>
        </div>
        <button class="btn-block btn-sub" type="submit">＋ 課題を追加</button>
      </form>
    </div>`;

  // ---- タブ：提出動画 ----
  const paneVideo = `<div class="section-title" style="margin-top:0"><h2>提出動画</h2><span class="muted small">押すと動画が見られます</span></div>
    <div class="card">${subs.map((s) => {
      const sl = lessons.filter((l) => l.submission_id === s.id);
      return `<details class="sub-item"><summary class="list-item"><div><span class="sub-open" aria-hidden="true">▶</span>${fmtDate(s.created_at)}　${esc(s.club)} / ${esc(s.angle)}${s.quota_exempt ? ' <span class="pill mute">回数外</span>' : ''}</div>
        ${s.status === 'pending' ? `<span class="row" style="gap:6px">${s.cancel_requested_at ? '<span class="pill bad">取り消し依頼</span>' : ''}<a class="btn btn-sm" href="#/admin/lesson/new/s/${s.id}">レッスンを書く</a>
          <button type="button" class="btn-sm btn-danger" data-action="sub-delete" data-id="${s.id}" data-path="${esc(s.video_deleted_at ? '' : s.video_path)}" data-label="${esc(`${fmtDate(s.created_at)} ${s.club} / ${s.angle}`)}">削除</button></span>` : '<span class="pill ok">対応済み</span>'}</summary>
        <div class="sub-body">${swingVideo(s, subUrls, { tools: true, preload: 'none' })}
          ${s.question ? `<p class="pre"><span class="muted small">お悩み・質問</span><br>${esc(s.question)}</p>` : ''}
          ${sl.length ? `<p class="small">この動画のレッスン：${sl.map((l) => `<a href="#/admin/lesson/${l.id}">${fmtDate(l.lesson_date)}「${esc(l.title)}」</a>`).join('、')}</p>` : ''}
          <button type="button" class="btn-sm btn-sub" data-action="sub-exempt" data-id="${s.id}" data-on="${s.quota_exempt ? 0 : 1}">${s.quota_exempt ? '提出回数に数えるように戻す' : 'この動画を提出回数に数えない（1本戻す）'}</button></div>
      </details>`;
    }).join('') || '<div class="muted">提出はまだありません</div>'}</div>`;

  // ---- タブ：カウンセリング（アンケートの回答・カウンセリングシート）----
  const chartOpens = chartOpenNext(chartEntries);
  const paneKarte = chartPane({ m, karte, entries: chartEntries, admins, lessons, meetings: mMeetings, roadmap, goal: rmGoals[0]?.goal || m.goal, survey: mSurvey, staff, more: chartMore });

  // ---- タブ：担当者メモ ----
  const paneMemo = `<div class="section-title" style="margin-top:0"><h2>担当者メモ</h2><span class="muted small">会員には見えません</span></div>
    <div class="card">
      <form class="form note-form" data-form="staff-note" data-member="${m.id}">
        <textarea name="body" rows="2" maxlength="2000" placeholder="例：10/5 LINEで追加動画1本の申し込み。振込確認済み" aria-label="担当者メモ"></textarea>
        <div class="between"><label class="switch small"><input type="checkbox" name="pinned"><span>上に固定する</span></label>
          <button class="btn-sm" type="submit">メモを残す</button></div>
      </form>
      ${mNotes.map((n) => `<div class="note${n.pinned ? ' pinned' : ''}"><p class="pre">${esc(n.body)}</p>
          <div class="note-foot"><span class="muted small">${n.pinned ? '📌 ' : ''}${fmtShort(n.created_at)}</span>
            <button type="button" class="link" data-action="note-pin" data-id="${n.id}" data-pinned="${n.pinned}">${n.pinned ? '固定を外す' : '固定'}</button>
            <button type="button" class="link" data-action="note-delete" data-id="${n.id}">削除</button></div></div>`).join('') || '<p class="muted small" style="margin:8px 0 0">まだメモはありません</p>'}
    </div>`;

  // ---- タブ：会員のメモ（会員が自分で書いたもの。見るだけ）----
  const paneUmemo = `<div class="section-title" style="margin-top:0"><h2>会員のメモ</h2><span class="muted small">会員がアプリのメニュー「メモ」に書いたもの</span></div>
    <div class="card">${mMemos === null ? '<p class="muted small" style="margin:0">データベースの設定（20261104000000_member_memos.sql）がまだのため表示できません。</p>'
      : mMemos.length ? mMemos.map((n) => `<div class="note"><p class="pre">${esc(n.body)}</p><div class="note-foot"><span class="muted small">${fmtShort(n.created_at)}${n.updated_at && n.updated_at.slice(0, 16) !== n.created_at.slice(0, 16) ? `（${fmtShort(n.updated_at)} に修正）` : ''}</span></div></div>`).join('')
      : '<p class="muted small" style="margin:0">まだメモはありません。</p>'}</div>`;

  // ---- タブ：お祝い ----
  const paneCele = `<div class="section-title cat-celebrate" style="margin-top:0"><h2>お祝い</h2><button type="button" class="btn btn-sm btn-cat cat-celebrate" data-action="cele-send" data-member="${m.id}" data-name="${esc(m.name || '')}">＋ お祝いを送る</button></div>
    <div class="card">${mCeles.length ? mCeles.map((c) => `<div class="list-item small"><span>${STAMP[c.stamp] || '🏆'} ${esc(c.title)}</span><span class="muted">${fmtDate(c.created_at)} ${c.seen_at ? '<span class="pill ok">見ました</span>' : '<span class="pill mute">未読</span>'}</span></div>`).join('')
      : '<p class="muted small" style="margin:0">入会1か月・練習の継続・目標達成など、いつでもアプリにお祝いを送れます。</p>'}</div>`;

  // ---- タブ：サマリ（ひと目で分かる情報と、最近の動き）----
  const feed = [
    ...subs.filter((x) => daysAgo(x.created_at) <= 30).map((x) => ({ t: x.created_at, h: `▶ 動画を提出（${esc(x.club)} / ${esc(x.angle)}）${x.status === 'pending' ? ' <span class="pill warn">確認待ち</span>' : ''}` })),
    ...lessons.filter((x) => daysAgo(x.lesson_date) <= 30).map((x) => ({ t: x.lesson_date, h: `✎ レッスン「${esc(x.title)}」を送付${x.read_at ? '' : ' <span class="pill mute">未読</span>'}` })),
    ...mRounds.filter((x) => daysAgo(x.played_on) <= 30).map((x) => ({ t: x.played_on, h: `⛳ スコア <b>${x.score}</b>（${esc(x.course_name)}）` })),
    ...rmRefs.filter((x) => daysAgo(x.updated_at) <= 30).map((x) => ({ t: x.updated_at, h: `💬 ふり返り：${esc(x.body.slice(0, 50))}` })),
    ...mMeetings.filter((x) => x.status !== 'scheduled' && daysAgo(x.scheduled_at) <= 30).map((x) => ({ t: x.scheduled_at, h: `◷ ミーティング ${meetingPill(x)}` })),
    ...(mMemos || []).filter((x) => daysAgo(x.created_at) <= 30).map((x) => ({ t: x.created_at, h: `📝 メモ：${esc(x.body.slice(0, 50))}` })),
  ].sort((a, b) => (a.t < b.t ? 1 : -1)).slice(0, 10);
  const tile = (tab, label, value, sub = '', cls = '') => `<button type="button" class="md-tile ${cls}" data-action="md-tab" data-tab="${tab}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</button>`;
  const theme = themeOfMonth(m, rmCur);
  const paneSummary = `<div class="md-tiles">
      ${tile('plan', 'プラン', esc(planLabel(m.plan) || '—'), m.current_period_end ? `次回更新 ${fmtMD(m.current_period_end.slice(0, 10))}` : m.access_until ? `期限 ${fmtMD(m.access_until)}` : '')}
      ${!staff && cs ? tile('plan', '権利の残り', `動画${cs.video.length}・ミーティング${cs.meeting.length}`, `今月の提出 ${counted}本`) : tile('plan', '今月の提出', `${counted}<small>本</small>`)}
      ${tile('meeting', '次回のミーティング', nextMt ? fmtShort(nextMt.scheduled_at) : 'なし', nextMt ? `${nextMt.duration_min}分` : '')}
      ${tile('drill', 'ロードマップ', rmMm ? `${rmMm.cur}<small>/${rmMm.total}か月目</small>` : '未作成', rmSt?.soon.length ? '来月までに設定もれ' : rmSt?.later.length ? '再来月に設定もれ' : '', rmSt?.soon.length ? 'bad' : rmSt?.later.length ? 'warn' : '')}
      ${tile('video', '確認待ちの動画', `${pendingSubs}<small>本</small>`, '', pendingSubs ? 'bad' : '')}
      ${tile('lesson', '未読のレッスン', `${unreadLessons}<small>本</small>`, '', unreadLessons ? 'warn' : '')}
    </div>
    <div class="card md-goal">
      <div><span class="muted small">目標</span><p>${m.goal ? esc(m.goal) : '<span class="muted">—</span>'}</p></div>
      <div><span class="muted small">今月のテーマ</span><p>${theme ? esc(theme) : '<span class="muted">—</span>'}</p></div>
      <div><span class="muted small">スコア</span><p>ベスト ${esc(mst.best ?? '—')}・平均 ${esc(mst.avg ?? '—')}</p></div>
    </div>
    ${chartOpens.length || karte?.focus ? `<div class="section-title"><h2>📋 カルテ</h2><button type="button" class="btn btn-sm btn-sub" data-action="md-tab" data-tab="karte">カルテを開く</button></div>
    <div class="card ch-sum">${karte?.focus ? `<div><span class="muted small">いま取り組んでいる課題${karte.coach_name ? `（担当：${esc(karte.coach_name)}）` : ''}</span><p class="pre">${esc(karte.focus)}</p></div>` : ''}
      ${chartOpens.slice(0, 3).map((e) => `<div class="ch-next open"><span class="muted small">次回対応・${fmtDate(e.entry_date)}</span><p class="pre">${esc(e.next_action)}</p></div>`).join('')}</div>` : ''}
    ${pinned.length ? `<div class="section-title"><h2>📌 固定メモ</h2><button type="button" class="btn btn-sm btn-sub" data-action="md-tab" data-tab="memo">メモを見る</button></div>
    <div class="card">${pinned.map((n) => `<div class="note pinned"><p class="pre">${esc(n.body)}</p></div>`).join('')}</div>` : ''}
    <div class="section-title"><h2>最近の動き（30日）</h2><span class="muted small">練習記録 ${new Set(mPractice.map((x) => x.practiced_on)).size}日</span></div>
    <div class="card">${feed.length ? feed.map((f) => `<div class="list-item small feed"><div class="grow">${f.h}</div><span class="muted">${fmtDate(f.t)}</span></div>`).join('') : '<p class="muted small" style="margin:0">30日間、動きがありません</p>'}</div>`;

  const tabs = [
    ['summary', 'サマリ', paneSummary],
    ['info', '基本情報', paneInfo],
    ['plan', 'プラン・権利', panePlan],
    ['meeting', 'ミーティング', paneMeeting],
    ['lesson', 'レッスン', paneLesson, unreadLessons],
    ['drill', 'ドリル', paneDrill, rmSt?.soon.length ? '!' : 0],
    ['video', '提出動画', paneVideo, pendingSubs],
    ['karte', 'カルテ', paneKarte, chartOpens.length ? String(chartOpens.length) : 0],
    ['memo', '担当者メモ', paneMemo, mNotes.length ? String(mNotes.length) : 0, 'mute'],
    ...(staff ? [] : [['umemo', '会員のメモ', paneUmemo, mMemos?.length ? String(mMemos.length) : 0, 'mute']]),
    ['cele', 'お祝い', paneCele],
  ];
  const cur = tabs.some(([k]) => k === tab) ? tab : 'summary';
  return header(m.name || '会員詳細', 'admin/members') + `<div class="content wide md-page">
    ${m.deletion_requested_at ? `<div class="notice warn-box">この会員はアカウントの削除を申し込んでいます。<b>${fmtDate(deleteOn(m))}</b> にすべての記録が削除されます（それまでに会員がログインすると元に戻せます）。</div>`
      : m.cancel_at ? `<div class="notice">Webで解約済みです。<b>${fmtDate(m.cancel_at)}</b> まで利用できます。</div>` : ''}
    <div class="card md-head"><div class="between"><div><b>${esc(m.name || '（名前未設定）')}</b><div class="muted small">${esc(m.email)}・登録日 ${fmtDate(m.created_at)}</div></div><div class="md-head-r">${memberPill(m)}${staff ? '' : `<a class="btn btn-sm btn-sub" href="#/admin/swing/${m.id}">📊 スイング採点${swingIsCustom(mSwing?.last) ? ' <span class="swf-mode on">✎ カスタム中</span>' : ''}${swingExemptOn(mSwing?.exempt, today()).size ? ` <span class="swf-mode ex">必須免除 ${swingExemptOn(mSwing.exempt, today()).size}</span>` : ''}${(mSwing?.exempt || []).some((x) => x?.until && x.until < today() && !x.ended_on) ? ' <span class="swf-mode on">免除の見直し</span>' : ''}</a>`}<a class="btn btn-sm btn-sub" href="#/admin/concierge/${m.id}">💬 連絡</a></div></div></div>
    <div class="md-tabs" role="tablist">${tabs.map(([k, label, , badge, bc]) => `<button type="button" role="tab" data-action="md-tab" data-tab="${k}" class="${k === cur ? 'on' : ''}" aria-selected="${k === cur}">${label}${badge ? `<em class="${bc || ''}">${badge}</em>` : ''}</button>`).join('')}</div>
    ${tabs.map(([k, , html]) => `<section class="md-pane" data-pane="${k}"${k === cur ? '' : ' hidden'}>${html}</section>`).join('')}
  </div>` + adminNav('admin/members');
}

// ---------- 電子カルテ（スタッフ・コーチだけが見る。会員には見えない）----------
// コーチが変わっても、目標・指導の流れ・ドリル・次回対応がひと目で引き継げるように、決まった項目で残す
const CHART_KINDS = [['meeting', 'ミーティング'], ['review', '動画添削'], ['drill', 'ドリル設定'], ['handover', '引き継ぎ'], ['other', 'その他']];
const chartKind = (k) => CHART_KINDS.find(([v]) => v === k)?.[1] || 'その他';
// 記録のルール（カルテの一番上に表示する）
const CHART_RULES = [
  '<b>対応する前に</b>、カルテで目標・前回の助言・実施中のドリル・注意点を読む（担当は固定しないので、毎回ここから）',
  'ミーティング・動画添削・ドリル設定をしたら、<b>その日のうちに</b>記録する',
  '<b>「次回対応」は必ず書く</b>（何もなければ「なし」）。次に対応する人が、これだけ読めば動けるように',
  '「やったこと・見たこと（事実）」と「課題・気づき（判断）」を分けて書く',
  '略語・自分だけの言い方は使わない。<b>別のコーチが読んで分かる言葉</b>で',
  '前回と違う助言をしたときは、<b>理由を会員に説明し</b>、「続けること・変えること」に理由を残す',
  '指導の方針を変えたら、上の「指導方針・申し送り」も書き直す',
  '短くても次の人が動ける書き方に。例：「目標は○○。今回は△△が改善。今のドリルを継続。次回は□□を確認」',
  '判断に迷うときは、運営の責任者に相談する',
  '体の状態・家庭や仕事の事情などは、指導に必要な範囲だけ書く',
];
const chartOpenNext = (entries) => (entries || []).filter((e) => !e.next_done && e.next_action && e.next_action.trim() !== 'なし');
// カルテの「やったこと・見たこと」に残せる文字数（20261123100000_staff_tools.sql で 2000 → 10000 文字）
const CHART_CONTENT_MAX = 10000;
const CHART_CONTENT_MAX_OLD = 2000;
// ミーティングの記録：Zoomの要約は「やったこと・見たこと」のあとに、この見出しを付けて残す
const ZOOM_MARK = '\n\n【Zoomの要約】\n';
const splitZoom = (content = '') => { const i = content.indexOf(ZOOM_MARK); return i < 0 ? [content, ''] : [content.slice(0, i), content.slice(i + ZOOM_MARK.length)]; };
// 追加の項目（20261111000000_chart_drill_details.sql を実行すると使える）
const CHART_MORE = [
  ['changes', '前回からの変化', '例：前傾は保てるようになった。トップの右ひじはまだ浮く'],
  ['drill_reason', 'ドリルを選んだ理由・練習方法', '例：切り返しの順番を体で覚えるため。トップで1秒止めて10回、毎日'],
  ['continue_change', '続けること・変えること（理由も）', '例：前傾のドリルは継続。切り返しのドリルを追加（前傾が安定したため）'],
  ['pending', '保留中の話', '例：ドライバーの買い替えの相談。次のミーティングで返事をする'],
];
function chartEntryFields(e = {}, pre = 'ce', more = false) {
  const id = (n) => `${pre}-${n}`;
  return `<div class="grid">
      <div><label for="${id('date')}">日付</label><input id="${id('date')}" type="date" name="entry_date" value="${esc(e.entry_date || today())}" required></div>
      <div><label for="${id('kind')}">種類</label><select id="${id('kind')}" name="kind">${CHART_KINDS.map(([v, l]) => `<option value="${v}"${(e.kind || 'meeting') === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>
    <label for="${id('content')}">やったこと・見たこと <span class="muted">（事実）</span></label>
    <textarea id="${id('content')}" name="content" rows="3" maxlength="${CHART_CONTENT_MAX}" placeholder="例：後方からの動画。アドレスで前傾が浅く、トップで右ひじが浮く。ドライバーは右に出る球が多いと本人">${esc(e.content || '')}</textarea>
    ${more ? `<label for="${id('changes')}">${CHART_MORE[0][1]}</label><textarea id="${id('changes')}" name="changes" rows="2" maxlength="1000" placeholder="${CHART_MORE[0][2]}">${esc(e.changes || '')}</textarea>` : ''}
    <label for="${id('issues')}">課題・気づき <span class="muted">（判断）</span></label>
    <textarea id="${id('issues')}" name="issues" rows="2" maxlength="1000" placeholder="例：切り返しで上体が先に回るのが根本。まずはアドレスの前傾を安定させる">${esc(e.issues || '')}</textarea>
    <label for="${id('drills')}">出したドリル・練習</label>
    <textarea id="${id('drills')}" name="drills" rows="2" maxlength="1000" placeholder="例：トップで止める素振り 10回×毎日。壁を使った前傾キープ">${esc(e.drills || '')}</textarea>
    ${more ? CHART_MORE.slice(1).map(([n, label, ph]) => `<label for="${id(n)}">${label}</label><textarea id="${id(n)}" name="${n}" rows="2" maxlength="1000" placeholder="${ph}">${esc(e[n] || '')}</textarea>`).join('') : ''}
    <label for="${id('next')}">次回対応 <span class="req">必須</span></label>
    <textarea id="${id('next')}" name="next_action" rows="2" maxlength="1000" required placeholder="例：次の動画で前傾が保てているか確認。できていれば切り返しのドリルへ（何もなければ「なし」）">${esc(e.next_action || '')}</textarea>`;
}
function chartEntryCard(e, author, more = false) {
  const open = !e.next_done && e.next_action && e.next_action.trim() !== 'なし';
  const row = (label, v) => (v ? `<div><dt>${label}</dt><dd class="pre">${esc(v)}</dd></div>` : '');
  return `<article class="ch-entry k-${e.kind}">
    <div class="ch-head"><span class="pill">${chartKind(e.kind)}</span><b>${fmtDate(e.entry_date)}</b><span class="muted small">記入：${esc(author || '—')}${e.updated_at && e.updated_at.slice(0, 16) !== e.created_at.slice(0, 16) ? '（編集済み）' : ''}</span></div>
    <dl class="ch-dl">${row('やったこと・見たこと', e.content)}${row('前回からの変化', e.changes)}${row('課題・気づき', e.issues)}${row('ドリル・練習', e.drills)}
      ${row('ドリルを選んだ理由・練習方法', e.drill_reason)}${row('続けること・変えること', e.continue_change)}${row('保留中の話', e.pending)}
      ${e.next_action ? `<div class="ch-next${open ? ' open' : ' done'}"><dt>次回対応${e.next_done ? '（対応済み）' : ''}</dt><dd class="pre">${esc(e.next_action)}</dd></div>` : ''}</dl>
    <div class="ch-foot">
      ${open ? `<button type="button" class="btn-sm btn-gold" data-action="chart-done" data-id="${e.id}" data-done="1">✓ 次回対応を済みにする</button>`
        : e.next_done ? `<button type="button" class="link" data-action="chart-done" data-id="${e.id}" data-done="0">未対応に戻す</button>` : ''}
      <button type="button" class="link" data-action="chart-delete" data-id="${e.id}">削除</button>
    </div>
    <details class="ch-edit"><summary>編集する</summary>
      <form class="form" data-form="chart-entry" data-id="${e.id}" data-member="${e.member_id}" data-more="${more ? '1' : ''}">${chartEntryFields(e, `ce-${String(e.id).slice(0, 8)}`, more)}
        <button class="btn-block" type="submit">記録を保存する</button></form>
    </details>
  </article>`;
}
// カルテのタブ全体
function chartPane({ m, karte, entries, admins, lessons, meetings, roadmap, goal, survey, staff, more }) {
  const k = karte || {};
  const nameOf = (id) => admins.find((a) => a.id === id)?.name || '';
  const ready = entries !== null;
  const opens = chartOpenNext(entries);
  // 今の年の節目（3・6・12か月目）
  const cur = roadmap.filter(rmOpen).at(-1);
  const ci = Math.max(0, roadmap.indexOf(cur));
  const y0 = Math.floor(ci / 12) * 12;
  const ms = roadmap.slice(y0, y0 + 12).map((r, j) => ({ r, i: y0 + j })).filter(({ i }) => rmMsLabel(i));
  // 指導の流れ（記録＋レッスン送付・ミーティングのまとめ・ドリル公開を、日付順に1本にまとめる）
  const feed = [
    ...(entries || []).map((e) => ({ t: e.entry_date, s: e.created_at, html: chartEntryCard(e, nameOf(e.created_by), more) })),
    ...lessons.map((l) => ({ t: l.lesson_date, s: l.created_at, html: `<div class="ch-auto"><span class="pill mute">レッスン送付</span><b>${fmtDate(l.lesson_date)}</b><span>「${esc(l.title)}」${l.created_by ? `<span class="muted">（${esc(nameOf(l.created_by) || 'スタッフ')}）</span>` : ''}</span><a class="small" href="#/lesson/${l.id}">開く ›</a></div>` })),
    ...meetings.filter((x) => x.status === 'done' && x.summary).map((x) => ({ t: x.scheduled_at.slice(0, 10), s: x.scheduled_at, html: `<div class="ch-auto"><span class="pill mute">ミーティングのまとめ</span><b>${fmtDate(x.scheduled_at)}</b><span class="pre">${esc(x.summary)}</span></div>` })),
    ...roadmap.filter(rmOpen).map((r) => ({ t: r.publish_on, s: r.publish_on, html: `<div class="ch-auto"><span class="pill mute">ドリル公開</span><b>${fmtDate(r.publish_on)}</b><span>${esc(r.theme || '')}${r.drills ? `（${esc(r.drills.title)}）` : ''}</span></div>` })),
  ].sort((a, b) => (a.t === b.t ? (a.s < b.s ? 1 : -1) : a.t < b.t ? 1 : -1));
  return `${ready ? '' : '<div class="notice">電子カルテを使うには、データベースの設定（20261110000000_chart_and_milestones.sql）を実行してください。</div>'}
    <details class="card ch-rules"><summary><b>📋 記録のルール</b><span class="muted small">コーチが変わっても引き継げるように</span></summary>
      <ol>${CHART_RULES.map((r) => `<li>${r}</li>`).join('')}</ol></details>

    <div class="section-title" style="margin-top:0"><h2>次回対応</h2><span class="muted small">${opens.length ? `未対応 ${opens.length}件` : ''}</span></div>
    <div class="card ch-open">${opens.length ? opens.map((e) => `<div class="ch-open-row"><div class="grow"><p class="pre">${esc(e.next_action)}</p>
        <span class="muted small">${fmtDate(e.entry_date)}・${chartKind(e.kind)}・${esc(nameOf(e.created_by) || '—')}</span></div>
        <button type="button" class="btn-sm btn-gold" data-action="chart-done" data-id="${e.id}" data-done="1">済み</button></div>`).join('')
      : '<p class="muted small" style="margin:0">未対応の「次回対応」はありません。</p>'}</div>

    <div class="section-title"><h2>目標</h2>${roadmap.length ? `<a class="btn btn-sm btn-sub" href="#/admin/roadmap/${m.id}">ロードマップを開く</a>` : ''}</div>
    <form class="card form ch-goals" data-form="chart-goals" data-member="${m.id}">
      <label for="chg-goal" style="margin-top:0">ゴール（長期）</label>
      <input id="chg-goal" name="goal" maxlength="100" value="${esc(goal || '')}" placeholder="例：2年で90切り">
      ${ms.length ? ms.map(({ r, i }) => `<fieldset class="ch-ms" data-id="${r.id}"><legend>🚩 ${rmMsLabel(i)}<span class="muted">（期限：${fmtMonth(r.publish_on)}）</span></legend>
          ${'milestone' in r ? `<input name="ms" maxlength="200" value="${esc(r.milestone || '')}" placeholder="例：アドレスが毎回同じ形でできる" aria-label="${rmMsLabel(i)}">` : '<p class="muted small" style="margin:0">データベースの設定（20261110000000_chart_and_milestones.sql）がまだのため編集できません。</p>'}
          ${'milestone_check' in r ? `<label class="ch-ms-sub">何ができれば達成？</label><input name="msc" maxlength="200" value="${esc(r.milestone_check || '')}" placeholder="例：後方の動画で、10球中8球アドレスの前傾が同じ">` : ''}
        </fieldset>`).join('')
        : `<p class="muted small" style="margin:8px 0 0">${roadmap.length ? 'この年のロードマップに、3・6・12か月目の月がありません。' : 'ロードマップを作ると、3・6・12か月目の節目の目標もここで書けます（「ドリル」タブから作成）。'}</p>`}
      <button class="btn-block btn-sub" type="submit">目標を保存する</button>
      <p class="muted small" style="margin:4px 0 0">ここで変えると、会員のロードマップの表示もすぐ変わります。</p>
    </form>

    <form class="card form ch-base" data-form="chart-base" data-member="${m.id}" data-prev-coach="${esc(k.coach_name || '')}">
      <div class="between"><b>指導の基本情報</b><span class="muted small">${k.updated_at ? `${fmtShort(k.updated_at)} 更新` : ''}</span></div>
      <label for="ch-coach">担当コーチ <span class="muted">（初回カウンセリングとロードマップの設定）</span></label><input id="ch-coach" name="coach_name" maxlength="50" value="${esc(k.coach_name || '')}" placeholder="例：林">
      <label for="ch-focus">いま取り組んでいる課題</label><textarea id="ch-focus" name="focus" rows="2" maxlength="500" placeholder="例：アドレスの前傾を安定させる（10月〜）">${esc(k.focus || '')}</textarea>
      <label for="ch-policy">指導方針・申し送り</label><textarea id="ch-policy" name="policy" rows="3" maxlength="1000" placeholder="例：理屈より体で覚えるタイプ。一度に伝えることは1つに絞る。腰痛があるので回数の多い素振りは避ける">${esc(k.policy || '')}</textarea>
      <button class="btn-block btn-sub" type="submit"${ready ? '' : ' disabled'}>基本情報を保存する</button>
      <p class="muted small" style="margin:4px 0 0">その後の添削・ミーティングは、その時間に出勤しているコーチが対応します（担当は固定しません。会員向けの表記は「PGAプロ・コーチのチームで対応」）。担当プロを変えると、「引き継ぎ」の記録が自動で残ります。</p>
    </form>

    <div class="section-title"><h2>指導記録を書く</h2></div>
    ${ready && !more ? '<div class="notice">「前回からの変化」「ドリルを選んだ理由」などの項目を使うには、データベースの設定（20261111000000_chart_drill_details.sql）を実行してください。</div>' : ''}
    <form class="card form ch-new" data-form="chart-entry" data-member="${m.id}" data-more="${more ? '1' : ''}">${chartEntryFields({}, 'ce-new', more)}
      <button class="btn-block btn-gold" type="submit"${ready ? '' : ' disabled'}>記録を残す</button></form>

    <div class="section-title"><h2>指導の流れ</h2><span class="muted small">記録・レッスン送付・ミーティングのまとめ・ドリル公開を日付順に</span></div>
    <div class="ch-feed">${feed.length ? feed.map((f) => f.html).join('') : '<div class="card"><p class="muted small" style="margin:0">まだ記録はありません。</p></div>'}</div>

    <details class="card ch-karte"><summary><b>カウンセリングシート</b><span class="muted small">初回カウンセリングで聞いた内容</span></summary>
      ${staff ? '' : surveyCard(survey)}${karteForm(m.id, karte, more)}</details>`;
}

// カウンセリングシート（会員には見えない）
const KARTE_FIELDS = [
  ['golf_history', 'ゴルフ歴・ラウンド頻度', '例：歴5年。月1〜2回ラウンド', 500],
  ['practice_env', '練習環境・練習頻度', '例：近所の練習場に週1回。自宅でパター練習', 500],
  ['body_notes', 'ケガ・体の状態', '例：腰痛あり。左手首を以前痛めた', 500],
  ['first_swing', '初回のスイングの状態', '例：後方から見て前傾が浅い。トップでクラブがクロス。ドライバーは右に出る球が多い', 500, 'more'],
  ['goals', '目標（具体的に・いつまでに）', '例：来年の春までに90切り。社内コンペで優勝したい', 500],
  ['issues', '悩み・課題', '例：ドライバーのスライス。アプローチのざっくり', 500],
  ['contact_pref', '連絡方法・連絡しやすい時間帯', '例：LINE。平日20時以降', 300],
  ['notes', 'その他', '例：3月は仕事の繁忙期で練習量が落ちる', 2000],
];
// 会員詳細：かんたんアンケートの回答（スタッフだけが見る）
function surveyCard(sv) {
  if (sv === undefined) return '';
  if (!sv) return '<div class="card survey-ans"><b>かんたんアンケート</b><p class="muted small" style="margin:4px 0 0">まだ回答していません。</p></div>';
  let age = '';
  if (sv.birth_date) { const t = today(); const b = sv.birth_date; age = `（${Number(t.slice(0, 4)) - Number(b.slice(0, 4)) - (t.slice(5) < b.slice(5) ? 1 : 0)}歳）`; }
  const rows = [
    ['何で知ったか', [optLabel('referral', sv.referral), sv.referral === 'bunbu' ? (sv._parts || []).find((x) => x.id === sv.referral_partner_id)?.name || '演者は覚えていない' : '', sv.referral_note].filter(Boolean).join('・')],
    ['生年月日', sv.birth_date ? `${fmtDate(sv.birth_date)}${age}` : optLabel('age_band', sv.age_band)],
    ['ゴルフ歴', optLabel('golf_years', sv.golf_years)],
    ['今のスコア', optLabel('score_band', sv.score_band)],
    ['お住まい', sv.prefecture],
    ['店舗', optLabel('store_use', sv.store_use)],
  ];
  return `<div class="card survey-ans">
    <div class="between"><b>かんたんアンケート</b><span class="muted small">回答 ${fmtDate(sv.updated_at || sv.created_at)}</span></div>
    <dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v ? esc(v) : '<span class="muted">—</span>'}</dd></div>`).join('')}</dl>
    ${sv._rec === undefined ? '' : `<div class="ref-rec"><span class="muted small">紹介の記録（契約のときの回答）</span>
      <div class="between"><span>${sv._rec ? `${esc([optLabel('referral', sv._rec.referral), sv._rec.referral === 'bunbu' ? sv._rec.partner_name || '演者は覚えていない' : ''].filter(Boolean).join('・'))}<span class="muted small">（${fmtDate(sv._rec.recorded_at)}${sv._rec.updated_at ? '・スタッフが修正' : ''}）</span>` : '<span class="muted">まだありません（契約中に答えると記録されます）</span>'}</span>
      <button type="button" class="btn-sm btn-sub" data-action="ref-edit" data-member="${sv.member_id}">直す</button></div></div>`}
  </div>`;
}
function karteForm(memberId, k, more = false) {
  k = k || {};
  const fields = KARTE_FIELDS.filter((x) => more || x[4] !== 'more');
  const filled = KARTE_FIELDS.some(([n]) => k[n]);
  return `<form class="card form karte" data-form="karte" data-member="${memberId}">
    <div class="between"><b>カウンセリングシート</b><span class="muted small">会員には見えません${k.updated_at ? `・${fmtShort(k.updated_at)} 更新` : ''}</span></div>
    ${filled ? '' : '<p class="muted small" style="margin:4px 0 0">初回カウンセリングで聞いた内容を残しておくと、ミーティングの準備メモにも表示されます。</p>'}
    ${fields.map(([n, label, ph, max]) => `<label for="k_${n}">${label}</label><textarea id="k_${n}" name="${n}" rows="2" maxlength="${max}" placeholder="${ph}">${esc(k[n] || '')}</textarea>`).join('')}
    <button class="btn-block" type="submit">シートを保存する</button>
  </form>`;
}

// ミーティングの準備メモ：前回のミーティングから今日までの動きを1画面にまとめる
// ---------- ミーティングの事前アンケート（会員）----------
const PRE_QS = [
  ['pre_done', '今月できたこと・よくなったこと', '例：ドリルを週3回続けられた。7番アイアンの当たりが安定してきた'],
  ['pre_trouble', '困っていること・うまくいかないこと', '例：ドライバーが右に出る。練習場ではいいのにコースで崩れる'],
  ['pre_ask', 'ミーティングで聞きたいこと（1〜2個）', '例：右に出る原因と、家でできる練習を知りたい'],
];
// 会員：これまでのミーティングのまとめ（終わったミーティングのうち、まとめが書かれたもの。新しい順）
// ホームの「前回のミーティングのまとめ」と同じ meetings.summary を読む。スタッフ用のメモ（prep_memo）は読まない
async function viewMeetingHistory() {
  const p = state.profile;
  const q = (cols) => sb.from('meetings').select(cols).eq('member_id', p.id).eq('status', 'done').neq('summary', '')
    .order('scheduled_at', { ascending: false }).limit(60).then((r) => (r.error ? null : r.data || []), () => null);
  const list = (await q('id, scheduled_at, duration_min, summary, staff_id')) ?? (await q('id, scheduled_at, duration_min, summary')) ?? [];
  // 担当コーチの名前（会員が読める場合だけ表示する）
  const ids = [...new Set(list.map((m) => m.staff_id).filter(Boolean))];
  const names = ids.length ? await sb.from('profiles').select('id, name').in('id', ids).then((r) => new Map((r.data || []).map((x) => [x.id, x.name])), () => new Map()) : new Map();
  const day = (iso) => { const d = new Date(iso); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${WEEK[d.getDay()]}）`; };
  const hm = (iso) => { const d = new Date(iso); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const short = (iso) => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()}`; };
  const body = list.length ? `
    <p class="page-lead">これまでのオンラインミーティングで、コーチがまとめた内容です。新しい順に並んでいます。</p>
    ${list.length > 1 ? `<div class="mh-tabs" role="tablist" aria-label="ミーティングの日付">${list.map((m, i) => `<button type="button" role="tab" class="mh-tab${i === 0 ? ' on' : ''}" aria-selected="${i === 0}" data-action="mh-go" data-i="${i}">${short(m.scheduled_at)}${i === 0 ? '<small>最新</small>' : ''}</button>`).join('')}</div>` : ''}
    ${list.map((m, i) => `<article class="card mh-panel" data-i="${i}"${i === 0 ? '' : ' hidden'}>
      <div class="mh-head"><span class="pill ok">完了</span><span class="muted small">${i + 1} / ${list.length}</span></div>
      <h2 class="mh-date">${day(m.scheduled_at)}<small>${hm(m.scheduled_at)}〜${hhmm(new Date(m.scheduled_at).getTime() + (m.duration_min || MEET_MIN) * 60000)}（${m.duration_min || MEET_MIN}分）</small></h2>
      ${names.get(m.staff_id) ? `<p class="small mh-coach">担当：${esc(names.get(m.staff_id))}</p>` : ''}
      <div class="mh-sum"><b>ミーティングのまとめ</b><p class="pre">${esc(m.summary)}</p></div>
      ${list.length > 1 ? `<div class="mh-pager">
        <button type="button" class="btn btn-sm btn-sub" data-action="mh-go" data-i="${i - 1}"${i === 0 ? ' disabled' : ''}>‹ 新しいミーティング</button>
        <button type="button" class="btn btn-sm btn-sub" data-action="mh-go" data-i="${i + 1}"${i === list.length - 1 ? ' disabled' : ''}>前のミーティング ›</button></div>` : ''}
    </article>`).join('')}`
    : emptyBox('🗓', 'まだミーティングのまとめはありません。<br>オンラインミーティングが終わると、コーチのまとめがここに届きます。');
  return header('ミーティングのまとめ', 'home') + `<div class="content">${body}
    <div class="card mh-book"><b>次のミーティングを予約する</b>${bookBtn()}</div>
  </div>` + memberNav('menu');
}

async function viewMeetingPre(id) {
  const p = state.profile;
  const mt = await sb.from('meetings').select('id, scheduled_at, status, pre_done, pre_trouble, pre_ask, pre_at').eq('id', id).eq('member_id', p.id).maybeSingle().then((r) => (r.error ? null : r.data), () => null);
  if (!mt || !('pre_at' in mt)) return header('事前アンケート', 'home') + '<div class="content"><div class="empty">このアンケートは開けません</div></div>' + memberNav('home');
  if (mt.status !== 'scheduled') return header('事前アンケート', 'home') + '<div class="content"><div class="empty">このミーティングは終わっています</div></div>' + memberNav('home');
  return header('ミーティングの事前アンケート', 'home') + `<div class="content">
    <div class="card"><b>${meetRange(mt)} のオンラインミーティング</b>
      <p class="small" style="margin:6px 0 0">ミーティングの前日までにお答えください。コーチが事前に読んで準備するので、当日は短い時間でも、あなたに合ったアドバイスができます。</p></div>
    <form class="form card" data-form="meeting-pre" data-id="${mt.id}">
      ${PRE_QS.map(([n, label, ph]) => `<label for="${n}">${label}</label><textarea id="${n}" name="${n}" rows="3" maxlength="600" placeholder="${ph}">${esc(mt[n] || '')}</textarea>`).join('')}
      <p class="small pre-video">📹 最新のスイング動画もお送りいただくと、ミーティングで動画を見ながらお話しできます。<a href="#/submit">動画を送る ›</a></p>
      <button class="btn-block" type="submit">${mt.pre_at ? '直して送る' : '送る'}</button>
    </form>
  </div>` + memberNav('home');
}

// ---------- ミーティングモード（スタッフ：準備と記録を1つの画面で）----------
// 会員へのまとめを、記録の欄から自動で作る
function mtgSummary(f) {
  const v = (n) => (f[n]?.value || '').trim();
  const parts = [];
  if (v('issues')) parts.push(`【今日のポイント】\n${v('issues')}`);
  if (v('changes')) parts.push(`【よくなった点】\n${v('changes')}`);
  if (v('drills')) parts.push(`【次の練習】\n${v('drills')}`);
  if (v('next_action') && v('next_action') !== 'なし') parts.push(`【次回までに】\n${v('next_action')}`);
  return parts.join('\n\n');
}
const preText = (mt) => (mt.pre_at ? PRE_QS.filter(([n]) => mt[n]).map(([n, label]) => `${label.split('・')[0].replace('（1〜2個）', '')}：${mt[n]}`).join('\n') : '');
async function viewMeetingPrep(id) {
  const mt = await must(sb.from('meetings').select('*').eq('id', id).maybeSingle());
  if (!mt) return header('ミーティングの準備メモ', 'admin/meetings') + '<div class="content"><div class="empty">ミーティングが見つかりません</div></div>' + adminNav('admin/meetings');
  const mid = mt.member_id;
  const [m, prevList, karte, notes, rounds, roadmap, tasks] = await Promise.all([
    must(sb.from('profiles').select('id, name, plan, goal, theme, best_score, avg_score, created_at').eq('id', mid).maybeSingle()),
    must(sb.from('meetings').select('scheduled_at, summary').eq('member_id', mid).eq('status', 'done').lt('scheduled_at', mt.scheduled_at).order('scheduled_at', { ascending: false }).limit(1)),
    must(sb.from('member_karte').select('*').eq('member_id', mid).maybeSingle()),
    must(sb.from('staff_notes').select('body, pinned, created_at').eq('member_id', mid).order('pinned', { ascending: false }).order('created_at', { ascending: false }).limit(30)),
    must(sb.from('rounds').select('id, member_id, played_on, created_at, score, holes, course_name').eq('member_id', mid).order('played_on', { ascending: false })),
    must(sb.from('roadmap_items').select('id, publish_on, theme, hidden, drills(title)').eq('member_id', mid).order('publish_on')),
    must(sb.from('tasks').select('title, detail, done').eq('member_id', mid).order('sort_order')),
  ]);
  const allDrills = await sb.from('drills').select('id, title').order('title').then((r) => r.data || [], () => []);
  const prev = prevList[0];
  const since = prev ? prev.scheduled_at : isoDaysFrom(-30);
  const sinceYmd = new Date(since).toLocaleDateString('sv-SE');
  const [subs, lessons, practice, refs, subTotal] = await Promise.all([
    must(sb.from('submissions').select('created_at, club, angle, status').eq('member_id', mid).gte('created_at', since).order('created_at')),
    must(sb.from('lessons').select('id, title, created_at, read_at').eq('member_id', mid).gte('created_at', since).order('created_at')),
    must(sb.from('roadmap_practice').select('practiced_on').eq('member_id', mid).gte('practiced_on', sinceYmd)),
    must(sb.from('roadmap_reflections').select('body, updated_at').eq('member_id', mid).gte('updated_at', since).order('updated_at', { ascending: false })),
    sb.from('submissions').select('id', { count: 'exact', head: true }).eq('member_id', mid).then((r) => (r.error ? 1 : r.count || 0), () => 1),
  ]);
  const days = Math.max(1, daysAgo(since));
  const practiceDays = new Set(practice.map((x) => x.practiced_on)).size;
  const periodRounds = rounds.filter((r) => r.played_on >= sinceYmd);
  const st = scoreStats(rounds, m || {});
  const cele = findCelebrations(rounds, [m || { id: mid }], new Set(), days);
  const unread = lessons.filter((l) => !l.read_at);
  const nowItem = roadmap.filter((r) => !r.hidden && r.publish_on <= today()).at(-1);
  const nextItem = roadmap.find((r) => r.publish_on > today());
  const tDone = tasks.filter((t) => t.done).length;
  const periodNotes = notes.filter((n) => n.pinned || n.created_at >= since);

  // 電子カルテの未対応の「次回対応」（設定前は空）
  const chOpen = chartOpenNext(await sb.from('chart_entries').select('entry_date, kind, next_action, next_done').eq('member_id', mid)
    .order('entry_date', { ascending: false }).limit(50).then((r) => (r.error ? [] : r.data || []), () => []));

  // 話すことのヒント（データから自動で作る）
  const hints = [];
  // 初回の決まり（原則、動画が先）：動画がないまま初回になったら、進め方を切り替える
  if (!subTotal) hints.push(['warn', 'まだ動画が1本も届いていません。この回は「目標の確認と撮影のサポート」として進める：①悩みと目標を聞く ②撮り方（後方・正面、スマホの置き方）を画面で一緒に確認する ③「いつ・どこで」1本目を撮るかを決めて約束する']);
  chOpen.forEach((e) => hints.push(['warn', `カルテの次回対応（${fmtMD(e.entry_date)}・${chartKind(e.kind)}）：${e.next_action}`]));
  if (karte?.focus) hints.push(['', `いま取り組んでいる課題：${karte.focus}`]);
  if (karte?.policy) hints.push(['', `指導方針・申し送り：${karte.policy}`]);
  if (cele.length) hints.push(['good', `お祝い：${cele.map((c) => `${fmtMD(c.r.played_on)} ${c.r.score}（${c.tags.map((t) => t[1]).join('・')}）`).join('、')}`]);
  if (karte?.body_notes) hints.push(['warn', `体の状態を確認：${karte.body_notes}`]);
  if (unread.length) hints.push(['warn', `まだ見ていないレッスンが${unread.length}件：${unread.map((l) => `「${l.title}」`).join('')}`]);
  if (!practiceDays) hints.push(['warn', 'この期間、練習の記録がありません。練習できているか聞いてみる']);
  else if (practiceDays / days * 7 < 1) hints.push(['', `練習の記録は${days}日間で${practiceDays}日。続けやすい練習方法を一緒に考える`]);
  if (subTotal && !subs.length) hints.push(['', 'この期間、動画の提出がありません。次の提出を促す']);
  if (tasks.length) hints.push([tDone < tasks.length ? '' : 'good', `今月の課題：${tasks.length}件中 ${tDone}件 完了`]);
  if (nextItem) hints.push([nextItem.drills ? '' : 'warn', nextItem.drills ? `次のドリル（${fmtMD(nextItem.publish_on)} 公開）「${nextItem.drills.title}」を予告する` : `次のドリル（${fmtMD(nextItem.publish_on)} 公開予定）がまだ未定です`]);
  if (karte?.goals || m?.goal) hints.push(['', `目標「${karte?.goals || m.goal}」に対する進み具合を確認する`]);
  if (prev?.summary) hints.push(['', '前回のまとめの内容ができているか確認する']);

  const stat = (label, val, sub = '') => `<div class="prep-stat"><span>${label}</span><b>${val}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  // ミーティングモード（事前アンケート・記録）は 20261116000000_meeting_mode.sql を実行すると使える
  const modeOn = 'pre_at' in mt;
  const recDrills = await (lessons.length ? sb.from('lesson_drills').select('drills(title)').in('lesson_id', lessons.map((l) => l.id)).then((r) => (r.data || []).map((x) => x.drills?.title).filter(Boolean), () => []) : []);
  const drillCands = [...new Set([nowItem?.drills?.title, nextItem?.drills?.title, ...recDrills].filter(Boolean))];
  const done = mt.status !== 'scheduled';
  // 準備メモ（スタッフだけの meeting_prep。まだない環境では、これまでの meetings.prep_memo を使う）
  const prep = await sb.from('meeting_prep').select('memo').eq('meeting_id', mt.id).maybeSingle().then((r) => (r.error ? null : { memo: r.data?.memo || '' }), () => null);
  const prepLegacy = !prep && 'prep_memo' in mt;
  const prepMemo = prep ? prep.memo : prepLegacy ? mt.prep_memo || '' : '';
  // 記録ずみのミーティングは、前に保存した記録（カルテ）を入れておく。保存し直すと、同じ記録を書き換える（二重にならない）
  const entry = done && mt.chart_entry_id ? await sb.from('chart_entries').select('*').eq('id', mt.chart_entry_id).maybeSingle().then((r) => (r.error ? null : r.data), () => null) : null;
  const [entryContent, entryAi] = splitZoom(entry?.content || '');
  const ev = (n) => esc(entry?.[n] || '');
  const contentMax = 'chart_entry_id' in mt ? CHART_CONTENT_MAX : CHART_CONTENT_MAX_OLD;
  const recordForm = `<section class="card mtg-rec"><div class="between"><b>📝 ミーティングの記録</b><span class="muted small">ミーティング中は単語だけでOK。終わってから整えて保存</span></div>
      <form class="form" data-form="mtg-record" data-id="${mt.id}" data-member="${mid}" data-day="${esc(new Date(new Date(mt.scheduled_at).getTime() + 9 * 3600000).toISOString().slice(0, 10))}">
        <div class="seg-radio">${[['done', '完了'], ['no_show', '欠席'], ['canceled', 'キャンセル']].map(([k, l]) => `<label><input type="radio" name="mstatus" value="${k}"${(done ? mt.status : 'done') === k ? ' checked' : ''}><span>${l}</span></label>`).join('')}</div>
        <div class="mtg-ai"><b>Zoomの要約</b> <span class="muted small">（任意・会員には見えません）</span>
          <p class="muted small" style="margin:2px 0 6px">ミーティングのあとに届く Zoom の要約を貼り付けて、そのまま直せます。保存するとカルテに残ります。「まとめの下書きにする」で、会員へのまとめの欄に入れて直すこともできます。</p>
          <textarea name="ai" rows="6" maxlength="${contentMax - 2000 - ZOOM_MARK.length}" placeholder="Zoomの要約をここに貼り付け（貼り付けたあと、自由に直せます）">${esc(entryAi)}</textarea>
          <div class="mtg-ai-btns"><button type="button" class="btn btn-sm btn-sub" data-action="mtg-ai-sum">↓ 会員へのまとめの下書きにする</button><span class="muted small">${(contentMax - 2000 - ZOOM_MARK.length).toLocaleString()}文字まで</span></div></div>
        ${entry ? `<p class="notice small mtg-resave">このミーティングの記録は保存ずみです（${fmtShort(entry.updated_at || entry.created_at)}）。直して保存すると、カルテの同じ記録を書き換えます。</p>` : ''}
        <label>① 前回の課題・事前アンケートの確認</label><textarea name="content" rows="3" maxlength="2000">${esc(done ? entryContent : preText(mt))}</textarea>
        <label>② よくなった点</label><textarea name="changes" rows="2" maxlength="1000" placeholder="例：トップで右ひじが浮かなくなった">${ev('changes')}</textarea>
        <label>③ 今日のアドバイス <span class="muted">（課題は1つに絞る）</span></label><textarea name="issues" rows="2" maxlength="1000" placeholder="例：切り返しで上体が先に回るので、下半身から動かす">${ev('issues')}</textarea>
        <label>④ 次の練習（ドリル）</label>
        ${drillCands.length ? `<div class="mtg-chips">${drillCands.map((t) => `<button type="button" class="btn btn-sm btn-sub" data-action="mtg-drill" data-title="${esc(t)}">＋ ${esc(t)}</button>`).join('')}</div>` : ''}
        ${allDrills.length ? `<select data-action="mtg-drill-pick" aria-label="ドリル集から選ぶ"><option value="">ドリル集から選ぶ…</option>${allDrills.map((d) => `<option>${esc(d.title)}</option>`).join('')}</select>` : ''}
        <textarea name="drills" rows="2" maxlength="1000" placeholder="例：トップで止める素振り 10回×毎日">${ev('drills')}</textarea>
        <label>⑤ 次回までに・次回確認すること <span class="muted">（会員にも伝わる書き方で）</span></label><textarea name="next_action" rows="2" maxlength="1000" placeholder="例：次の動画で、切り返しで下半身から動けているか確認します">${entry && entry.next_action !== 'なし' ? ev('next_action') : ''}</textarea>
        <label>スタッフだけのメモ <span class="muted">（会員には見えません・任意）</span></label><textarea name="memo" rows="2" maxlength="1000" placeholder="例：腰に少し違和感あり。次回も確認">${ev('pending')}</textarea>
        <div class="between"><label style="margin:0">会員へのまとめ <span class="muted">（①〜⑤から自動で作ります。直してもOK）</span></label><button type="button" class="link inline" data-action="mtg-resum">作り直す</button></div>
        <textarea name="summary" rows="6" maxlength="2000" data-auto="${mt.summary ? '0' : '1'}">${esc(mt.summary || '')}</textarea>
        <label class="chk-line"><input type="checkbox" name="notify"${done ? '' : ' checked'}> コンシェルジュサポートで「まとめを載せました」と知らせる${done ? ' <span class="muted small">（保存し直すときは、もう一度送らないよう外しています）</span>' : ''}</label>
        <button class="btn-block" type="submit">記録を保存する</button>
      </form></section>`;
  const preCard = modeOn ? `<section class="card mtg-pre"><div class="between"><b>📋 事前アンケート</b>${mt.pre_at ? `<span class="pill ok">回答 ${fmtShort(mt.pre_at)}</span>` : '<span class="pill warn">まだ回答がありません</span>'}</div>
      ${mt.pre_at ? PRE_QS.map(([n, label]) => (mt[n] ? `<div class="karte-row"><span>${label}</span><p class="pre">${esc(mt[n])}</p></div>` : '')).join('')
    : `<p class="small" style="margin:6px 0">${mt.pre_reminded_at ? `${fmtShort(mt.pre_reminded_at)} にお願いを送りました。` : '前日の10時に、コンシェルジュサポートで自動でお願いが届きます（24時間を切ってから登録したミーティングは、1時間以内に届きます）。'}</p>
        ${done ? '' : '<button type="button" class="btn btn-sm btn-sub" data-action="mtg-pre-ask" data-id="' + mt.id + '" data-member="' + mid + '">今すぐお願いを送る</button>'}`}</section>
    <section class="card"><b>🗒 話すこと（準備メモ・3つまで）</b>
      <form class="form" data-form="mtg-prep" data-id="${mt.id}"${prepLegacy ? ' data-legacy="1"' : ''}><textarea name="prep_memo" rows="3" maxlength="1000" placeholder="1. 右に出る原因（切り返し）&#10;2. 前回のドリルの確認&#10;3. 次のドリルの予告">${esc(prepMemo)}</textarea>
        <button type="submit" class="btn btn-sm">メモを保存</button></form></section>` : '';
  return header('ミーティングモード', 'admin/meetings') + `<div class="content wide">
    <div class="card prep-head">
      <div class="grow"><div class="muted small">${meetRange(mt)}・${mt.duration_min}分（終わりの時刻を守ってください） ${meetingPill(mt)}</div>
        <h2>${memberLink(mid, m?.name)} さん</h2>
        ${'staff_id' in mt ? `<div class="small">対応：<b>${mt.staff_id ? esc(staffName(await staffList(), mt.staff_id)) : '未定'}</b></div>` : ''}
        <div class="muted small">${esc(planLabel(m?.plan))}${prev ? `・前回のミーティング ${fmtShort(prev.scheduled_at)}（${days}日前）` : '・前回のミーティングの記録なし（直近30日を表示）'}</div></div>
      <div class="prep-actions">
        ${mt.join_url ? `<a class="btn btn-sm btn-gold" href="${esc(mt.join_url)}" target="_blank" rel="noopener">▶ Zoomを開く</a>` : ''}
        ${'join_url' in mt ? `<button type="button" class="btn btn-sm btn-sub" data-action="meeting-move" data-id="${mt.id}" data-at="${mt.scheduled_at}" data-min="${mt.duration_min}" data-staff="${esc(mt.staff_id || '')}">${mt.join_url ? '🔗 ' : ''}日時・リンク</button>` : ''}
        ${modeOn ? '' : `<button type="button" class="btn btn-sm" data-action="meeting-done" data-id="${mt.id}">${mt.status === 'scheduled' ? '結果を入力' : 'まとめを編集'}</button>`}
        <button type="button" class="btn btn-sm btn-sub" data-action="print">印刷</button>
      </div>
    </div>
    <div class="cols"><div class="col-main">
      <section class="card"><b>話すことのヒント</b>
        ${hints.length ? `<ul class="prep-hints">${hints.map(([k, t]) => `<li class="${k}">${esc(t)}</li>`).join('')}</ul>` : '<p class="muted small">特にありません</p>'}</section>
      ${preCard}
      ${modeOn ? recordForm : ''}

      <div class="section-title"><h2>この期間の動き</h2><span class="muted small">${fmtDate(sinceYmd)} 〜 今日（${days}日間）</span></div>
      <div class="prep-stats">
        ${stat('動画の提出', `${subs.length}<small>本</small>`, subs.filter((x) => x.status === 'pending').length ? `確認待ち ${subs.filter((x) => x.status === 'pending').length}本` : '')}
        ${stat('送ったレッスン', `${lessons.length}<small>件</small>`, unread.length ? `未読 ${unread.length}件` : lessons.length ? 'すべて既読' : '')}
        ${stat('練習した日', `${practiceDays}<small>日</small>`, days >= 7 ? `週あたり ${Math.round(practiceDays / days * 7 * 10) / 10}日` : `${days}日間で`)}
        ${stat('ラウンド', `${periodRounds.length}<small>回</small>`, periodRounds.length ? `ベスト ${Math.min(...periodRounds.map((r) => r.score))}` : '')}
      </div>

      <section class="card"><div class="between"><b>スコア</b><span class="muted small">全体：ベスト ${esc(st.best ?? '—')}・平均 ${esc(st.avg ?? '—')}</span></div>
        ${periodRounds.length ? periodRounds.map((r) => { const c = cele.find((x) => x.r.id === r.id); return `<div class="list-item small"><span>${fmtDate(r.played_on)}　${esc(r.course_name)}${r.holes === 9 ? '（9H）' : ''}${c ? c.tags.map(([k, t]) => ` <span class="cele ${k}">${esc(t)}</span>`).join('') : ''}</span><b>${r.score}</b></div>`; }).join('') : '<p class="muted small" style="margin:6px 0 0">この期間のラウンド記録はありません</p>'}</section>

      <section class="card"><b>ドリル・課題</b>
        <div class="list-item small"><span>今のドリル</span><b>${nowItem ? `${esc(nowItem.drills?.title || nowItem.theme || '未定')}` : '—'}</b></div>
        <div class="list-item small"><span>次のドリル</span><b>${nextItem ? `${fmtMD(nextItem.publish_on)} ${esc(nextItem.drills?.title || nextItem.theme || '未定')}` : '—'}</b></div>
        ${tasks.map((t) => `<div class="list-item small"><span>${t.done ? '✅' : '⬜️'} ${esc(t.title)} <span class="muted">${esc(t.detail)}</span></span></div>`).join('')}
        ${refs.length ? `<p class="small" style="margin:10px 0 4px"><b>会員のふり返り</b></p>${refs.map((x) => `<p class="pre small prep-quote">${esc(x.body)}<span class="muted">（${fmtDate(x.updated_at)}）</span></p>`).join('')}` : ''}
      </section>

      <section class="card"><b>この期間の動画とレッスン</b>
        ${[...subs.map((x) => ({ t: x.created_at, h: `▶ 動画（${esc(x.club)} / ${esc(x.angle)}）${x.status === 'pending' ? ' <span class="pill warn">確認待ち</span>' : ''}` })),
          ...lessons.map((x) => ({ t: x.created_at, h: `✎ レッスン「${esc(x.title)}」${x.read_at ? ' <span class="pill ok">既読</span>' : ' <span class="pill mute">未読</span>'}` }))]
          .sort((a, b) => (a.t < b.t ? -1 : 1)).map((f) => `<div class="list-item small"><span>${f.h}</span><span class="muted">${fmtDate(f.t)}</span></div>`).join('') || '<p class="muted small" style="margin:6px 0 0">ありません</p>'}
      </section>
    </div><div class="col-side">
      <div class="section-title" style="margin-top:0"><h2>前回のミーティングのまとめ</h2></div>
      <div class="card">${prev?.summary ? `<p class="pre" style="margin:0">${esc(prev.summary)}</p>` : '<p class="muted small" style="margin:0">記録がありません</p>'}</div>

      <div class="section-title"><h2>カウンセリングシート</h2><a class="muted small" href="#/admin/member/${mid}/karte">編集 ›</a></div>
      <div class="card">${KARTE_FIELDS.filter(([n]) => karte?.[n]).map(([n, label]) => `<div class="karte-row"><span>${label}</span><p class="pre">${esc(karte[n])}</p></div>`).join('') || '<p class="muted small" style="margin:0">まだ記入されていません</p>'}</div>

      <div class="section-title"><h2>担当者メモ</h2><span class="muted small">固定＋この期間</span></div>
      <div class="card">${periodNotes.map((n) => `<div class="note${n.pinned ? ' pinned' : ''}"><p class="pre">${esc(n.body)}</p><span class="muted small">${n.pinned ? '📌 ' : ''}${fmtShort(n.created_at)}</span></div>`).join('') || '<p class="muted small" style="margin:0">ありません</p>'}</div>
    </div></div>
  </div>` + adminNav('admin/meetings');
}

// レッスン文のテンプレート
const TPL_FIELDS = { point: '今回の診断（ポイント）', feedback: 'フィードバック', practice: '次回までの練習' };
let lessonTemplates = [];
const tplPicker = (field) => {
  const items = lessonTemplates.filter((t) => t.field === field);
  return `<div class="tpl-bar" data-tpl-bar="${field}">
    ${items.length ? `<select data-tpl-for="${field}" aria-label="${TPL_FIELDS[field]}のテンプレートから挿入"><option value="">テンプレートから挿入…</option>${items.map((t) => `<option value="${t.id}">${esc(t.title)}</option>`).join('')}</select>` : ''}
    <button type="button" class="link" data-action="tpl-save" data-field="${field}">この欄の文をテンプレートに保存</button></div>`;
};
// 設定：プランごとの毎月の回数（動画・ミーティング）
async function viewQuotaSettings() {
  const rows = await sb.from('plan_quotas').select('plan, video, meeting').then((r) => (r.error ? null : r.data), () => null);
  if (!rows) return header('プランの回数', 'admin/dashboard') + '<div class="content"><div class="notice">データベースの設定（20261018000000_credits.sql）がまだのため表示できません。</div></div>' + adminNav('');
  const q = Object.fromEntries(rows.map((x) => [x.plan, x]));
  const plans = PLANS.filter((pl) => pl.credits);
  return header('プランの回数', 'admin/dashboard') + `<div class="content">
    <p class="page-lead">プランごとに、毎月1日に付与する動画（添削）とミーティングの回数を決めます。保存すると、次に付与するとき（毎月1日）からこの回数になります。すでに付与した回数は変わりません。</p>
    <form class="card form quota-form" data-form="quotas">
      <div class="quota-head"><span>プラン</span><span>動画</span><span>ミーティング</span></div>
      ${plans.map((pl) => { const v = q[pl.id] || { video: pl.credits.video, meeting: pl.credits.meeting }; return `<div class="quota-row" data-plan="${pl.id}">
          <div><b>${esc(pl.name)}</b>${pl.hidden ? '<small class="muted">お客様には非表示</small>' : ''}${q[pl.id] ? '' : '<small class="warn-text">まだ保存されていません</small>'}</div>
          <label><input type="number" name="v_${pl.id}" min="0" max="20" value="${v.video}" required aria-label="${esc(pl.name)}の動画の回数"><span>回</span></label>
          <label><input type="number" name="m_${pl.id}" min="0" max="10" value="${v.meeting}" required aria-label="${esc(pl.name)}のミーティングの回数"><span>回</span></label>
        </div>`; }).join('')}
      <button class="btn-block btn-gold" type="submit">保存する</button>
    </form>
    <p class="muted small">プランの名前や説明文、料金の表示はアプリの設定ファイル（app/config.js）で決まっています。変えたいときはご相談ください。</p>
  </div>` + adminNav('');
}

// ---------- 画面：hacomono 連携（スタッフ） ----------
// hacomono の契約を見て、会員のプランと利用できる期限を自動で合わせる（サーバーの hacomono-sync・hacomono-webhook）
let hacoMembers = [];
const HACO_STATUS = { active: ['契約中', 'ok'], ended: ['契約終了', 'mute'], none: ['オンラインの契約なし', 'mute'], error: ['要確認', 'warn'], linked: ['結びつき済み', ''] };
const HACO_APP_PLANS = () => PLANS.filter((pl) => !pl.hidden || pl.id === 'KIWAMI').filter((pl) => pl.id !== 'SUBSCRIPTION');
const planMonths = (id) => ({ YOUCAN6: 6, YOUCAN9: 9, YOUCAN: 12 }[id] || null);
async function viewHacomono() {
  const tables = await sb.from('hacomono_plan_map').select('hacomono_plan_id, hacomono_plan_name, app_plan, months').then((r) => r, () => ({ error: true }));
  if (tables.error) return header('hacomono 連携', 'admin/dashboard') + '<div class="content"><div class="notice">データベースの設定（20261128000000_hacomono_link.sql）がまだのため表示できません。</div></div>' + adminNav('');
  const map = tables.data || [];
  // hacomono から戻ってきたとき（#/admin/hacomono?hacomono=connected など）の結果を知らせて、アドレスから消す
  const back = new URLSearchParams(location.hash.split('?')[1] || '');
  if (back.get('hacomono')) {
    history.replaceState(null, '', location.pathname + location.search + '#/admin/hacomono');
    setTimeout(() => toast(back.get('hacomono') === 'connected' ? 'hacomono とつながりました' : `つなげませんでした：${back.get('msg') || ''}`, back.get('hacomono') !== 'connected'), 300);
  }
  const [status, oauth, links, events, profiles] = await Promise.all([
    callFunction('hacomono-sync', { mode: 'status' }).catch((e) => ({ error: e.message })),
    callFunction('hacomono-oauth', { action: 'status' }).catch((e) => ({ error: e.message })),
    sb.from('hacomono_links').select('member_id, hacomono_member_id, linked_by, synced_at, status, detail').then((r) => r.data || [], () => []),
    sb.from('hacomono_events').select('id, type, received_at, result').order('received_at', { ascending: false }).limit(15).then((r) => r.data || [], () => []),
    fetchAll(() => sb.from('profiles').select('id, name, email, plan, access_until, subscription_status, role').neq('role', 'admin')).then((r) => r.data || [], () => []),
  ]);
  hacoMembers = profiles;
  const byId = new Map(profiles.map((m) => [m.id, m]));
  const cfg = status?.configured || {};
  const ready = cfg.brand && cfg.token;
  const step = (done, text) => `<li class="${done ? 'done' : ''}"><span>${done ? '✓' : '・'}</span>${text}</li>`;
  const plans = state.hacoPlans;
  const mapBy = new Map(map.map((r) => [Number(r.hacomono_plan_id), r]));
  const planRows = (plans || map.map((r) => ({ id: r.hacomono_plan_id, name: r.hacomono_plan_name }))).map((hp) => {
    const cur = mapBy.get(Number(hp.id))?.app_plan || '';
    return `<tr><td>${esc(hp.name || '')}<br><small class="muted">ID ${esc(hp.id)}${hp.code ? `・${esc(hp.code)}` : ''}</small></td>
      <td><select name="map_${esc(hp.id)}" data-name="${esc(hp.name || '')}"><option value="">（オンラインのプランではない）</option>${HACO_APP_PLANS().map((pl) => `<option value="${pl.id}"${cur === pl.id ? ' selected' : ''}>${esc(pl.name)}</option>`).join('')}</select></td></tr>`;
  }).join('');
  const issues = links.filter((l) => l.status === 'error');
  const linkedIds = new Set(links.map((l) => l.member_id));
  const unlinked = profiles.filter((m) => !linkedIds.has(m.id));
  const linkRow = (l) => { const m = byId.get(l.member_id); const st = HACO_STATUS[l.status] || [l.status, '']; return `<tr>
      <td>${m ? `<a href="#/admin/member/${l.member_id}">${esc(m.name || m.email || '')}</a>` : '（削除済み）'}<br><small class="muted">hacomono ID ${esc(l.hacomono_member_id)}${l.linked_by === 'staff' ? '・手動' : ''}</small></td>
      <td><span class="pill ${st[1]}">${st[0]}</span><br><small>${esc(l.detail || '')}</small></td>
      <td class="small">${l.synced_at ? esc(fmtShort(l.synced_at)) : '—'}<br><button type="button" class="btn btn-sm btn-sub" data-action="haco-sync-one" data-id="${l.member_id}">今すぐ確認</button></td></tr>`; };
  return header('hacomono 連携', 'admin/dashboard') + `<div class="content">
    <p class="page-lead">hacomono の契約を見て、会員のプランと利用できる期限を自動で合わせます。契約が続いている間は期限が延び、解約・退会すると止まります。アプリの会員と hacomono の会員は、同じメールアドレスで自動で結びつきます。</p>
    <section class="card haco-connect"><h2>hacomono との接続</h2>
      ${oauth?.error ? `<p class="small warn-text">サーバーの処理（hacomono-oauth）にまだつながりません：${esc(oauth.error)}</p>`
        : oauth?.connected ? `<p><span class="pill ok">つながっています</span> <small class="muted">${oauth.connectedAt ? `${esc(fmtShort(oauth.connectedAt))} につなぎました` : ''}${oauth.refreshedAt ? `・最後の延長 ${esc(fmtShort(oauth.refreshedAt))}` : ''}</small></p>
          ${oauth.lastError ? `<p class="small warn-text">鍵の延長でエラーがありました：${esc(oauth.lastError)}。もう一度「hacomono とつなぐ」を押してください。</p>` : ''}`
        : '<p><span class="pill warn">まだつながっていません</span></p>'}
      <p class="muted small">「hacomono とつなぐ」を押すと hacomono のログイン画面が開きます。API連携用の管理ユーザーでログインして許可すると、この画面に戻ります。鍵は自動で延長されます（30日以上自動処理が止まったときは、もう一度つないでください）。</p>
      <div class="haco-connect-btns"><button type="button" class="btn btn-gold" data-action="haco-connect"${oauth?.configured && oauth.configured.brand && oauth.configured.clientId && oauth.configured.clientSecret ? '' : ' disabled'}>${oauth?.connected ? 'もう一度つなぐ' : 'hacomono とつなぐ'}</button>
        ${oauth?.connected ? '<button type="button" class="btn btn-sm btn-sub" data-action="haco-disconnect">接続を解除</button>' : ''}</div>
      ${oauth?.configured && !(oauth.configured.brand && oauth.configured.clientId && oauth.configured.clientSecret) ? '<p class="small">先に、Supabase の Edge Functions → Secrets に <code>HACOMONO_BRAND</code>・<code>HACOMONO_CLIENT_ID</code>・<code>HACOMONO_CLIENT_SECRET</code> を登録してください。</p>' : ''}
    </section>
    <section class="card"><h2>準備の状態</h2>
      ${status?.error ? `<p class="small warn-text">サーバーの処理（hacomono-sync）にまだつながりません：${esc(status.error)}</p>` : ''}
      <ol class="haco-steps">
        ${step(cfg.brand && (cfg.client || cfg.token), 'hacomono のブランドコード・クライアントID・シークレットを Supabase に登録')}
        ${step(cfg.token, '「hacomono とつなぐ」で hacomono にログインして許可')}
        ${step(map.length > 0, `hacomono のプランとアプリのプランを結びつける（${map.length}件）`)}
        ${step(cfg.webhookSecret, 'hacomono の管理画面で Webhook を作り、シークレットを Supabase に登録')}
        ${step(cfg.cron && status?.lastRun, '毎日の自動確認を設定（最後の確認：' + (status?.lastRun ? `${esc(fmtShort(status.lastRun.ran_at))}・${esc(status.lastRun.detail || '')}` : 'まだ') + '）')}
      </ol>
      <p class="muted small">登録のしかたは docs/SETUP.md の「hacomono 連携」にあります。トークンやシークレットはチャットやメールに書かず、Supabase の画面に直接入れてください。</p>
    </section>
    <section class="card"><div class="between"><h2>プランの結びつき</h2>
        <button type="button" class="btn btn-sm btn-sub" data-action="haco-load-plans"${ready ? '' : ' disabled'}>hacomono のプランを読み込む</button></div>
      <p class="muted small">hacomono のプランごとに、アプリのどのプランにあたるかを選んでください。店舗のプランなどは「オンラインのプランではない」のままにします。</p>
      ${planRows ? `<form data-form="haco-map"><div class="tbl-wrap"><table class="tbl haco-map"><thead><tr><th>hacomono のプラン</th><th>アプリのプラン</th></tr></thead><tbody>${planRows}</tbody></table></div>
        <button class="btn-block btn-gold" type="submit">保存する</button></form>` : `<p class="muted small">${ready ? '「hacomono のプランを読み込む」を押してください。' : 'API トークンを登録すると読み込めます。'}</p>`}
    </section>
    <section class="card"><div class="between"><h2>会員の結びつき <small>${links.length}人${issues.length ? ` ・<span class="warn-text">要確認 ${issues.length}人</span>` : ''}</small></h2>
        <button type="button" class="btn btn-sm btn-gold" data-action="haco-sync-all"${ready && map.length ? '' : ' disabled'}>全員を今すぐ確認</button></div>
      ${links.length ? `<div class="tbl-wrap"><table class="tbl haco-links"><thead><tr><th>会員</th><th>hacomono の状態</th><th>確認</th></tr></thead><tbody>
        ${[...issues, ...links.filter((l) => l.status !== 'error')].map(linkRow).join('')}</tbody></table></div>` : '<p class="muted small">まだ結びついた会員はいません。</p>'}
      <details class="haco-manual"><summary>メールアドレスが違う会員を手動で結ぶ（${unlinked.length}人がまだ）</summary>
        <form class="form" data-form="haco-link">
          <label>アプリの会員</label>
          <input type="search" class="member-search" data-member-search data-list="haco" placeholder="名前・メールで検索" aria-label="会員を名前・メールで検索" autocomplete="off">
          <select name="member_id" required>${memberOptionsHtml(unlinked, '')}</select>
          <label>hacomono の会員ID <span class="muted small">（hacomono の会員詳細の画面に出ている番号）</span></label>
          <input name="hacomono_member_id" type="number" min="1" inputmode="numeric" required>
          <button class="btn-block btn-sub" type="submit"${ready ? '' : ' disabled'}>結んで確認する</button>
        </form></details>
    </section>
    <section class="card"><h2>hacomono からの知らせ <small>最新15件</small></h2>
      ${events.length ? `<ul class="haco-events">${events.map((e) => `<li><small class="muted">${esc(fmtShort(e.received_at))}</small> <b>${esc(e.type)}</b><br><small>${esc(e.result || '')}</small></li>`).join('')}</ul>` : '<p class="muted small">まだ届いていません。</p>'}
    </section>
  </div>` + adminNav('');
}

// ---------- 画面：オンラインミーティングの予約（アプリの中で予約する） ----------
// 空いている時間（毎時55分から20分）だけを出す。担当のコーチは自動で決まり、お客様には出さない
// 決まり（3時間前まで・キャンセル8時間前まで・20日から翌月分・1時間1件まで・回数を使う）はデータベース側（book_meeting）で守る
const BOOK_ON = MEETING_BOOKING_MODE === 'app';
const jstDate = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const jstHm = (iso) => new Date(iso).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false });
const slotRange = (iso) => `${jstHm(iso)}〜${jstHm(new Date(new Date(iso).getTime() + 20 * 60000).toISOString())}`;
const dayLabel = (d) => { const [y, m, n] = d.split('-').map(Number); return `${m}/${n}（${WEEK[new Date(Date.UTC(y, m - 1, n)).getUTCDay()]}）`; }; // 端末のタイムゾーンに左右されない
async function viewBook() {
  const p = state.profile;
  const staffPreview = p.role === 'admin';
  const from = today();
  const to = new Date(Date.now() + 70 * 86400000).toLocaleDateString('sv-SE');
  const [slots, mine, creditRows] = await Promise.all([
    sb.rpc('meeting_slots', { p_from: from, p_to: to }).then((r) => (r.error ? null : r.data || []), () => null),
    staffPreview ? Promise.resolve([]) : sb.from('meetings').select('id, scheduled_at, duration_min, status, booked_via').eq('member_id', p.id).eq('status', 'scheduled')
      .gte('scheduled_at', new Date(Date.now() - 2 * 3600000).toISOString()).order('scheduled_at').then((r) => r.data || [], () => []),
    staffPreview ? Promise.resolve(null) : loadCredits(p.id, { self: true }),
  ]);
  const nav = staffPreview ? adminNav('') : memberNav('home');
  const back = staffPreview ? 'admin/booking' : 'home';
  if (!slots) return header('ミーティングを予約する', back) + '<div class="content"><div class="notice">データベースの設定（20261129000000_meeting_booking.sql）がまだのため、予約の画面を表示できません。</div></div>' + nav;
  const cr = creditRows ? creditSummary(creditRows) : null;
  const left = cr ? cr.meeting.length : 0;
  const canBook = !staffPreview && left > 0;
  // 半月（今日から14日ずつ）を、横に日にち・縦に時間の表で出す。横にスライドして見る（時間の列は左に固定）
  const addDay = (d, n) => { const [y, m, x] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, x + n)).toISOString().slice(0, 10); };
  const lastDay = slots.length ? jstDate(slots[slots.length - 1].slot_at) : from;
  const weeks = Math.max(1, Math.ceil((Date.parse(lastDay) - Date.parse(from) + 86400000) / (14 * 86400000)) || 1);
  state.bookWeek = Math.min(Math.max(0, state.bookWeek || 0), weeks - 1);
  const week = Array.from({ length: 14 }, (_, i) => addDay(from, state.bookWeek * 14 + i)).filter((d) => d <= lastDay);
  const byKey = new Map(slots.map((x) => [`${jstDate(x.slot_at)} ${jstHm(x.slot_at)}`, x]));
  const times = [...new Set(slots.map((x) => jstHm(x.slot_at)))].sort();
  const wd = (d) => { const [y, m, x] = d.split('-').map(Number); return new Date(Date.UTC(y, m - 1, x)).getUTCDay(); };
  const cell = (d, t) => {
    const x = byKey.get(`${d} ${t}`);
    if (!x) return '<td class="bk-none">－</td>';
    if (x.available) return `<td><button type="button" class="bk-ok" data-action="book-slot" data-at="${esc(x.slot_at)}"${canBook ? '' : ' disabled'} aria-label="${esc(dayLabel(d))} ${esc(slotRange(x.slot_at))} 予約できます">○</button></td>`;
    if (x.reason === '予約済み') return '<td class="bk-mine">済</td>';
    return '<td class="bk-none">－</td>';
  };
  return header('ミーティングを予約する', back) + `<div class="content book">
    ${staffPreview ? '<div class="notice">スタッフ用の確認表示です（お客様に見える画面と同じです。スタッフのアカウントでは予約できません）。</div>' : ''}
    ${!staffPreview ? `<section class="card book-head">
      <div class="between"><b>オンラインミーティング（Zoom・20分）</b><span class="pill ${left ? 'ok' : 'warn'}">残り ${left}回</span></div>
      ${left && cr ? `<p class="small muted" style="margin:4px 0 0">${expiryText(cr.meeting)}</p>` : ''}
      ${!left ? '<p class="small" style="margin:6px 0 0">ミーティングの回数が残っていません。追加するときは、<a href="#/concierge">コンシェルジュサポート</a>からご連絡ください。</p>' : ''}
    </section>` : ''}
    ${mine.length ? `<section class="card"><h2>予約中のミーティング</h2>${mine.map((m) => `<div class="book-mine">
        <div><b>${esc(dayLabel(jstDate(m.scheduled_at)))} ${esc(slotRange(m.scheduled_at))}</b><br><small class="muted">キャンセルは開始の8時間前まで（それより後は回数を使います）</small></div>
        <button type="button" class="btn btn-sm btn-sub" data-action="book-cancel" data-id="${m.id}" data-at="${esc(m.scheduled_at)}">キャンセル</button></div>`).join('')}</section>` : ''}
    <section class="card bk-card">
      ${slots.length ? `<div class="bk-week">
        <button type="button" class="bk-nav" data-action="book-week" data-dir="-1"${state.bookWeek ? '' : ' disabled'} aria-label="前の期間">‹</button>
        <b>${esc(dayLabel(week[0]))} 〜 ${esc(dayLabel(week[week.length - 1]))}</b>
        <button type="button" class="bk-nav" data-action="book-week" data-dir="1"${state.bookWeek < weeks - 1 ? '' : ' disabled'} aria-label="次の期間">›</button></div>
      <div class="bk-wrap"><table class="bk-grid"><thead><tr><th></th>${week.map((d, i) => `<th class="${wd(d) === 0 ? 'sun' : wd(d) === 6 ? 'sat' : ''}${d === from ? ' today' : ''}">${i === 0 || d.endsWith('-01') ? `<i class="bk-m">${Number(d.slice(5, 7))}/</i>` : ''}${Number(d.slice(8))}<small>${WEEK[wd(d)]}</small></th>`).join('')}</tr></thead>
        <tbody>${times.map((t) => `<tr><th>${t}</th>${week.map((d) => cell(d, t)).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="small muted bk-legend">横にスライドすると先の日にちが見られます<br>○ 予約できる　－ 予約できない　済 予約済み　／ ミーティングは表示の時刻から20分</p>`
      : '<p class="muted small">いまは予約できる日がありません。</p>'}
    </section>
    <ul class="small muted book-rules">
      <li>ミーティングは毎時55分から20分です（例：18:55〜19:15）。担当のコーチは自動で決まります</li>
      <li>予約は開始の3時間前まで。キャンセルは8時間前まで（それより後は回数を使います）</li>
      <li>毎月20日から、翌月末までの分を予約できます</li>
      <li>予約すると、ミーティングの回数を1回使います</li>
      <li>予約が表示されないときは、アプリを一度閉じて、開き直してください。それでも出ないときは、<a href="#/concierge">コンシェルジュサポート</a>へお知らせください</li>
    </ul>
  </div>` + nav;
}

// スタッフ：オンラインミーティングの受付設定（受け付ける時間・担当できるスタッフ）
const BOOK_HOURS = Array.from({ length: 14 }, (_, i) => `${String(i + 8).padStart(2, '0')}:55`); // 8:55〜21:55
async function viewBookingSettings() {
  const [hours, staff, settings, avail, lastRun] = await Promise.all([
    sb.from('meeting_hours').select('weekday, start_time').then((r) => (r.error ? null : r.data || []), () => null),
    sb.from('profiles').select('id, name, email').eq('role', 'admin').order('name').then((r) => r.data || [], () => []),
    sb.from('staff_settings').select('*').then((r) => (r.error ? [] : r.data || []), () => []),
    // hacomono のシフトから作った受付時間（20261130000000_meeting_hacomono_shift.sql の実行前は null）
    sb.from('meeting_availability').select('synced_at').order('synced_at', { ascending: false }).limit(1).then((r) => (r.error ? null : r.data || []), () => null),
    sb.from('job_runs').select('ran_at, ok, detail').eq('job', 'hacomono-schedule').order('ran_at', { ascending: false }).limit(1).then((r) => r.data?.[0] || null, () => null),
  ]);
  const shiftReady = avail !== null;
  const fromHaco = !!avail?.length;
  if (!hours) return header('オンラインミーティングの受付', 'admin/meetings') + '<div class="content"><div class="notice">データベースの設定（20261129000000_meeting_booking.sql）がまだのため表示できません。</div></div>' + adminNav('');
  const on = new Set(hours.map((h) => `${h.weekday}-${String(h.start_time).slice(0, 5)}`));
  const st = new Map(settings.map((x) => [x.staff_id, x]));
  const order = [1, 2, 3, 4, 5, 6, 0];
  return header('オンラインミーティングの受付', 'admin/meetings') + `<div class="content">
    <p class="page-lead">オンラインミーティングを担当できるスタッフと、受け付ける時間を決めます。担当は、予約が入ったときに空いているスタッフから自動で決まります（1人1時間に1件まで）。${BOOK_ON ? '' : '<br><b>いまは「ミーティングを予約する」で hacomono を開く設定です。</b>アプリでの予約は、hacomono とつないでから切り替えます（下の「お客様の画面を確認」で見た目を確かめられます）。'}</p>
    ${shiftReady ? `<section class="card bk-source">
      <h2>受け付ける時間は hacomono のシフトから</h2>
      <p class="small">hacomono のスタッフシフトで、コーチA・B のどちらかが出勤していて、予約が入っていない時間（毎時55分から20分）を、自動で受付時間にします。店舗の予約が A・B とも入っている時間は受け付けません。</p>
      ${fromHaco ? `<p class="small"><span class="pill ok">hacomono から読み込み中</span> 最終更新：${esc(fmtShort(avail[0].synced_at))}</p>`
        : '<p class="small"><span class="pill warn">まだ読み込んでいません</span> hacomono とつなぎ、下の「担当できるスタッフ」でスタッフコードを登録すると、15分ごとに自動で読み込みます。それまでは、下の「仮の受付時間」を使います。</p>'}
      ${lastRun && !lastRun.ok ? `<p class="small notice">前回の読み込み：${esc(lastRun.detail || 'エラー')}</p>` : ''}
      <button type="button" class="btn btn-sm btn-sub" data-action="book-sync">今すぐ hacomono から読み込む</button>
    </section>` : ''}
    <form data-form="booking-settings">
      <details class="card"${fromHaco ? '' : ' open'}><summary><h2 style="display:inline">${shiftReady ? '仮の受付時間（hacomono とつなぐまで）' : '受け付ける時間'} <small>毎時55分から20分</small></h2></summary>
        ${fromHaco ? '<p class="small muted">いまは hacomono のシフトを使っているため、この表は使っていません。</p>' : ''}
        <div class="tbl-wrap"><table class="tbl book-grid"><thead><tr><th></th>${order.map((w) => `<th>${WEEK[w]}</th>`).join('')}</tr></thead><tbody>
          ${BOOK_HOURS.map((t) => `<tr><th>${t}</th>${order.map((w) => `<td><input type="checkbox" name="h_${w}_${t}" aria-label="${WEEK[w]}曜 ${t}"${on.has(`${w}-${t}`) ? ' checked' : ''}></td>`).join('')}</tr>`).join('')}
        </tbody></table></div>
      </details>
      <section class="card"><h2>担当できるスタッフ</h2>
        ${staff.map((m) => { const x = st.get(m.id) || {}; return `<div class="book-staff">
          <label class="chk-line"><input type="checkbox" name="ok_${m.id}"${x.online_ok ? ' checked' : ''}> <b>${esc(m.name || m.email)}</b></label>
          <label class="small">hacomono のスタッフコード（コーチA・B をカンマ区切り）<input name="hid_${m.id}" autocapitalize="characters" value="${esc((x.hacomono_instructor_codes || []).join(', '))}" placeholder="例：IN0001, IN0002"></label></div>`; }).join('')}
      </section>
      <button class="btn-block btn-gold" type="submit">保存する</button>
    </form>
    <p class="center"><a class="btn btn-sm btn-sub" href="#/admin/book-preview">お客様の画面を確認</a></p>
  </div>` + adminNav('');
}

async function viewTemplates() {
  const list = await must(sb.from('lesson_templates').select('*').order('title'));
  return header('レッスン文のテンプレート', 'admin/dashboard') + `<div class="content">
    <p class="muted small">よく使う文を登録しておくと、レッスン作成画面の各欄にある「テンプレートから挿入」で選ぶだけで入力できます。挿入したあとに、会員に合わせて書き足してください。</p>
    <form class="card form" data-form="tpl-new">
      <b>新しいテンプレート</b>
      <label for="tpl-field">使う欄</label><select id="tpl-field" name="field">${Object.entries(TPL_FIELDS).map(([k, l]) => `<option value="${k}"${k === 'feedback' ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <label for="tpl-title">名前（選ぶときに表示）</label><input id="tpl-title" name="title" maxlength="50" placeholder="例：前傾キープの基本" required>
      <label for="tpl-body">本文</label><textarea id="tpl-body" name="body" rows="5" maxlength="3000" required></textarea>
      <button class="btn-block" type="submit">登録する</button>
    </form>
    ${Object.entries(TPL_FIELDS).map(([k, l]) => {
      const items = list.filter((t) => t.field === k);
      return `<div class="section-title"><h2>${l}</h2><span class="muted small">${items.length}件</span></div>
      <div class="card">${items.map((t) => `<div class="tpl-item"><div class="grow"><b>${esc(t.title)}</b><p class="pre muted small">${esc(t.body.slice(0, 140))}${t.body.length > 140 ? '…' : ''}</p></div>
        <div class="tpl-actions"><button type="button" class="btn btn-sm btn-sub" data-action="tpl-edit" data-id="${t.id}">編集</button>
          <button type="button" class="btn-sm btn-danger" data-action="tpl-delete" data-id="${t.id}" data-title="${esc(t.title)}">削除</button></div></div>`).join('') || '<p class="muted small" style="margin:0">まだありません</p>'}</div>`;
    }).join('')}
  </div>` + adminNav('admin/dashboard');
}

// 統計のページ切り替え（期間の統計／月のまとめ）
const statsTabs = (active) => `<div class="st-tabs" role="tablist" aria-label="統計の種類">
    <a role="tab" href="#/admin/stats" class="${active === 'stats' ? 'on' : ''}"${active === 'stats' ? ' aria-selected="true"' : ''}>📈 期間の統計</a>
    <a role="tab" href="#/admin/report" class="${active === 'report' ? 'on' : ''}"${active === 'report' ? ' aria-selected="true"' : ''}>📊 月のまとめ</a>
    <a role="tab" href="#/admin/partners" class="${active === 'partners' ? 'on' : ''}"${active === 'partners' ? ' aria-selected="true"' : ''}>🎤 紹介パートナー</a></div>`;

// 紹介パートナー（文武遊ちゃんねるの演者など）：一覧・専用リンク・アンケートで選ばれた人数
async function viewPartners() {
  const [parts, recs, svs, sups, apps] = await Promise.all([
    sb.from('referral_partners').select('*').order('sort').order('name').then((r) => (r.error ? null : r.data || []), () => null),
    fetchAll(() => sb.from('referral_records').select('partner_id, referral, recorded_at')).then((r) => r.data || [], () => []),
    fetchAll(() => sb.from('member_survey').select('referral, referral_partner_id').eq('referral', 'bunbu')).then((r) => r.data || [], () => []),
    fetchAll(() => sb.from('signup_sources').select('member_id, source').like('source', 'bunbu-%')).then((r) => r.data || [], () => []),
    fetchAll(() => sb.from('plan_applications').select('member_id')).then((r) => r.data || [], () => []),
  ]);
  const appUrl = new URL('./', location.href).href.split('#')[0];
  if (parts === null) {
    return header('統計') + `<div class="content wide stats">${statsTabs('partners')}
      <div class="card"><p>この画面を使うには、データベースの更新（<code>20261124000000_referral_partners.sql</code>）が必要です。</p></div></div>`;
  }
  const recN = (id) => recs.filter((x) => x.partner_id === id).length;
  const svN = (id) => svs.filter((x) => x.referral_partner_id === id).length;
  const appSet = new Set(apps.map((x) => x.member_id));
  const supN = (code) => sups.filter((x) => x.source === `bunbu-${code}`).length;
  const appN = (code) => sups.filter((x) => x.source === `bunbu-${code}` && appSet.has(x.member_id)).length;
  const unknownRec = recs.filter((x) => x.referral === 'bunbu' && !x.partner_id).length;
  return header('統計') + `<div class="content wide stats">
    ${statsTabs('partners')}
    <p class="page-lead">文武遊ちゃんねるの演者など、オルタイムゴルフを紹介してくれる方の一覧です。会員はかんたんアンケートの「何で知りましたか？」で「文武遊ちゃんねる（YouTube）」を選び、どなたの配信で知ったかを選びます。<b>契約中にはじめて答えた内容</b>が「紹介の記録」として残ります（会員があとで回答を変えても変わりません。会員の詳細の画面から直せます）。</p>
    <div class="card">
      <h3 style="margin-top:0">演者を追加</h3>
      <form class="form row-form" data-form="partner-add">
        <label>名前（アンケートに出ます）<input name="name" maxlength="60" required placeholder="例：田中さん"></label>
        <label>リンク用のコード（半角の英小文字・数字）<input name="code" maxlength="31" required placeholder="例：tanaka" autocapitalize="off" autocomplete="off"></label>
        <button class="btn-gold" type="submit">追加する</button>
      </form>
    </div>
    <div class="card">
      <h3 style="margin-top:0">演者の一覧</h3>
      ${parts.length ? `<div class="tbl-wrap"><table class="st-tbl partner-tbl"><thead><tr><th>名前</th><th>専用リンク（アプリの登録画面）</th><th>登録</th><th>申込み</th><th>契約（紹介の記録）</th><th></th></tr></thead><tbody>
        ${parts.map((x) => { const url = `${appUrl}?from=bunbu-${x.code}#/signup`; return `<tr class="${x.active ? '' : 'muted'}"><td><b>${esc(x.name)}</b>${x.active ? '' : '<br><span class="pill mute">アンケートに出さない</span>'}</td>
          <td><code class="st-link">${esc(url)}</code> <button type="button" class="btn-sm btn-sub" data-action="copy-text" data-text="${esc(url)}">コピー</button></td>
          <td>${supN(x.code)}人</td><td>${appN(x.code)}人</td><td>${recN(x.id)}人${svN(x.id) ? `<br><span class="muted small">アンケートで選んだ人 ${svN(x.id)}人</span>` : ''}</td>
          <td><button type="button" class="btn-sm btn-sub" data-action="partner-edit" data-id="${x.id}">変更</button></td></tr>`; }).join('')}
      </tbody></table></div>
      <p class="muted small">「登録」はこのリンクからアプリに登録した人数、「申込み」はそのうち hacomono で手続きを済ませたと答えた人数、「契約」はプランが有効になった時点の紹介の記録の人数です（リンクから登録した人はリンクの演者、それ以外はアンケートの回答）。演者は覚えていない（文武遊ちゃんねるを選んだが演者は選ばなかった）記録：${unknownRec}人</p>` : '<p class="muted">まだ登録されていません。</p>'}
      <p class="muted small">専用リンクは、YouTubeの概要欄や配信画面（QRコード）に使います。押すと、オンラインレッスンの案内と料金がついた<b>アプリの新規登録の画面</b>が開きます。ここから登録した人は、紹介の記録にこの演者が自動で入ります。QRコードは、リンクをコピーしてQRコードを作るサービスで作れます。</p>
      <p class="muted small">配信で紹介してもらうときは、「オルタイムゴルフの宣伝（PR）です」と伝え、YouTubeの「有料プロモーション」の表示もオンにしてもらってください（ステマ規制への対応）。</p>
    </div>
  </div>`;
}
// 月のまとめ（経営の数字）
// ---------- 統計のための記録（アンケート・レッスンの評価・すすめたい度・退会理由） ----------
const SURVEY_OPTS = {
  referral: [['store', '店舗（オルタイムゴルフ）'], ['instagram', 'Instagram'], ['line', 'LINE'], ['youtube', 'YouTube'], ['bunbu', '文武遊ちゃんねる（YouTube）'], ['search', '検索（Google など）'], ['friend', '知人・友人の紹介'], ['flyer', 'チラシ・ポスター'], ['other', 'その他']],
  age_band: [['10s', '10代'], ['20s', '20代'], ['30s', '30代'], ['40s', '40代'], ['50s', '50代'], ['60s', '60代'], ['70s', '70代以上']],
  golf_years: [['none', 'これから始める'], ['lt1', '1年未満'], ['1-3', '1〜3年'], ['3-10', '3〜10年'], ['10+', '10年以上']],
  score_band: [['none', 'コースはまだ'], ['120+', '120以上'], ['110', '110台'], ['100', '100台'], ['90', '90台'], ['80', '80台'], ['lt80', '79以下']],
  store_use: [['now', '今通っている'], ['past', '前に通っていた'], ['never', '通ったことはない']],
};
const SURVEY_Q = { referral: 'オルタイムゴルフを何で知りましたか？', age_band: '年代', birth_date: '生年月日', golf_years: 'ゴルフ歴', score_band: '今のスコア（18ホール）', store_use: 'オルタイムゴルフの店舗に通っていますか？' };
const PREFS = '北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県 埼玉県 千葉県 東京都 神奈川県 新潟県 富山県 石川県 福井県 山梨県 長野県 岐阜県 静岡県 愛知県 三重県 滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県 鳥取県 島根県 岡山県 広島県 山口県 徳島県 香川県 愛媛県 高知県 福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県 沖縄県 海外'.split(' ');
const EXIT_REASONS = [['price', '料金が合わない'], ['time', '練習やラウンドの時間がとれない'], ['effect', '効果を感じにくい'], ['online', 'オンラインが合わない（対面がいい）'], ['coach', '指導の内容が合わない'], ['app', 'アプリが使いにくい'], ['store', '店舗のレッスンに切り替える'], ['injury', 'けが・体調'], ['quit_golf', 'ゴルフをやめる・休む'], ['other', 'その他']];
// レッスンの診断の分類（統計の「多い悩み」に使う）
const DIAG_TAGS = ['スライス', 'フック', 'プッシュ', '引っかけ', 'ダフリ', 'トップ', 'シャンク', 'テンプラ', '飛距離不足', '方向性', 'ミート率',
  'アドレス・構え', 'グリップ', 'テークバック', 'トップの形', '切り返し', 'ダウンスイング', 'インパクト', 'フォロー・フィニッシュ', '体重移動', '体の回転', '手打ち', 'リズム・テンポ',
  'アプローチ', 'バンカー', 'パター', 'コースマネジメント'];
const RATINGS = [[3, '👍', '役に立った'], [2, '🙂', 'まあまあ'], [1, '🤔', 'わかりにくい']];
// 月の料金。売上の見込みの計算だけに使う（ミーティング1回6,000円・添削1本5,500円で計算）。
// 6・9・12か月上達プログラム（UCAN）は一括の料金を月数で割った額（案の料金）
const PLAN_MONTHLY_YEN = { UME: 11500, TAKE: 16500, MATSU: 22000, KIWAMI: 26000, SUBSCRIPTION: 22000, YOUCAN6: 6000, YOUCAN9: 5500, YOUCAN: 5000 };
const optLabel = (key, v) => SURVEY_OPTS[key]?.find(([k]) => k === v)?.[1] || '';
const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;

// はじめのアンケート（初回のガイドのあと。アカウントからいつでも変更できる）
// 「何で知りましたか？」は必須。契約中の会員は、答えるまでほかの画面に進めない（紹介の記録に使う）
// 文武遊ちゃんねるの演者の専用リンク（?from=bunbu-コード）から来た人は、その演者を最初から選んだ状態にする
const partnerFromLink = () => { try { return JSON.parse(localStorage.getItem('atg-partner') || 'null')?.code || ''; } catch { return ''; } };
async function viewSurvey() {
  const [sRow, partners] = await Promise.all([
    sb.from('member_survey').select('*').eq('member_id', state.profile.id).maybeSingle().then((r) => r.data),
    sb.from('referral_partners').select('id, name, code').eq('active', true).order('sort').order('name').then((r) => (r.error ? [] : r.data || []), () => []),
  ]);
  const s = { ...(sRow || {}) };
  const required = false; // 「何で知りましたか？」は任意（紹介の記録は、専用リンクとスタッフの確認で行う）
  // 専用リンクから来た人：まだ答えていなければ、その演者を選んだ状態にする
  const linked = partners.find((x) => x.code === partnerFromLink());
  if (!s.referral && linked) { s.referral = 'bunbu'; s.referral_partner_id = linked.id; }
  const chips = (key, req) => `<fieldset class="sv-q"><legend>${SURVEY_Q[key]}${req ? '<span class="sv-req">必須</span>' : ''}</legend><div class="sv-chips">${SURVEY_OPTS[key].map(([v, l]) => `<label><input type="radio" name="${key}" value="${v}" ${s[key] === v ? 'checked' : ''}${req ? ' required' : ''}><span>${l}</span></label>`).join('')}</div></fieldset>`;
  const partnerSel = `<fieldset class="sv-q sv-partner"${s.referral === 'bunbu' ? '' : ' hidden'}><legend>どなたの配信でお知りになりましたか？</legend>
    <select name="referral_partner" aria-label="配信の演者"><option value="">選ぶ</option>${partners.map((x) => `<option value="${x.id}" ${s.referral_partner_id === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="unknown" ${s.referral === 'bunbu' && s.member_id && !s.referral_partner_id ? 'selected' : ''}>覚えていない・特にない</option></select></fieldset>`;
  return header('かんたんアンケート', required ? '' : state.profile.onboarded_at ? 'account' : '') + `<div class="content">
    ${required ? '<div class="card notice-card"><b>ご契約ありがとうございます</b><p class="small" style="margin:4px 0 0">はじめに、かんたんアンケートにお答えください。「何で知りましたか？」だけお答えいただければ、ほかの項目は空けたままで大丈夫です。</p></div>' : ''}
    <p class="page-lead">レッスンやサービスをよくするために、教えてください（30秒ほどで終わります）。答えたくない項目は空けたままで大丈夫です。</p>
    <form class="card form survey" data-form="survey">
      ${chips('referral')}
      ${partnerSel}
      <input name="referral_note" maxlength="100" value="${esc(s.referral_note || '')}" placeholder="紹介してくれた方・その他の内容（任意）" aria-label="何で知ったかの補足">
      <fieldset class="sv-q"><legend>${SURVEY_Q.birth_date}</legend>
        <input type="date" name="birth_date" value="${esc(s.birth_date || '')}" min="1920-01-01" max="${today()}" aria-label="生年月日"></fieldset>
      ${chips('golf_years')}${chips('score_band')}
      <fieldset class="sv-q"><legend>お住まいの都道府県</legend>
        <select name="prefecture" aria-label="お住まいの都道府県"><option value="">選ぶ</option>${PREFS.map((x) => `<option ${s.prefecture === x ? 'selected' : ''}>${x}</option>`).join('')}</select></fieldset>
      ${chips('store_use')}
      <p class="muted small">回答はサービスの改善と統計（会員全体の傾向）にだけ使います。<a href="../legal/privacy.html" target="_blank" rel="noopener">プライバシーポリシー</a></p>
      <button class="btn-block btn-gold" type="submit">${sRow ? '回答を更新する' : '回答する'}</button>
    </form>
    ${sRow || required ? '' : '<button type="button" class="btn-block btn-sub" data-action="survey-later">あとで答える</button>'}
  </div>` + (isActive(state.profile) && !required ? memberNav('menu') : '');
}

// ホームに出すお願いカード（いまは退会理由だけ）。新しい記録の SQL が未実行なら出さない
async function loadAsks(p) {
  const exits = p.cancel_at ? await sb.from('exit_reasons').select('id').eq('member_id', p.id).limit(1).then((r) => r, () => ({ error: true })) : { data: [] };
  return {
    // アンケートは使い方ガイドのあとに1回だけ出す（ホームには出さない。答えたい人はアカウントから答えられる）
    survey: false,
    // 「友だちにすすめたいか（すすめたい度）」は、ホームがごちゃごちゃするので聞かない
    nps: false,
    exit: !!p.cancel_at && !exits.error && !(exits.data || []).length && !local.get('atg-exit-hide'),
  };
}
function askCards(a) {
  // お願いは同時に1つだけ（退会理由 → すすめたい度 → アンケートの順）
  return [
    a.exit ? `<section class="card ask-card">
      <button type="button" class="fs-close" data-action="ask-hide" data-key="atg-exit-hide" aria-label="閉じる">×</button>
      <div class="eyebrow">Thank you</div><h2>解約の手続きを受け付けました</h2>
      <p class="small">これまでありがとうございました。よろしければ、理由を教えてください（今後の改善に使います）。</p>
      <form class="form" data-form="exit-reason">
        <div class="sv-chips multi">${EXIT_REASONS.map(([v, l]) => `<label><input type="checkbox" name="reason" value="${v}"><span>${l}</span></label>`).join('')}</div>
        <textarea name="comment" rows="2" maxlength="1000" placeholder="ご意見・ご要望があればご自由にどうぞ（任意）" aria-label="ご意見"></textarea>
        <button class="btn-block btn-sub" type="submit">送る</button>
      </form></section>` : '',
    a.nps ? `<section class="card ask-card">
      <button type="button" class="fs-close" data-action="ask-hide" data-key="atg-nps-skip" data-month="1" aria-label="今月は答えない">×</button>
      <div class="eyebrow">This Month</div><h2>オルタイムゴルフを、友だちにすすめたいと思いますか？</h2>
      <form class="form" data-form="nps">
        <div class="nps-scale" role="radiogroup" aria-label="0（すすめたくない）〜10（ぜひすすめたい）">${Array.from({ length: 11 }, (_, i) => `<label><input type="radio" name="score" value="${i}" required><span>${i}</span></label>`).join('')}</div>
        <div class="nps-ends"><span>すすめたくない</span><span>ぜひすすめたい</span></div>
        <textarea name="comment" rows="2" maxlength="500" placeholder="その点数の理由（任意）" aria-label="理由"></textarea>
        <button class="btn-block btn-sub" type="submit">答える</button>
      </form><p class="muted small" style="margin:6px 0 0">月に1回だけお聞きしています。</p></section>` : '',
    a.survey ? `<div class="card ask-card ask-link"><a href="#/survey"><span class="ask-ic" aria-hidden="true">📝</span>
      <span><b>かんたんアンケートにご協力ください</b><small>30秒ほどで終わります。レッスンをより良くするための参考にさせていただきます</small></span><i aria-hidden="true">›</i></a>
      <button type="button" class="fs-close" data-action="ask-hide" data-key="atg-survey-hide" aria-label="閉じる">×</button></div>` : '',
  ].find(Boolean) || '';
}

// レッスンの評価（レッスン詳細の一番下）
function ratingCard(l, r) {
  return `<section class="card lesson-sec rate-card" data-lesson="${esc(l.id)}">
    <h2 class="sec-h"><i aria-hidden="true">★</i>このレッスンはいかがでしたか？</h2>
    <div class="rate-btns" role="group" aria-label="レッスンの評価">${RATINGS.map(([v, ic, label]) => `<button type="button" data-action="rate-lesson" data-rating="${v}" aria-pressed="${r?.rating === v}" class="${r?.rating === v ? 'on' : ''}"><span aria-hidden="true">${ic}</span>${label}</button>`).join('')}</div>
    <form class="form rate-comment" data-form="rate-comment" data-lesson="${esc(l.id)}"${r ? '' : ' hidden'}>
      <textarea name="comment" rows="2" maxlength="500" placeholder="コーチへのひとこと・わかりにくかった所など（任意）" aria-label="コーチへのひとこと">${esc(r?.comment || '')}</textarea>
      <button class="btn-sm btn-sub" type="submit">送る</button>
    </form>
    <p class="muted small" style="margin:6px 0 0">評価はコーチだけが見ます。</p>
  </section>`;
}

// スタッフ：会員詳細の「退会の理由」
function exitCard(m, exits) {
  return `<div class="section-title"><h2>退会の理由</h2><button type="button" class="btn btn-sm btn-sub" data-action="exit-add" data-member="${m.id}">＋ 記録する</button></div>
    <div class="card">${exits.length ? exits.map((x) => `<div class="note"><p>${x.reasons.map((k) => `<span class="pill">${esc(EXIT_REASONS.find(([v]) => v === k)?.[1] || k)}</span>`).join(' ')}</p>
        ${x.comment ? `<p class="pre small">${esc(x.comment)}</p>` : ''}<div class="note-foot"><span class="muted small">${fmtDate(x.created_at)}・${x.source === 'staff' ? 'スタッフが記録' : '会員の回答'}</span></div></div>`).join('')
      : '<p class="muted small" style="margin:0">解約した会員から聞き取った理由を残すと、「統計」で集計できます（Webで解約した会員は、アプリで直接答えられます）。</p>'}</div>`;
}

// ---------- 統計（スタッフ） ----------
const STATS_RANGES = [['3m', '3か月'], ['6m', '6か月'], ['12m', '1年'], ['all', 'すべて']];
// 横棒グラフ（1色。数と割合を横に書く）
function bars(rows, { unit = '', total = null, empty = 'まだデータがありません' } = {}) {
  const list = rows.filter(([, n]) => n > 0);
  if (!list.length) return `<p class="muted small">${empty}</p>`;
  const max = Math.max(...list.map(([, n]) => n));
  const sum = total ?? list.reduce((t, [, n]) => t + n, 0);
  return `<div class="bars">${list.map(([label, n, note, cls = '']) => `<div class="bar-row ${cls}" title="${esc(label)}：${n}${unit}">
      <span class="bar-l">${esc(label)}</span>
      <span class="bar-track"><i style="width:${Math.max(2, Math.round(n / max * 100))}%"></i></span>
      <span class="bar-v">${n}${unit}${sum ? `<small>${Math.round(n / sum * 100)}%</small>` : ''}${note ? `<small>${note}</small>` : ''}</span></div>`).join('')}</div>`;
}
const countBy = (arr, fn) => arr.reduce((m, x) => { const k = fn(x); if (k != null && k !== '') m.set(k, (m.get(k) || 0) + 1); return m; }, new Map());
const optRows = (key, list) => { const c = countBy(list, (x) => x[key]); return SURVEY_OPTS[key].map(([v, l]) => [l, c.get(v) || 0]); };
const monthsBetween = (a, b) => (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth();
const yen = (n) => `${Math.round(n).toLocaleString('ja-JP')}円`;

// 名古屋の毎日の雨量（Open-Meteo の過去の天気。キー不要）。取れなければ null
async function nagoyaWeather(from) {
  const end = new Date(Date.now() - 2 * 86400000).toLocaleDateString('sv-SE');
  const start = from.toLocaleDateString('sv-SE');
  if (start >= end) return null;
  try {
    const url = `https://archive-api.open-meteo.com/v1/archive?latitude=35.18&longitude=136.91&start_date=${start}&end_date=${end}&daily=precipitation_sum&timezone=Asia%2FTokyo`;
    const r = await Promise.race([fetch(url), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))]);
    if (!r.ok) return null;
    const j = await r.json();
    return Object.fromEntries((j.daily?.time || []).map((d, i) => [d, j.daily.precipitation_sum[i]]));
  } catch { return null; }
}
// 画面の名前（統計の「よく使われる画面」）
const SCREEN_LABEL = { home: 'ホーム', submit: '撮影・提出', history: 'レッスン一覧', lesson: 'レッスン詳細', submission: '送った動画', drills: 'ドリル', scores: 'スコア',
  help: 'はじめての方へ', 'help/words': '用語集', 'help/zukai': '図解', menu: 'メニュー', account: 'アカウント', 'account/clubs': 'Myクラブ', celebrations: 'お祝い', badges: 'バッジ',
  survey: 'アンケート', guide: '使い方ガイド', install: 'ホーム画面に追加', plans: 'プラン' };
const SITE_KIND = [['view', 'ホームページの表示'], ['line', '「LINEで相談」'], ['tel', '「電話する」'], ['plan', '「このプランを相談する」'], ['login', '「会員ログイン」']];
const WEEK_JA = ['日', '月', '火', '水', '木', '金', '土'];
// 目標（例：「90切り」「ベスト85」）から目標スコアを読み取る
function goalTarget(goal) {
  const g = String(goal || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  const m = g.match(/(\d{2,3})\s*(切|を切|未満)/);
  if (m) return { score: Number(m[1]), under: true };
  const n = g.match(/(\d{2,3})/);
  return n && Number(n[1]) >= 60 && Number(n[1]) <= 150 ? { score: Number(n[1]), under: false } : null;
}

// 統計（その2）：集客・季節・時間帯・練習と伸び・目標・診断・撮影と送信・機能の利用・用語集・エラー・天気
function statsMore(d) {
  const { people, active, stints, avgTenureAll, mrr, subs, rounds, growth, lessonTimes, practiceAll, subs12, weather, sv, nameOf, rangeLabel, sec, tile, sinceD } = d;
  const diagRows = d.diagRows || []; const subMeta = d.subMeta || []; const srcRows = d.srcRows || []; const siteEv = d.siteEv || []; const adRows = d.adRows || []; const appEv = d.appEv || [];
  const avg = (a) => (a.length ? a.reduce((t, x) => t + x, 0) / a.length : null);
  const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
  const inRange = (iso) => iso && new Date(iso) >= sinceD;
  const refLabel = (k) => (k === 'direct' ? '直接（リンクの指定なし）' : optLabel('referral', k) || k);

  // 集客：生涯売上・どこから来たか・広告費
  const perHead = active.length ? mrr / active.length : 0;
  const ltv = avgTenureAll != null && perHead ? perHead * avgTenureAll : null;
  const surveyRef = Object.fromEntries(sv.map((x) => [x.member_id, x.referral]));
  const srcOf = Object.fromEntries(srcRows.map((x) => [x.member_id, x.source]));
  const channelOf = (id) => (srcOf[id] && srcOf[id] !== 'direct' ? srcOf[id] : surveyRef[id] || srcOf[id] || '');
  const newMembers = people.filter((p) => inRange(p.created_at));
  const startsIn = stints.filter((x) => x.start >= sinceD);
  const spendIn = adRows.filter((a) => new Date(`${a.month}T00:00:00`) >= new Date(sinceD.getFullYear(), sinceD.getMonth(), 1));
  const spendBy = spendIn.reduce((m, a) => { m[a.channel] = (m[a.channel] || 0) + a.amount; return m; }, {});
  const spendTotal = Object.values(spendBy).reduce((t, x) => t + x, 0);
  const channels = [...new Set([...SURVEY_OPTS.referral.map(([k]) => k), ...newMembers.map((p) => channelOf(p.id)).filter(Boolean), ...Object.keys(spendBy)])];
  const chRows = channels.map((k) => {
    const signups = newMembers.filter((p) => channelOf(p.id) === k).length;
    const contracts = startsIn.filter((x) => channelOf(x.id) === k).length;
    const views = siteEv.filter((e) => e.kind === 'view' && e.source === k).length;
    const spend = spendBy[k] || 0;
    return { k, views, signups, contracts, spend, cac: contracts && spend ? spend / contracts : null };
  }).filter((x) => x.views || x.signups || x.contracts || x.spend);
  const cacAll = startsIn.length && spendTotal ? spendTotal / startsIn.length : null;
  const views = siteEv.filter((e) => e.kind === 'view').length;
  const lpUrl = new URL('../', location.href).href;

  // 季節：直近12か月の月ごと
  const months = Array.from({ length: 12 }, (_, i) => { const m = new Date(new Date().getFullYear(), new Date().getMonth() - 11 + i, 1); return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`; });
  const ym = (x) => String(x).slice(0, 7);
  const season = months.map((m) => ({ m, starts: stints.filter((x) => ym(x.start.toISOString()) === m).length, subs: subs12.filter((x) => ym(new Date(x.created_at).toLocaleDateString('sv-SE')) === m).length, rounds: rounds.filter((r) => ym(r.played_on) === m).length }));
  const sMax = Math.max(1, ...season.flatMap((x) => [x.starts, x.subs, x.rounds]));
  const cell = (n) => `<td><span class="sz-bar"><i style="width:${Math.round(n / sMax * 100)}%"></i></span><b>${n}</b></td>`;

  // 時間帯：動画が送られる曜日・時間
  const wk = WEEK_JA.map((w, i) => [`${w}曜`, subs.filter((x) => new Date(x.created_at).getDay() === i).length]);
  const HOURS = [['朝（5〜9時）', 5, 10], ['昼（10〜14時）', 10, 15], ['夕方（15〜18時）', 15, 19], ['夜（19〜22時）', 19, 23], ['深夜（23〜4時）', 23, 29]];
  const hourOf = (iso) => { const h = new Date(iso).getHours(); return h < 5 ? h + 24 : h; };
  const hr = HOURS.map(([l, a, b]) => [l, subs.filter((x) => hourOf(x.created_at) >= a && hourOf(x.created_at) < b).length]);
  const viewEv = appEv.filter((e) => e.kind === 'view');
  const hrApp = HOURS.map(([l, a, b]) => [l, viewEv.filter((x) => hourOf(x.created_at) >= a && hourOf(x.created_at) < b).length]);
  // 既読までの時間
  const lag = lessonTimes.filter((l) => l.read_at).map((l) => ({ h: (new Date(l.read_at) - new Date(l.created_at)) / 3600000, sent: hourOf(l.created_at) })).filter((v) => v.h >= 0);
  const med = (a) => { if (!a.length) return null; const x = [...a].sort((p, q) => p - q); return x[Math.floor(x.length / 2)]; };
  const lagBySent = HOURS.map(([l, a, b]) => { const x = lag.filter((v) => v.sent >= a && v.sent < b).map((v) => v.h); return [l, x.length ? r1(med(x)) : 0, x.length ? `${x.length}件` : '']; });
  const read24 = lessonTimes.length ? Math.round(lag.filter((v) => v.h <= 24).length / lessonTimes.length * 100) : null;

  // 練習量とスコアの伸び（ドリルの練習の記録の、月あたりの日数で分ける）
  const pDays = new Map(); practiceAll.forEach((x) => { const k = x.member_id; if (!pDays.has(k)) pDays.set(k, new Set()); pDays.get(k).add(x.practiced_on); });
  const spanM = Math.max(1, (Date.now() - Math.max(sinceD, new Date(Date.now() - 365 * 86400000))) / (30.44 * 86400000));
  const PB = [['月0〜3日', 0, 4], ['月4〜7日', 4, 8], ['月8日以上', 8, 1e9]];
  const pRows = PB.map(([l, a, b]) => { const g = growth.filter((x) => { const m = (pDays.get(x.id)?.size || 0) / spanM; return m >= a && m < b; }); return { l, n: g.length, avg: r1(avg(g.map((x) => x.diff))) }; });

  // 目標の達成
  const bestOf = new Map(); rounds.forEach((r) => { if (!bestOf.has(r.member_id) || r.score < bestOf.get(r.member_id)) bestOf.set(r.member_id, r.score); });
  const withGoal = people.map((p) => ({ p, t: goalTarget(p.goal), best: bestOf.get(p.id) })).filter((x) => x.t);
  const achieved = withGoal.filter((x) => x.best != null && (x.t.under ? x.best < x.t.score : x.best <= x.t.score));

  // 診断・撮影と送信
  const diagCount = countBy(diagRows.flatMap((x) => x.diag_tags || []), (t) => t);
  const tagged = diagRows.filter((x) => (x.diag_tags || []).length).length;
  const sm = subMeta.filter((x) => x.capture_source);
  const sfx = sm.filter((x) => x.capture_source === 'swingframe');
  const fails = appEv.filter((e) => e.kind === 'upload_fail');
  const upSec = avg(subMeta.filter((x) => x.upload_ms != null).map((x) => x.upload_ms / 1000));
  const upMb = avg(subMeta.filter((x) => x.file_mb != null).map((x) => Number(x.file_mb)));

  // 機能の利用・用語集・エラー
  const vc = countBy(viewEv, (e) => e.name);
  const vu = new Map(); viewEv.forEach((e) => { if (!vu.has(e.name)) vu.set(e.name, new Set()); vu.get(e.name).add(e.member_id); });
  const screenRows = [...vc].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, n]) => [SCREEN_LABEL[k] || k, n, `${vu.get(k)?.size || 0}名`]);
  const misses = [...countBy(appEv.filter((e) => e.kind === 'glossary_miss'), (e) => e.name.trim())].sort((a, b) => b[1] - a[1]).slice(0, 20);
  const errs = appEv.filter((e) => e.kind === 'error');
  const errRows = [...countBy(errs, (e) => e.name.replace(/\d{3,}/g, '#').slice(0, 80))].sort((a, b) => b[1] - a[1]).slice(0, 8);

  // 天気と練習（名古屋の雨量。1mm以上を雨の日）
  let wx = null;
  if (weather) {
    const perDay = countBy(practiceAll, (x) => x.practiced_on);
    const days = Object.keys(weather).filter((k) => weather[k] != null);
    const rain = days.filter((k) => weather[k] >= 1); const dry = days.filter((k) => weather[k] < 1);
    const per = (list) => (list.length ? r1(list.reduce((t, k) => t + (perDay.get(k) || 0), 0) / list.length) : null);
    wx = { rain: rain.length, dry: dry.length, pr: per(rain), pd: per(dry) };
  }

  return `
    ${d.needSql2 ? '<div class="notice">集客・診断の分類・撮影と送信・機能の利用などの集計には、データベースの更新（supabase/migrations/20261027000000_stats_more.sql の実行）が必要です。</div>' : ''}
    ${sec('集客と生涯売上', rangeLabel)}
    <div class="rp-grid">${tile('1人あたりの生涯売上', ltv ? yen(ltv) : null, '', '月の売上 ÷ 人数 × 平均在籍月数')}${tile('ホームページの表示', views, '回')}${tile('新規登録', newMembers.length, '名', views ? `表示の ${Math.round(newMembers.length / views * 1000) / 10}%` : '')}
      ${tile('広告費', spendTotal ? yen(spendTotal) : null)}${tile('1人契約するのにかかった広告費', cacAll ? yen(cacAll) : null, '', startsIn.length ? `契約 ${startsIn.length}名` : '')}${tile('生涯売上 ÷ 広告費', ltv && cacAll ? r1(ltv / cacAll) : null, '倍', '3倍以上が目安')}</div>
    <div class="st-two">
      <div class="card st-card"><h3>ホームページで押されたボタン</h3>${bars(SITE_KIND.map(([k, l]) => [l, siteEv.filter((e) => e.kind === k).length]), { unit: '回', total: 0, empty: 'まだ記録がありません（ホームページの公開後から数えます）' })}</div>
      <div class="card st-card"><h3>きっかけ別</h3>${chRows.length ? `<div class="tbl-wrap"><table class="st-tbl"><thead><tr><th>きっかけ</th><th>表示</th><th>登録</th><th>契約</th><th>広告費</th><th>1契約あたり</th></tr></thead><tbody>
        ${chRows.map((x) => `<tr><td>${esc(refLabel(x.k))}</td><td>${x.views}</td><td>${x.signups}</td><td>${x.contracts}</td><td>${x.spend ? yen(x.spend) : '—'}</td><td>${x.cac ? yen(x.cac) : '—'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted small">まだデータがありません</p>'}
        <p class="muted small">きっかけは、専用リンクから来た人はリンクで、それ以外はアンケートの回答で数えています。</p></div>
    </div>
    <details class="card st-card st-fold"><summary>きっかけ別の専用リンク（広告・SNS・チラシのQRコードに使う）</summary>
      <p class="muted small">このリンクからホームページに来て登録した人は、自動で「どこから来たか」が記録されます。文武遊ちゃんねるの演者ごとのリンクは<a href="#/admin/partners">紹介パートナー</a>の画面にあります。</p>
      ${SURVEY_OPTS.referral.filter(([k]) => !['friend', 'other', 'bunbu'].includes(k)).map(([k, l]) => `<div class="list-item small"><span>${esc(l)}</span><code class="st-link">${esc(`${lpUrl}?from=${k}`)}</code><button type="button" class="btn-sm btn-sub" data-action="copy-text" data-text="${esc(`${lpUrl}?from=${k}`)}">コピー</button></div>`).join('')}
    </details>
    <details class="card st-card st-fold"><summary>広告費を入力する</summary>
      <form class="form ad-form" data-form="ad-spend">
        <div class="ad-row"><label>月<input type="month" name="month" value="${new Date().toLocaleDateString('sv-SE').slice(0, 7)}" required></label>
          <label>どこに<select name="channel">${SURVEY_OPTS.referral.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')}</select></label>
          <label>金額（円）<input type="number" name="amount" min="0" step="1" inputmode="numeric" required></label>
          <button class="btn-sm" type="submit">保存</button></div>
      </form>
      ${adRows.slice(0, 24).map((a) => `<div class="list-item small"><span>${a.month.slice(0, 7).replace('-', '年')}月・${esc(optLabel('referral', a.channel) || a.channel)}</span><b>${yen(a.amount)}</b><button type="button" class="link" data-action="ad-spend-del" data-month="${a.month}" data-channel="${esc(a.channel)}">削除</button></div>`).join('')}
    </details>

    ${sec('季節ごとの動き', '直近12か月')}
    <div class="card st-card"><div class="tbl-wrap"><table class="st-tbl season"><thead><tr><th>月</th><th>契約開始</th><th>動画の提出</th><th>ラウンド</th></tr></thead><tbody>
      ${season.map((x) => `<tr><td>${Number(x.m.slice(5))}月</td>${cell(x.starts)}${cell(x.subs)}${cell(x.rounds)}</tr>`).join('')}</tbody></table></div></div>

    ${sec('利用の時間帯', rangeLabel)}
    <div class="st-two">
      <div class="card st-card"><h3>動画が送られる曜日</h3>${bars(wk, { unit: '本' })}<h3 style="margin-top:14px">動画が送られる時間帯</h3>${bars(hr, { unit: '本' })}</div>
      <div class="card st-card"><h3>アプリが開かれる時間帯</h3>${bars(hrApp, { unit: '回' })}
        <h3 style="margin-top:14px">レッスンが読まれるまでの時間</h3>
        <div class="st-nums"><div><span>24時間以内に既読</span><b>${read24 ?? '—'}${read24 != null ? '<small>%</small>' : ''}</b></div><div><span>読まれるまで（中央値）</span><b>${lag.length ? r1(med(lag.map((v) => v.h))) : '—'}${lag.length ? '<small>時間</small>' : ''}</b></div></div>
        <p class="muted small">送った時間帯ごとの、読まれるまでの時間（中央値）</p>${bars(lagBySent, { unit: '時間', total: 0 })}</div>
    </div>

    ${sec('練習量とスコアの伸び', 'ドリルの練習の記録（月あたりの日数）で分けて比較')}
    <div class="card st-card">${pRows.some((x) => x.n) ? `<div class="bars">${pRows.map((x) => `<div class="bar-row"><span class="bar-l">${x.l}</span><span class="bar-v wide">${x.n ? `平均 <b>${x.avg}</b> 打縮んだ<small>${x.n}名</small>` : '<small>対象の会員なし</small>'}</span></div>`).join('')}</div>` : '<p class="muted small">スコアを4回以上記録した会員が増えると表示されます</p>'}
      <p class="muted small">「練習する人ほど伸びている」ことが分かれば、宣伝や練習の声かけに使えます。</p></div>

    ${sec('目標の達成')}
    <div class="rp-grid">${tile('目標スコアを決めている会員', withGoal.length, '名')}${tile('達成した会員', achieved.length, '名')}${tile('達成率', withGoal.length ? Math.round(achieved.length / withGoal.length * 100) : null, '%', '目標（例：90切り）とベストスコアを比較')}</div>

    ${sec('多い悩み（診断の分類）', `${rangeLabel}・分類したレッスン ${tagged}件`)}
    <div class="card st-card">${bars([...diagCount].sort((a, b) => b[1] - a[1]).slice(0, 15), { unit: '件', total: tagged || 0, empty: 'レッスンを作るときに「診断の分類」を選ぶと集計されます' })}</div>

    ${sec('撮影と送信', rangeLabel)}
    <div class="rp-grid">${tile('SwingFrameで撮影', sm.length ? Math.round(sfx.length / sm.length * 100) : null, '%', `${sm.length}本のうち ${sfx.length}本`)}${tile('撮影した本数（その日）', sfx.filter((x) => x.takes != null).length ? r1(avg(sfx.filter((x) => x.takes != null).map((x) => x.takes))) : null, '本', '送るまでに撮った平均')}${tile('編集してから送った', sfx.length ? Math.round(sfx.filter((x) => x.edited).length / sfx.length * 100) : null, '%', 'カット・書き込み')}
      ${tile('アップロード時間', upSec != null ? r1(upSec) : null, '秒', '平均')}${tile('動画の容量', upMb != null ? r1(upMb) : null, 'MB', '平均')}${tile('アップロードの失敗', fails.length, '回')}</div>
    ${fails.length ? `<div class="card st-card"><h3>最近の失敗</h3>${fails.slice(-5).reverse().map((e) => `<div class="st-comment"><p class="small">${esc(e.name)}</p><span class="muted small">${esc(nameOf[e.member_id] || '')}・${fmtShort(e.created_at)}</span></div>`).join('')}</div>` : ''}

    ${sec('よく使われる画面', rangeLabel)}
    <div class="card st-card">${bars(screenRows, { unit: '回', total: 0, empty: 'まだ記録がありません' })}<p class="muted small">右は、その画面を開いた会員の人数です。</p></div>

    <div class="st-two">
      <div>${sec('用語集で見つからなかった言葉', rangeLabel)}
        <div class="card st-card">${misses.length ? `<div class="st-tags">${misses.map(([w, n]) => `<span class="pill">${esc(w)}${n > 1 ? ` ×${n}` : ''}</span>`).join(' ')}</div><p class="muted small">用語集に追加すると便利な言葉の候補です。</p>` : '<p class="muted small">まだ記録がありません</p>'}</div></div>
      <div>${sec('アプリのエラー', rangeLabel)}
        <div class="card st-card"><p class="small" style="margin:0 0 8px">合計 <b>${errs.length}</b> 回（${new Set(errs.map((e) => e.member_id)).size}名）</p>
          ${errRows.length ? bars(errRows, { unit: '回', total: 0 }) : '<p class="muted small">エラーは記録されていません</p>'}</div></div>
    </div>

    ${sec('天気と練習', '名古屋の雨量（1mm以上を雨の日）とドリルの練習の記録')}
    <div class="card st-card">${wx ? `<div class="st-nums"><div><span>晴れ・くもりの日</span><b>${wx.pd ?? '—'}<small>件／日</small></b><small class="muted">${wx.dry}日</small></div><div><span>雨の日</span><b>${wx.pr ?? '—'}<small>件／日</small></b><small class="muted">${wx.rain}日</small></div></div>
      <p class="muted small">1日あたりの練習の記録の数です。雨の日に減るなら、雨の日向けの自宅練習ドリルを用意すると続けやすくなります。</p>` : '<p class="muted small">天気のデータを取得できませんでした（期間が短すぎるか、通信の問題です）</p>'}</div>`;
}

// 統計をプランごとに見る（会員の今のプランで分ける。退会した人は最後のプラン）
const PLAN_NONE = 'none';
function statsPlanIds(people) {
  const plan = state.statsPlan || '';
  if (!plan) return null;
  return new Set(people.filter((p) => (p.plan || PLAN_NONE) === plan).map((p) => p.id));
}
function planChips(people) {
  const cur = state.statsPlan || '';
  const counts = countBy(people, (p) => p.plan || PLAN_NONE);
  const opts = [['', 'すべてのプラン', people.length], ...PLANS.filter((pl) => counts.get(pl.id)).map((pl) => [pl.id, pl.name, counts.get(pl.id)]), ...(counts.get(PLAN_NONE) ? [[PLAN_NONE, 'プラン未設定', counts.get(PLAN_NONE)]] : [])];
  return `<div class="filter-chips st-plan" role="group" aria-label="プランで分ける">${opts.map(([k, l, n]) => `<button type="button" data-action="stats-plan" data-plan="${k}" class="${cur === k ? 'on' : ''}" aria-pressed="${cur === k}">${esc(l)}<small>${n}名</small></button>`).join('')}</div>
    ${cur ? '<p class="muted small" style="margin:-4px 0 10px">選んだプランの会員（今のプラン。退会した人は最後のプラン）だけで集計しています。ホームページの表示・広告費は全体の数字です。</p>' : ''}`;
}

async function viewStats() {
  const range = STATS_RANGES.some(([k]) => k === state.statsRange) ? state.statsRange : '6m';
  const sinceD = range === 'all' ? new Date(2000, 0, 1) : new Date(new Date().getFullYear(), new Date().getMonth() - { '3m': 2, '6m': 5, '12m': 11 }[range], 1);
  const since = sinceD.toISOString(); const sinceYmd = sinceD.toLocaleDateString('sv-SE');
  const soft = (q) => q.then((r) => (r.error ? null : r.data || []));
  let [people, events, credits, subs, drillLinks, rounds, surveys, ratings, nps, exits, lessons] = await Promise.all([
    must(fetchAll(() => sb.from('profiles').select('id, name, plan, goal, created_at, subscription_status, access_until, cancel_at, last_seen_at').neq('role', 'admin'))),
    must(fetchAll(() => sb.from('membership_events').select('member_id, kind, created_at').order('created_at'))),
    must(fetchAll(() => sb.from('credits').select('member_id, kind, source, granted_on, expires_on, used_at').gte('granted_on', sinceYmd))),
    must(fetchAll(() => sb.from('submissions').select('member_id, club, angle, created_at').gte('created_at', since))),
    must(fetchAll(() => sb.from('lesson_drills').select('drills(title, tags), lessons!inner(created_at, member_id)').gte('lessons.created_at', since))),
    must(fetchAll(() => sb.from('rounds').select('member_id, played_on, score, holes').eq('holes', 18).order('played_on'))),
    soft(fetchAll(() => sb.from('member_survey').select('*'))),
    soft(fetchAll(() => sb.from('lesson_ratings').select('lesson_id, member_id, rating, comment, created_at').gte('created_at', since).order('created_at', { ascending: false }))),
    soft(fetchAll(() => sb.from('nps_responses').select('member_id, month, score, comment, created_at').gte('month', sinceYmd).order('month', { ascending: false }))),
    soft(fetchAll(() => sb.from('exit_reasons').select('member_id, reasons, comment, source, created_at').gte('created_at', since).order('created_at', { ascending: false }))),
    sb.from('lessons').select('id', { count: 'exact', head: true }).gte('created_at', since).then((r) => r.count ?? null),
  ]);
  // その2：時間帯・季節・練習・集客・機能の利用など
  const y1 = new Date(new Date().getFullYear(), new Date().getMonth() - 11, 1);
  let [lessonTimes, diagRows, subMeta, practiceAll, subs12, srcRows, siteEv, adRows, appEv] = await Promise.all([
    must(fetchAll(() => sb.from('lessons').select('member_id, created_at, read_at').gte('created_at', since))),
    soft(fetchAll(() => sb.from('lessons').select('member_id, diag_tags').gte('created_at', since))),
    soft(fetchAll(() => sb.from('submissions').select('member_id, created_at, capture_source, takes, edited, upload_ms, file_mb').gte('created_at', since))),
    must(fetchAll(() => sb.from('roadmap_practice').select('member_id, practiced_on').gte('practiced_on', new Date(Math.max(sinceD, Date.now() - 365 * 86400000)).toLocaleDateString('sv-SE')))),
    must(fetchAll(() => sb.from('submissions').select('member_id, created_at').gte('created_at', y1.toISOString()))),
    soft(fetchAll(() => sb.from('signup_sources').select('member_id, source, created_at'))),
    soft(fetchAll(() => sb.from('site_events').select('kind, source, created_at').gte('created_at', since))),
    soft(fetchAll(() => sb.from('ad_spend').select('*').order('month', { ascending: false }))),
    soft(fetchAll(() => sb.from('app_events').select('member_id, kind, name, created_at').gte('created_at', since))),
  ]);
  const weather = await nagoyaWeather(range === 'all' || sinceD < new Date(Date.now() - 365 * 86400000) ? new Date(Date.now() - 365 * 86400000) : sinceD);
  const needSql = [surveys, ratings, nps, exits].some((x) => x === null);
  const needSql2 = [diagRows, subMeta, srcRows, siteEv, adRows, appEv].some((x) => x === null);
  const allPeople = people;
  const ids = statsPlanIds(people);
  if (ids) {
    const F = (a) => (a ? a.filter((x) => ids.has(x.member_id)) : a);
    people = people.filter((p) => ids.has(p.id));
    [events, credits, subs, rounds, surveys, ratings, nps, exits, lessonTimes, diagRows, subMeta, practiceAll, subs12, srcRows, appEv] = [events, credits, subs, rounds, surveys, ratings, nps, exits, lessonTimes, diagRows, subMeta, practiceAll, subs12, srcRows, appEv].map(F);
    drillLinks = drillLinks.filter((x) => ids.has(x.lessons?.member_id));
    lessons = lessonTimes.length;
  }
  const nameOf = Object.fromEntries(people.map((p) => [p.id, p.name || '（名前なし）']));
  const active = people.filter(isActive);
  const now = new Date();

  // 1. 売上の見込み
  const planRows = [...countBy(active, (p) => p.plan || 'none')]
    .map(([k, n]) => [k === 'none' ? 'プラン未設定' : planLabel(k), n, PLAN_MONTHLY_YEN[k] ? yen(PLAN_MONTHLY_YEN[k] * n) : '']).sort((a, b) => b[1] - a[1]);
  const mrr = active.reduce((t, p) => t + (PLAN_MONTHLY_YEN[p.plan] || 0), 0);

  // 2. 継続（契約の開始〜終了）
  const byMember = new Map();
  events.forEach((e) => { if (!byMember.has(e.member_id)) byMember.set(e.member_id, []); byMember.get(e.member_id).push(e); });
  const stints = [];
  byMember.forEach((list, id) => {
    let start = null;
    list.forEach((e) => {
      if (e.kind === 'start' && !start) start = new Date(e.created_at);
      if (e.kind === 'stop' && start) { stints.push({ id, start, end: new Date(e.created_at) }); start = null; }
    });
    if (start) stints.push({ id, start, end: null });
  });
  const tenureM = (s) => ((s.end || now) - s.start) / (30.44 * 86400000);
  const ended = stints.filter((s) => s.end && s.end >= sinceD);
  const avg = (a) => (a.length ? a.reduce((t, x) => t + x, 0) / a.length : null);
  const avgTenureAll = avg(stints.map(tenureM)); const avgTenureEnded = avg(ended.map(tenureM));
  const TEN_BINS = [['1か月以内', 0, 1], ['2か月目', 1, 2], ['3か月目', 2, 3], ['4か月目', 3, 4], ['5〜6か月目', 4, 6], ['7〜12か月目', 6, 12], ['13か月目以降', 12, 1e9]];
  const tenureRows = TEN_BINS.map(([l, a, b]) => [l, ended.filter((s) => tenureM(s) >= a && tenureM(s) < b).length]);

  // 3. 権利の消化（付与された月から何か月目に使ったか）
  const creditStats = (kind) => {
    const list = credits.filter((c) => c.kind === kind);
    const used = list.filter((c) => c.used_at);
    const expired = list.filter((c) => !c.used_at && c.expires_on < today());
    const live = list.filter((c) => !c.used_at && c.expires_on >= today());
    const lag = (c) => monthsBetween(new Date(`${c.granted_on}T00:00:00`), new Date(c.used_at));
    const days = used.map((c) => (new Date(c.used_at) - new Date(`${c.granted_on}T00:00:00`)) / 86400000);
    const rows = [0, 1, 2, 3, 4, 5, 6].map((m) => [m === 0 ? '付与された月' : m === 1 ? '翌月' : `${m}か月後`, used.filter((c) => (m === 6 ? lag(c) >= 6 : lag(c) === m)).length]);
    rows.push(['使わずに期限切れ', expired.length, '', 'muted']);
    const closed = used.length + expired.length;
    return { list, used, expired, live, rows, avgDays: avg(days), rate: closed ? Math.round(used.length / closed * 100) : null, sameMonth: used.length ? Math.round(used.filter((c) => lag(c) === 0).length / used.length * 100) : null };
  };
  const cv = creditStats('video'); const cm = creditStats('meeting');
  const firstFree = credits.filter((c) => c.source === 'first_free' && c.used_at);
  const firstFreeDays = avg(firstFree.map((c) => (new Date(c.used_at) - new Date(`${c.granted_on}T00:00:00`)) / 86400000));
  const creditBlock = (label, s) => `<div class="card st-card"><h3>${label}</h3>
    <div class="st-nums"><div><span>使った</span><b>${s.used.length}<small>回</small></b></div><div><span>期限切れ</span><b>${s.expired.length}<small>回</small></b></div><div><span>今使える残り</span><b>${s.live.length}<small>回</small></b></div>
      <div><span>消化率</span><b>${s.rate ?? '—'}${s.rate != null ? '<small>%</small>' : ''}</b></div><div><span>付与から使うまで</span><b>${s.avgDays != null ? Math.round(s.avgDays) : '—'}${s.avgDays != null ? '<small>日（平均）</small>' : ''}</b></div></div>
    <p class="muted small">付与された月から、何か月目に使ったか</p>${bars(s.rows, { unit: '回' })}</div>`;

  // 4. スコアの伸び（18ホールを4回以上記録した会員：最初の数回と最近の数回の平均を比べる）
  const rByM = new Map(); rounds.forEach((r) => { if (!rByM.has(r.member_id)) rByM.set(r.member_id, []); rByM.get(r.member_id).push(r.score); });
  const growth = [...rByM.entries()].filter(([, a]) => a.length >= 4).map(([id, a]) => {
    const k = Math.min(3, Math.floor(a.length / 2));
    return { id, before: avg(a.slice(0, k)), after: avg(a.slice(-k)), n: a.length };
  }).map((g) => ({ ...g, diff: g.before - g.after }));
  const avgGrowth = avg(growth.map((g) => g.diff));
  const improved = growth.filter((g) => g.diff > 0).length;

  // 5. 動画・ドリルの傾向
  const clubRows = [...countBy(subs, (s) => s.club)].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const angleRows = [...countBy(subs, (s) => s.angle)].sort((a, b) => b[1] - a[1]);
  const tagRows = [...countBy(drillLinks.flatMap((x) => x.drills?.tags || []), (t) => t)].sort((a, b) => b[1] - a[1]).slice(0, 10);
  const drillRows = [...countBy(drillLinks, (x) => x.drills?.title)].sort((a, b) => b[1] - a[1]).slice(0, 8);

  // 6. 辞めそうな人（声かけリスト）
  const lastSub = new Map(); subs.forEach((s) => { if (!lastSub.has(s.member_id) || lastSub.get(s.member_id) < s.created_at) lastSub.set(s.member_id, s.created_at); });
  const liveBy = countBy(credits.filter((c) => !c.used_at && c.expires_on >= today()), (c) => c.member_id);
  const soonBy = countBy(credits.filter((c) => !c.used_at && c.expires_on >= today() && c.expires_on <= isoDaysFrom(31).slice(0, 10)), (c) => c.member_id);
  const risk = active.filter((p) => !p.cancel_at).map((p) => {
    const flags = [];
    const seen = p.last_seen_at || null;
    if (seen && daysAgo(seen) >= 14) flags.push(`${daysAgo(seen)}日アプリを開いていない`);
    if (daysAgo(p.created_at) >= 45 && !lastSub.get(p.id)) flags.push('45日以上動画を送っていない');
    else if (lastSub.get(p.id) && daysAgo(lastSub.get(p.id)) >= 45) flags.push(`${daysAgo(lastSub.get(p.id))}日動画を送っていない`);
    if ((liveBy.get(p.id) || 0) >= 3) flags.push(`権利が${liveBy.get(p.id)}回残っている`);
    if (soonBy.get(p.id)) flags.push(`${soonBy.get(p.id)}回分の期限が1か月以内`);
    return { p, flags };
  }).filter((x) => x.flags.length).sort((a, b) => b.flags.length - a.flags.length);

  // 7. 満足度
  const rt = ratings || []; const np = nps || []; const ex = exits || []; const sv = surveys || [];
  const good = rt.length ? Math.round(rt.filter((r) => r.rating === 3).length / rt.length * 100) : null;
  const npsOf = (list) => (list.length ? Math.round((list.filter((x) => x.score >= 9).length - list.filter((x) => x.score <= 6).length) / list.length * 100) : null);
  const npsMonths = [...new Set(np.map((x) => x.month))].sort().reverse().slice(0, 6);
  const svActive = sv.filter((s) => people.some((p) => p.id === s.member_id));
  const prefRows = [...countBy(sv, (s) => s.prefecture)].sort((a, b) => b[1] - a[1]).slice(0, 8);

  const chip = ([k, l]) => `<button type="button" data-action="stats-range" data-range="${k}" class="${range === k ? 'on' : ''}" aria-pressed="${range === k}">${l}</button>`;
  const sec = (title, sub = '') => `<div class="section-title"><h2>${title}</h2>${sub ? `<span class="muted small">${sub}</span>` : ''}</div>`;
  const tile = (label, val, unit = '', note = '') => `<div class="rp-card"><span>${label}</span><b>${val ?? '—'}${val != null && unit ? `<small>${unit}</small>` : ''}</b>${note ? `<small class="muted">${note}</small>` : ''}</div>`;
  const rangeLabel = STATS_RANGES.find(([k]) => k === range)[1];
  return header('統計') + `<div class="content wide stats">
    ${statsTabs('stats')}
    <p class="page-lead">会員の動きを期間でまとめて、事業の判断に使うページです。1か月ごとの数字は「月のまとめ」にあります。</p>
    ${planChips(allPeople)}
    <div class="filter-chips st-range" role="group" aria-label="集計する期間">${STATS_RANGES.map(chip).join('')}<span class="muted small">期間：${range === 'all' ? 'これまですべて' : `${fmtDate(sinceYmd)} から今日まで`}</span></div>
    ${needSql ? '<div class="notice">アンケート・評価・すすめたい度・退会理由の集計には、データベースの更新（supabase/migrations/20261026000000_stats.sql の実行）が必要です。</div>' : ''}

    ${sec('売上の見込み', '今の契約から計算（料金は仮）')}
    <div class="rp-grid">${tile('契約中', active.length, '名')}${tile('月の売上の見込み', mrr ? yen(mrr) : null)}${tile('1人あたり', active.length && mrr ? yen(mrr / active.length) : null)}</div>
    <div class="card st-card"><h3>プラン別の人数</h3>${bars(planRows, { unit: '名' })}<p class="muted small">12か月上達プログラムは 88,000円 ÷ 10か月 で月あたりに直しています。追加の動画・ミーティング（都度払い）は入っていません。</p></div>

    ${sec('継続', '契約の開始・終了の記録から計算')}
    <div class="rp-grid">${tile('平均の在籍期間', avgTenureAll != null ? Math.round(avgTenureAll * 10) / 10 : null, 'か月', '今も続けている人を含む')}${tile('辞めた人の在籍期間', avgTenureEnded != null ? Math.round(avgTenureEnded * 10) / 10 : null, 'か月', `${rangeLabel}に辞めた ${ended.length}名の平均`)}</div>
    <div class="card st-card"><h3>何か月目で辞めたか</h3>${bars(tenureRows, { unit: '名', empty: 'この期間に辞めた人はいません' })}<p class="muted small">辞める人が多い月の前に、ミーティングやお祝いで声をかけるのが効果的です。</p></div>

    ${sec('動画・ミーティングの権利の消化', `${rangeLabel}に付与された権利`)}
    <div class="st-two">${creditBlock('動画の権利', cv)}${creditBlock('ミーティングの権利', cm)}</div>
    ${firstFree.length ? `<p class="small">初回無料ミーティングは、付与から平均 <b>${Math.round(firstFreeDays)}日</b> で使われています（${firstFree.length}名）。</p>` : ''}

    ${sec('スコアの伸び', '18ホールを4回以上記録した会員')}
    <div class="rp-grid">${tile('対象の会員', growth.length, '名')}${tile('平均で縮んだ打数', avgGrowth != null ? Math.round(avgGrowth * 10) / 10 : null, '打', '最初の数回と最近の数回の平均を比較')}${tile('スコアが縮んだ人', growth.length ? Math.round(improved / growth.length * 100) : null, '%', `${improved}名`)}</div>
    ${growth.length ? `<div class="card st-card"><h3>伸びた会員</h3>${bars(growth.filter((g) => g.diff > 0).sort((a, b) => b.diff - a.diff).slice(0, 8).map((g) => [nameOf[g.id] || '（退会済み）', Math.round(g.diff * 10) / 10, `${Math.round(g.before)}→${Math.round(g.after)}`]), { unit: '打', total: 0 })}</div>` : ''}

    ${sec('動画とドリルの傾向', rangeLabel)}
    <div class="st-two">
      <div class="card st-card"><h3>送られた動画（クラブ別）</h3>${bars(clubRows, { unit: '本' })}<h3 style="margin-top:14px">撮影方向</h3>${bars(angleRows, { unit: '本' })}</div>
      <div class="card st-card"><h3>レッスンで使ったドリル（タグ別）</h3>${bars(tagRows, { unit: '回' })}<h3 style="margin-top:14px">よく使ったドリル</h3>${bars(drillRows, { unit: '回' })}</div>
    </div>

    ${sec('声をかけたい会員', '辞める前ぶれが出ている契約中の会員')}
    <div class="card">${risk.length ? risk.slice(0, 15).map(({ p, flags }) => `<a class="list-item risk-row" href="#/admin/member/${p.id}"><b>${esc(p.name || '（名前なし）')}</b><span>${flags.map((f) => `<span class="pill warn">${esc(f)}</span>`).join(' ')}</span></a>`).join('')
      : '<p class="muted small" style="margin:0">今は目立った前ぶれのある会員はいません。</p>'}
      <p class="muted small" style="margin:8px 0 0">目安：14日以上アプリを開いていない／45日以上動画を送っていない／権利が3回以上残っている／期限が1か月以内の権利がある</p></div>

    ${sec('満足度', rangeLabel)}
    <div class="rp-grid">${tile('レッスンの評価', rt.length, '件', lessons ? `送ったレッスン ${lessons}件のうち` : '')}${tile('「役に立った」', good, '%')}${tile('すすめたい度（NPS）', npsOf(np.filter((x) => x.month === npsMonths[0])), '', npsMonths[0] ? `${npsMonths[0].slice(0, 7).replace('-', '年')}月・${np.filter((x) => x.month === npsMonths[0]).length}名が回答` : 'まだ回答がありません')}</div>
    <div class="st-two">
      <div class="card st-card"><h3>レッスンの評価</h3>${bars(RATINGS.map(([v, ic, l]) => [`${ic} ${l}`, rt.filter((r) => r.rating === v).length]), { unit: '件' })}
        ${rt.filter((r) => r.comment).slice(0, 5).map((r) => `<div class="st-comment"><p>${esc(r.comment)}</p><a class="muted small" href="#/admin/member/${r.member_id}">${esc(nameOf[r.member_id] || '')}・${fmtDate(r.created_at)} ›</a></div>`).join('')}</div>
      <div class="card st-card"><h3>すすめたい度（月ごと）</h3>${npsMonths.length ? `<div class="bars">${npsMonths.map((m) => { const l = np.filter((x) => x.month === m); return `<div class="bar-row"><span class="bar-l">${m.slice(0, 7).replace('-', '年')}月</span><span class="bar-v wide">NPS <b>${npsOf(l)}</b><small>平均 ${Math.round(avg(l.map((x) => x.score)) * 10) / 10}点・${l.length}名</small></span></div>`; }).join('')}</div>` : '<p class="muted small">まだ回答がありません</p>'}
        <p class="muted small">NPS＝（9〜10点の人の割合）−（0〜6点の人の割合）。0より上なら「すすめたい人」が多い状態です。</p>
        ${np.filter((x) => x.comment).slice(0, 5).map((x) => `<div class="st-comment"><p><b>${x.score}点</b> ${esc(x.comment)}</p><span class="muted small">${esc(nameOf[x.member_id] || '')}</span></div>`).join('')}</div>
    </div>

    ${sec('退会の理由', `${rangeLabel}・${ex.length}件`)}
    <div class="card st-card">${bars(EXIT_REASONS.map(([v, l]) => [l, ex.filter((x) => x.reasons.includes(v)).length]), { unit: '件', total: ex.length, empty: 'まだ記録がありません' })}
      ${ex.filter((x) => x.comment).slice(0, 5).map((x) => `<div class="st-comment"><p>${esc(x.comment)}</p><span class="muted small">${fmtDate(x.created_at)}・${x.source === 'staff' ? 'スタッフが記録' : '会員の回答'}</span></div>`).join('')}</div>

    ${statsMore({ range, sinceD, people, active, events, stints, avgTenureAll, mrr, subs, rounds, growth, lessonTimes, diagRows, subMeta, practiceAll, subs12, srcRows, siteEv, adRows, appEv, weather, sv, nameOf, rangeLabel, sec, tile, needSql2 })}

    ${sec('会員のプロフィール（アンケート）', `回答 ${sv.length}名${people.length ? `／登録 ${people.length}名` : ''}`)}
    <div class="st-two">
      <div class="card st-card"><h3>何で知ったか</h3>${bars(optRows('referral', sv), { unit: '名' })}
        <h3 style="margin-top:14px">店舗の利用</h3>${bars(optRows('store_use', sv), { unit: '名' })}</div>
      <div class="card st-card"><h3>年代</h3>${bars(optRows('age_band', sv), { unit: '名' })}
        <h3 style="margin-top:14px">お住まい</h3>${bars(prefRows, { unit: '名' })}</div>
      <div class="card st-card"><h3>ゴルフ歴</h3>${bars(optRows('golf_years', sv), { unit: '名' })}</div>
      <div class="card st-card"><h3>入会時のスコア</h3>${bars(optRows('score_band', sv), { unit: '名' })}</div>
    </div>
    <p class="muted small">契約中の会員で回答した人：${svActive.filter((s) => active.some((p) => p.id === s.member_id)).length}名／${active.length}名</p>
  </div>` + adminNav('admin/stats');
}

async function viewReport(ym) {
  const now = new Date();
  const [y, mo] = /^\d{4}-\d{2}$/.test(ym || '') ? ym.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1];
  const from = new Date(y, mo - 1, 1); const to = new Date(y, mo, 1); const pFrom = new Date(y, mo - 2, 1);
  const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  let [people, events, subs, lessons, meetings, practice, rounds] = await Promise.all([
    must(fetchAll(() => sb.from('profiles').select('id, role, plan, created_at, subscription_status, access_until, best_score, avg_score').neq('role', 'admin'))),
    must(fetchAll(() => sb.from('membership_events').select('member_id, kind, created_at'))),
    must(fetchAll(() => sb.from('submissions').select('member_id, created_at, reviewed_at, status').gte('created_at', pFrom.toISOString()).lt('created_at', to.toISOString()))),
    must(fetchAll(() => sb.from('lessons').select('member_id, created_at, read_at').gte('created_at', pFrom.toISOString()).lt('created_at', to.toISOString()))),
    must(fetchAll(() => sb.from('meetings').select('member_id, status, scheduled_at').gte('scheduled_at', pFrom.toISOString()).lt('scheduled_at', to.toISOString()))),
    must(fetchAll(() => sb.from('roadmap_practice').select('member_id, practiced_on').gte('practiced_on', pFrom.toLocaleDateString('sv-SE')).lt('practiced_on', to.toLocaleDateString('sv-SE')))),
    must(fetchAll(() => sb.from('rounds').select('id, member_id, played_on, created_at, score, holes'))),
  ]);
  const allPeople = people;
  const ids = statsPlanIds(people);
  if (ids) {
    const F = (a) => a.filter((x) => ids.has(x.member_id));
    people = people.filter((p) => ids.has(p.id));
    [events, subs, lessons, meetings, practice, rounds] = [events, subs, lessons, meetings, practice, rounds].map(F);
  }
  const ms = (iso) => new Date(iso).getTime();
  const subActive = (p) => ['active', 'trialing'].includes(p.subscription_status);
  // 利用期限が切れた会員は、期限の翌日に「終了」したものとして数える
  const expired = people.filter((p) => !subActive(p) && p.access_until && p.access_until < today())
    .map((p) => ({ member_id: p.id, kind: 'stop', created_at: new Date(`${p.access_until}T23:59:59`).toISOString() }));
  const allEvents = [...events, ...expired];
  const activeNow = people.filter(isActive).length;
  const best = findCelebrations(rounds, people, new Set(), Infinity).filter((c) => c.tags.some(([k]) => k === 'best'));
  const calc = (a, b) => {
    const A = a.getTime();
    const inR = (iso) => iso && ms(iso) >= A && ms(iso) < b.getTime();
    const aY = a.toLocaleDateString('sv-SE'); const bY = b.toLocaleDateString('sv-SE');
    const inD = (ymd) => ymd && ymd >= aY && ymd < bY;
    const after = (iso) => ms(iso) >= A;
    const starts = allEvents.filter((e) => e.kind === 'start' && inR(e.created_at));
    const stops = allEvents.filter((e) => e.kind === 'stop' && inR(e.created_at));
    const atStart = activeNow - allEvents.filter((e) => e.kind === 'start' && after(e.created_at)).length + allEvents.filter((e) => e.kind === 'stop' && after(e.created_at)).length;
    const s = subs.filter((x) => inR(x.created_at));
    const replied = s.filter((x) => x.reviewed_at);
    const hrs = replied.map((x) => (ms(x.reviewed_at) - ms(x.created_at)) / 3600000);
    const l = lessons.filter((x) => inR(x.created_at));
    const mt = meetings.filter((x) => inR(x.scheduled_at));
    const done = mt.filter((x) => x.status === 'done').length; const noShow = mt.filter((x) => x.status === 'no_show').length;
    const pr = practice.filter((x) => inD(x.practiced_on));
    const prMembers = new Set(pr.map((x) => x.member_id)).size;
    return {
      starts: starts.length, stops: new Set(stops.map((e) => e.member_id)).size, atStart: Math.max(0, atStart),
      keep: atStart > 0 ? Math.max(0, Math.round((1 - new Set(stops.map((e) => e.member_id)).size / atStart) * 100)) : null,
      signups: people.filter((p) => inR(p.created_at)).length,
      subs: s.length, pending: s.length - replied.length,
      avgReply: hrs.length ? Math.round(hrs.reduce((t, h) => t + h, 0) / hrs.length * 10) / 10 : null,
      inTarget: hrs.length ? Math.round(hrs.filter((h) => h <= REPLY_TARGET_H).length / hrs.length * 100) : null,
      lessons: l.length, readRate: l.length ? Math.round(l.filter((x) => x.read_at).length / l.length * 100) : null,
      done, noShow, canceled: mt.filter((x) => x.status === 'canceled').length,
      meetRate: done + noShow ? Math.round(done / (done + noShow) * 100) : null,
      practiceDays: new Set(pr.map((x) => `${x.member_id}:${x.practiced_on}`)).size, prMembers,
      rounds: rounds.filter((r) => inD(r.played_on)).length,
      bests: best.filter((c) => inD(c.r.played_on)).length,
    };
  };
  const c = calc(from, to); const p = calc(pFrom, from);
  // 前の月との差（better：増えると良い 'up'／減ると良い 'down'）
  const diff = (k, unit = '', better = 'up') => {
    if (c[k] == null || p[k] == null) return '';
    const d = Math.round((c[k] - p[k]) * 10) / 10;
    if (!d) return '<small class="rp-d">前月と同じ</small>';
    const good = (d > 0) === (better === 'up');
    return `<small class="rp-d ${good ? 'up' : 'down'}">前月より ${d > 0 ? '+' : ''}${d}${unit}</small>`;
  };
  const card = (label, val, unit, k, dUnit = unit, better = 'up', note = '') => `<div class="rp-card"><span>${label}</span><b>${val ?? '—'}${val != null ? `<small>${unit}</small>` : ''}</b>${k ? diff(k, dUnit, better) : ''}${note ? `<small class="muted">${note}</small>` : ''}</div>`;
  const prevKey = key(pFrom); const nextKey = key(to);
  const isCurrent = key(from) === key(now);
  const curKey = key(now);
  const recent = Array.from({ length: 12 }, (_, i) => key(new Date(now.getFullYear(), now.getMonth() - i, 1)));
  return header('統計') + `<div class="content wide">
    ${statsTabs('report')}
    ${planChips(allPeople)}
    <div class="rp-pick">
      <label class="rp-pick-in">月を選ぶ<input type="month" data-report-month value="${key(from)}" max="${curKey}" aria-label="見たい月を選ぶ"></label>
      <div class="rp-chips" role="group" aria-label="最近の月">${recent.map((k) => `<a href="#/admin/report/${k}" class="${k === key(from) ? 'on' : ''}"${k === key(from) ? ' aria-current="true"' : ''}>${k.slice(0, 4) !== String(now.getFullYear()) ? `${k.slice(2, 4)}年` : ''}${Number(k.slice(5))}月</a>`).join('')}</div>
    </div>
    <div class="rp-month">
      <a class="btn btn-sm btn-sub" href="#/admin/report/${prevKey}" aria-label="前の月">‹ 前の月</a>
      <b>${y}年${mo}月${isCurrent ? '<small>（今日まで）</small>' : ''}</b>
      ${to.getTime() <= Date.now() ? `<a class="btn btn-sm btn-sub" href="#/admin/report/${nextKey}" aria-label="次の月">次の月 ›</a>` : '<span class="rp-sp"></span>'}
    </div>
    <div class="section-title"><h2>会員</h2></div>
    <div class="rp-grid">
      ${card('契約中（今）', activeNow, '名', '', '', 'up')}
      ${card('入会（契約開始）', c.starts, '名', 'starts', '名')}
      ${card('退会・期限切れ', c.stops, '名', 'stops', '名', 'down')}
      ${card('継続率', c.keep, '%', 'keep', 'pt', 'up', c.atStart ? `月初の契約 ${c.atStart}名のうち` : '')}
      ${card('新規登録', c.signups, '名', 'signups', '名')}
    </div>
    <div class="section-title"><h2>動画とレッスン</h2></div>
    <div class="rp-grid">
      ${card('提出された動画', c.subs, '本', 'subs', '本')}
      ${card('平均の返信時間', c.avgReply, '時間', 'avgReply', '時間', 'down')}
      ${card(`${REPLY_TARGET_H}時間以内の返信`, c.inTarget, '%', 'inTarget', 'pt', 'up', c.pending ? `未対応 ${c.pending}本` : '')}
      ${card('送ったレッスン', c.lessons, '件', 'lessons', '件')}
      ${card('レッスンの既読率', c.readRate, '%', 'readRate', 'pt')}
    </div>
    <div class="section-title"><h2>ミーティング</h2></div>
    <div class="rp-grid">
      ${card('実施', c.done, '回', 'done', '回')}
      ${card('欠席', c.noShow, '回', 'noShow', '回', 'down')}
      ${card('キャンセル', c.canceled, '回', 'canceled', '回', 'down')}
      ${card('実施率', c.meetRate, '%', 'meetRate', 'pt', 'up', '実施 ÷（実施＋欠席）')}
    </div>
    <div class="section-title"><h2>練習とスコア</h2></div>
    <div class="rp-grid">
      ${card('練習の記録', c.practiceDays, '日', 'practiceDays', '日', 'up', `記録した会員 ${c.prMembers}名`)}
      ${card('ラウンド', c.rounds, '回', 'rounds', '回')}
      ${card('ベストスコア更新', c.bests, '回', 'bests', '回')}
    </div>
    <p class="muted small" style="margin-top:16px">※ 入会・退会・継続率は、この機能を入れた日（データベースの設定を実行した日）からの記録で計算します。それより前の入会は「登録日」で数えています。${isCurrent ? '今月の数字は今日までの集計です。' : ''}</p>
  </div>` + adminNav('admin/stats');
}

// 新規（提出動画から / 会員から）または既存レッスンの編集
// レッスンの書きかけ（この端末に自動で保存。公開・更新したら消す）
const LESSON_FIELDS = ['lesson_date', 'title', 'point', 'feedback', 'practice', 'video_url', 'coach_video_path'];
const lessonDraftKey = ({ id, submission, member }) => `atg-draft:lesson:${id || (submission ? `s:${submission}` : `m:${member}`)}`;
const readDraft = (key) => { try { return JSON.parse(local.get(key) || 'null'); } catch { return null; } };
let draftTimer;
function saveLessonDraft(f) {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const d = { at: new Date().toISOString() };
    LESSON_FIELDS.forEach((n) => { d[n] = f.elements[n]?.value ?? ''; });
    // 保存の途中でレッスンの番号が付いても、同じ書きかけに保存し続ける
    local.set(f.dataset.draftKey || (f.dataset.draftKey = lessonDraftKey(f.dataset)), JSON.stringify(d));
    const st = document.getElementById('draft-status');
    if (st) st.textContent = `書きかけを自動保存しました（${new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}）`;
  }, 500);
}

// レッスン作成画面の横に出す、その会員の情報（前回までのレッスン・ドリル・カルテ・メモ・スコア・課題）
async function memberBrief(memberId, name, exceptLesson) {
  const [past, karte, roadmap, notes, rounds, tasks, chart] = await Promise.all([
    must(sb.from('lessons').select('id, lesson_date, title, point, practice, read_at').eq('member_id', memberId).order('lesson_date', { ascending: false }).order('created_at', { ascending: false }).limit(4)),
    sb.from('member_karte').select('*').eq('member_id', memberId).maybeSingle().then((r) => r.data),
    must(sb.from('roadmap_items').select('publish_on, theme, hidden, drills(title)').eq('member_id', memberId).order('publish_on')),
    sb.from('staff_notes').select('body, created_at').eq('member_id', memberId).eq('pinned', true).order('created_at', { ascending: false }).then((r) => r.data || []),
    must(sb.from('rounds').select('played_on, score, holes, course_name').eq('member_id', memberId).order('played_on', { ascending: false })),
    must(sb.from('tasks').select('title, detail, done').eq('member_id', memberId).order('sort_order')),
    sb.from('chart_entries').select('entry_date, kind, next_action, next_done').eq('member_id', memberId).order('entry_date', { ascending: false }).limit(50)
      .then((r) => (r.error ? [] : r.data || []), () => []),
  ]);
  const lessons = past.filter((l) => l.id !== exceptLesson).slice(0, 3);
  const chOpen = chartOpenNext(chart);
  const nowItem = roadmap.filter((r) => !r.hidden && r.publish_on <= today()).at(-1);
  const nextItem = roadmap.find((r) => r.publish_on > today());
  const st = scoreStats(rounds, {});
  const sec = (title, inner) => (inner ? `<div class="mb-sec"><h4>${title}</h4>${inner}</div>` : '');
  const karteRows = ['goals', 'issues', 'body_notes'].map((n) => KARTE_FIELDS.find((k) => k[0] === n)).filter(([n]) => karte?.[n])
    .map(([n, label]) => `<p><span>${label}</span>${esc(karte[n])}</p>`).join('');
  const open = window.innerWidth >= 960 ? ' open' : '';
  return `<details class="card member-brief"${open}><summary><b>${esc(name || '')} さんの情報</b><span class="muted small">書くときの参考に</span></summary>
    ${sec('前回までのレッスン', lessons.map((l) => `<div class="mb-lesson"><div class="between"><b>${fmtDate(l.lesson_date)}　${esc(l.title)}</b><a class="muted small" href="#/admin/lesson/${l.id}">開く</a></div>
      ${l.point ? `<p>ポイント：${esc(l.point)}</p>` : ''}${l.practice ? `<p class="pre muted">${esc(l.practice.split('\n').slice(0, 3).join('\n'))}</p>` : ''}</div>`).join('') || '<p class="muted">まだありません</p>')}
    ${sec('ドリル', nowItem || nextItem ? `${nowItem ? `<p><span>今月</span>${esc(nowItem.drills?.title || nowItem.theme || '未定')}</p>` : ''}${nextItem ? `<p><span>次（${fmtMD(nextItem.publish_on)}）</span>${esc(nextItem.drills?.title || nextItem.theme || '未定')}</p>` : ''}` : '')}
    ${sec('カルテ', `${karte?.focus ? `<p><span>いま取り組んでいる課題</span>${esc(karte.focus)}</p>` : ''}${karte?.policy ? `<p><span>指導方針・申し送り</span>${esc(karte.policy)}</p>` : ''}${chOpen.map((e) => `<p><span>次回対応（${fmtMD(e.entry_date)}）</span>${esc(e.next_action)}</p>`).join('')}`)}
    ${sec('カウンセリングシート', karteRows)}
    ${sec('担当者メモ（固定）', notes.map((n) => `<p class="pre">📌 ${esc(n.body)}</p>`).join(''))}
    ${sec('スコア', st.count ? `<p>ベスト <b>${st.best}</b>・平均 <b>${st.avg}</b>（${st.count}R）</p>${rounds.slice(0, 3).map((r) => `<p class="muted">${fmtDate(r.played_on)} ${esc(r.course_name)} ${r.score}${r.holes === 9 ? '（9H）' : ''}</p>`).join('')}` : '')}
    ${sec('今月の課題', tasks.map((t) => `<p>${t.done ? '✅' : '⬜️'} ${esc(t.title)} <span class="muted">${esc(t.detail)}</span></p>`).join(''))}
    <a class="muted small" href="#/admin/member/${memberId}">会員ページを開く ›</a>
  </details>`;
}

async function viewLessonForm(route) {
  let lesson = { lesson_date: today(), title: '', point: '', feedback: '', practice: '', video_url: '' };
  let memberId; let submission = null;
  if (route[2] === 'new' && route[3] === 's') {
    submission = await must(sb.from('submissions').select('*, profiles!member_id(name)').eq('id', route[4]).maybeSingle());
    if (!submission) return header('レッスン作成', 'admin/inbox') + '<div class="content"><div class="empty">提出が見つかりません</div></div>';
    // この提出動画のレッスンがもうあれば、新しく作らずにそのレッスンを開く（戻るボタンや別のタブで二重に作らないように。⑰）
    const made = await sb.from('lessons').select('id').eq('submission_id', submission.id).limit(1).then((r) => r.data?.[0] || null, () => null);
    if (made) { toast('この提出動画のレッスンはもう作ってあります。そのレッスンを開きました'); go(`admin/lesson/${made.id}`); return ''; }
    memberId = submission.member_id;
    if (claimOn(submission) && !submission.claimed_by && submission.status === 'pending') {
      const now = new Date().toISOString();
      const got = await sb.from('submissions').update({ claimed_by: state.profile.id, claimed_at: now }).eq('id', submission.id).is('claimed_by', null).select('claimed_by, claimed_at').then((r) => r.data || [], () => []);
      if (got.length) Object.assign(submission, got[0], { justClaimed: true });
      else submission = await must(sb.from('submissions').select('*, profiles!member_id(name)').eq('id', route[4]).maybeSingle());
    }
  } else if (route[2] === 'new' && route[3] === 'm') {
    memberId = route[4];
  } else {
    lesson = await must(sb.from('lessons').select('*, submissions(*)').eq('id', route[2]).maybeSingle());
    if (!lesson) return header('レッスン編集', 'admin/members') + '<div class="content"><div class="empty">レッスンが見つかりません</div></div>';
    memberId = lesson.member_id;
    submission = lesson.submissions;
  }
  const softList = (q) => q.then((r) => (r.error ? [] : r.data || []), () => []);
  const [member, urls, library, picked, tpls, focusList, focusLinks] = await Promise.all([
    must(sb.from('profiles').select('id, name').eq('id', memberId).maybeSingle()),
    signedVideoUrls([submission]),
    must(sb.from('drills').select('*').order('created_at', { ascending: false })),
    lesson.id ? must(sb.from('lesson_drills').select('drill_id').eq('lesson_id', lesson.id)) : [],
    sb.from('lesson_templates').select('id, field, title, body').order('title').then((r) => r.data || []),
    softList(sb.from('drill_focus').select('code, position, title').order('sort').order('code')),
    softList(sb.from('drill_focus_links').select('focus_code, drill_id')),
  ]);
  lessonTemplates = tpls;
  const focusOf = focusLinks.reduce((m, x) => m.set(x.drill_id, [...(m.get(x.drill_id) || []), x.focus_code]), new Map());
  const pickedIds = new Set(picked.map((x) => x.drill_id));
  const back = `admin/member/${memberId}/lesson`;
  // 書きかけがあれば復元する
  const dKey = lessonDraftKey({ id: lesson.id, submission: submission?.id, member: memberId });
  const draft = readDraft(dKey);
  const restored = draft && LESSON_FIELDS.some((n) => (draft[n] ?? '') !== (lesson[n] ?? ''));
  if (restored) LESSON_FIELDS.forEach((n) => { lesson[n] = draft[n] ?? lesson[n]; });
  else if (draft) local.del(dKey);
  const brief = await memberBrief(memberId, member?.name, lesson.id);
  const cvUrl = await coachVideoUrl(lesson);
  return header(lesson.id ? 'レッスン編集' : 'レッスン作成', back) + `<div class="content wide"><div class="cols"><div class="col-main">
    <div class="blk" style="--o:0">
    <div class="between"><div class="muted">会員：<b>${esc(member?.name || '')}</b></div><a class="muted small" href="#/admin/templates">テンプレートを管理 ›</a></div>
    ${restored ? `<div class="notice draft-notice">📝 ${esc(fmtShort(draft.at))} の書きかけを復元しました。<button type="button" class="link" data-action="draft-discard" data-key="${esc(dKey)}">書きかけを捨てて元に戻す</button></div>` : ''}
    ${submission && claimOn(submission) && submission.status === 'pending' ? (submission.claimed_by && submission.claimed_by !== state.profile.id
      ? `<div class="notice warn-box">🙋 <b>${esc(staffName(await staffList(), submission.claimed_by))}さんが対応中です</b>（${fmtShort(submission.claimed_at)}〜）。二重に対応しないよう、確認してから進めてください。 ${claimButton(submission)}</div>`
      : submission.justClaimed ? '<div class="notice">🙋 この動画は「あなたが対応中」になりました。ほかのスタッフにもそう表示されます。</div>' : '') : ''}
    ${submission ? `<div class="card"><b>提出動画</b>（${esc(submission.club)} / ${esc(submission.angle)}）${swingVideo(submission, urls, { tools: true })}
        ${submission.question ? `<p class="pre">${esc(submission.question)}</p>` : ''}</div>` : ''}
    </div>
    <div class="blk" style="--o:2">
    <form class="card form" data-form="lesson" data-id="${esc(lesson.id || '')}" data-member="${esc(memberId)}" data-submission="${esc(submission?.id || '')}">
      <label for="lesson_date">日付</label><input id="lesson_date" name="lesson_date" type="date" value="${esc(lesson.lesson_date)}" required>
      <label for="title">タイトル</label><input id="title" name="title" value="${esc(lesson.title)}" maxlength="100" placeholder="例：ドライバーの右プッシュ" required>
      <label for="point">今回の診断（ポイント）</label><input id="point" name="point" value="${esc(lesson.point)}" maxlength="300" placeholder="例：切り返しで上体が先行している">${tplPicker('point')}
      <fieldset class="diag-pick" data-had="${(lesson.diag_tags || []).length ? '1' : ''}"><legend>診断の分類（統計用・複数可・会員には見えません）</legend>
        <div class="sv-chips">${DIAG_TAGS.map((t) => `<label><input type="checkbox" name="diag" value="${esc(t)}" ${(lesson.diag_tags || []).includes(t) ? 'checked' : ''}><span>${esc(t)}</span></label>`).join('')}</div></fieldset>
      <label for="feedback">フィードバック</label><textarea id="feedback" name="feedback" rows="7" maxlength="5000">${esc(lesson.feedback)}</textarea>${tplPicker('feedback')}
      <p class="muted small" style="margin:4px 0 0">空行で段落が分かれます。行の先頭に「・」を付けると箇条書きになり、その直前の短い行（例：ポイント）は見出しになります。</p>
      <label for="practice">次回までの練習</label><textarea id="practice" name="practice" rows="4" maxlength="2000" placeholder="① ハーフスイング 20球&#10;② 7I 30球">${esc(lesson.practice)}</textarea>${tplPicker('practice')}
      <fieldset class="coach-vid" data-had="${lesson.coach_video_path ? '1' : ''}" data-saved="${esc(lesson.coach_video_path || '')}">
        <legend>🎙 音声と線の解説動画（おすすめ）</legend>
        <input type="hidden" name="coach_video_path" value="${esc(lesson.coach_video_path && !lesson.coach_video_deleted_at ? lesson.coach_video_path : '')}">
        <div class="cv-preview">${cvUrl ? coachVideoTag(cvUrl) : ''}</div>
        <div class="cv-status muted small" aria-live="polite"></div>
        ${submission && !submission.video_deleted_at
          ? `<div class="cv-btns"><button type="button" class="btn-sm btn-gold" data-action="rec-open" data-member="${esc(memberId)}" data-title="${esc(`${member?.name || ''}さん　${submission.club} / ${submission.angle}`)}">🎙 ${cvUrl ? '解説動画を作り直す' : '提出動画で解説動画を作る'}</button>
              ${cvUrl ? '<button type="button" class="btn-sm btn-sub" data-action="rec-remove">この解説動画を外す</button>' : ''}</div>
            <p class="muted small" style="margin:6px 0 0">提出動画を再生しながら、線・矢印・円・角度を書き込み、話した声と一緒に録画します。1〜3分がおすすめです（最長10分）。会員は送ってから${COACH_VIDEO_RETENTION_LABEL}見られます。</p>`
          : '<p class="muted small" style="margin:0">提出動画があるレッスンで作れます。</p>'}
      </fieldset>
      <label for="video_url">コーチの解説動画（YouTube・任意）</label><input id="video_url" name="video_url" type="url" value="${esc(lesson.video_url || '')}" placeholder="https://youtu.be/...">
      <fieldset class="drill-pick"><legend>ドリル動画（任意）</legend>
        <div class="between small"><span>ドリル集から選ぶ（<b>${library.length}</b>件）</span><span class="drill-count" id="drill-count" aria-live="polite">選択中 <b>${pickedIds.size}</b>件</span></div>
        ${library.length ? `${focusList.length ? `<label class="small" for="focus-pick">評価項目でしぼる（ドリル対応表）</label>
        <select id="focus-pick" data-focus-pick><option value="">しぼらない（すべて）</option>${focusList.map((x) => `<option value="${esc(x.code)}">${esc(x.code)}${x.position ? `・${esc(x.position)}` : ''}　${esc(x.title)}</option>`).join('')}</select>` : ''}
        ${drillFilter(library)}
        <div class="drill-options">${library.map((d) => `<label class="drill-opt" ${drillSearchAttrs(d)} data-focus="${esc((focusOf.get(d.id) || []).join(' '))}" data-kind="${esc(d.kind || '')}">
            <input type="checkbox" name="drill" value="${d.id}"${pickedIds.has(d.id) ? ' checked' : ''}>
            <span class="grow"><b>${esc(d.title)}</b>${drillCodeBadge(d)}${tagPills(d.tags)}${d.description ? `<small>${esc(d.description.split('\n')[0].slice(0, 40))}</small>` : ''}</span>
            <span class="drill-type">${d.video_path ? '動画' : 'YouTube'}</span></label>`).join('')}</div>`
          : '<p class="muted small">まだドリル集にドリルがありません。下の「新しいドリルを登録して付ける」か、メニューの<a href="#/admin/drills">ドリル集</a>から登録できます。</p>'}
        <details class="add-drill"><summary>＋ 新しいドリルを登録して付ける</summary>${drillFields('ld_')}</details>
      </fieldset>
      ${lesson.id ? '' : '<label class="switch"><input type="checkbox" name="notify" checked><span>会員にメールでお知らせする</span></label>'}
      <p class="muted small draft-status" id="draft-status" aria-live="polite">入力した内容は、この端末に自動で保存されます</p>
      <button class="btn-block" type="submit">${lesson.id ? '更新する' : '保存して会員に公開する'}</button>
    </form>
    ${lesson.id ? `<button class="btn-block btn-danger" data-action="delete-lesson" data-id="${lesson.id}" data-member="${esc(memberId)}" data-title="${esc(lesson.title)}">このレッスンを取り消す（削除）</button>` : ''}
    </div>
  </div><div class="col-side"><div class="blk" style="--o:1">${brief}</div></div></div></div>` + adminNav('admin/inbox');
}

// ---------- ルーティング ----------

// 画面の位置を覚えておく：戻る・進むで来たときは前の位置へ、同じ画面の更新ではそのまま、新しい画面は一番上から
try { history.scrollRestoration = 'manual'; } catch { /* 何もしない */ }
let navIdx = -1; let navMax = 0; const scrollMem = {};
window.addEventListener('scroll', () => { if (navIdx >= 0) scrollMem[navIdx] = window.scrollY; }, { passive: true });
function navScrollTarget() {
  const st = history.state;
  if (st && typeof st.nav === 'number') {
    navMax = Math.max(navMax, st.nav);
    if (st.nav === navIdx) return null; // 同じ画面の描き直し
    navIdx = st.nav;
    return scrollMem[navIdx] ?? 0; // 戻る・進む
  }
  navIdx = ++navMax;
  try { history.replaceState({ ...(st || {}), nav: navIdx }, ''); } catch { /* 何もしない */ }
  return 0;
}

async function render() {
  const seq = ++renderSeq;
  // 不具合の連絡に「どの画面から来たか」を添えるため、ひとつ前の画面を覚えておく
  if (location.hash !== state.curRoute) { state.prevRoute = state.curRoute || ''; state.curRoute = location.hash; }
  // 読み込みに時間がかかるときだけ、画面の上に細い読み込みバーを出す
  const slow = setTimeout(() => { if (seq === renderSeq) document.body.classList.add('is-loading'); }, 250);
  // 10秒たっても読み込みが終わらないときは、案内ともう一度読み込むボタンを出す（A3）
  const verySlow = setTimeout(() => { if (seq === renderSeq) showSlow(true); }, 10000);
  const paint = (html) => {
    if (seq !== renderSeq) return;
    clearTimeout(slow); clearTimeout(verySlow); showSlow(false);
    document.body.classList.remove('is-loading');
    const route = location.hash;
    const fresh = route !== paintedRoute;
    paintedRoute = route;
    document.body.classList.toggle('on-auth', html.startsWith('<div class="auth-page">'));
    document.body.classList.remove('wiz-open');
    // パソコンでは下部メニューを左側のサイドメニューにするため、メニューがある画面かどうかを付けておく
    document.body.classList.toggle('with-nav', html.includes('<nav class="nav"'));
    const y = navScrollTarget();
    $app.innerHTML = html;
    // 上部バーの高さ（ページ内で上についてくる部分の位置合わせに使う）
    const topBar = $app.querySelector('.top');
    if (topBar) document.documentElement.style.setProperty('--top-h', `${topBar.offsetHeight}px`);
    if (fresh) {
      $app.querySelector('.content, .auth-page')?.classList.add('page-in');
      foldPageLead();
      // どの画面がよく使われているか（会員のみ。「help/words」のように2段目まで、IDは含めない）
      if (state.profile && state.profile.role !== 'admin') {
        const r = getRoute();
        logEvent('view', ['help', 'account'].includes(r[0]) && r[1] ? `${r[0]}/${r[1]}` : r[0] || 'home');
      }
    }
    if (y !== null) window.scrollTo(0, y);
    // 一度だけ知らせるカード：画面に4秒出ていたら「見た」にする
    $app.querySelectorAll('[data-seen-key]').forEach((el) => setTimeout(() => { if (el.isConnected) local.set(el.dataset.seenKey, '1'); }, 4000));
  };
  try {
    if (!configured) return paint(viewAuth());
    if (state.recovery) return paint(viewRecovery());
    if (!state.session) {
      // 専用リンク（…#/signup）で開いたときは、新規登録の画面にする（最初の1回だけ）
      if (getRoute()[0] === 'signup' && !state.signupRouted) { state.signupRouted = true; state.authTab = 'signup'; }
      state.handoff = await getHandoff(); return paint(viewAuth());
    }
    if (!state.profile) await loadProfile();
    rememberEmail();
    // どこから来て登録したか（ホームページのリンクの ?from=）。登録して7日以内の会員だけ、1回だけ記録する
    if (state.profile.role !== 'admin' && !local.get('atg-src-sent') && daysAgo(state.profile.created_at) <= 7) {
      local.set('atg-src-sent', '1');
      const src = landingSource();
      sb.from('signup_sources').insert({ member_id: state.profile.id, source: src?.source || 'direct', first_seen: src?.ts ? new Date(src.ts).toISOString() : null }).then(() => {}, () => {});
    }
    // 最後にアプリを開いた日時（統計の「声をかけたい会員」に使う。この端末からは6時間に1回だけ送る）
    if (state.profile.role !== 'admin' && Date.now() - Number(local.get('atg-seen') || 0) > 6 * 3600000) {
      local.set('atg-seen', String(Date.now()));
      sb.rpc('touch_last_seen').then(() => {}, () => {});
    }

    const p = state.profile;
    const r = getRoute();
    // アプリを開いてホームに入るとき（開くたびに1回）と、ログインボタンでログインしたときは、オープニング動画を流す。
    // その間にホームの読み込みを進めておき、お知らせがあれば動画のあとにその画面が出る
    if (p.role !== 'admin' && (state.introForce || (!state.introDone && (!r[0] || r[0] === 'home')))) showIntro();
    state.introDone = true; state.introForce = false;
    if (r[0] !== 'help') state.helpFrom = null;
    if (p.deletion_requested_at && p.role !== 'admin') return paint(viewDeletionPending());
    // スタッフからのお知らせ：まだ確認していないものがあれば、アプリを開いたときに必ずその画面を通る
    if (p.role !== 'admin') {
      if (!state.annQueue) state.annQueue = await loadAnnouncements(p);
      if (state.annQueue.length && r[0] !== 'help') return paint(viewAnnouncement());
      if (r[0] === 'notices') return paint(await viewNotices());
      if (r[0] === 'feedback') return paint(await viewFeedback());
      if (r[0] === 'memo') return paint(await viewMemo());
    }
    if (r[0] === 'continue') return paint(viewContinue());
    if (r[0] === 'account') {
      paint(viewAccount());
      if (r[1] === 'clubs') document.getElementById('clubs')?.scrollIntoView({ block: 'start' });
      return;
    }

    if (p.role === 'admin') {
      if (r[0] === 'help') return paint(viewHelp(r[1]));
      if (r[0] !== 'admin') return go('admin/dashboard');
      await loadAdminBadges();
      if (r[1] === 'dashboard') return paint(await viewDashboard());
      if (r[1] === 'meetings') return paint(await viewMeetings());
      if (r[1] === 'prep' && r[2]) {
        paint(await viewMeetingPrep(r[2]));
        if (r[3] === 'rec') document.querySelector('.mtg-rec')?.scrollIntoView({ block: 'start' });
        return;
      }
      if (r[1] === 'report') return paint(await viewReport(r[2]));
      if (r[1] === 'partners') return paint(await viewPartners());
      if (r[1] === 'stats') return paint(await viewStats());
      if (r[1] === 'templates') return paint(await viewTemplates());
      if (r[1] === 'quotas') return paint(await viewQuotaSettings());
      if (r[1] === 'hacomono') return paint(await viewHacomono());
      if (r[1] === 'booking') return paint(await viewBookingSettings());
      if (r[1] === 'book-preview') return paint(await viewBook());
      if (r[1] === 'concierge') return paint(await viewConciergeAdmin(r[2]));
      if (r[1] === 'announce') return paint(await viewAnnounceAdmin());
      if (r[1] === 'feedback') return paint(await viewFeedbackAdmin());
      if (r[1] === 'members') { paint(await viewMembers()); applyMemberFilter(); return; }
      if (r[1] === 'drills') return paint(await viewDrills());
      if (r[1] === 'drill-map') return paint(await viewDrillMap());
      if (r[1] === 'drill' && r[2]) return paint(await viewDrillDetail(r[2]));
      if (r[1] === 'roadmap' && r[2]) return paint(await viewRoadmapEdit(r[2]));
      if (r[1] === 'member' && r[2]) return paint(await viewMemberDetail(r[2], r[3]));
      if (r[1] === 'swing' && r[2]) {
        paint(await viewSwingAdmin(r[2]));
        const f = document.querySelector('.sw-form'); if (f) { swingFocusMode(f); swingFormSum(f); }
        return;
      }
      if (r[1] === 'lesson' && r[2]) return paint(await viewLessonForm(r));
      if (r[1] === 'inbox') return paint(await viewInbox());
      return go('admin/dashboard');
    }

    if (r[0] === 'help') { paint(viewHelp(r[1])); return; }
    if (r[0] === 'install') return paint(viewInstall());
    if (!isActive(p)) {
      // 利用期限が切れた会員：これまでのレッスンとコンシェルジュサポートは見られるようにする（問い合わせ・見返しのため）
      if (isExpired(p) && ['history', 'lesson', 'concierge'].includes(r[0])) {
        if (r[0] === 'history') return paint(await viewHistory());
        if (r[0] === 'lesson' && r[1]) return paint(await viewLesson(r[1]));
        if (r[0] === 'concierge') return paint(await viewConcierge());
      }
      if (r[0] !== 'plans') return go('plans');
      // 画面を続けて2回描いても、どちらも同じ読み込みを待つ（先に描いた方が「確認中」を出しそこねないように）
      if (state.planAppFor !== p.id) {
        state.planAppFor = p.id;
        state.planAppLoad = sb.from('plan_applications').select('plan, applied_at, confirmed_at').eq('member_id', p.id).maybeSingle()
          .then((x) => (x.error ? null : x.data), () => null)
          .then((d) => { state.planApp = d; return d; });
      }
      await state.planAppLoad;
      return paint(viewPlans());
    }
    state.handoff = await getHandoff();
    if (r[0] === 'guide') return paint(viewGuide());
    if (r[0] === 'survey' && p.role !== 'admin') return paint(await viewSurvey());
    if (r[0] === 'scores' && isActive(p)) return paint(await viewScores());
    if (r[0] === 'install') return paint(viewInstall());
    if (!p.onboarded_at) return go('guide');
    const [unreadLessons, unreadDrills, unseenCele, unreadCc] = await Promise.all([
      sb.from('lessons').select('id', { count: 'exact', head: true }).eq('member_id', p.id).is('read_at', null),
      sb.from('roadmap_items').select('id', { count: 'exact', head: true }).eq('member_id', p.id).is('seen_at', null).eq('hidden', false)
        .or(`published_at.not.is.null,publish_on.lte.${today()}`),
      sb.from('celebrations').select('id', { count: 'exact', head: true }).eq('member_id', p.id).is('seen_at', null),
      sb.from('concierge_messages').select('id', { count: 'exact', head: true }).eq('member_id', p.id).eq('from_staff', true).is('read_at', null)
        .then((x) => x, () => ({ count: 0 })),
    ]);
    state.celebrateUnread = unseenCele.count || 0;
    state.ccUnread = unreadCc.error ? 0 : unreadCc.count || 0;
    state.unread = unreadLessons.count || 0;
    state.drillUnread = unreadDrills.count || 0;
    if (r[0] === 'menu') return paint(viewMenu());
    if (r[0] === 'concierge') return paint(await viewConcierge());
    if (r[0] === 'book' && BOOK_ON) return paint(await viewBook());
    if (r[0] === 'meeting-pre' && r[1]) return paint(await viewMeetingPre(r[1]));
    if (r[0] === 'meetings') return paint(await viewMeetingHistory());
    if (r[0] === 'celebrations') return paint(await viewCelebrations());
    if (r[0] === 'badges') return paint(await viewBadges());
    if (r[0] === 'swing') return paint(await viewSwing(r[1]));
    if (r[0] === 'submit') {
      paint(await viewSubmit());
      if (r[1] === 'swingframe' && state.handoff) openWizard();
      return;
    }
    if (r[0] === 'history') return paint(await viewHistory());
    if (r[0] === 'drills') {
      paint(await viewMemberDrills());
      // 今月のドリルを、その段のすぐ下に開いておく
      const rm = document.querySelector('.roadmap');
      if (rm) rmLayout(Number(rm.dataset.current));
      return;
    }
    if (r[0] === 'lesson' && r[1]) return paint(await viewLesson(r[1]));
    if (r[0] === 'submission' && r[1]) return paint(await viewSubmission(r[1]));
    if (r[0] !== 'home') return go('home');
    return paint(await viewMemberHome());
  } catch (e) {
    console.error(e);
    logError(`render ${location.hash}: ${e.message || e}`);
    // データベースの更新（SQL の実行）がまだのときは、分かりやすく案内する
    const needsSql = ['42P01', '42703', 'PGRST200', 'PGRST204', 'PGRST205', '42883'].includes(e.code) || /schema cache|does not exist/i.test(e.message || '');
    if (needsSql) {
      return paint(`<div class="content"><div class="error"><b>この画面はまだ準備中です。</b><br>${state.profile?.role === 'admin'
        ? 'データベースの更新が必要です。Supabase の SQL Editor で、supabase/migrations/ の新しい SQL ファイルを実行してください。'
        : '時間をおいてもう一度お試しください。'}<br><span class="muted small">（${esc(e.message)}）</span></div>
        <button data-action="reload">再読み込み</button> <a class="btn btn-sub" href="#/">ホームへ</a></div>`);
    }
    const admin = state.profile?.role === 'admin';
    paint(`<div class="content"><div class="error">${esc(friendlyMsg(e))}${admin ? `<br><span class="muted small">（${esc(e.message)}）</span>` : ''}</div>
      <button data-action="reload">もう一度読み込む</button> <button class="btn-sub" data-action="logout">ログアウト</button></div>`);
  } finally {
    clearTimeout(slow); clearTimeout(verySlow);
    if (seq === renderSeq) document.body.classList.remove('is-loading');
  }
}

// ---------- 操作 ----------

// ログアウト：サーバーへの連絡に失敗しても（電波が弱い・アプリを開き直した直後など）、この端末からは必ずログアウトする。
// サーバーへの連絡が失敗すると、ライブラリはログイン情報を端末に残したままにするため、ホームに戻ってしまっていた
async function signOutHere() {
  try { await Promise.race([sb.auth.signOut(), new Promise((ok) => setTimeout(ok, 4000))]); } catch { /* noop */ }
  try { await sb.auth.signOut({ scope: 'local' }); } catch { /* noop */ }
  try { Object.keys(localStorage).filter((k) => /^sb-.+-auth-token/.test(k)).forEach((k) => localStorage.removeItem(k)); } catch { /* noop */ }
  state.session = null; state.profile = null;
}
// ログイン画面を出す
function toLogin() {
  state.authTab = 'login'; state.authMessage = '';
  history.replaceState(null, '', `${location.pathname}#/home`);
  render();
}

const actions = {
  // ミーティングのまとめ：日付のタブ・前へ／次への切り替え
  'mh-go': (el) => {
    const i = Number(el.dataset.i);
    const panels = [...document.querySelectorAll('.mh-panel')];
    if (!panels[i]) return;
    panels.forEach((x, j) => { x.hidden = j !== i; });
    document.querySelectorAll('.mh-tab').forEach((t, j) => { t.classList.toggle('on', j === i); t.setAttribute('aria-selected', String(j === i)); });
    document.querySelector('.mh-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (el.closest('.mh-pager')) panels[i].scrollIntoView({ block: 'start', behavior: 'smooth' });
  },
  'continue-go': () => {
    // 「ログインする」で入るときも、オープニング動画を流す（押した操作の中で動画を用意しておく）
    // （動画があるので、会員はカップインの音は鳴らさない）
    if (state.profile?.role !== 'admin') { state.introForce = true; primeIntro(); } else playCupIn();
    go(state.profile?.role === 'admin' ? 'admin/dashboard' : 'home');
  },
  'switch-account': async () => { await signOutHere(); toLogin(); },
  'auth-tab': (el) => { state.authTab = el.dataset.tab; state.authMessage = ''; state.resendEmail = ''; render(); },
  'auth-resend': async (el) => {
    el.disabled = true;
    const { error } = await sb.auth.resend({ type: 'signup', email: state.resendEmail, options: { emailRedirectTo: location.origin + location.pathname } });
    if (error) { el.disabled = false; return toast(authErrorJa(error), true); }
    toast('確認メールを送り直しました');
    el.textContent = '送り直しました';
  },
  'history-filter': (el) => { state.historyClub = el.dataset.club; render(); },
  'toggle-practice': async (el) => {
    const on = el.getAttribute('aria-pressed') !== 'true';
    el.disabled = true;
    try {
      await must(sb.rpc('set_practice_done', { p_lesson: el.dataset.lesson, p_index: Number(el.dataset.index), p_done: on }));
      el.setAttribute('aria-pressed', String(on));
      el.parentElement.classList.toggle('done', on);
      el.querySelector('.n').textContent = on ? '✓' : Number(el.dataset.index) + 1;
      if (on) { el.querySelector('.n').classList.add('pop'); haptic(12); }
      const list = el.closest('.drill');
      const done = list.querySelectorAll('li.done').length, total = list.children.length;
      const wrap = list.parentElement.querySelector('.pbar-wrap');
      if (wrap) {
        wrap.querySelector('.pbar i').style.width = `${Math.round(done / total * 100)}%`;
        wrap.querySelector('.pbar').setAttribute('aria-valuenow', String(done));
        wrap.querySelector('.pbar-n').textContent = `${done}/${total}`;
        wrap.classList.toggle('all', done === total);
      }
      if (on && done === total) {
        toast('すべての練習が完了しました！ナイスです⛳');
        const sec = list.closest('.lesson-sec');
        if (sec && !sec.querySelector('.confetti')) {
          sec.insertAdjacentHTML('afterbegin', `<div class="confetti" aria-hidden="true">${'<i></i>'.repeat(14)}</div>`);
          setTimeout(() => sec.querySelector('.confetti')?.remove(), 3200);
        }
      }
    } catch (e) { toast('更新できませんでした', true); }
    el.disabled = false;
  },
  'sound-test': () => {
    if (!soundOn()) { toast('効果音をオンにすると鳴らせます'); return; }
    playCupIn();
  },
  'font-size': (el) => {
    local.set('atg-font-size', el.dataset.size);
    applyFontSize(el.dataset.size);
    document.querySelectorAll('[data-action="font-size"]').forEach((b) => {
      const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on));
    });
  },
  'word-flip': (el) => flipWord(el.closest('.wd-stack')?.querySelector('.word-day')),
  'word-got': async () => {
    const key = ymd(new Date());
    local.set('atg-word-days', JSON.stringify(localWordDays().filter((d) => d !== key).concat(key).slice(-120)));
    state.wordDays = [...new Set([...(state.wordDays || []), key])].sort();
    const card = Object.assign(document.createElement('div'), { innerHTML: wordCard() }).firstElementChild;
    card.querySelector('.word-day')?.classList.add('wd-pop'); // めくったあと：光って小さく跳ね、粒が飛び散る
    document.getElementById('word-day')?.replaceWith(card);
    if (!state.wordFlip) { haptic(15); playChime([880, 1320], 0.08, 0.2); }
    state.wordFlip = false;
    await sb.from('word_checks').upsert({ member_id: state.profile.id, checked_on: key }, { onConflict: 'member_id,checked_on', ignoreDuplicates: true }).then(() => {}, () => {});
    checkNewBadges('word');
  },
  'rec-open': async (el) => {
    const box = el.closest('.coach-vid');
    const srcEl = document.querySelector('.col-main .swing-video');
    const src = (srcEl?.getAttribute('src') || '').replace(/#.*$/, '');
    if (!src) { toast('提出動画を読み込めませんでした。ページを再読み込みしてください。', true); return; }
    const rec = await import('./recorder.js');
    if (!rec.canRecord()) { toast('このブラウザでは録画できません。パソコンの Chrome か、iPad・iPhone の Safari（最新）でお試しください。', true); return; }
    const blob = await rec.openRecorder({ src, title: el.dataset.title || '' });
    if (!blob) return;
    await saveCoachVideo(box, el, blob);
  },
  // 解説動画の保存に失敗したとき：録った動画は残してあるので、撮り直さずにもう一度保存する（⑲）
  'cv-retry': async (el) => {
    const box = el.closest('.coach-vid'); const btn = box.querySelector('[data-action="rec-open"]');
    if (box._blob) await saveCoachVideo(box, btn || el, box._blob);
  },
  // ドリルの動画を編集して作る（パソコン向けの編集画面）
  'ed-open': async (el) => {
    const f = el.closest('form'); const prefix = el.dataset.prefix;
    let ed;
    try { ed = await import('./editor.js'); } catch { toast('編集画面を読み込めませんでした。通信を確かめて、もう一度お試しください。', true); return; }
    if (!ed.canEdit()) { toast('このブラウザでは動画の編集ができません。パソコンの Chrome（最新）でお試しください。', true); return; }
    const file = await ed.openEditor({ title: f?.[`${prefix}title`]?.value.trim() || '' });
    if (!file || !f) return;
    const input = f[`${prefix}file`];
    try { const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files; } catch { toast('動画を付けられませんでした。編集画面の「パソコンに保存」で保存してから、ファイルを選んでください。', true); return; }
    if (f[`${prefix}url`]) f[`${prefix}url`].value = '';
    const st = document.getElementById(`${prefix}edstatus`);
    if (st) { st.textContent = `✓ 編集した動画（${Math.round(file.size / 1048576 * 10) / 10}MB）を付けました。ドリル名などを入れて保存すると登録されます。`; st.classList.remove('hidden'); }
  },
  'rec-remove': (el) => {
    const box = el.closest('.coach-vid');
    box.querySelector('[name="coach_video_path"]').value = '';
    box.querySelector('.cv-preview').innerHTML = '';
    box.querySelector('.cv-status').textContent = 'この解説動画を外しました。「レッスンを保存」で反映されます。';
    el.remove();
  },
  'stats-range': (el) => { state.statsRange = el.dataset.range; render(); },
  'stats-plan': (el) => { state.statsPlan = el.dataset.plan; render(); },
  'copy-text': async (el) => {
    try { await navigator.clipboard.writeText(el.dataset.text); toast('コピーしました'); } catch { toast('コピーできませんでした。長押しで選んでコピーしてください', true); }
  },
  'ad-spend-del': async (el) => {
    if (!await confirmDialog({ title: 'この広告費を削除しますか？', body: '', ok: '削除する' })) return;
    await must(sb.from('ad_spend').delete().eq('month', el.dataset.month).eq('channel', el.dataset.channel));
    toast('削除しました'); render();
  },
  'survey-later': () => { local.set('atg-survey-hide', '1'); go('home'); },
  // hacomono で手続きを済ませた → 申込みとして記録（スタッフの確認待ちに出る）
  'plan-app-done': async (el) => {
    const plan = el.dataset.plan;
    const { error } = await sb.from('plan_applications').upsert({ member_id: state.profile.id, plan }, { onConflict: 'member_id' });
    if (error) return toast('記録できませんでした。時間をおいてもう一度お試しください。');
    local.del(`atg-hc-opened:${state.profile.id}`);
    state.planApp = { plan, applied_at: new Date().toISOString(), confirmed_at: null };
    toast(`受け付けました。目安は${ACTIVATION_ETA}です`); render();
  },
  'plan-app-not': () => { local.del(`atg-hc-opened:${state.profile.id}`); render(); },
  'plan-app-cancel': async () => {
    if (!(await confirmDialog({ title: 'お申し込みを取り消しますか？', body: 'hacomono で契約・お支払いを済ませている場合は、取り消さずにお待ちください。', ok: '取り消す' }))) return;
    const { error } = await sb.from('plan_applications').delete().eq('member_id', state.profile.id).is('confirmed_at', null);
    if (error) return toast('取り消せませんでした。コンシェルジュまたはお電話でご連絡ください。');
    state.planApp = null; toast('取り消しました'); render();
  },
  // プランを選ぶ（選んだら、下の「申し込む」へ移動する）
  'plan-select': (el) => openPlanApply(el.dataset.plan),
  'book-sync': async (el) => {
    el.disabled = true; el.textContent = '読み込み中…';
    try { const r = await callFunction('hacomono-schedule', {}); toast(r.detail || '読み込みました'); }
    catch (e) { toast(e.message, true); }
    render();
  },
  'book-week': (el) => { state.bookWeek = (state.bookWeek || 0) + Number(el.dataset.dir); render(); },
  'book-slot': async (el) => {
    const at = el.dataset.at;
    const ok = await confirmDialog({
      title: 'この時間で予約しますか？',
      body: `<p><b>${esc(dayLabel(jstDate(at)))} ${esc(slotRange(at))}</b>（Zoom・20分）</p><p class="small">ミーティングの回数を1回使います。キャンセルは開始の8時間前まで（それより後は回数を使います）。</p>`,
      ok: '予約する',
    });
    if (!ok) return;
    const { error } = await sb.rpc('book_meeting', { p_at: at });
    if (error) { toast(String(error.message || '予約できませんでした').replaceAll('面談', 'ミーティング'), true); return render(); }
    toast('予約しました。ホームの「次回のミーティング」に表示されます');
    go('home');
  },
  'book-cancel': async (el) => {
    const late = new Date(el.dataset.at).getTime() - Date.now() < 8 * 3600000;
    const ok = await confirmDialog({
      title: '予約をキャンセルしますか？',
      body: late ? '<p>開始まで8時間を切っているため、<b>ミーティングの回数は戻りません</b>。</p>' : '<p>ミーティングの回数は戻ります。</p>',
      ok: 'キャンセルする', cancel: 'やめる',
    });
    if (!ok) return;
    const { data, error } = await sb.rpc('cancel_my_meeting', { p_id: el.dataset.id });
    if (error) return toast(String(error.message || 'キャンセルできませんでした').replaceAll('面談', 'ミーティング'), true);
    toast(data === 'late' ? 'キャンセルしました（回数は使ったままです）' : 'キャンセルしました（回数は戻りました）');
    render();
  },

  // hacomono のログイン・同意画面へ（許可すると、サーバーが鍵を受け取ってこの画面に戻す）
  'haco-connect': async (el) => {
    el.disabled = true; el.textContent = 'hacomono を開いています…';
    try { const { url } = await callFunction('hacomono-oauth', { action: 'start' }); location.href = url; }
    catch (e) { toast(e.message, true); el.disabled = false; el.textContent = 'hacomono とつなぐ'; }
  },
  'haco-disconnect': async () => {
    if (!(await confirmDialog({ title: 'hacomono との接続を解除しますか？', body: '<p>契約の自動反映・シフトの読み込み・予約の連携が止まります。もう一度「hacomono とつなぐ」を押せば元に戻せます。</p>', ok: '解除する' }))) return;
    try { await callFunction('hacomono-oauth', { action: 'disconnect' }); toast('接続を解除しました'); } catch (e) { toast(e.message, true); }
    render();
  },
  'haco-load-plans': async (el) => {
    el.disabled = true; el.textContent = '読み込み中…';
    try { const r = await callFunction('hacomono-sync', { mode: 'plans' }); state.hacoPlans = r.plans || []; toast(`${state.hacoPlans.length}件のプランを読み込みました`); }
    catch (e) { toast(e.message); }
    render();
  },
  'haco-sync-one': async (el) => {
    el.disabled = true; el.textContent = '確認中…';
    try { const r = await callFunction('hacomono-sync', { mode: 'member', member_id: el.dataset.id }); toast(`${(HACO_STATUS[r.status] || [r.status])[0]}：${r.detail || ''}`); }
    catch (e) { toast(e.message); }
    render();
  },
  'haco-sync-all': async (el) => {
    if (!(await confirmDialog({ title: '全員を今すぐ確認しますか？', body: '<p>hacomono の契約を見て、会員のプランと利用できる期限を合わせます。人数が多いと1〜2分かかります。</p>', ok: '確認する' }))) return;
    el.disabled = true; el.textContent = '確認中…';
    try { const r = await callFunction('hacomono-sync', { mode: 'all' }); toast(r.detail || '確認しました'); }
    catch (e) { toast(e.message); }
    render();
  },
  // hacomono での契約を確かめて、アプリでプランを有効にする
  'app-confirm': async (el) => {
    const id = el.dataset.member;
    const m = await must(sb.from('profiles').select('id, name, plan, access_until').eq('id', id).maybeSingle());
    // 利用期限の初期値：来月の末日
    const d = new Date(); const end = new Date(d.getFullYear(), d.getMonth() + 2, 0);
    const endStr = `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
    const v = await confirmDialog({ title: `${m?.name || '会員'}さんのプランを有効にする`, ok: '有効にする', body: `<p class="small">hacomono で契約・支払いが済んでいることを確かめてから、有効にしてください。</p>
      <label>プラン<select name="plan">${PLANS.filter((pl) => !pl.hidden || pl.id === el.dataset.plan).map((pl) => `<option value="${esc(pl.id)}" ${pl.id === el.dataset.plan ? 'selected' : ''}>${esc(pl.name)}</option>`).join('')}</select></label>
      <label>利用できる期限<input type="date" name="until" value="${m?.access_until && m.access_until > endStr ? m.access_until : endStr}" required></label>
      <p class="small muted">月額のプランは、hacomono の契約が続いている間、期限を延ばしてください。</p>` });
    if (!v) return;
    await must(sb.from('profiles').update({ plan: v.plan, access_until: v.until }).eq('id', id));
    await sb.from('plan_applications').update({ confirmed_at: new Date().toISOString(), confirmed_by: state.profile.id }).eq('member_id', id).then(() => {}, () => {});
    toast('プランを有効にしました'); render();
  },
  'partner-edit': async (el) => {
    const x = await must(sb.from('referral_partners').select('*').eq('id', el.dataset.id).maybeSingle());
    if (!x) return;
    const v = await confirmDialog({ title: '演者の変更', ok: '保存する', body: `
      <label>名前<input name="name" maxlength="60" value="${esc(x.name)}"></label>
      <label>並び順（小さいほど上）<input name="sort" type="number" value="${x.sort}"></label>
      <label class="check"><input type="checkbox" name="active" ${x.active ? 'checked' : ''}> アンケートに出す</label>
      <p class="small muted">コードは専用リンクに使うため変えられません（${esc(x.code)}）。紹介の記録が残っている演者は、消さずに「アンケートに出す」を外してください。</p>` });
    if (!v) return;
    const name = String(v.name || '').trim();
    if (!name) throw new Error('名前を入れてください');
    await must(sb.from('referral_partners').update({ name, sort: Number(v.sort) || 0, active: v.active === true || v.active === 'on' }).eq('id', x.id));
    toast('保存しました'); render();
  },
  // 紹介の記録（契約のときの回答）をスタッフが直す
  'ref-edit': async (el) => {
    const id = el.dataset.member;
    const [rec, parts] = await Promise.all([
      sb.from('referral_records').select('*').eq('member_id', id).maybeSingle().then((r) => r.data, () => null),
      must(sb.from('referral_partners').select('id, name').order('sort').order('name')),
    ]);
    const v = await confirmDialog({ title: '紹介の記録を直す', ok: '保存する', body: `<p class="small">文武遊ちゃんねるの演者ごとの人数は、この記録で数えます。会員がアンケートの回答を変えても、この記録は変わりません。</p>
      <label>何で知ったか<select name="referral">${SURVEY_OPTS.referral.map(([k, l]) => `<option value="${k}" ${rec?.referral === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label>演者（文武遊ちゃんねるのとき）<select name="partner"><option value="">覚えていない・特にない</option>${parts.map((x) => `<option value="${x.id}" ${rec?.partner_id === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label>` });
    if (!v) return;
    const partner = v.referral === 'bunbu' && v.partner ? parts.find((x) => x.id === v.partner) : null;
    await must(sb.from('referral_records').upsert({ member_id: id, referral: v.referral, partner_id: partner?.id || null, partner_name: partner?.name || null,
      updated_by: state.profile.id, updated_at: new Date().toISOString() }, { onConflict: 'member_id' }));
    toast('紹介の記録を直しました'); render();
  },
  'ask-hide': (el) => {
    local.set(el.dataset.key, el.dataset.month ? monthKey() : '1');
    el.closest('.ask-card').remove();
  },
  'rate-lesson': async (el) => {
    const card = el.closest('.rate-card');
    const rating = Number(el.dataset.rating);
    card.querySelectorAll('[data-action="rate-lesson"]').forEach((b) => { b.disabled = true; });
    try {
      await must(sb.from('lesson_ratings').upsert({ lesson_id: card.dataset.lesson, member_id: state.profile.id, rating, updated_at: new Date().toISOString() }, { onConflict: 'lesson_id' }));
      card.querySelectorAll('[data-action="rate-lesson"]').forEach((b) => { const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
      card.querySelector('.rate-comment').hidden = false;
      toast('評価を送りました。ありがとうございます！');
    } catch (e) { toast('送れませんでした。電波のよいところで、もう一度お試しください。（入力した文は残っています）', true); }
    card.querySelectorAll('[data-action="rate-lesson"]').forEach((b) => { b.disabled = false; });
  },
  'exit-add': async (el) => {
    const v = await confirmDialog({
      title: '退会の理由を記録',
      body: `<p class="muted small">聞き取った理由をすべて選んでください（「統計」で集計します）。</p>
        <div class="sv-chips multi">${EXIT_REASONS.map(([k, l]) => `<label><input type="checkbox" name="r_${k}"><span>${l}</span></label>`).join('')}</div>
        <div class="form modal-form"><label>くわしい内容（任意）</label><textarea name="comment" rows="3" maxlength="1000" placeholder="例：仕事が忙しくなり練習時間がとれない。落ち着いたら再開したい"></textarea></div>`,
      ok: '記録する',
    });
    if (!v) return;
    const reasons = EXIT_REASONS.map(([k]) => k).filter((k) => v[`r_${k}`]);
    if (!reasons.length && !v.comment.trim()) { toast('理由を選ぶか、内容を書いてください', true); return; }
    try {
      await must(sb.from('exit_reasons').insert({ member_id: el.dataset.member, reasons, comment: v.comment.trim(), source: 'staff' }));
      toast('記録しました'); render();
    } catch (e) { toast(e.message || '保存できませんでした。電波のよいところで、もう一度お試しください。（入力した文は残っています）', true); }
  },
  'hide-firststeps': async (el) => {
    if (!await confirmDialog({ title: '「はじめの一歩」を閉じますか？', body: '<p>閉じると、もう表示されません。使い方は「メニュー」→「使い方ガイド」でいつでも見られます。</p>', ok: '閉じる' })) return;
    local.set('atg-firststeps-hide', '1');
    el.closest('.first-steps').remove();
  },
  'dismiss-install': (el) => {
    local.set('atg-install-dismissed', '1');
    el.closest('.install-banner').remove();
  },
  'install-app': async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    installPrompt = null;
    if (outcome === 'accepted') { local.set('atg-install-dismissed', '1'); toast('ホーム画面に追加しました'); }
    render();
  },
  'finish-guide': async () => {
    if (!state.profile.onboarded_at) {
      await must(sb.from('profiles').update({ onboarded_at: new Date().toISOString() }).eq('id', state.profile.id));
      await loadProfile();
      // はじめてのときは、続けてかんたんアンケートへ（まだ答えていなければ）
      const sv = await sb.from('member_survey').select('member_id').eq('member_id', state.profile.id).maybeSingle();
      if (!sv.error && !sv.data) return go('survey');
    }
    go('home');
  },
  'add-club': () => {
    const input = document.getElementById('club-custom');
    const name = input.value.trim().slice(0, 20);
    if (!name) { input.focus(); return; }
    const grid = document.getElementById('club-grid');
    const exists = [...grid.querySelectorAll('input[name="club"]')].find((i) => i.value === name);
    if (exists) { exists.checked = true; } else { grid.insertAdjacentHTML('beforeend', clubChip(name, true)); }
    input.value = '';
    toast(`「${name}」を追加しました。保存すると反映されます`);
  },
  'toggle-password': (el) => {
    const input = el.parentElement.querySelector('input');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    el.textContent = show ? '隠す' : '表示';
    el.setAttribute('aria-label', show ? 'パスワードを隠す' : 'パスワードを表示');
  },
  reload: () => location.reload(),
  'retry-render': () => { showSlow(false); render(); },
  'shoot-guide': () => showShootGuide(),
  'app-update': () => location.reload(),
  logout: async () => { await signOutHere(); toLogin(); },
  'plan-detail': (el) => showPlanDetail(PLANS.find((p) => p.id === el.dataset.plan)),
  checkout: async (el) => {
    el.disabled = true; el.textContent = '決済ページへ移動中…';
    try {
      const { url } = await callFunction('create-checkout-session', { plan: el.dataset.plan });
      location.href = url;
    } catch (e) { toast(e.message, true); el.disabled = false; el.textContent = 'このプランで申し込む'; }
  },
  portal: async (el) => {
    el.disabled = true;
    try {
      const { url } = await callFunction('create-portal-session', {});
      location.href = url;
    } catch (e) { toast(e.message, true); el.disabled = false; }
  },
  'toggle-task': async (el) => {
    const done = el.dataset.done !== 'true';
    el.disabled = true;
    try {
      await must(sb.from('tasks').update({ done }).eq('id', el.dataset.id));
      if (done) haptic(12);
      render();
    } catch (e) { toast('更新できませんでした', true); el.disabled = false; }
  },
  'sub-cancel-request': async (el) => {
    const v = await confirmDialog({
      title: 'この動画の取り消しを依頼しますか？',
      body: `<p>コーチが確認して削除すると、使った回数が1回戻ります。正しい動画は、削除されたあとに送り直してください。</p>
        <div class="form modal-form"><label>理由（任意）</label><textarea name="reason" rows="2" maxlength="300" placeholder="例：別の日の動画を送ってしまった"></textarea></div>`,
      ok: '取り消しを依頼する',
    });
    if (!v) return;
    await must(sb.rpc('request_submission_cancel', { p_id: el.dataset.id, p_reason: v.reason.trim() }));
    toast('取り消しを依頼しました。コーチが確認して削除します'); render();
  },
  'sub-cancel-withdraw': async (el) => {
    await must(sb.rpc('withdraw_submission_cancel', { p_id: el.dataset.id }));
    toast('取り消しの依頼をやめました'); render();
  },
  'sub-delete': async (el) => {
    const ok = await confirmDialog({
      title: 'この提出動画を削除しますか？',
      body: `<p><b>${esc(el.dataset.label)}</b></p><p>動画とお悩みの文章が削除され、会員の今月の提出本数が1本戻ります。元に戻せません。</p>`,
      ok: '削除する',
    });
    if (!ok) return;
    if (el.dataset.path) {
      const { error } = await sb.storage.from(VIDEO_BUCKET).remove([el.dataset.path]);
      if (error) throw error;
    }
    await must(sb.from('submissions').delete().eq('id', el.dataset.id));
    toast('削除しました。会員の提出本数が1本戻りました'); render();
  },
  'sub-cancel-reject': async (el) => {
    if (!(await confirmDialog({ title: '取り消しの依頼を断りますか？', body: '<p>動画はそのまま残ります。必要に応じて、LINEなどで会員に理由を伝えてください。</p>', ok: '断る' }))) return;
    await must(sb.from('submissions').update({ cancel_requested_at: null, cancel_reason: '' }).eq('id', el.dataset.id));
    toast('依頼を断りました'); render();
  },
  'sub-claim': async (el) => {
    if (el.dataset.other && !(await confirmDialog({ title: '代わりに対応しますか？', body: '<p>ほかのスタッフが対応中です。代わりに対応すると、その人の画面にも「あなた以外が対応中」と表示されます。念のため、本人に声をかけてから進めてください。</p>', ok: '代わりに対応する' }))) return;
    const now = new Date().toISOString();
    let q = sb.from('submissions').update({ claimed_by: state.profile.id, claimed_at: now }).eq('id', el.dataset.id);
    if (!el.dataset.other) q = q.is('claimed_by', null);
    const got = await must(q.select('id'));
    if (!got.length) { toast('ほかのスタッフが先に対応を始めました'); render(); return; }
    toast('🙋 あなたが対応中になりました'); render();
  },
  'sub-release': async (el) => {
    await must(sb.from('submissions').update({ claimed_by: null, claimed_at: null }).eq('id', el.dataset.id).eq('claimed_by', state.profile.id));
    toast('対応をやめました（だれでも対応できる状態に戻りました）'); render();
  },
  'mine-toggle': () => { local.set('atg-mine', mineOnly() ? '0' : '1'); render(); },
  'mark-reviewed': async (el) => {
    if (!(await confirmDialog({ title: 'レッスンを作らずに対応済みにしますか？', body: '<p>確認待ちの一覧から外れます。会員にはレッスンは届きません。</p>', ok: '対応済みにする' }))) return;
    await must(sb.from('submissions').update({ status: 'reviewed' }).eq('id', el.dataset.id));
    toast('対応済みにしました'); render();
  },
  'delete-task': async (el) => {
    if (!(await confirmDialog({ title: 'この課題を削除しますか？', body: '<p>会員のホームからも消えます。元に戻せません。</p>', ok: '削除する' }))) return;
    await must(sb.from('tasks').delete().eq('id', el.dataset.id));
    render();
  },
  'reset-tasks': async (el) => {
    if (!(await confirmDialog({ title: '課題の完了をリセットしますか？', body: '<p>この会員の課題が、すべて「まだ」に戻ります。</p>', ok: 'リセットする' }))) return;
    await must(sb.from('tasks').update({ done: false }).eq('member_id', el.dataset.id));
    toast('完了をリセットしました'); render();
  },
  'inbox-filter': (el) => { local.set('atg-inbox-filter', el.dataset.filter); render(); },
  // ミーティングモード：ドリルの候補を「次の練習」に入れる
  'mtg-drill': (el) => {
    const ta = el.closest('form')?.drills; if (!ta) return;
    ta.value = ta.value.trim() ? `${ta.value.trim()}\n・${el.dataset.title}` : `・${el.dataset.title}`;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  },
  'mtg-ai-sum': async (el) => {
    const f = el.closest('form'); const ai = f.ai.value.trim();
    if (!ai) { toast('先に Zoom の要約を貼り付けてください', true); return; }
    if (f.summary.value.trim() && !(await confirmDialog({ title: '会員へのまとめを置き換えますか？', body: '<p>いま入っている「会員へのまとめ」を、Zoom の要約で置き換えます。</p>', ok: '置き換える' }))) return;
    f.summary.value = ai.slice(0, Number(f.summary.maxLength) > 0 ? f.summary.maxLength : ai.length); f.summary.dataset.auto = '0'; f.summary.focus();
    toast(ai.length > f.summary.value.length ? `まとめの欄は${f.summary.maxLength}文字までのため、途中まで入れました。会員向けに短く直してください` : 'まとめの欄に入れました。会員向けに直してから保存してください');
  },
  'mtg-resum': (el) => {
    const f = el.closest('form'); f.summary.value = mtgSummary(f); f.summary.dataset.auto = '1';
  },
  'mtg-pre-ask': async (el) => {
    const msg = { member_id: el.dataset.member, from_staff: true, body: 'オンラインミーティングの前に、事前アンケートへのご回答をお願いします。\nホームの「次回のミーティング」から3分ほどで答えられます。最新のスイング動画もお送りいただくと、ミーティングでより詳しくお話しできます。' };
    let r = await sb.from('concierge_messages').insert({ ...msg, is_auto: true });
    if (r.error) r = await sb.from('concierge_messages').insert(msg);
    if (r.error) throw new Error('送れませんでした（コンシェルジュサポートのデータベースの設定を確認してください）');
    await sb.from('meetings').update({ pre_reminded_at: new Date().toISOString() }).eq('id', el.dataset.id).then(() => {}, () => {});
    toast('事前アンケートのお願いを送りました'); render();
  },
  // コンシェルジュ：返信のいらない連絡を「対応不要」にする（新しい連絡が届くと、またお返事待ちになる）
  'cc-done': async (el) => {
    if (!(await confirmDialog({ title: '「対応不要」にしますか？', body: '<p>返信しないで、お返事待ちの一覧から外します。会員から新しい連絡が届くと、またお返事待ちになります。</p>', ok: '対応不要にする' }))) return;
    const r = await sb.from('concierge_threads').upsert({ member_id: el.dataset.member, done_at: new Date().toISOString(), done_by: state.profile.id }, { onConflict: 'member_id' });
    if (r.error) throw new Error(/concierge_threads|schema cache|does not exist/i.test(r.error.message || '') ? 'データベースの更新（20261123100000_staff_tools.sql の実行）が必要です' : r.error.message);
    badgeAt = 0;
    toast('対応不要にしました'); render();
  },
  // ダッシュボードの「声をかける」：定型文を入れて、その会員との連絡を開く
  'cc-nudge': (el) => { state.ccDraft = { member: el.dataset.member, text: el.dataset.text || '' }; go(`admin/concierge/${el.dataset.member}`); },
  'handoff-clear': async () => {
    await clearHandoff();
    toast('SwingFrame の動画を取り消しました'); render();
  },
  'meeting-tab': (el) => { state.meetingTab = el.dataset.tab; render(); },
  'cc-tpl': (el) => {
    const ta = document.getElementById('cc-reply'); const t = (state.ccTpls || CC_TEMPLATES)[Number(el.dataset.i)]?.[1] || '';
    if (!ta) return; ta.value = ta.value.trim() ? `${ta.value.trim()}\n\n${t}` : t; ta.focus();
  },
  'meeting-add': async (el) => {
    // 初期値：次の「:00」の枠・20分（hacomono の予約に合わせて直す）
    const [d, t] = nextMeetingSlot();
    const [staffOn, staff, linkOn, zoom] = await Promise.all([meetingStaffOn(), staffList(), meetingLinkOn(), staffZoom()]);
    const myZoom = zoom.get(state.profile.id);
    const v = await confirmDialog({
      title: 'hacomonoの予約を登録',
      body: `<p class="muted small" style="margin:0 0 6px">会員がhacomonoで入れた予約の日時を、そのまま入れてください。</p><div class="form modal-form">
        <label>会員</label>
        <input type="search" class="member-search" data-member-search placeholder="名前・メールで検索" aria-label="会員を名前・メールで検索" autocomplete="off">
        <select name="member_id" required>${await meetingMemberOptions(el.dataset.member)}</select>
        <div class="grid"><div><label>日付</label><input name="date" type="date" value="${d}" required></div>
          <div><label>開始時刻 <span class="muted">（:55 開始・20分）</span></label><input name="time" type="time" value="${t}" step="300" required></div></div>
        <label>時間（分）</label><input name="duration_min" type="number" min="5" max="180" value="${MEETING_MIN}" required>
        ${staffOn ? `<label>対応するコーチ</label><select name="staff_id" data-zoom-staff>${staffOptions(staff, state.profile.id)}</select>` : ''}
        <label>支払い方法</label>
        <select name="pay_type" data-pay-type>${payTypeOptions(null)}</select>
        <p class="muted small" data-pay-hint style="margin:4px 0 0"></p>
        ${linkOn ? meetLinkFields(staffOn ? '' : myZoom?.zoom_url || local.get(MEET_URL_KEY) || '', staffOn ? '' : myZoom?.zoom_note || '') : ''}
      </div>`,
      ok: '登録する',
      onOpen: (wrap) => {
        refreshPayType(wrap);
        if (!linkOn || !staffOn) return;
        fillZoomFromStaff(wrap, zoom, true);
        // コーチのZoomが未登録なら、この端末で前に使ったリンクを入れておく
        const url = wrap.querySelector('[name="join_url"]');
        if (url && !url.value) url.value = local.get(MEET_URL_KEY) || '';
        wrap.querySelector('[data-zoom-staff]')?.addEventListener('change', () => fillZoomFromStaff(wrap, zoom));
      },
    });
    if (!v) return;
    const at = new Date(`${v.date}T${v.time}`);
    if (staffOn && !(await confirmClash(v.staff_id, at.toISOString(), null, staff))) return;
    const row = { member_id: v.member_id, scheduled_at: at.toISOString(), duration_min: Number(v.duration_min) || MEETING_MIN };
    if (creditsReady) row.pay_type = v.pay_type;
    if (staffOn) row.staff_id = v.staff_id || null;
    if (linkOn) Object.assign(row, meetLinkRow(v));
    // 初回の決まり（原則、動画が先）：まだ動画が1本もない会員なら知らせる（登録はできる）
    const subN = await sb.from('submissions').select('id', { count: 'exact', head: true }).eq('member_id', v.member_id).then((r) => (r.error ? 1 : r.count || 0), () => 1);
    if (!subN && !(await confirmDialog({ title: 'まだ動画が1本も届いていません', body: `<p>初回は、原則として動画を送ってから行います。</p><p>このまま登録すると、会員のホームに「初回までに動画を1本送りましょう」と出ます。前日までに届かなければ、初回は<b>「目標の確認と撮影のサポート」</b>として行ってください。</p>`, ok: '登録する' }))) return;
    await must(sb.from('meetings').insert(row));
    toast(`${fmtShort(at.toISOString())} のミーティングを登録しました`); render();
  },
  'meeting-paid': async (el) => {
    if (!(await confirmDialog({ title: 'このミーティングを「支払い済み」にしますか？', body: '<p>都度払いのお支払いを確認したら押してください。</p>', ok: '支払い済みにする' }))) return;
    await must(sb.from('meetings').update({ pay_type: 'paid' }).eq('id', el.dataset.id));
    toast('支払い済みにしました'); render();
  },
  'credit-grant-month': async (el) => {
    if (!(await confirmDialog({ title: '今月分の権利を付与しますか？', body: '<p>プランで決まった回数（動画・ミーティング）を今月分として付与します。有効期限は翌々月末です。</p>', ok: '付与する' }))) return;
    await must(sb.rpc('admin_grant_month', { p_member: el.dataset.member }));
    toast('今月分の権利を付与しました'); render();
  },
  'credit-add': async (el) => {
    const label = el.dataset.kind === 'video' ? '動画' : 'ミーティング';
    const v = await confirmDialog({
      title: `${label}の権利を1回追加`,
      body: `<p>都度購入などで追加する分です。有効期限は翌々月末です。</p>
        <div class="form modal-form"><label>メモ <span class="muted">（任意）</span></label><input name="note" maxlength="100" placeholder="例：10/12 LINEで追加購入・振込確認済み"></div>`,
      ok: '追加する',
    });
    if (!v) return;
    await must(sb.rpc('admin_add_credits', { p_member: el.dataset.member, p_kind: el.dataset.kind, p_count: 1, p_note: v.note.trim() }));
    toast(`${label}の権利を1回追加しました`); render();
  },
  // こちらのミス・特典などで、動画1回分を無料で配る（お金をいただく「追加」とは別に記録）
  'credit-gift': async (el) => {
    const v = await confirmDialog({
      title: '動画1回を無料で付与',
      body: `<p><b>${esc(el.dataset.name)}</b>さんに、動画の添削の回数を1回、無料で付与します。有効期限は翌々月末です。</p>
        <div class="form modal-form"><label>理由</label>
          <select name="reason">${GIFT_REASONS.map(([l]) => `<option>${esc(l)}</option>`).join('')}</select>
          <label>くわしく <span class="muted">（任意・会員の権利の明細にも表示されます）</span></label>
          <input name="note" maxlength="80" placeholder="例：10/28 解説の送付が遅れたため"></div>`,
      ok: '無料で付与する',
    });
    if (!v) return;
    const short = GIFT_REASONS.find(([l]) => l === v.reason)?.[1] || 'その他';
    const note = `${short}${v.note.trim() ? `：${v.note.trim()}` : ''}`;
    try {
      await must(sb.rpc('admin_gift_credit', { p_member: el.dataset.member, p_kind: 'video', p_note: note }));
    } catch (e) {
      if (/admin_gift_credit|function|schema cache/i.test(e.message || '')) throw new Error('データベースの更新（20261031000000_credit_gift.sql の実行）が必要です');
      throw e;
    }
    toast('🎁 動画1回を無料で付与しました'); render();
  },
  'credit-delete': async (el) => {
    if (!(await confirmDialog({ title: 'この権利を取り消しますか？', body: '<p>まだ使っていない権利を1回分なくします（間違えて追加したときなど）。</p>', ok: '取り消す' }))) return;
    await must(sb.from('credits').delete().eq('id', el.dataset.id));
    toast('権利を取り消しました'); render();
  },
  'meeting-move': async (el) => {
    const [d, t] = splitLocal(el.dataset.at);
    const [staffOn, staff, cur, zoom] = await Promise.all([meetingStaffOn(), staffList(),
      sb.from('meetings').select('*').eq('id', el.dataset.id).maybeSingle().then((x) => (x.error ? null : x.data), () => null), staffZoom()]);
    const linkOn = !!cur && 'join_url' in cur;
    const fallback = zoom.get(el.dataset.staff || '')?.zoom_url || local.get(MEET_URL_KEY) || '';
    const v = await confirmDialog({
      title: 'ミーティングの日時・対応者・参加リンク',
      body: `<div class="form modal-form"><div class="grid"><div><label>日付</label><input name="date" type="date" value="${d}" required></div>
        <div><label>開始時刻</label><input name="time" type="time" value="${t}" step="300" required></div></div>
        <label>時間（分）</label><input name="duration_min" type="number" min="5" max="180" value="${esc(el.dataset.min || MEETING_MIN)}" required>
        ${staffOn ? `<label>対応するコーチ</label><select name="staff_id" data-zoom-staff>${staffOptions(staff, el.dataset.staff || '')}</select>` : ''}
        ${linkOn ? meetLinkFields(cur.join_url || fallback, cur.join_info || (cur.join_url ? '' : zoom.get(el.dataset.staff || '')?.zoom_note || '')) : ''}</div>`,
      ok: '変更する',
      // コーチを変えたら、その人のZoomに入れ替える
      onOpen: (wrap) => { if (linkOn && staffOn) wrap.querySelector('[data-zoom-staff]')?.addEventListener('change', () => fillZoomFromStaff(wrap, zoom, true)); },
    });
    if (!v) return;
    const at = new Date(`${v.date}T${v.time}`);
    const staffId = staffOn ? v.staff_id || null : null;
    if (staffOn && !(await confirmClash(staffId, at.toISOString(), el.dataset.id, staff))) return;
    const moved = !cur || new Date(cur.scheduled_at).getTime() !== at.getTime();
    // 状態（実施・キャンセル・欠席）は変えない。キャンセル・欠席の予約の日時を変えたときだけ、予定に戻すか確かめる（⑳）
    let status = cur?.status || 'scheduled';
    if (moved && ['canceled', 'no_show'].includes(status)) {
      const back = await confirmDialog({ title: 'この予約を「予定」に戻しますか？', body: `<p>いまは「${status === 'canceled' ? 'キャンセル' : '欠席'}」になっています。予定に戻すと、支払い方法が「回数」のときは回数を1回使います。</p>`, ok: '予定に戻す', cancel: '状態はそのまま' });
      if (back) status = 'scheduled';
    }
    const row = { scheduled_at: at.toISOString(), duration_min: Number(v.duration_min) || MEETING_MIN, status, ...(staffOn ? { staff_id: staffId } : {}), ...(linkOn ? meetLinkRow(v) : {}) };
    // 日時を変えたら、事前アンケートのお願い・前日のお知らせメールを、新しい日時でもう一度送れるようにする
    if (moved && cur && 'pre_reminded_at' in cur) row.pre_reminded_at = null;
    if (moved && cur && 'reminded_at' in cur) row.reminded_at = null;
    await must(sb.from('meetings').update(row).eq('id', el.dataset.id));
    toast(`${fmtShort(at.toISOString())} に変更しました`); render();
  },
  'meeting-status': async (el) => {
    const label = { canceled: 'キャンセル', no_show: '欠席' }[el.dataset.status];
    if (!(await confirmDialog({ title: `このミーティングを「${label}」にしますか？`, body: '<p>あとからミーティングモードの「ミーティングの記録」で変更できます。</p>', ok: `${label}にする` }))) return;
    await must(sb.from('meetings').update({ status: el.dataset.status }).eq('id', el.dataset.id));
    toast(`${label}にしました`); render();
  },
  'meeting-done': async (el) => {
    const m = await must(sb.from('meetings').select('id, member_id, scheduled_at, status, summary, profiles!member_id(name)').eq('id', el.dataset.id).single());
    const v = await confirmDialog({
      title: 'ミーティングの結果',
      body: `<p class="muted small" style="margin:0 0 6px">${esc(m.profiles?.name || '')}さん・${fmtShort(m.scheduled_at)}</p>
        <div class="form modal-form">
        <label>結果</label><div class="seg-radio">
          ${[['done', '完了'], ['no_show', '欠席'], ['canceled', 'キャンセル']].map(([k, l]) => `<label><input type="radio" name="status_${m.id}" value="${k}"${(m.status === 'scheduled' ? 'done' : m.status) === k ? ' checked' : ''} data-status-radio><span>${l}</span></label>`).join('')}</div>
        <input type="hidden" name="status" value="${m.status === 'scheduled' ? 'done' : m.status}">
        <label>ミーティングのまとめ <span class="muted">（会員のホームに表示されます）</span></label>
        <textarea name="summary" rows="4" maxlength="2000" placeholder="例：切り返しのタイミングを確認。来月はインパクトの形に取り組む">${esc(m.summary || '')}</textarea>
        <label>担当者メモ <span class="muted">（会員には見えません・任意）</span></label>
        <textarea name="note" rows="2" maxlength="2000" placeholder="例：腰に違和感あり。次回まで様子を見る"></textarea>
      </div>`,
      ok: '保存する',
    });
    if (!v) return;
    await must(sb.from('meetings').update({ status: v.status, summary: v.summary.trim() }).eq('id', m.id));
    if (v.note.trim()) await must(sb.from('staff_notes').insert({ member_id: m.member_id, body: `【ミーティング ${fmtShort(m.scheduled_at)}】${v.note.trim()}` }));
    toast('ミーティングの結果を保存しました'); render();
  },
  'celebrate-thanks': async () => {
    await sb.rpc('mark_celebrations_seen').then(() => {}, () => {});
    state.celebrateUnread = 0;
    playCupIn();
    toast('🏆 これからも一緒にがんばりましょう！');
    render();
  },
  'wiz-open': () => openWizard(),
  'wiz-close': async () => {
    const q = document.querySelector('#wiz textarea[name="question"]');
    if (q && q.value.trim() && q.value !== q.defaultValue && !(await confirmDialog({ title: '書きかけの文があります', body: '<p>閉じると、書いたお悩み・質問は消えます。閉じますか？</p>', ok: '閉じる', cancel: '書き続ける' }))) return;
    document.getElementById('wiz')?.classList.add('hidden'); document.body.classList.remove('wiz-open');
  },
  'wiz-back': () => { const w = document.getElementById('wiz'); wizGo(Math.max(1, Number(w.dataset.step) - 1)); },
  'wiz-goto': (el) => wizGo(Number(el.dataset.step)),
  'wiz-next': () => { const w = document.getElementById('wiz'); wizGo(Number(w.dataset.step) + 1); },
  'wiz-use-handoff': () => {
    const f = document.querySelector('#wiz form');
    f.video.value = ''; f.use_handoff.value = '1';
    wizShowChosen(null); wizGo(2);
  },
  'wiz-pick': (el) => {
    const f = el.closest('form');
    f.elements[el.dataset.field].value = el.dataset.value;
    el.parentElement.querySelectorAll('.wiz-pick').forEach((b) => b.classList.toggle('on', b === el));
    el.closest('.wiz-step').querySelectorAll('.wiz-pick').forEach((b) => b.classList.toggle('on', b === el));
    setTimeout(() => wizGo(el.dataset.field === 'club' ? 3 : 4), 180);
  },
  'open-glossary': () => { state.helpFrom = location.hash.replace(/^#\/?/, ''); go('help/words'); },
  'ann-stop': async (el) => {
    const ok = await confirmDialog({ title: 'お知らせを取り下げますか？', body: `<p>「${esc(el.dataset.title)}」を、まだ見ていない会員にも表示しないようにします。</p>`, ok: '取り下げる' });
    if (!ok) return;
    await must(sb.from('announcements').update({ active: false }).eq('id', el.dataset.id));
    toast('取り下げました'); render();
  },
  'monthend-ok': (el) => { local.set('atg-monthend', el.dataset.month); render(); },
  'glossary-cat': (el) => {
    document.querySelectorAll('.gl-cat').forEach((b) => b.classList.toggle('on', b === el));
    filterGlossary();
  },
  'cele-send': async (el) => { await sendCelebration(el.dataset); },
  'account-delete': async () => {
    const p = state.profile;
    const paying = ['active', 'trialing', 'past_due', 'unpaid', 'paused'].includes(p.subscription_status) && !p.cancel_at;
    if (paying) {
      const go2 = await confirmDialog({
        title: '先に解約の手続きが必要です',
        body: '<p>月額のお支払いが続いているため、このままではアカウントを削除できません。</p><p>「契約・お支払い」から解約したあと、もう一度「アカウントを削除する」を押してください。</p>',
        ok: '解約の手続きへ',
      });
      if (go2) actions.portal(document.createElement('button'));
      return;
    }
    const cs = planCredits(p.plan) ? creditSummary(await loadCredits(p.id)) : null;
    const lost = [
      cs && (cs.video.length || cs.meeting.length) ? `残っている権利（動画${cs.video.length}回・ミーティング${cs.meeting.length}回）` : '',
      p.access_until && p.access_until >= today() ? `利用期限（${fmtDate(p.access_until)}）までの残りの期間` : '',
      p.cancel_at ? `${fmtDate(p.cancel_at)} までの残りの利用期間` : '',
    ].filter(Boolean);
    const v = await confirmDialog({
      title: 'アカウントを削除しますか？',
      body: `<p>送った動画・届いたレッスン・スコア・ドリル・練習記録など、<b>すべての記録が削除されます</b>。</p>
        ${lost.length ? `<p class="small warn-text">次のものも使えなくなります：${lost.map(esc).join('、')}</p>` : ''}
        <p class="muted small">申し込みから${DELETE_GRACE_DAYS}日間は、ログインすると元に戻せます。${DELETE_GRACE_DAYS}日を過ぎると元に戻せません。</p>
        <div class="form modal-form"><label>確認のため、パスワードを入力してください</label>
        <input name="password" type="password" autocomplete="current-password" required></div>`,
      ok: '削除を申し込む',
    });
    if (!v) return;
    const { error: authError } = await sb.auth.signInWithPassword({ email: p.email || state.session.user.email, password: v.password });
    if (authError) { toast('パスワードが違います', true); return; }
    const until = await must(sb.rpc('request_account_deletion'));
    await signOutHere();
    toast(`削除を受け付けました。${fmtDate(until)} に完全に削除されます`);
    toLogin();
  },
  'account-restore': async () => {
    await must(sb.rpc('cancel_account_deletion'));
    await loadProfile();
    toast('アカウントを元に戻しました');
    go('home');
  },
  'notice-ack': async (el) => {
    await must(sb.from('member_notices').update({ acked_at: new Date().toISOString(), acked_by: state.profile.id }).eq('id', el.dataset.id));
    toast('確認済みにしました'); render();
  },
  print: () => window.print(),
  'tpl-save': async (el) => {
    const field = el.dataset.field;
    const box = document.getElementById(field);
    const sel = box.value.slice(box.selectionStart, box.selectionEnd);
    const text = (sel || box.value).trim();
    if (!text) throw new Error('先に欄に文を入力してください（一部を選んでおくと、その部分だけを保存します）');
    const v = await confirmDialog({
      title: 'テンプレートに保存',
      body: `<div class="form modal-form"><label>名前（選ぶときに表示）</label><input name="title" maxlength="50" required placeholder="例：前傾キープの基本">
        <label>本文（${TPL_FIELDS[field]}）</label><textarea name="body" rows="5" maxlength="3000" required>${esc(text)}</textarea></div>`,
      ok: '保存する',
    });
    if (!v) return;
    const row = await must(sb.from('lesson_templates').insert({ field, title: v.title.trim(), body: v.body.trim() }).select('id, field, title, body').single());
    lessonTemplates.push(row);
    document.querySelector(`[data-tpl-bar="${field}"]`).outerHTML = tplPicker(field);
    toast(`テンプレート「${row.title}」を保存しました`);
  },
  'tpl-edit': async (el) => {
    const t = await must(sb.from('lesson_templates').select('*').eq('id', el.dataset.id).single());
    const v = await confirmDialog({
      title: 'テンプレートを編集',
      body: `<div class="form modal-form"><label>使う欄</label><select name="field">${Object.entries(TPL_FIELDS).map(([k, l]) => `<option value="${k}"${k === t.field ? ' selected' : ''}>${l}</option>`).join('')}</select>
        <label>名前</label><input name="title" maxlength="50" required value="${esc(t.title)}">
        <label>本文</label><textarea name="body" rows="7" maxlength="3000" required>${esc(t.body)}</textarea></div>`,
      ok: '保存する',
    });
    if (!v) return;
    await must(sb.from('lesson_templates').update({ field: v.field, title: v.title.trim(), body: v.body.trim() }).eq('id', t.id));
    toast('保存しました'); render();
  },
  'tpl-delete': async (el) => {
    if (!(await confirmDialog({ title: 'テンプレートを削除しますか？', body: `<p>「${esc(el.dataset.title)}」</p><p>これまでに送ったレッスンの文は消えません。</p>`, ok: '削除する' }))) return;
    await must(sb.from('lesson_templates').delete().eq('id', el.dataset.id));
    toast('削除しました'); render();
  },
  'note-pin': async (el) => {
    await must(sb.from('staff_notes').update({ pinned: el.dataset.pinned !== 'true' }).eq('id', el.dataset.id));
    render();
  },
  // 送った不具合・ご要望を取り消す（スタッフが対応する前のものだけ）
  'feedback-cancel': async (el) => {
    if (!(await confirmDialog({ title: '送った内容を取り消しますか？', body: '<p>取り消すと、スタッフにも届かなくなります。</p>', ok: '取り消す' }))) return;
    const { data, error } = await sb.from('feedback').delete().eq('id', el.dataset.id).eq('member_id', state.profile.id).eq('status', 'open').select('id');
    if (error) throw error;
    if (!data?.length) { toast('取り消せませんでした（すでにスタッフが対応したか、準備中です）', true); render(); return; }
    toast('送った内容を取り消しました'); render();
  },
  'memo-edit': (el) => {
    const card = el.closest('.memo-item'); const fm = card.querySelector('.memo-edit');
    fm.hidden = !fm.hidden; card.querySelector('.pre').hidden = !fm.hidden; card.querySelector('.note-foot').hidden = !fm.hidden;
    if (!fm.hidden) fm.body.focus();
  },
  'memo-delete': async (el) => {
    if (!(await confirmDialog({ title: 'このメモを削除しますか？', body: '<p>削除すると元に戻せません。</p>', ok: '削除する' }))) return;
    await must(sb.from('member_memos').delete().eq('id', el.dataset.id));
    toast('メモを削除しました'); render();
  },
  'note-delete': async (el) => {
    if (!(await confirmDialog({ title: 'このメモを削除しますか？', body: '<p>削除すると元に戻せません。</p>', ok: '削除する' }))) return;
    await must(sb.from('staff_notes').delete().eq('id', el.dataset.id));
    toast('メモを削除しました'); render();
  },
  'delete-round': async (el) => {
    const ok = await confirmDialog({ title: 'この記録を削除しますか？', body: `<p>${esc(el.dataset.label)}</p>`, ok: '削除する' });
    if (!ok) return;
    await must(sb.from('rounds').delete().eq('id', el.dataset.id));
    toast('削除しました'); render();
  },
  'rm-unpublish': async (el) => {
    const ok = await confirmDialog({
      title: 'このドリルの公開を取り消しますか？',
      body: `<p><b>${esc(el.dataset.title)}</b></p><p>会員のドリルページから見えなくなります（「公開準備中」と表示されます）。あとで「再公開」で戻せます。</p>`,
      ok: '取り消す',
    });
    if (!ok) return;
    await must(sb.from('roadmap_items').update({ hidden: true, published_at: null, seen_at: null }).eq('id', el.dataset.id));
    toast('公開を取り消しました'); render();
  },
  'rm-republish': async (el) => {
    const future = el.dataset.date > today();
    await must(sb.from('roadmap_items').update({ hidden: false, published_at: future ? null : new Date().toISOString() }).eq('id', el.dataset.id));
    toast(future ? `取り消しをやめました（${fmtMD(el.dataset.date)} に公開されます）` : '再公開しました'); render();
  },
  'rm-open': (el) => {
    const grid = document.getElementById('rm-grid');
    const i = Number(el.dataset.i);
    const next = grid.dataset.open === String(i) ? null : i;
    rmLayout(next);
    if (next != null) document.getElementById(`rm-panel-${i}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },
  'practice-cal': () => openPracticeCalendar(),
  // ホームのドリル欄：今日練習した／取り消す
  'rm-practice': async (el) => {
    el.disabled = true;
    if (!await recordPractice(el.dataset.item, el.dataset.day, el.dataset.on === '1')) el.disabled = false;
  },
  'shot-tap': (el) => fireShot(el.closest('.shot')),
  // スイング採点：P1〜P10 を選ぶ（読み直さずに、その場で表示を入れ替える）
  'swing-pick': (el) => {
    if (!state.swing) return;
    // どこで押したかは、描き直す前に確かめる（描き直すと、押したボタンが画面から外れて分からなくなる）
    const fromTodo = !el.closest('.sw-map, .sw-scenes');
    // 「10の場面でチェック」で押したときは、上の説明の長さが変わっても、ボタンが画面の同じ位置にとどまるようにする
    const anchor = el.closest('.sw-scenes') ? document.getElementById('sw-ps') : null;
    const top0 = anchor?.getBoundingClientRect().top;
    state.swing.sel = el.dataset.p;
    const { s: sm, sel } = state.swing;
    document.getElementById('sw-stage').innerHTML = swingGhost(sm, sel);
    document.getElementById('sw-ps').innerHTML = swingPButtons(sm, sel);
    document.getElementById('sw-detail').innerHTML = swingDetail();
    const d2 = document.getElementById('sw-detail2'); if (d2) d2.innerHTML = swingDetail(); // 「10の場面でチェック」の中にも同じ詳細を出す
    document.querySelectorAll('.sw-map .sw-lab').forEach((g) => g.classList.toggle('sel', g.dataset.p === sel));
    // 「やること」から押したときは、色分けの絵まで動かして、その場面を見せる
    if (anchor) { const d = anchor.getBoundingClientRect().top - top0; if (d) window.scrollBy(0, d); }
    if (fromTodo) document.querySelector('.sw-map')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  },
  'swing-legend': () => { const d = document.getElementById('sw-more'); if (d) { d.open = true; document.getElementById('sw-more-legend')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); } },
  'swing-save': async () => { if (state.swing?.cur) await swingMapSave(state.swing.cur); },
  'swing-del': async (el) => {
    if (!await confirmDialog({ title: 'この採点を削除しますか？', body: '会員の画面からも消えます。', ok: '削除する' })) return;
    await must(sb.from('swing_scores').delete().eq('id', el.dataset.id));
    // あとの採点のレベル（上がり下がり）を作り直す
    await swingRecompute(el.dataset.member, state.swingAdmin?.priv || []);
    toast('削除しました'); render();
  },
  // 「次にやること」の「今日の練習を記録しましょう」：すぐ下のボールまで動かして、枠を光らせる
  'go-shot': () => {
    const pad = document.querySelector('.shot');
    if (!pad) { go('drills'); return; }
    pad.scrollIntoView({ block: 'center', behavior: 'smooth' });
    pad.classList.remove('shot-call'); void pad.offsetWidth; pad.classList.add('shot-call');
  },
  'practice-today': async (el) => {
    const item = el.dataset.item;
    const t = today();
    const on = el.getAttribute('aria-pressed') !== 'true';
    el.disabled = true;
    try {
      if (on) await must(sb.from('roadmap_practice').insert({ item_id: item, member_id: state.profile.id, practiced_on: t }));
      else await must(sb.from('roadmap_practice').delete().eq('item_id', item).eq('practiced_on', t));
      const box = el.closest('.practice-log');
      box.querySelector(`[data-day="${t}"]`)?.classList.toggle('on', on);
      box.querySelector('.pl-count').textContent = box.querySelectorAll('.pl-days i.on').length;
      el.setAttribute('aria-pressed', String(on));
      el.textContent = on ? '✓ 今日は練習済み' : '✓ 今日練習した';
      el.classList.toggle('btn-gold', !on); el.classList.toggle('btn-sub', on);
      if (on) { haptic(20); playChime(); toast('ナイス練習！記録しました⛳'); checkNewBadges('drill'); }
      else { toast('今日の練習の記録を取り消しました'); render(); }
    } catch (e) { toast('保存できませんでした。電波のよいところで、もう一度お試しください。（入力した文は残っています）', true); }
    el.disabled = false;
  },
  'rm-move': (el) => {
    const row = el.closest('[data-row]');
    const other = Number(el.dataset.dir) < 0 ? row.previousElementSibling : row.nextElementSibling;
    if (!other) return;
    // 公開日はそのままにして、テーマ・ドリル・ひとことを入れ替える
    ['theme', 'drill_id', 'note'].forEach((n) => {
      const a = row.querySelector(`[name="${n}"]`); const b = other.querySelector(`[name="${n}"]`);
      [a.value, b.value] = [b.value, a.value];
    });
    rmRefresh(row); rmRefresh(other); rmDirty();
  },
  'rm-shift': (el) => {
    let row = el.closest('[data-row]');
    while (row) {
      const input = row.querySelector('[name="publish_on"]');
      if (input.value) input.value = addMonths(input.value, 1);
      rmRefresh(row);
      row = row.nextElementSibling;
    }
    rmDirty(); toast('この月から後ろの公開日を1か月ずらしました（保存すると反映されます）');
  },
  'rm-remove': (el) => {
    const row = el.closest('[data-row]');
    const f = row.closest('form');
    if (row.dataset.id) f.dataset.deleted = [f.dataset.deleted, row.dataset.id].filter(Boolean).join(',');
    row.remove(); rmRenumber(); rmDirty();
  },
  'chart-done': async (el) => {
    await must(sb.from('chart_entries').update({ next_done: el.dataset.done === '1', updated_at: new Date().toISOString() }).eq('id', el.dataset.id));
    toast(el.dataset.done === '1' ? '次回対応を済みにしました' : '未対応に戻しました'); render();
  },
  'chart-delete': async (el) => {
    if (!await confirmDialog({ title: 'この指導記録を削除しますか？', body: '削除すると元に戻せません。', ok: '削除する' })) return;
    await must(sb.from('chart_entries').delete().eq('id', el.dataset.id));
    toast('指導記録を削除しました'); render();
  },
  'rm-add': () => {
    const rows = document.querySelectorAll('#rm-rows [data-row]');
    const last = rows[rows.length - 1]?.querySelector('[name="publish_on"]').value;
    const html = rmRow({ publish_on: last ? addMonths(last, 1) : nextFirst(), theme: '', drill_id: null, note: '' }, rows.length, true);
    document.getElementById('rm-rows').insertAdjacentHTML('beforeend', html);
    rmDirty();
  },
  // 次の1年分（12か月）をまとめて足す。公開日は最後の月の翌月から毎月
  'rm-add-year': () => {
    const rows = document.querySelectorAll('#rm-rows [data-row]');
    let d = rows[rows.length - 1]?.querySelector('[name="publish_on"]').value;
    const html = Array.from({ length: 12 }, (_, k) => {
      d = d ? addMonths(d, 1) : nextFirst();
      return rmRow({ publish_on: d, theme: '', drill_id: null, note: '' }, rows.length + k, k === 0);
    }).join('');
    document.getElementById('rm-rows').insertAdjacentHTML('beforeend', html);
    rmDirty(); toast('12か月分を追加しました（保存すると反映されます）');
  },
  'drill-tag': (el) => {
    el.setAttribute('aria-pressed', String(el.getAttribute('aria-pressed') !== 'true'));
    applyDrillFilter();
  },
  'drill-tag-clear': () => {
    const box = document.querySelector('[data-drill-filter]');
    box.querySelector('.drill-search').value = '';
    box.querySelectorAll('.tag-chip').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    applyDrillFilter();
  },
  'delete-drill': async (el) => {
    const used = Number(el.dataset.used);
    const ok = await confirmDialog({
      title: 'このドリルを削除しますか？',
      body: `<p><b>${esc(el.dataset.title)}</b></p><p>${used ? `${used}件のレッスンで使われています。削除すると、会員のドリル一覧からも見られなくなります。` : 'まだどのレッスンにも使われていません。'}</p>`,
      ok: '削除する',
    });
    if (!ok) return;
    if (el.dataset.path) {
      const { error } = await sb.storage.from(DRILL_BUCKET).remove([el.dataset.path]);
      if (error) throw error;
    }
    await must(sb.from('drills').delete().eq('id', el.dataset.id));
    toast('ドリルを削除しました'); go('admin/drills');
  },
  'vid-rate': (el) => {
    const v = el.closest('.vid-wrap').querySelector('video');
    v.playbackRate = Number(el.dataset.rate);
    el.parentElement.querySelectorAll('button').forEach((b) => { const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  },
  'jump': (el) => {
    const t = document.getElementById(el.dataset.to);
    if (t) t.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  },
  'cmp-toggle': (el) => {
    const box = el.nextElementSibling;
    box.hidden = !box.hidden;
    el.setAttribute('aria-expanded', String(!box.hidden));
    if (box.hidden) box.querySelectorAll('video').forEach((v) => v.pause());
  },
  'cmp-play': (el) => {
    const vs = [...el.closest('.cmp').querySelectorAll('video')];
    if (vs.some((v) => v.paused)) {
      el.textContent = '❚❚ 止める';
      Promise.all(vs.map((v) => v.play())).catch(() => { vs.forEach((v) => v.pause()); el.textContent = '▶ 同時に再生'; });
    }
    else { vs.forEach((v) => v.pause()); el.textContent = '▶ 同時に再生'; }
  },
  'cmp-rate': (el) => {
    el.closest('.cmp').querySelectorAll('video').forEach((v) => { v.playbackRate = Number(el.dataset.rate); });
    el.parentElement.querySelectorAll('button').forEach((b) => { const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  },
  'cmp-step': (el) => {
    const box = el.closest('.cmp');
    box.querySelectorAll('video').forEach((v) => { v.pause(); v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + Number(el.dataset.dir) / 30)); });
    box.querySelector('[data-action="cmp-play"]').textContent = '▶ 同時に再生';
  },
  // ドリルのお気に入り（5つまで。動画はコピーせず、しおりだけを保存）
  'drill-fav': async (el) => {
    const id = el.dataset.id;
    const favs = state.drillFavs;
    if (!favs) return;
    if (favs.has(id)) {
      await must(sb.from('drill_favorites').delete().eq('member_id', state.profile.id).eq('drill_id', id));
      toast('お気に入りから外しました');
    } else {
      if (favs.size >= DRILL_FAV_MAX) { toast(`お気に入りのドリルは${DRILL_FAV_MAX}つまでです。ほかのドリルの★を外してから押してください`); return; }
      await must(sb.from('drill_favorites').insert({ member_id: state.profile.id, drill_id: id }));
      toast('★ お気に入りにしました（ドリルのページのいちばん上に出ます）');
    }
    render();
  },
  // コーチの解説動画のお気に入り（3つまで。お気に入りは3か月たっても消えない）
  'cv-fav': async (el) => {
    const on = el.dataset.on === '1';
    if (!on) {
      const ok = await confirmDialog({ title: 'お気に入りを外しますか？',
        body: `<p>外すと、ふつうの解説動画と同じく<b>レッスンから${COACH_VIDEO_RETENTION_LABEL}</b>で自動で削除されます。すでに${COACH_VIDEO_RETENTION_LABEL}を過ぎていると、<b>近いうちに削除され、元に戻せません</b>。</p>`, ok: '外す' });
      if (!ok) return;
    }
    const r = await sb.rpc('set_coach_video_favorite', { p_lesson: el.dataset.id, p_on: on });
    if (r.error) throw new Error(r.error.message);
    toast(on ? '★ お気に入りにしました（消えずに残ります）' : 'お気に入りを外しました'); render();
  },
  // 見比べ：右に出す動画を切り替える
  // 送った動画のお気に入り（3つまで。お気に入りは3か月たっても消えない）
  'fav-on': async (el) => {
    const r = await sb.rpc('set_submission_favorite', { p_sub: el.dataset.id, p_on: true });
    if (!r.error) { toast('★ お気に入りにしました（3か月たっても消えません）'); render(); return; }
    if (!/3つまで/.test(r.error.message || '')) throw new Error(r.error.message);
    // 3つ埋まっているとき：どれを外して入れ替えるかを選ぶ
    const favs = await must(sb.from('submissions').select('id, created_at, club, angle').eq('member_id', state.profile.id).not('favorite_at', 'is', null).order('created_at'));
    const old = (x) => daysLeft(videoExpiry(x.created_at)) === 0;
    const v = await confirmDialog({
      title: 'お気に入りは3つまでです',
      body: `<p>どれかを外すと、この動画をお気に入りにできます。外す動画を選んでください。</p>
        <div class="form modal-form"><label>外す動画</label><select name="old" required>${favs.map((x) => `<option value="${x.id}">${fmtDate(x.created_at)}　${esc(x.club)} / ${esc(x.angle)}${old(x) ? '（外すと削除されます）' : ''}</option>`).join('')}</select></div>
        <p class="small warn-text">⚠ 外した動画は、ふつうの動画と同じく<b>送ってから3か月で自動で削除</b>されます。すでに3か月を過ぎている動画は、<b>近いうちに削除され、元に戻せません</b>。</p>`,
      ok: '外して入れ替える',
    });
    if (!v) return;
    await must(sb.rpc('set_submission_favorite', { p_sub: v.old, p_on: false }));
    await must(sb.rpc('set_submission_favorite', { p_sub: el.dataset.id, p_on: true }));
    toast('お気に入りを入れ替えました'); render();
  },
  'fav-off': async (el) => {
    const exp = videoExpiry(el.dataset.created);
    const over = daysLeft(exp) === 0;
    const ok = await confirmDialog({
      title: 'お気に入りを外しますか？',
      body: over
        ? '<p class="warn-text">⚠ この動画は送ってから3か月を過ぎているため、外すと<b>近いうちに自動で削除され、元に戻せません</b>。</p>'
        : `<p>外すと、ふつうの動画と同じく <b>${fmtDate(exp.toISOString())}</b>（送ってから3か月）に自動で削除されます。</p>`,
      ok: '外す',
    });
    if (!ok) return;
    await must(sb.rpc('set_submission_favorite', { p_sub: el.dataset.id, p_on: false }));
    toast('お気に入りを外しました'); render();
  },
  'cmp-pick': (el) => {
    const box = el.closest('.cmp'); const fig = box.querySelector('.cmp-right'); const v = fig.querySelector('video');
    box.querySelectorAll('video').forEach((x) => x.pause());
    box.querySelector('[data-action="cmp-play"]').textContent = '▶ 同時に再生';
    v.src = `${el.dataset.url}#t=0.1`; v.load();
    const rate = Number(box.querySelector('[data-action="cmp-rate"].on')?.dataset.rate || 1);
    v.addEventListener('loadedmetadata', () => { v.playbackRate = rate; }, { once: true });
    fig.querySelector('.cmp-r-label').textContent = el.dataset.label;
    fig.querySelector('.cmp-r-small').textContent = el.dataset.small;
    el.parentElement.querySelectorAll('button').forEach((b) => { const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
  },
  'cmp-one': (el) => {
    const v = el.closest('figure').querySelector('video');
    v.pause();
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + Number(el.dataset.dir) / 30));
    el.closest('.cmp').querySelector('[data-action="cmp-play"]').textContent = '▶ 同時に再生';
  },
  'vid-step': (el) => {
    const v = el.closest('.vid-wrap').querySelector('video');
    v.pause();
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + Number(el.dataset.dir) / 30));
  },
  'member-filter': (el) => {
    state.memberFilter = el.dataset.filter;
    document.querySelectorAll('[data-action="member-filter"]').forEach((b) => { const on = b === el; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    applyMemberFilter();
  },
  'draft-discard': (el) => { local.del(el.dataset.key); toast('書きかけを捨てました'); render(); },
  'delete-lesson': async (el) => {
    const ok = await confirmDialog({
      title: 'このレッスンを取り消しますか？',
      body: `<p>${el.dataset.title ? `<b>「${esc(el.dataset.title)}」</b><br>` : ''}会員のページから見えなくなります。元に戻せません。</p>
        <p class="muted small">提出動画への返信だった場合は、その動画が「確認待ち」に戻るので、あらためてレッスンを書けます。</p>`,
      ok: '取り消す',
    });
    if (!ok) return;
    const l = await must(sb.from('lessons').select('id, submission_id').eq('id', el.dataset.id).maybeSingle());
    await must(sb.from('lessons').delete().eq('id', el.dataset.id));
    let back = false;
    if (l?.submission_id) {
      const rest = await must(sb.from('lessons').select('id').eq('submission_id', l.submission_id));
      if (!rest.length) { await must(sb.from('submissions').update({ status: 'pending' }).eq('id', l.submission_id)); back = true; }
    }
    toast(back ? 'レッスンを取り消しました。提出動画は確認待ちに戻りました' : 'レッスンを取り消しました');
    if (el.dataset.stay) render(); else go(`admin/member/${el.dataset.member}`);
  },
  // 会員詳細のタブ：画面を読み直さずに切り替える（アドレスにも残すので、保存して描き直しても同じタブのまま）
  'md-tab': (el) => {
    const t = el.dataset.tab;
    document.querySelectorAll('.md-pane').forEach((p) => { p.hidden = p.dataset.pane !== t; });
    document.querySelectorAll('.md-tabs [data-tab]').forEach((b) => { const on = b.dataset.tab === t; b.classList.toggle('on', on); b.setAttribute('aria-selected', on); });
    const id = getRoute()[2];
    const h = `#/admin/member/${id}${t === 'summary' ? '' : `/${t}`}`;
    try { history.replaceState(history.state, '', h); } catch { /* 何もしない */ }
    paintedRoute = h; state.curRoute = h;
    const bar = document.querySelector('.md-tabs');
    bar?.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (bar && bar.getBoundingClientRect().top < 0) window.scrollTo({ top: window.scrollY + bar.getBoundingClientRect().top - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--top-h')) || 0) });
  },
  'quota-reset': async (el) => {
    const ok = await confirmDialog({
      title: '今月の提出回数を0に戻しますか？',
      body: `<p>今月送られた動画 <b>${esc(el.dataset.count)}本</b> を、提出回数に数えないようにします（使った権利が戻ります）。動画とレッスンはそのまま残ります。</p>
        <p class="muted small">1本だけ戻したいときは、下の「提出動画」から動画を開いて「この動画を提出回数に数えない」を押してください。</p>`,
      ok: '0に戻す',
    });
    if (!ok) return;
    await must(sb.from('submissions').update({ quota_exempt: true }).eq('member_id', el.dataset.member).gte('created_at', monthStart()));
    toast('今月の提出回数を0に戻しました'); render();
  },
  'sub-exempt': async (el) => {
    const on = el.dataset.on === '1';
    const ok = await confirmDialog(on
      ? { title: 'この動画を提出回数に数えないようにしますか？', body: '<p>使った動画の権利が<b>1回戻り</b>、もう1本送れるようになります。動画とレッスンはそのまま残ります。</p>', ok: '1本戻す' }
      : { title: 'この動画を提出回数に数えるように戻しますか？', body: '<p>動画の権利を<b>1回使います</b>（残りがないときは戻せません）。</p>', ok: '数えるように戻す' });
    if (!ok) return;
    await must(sb.from('submissions').update({ quota_exempt: on }).eq('id', el.dataset.id));
    toast(on ? 'この動画を提出回数に数えないようにしました（1本戻りました）' : '提出回数に数えるように戻しました'); render();
  },
};

const forms = {
  'swing-score': async (f) => {
    const checks = [...f.querySelectorAll('input[name="chk"]:checked')].map((x) => x.value);
    // これから直していきたいところ（スタッフが選んだもの。空なら自動）
    const focus = [0, 1, 2].map((k) => {
      const id = f[`f_id_${k}`].value; const text = f[`f_text_${k}`].value.trim();
      if (id === '__free') { if (!text) throw new Error(`これから直していきたいところの${k + 1}つ目：「自由に書く」を選んだときは、文を入れてください`); return { id: null, text }; }
      return id ? { id, text } : null;
    }).filter(Boolean);
    // 必須の免除（身体的な特徴でできない場合だけ・理由が必要・1人2項目まで）
    const prevList = (state.swingAdmin?.priv || []).filter((x) => x?.id);
    const prevEx = new Map(prevList.filter((x) => !x.ended_on).map((x) => [x.id, x]));
    const active = [...f.querySelectorAll('input[name="ex"]:checked')].map((x) => {
      const id = x.value; const reason = f[`ex_r_${id}`].value; const memo = f[`ex_m_${id}`].value.trim();
      if (!reason) throw new Error(`${id} の免除：理由（ケガ・痛み／体の柔らかさ・体格／年齢・体力）を選んでください`);
      if (!memo) throw new Error(`${id} の免除：どんな身体的な特徴でできないのか、具体的に書いてください`);
      const pv = prevEx.get(id); const keep = pv && pv.until && pv.until >= today();
      return { id, reason, memo, by: keep ? pv.by : state.profile.id, since: keep ? pv.since : today(), until: keep ? pv.until : isoDaysFrom(SWING_EXEMPT_DAYS).slice(0, 10) };
    });
    if (active.length > SWING_EXEMPT_MAX) throw new Error(`必須の免除は、1人${SWING_EXEMPT_MAX}項目までです`);
    // 終わった免除は消さずに「終わった日」を付けて残す（過去の採点のレベルが変わらないように。㉑）
    const nextDay = (ymd) => { const [y, mo, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10); };
    const kept = new Set(active.filter((a) => prevEx.get(a.id)?.since === a.since).map((a) => a.id));
    const history = prevList.filter((x) => x.ended_on || !kept.has(x.id)).map((x) => (x.ended_on ? x
      : { ...x, ended_on: x.until && x.until < today() ? nextDay(x.until) : today() }));
    const exempt = [...history, ...active];
    const comments = {}, drills = {};
    for (const [id] of SWING_P) {
      const c = f[`c_${id}`].value.trim(); if (c) comments[id] = c;
      const d = f[`d_${id}`].value; if (d) drills[id] = d;
    }
    const row = swingFormRow(f);
    await must(sb.from('swing_scores').insert({
      member_id: f.dataset.member, lesson_id: f.lesson_id.value || null, scored_on: f.scored_on.value || today(),
      scores: { v: 2, checks, focus, near: row.scores.near.filter((id) => !checks.includes(id)), target: row.scores.target, dist: row.scores.dist },
      comments, drills, note: f.note.value.trim(), created_by: state.profile.id,
    }));
    // 免除はスタッフだけが読める表へ（体の事情のメモを含むため）。採点を保存できてから書く
    await must(sb.from('swing_private').upsert({ member_id: f.dataset.member, exempt, updated_at: new Date().toISOString() }, { onConflict: 'member_id' }));
    // 会員の画面に出す結果（summary）を、古い順に作り直す（日付をさかのぼって入れたときも、レベルの流れが合うように）
    await swingRecompute(f.dataset.member, exempt);
    toast('採点を保存しました。会員のホームとスイング採点の画面に表示されます'); render();
  },
  concierge: async (f) => {
    const cat = f.querySelector('input[name="category"]:checked')?.value;
    if (!cat) throw new Error('ご用件を選んでください');
    const body = f.body.value.trim(); if (!body) throw new Error('内容を入力してください');
    // 「回数の追加」は、データベースの設定（20261201000000_concierge_credits.sql）の前なら「その他」として送る
    const sent = await sb.from('concierge_messages').insert({ member_id: state.profile.id, category: cat, body });
    if (sent.error && cat === 'credits') await must(sb.from('concierge_messages').insert({ member_id: state.profile.id, category: 'other', body: `【回数の追加】${body}`.slice(0, 1000) }));
    else if (sent.error) throw sent.error;
    toast('送りました。お返事までお待ちください'); render();
  },
  'cc-reply': async (f) => {
    const body = f.body.value.trim(); if (!body) throw new Error('返信を入力してください');
    const sent = await must(sb.from('concierge_messages').insert({ member_id: f.member_id.value, from_staff: true, body }).select('id').single());
    badgeAt = 0;
    // 会員にメールでも知らせる（お知らせメールを止めている会員・1時間以内に送った会員には送らない）
    let note = '送りました';
    if (f.email?.checked && sent?.id) {
      try {
        const r = await callFunction('notify-concierge', { message_id: sent.id });
        note = r?.sent ? '送りました（会員にメールでも知らせました）' : `送りました（${r?.reason || 'メールは送っていません'}）`;
      } catch {
        note = '送りました（お知らせメールは送れませんでした）';
      }
    }
    toast(note); render();
  },
  // スタッフのZoomの部屋（ミーティングを登録するとき、このコーチを選ぶと参加リンクに入る）
  'staff-zoom': async (f) => {
    let url = f.zoom_url.value.trim();
    if (url && !/^https?:\/\//i.test(url) && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(url)) url = `https://${url}`;
    if (url && !/^https?:\/\/\S+$/i.test(url)) throw new Error('Zoomのリンクは https:// から始まるURLを入れてください');
    const r = await sb.from('staff_settings').upsert({ staff_id: f.dataset.id, zoom_url: url || null, zoom_note: f.zoom_note.value.trim(), updated_at: new Date().toISOString() }, { onConflict: 'staff_id' });
    if (r.error) throw new Error(/staff_settings|schema cache|does not exist/i.test(r.error.message || '') ? 'データベースの更新（20261123100000_staff_tools.sql の実行）が必要です' : r.error.message);
    staffZoomCache = null;
    toast('Zoomの部屋を保存しました'); render();
  },
  'cc-open': async (f) => { if (f.member_id.value) go(`admin/concierge/${f.member_id.value}`); },
  'meeting-pre': async (f) => {
    await must(sb.rpc('submit_meeting_pre', { p_meeting: f.dataset.id, p_done: f.pre_done.value.trim(), p_trouble: f.pre_trouble.value.trim(), p_ask: f.pre_ask.value.trim() }));
    toast('事前アンケートを送りました。ミーティングでお待ちしています'); go('home');
  },
  'mtg-prep': async (f) => {
    const memo = f.prep_memo.value.trim();
    if (f.dataset.legacy) await must(sb.from('meetings').update({ prep_memo: memo }).eq('id', f.dataset.id));
    else await must(sb.from('meeting_prep').upsert({ meeting_id: f.dataset.id, memo, updated_at: new Date().toISOString() }, { onConflict: 'meeting_id' }));
    toast('準備メモを保存しました');
  },
  'mtg-record': async (f) => {
    const v = (n) => (f[n]?.value || '').trim();
    const status = f.querySelector('input[name="mstatus"]:checked')?.value || 'done';
    const member = f.dataset.member;
    const mt = await must(sb.from('meetings').select('*').eq('id', f.dataset.id).single());
    if (status !== 'done') {
      await must(sb.from('meetings').update({ status }).eq('id', f.dataset.id));
      if (v('memo')) await must(sb.from('staff_notes').insert({ member_id: member, body: `【ミーティング ${fmtShort(mt.scheduled_at)}】${v('memo')}` }));
      toast(status === 'no_show' ? '欠席として保存しました' : 'キャンセルとして保存しました'); render(); return;
    }
    if (!v('summary')) throw new Error('会員へのまとめを入れてください（①〜⑤を書くと自動で作られます）');
    // 電子カルテに残す内容（Zoomの要約は①のあとに付ける）。長すぎて切れるときは、先に知らせる
    const ai = v('ai');
    const linkOn = 'chart_entry_id' in mt;
    const max = linkOn ? CHART_CONTENT_MAX : CHART_CONTENT_MAX_OLD;
    let content = `${v('content') || 'ミーティング'}${ai ? `${ZOOM_MARK}${ai}` : ''}`;
    if (content.length > max) {
      const ok = await confirmDialog({
        title: '記録が長すぎます',
        body: `<p>①とZoomの要約を合わせて <b>${content.length.toLocaleString()}文字</b> あります。カルテに残せるのは ${max.toLocaleString()}文字までのため、<b>最後の${(content.length - max).toLocaleString()}文字が保存されません</b>。</p>
          <p class="small">全部残したいときは「キャンセル」を押して、Zoomの要約を短くしてください。</p>`,
        ok: '切って保存する',
      });
      if (!ok) return;
      content = content.slice(0, max);
    }
    await must(sb.from('meetings').update({ status: 'done', summary: v('summary') }).eq('id', f.dataset.id));
    const base = { kind: 'meeting', content, issues: v('issues'), drills: v('drills'), next_action: v('next_action') || 'なし' };
    const more = { changes: v('changes'), pending: v('memo') };
    // すでに記録があれば書き換える（記録を消していたら、新しく作る）
    let entryId = null;
    if (linkOn && mt.chart_entry_id) {
      const u = await sb.from('chart_entries').update({ ...base, ...more, updated_at: new Date().toISOString() }).eq('id', mt.chart_entry_id).select('id');
      if (u.error) throw u.error;
      if (u.data?.length) entryId = mt.chart_entry_id;
    }
    if (!entryId) {
      // カルテの日付は、記録した日ではなくミーティングの日（日本時間）
      const row = { ...base, member_id: member, entry_date: f.dataset.day || today() };
      let r = await sb.from('chart_entries').insert({ ...row, ...more }).select('id').single();
      if (r.error) r = await sb.from('chart_entries').insert({ ...row, content: [content, v('changes') && `よくなった点：${v('changes')}`, v('memo') && `メモ：${v('memo')}`].filter(Boolean).join('\n').slice(0, max) }).select('id').single();
      if (r.error) {
        const txt = [v('content'), ai && `Zoomの要約：${ai}`, v('changes') && `よくなった点：${v('changes')}`, v('issues') && `アドバイス：${v('issues')}`, v('drills') && `ドリル：${v('drills')}`, v('next_action') && `次回：${v('next_action')}`, v('memo') && `メモ：${v('memo')}`].filter(Boolean).join('\n');
        if (txt) await must(sb.from('staff_notes').insert({ member_id: member, body: `【ミーティング ${fmtShort(mt.scheduled_at)}】${txt}`.slice(0, 2000) }));
      } else entryId = r.data?.id || null;
      if (entryId && linkOn) await must(sb.from('meetings').update({ chart_entry_id: entryId }).eq('id', f.dataset.id));
    }
    if (f.notify?.checked) {
      const msg = { member_id: member, from_staff: true, body: '本日はオンラインミーティングありがとうございました。\nホームの「前回のミーティングのまとめ」に、今日のポイントと次の練習を載せました。次の動画もお待ちしています。' };
      // 自動の連絡として送る（お返事待ちの判定に数えない）。データベースの更新前は、しるしなしで送る
      const r = await sb.from('concierge_messages').insert({ ...msg, is_auto: true }).then((x) => x, (e) => ({ error: e }));
      if (r.error) await sb.from('concierge_messages').insert(msg).then(() => {}, () => {});
    }
    toast(mt.status === 'done' ? 'ミーティングの記録を書き換えました' : 'ミーティングの記録を保存しました'); render();
  },
  login: async (f) => {
    unlockAudio();
    // ログインしたら、そのあと必ずオープニング動画を流す（同じ画面で一度ログアウトしてから入り直した場合も）。
    // 押した操作の中で動画を用意しておく（iPhone で確実に流すため）
    state.introForce = true;
    primeIntro();
    const { error } = await sb.auth.signInWithPassword({ email: f.email.value.trim(), password: f.password.value });
    if (error) {
      state.introForce = false; state.introEl = null;
      // 確認メールのリンクをまだ押していない人には、送り直しのボタンも出す
      if (error.code === 'email_not_confirmed' || /email not confirmed/i.test(error.message || '')) {
        state.resendEmail = f.email.value.trim(); state.authMessage = authErrorJa(error); render(); return;
      }
      throw authFail(error);
    }
    local.set(LAST_EMAIL_KEY, f.email.value.trim());
    // ログインのあとはオープニング動画が流れるので、カップインの音は鳴らさない
    // 撮影画面から来てログインした場合は、そのままホームへ
    if (getRoute()[0] === 'continue') history.replaceState(null, '', `${location.pathname}#/home`);
  },
  'ad-spend': async (f) => {
    await must(sb.from('ad_spend').upsert({ month: `${f.month.value}-01`, channel: f.channel.value, amount: Number(f.amount.value), updated_at: new Date().toISOString() }, { onConflict: 'month,channel' }));
    toast('広告費を保存しました'); render();
  },
  'haco-map': async (f) => {
    const sels = [...f.querySelectorAll('select[name^="map_"]')];
    const keep = []; const drop = [];
    sels.forEach((sel) => {
      const id = Number(sel.name.slice(4));
      if (sel.value) keep.push({ hacomono_plan_id: id, hacomono_plan_name: sel.dataset.name || '', app_plan: sel.value, months: planMonths(sel.value), updated_at: new Date().toISOString() });
      else drop.push(id);
    });
    if (keep.length) await must(sb.from('hacomono_plan_map').upsert(keep, { onConflict: 'hacomono_plan_id' }));
    if (drop.length) await must(sb.from('hacomono_plan_map').delete().in('hacomono_plan_id', drop));
    toast(`保存しました（オンラインのプラン ${keep.length}件）`); render();
  },
  'haco-link': async (f) => {
    const r = await callFunction('hacomono-sync', { mode: 'link', member_id: f.member_id.value, hacomono_member_id: Number(f.hacomono_member_id.value) });
    toast(`結びました：${(HACO_STATUS[r.status] || [r.status])[0]}`); render();
  },
  'partner-add': async (f) => {
    const name = f.name.value.trim(); const code = f.code.value.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,30}$/.test(code)) throw new Error('コードは半角の英小文字・数字で入れてください（例：tanaka）');
    const r = await sb.from('referral_partners').insert({ name, code });
    if (r.error) throw new Error(/duplicate|unique/i.test(r.error.message || '') ? 'このコードはもう使われています' : r.error.message);
    toast('追加しました'); render();
  },
  survey: async (f) => {
    const val = (k) => f.querySelector(`[name="${k}"]:checked`)?.value || '';
    // 生年月日から年代を出す（統計の「年代」はこれを使う）
    const bd = f.birth_date?.value || '';
    let age = null;
    if (bd) { const t = today(); age = Number(t.slice(0, 4)) - Number(bd.slice(0, 4)) - (t.slice(5) < bd.slice(5) ? 1 : 0); }
    const band = age == null ? '' : age < 20 ? '10s' : age >= 70 ? '70s' : `${Math.floor(age / 10)}0s`;
    const referral = val('referral');
    const partner = f.referral_partner?.value || '';
    const row = { member_id: state.profile.id, referral, referral_note: f.referral_note.value.trim(), golf_years: val('golf_years'),
      score_band: val('score_band'), prefecture: f.prefecture.value, store_use: val('store_use'), updated_at: new Date().toISOString() };
    if (band) row.age_band = band;
    const partnerId = referral === 'bunbu' && partner && partner !== 'unknown' ? partner : null;
    // データベースの更新（生年月日・演者の欄）の前でも、ほかの回答は保存する
    let { error } = await sb.from('member_survey').upsert({ ...row, birth_date: bd || null, referral_partner_id: partnerId }, { onConflict: 'member_id' });
    if (error) ({ error } = await sb.from('member_survey').upsert({ ...row, birth_date: bd || null }, { onConflict: 'member_id' }));
    if (error) await must(sb.from('member_survey').upsert({ ...row, referral: referral === 'bunbu' ? 'youtube' : referral }, { onConflict: 'member_id' }));
    state.surveyDone = true;
    toast('ご協力ありがとうございました！');
    go('home');
    setTimeout(() => checkNewBadges().catch(() => {}), 600);
  },
  nps: async (f) => {
    const score = Number(f.querySelector('[name="score"]:checked')?.value);
    await must(sb.from('nps_responses').insert({ member_id: state.profile.id, month: monthKey(), score, comment: f.comment.value.trim() }));
    f.closest('.ask-card').innerHTML = '<p class="center" style="margin:6px 0">ご回答ありがとうございました！</p>';
  },
  'exit-reason': async (f) => {
    const reasons = [...f.querySelectorAll('[name="reason"]:checked')].map((i) => i.value);
    if (!reasons.length && !f.comment.value.trim()) throw new Error('理由を選ぶか、ご意見を書いてください');
    await must(sb.from('exit_reasons').insert({ member_id: state.profile.id, reasons, comment: f.comment.value.trim(), source: 'member' }));
    f.closest('.ask-card').innerHTML = '<p class="center" style="margin:6px 0">お答えいただき、ありがとうございました。</p>';
  },
  'rate-comment': async (f) => {
    await must(sb.from('lesson_ratings').update({ comment: f.comment.value.trim(), updated_at: new Date().toISOString() }).eq('lesson_id', f.dataset.lesson));
    toast('コーチに届けました');
  },
  signup: async (f) => {
    const { data, error } = await sb.auth.signUp({
      email: f.email.value.trim(),
      password: f.password.value,
      // どこから来たか・選んだプランも、アカウントに保存しておく（確認メールを別のスマホやアプリで開いても消えないように）
      options: { data: { name: f.name.value.trim(), source: landingSource()?.source || '', plan_pick: planPick() }, emailRedirectTo: location.origin + location.pathname },
    });
    if (error) throw authFail(error);
    if (!data.session) {
      state.authTab = 'login';
      state.resendEmail = f.email.value.trim();
      state.authMessage = `確認メールを ${state.resendEmail} に送りました。メール内のリンクを開いて登録を完了してください。`;
      render();
    }
  },
  reset: async (f) => {
    const { error } = await sb.auth.resetPasswordForEmail(f.email.value.trim(), { redirectTo: location.origin + location.pathname });
    if (error) throw authFail(error);
    state.authMessage = '再設定メールを送りました。メール内のリンクを開いてください。届かないときは、迷惑メールフォルダをご確認ください。受信の設定で、オルタイムゴルフからのメールを受け取れるようにしてください。';
    render();
  },
  'new-password': async (f) => {
    const { error } = await sb.auth.updateUser({ password: f.password.value });
    if (error) throw authFail(error);
    state.recovery = false;
    toast('パスワードを変更しました');
    render();
  },
  'change-password': async (f) => {
    const ok = await confirmDialog({
      title: 'パスワードを変更しますか？',
      body: '<p>変更すると、次回のログインから新しいパスワードが必要になります。</p><p class="muted small">新しいパスワードは忘れないよう控えておいてください。</p>',
    });
    if (!ok) return;
    const { error } = await sb.auth.updateUser({ password: f.password.value });
    if (error) throw authFail(error);
    f.reset(); toast('パスワードを変更しました');
  },
  clubs: async (f) => {
    const picked = [...f.querySelectorAll('input[name="club"]:checked')].map((i) => i.value.trim()).filter(Boolean);
    const clubs = [...new Set(picked)];
    clubs.sort((a, b) => {
      const ia = CLUB_PRESETS.indexOf(a); const ib = CLUB_PRESETS.indexOf(b);
      return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    });
    if (clubs.length > 30) throw new Error('登録できるクラブは30本までです');
    await must(sb.from('profiles').update({ clubs }).eq('id', state.profile.id));
    await loadProfile();
    toast(clubs.length ? `Myクラブセッティングを保存しました（${clubs.length}本）` : 'Myクラブセッティングを解除しました');
    render();
  },
  notify: async (f) => {
    await must(sb.from('profiles').update({ email_notify: f.email_notify.checked }).eq('id', state.profile.id));
    await loadProfile();
    toast(f.email_notify.checked ? 'お知らせメールを受け取る設定にしました' : 'お知らせメールを停止しました');
  },
  'booking-settings': async (f) => {
    const rows = [];
    for (const el of f.querySelectorAll('input[type=checkbox][name^="h_"]')) {
      if (!el.checked) continue;
      const [, w, t] = el.name.split('_');
      rows.push({ weekday: Number(w), start_time: `${t}:00` });
    }
    const staff = [...f.querySelectorAll('input[name^="ok_"]')].map((el) => {
      const id = el.name.slice(3);
      const codes = (f[`hid_${id}`]?.value || '').toUpperCase().split(/[,、，\s]+/).filter(Boolean);
      if (codes.some((x) => !/^[A-Z0-9_-]{1,30}$/.test(x))) throw new Error('hacomono のスタッフコードは「IN0001」のように入力してください');
      return { staff_id: id, online_ok: el.checked, hacomono_instructor_codes: codes, updated_at: new Date().toISOString() };
    });
    await must(sb.from('meeting_hours').delete().gte('weekday', 0));
    if (rows.length) await must(sb.from('meeting_hours').insert(rows));
    if (staff.length) await must(sb.from('staff_settings').upsert(staff, { onConflict: 'staff_id' }));
    toast('保存しました');
    render();
  },
  'profile-name': async (f) => {
    const name = f.name.value.trim();
    if (!name) throw new Error('お名前を入力してください');
    if (name === state.profile.name) { toast('お名前は変更されていません'); return; }
    const ok = await confirmDialog({
      title: 'お名前を変更しますか？',
      body: `<dl class="modal-diff"><dt>変更前</dt><dd>${esc(state.profile.name || '（未設定）')}</dd><dt>変更後</dt><dd><b>${esc(name)}</b></dd></dl>`,
    });
    if (!ok) return;
    await must(sb.from('profiles').update({ name }).eq('id', state.profile.id));
    await loadProfile(); toast('お名前を変更しました');
  },
  submit: async (f) => {
    unlockAudio(); // スマホでは、押した瞬間に音の準備をしておかないと後で鳴らせない
    const h = state.handoff;
    // SwingFrame の動画は、撮った時刻を「ファイルの日時」にする（送り直しのとき、続きから送れるように）
    const file = f.video.files[0] || (h ? new File([h.blob], h.name || 'swingframe.mp4', { type: h.type || h.blob.type || 'video/mp4', lastModified: h.ts || Date.now() }) : null);
    if (!file) { wizGo(1); throw new Error('送る動画を選んでください'); }
    // 確認の画面より前で（キーボードの「完了」などで）送信されたときは、確認の画面へ進むだけにする（⑭）
    const wz = document.getElementById('wiz');
    if (wz && wz.dataset.step !== '5') { wizGo(5); return; }
    if (!f.club.value) { wizGo(2); throw new Error('クラブを選んでください'); }
    if (!f.angle.value) { wizGo(3); throw new Error('撮影方向を選んでください'); }
    if (file.type && !file.type.startsWith('video/')) throw new Error('動画ファイルを選んでください');
    if (!(await must(sb.rpc('can_submit_video')))) {
      render();
      throw new Error('動画を送れる回数が残っていません。追加（1回5,500円）は、コンシェルジュサポートからお申し込みください。');
    }
    // 同じ動画を送り直すときは、同じ保存先を使う。送信が済んでいれば送り直さず、記録だけをやり直す（⑦⑧）
    const key = videoKey(file);
    if (state.pendingSend?.key !== key) state.pendingSend = { key, path: `${state.profile.id}/${videoFileName(file)}`, uploaded: false };
    const ps = state.pendingSend;
    const box = document.getElementById('upload-progress');
    const bar = document.getElementById('upload-bar');
    const pct = document.getElementById('upload-percent');
    const errBox = document.getElementById('upload-error');
    if (errBox) { errBox.hidden = true; errBox.textContent = ''; }
    bar.style.width = '0%'; pct.textContent = '0%';
    box.classList.remove('hidden');
    const leaveGuard = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', leaveGuard);
    const fromSwing = !!h && !f.video.files[0];
    const mb = Math.round(file.size / 104857.6) / 10;
    const t0 = Date.now();
    try {
      try {
        if (!ps.uploaded) {
          ps.path = await uploadVideo(file, ps.path, (r) => {
            const v = Math.round(r * 100);
            bar.style.width = `${v}%`; pct.textContent = `${v}%`;
          });
          ps.uploaded = true;
        }
      } catch (e) { logEvent('upload_fail', `${mb}MB ${fromSwing ? 'SwingFrame' : 'カメラロール'}：${e.message}`); throw e; }
      const path = ps.path;
      // 前回、記録は届いたのに通信が切れて失敗と出ていたときは、もう記録しない（二重に記録して回数が2つ減らないように）
      const dup = await sb.from('submissions').select('id').eq('member_id', state.profile.id).eq('video_path', path).limit(1).then((r) => r.data?.length > 0, () => false);
      if (!dup) {
      const row = { member_id: state.profile.id, video_path: path, club: f.club.value, angle: f.angle.value, question: f.question.value.trim() };
      // 統計用（撮影方法・撮り直した回数・アップロードの時間と容量）。データベースが未更新でも送信はできるようにする
      const est = Math.round(Number(f.est_distance?.value) || 0);
      const extra = { ...(est >= 10 && est <= 400 ? { est_distance: est } : {}), capture_source: fromSwing ? 'swingframe' : 'library', takes: fromSwing && Number.isFinite(h.takes) ? h.takes : null, edited: fromSwing ? !!h.edited : null, upload_ms: Date.now() - t0, file_mb: mb };
      let { error } = await sb.from('submissions').insert({ ...row, ...extra });
      // 推定飛距離の欄がまだないデータベースでは、推定飛距離だけ外して送り直す
      if (error && ['PGRST204', '42703'].includes(error.code) && 'est_distance' in extra) { delete extra.est_distance; ({ error } = await sb.from('submissions').insert({ ...row, ...extra })); }
      if (error && ['PGRST204', '42703'].includes(error.code)) await must(sb.from('submissions').insert(row));
      else if (error) throw error;
      }
      state.pendingSend = null;
    } catch (e) {
      // 失敗したら「送信中…」を消して、画面の中で理由とやり直し方を伝える（入力した内容はそのまま）
      console.error(e);
      box.classList.add('hidden');
      bar.style.width = '0%'; pct.textContent = '0%';
      // サーバーからの日本語の理由（回数が残っていない など）は、そのまま伝える
      const msg = e?.message && HAS_JA.test(e.message) && !/送信できませんでした/.test(e.message) ? e.message
        : '動画を送信できませんでした。電波のよい場所で、もう一度「動画を送信する」を押してください。';
      if (errBox) { errBox.textContent = `${msg}何度やってもうまくいかないときは、コンシェルジュサポートでお知らせください。`; errBox.hidden = false; }
      throw new Error(msg);
    } finally {
      window.removeEventListener('beforeunload', leaveGuard);
    }
    if (h && !f.video.files[0]) await clearHandoff();
    if (f.video.files[0]) local.set('atg-last-sent', videoKey(f.video.files[0])); // 同じ動画を続けて送りそうなときに確かめる（C11）
    local.set('atg-last-club', f.club.value); local.set('atg-last-angle', f.angle.value); // 次回も同じものを最初から選んでおく
    document.body.classList.remove('wiz-open');
    playCupIn();
    toast('⛳ 動画を送信しました。コーチからの解説をお待ちください。');
    go('home');
  },
  'ann-create': async (f) => {
    const choices = f.choices.value.split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 8);
    const row = { kind: f.kind.value, title: f.title.value.trim(), body: f.body.value.trim(), choices, allow_comment: f.allow_comment.checked, audience: f.audience.value, created_by: state.profile.id };
    const ok = await confirmDialog({ title: 'お知らせを送りますか？', body: `<p><b>${esc(row.title)}</b></p><p>${row.audience === 'all' ? '登録している全員' : '契約中の会員'}が、次にアプリを開いたときにこの画面を通ります。</p>`, ok: '送る' });
    if (!ok) return;
    await must(sb.from('announcements').insert(row));
    toast('📣 お知らせを送りました'); render();
  },
  'ann-ack': async (f) => {
    const id = Number(f.dataset.id);
    const choice = f.querySelector('input[name="choice"]:checked')?.value || null;
    const comment = f.comment?.value.trim() || null;
    await sb.from('announcement_reads').insert({ announcement_id: id, member_id: state.profile.id, choice, comment }).then(() => {}, () => {});
    state.annQueue = (state.annQueue || []).filter((a) => a.id !== id);
    if (choice) toast('ご回答ありがとうございました');
    render();
  },
  'memo-add': async (f) => {
    await must(sb.from('member_memos').insert({ member_id: state.profile.id, body: f.body.value.trim() }));
    toast('メモを残しました'); render();
  },
  'memo-save': async (f) => {
    await must(sb.from('member_memos').update({ body: f.body.value.trim(), updated_at: new Date().toISOString() }).eq('id', f.dataset.id));
    toast('メモを直しました'); render();
  },
  'feedback-send': async (f) => {
    const kind = f.querySelector('input[name="kind"]:checked')?.value || 'other';
    const device = `${navigator.userAgent} / 画面 ${screen.width}×${screen.height}`.slice(0, 500);
    await must(sb.from('feedback').insert({ member_id: state.profile.id, kind, body: f.body.value.trim(), page: (state.prevRoute || '').slice(0, 200), device }));
    toast('送りました。ご協力ありがとうございます'); render();
  },
  'feedback-reply': async (f, ev) => {
    const update = { reply: f.reply.value.trim() };
    if (ev?.submitter?.name === 'done') { update.status = 'done'; update.resolved_at = new Date().toISOString(); }
    await must(sb.from('feedback').update(update).eq('id', f.dataset.id));
    toast(update.status ? '対応済みにしました' : '保存しました'); render();
  },
  'admin-profile': async (f) => {
    // 権限を変えるときは、先に確認する（スタッフにすると、すべての会員の情報が見られるようになる）
    if (f.role && f.role.value !== f.dataset.role) {
      const toStaff = f.role.value === 'admin';
      const ok = await confirmDialog({
        title: toStaff ? 'この会員をスタッフにしますか？' : 'このスタッフを会員に戻しますか？',
        body: toStaff ? '<p>すべての会員の情報が見られるようになります。動画・カルテ・連絡などもすべて見られます。スタッフ・コーチ以外にはしないでください。</p>'
          : '<p>スタッフの画面が使えなくなり、ほかの会員の情報は見られなくなります。</p>',
        ok: toStaff ? 'スタッフにする' : '会員に戻す',
      });
      if (!ok) return;
    }
    const update = {
      name: f.name.value.trim(), plan: f.plan.value || null, goal: f.goal.value.trim(),
      // ロードマップのテーマのままなら、手で書いたテーマとしては保存しない
      theme: f.theme.value.trim() === (f.theme_rm?.value || '').trim() && f.theme_rm?.value ? '' : f.theme.value.trim(),
      access_until: f.access_until.value || null,
    };
    if (f.role) update.role = f.role.value;
    // テーマを書いた月を記録（データベースの更新後だけ。同じテーマを翌月にもう一度書いたときも、その月のテーマになる）
    if (f.theme_month) update.theme_set_on = update.theme ? today() : null;
    await must(sb.from('profiles').update(update).eq('id', f.dataset.id));
    toast('保存しました'); render();
  },
  'add-task': async (f) => {
    await must(sb.from('tasks').insert({
      member_id: f.dataset.id, title: f.title.value.trim(), detail: f.detail.value.trim(), sort_order: Number(f.dataset.count),
    }));
    render();
  },
  'chart-base': async (f) => {
    const member_id = f.dataset.member;
    const coach = f.coach_name.value.trim();
    const prev = f.dataset.prevCoach || '';
    await must(sb.from('member_karte').upsert({ member_id, coach_name: coach, focus: f.focus.value.trim(), policy: f.policy.value.trim(), updated_at: new Date().toISOString(), updated_by: state.profile.id }));
    // 担当コーチが変わったら、引き継ぎの記録を自動で残す
    if (coach !== prev) {
      await must(sb.from('chart_entries').insert({ member_id, kind: 'handover', content: prev ? `担当プロを「${prev}」から「${coach || '未定'}」に変更` : `担当プロを「${coach}」に設定`, next_action: prev ? '新しい担当プロは、指導方針・申し送りとここまでの記録を確認する' : 'なし' }));
    }
    toast('カルテの基本情報を保存しました'); render();
  },
  // カルテの目標（ゴールと、今の年の節目の目標）をその場で保存する
  'chart-goals': async (f) => {
    const member_id = f.dataset.member;
    const jobs = [must(sb.from('roadmap_goals').upsert({ member_id, goal: f.goal.value.trim(), updated_at: new Date().toISOString() }))];
    f.querySelectorAll('.ch-ms[data-id]').forEach((box) => {
      const row = {};
      const ms = box.querySelector('[name="ms"]'); const msc = box.querySelector('[name="msc"]');
      if (ms) row.milestone = ms.value.trim();
      if (msc) row.milestone_check = msc.value.trim();
      if (Object.keys(row).length) jobs.push(must(sb.from('roadmap_items').update(row).eq('id', box.dataset.id)));
    });
    await Promise.all(jobs);
    toast('目標を保存しました'); render();
  },
  quotas: async (f) => {
    const rows = [...f.querySelectorAll('.quota-row')].map((row) => {
      const plan = row.dataset.plan;
      const video = Number(f.elements[`v_${plan}`].value); const meeting = Number(f.elements[`m_${plan}`].value);
      if (!(video >= 0 && video <= 20 && meeting >= 0 && meeting <= 10)) throw new Error('動画は0〜20回、ミーティングは0〜10回で入れてください');
      return { plan, video, meeting };
    });
    await must(sb.from('plan_quotas').upsert(rows));
    await loadQuotas();
    toast('プランの回数を保存しました（次の付与から反映）'); render();
  },
  'chart-entry': async (f) => {
    const row = {
      entry_date: f.entry_date.value, kind: f.kind.value,
      content: f.content.value.trim(), issues: f.issues.value.trim(), drills: f.drills.value.trim(), next_action: f.next_action.value.trim(),
      ...(f.dataset.more === '1' ? Object.fromEntries(CHART_MORE.map(([n]) => [n, f.elements[n].value.trim()])) : {}),
    };
    if (!row.content && !row.issues && !row.drills) throw new Error('「やったこと・見たこと」「課題・気づき」「ドリル・練習」のどれかを書いてください');
    if (!row.next_action) throw new Error('「次回対応」を書いてください（何もなければ「なし」）');
    if (f.dataset.id) await must(sb.from('chart_entries').update({ ...row, updated_at: new Date().toISOString() }).eq('id', f.dataset.id));
    else await must(sb.from('chart_entries').insert({ ...row, member_id: f.dataset.member }));
    toast('指導記録を保存しました'); render();
  },
  karte: async (f) => {
    const row = { member_id: f.dataset.member, updated_at: new Date().toISOString(), updated_by: state.profile.id };
    KARTE_FIELDS.forEach(([n]) => { if (f.elements[n]) row[n] = f.elements[n].value.trim(); });
    await must(sb.from('member_karte').upsert(row));
    toast('カウンセリングシートを保存しました'); render();
  },
  'tpl-new': async (f) => {
    await must(sb.from('lesson_templates').insert({ field: f.field.value, title: f.title.value.trim(), body: f.body.value.trim() }));
    toast('テンプレートを登録しました'); render();
  },
  'staff-note': async (f) => {
    const body = f.body.value.trim();
    if (!body) throw new Error('メモを入力してください');
    await must(sb.from('staff_notes').insert({ member_id: f.dataset.member, body, pinned: f.pinned.checked }));
    toast('メモを残しました'); render();
  },
  round: async (f) => {
    const out = Number(f.out_score.value);
    const inn = f.in_score.value === '' ? null : Number(f.in_score.value);
    const holes = inn == null ? 9 : 18;
    const score = out + (inn ?? 0);
    const odd = (n) => n < 27 || n > 100;
    if ((odd(out) || (inn != null && odd(inn))) && !(await confirmDialog({ title: 'このスコアで記録しますか？', body: `<p>前半 <b>${out}</b>${inn != null ? `・後半 <b>${inn}</b>` : ''} です。入力に間違いがないか確認してください。</p>`, ok: '記録する' }))) return;
    if (holes === 9 && !(await confirmDialog({ title: '9ホールとして記録しますか？', body: '<p>後半が空欄なので、9ホールの記録になります（ベスト・平均の計算には入りません）。</p>', ok: '9ホールで記録' }))) return;
    await must(sb.from('rounds').insert({
      member_id: state.profile.id, played_on: f.played_on.value, course_name: f.course_name.value.trim(), holes, score, out_score: out, in_score: inn,
      putts: f.putts.value === '' ? null : Number(f.putts.value), note: f.note.value.trim(),
    }));
    toast('スコアを記録しました⛳'); render();
  },
  reflection: async (f) => {
    await must(sb.from('roadmap_reflections').upsert({
      item_id: f.dataset.item, member_id: state.profile.id, body: f.body.value.trim(), updated_at: new Date().toISOString(),
    }));
    toast('ふり返りを保存しました');
  },
  'roadmap-create': async (f) => {
    const months = Math.min(36, Math.max(1, Number(f.months.value) || 12));
    const start = f.start.value;
    if (!start) throw new Error('最初の公開日を入力してください');
    await must(sb.from('roadmap_items').insert(Array.from({ length: months }, (_, i) => ({
      member_id: f.dataset.id, publish_on: rmDates(start, months)[i],
    }))));
    toast(`${months}か月分のロードマップを作りました`); go(`admin/roadmap/${f.dataset.id}`);
  },
  roadmap: async (f) => {
    const member_id = f.dataset.member;
    const msOk = f.dataset.ms === '1';
    const ms2Ok = f.dataset.ms2 === '1';
    const rows = [...f.querySelectorAll('[data-row]')].map((row, i) => ({
      id: row.dataset.id,
      // 節目（3・6・12か月目）でない月は空にする（月を消して並びが変わったときに、古い目標が残らないように）
      ...(msOk ? { milestone: rmMsLabel(i) ? row.querySelector('[name="milestone"]').value.trim() : '' } : {}),
      ...(ms2Ok ? { milestone_check: rmMsLabel(i) ? row.querySelector('[name="milestone_check"]').value.trim() : '' } : {}),
      publish_on: row.querySelector('[name="publish_on"]').value,
      theme: row.querySelector('[name="theme"]').value.trim(),
      drill_id: row.querySelector('[name="drill_id"]').value || null,
      note: row.querySelector('[name="note"]').value.trim(),
      now: row.querySelector('[name="publish_now"]')?.checked,
      unpublish: row.querySelector('[name="unpublish"]')?.checked,
      republish: row.querySelector('[name="republish"]')?.checked,
    }));
    if (rows.some((r) => !r.publish_on)) throw new Error('すべての月に公開日を入れてください');
    await must(sb.from('roadmap_goals').upsert({ member_id, goal: f.goal.value.trim(), updated_at: new Date().toISOString() }));
    const deleted = (f.dataset.deleted || '').split(',').filter(Boolean);
    if (deleted.length) await must(sb.from('roadmap_items').delete().in('id', deleted));
    await Promise.all(rows.filter((r) => r.id).map((r) => must(sb.from('roadmap_items').update({
      publish_on: r.publish_on, theme: r.theme, drill_id: r.drill_id, note: r.note,
      ...(msOk ? { milestone: r.milestone } : {}),
      ...(ms2Ok ? { milestone_check: r.milestone_check } : {}),
      ...(r.now ? { published_at: new Date().toISOString() } : {}),
      ...(r.unpublish ? { hidden: true, published_at: null, seen_at: null } : {}),
      ...(r.republish ? { hidden: false, published_at: r.publish_on > today() ? null : new Date().toISOString() } : {}),
    }).eq('id', r.id))));
    const added = rows.filter((r) => !r.id).map((r) => ({ member_id, publish_on: r.publish_on, theme: r.theme, drill_id: r.drill_id, note: r.note, ...(msOk ? { milestone: r.milestone } : {}), ...(ms2Ok ? { milestone_check: r.milestone_check } : {}) }));
    if (added.length) await must(sb.from('roadmap_items').insert(added));
    toast('ロードマップを保存しました'); render();
  },
  'drill-edit': async (f) => {
    const row = {
      title: f.title.value.trim(), description: f.description.value.trim(),
      tags: [...f.querySelectorAll('input[name="tag"]:checked')].map((i) => i.value),
    };
    if (!row.title) throw new Error('ドリル名を入力してください');
    if (f.kind) {
      const code = f.code.value.trim().toUpperCase();
      if (code && !/^[A-Z]{1,3}-[0-9]{1,4}$/.test(code)) throw new Error('番号は「D-001」のように入力してください');
      row.code = code || null; row.kind = f.kind.value;
      const clip = f.clip.files[0];
      if (clip) {
        if (clip.type && !clip.type.startsWith('video/')) throw new Error('お手本は動画ファイルを選んでください');
        row.clip_path = `drills/${videoFileName(clip)}`;
        await uploadVideo(clip, row.clip_path, null, DRILL_BUCKET);
      }
    }
    if (f.video_url) {
      row.video_url = normalizeYoutube(f.video_url.value);
      if (!row.video_url) throw new Error('YouTube のリンクを入力してください');
    }
    const info = drillInfoOf(f, 'de_');
    const more = Object.keys(info).length ? { ...info, updated_at: new Date().toISOString() } : {};
    await must(sb.from('drills').update({ ...row, ...more }).eq('id', f.dataset.id));
    // お手本を差し替えたら、前のファイルは消す（容量の節約）
    if (row.clip_path && f.dataset.clip) await sb.storage.from(DRILL_BUCKET).remove([f.dataset.clip]).catch(() => {});
    if (Object.keys(info).length) await saveDrillRevision(f.dataset.id, { ...row, ...info });
    toast('ドリルを保存しました'); render();
  },
  'drill-map-import': async (f) => {
    const rows = (t) => t.split(/\r?\n/).map((l) => l.split(/[,\t、]/).map((x) => x.trim())).filter((c) => c[0]);
    const focus = rows(f.focus.value); const links = rows(f.links.value);
    if (!focus.length && !links.length) throw new Error('取り込む行を入力してください');
    const codeOk = (c) => /^[A-Z]{1,3}-[0-9]{1,4}$/.test(c);
    const bad = [...focus.map((c) => c[0]), ...links.flatMap((c) => c)].map((c) => c.toUpperCase()).filter((c) => !codeOk(c));
    if (bad.length) throw new Error(`番号の形がちがいます：${bad.slice(0, 3).join('、')}（「F-001」「D-001」のように入力してください）`);
    if (focus.length) {
      const base = await sb.from('drill_focus').select('sort').order('sort', { ascending: false }).limit(1).then((r) => r.data?.[0]?.sort || 0);
      await must(sb.from('drill_focus').upsert(focus.map((c, i) => ({ code: c[0].toUpperCase(), position: c[1] || null, title: c[2] || c[0].toUpperCase(), keyword: c[3] || null, sort: base + i + 1 })), { onConflict: 'code' }));
    }
    let missing = [];
    if (links.length) {
      const all = await must(sb.from('drills').select('id, code').not('code', 'is', null));
      const byCode = new Map(all.map((d) => [d.code, d.id]));
      for (const [fc, ...dcs] of links) {
        const code = fc.toUpperCase();
        const ids = dcs.map((c) => c.toUpperCase()).filter((c) => (byCode.has(c) ? true : (missing.push(c), false))).map((c) => byCode.get(c));
        await must(sb.from('drill_focus_links').delete().eq('focus_code', code));
        if (ids.length) await must(sb.from('drill_focus_links').insert([...new Set(ids)].map((drill_id) => ({ focus_code: code, drill_id }))));
      }
    }
    toast(missing.length ? `取り込みました（見つからないドリル番号：${[...new Set(missing)].slice(0, 5).join('、')}）` : '取り込みました'); render();
  },
  'drill-new': async (f) => {
    await createDrill(drillFromForm(f, 'nd_'), drillProgress('nd_'));
    toast('ドリルを登録しました'); render();
  },
  lesson: async (f) => {
    let videoUrl = null;
    if (f.video_url.value.trim()) {
      videoUrl = normalizeYoutube(f.video_url.value);
      if (!videoUrl) throw new Error('解説動画は YouTube のリンクを入力してください');
    }
    const row = {
      lesson_date: f.lesson_date.value, title: f.title.value.trim(), point: f.point.value.trim(),
      feedback: f.feedback.value.trim(), practice: f.practice.value.trim(), video_url: videoUrl,
    };
    const cvBox = f.querySelector('.coach-vid');
    if (cvBox && (f.coach_video_path.value || cvBox.dataset.had)) { row.coach_video_path = f.coach_video_path.value || null; row.coach_video_deleted_at = null; }
    const diag = [...f.querySelectorAll('input[name="diag"]:checked')].map((i) => i.value);
    if (diag.length || f.querySelector('.diag-pick')?.dataset.had) row.diag_tags = diag;
    // 新しいドリルが入力されていれば、先にドリル集へ登録しておく
    const drillIds = [...f.querySelectorAll('input[name="drill"]:checked')].map((i) => i.value);
    const nd = drillFromForm(f, 'ld_');
    // 新しいドリルは1回だけ登録する（保存をやり直したときに、同じドリルが2つできないように）
    if (f.dataset.newDrill) drillIds.push(f.dataset.newDrill);
    else if (nd.title || nd.file || nd.url) { f.dataset.newDrill = await createDrill(nd, drillProgress('ld_')); drillIds.push(f.dataset.newDrill); }
    const saveDrills = async (lessonId) => {
      await must(sb.from('lesson_drills').delete().eq('lesson_id', lessonId));
      if (drillIds.length) await must(sb.from('lesson_drills').insert(drillIds.map((drill_id, i) => ({ lesson_id: lessonId, drill_id, sort_order: i }))));
    };
    // 書きかけは、保存がすべて終わってから消す（途中で失敗したら残す。⑱）
    clearTimeout(draftTimer);
    const draftKey = f.dataset.draftKey || (f.dataset.draftKey = lessonDraftKey(f.dataset));
    let notice = 'レッスンを保存しました';
    if (f.dataset.id) {
      await must(sb.from('lessons').update(row).eq('id', f.dataset.id));
    } else {
      // 作れた時点でこのフォームを「更新」に切り替える（あとの手順で失敗して押し直しても、レッスンが2つできないように。⑯）
      const created = await must(sb.from('lessons').insert({ ...row, member_id: f.dataset.member, submission_id: f.dataset.submission || null }).select('id').single());
      f.dataset.id = created.id; f.dataset.fresh = '1';
    }
    await saveDrills(f.dataset.id);
    // 解説動画を差しかえた・外したときは、前の動画を保存場所から消す（残ったままにしない）
    const cvb = f.querySelector('.coach-vid');
    if (cvb?.dataset.saved && cvb.dataset.saved !== (f.coach_video_path?.value || '')) {
      sb.storage.from(LESSON_VIDEO_BUCKET).remove([cvb.dataset.saved]).then(() => {}, () => {});
      cvb.dataset.saved = f.coach_video_path?.value || '';
    }
    if (f.dataset.fresh) {
      if (f.dataset.submission) await must(sb.from('submissions').update({ status: 'reviewed' }).eq('id', f.dataset.submission));
      if (f.notify?.checked && !f.dataset.notified) {
        f.dataset.notified = '1';
        try {
          const r = await callFunction('notify-lesson', { lesson_id: f.dataset.id });
          notice = r?.sent ? 'レッスンを保存し、会員にメールでお知らせしました' : 'レッスンを保存しました（この会員はお知らせメールを停止しています）';
        } catch {
          notice = 'レッスンを保存しました（お知らせメールは送れませんでした）';
        }
      }
    }
    local.del(draftKey);
    toast(notice);
    // 提出動画から書いたときは、いまの絞り込みの順で次の確認待ちの動画を開けるようにする
    if (f.dataset.submission && f.dataset.fresh) {
      const next = await nextInboxItem(f.dataset.submission);
      if (next && await confirmDialog({ title: 'レッスンを保存しました', body: `<p>${esc(notice)}</p><p>続けて、次の確認待ちの動画を開きますか？</p>`, ok: '次の動画へ', cancel: '一覧に戻る' })) {
        go(`admin/lesson/new/s/${next}`); return;
      }
    }
    go(f.dataset.submission && f.dataset.fresh ? 'admin/inbox' : `admin/member/${f.dataset.member}/lesson`);
  },
};
// 提出動画の一覧（いまの絞り込みの順）で、この動画の次にある、まだ確認待ちの動画
async function nextInboxItem(currentId) {
  const order = state.inboxOrder || [];
  const i = order.indexOf(currentId);
  if (i < 0) return null;
  const cands = [...order.slice(i + 1), ...order.slice(0, i)];
  if (!cands.length) return null;
  const rows = await sb.from('submissions').select('id, status').in('id', cands).then((r) => (r.error ? [] : r.data || []), () => []);
  const pending = new Set(rows.filter((r) => r.status === 'pending').map((r) => r.id));
  return cands.find((id) => pending.has(id)) || null;
}

// はじめの一歩の項目を開いたら、次からはホームの下のほうに出す
document.addEventListener('click', (ev) => {
  if (ev.target.closest('.first-steps a')) local.set(FS_SEEN_KEY, '1');
  if (ev.target.closest('[data-first-book], .book-go') && state.profile) local.set(`atg-first-book:${state.profile.id}`, '1');
}, true);
document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el || !actions[el.dataset.action] || el.tagName === 'INPUT') return;
  ev.preventDefault();
  // 長押しのコマ送りで、押した時点でもう1コマ進めてある（指を離したときのクリックでは動かさない）
  if (el.dataset.held) { delete el.dataset.held; return; }
  // 処理の途中でもう一度押されても、2回目は受け付けない（A7）
  if (el.dataset.busy) return;
  el.dataset.busy = '1';
  badgeAt = 0; // 操作したあとは、メニューの件数を読み直す
  try { await actions[el.dataset.action](el); } catch (e) { console.error(e); logError(`action ${el.dataset.action}: ${e?.message || e}`); toast(errText(e), true); }
  finally { delete el.dataset.busy; }
});

// 見比べ：どちらかの動画が横長なら、2本を縦に並べる（両方とも縦長なら横に並べる）
function cmpLayout(grid) {
  const vs = [...grid.querySelectorAll('video')];
  const wide = vs.some((v) => v.videoWidth && v.videoWidth > v.videoHeight * 1.05);
  grid.classList.toggle('stack', wide);
}
document.addEventListener('loadedmetadata', (ev) => {
  const grid = ev.target.closest?.('.cmp-grid');
  if (grid) cmpLayout(grid);
}, true);

// コマ送りのボタン：押すと1コマ、長押しで一定の速さで連続（◀・▶ は1秒に8コマ、◀◀・▶▶ は1秒に15コマ）
const HOLD_STEP = ['vid-step', 'cmp-step', 'cmp-one'];
const STEP_MS = 125; const STEP_FAST_MS = 66;
let stepTimer = null; let stepEl = null;
function stopStepHold() { clearTimeout(stepTimer); stepTimer = null; stepEl?.classList.remove('holding'); stepEl = null; }
document.addEventListener('pointerdown', (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el || !HOLD_STEP.includes(el.dataset.action) || ev.button > 0) return;
  ev.preventDefault();
  stopStepHold();
  stepEl = el; el.classList.add('holding'); el.dataset.held = '1';
  const every = el.dataset.fast ? STEP_FAST_MS : STEP_MS;
  actions[el.dataset.action](el);
  const tick = () => {
    if (stepEl !== el) return;
    actions[el.dataset.action](el);
    stepTimer = setTimeout(tick, every);
  };
  stepTimer = setTimeout(tick, 300);
});
['pointerup', 'pointercancel', 'blur'].forEach((t) => (t === 'blur' ? window : document).addEventListener(t, stopStepHold));
document.addEventListener('contextmenu', (ev) => { if (ev.target.closest(HOLD_STEP.map((a) => `[data-action="${a}"]`).join(','))) ev.preventDefault(); });

let courseTimer;
document.addEventListener('click', (ev) => {
  const a = ev.target.closest('[data-plan-apply]');
  if (!a || !state.profile) return;
  // hacomono を開いただけでは「申込み」にしない。戻ってきたら「手続きを済ませた」かを聞く
  const plan = a.dataset.planApply;
  sb.from('site_events').insert({ kind: 'plan', source: landingSource()?.source || '' }).then(() => {}, () => {});
  local.set(`atg-hc-opened:${state.profile.id}`, plan);
  setTimeout(() => { if (getRoute()[0] === 'plans') render(); }, 400);
});
document.addEventListener('change', (ev) => {
  // レッスン作成：評価項目を選んだら、その項目のドリルだけにしぼる（イメージドリルを先に）
  if (ev.target.matches?.('[data-focus-pick]')) {
    const code = ev.target.value;
    const box = ev.target.closest('fieldset')?.querySelector('.drill-options'); if (!box) return;
    const opts = [...box.querySelectorAll('.drill-opt')];
    opts.forEach((o) => {
      const hit = !!code && o.dataset.focus.split(' ').includes(code);
      o.classList.toggle('focus-off', !!code && !hit && !o.querySelector('input:checked'));
      o.classList.toggle('focus-hit', hit);
      o.style.order = hit ? (o.dataset.kind === 'image' ? -2 : -1) : '';
    });
    if (code && !opts.some((o) => o.classList.contains('focus-hit'))) toast('この評価項目には、まだドリルが登録されていません（ドリル対応表で追加できます）');
    return;
  }
  // アンケート：「文武遊ちゃんねる」を選んだら、演者を選ぶ欄を出す
  if (ev.target.name === 'referral' && ev.target.closest('form.survey')) {
    const box = ev.target.form.querySelector('.sv-partner'); if (box) box.hidden = ev.target.value !== 'bunbu';
    return;
  }
  // コンシェルジュサポート：用件を選んだら、内容を書く欄を出す
  if (ev.target.matches?.('[data-cc-cat]')) {
    const f = ev.target.form; const box = f?.querySelector('.cc-compose'); if (!box) return;
    const wasHidden = box.classList.contains('hidden');
    box.classList.remove('hidden'); f.body.placeholder = CC_PLACEHOLDER[ev.target.value] || '';
    if (wasHidden) setTimeout(() => { f.body.focus(); box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, 30);
    return;
  }
  if (ev.target.dataset?.action !== 'mtg-drill-pick' || !ev.target.value) return;
  const ta = ev.target.form?.drills; if (!ta) return;
  ta.value = ta.value.trim() ? `${ta.value.trim()}\n・${ev.target.value}` : `・${ev.target.value}`;
  ev.target.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true }));
});
document.addEventListener('input', (ev) => {
  const mf = ev.target.closest?.('form[data-form="mtg-record"]');
  if (mf) {
    if (ev.target.name === 'summary') { mf.summary.dataset.auto = '0'; return; }
    if (mf.summary.dataset.auto === '1') mf.summary.value = mtgSummary(mf);
  }
  if (ev.target.dataset.action === 'rm-dates') {
    const p = document.getElementById('rm-dates-preview');
    if (p && ev.target.value) p.textContent = rmDatesText(ev.target.value, Number(ev.target.form?.months?.value) || 12);
    return;
  }
  if (ev.target.dataset.action === 'round-total') {
    const f = ev.target.form;
    const o = f.out_score.value; const i = f.in_score.value;
    const el = document.getElementById('round-total');
    el.textContent = o && i ? Number(o) + Number(i) : '—';
    el.previousElementSibling.textContent = o && !i ? '9H' : '18H';
    if (o && !i) el.textContent = o;
    return;
  }
  if (ev.target.dataset.action === 'course-search') {
    clearTimeout(courseTimer);
    const q = ev.target.value.trim();
    courseTimer = setTimeout(async () => {
      if (!q) return;
      const { data } = await sb.rpc('search_courses', { p_query: q });
      const list = document.getElementById('course-list');
      if (list && data) list.innerHTML = data.map((c) => `<option value="${esc(c.course_name)}"></option>`).join('');
    }, 250);
    return;
  }
  const rmRowEl = ev.target.closest('form[data-form="roadmap"] [data-row]');
  if (rmRowEl) { rmDirty(); rmRefresh(rmRowEl); } else if (ev.target.closest('form[data-form="roadmap"]')) rmDirty();
  if (ev.target.dataset.action === 'filter-drills') { applyDrillFilter(); return; }
  const lessonForm = ev.target.closest('form[data-form="lesson"]');
  if (lessonForm && LESSON_FIELDS.includes(ev.target.name)) { saveLessonDraft(lessonForm); return; }
  if (ev.target.matches('[data-glossary-search]')) { filterGlossary(); return; }
  if (ev.target.matches('[data-member-search]')) {
    const sel = ev.target.parentElement.querySelector('select[name="member_id"]');
    const pool = ev.target.dataset.list === 'cc' ? ccMembers : ev.target.dataset.list === 'haco' ? hacoMembers : meetingMembers;
    sel.innerHTML = memberOptionsHtml(pool, sel.value, ev.target.value);
    const modal = ev.target.closest('.modal');
    if (modal) refreshPayType(modal);
    return;
  }
  if (ev.target.dataset.action !== 'filter-members') return;
  applyMemberFilter();
});

document.addEventListener('submit', async (ev) => {
  const f = ev.target.closest('form[data-form]');
  if (!f || !forms[f.dataset.form]) return;
  ev.preventDefault();
  if (!sb) { toast('会員ログインは現在準備中です', true); return; }
  const btn = f.querySelector('button[type="submit"]');
  // 2回押されないように、終わるまでボタンを押せなくして「処理しています…」と出す（A7）
  if (btn?.disabled) return;
  const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.classList.add('is-busy'); if (!btn.querySelector('img, svg')) btn.textContent = '処理しています…'; }
  badgeAt = 0; // 保存したあとは、メニューの件数を読み直す
  try {
    await forms[f.dataset.form](f, ev);
    // 保存できたら、いまの入力を「保存した内容」にする（描き直さない画面で「書きかけ」と出ないように。⑨）
    if (f.isConnected) f.querySelectorAll('input, textarea').forEach((e) => { if (/checkbox|radio/.test(e.type)) e.defaultChecked = e.checked; else if (e.type !== 'file') e.defaultValue = e.value; });
  } catch (e) { console.error(e); logError(`form ${f.dataset.form}: ${e?.message || e}`); toast(errText(e), true); }
  if (btn && btn.isConnected) { btn.disabled = false; btn.classList.remove('is-busy'); if (label != null) btn.innerHTML = label; }
});

// 動画を選んだら、ファイル名と容量を表示してプレビューする
document.addEventListener('change', (ev) => {
  if (ev.target.matches('[data-report-month]')) { if (ev.target.value) go(`admin/report/${ev.target.value}`); return; }
  if (ev.target.matches('[data-member-sort]')) { state.memberSort = ev.target.value; applyMemberFilter(); return; }
  if (ev.target.name === 'member_id' && ev.target.closest('.modal')) { refreshPayType(ev.target.closest('.modal')); return; }
  if (ev.target.name === 'text_toggle') {
    local.set('atg-text', ev.target.checked ? 'big' : 'normal'); applyTextSize();
    toast(ev.target.checked ? '文字を大きめにしました' : '文字を標準の大きさにしました');
    return;
  }
  if (ev.target.name === 'vib_toggle') {
    local.set('atg-vib', ev.target.checked ? 'on' : 'off');
    if (ev.target.checked) haptic(30);
    toast(ev.target.checked ? '振動をオンにしました' : '振動をオフにしました');
    return;
  }
  if (ev.target.name === 'sound_toggle') {
    local.set('atg-sound', ev.target.checked ? 'on' : 'off');
    if (ev.target.checked) playCupIn();
    toast(ev.target.checked ? '効果音をオンにしました' : '効果音をオフにしました');
    return;
  }
  if (ev.target.dataset.tplFor) {
    const t = lessonTemplates.find((x) => x.id === ev.target.value);
    const box = document.getElementById(ev.target.dataset.tplFor);
    ev.target.value = '';
    if (!t || !box) return;
    if (box.tagName === 'INPUT') box.value = box.value ? `${box.value} ${t.body}` : t.body;
    else {
      const at = box.selectionEnd ?? box.value.length;
      const before = box.value.slice(0, at);
      const pad = before && !before.endsWith('\n') ? '\n' : '';
      box.setRangeText(pad + t.body, at, at, 'end');
    }
    box.dispatchEvent(new Event('input', { bubbles: true })); // 書きかけとして保存する
    box.focus();
    return;
  }
  if (ev.target.matches('[data-stamp-radio]')) {
    ev.target.closest('.modal-form').querySelector('input[name="stamp"]').value = ev.target.value;
    return;
  }
  if (ev.target.matches('[data-status-radio]')) {
    ev.target.closest('.modal-form').querySelector('input[name="status"]').value = ev.target.value;
    return;
  }
  if (ev.target.name === 'drill') {
    const n = document.querySelectorAll('input[name="drill"]:checked').length;
    const c = document.getElementById('drill-count');
    if (c) c.innerHTML = `選択中 <b>${n}</b>件`;
    return;
  }
  if (ev.target.id !== 'video') return;
  const file = ev.target.files[0];
  if (!file) return;
  const input = ev.target;
  checkChosenVideo(file).then((ok) => {
    if (!ok) { input.value = ''; return; }
    const f = input.form; if (f?.use_handoff) f.use_handoff.value = '';
    wizShowChosen(file);
    wizGo(2);
  });
});

window.addEventListener('hashchange', render);

// アプリに戻ってきたとき（Zoom・メールから戻った・しばらく閉じていた）は、自動で最新の内容にする
// 入力の途中・動画を送っている途中・ダイアログや録画の画面を開いているときは、消さないように描き直さない
const REFRESH_AFTER_MS = 30000; // 30秒以上ほかのアプリにいたとき
let hiddenAt = 0;
function formDirty() {
  return [...$app.querySelectorAll('input, textarea, select')].some((e) => (
    /checkbox|radio/.test(e.type) ? e.checked !== e.defaultChecked
      : e.tagName === 'SELECT' ? [...e.options].some((o) => o.selected !== o.defaultSelected)
        : e.type !== 'file' ? e.value !== e.defaultValue : e.files?.length > 0));
}
function refreshIfSafe() {
  if (!state.session || state.recovery) return;
  if (document.querySelector('.modal-backdrop, .rec, .ved')) return;
  if (document.body.classList.contains('wiz-open') || document.body.classList.contains('rec-open')) return;
  if (document.getElementById('upload-progress') && !document.getElementById('upload-progress').classList.contains('hidden')) return;
  if (document.activeElement?.matches?.('input, textarea, select, [contenteditable]')) return;
  if (formDirty()) return;
  badgeAt = 0; // メニューの件数も読み直す
  render();
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  const away = hiddenAt ? Date.now() - hiddenAt : 0; hiddenAt = 0;
  if (away >= REFRESH_AFTER_MS) refreshIfSafe();
});
// iPhone の Safari は、戻るボタンやアプリの切り替えで、前の画面をそのまま出すことがある
window.addEventListener('pageshow', (e) => { if (e.persisted) refreshIfSafe(); });

// 画面の上に出す帯（オフライン・読み込みが遅い・新しいバージョン）。A2・A3・A8
function banner(id, html) {
  let el = document.getElementById(id);
  if (!html) { el?.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = id; el.className = 'app-banner'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.innerHTML = html;
}
function showSlow(on) {
  banner('slow-banner', on ? '<span>読み込みに時間がかかっています。電波のよいところで、少しお待ちください。</span><button type="button" data-action="retry-render">もう一度読み込む</button>' : '');
}
// 電波がないとき：画面の上に出し続ける。電波が戻ったら、自動で読み込み直す（A2）
function netState() { banner('net-banner', navigator.onLine ? '' : '<span>オフラインです。電波が戻ると、自動で読み込みます。</span>'); }
window.addEventListener('offline', netState);
window.addEventListener('online', () => { netState(); toast('つながりました'); refreshIfSafe(); });
netState();
// 新しいバージョン：サイトを更新するたびに version.txt の中身が変わる（.github/workflows/pages.yml で作る）。A8
let appVersion = null;
async function checkVersion() {
  try {
    const r = await fetch(`version.txt?t=${Date.now()}`, { cache: 'no-store' });
    if (!r.ok) return;
    const v = (await r.text()).trim();
    if (!v || v.length > 64) return;
    if (appVersion === null) { appVersion = v; return; }
    if (v !== appVersion) banner('update-banner', '<span>新しいバージョンがあります。</span><button type="button" data-action="app-update">更新する</button>');
  } catch { /* 確かめられないときは何もしない */ }
}
checkVersion();
setInterval(checkVersion, 30 * 60 * 1000);

// 書きかけの文があるまま、ほかの画面へ移ろうとしたら確かめる（G3）
// レッスンの作成（自動で書きかけを保存する画面）は除く
function textDirty() {
  return [...$app.querySelectorAll('textarea, input[type="text"], input:not([type])')].some((e) => (
    !e.closest('form[data-form="lesson"], .wiz.hidden, [data-no-leave-guard]') && e.value.trim() && e.value !== e.defaultValue));
}
document.addEventListener('click', async (ev) => {
  const a = ev.target.closest?.('a[href^="#"]');
  if (!a || ev.defaultPrevented || a.closest('.modal-backdrop')) return;
  const href = a.getAttribute('href');
  if (href === location.hash || !textDirty()) return;
  ev.preventDefault(); ev.stopImmediatePropagation();
  if (await confirmDialog({ title: '書きかけの文があります', body: '<p>このまま離れると、書いた文は消えます。離れますか？</p>', ok: '離れる', cancel: '書き続ける' })) location.hash = href;
}, true);
window.addEventListener('beforeunload', (e) => { if (textDirty()) { e.preventDefault(); e.returnValue = ''; } });

// 文字数に上限がある欄：残りが少なくなったら「あと〇文字」を出す（G2）
document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (!(t instanceof HTMLTextAreaElement) || !t.maxLength || t.maxLength < 1) return;
  const left = t.maxLength - t.value.length;
  let el = t.nextElementSibling?.classList.contains('char-left') ? t.nextElementSibling : null;
  if (left > Math.min(100, t.maxLength * 0.2)) { el?.remove(); return; }
  if (!el) { el = document.createElement('p'); el.className = 'char-left small'; el.setAttribute('aria-live', 'polite'); t.insertAdjacentElement('afterend', el); }
  el.textContent = left > 0 ? `あと${left}文字` : `上限（${t.maxLength}文字）に達しました`;
  el.classList.toggle('over', left <= 0);
});

// 文字の大きさ（この端末だけ。アカウントの設定で切り替える）。G7
const applyTextSize = () => document.documentElement.classList.toggle('text-big', local.get('atg-text') === 'big');
applyTextSize();
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });

// 決済完了後：Webhook で契約状態が反映されるまで少し待つ
async function waitForCheckout() {
  $app.innerHTML = '<div class="loading">決済を確認しています…</div>';
  for (let i = 0; i < 15; i++) {
    // 読み込みに失敗しても（通信の一時的な不調など）、待つのをやめずに次の確認へ進む
    try {
      await loadProfile();
      if (isActive(state.profile)) { toast('ご登録ありがとうございます！'); return; }
    } catch (e) { console.warn('契約状態を確認できませんでした', e); }
    await new Promise((r) => setTimeout(r, 2000));
  }
  toast('決済の反映に時間がかかっています（ふつうは数分で反映されます）。しばらくしてから再読み込みしてください。', true);
}

// ---------- オープニング動画（ダブルタップでスキップ） ----------
// ログインボタンを押した瞬間（＝タップの操作の中）に動画を用意して再生を一度始めておく。
// iPhone は操作のきっかけがない動画の再生を止めることがあるため、これで確実に流せるようにする
function primeIntro() {
  if (state.introEl) return;
  const v = document.createElement('video');
  v.src = 'img/intro.mp4?v=20261129'; v.preload = 'auto'; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
  v.muted = false;
  const p = v.play();
  if (p) p.then(() => { v.dataset.sound = '1'; if (v.dataset.shown !== '1') { v.pause(); v.currentTime = 0; } }, () => {});
  state.introEl = v;
}
function showIntro() {
  if (document.getElementById('intro')) return;
  const wrap = document.createElement('div');
  wrap.id = 'intro';
  wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-label', 'オープニング動画（ダブルタップでスキップ）');
  wrap.innerHTML = `<button type="button" class="intro-sound" aria-label="音を出す">🔇</button>
    <p class="intro-hint">ダブルタップでスキップ</p>`;
  // ログインボタンから来たときは、その操作の中で用意しておいた動画を使う
  const primed = state.introEl; state.introEl = null;
  if (primed) primed.dataset.shown = '1';
  const v = primed || document.createElement('video');
  if (!primed) { v.src = 'img/intro.mp4?v=20261129'; v.preload = 'auto'; v.playsInline = true; v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', ''); }
  v.setAttribute('aria-hidden', 'true');
  wrap.prepend(v);
  document.body.appendChild(wrap);
  const soundBtn = wrap.querySelector('.intro-sound');
  const showSound = () => { soundBtn.textContent = v.muted ? '🔇' : '🔊'; soundBtn.setAttribute('aria-label', v.muted ? '音を出す' : '音を消す'); };
  let done = false;
  const close = () => {
    if (done) return; done = true;
    clearTimeout(stall); clearTimeout(cap);
    document.removeEventListener('keydown', onKey, true);
    wrap.classList.add('out');
    setTimeout(() => { v.pause(); v.removeAttribute('src'); v.load(); wrap.remove(); }, 450);
  };
  const onKey = (e) => { if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') { e.preventDefault(); close(); } };
  // 動画が始まらない（電波が弱い・再生を止められた）ときは待たせない
  const stall = setTimeout(() => { if (v.currentTime < 0.05) close(); }, 6000);
  const cap = setTimeout(close, 14000);
  v.addEventListener('ended', close);
  v.addEventListener('error', close);
  // ふつうは音なしで流す（音なしなら、どの端末でも自動で再生できる）。
  // ログインボタンから来て音つきの再生が通っていれば、音つきで流す
  const start = (withSound) => { v.muted = !withSound; showSound(); return v.play(); };
  (primed ? start(true) : Promise.reject())
    .catch(() => start(false))
    .then(showSound, close);
  soundBtn.addEventListener('click', (e) => {
    e.stopPropagation(); v.muted = !v.muted; showSound();
    if (v.paused) v.play().catch(() => {});
  });
  // ダブルタップ（パソコンはダブルクリック）でスキップ
  let lastTap = 0;
  wrap.addEventListener('touchend', (e) => {
    if (e.target.closest('.intro-sound')) return;
    const now = Date.now();
    if (now - lastTap < 350) { e.preventDefault(); close(); }
    lastTap = now;
  }, { passive: false });
  wrap.addEventListener('dblclick', (e) => { if (!e.target.closest('.intro-sound')) close(); });
  document.addEventListener('keydown', onKey, true);
}

async function init() {
  if (!configured) return render();
  const params = new URLSearchParams(location.search);
  const checkout = params.get('checkout');
  const view = params.get('view');
  if (checkout || view) history.replaceState(null, '', location.pathname + (view ? `#/${view}` : location.hash));
  // メールのリンクの期限切れなど（#error=…&error_code=…）は、日本語で案内して、アドレスバーから消す
  const hashErr = new URLSearchParams(location.hash.replace(/^#\/?/, ''));
  if (hashErr.get('error_code') || hashErr.get('error')) {
    state.authMessage = authErrorJa({ code: hashErr.get('error_code') || '', message: hashErr.get('error_description') || '' });
    history.replaceState(null, '', location.pathname + location.search);
  }

  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') state.recovery = true;
    const changedUser = state.session?.user?.id !== session?.user?.id;
    state.session = session;
    if (changedUser) state.profile = null;
    if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'PASSWORD_RECOVERY') {
      if (changedUser || event === 'PASSWORD_RECOVERY') setTimeout(render, 0);
    }
  });

  const { data } = await sb.auth.getSession();
  state.session = data.session;
  if (state.session && checkout === 'success') {
    try { await waitForCheckout(); } catch (e) { console.warn(e); } // 失敗しても「決済を確認しています…」で止まらないよう、必ず画面を表示する
  } else if (checkout === 'cancel') toast('お申し込みはキャンセルされました');
  render();
}

init();
