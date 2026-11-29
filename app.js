// Browser Theater (lite) — 入室 → 動画同期・ボイスチャット・テキストチャット のみ
// 構成: Trystero（WebRTC P2P。接続の仲介は公開Nostrリレー）+ YouTube IFrame API / <video>

// ===================== 設定 =====================
const CONFIG = {
  // 他アプリと部屋が混ざらないよう、自分専用の文字列に変更する
  appId: 'browser-theater-CHANGE-ME',
  // Trysteroのバージョン。URLの ?lib=0.27.0 などで切り替え可能（全員が同じ版である必要あり）
  // 既定は 0.21.8（0.27.0 はP2P確立後に入室通知が来ない事象を確認したため）
  trysteroVersions: ['0.21.8', '0.27.0'],
  trysteroDefault: '0.21.8',
  // P2Pが通らない環境向けのTURNサーバ（任意）。例:
  // [{ urls: 'turn:turn.example.com:3478', username: 'user', credential: 'pass' }]
  turn: [],
};

const LIB_VERSION = (() => {
  const v = new URLSearchParams(location.search).get('lib');
  return CONFIG.trysteroVersions.includes(v) ? v : CONFIG.trysteroDefault;
})();
CONFIG.trysteroUrl = `https://esm.run/trystero@${LIB_VERSION}`;

// ===================== 診断 =====================
// index.html 内の診断パネル（window.BTDiag）へ状況を報告
const APP_VERSION = '8';
const diag = window.BTDiag || { set() {}, error() {}, event() {} };
window.BT_APP_VERSION = APP_VERSION;
diag.set('app', 'ok', `v${APP_VERSION}`);

// ===================== WebRTC 監視 =====================
// ブラウザ標準の RTCPeerConnection を包み、接続の試行・状態・経路候補の種類を記録する
// 経路候補: host=端末自身のアドレス / srflx=STUNで判明した外向きアドレス / relay=TURN経由
const rtcStats = { created: 0, checking: 0, connected: 0, failed: 0, disconnected: 0, dtlsOk: 0, dtlsFail: 0, dcOpen: 0, dcMsg: 0, cand: { host: 0, srflx: 0, relay: 0, prflx: 0 } };
function rtcSummary() {
  const c = rtcStats.cand;
  return `試行${rtcStats.created} / ICE確立${rtcStats.connected} / 失敗${rtcStats.failed} / 切断${rtcStats.disconnected}`
    + `・DTLS確立${rtcStats.dtlsOk}/失敗${rtcStats.dtlsFail}・データチャネル開通${rtcStats.dcOpen}・受信${rtcStats.dcMsg}件`
    + `・経路候補 host${c.host} srflx${c.srflx} relay${c.relay}`;
}
function updateRtcDiag() {
  const st = rtcStats.connected ? 'ok' : rtcStats.failed ? 'ng' : rtcStats.created ? 'wait' : 'skip';
  let hint = '';
  if (peers.size) hint = '';
  else if (rtcStats.connected && !rtcStats.dcOpen) hint = '（経路は確立したがデータチャネルが開いていない）';
  else if (rtcStats.dcOpen && !rtcStats.dcMsg) hint = '（データチャネルは開いたがデータが届いていない）';
  else if (rtcStats.dcMsg) hint = '（データは届いているがライブラリが入室を通知していない）';
  else if (rtcStats.connected) hint = '';
  else if (!rtcStats.created) hint = '（まだ試行なし＝相手の接続情報が届いていない）';
  else if (!rtcStats.cand.srflx && !rtcStats.cand.relay && rtcStats.cand.host) hint = '（外向きアドレスが取れていない＝STUNに届かない可能性）';
  else if (rtcStats.failed && !rtcStats.connected) hint = '（P2P失敗＝TURNが必要な可能性）';
  diag.set('webrtc', st, rtcSummary() + hint);
}
(() => {
  const Native = window.RTCPeerConnection;
  if (!Native) { diag.set('webrtc', 'ng', 'RTCPeerConnection がない'); return; }
  const watchChannel = (n, ch, side) => {
    let first = true;
    ch.addEventListener('open', () => { rtcStats.dcOpen++; diag.event(`WebRTC#${n} データチャネル開通（${side} "${ch.label}"）`); updateRtcDiag(); });
    ch.addEventListener('close', () => diag.event(`WebRTC#${n} データチャネル閉鎖（"${ch.label}"）`));
    ch.addEventListener('error', (e) => diag.event(`WebRTC#${n} データチャネルエラー: ${e?.error?.message || e?.type}`));
    ch.addEventListener('message', () => {
      rtcStats.dcMsg++;
      if (first) { first = false; diag.event(`WebRTC#${n} 初回データ受信（"${ch.label}"）`); }
      updateRtcDiag();
    });
  };
  window.RTCPeerConnection = class extends Native {
    createDataChannel(...args) {
      const ch = super.createDataChannel(...args);
      watchChannel(this.__btN, ch, '自分から');
      return ch;
    }
    constructor(...args) {
      super(...args);
      const n = ++rtcStats.created;
      this.__btN = n;
      let last = '';
      let lastConn = '';
      this.addEventListener('datachannel', (e) => watchChannel(n, e.channel, '相手から'));
      this.addEventListener('connectionstatechange', () => {
        const s = this.connectionState;
        if (s === lastConn) return;
        lastConn = s;
        if (s === 'connected') rtcStats.dtlsOk++;
        if (s === 'failed') rtcStats.dtlsFail++;
        if (['connected', 'failed', 'closed'].includes(s)) diag.event(`WebRTC#${n} 接続状態(DTLS含む): ${s}`);
        updateRtcDiag();
      });
      this.addEventListener('icecandidate', (e) => {
        const c = e.candidate;
        if (c) {
          const t = c.type || (String(c.candidate).match(/ typ (\w+)/) || [])[1];
          if (t) rtcStats.cand[t] = (rtcStats.cand[t] || 0) + 1;
        }
        updateRtcDiag();
      });
      this.addEventListener('iceconnectionstatechange', () => {
        const s = this.iceConnectionState;
        if (s === last) return;
        last = s;
        if (s === 'checking') rtcStats.checking++;
        if (s === 'connected' || s === 'completed') rtcStats.connected++;
        if (s === 'failed') rtcStats.failed++;
        if (s === 'disconnected') rtcStats.disconnected++;
        if (['checking', 'connected', 'failed', 'disconnected', 'closed'].includes(s)) diag.event(`WebRTC#${n} ICE: ${s}`);
        updateRtcDiag();
      });
      updateRtcDiag();
    }
  };
})();

// ===================== ユーティリティ =====================
const $ = (s) => document.querySelector(s);
const now = () => performance.now();
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 20) || '名無し';
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 無視 */ } },
};
function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), ms);
}
function randId(n) {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32文字 → 偏りなし
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => chars[b % 32]).join('');
}
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}がタイムアウト（${ms / 1000}秒）`)), ms)),
  ]);
}
const clock = () => new Date().toTimeString().slice(0, 8);

// URLハッシュ: #room=xxx&key=yyy（ハッシュはサーバへ送信されない）
function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  let room = p.get('room');
  let key = p.get('key');
  if (!room) {
    room = randId(10);
    key = randId(16);
    history.replaceState(null, '', `#room=${room}&key=${key}`);
  }
  return { room, key };
}
window.addEventListener('hashchange', () => location.reload());

// ===================== Trystero ラッパー =====================
// 0.27系: 登録は action.onMessage(fn) / room.onPeerJoin(fn) の「関数呼び出し」（代入はエラー）
// 旧形式: makeAction が配列 [send, receive] を返す
function subscribe(obj, key, cb) {
  if (typeof obj[key] === 'function') obj[key](cb);
  else obj[key] = cb;
}
function wrapRoom(room) {
  let legacy = false;
  return {
    action(name) { // nameは12バイト以内（旧版の制限対策）
      const a = room.makeAction(name);
      if (Array.isArray(a)) {
        legacy = true;
        const [send, get] = a;
        return { send: (data, target) => send(data, target ?? null), on: (cb) => get((d, id) => cb(d, id)) };
      }
      return {
        send: (data, target) => a.send(data, target ? { target } : undefined),
        on: (cb) => subscribe(a, 'onMessage', (d, info) => cb(d, typeof info === 'string' ? info : info?.peerId)),
      };
    },
    on: (event, cb) => subscribe(room, event, cb),
    addStream(stream, target) {
      if (legacy) room.addStream(stream, target ?? null);
      else room.addStream(stream, target ? { target } : undefined);
    },
    ping: (id) => (room.ping ? room.ping(id) : Promise.resolve(0)),
    leave: () => room.leave?.(),
  };
}

// ===================== プレイヤー（YouTube / <video> 共通化） =====================
let ytApiPromise;
function loadYTApi() {
  if (window.YT?.Player) return Promise.resolve();
  if (!ytApiPromise) {
    ytApiPromise = new Promise((res, rej) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { prev?.(); res(); };
      const s = document.createElement('script');
      s.src = 'https://www.youtube.com/iframe_api';
      s.onerror = () => { ytApiPromise = null; rej(new Error('YouTube API の読み込み失敗')); };
      document.head.appendChild(s);
    });
  }
  return ytApiPromise;
}

class Player {
  constructor(host, onLocal) {
    this.host = host;
    this.onLocal = onLocal;   // ユーザー操作による変化の通知
    this.onBlocked = null;    // 自動再生ブロック時
    this.kind = null;         // 'yt' | 'video' | null
    this.src = '';
    this.yt = null;
    this.video = null;
    this.ready = Promise.resolve();
    this.volume = 80;
    this.suppressUntil = 0;   // プログラム操作直後のイベントを無視する期限
    this.lastT = 0; this.lastWall = now(); this.lastStrict = false;
    setInterval(() => this._poll(), 500);
  }

  static ytId(u) {
    u = String(u).trim();
    if (/^[\w-]{11}$/.test(u)) return u;
    try {
      const url = new URL(u);
      const h = url.hostname.replace(/^(www\.|m\.|music\.)/, '');
      let id = null;
      if (h === 'youtu.be') id = url.pathname.slice(1, 12);
      else if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
        id = url.searchParams.get('v') || (url.pathname.match(/\/(embed|shorts|live)\/([\w-]{11})/) || [])[2];
      }
      return id && /^[\w-]{11}$/.test(id) ? id : null;
    } catch { return null; }
  }
  static valid(src) {
    if (Player.ytId(src)) return true;
    try { return ['http:', 'https:'].includes(new URL(src).protocol); } catch { return false; }
  }

  suppress(ms = 1200) { this.suppressUntil = Math.max(this.suppressUntil, now() + ms); }
  suppressed() { return now() < this.suppressUntil; }
  _emit(type) { if (!this.suppressed()) this.onLocal(type); }

  async load(src) {
    if (src === this.src) return this.ready;
    this.suppress(2000);
    this.src = src;
    const id = Player.ytId(src);
    try {
      if (id) await this._loadYT(id); else this._loadVideo(src);
    } catch (err) {
      this.src = ''; // 失敗時は再試行できるよう戻す
      throw err;
    }
    return this.ready;
  }

  _clear() {
    if (this.yt) { try { this.yt.destroy(); } catch { /* 無視 */ } this.yt = null; }
    if (this.video) { this.video.pause(); this.video.removeAttribute('src'); this.video.load(); this.video = null; }
    this.host.innerHTML = '';
    this.kind = null;
  }

  _loadVideo(src) {
    this._clear();
    const v = document.createElement('video');
    v.controls = true; v.playsInline = true; v.preload = 'auto';
    v.volume = this.volume / 100;
    v.addEventListener('play', () => this._emit('state'));
    v.addEventListener('pause', () => this._emit('state'));
    v.addEventListener('seeked', () => this._emit('seek'));
    v.addEventListener('error', () => toast('動画を読み込めない（URL・形式を確認）'));
    v.src = src;
    this.host.appendChild(v);
    this.video = v; this.kind = 'video';
    this.ready = new Promise((r) => {
      if (v.readyState >= 1) r();
      v.addEventListener('loadedmetadata', () => r(), { once: true });
      setTimeout(r, 8000);
    });
  }

  async _loadYT(id) {
    await loadYTApi();
    if (this.kind === 'yt' && this.yt?.cueVideoById) { this.yt.cueVideoById(id); return; }
    this._clear();
    const div = document.createElement('div');
    this.host.appendChild(div);
    this.kind = 'yt';
    this.ready = new Promise((resolve) => {
      this.yt = new YT.Player(div, {
        width: '100%', height: '100%', videoId: id,
        playerVars: { playsinline: 1, rel: 0 },
        events: {
          onReady: () => { this.yt.setVolume(this.volume); resolve(); },
          onStateChange: (e) => { if (e.data === 1 || e.data === 2) this._emit('state'); },
          onAutoplayBlocked: () => this.onBlocked?.(),
          onError: (e) => toast(`YouTubeエラー（コード ${e.data}）`),
        },
      });
    });
  }

  _ytState() { return this.yt?.getPlayerState?.() ?? -1; }
  time() {
    if (this.kind === 'yt') return this.yt?.getCurrentTime?.() ?? 0;
    if (this.kind === 'video') return this.video.currentTime;
    return 0;
  }
  playing() { // 再生意図（バッファリング中も再生中とみなす）
    if (this.kind === 'yt') { const s = this._ytState(); return s === 1 || s === 3; }
    if (this.kind === 'video') return !this.video.paused && !this.video.ended;
    return false;
  }
  playingStrict() { // 実際に進行中か
    if (this.kind === 'yt') return this._ytState() === 1;
    if (this.kind === 'video') return this.playing() && this.video.readyState >= 3;
    return false;
  }
  ended() {
    if (this.kind === 'yt') return this._ytState() === 0;
    if (this.kind === 'video') return this.video.ended;
    return false;
  }
  play() {
    this.suppress();
    if (this.kind === 'yt') this.yt?.playVideo?.();
    else if (this.kind === 'video') this.video.play().catch(() => this.onBlocked?.());
  }
  pause() {
    this.suppress();
    if (this.kind === 'yt') this.yt?.pauseVideo?.();
    else if (this.kind === 'video') this.video.pause();
  }
  seek(t) {
    this.suppress();
    if (this.kind === 'yt') this.yt?.seekTo?.(t, true);
    else if (this.kind === 'video') this.video.currentTime = t;
  }
  setVolume(v) {
    this.volume = v;
    if (this.kind === 'yt') this.yt?.setVolume?.(v);
    else if (this.kind === 'video') this.video.volume = v / 100;
  }
  // YouTubeにはシーク用イベントがないため、再生位置の不連続でシークを検出
  _poll() {
    if (!this.kind) return;
    const t = this.time(), w = now();
    const expected = this.lastT + (this.lastStrict ? (w - this.lastWall) / 1000 : 0);
    if (this.kind === 'yt' && Math.abs(t - expected) > 1.5) this._emit('seek');
    this.lastT = t; this.lastWall = w; this.lastStrict = this.playingStrict();
  }
}

// ===================== 状態 =====================
const { room: roomId, key: roomKey } = parseHash();
let selfId = '';
let selfName = '';
let net = null;            // wrapRoom の戻り値
const act = {};            // アクション群
let localStream = null;
const peers = new Map();   // peerId -> { name, audioEl, rtt }

// 共有再生状態。rev（版番号）+ by（同値時の決着用ID）で新旧を判定
let S = { src: '', playing: false, time: 0, rev: 0, by: '', atLocal: now() };
let blocked = false;
let lastCorrection = 0;

const expectedTime = () => S.time + (S.playing ? (now() - S.atLocal) / 1000 : 0);
const newer = (a, b) => a.rev > b.rev || (a.rev === b.rev && a.by > b.by);
const wire = () => ({ src: S.src, playing: S.playing, time: expectedTime(), rev: S.rev, by: S.by });
const isLeader = () => [selfId, ...peers.keys()].sort()[0] === selfId;

const player = new Player($('#playerHost'), onLocalPlayer);
player.onBlocked = () => { blocked = true; $('#resumeBtn').hidden = false; };

// ===================== 動画同期 =====================
// ローカル操作 → 共有状態と食い違う場合のみ全員へ配信
function onLocalPlayer(type) {
  if (!S.src || player.src !== S.src) return;
  const p = player.playing();
  const t = player.time();
  if (p !== S.playing || (type === 'seek' && Math.abs(t - expectedTime()) > 1.5)) {
    S = { ...S, playing: p, time: t, rev: S.rev + 1, by: selfId, atLocal: now() };
    act.sync?.send(wire());
  }
}

async function applyToPlayer() {
  if (!S.src) return;
  if (player.src !== S.src) {
    $('#srcInput').value = S.src;
    try { await player.load(S.src); } catch (err) { toast(String(err.message || err)); return; }
  }
  const t = expectedTime();
  if (Math.abs(player.time() - t) > 1) player.seek(t);
  if (S.playing && !player.playing()) player.play();
  if (!S.playing && player.playing()) player.pause();
  lastCorrection = now();
}

function onSync(m, peerId) {
  if (!m || typeof m.src !== 'string' || !Player.valid(m.src)) return;
  const lat = (peers.get(peerId)?.rtt || 0) / 2000; // 片道遅延の概算（秒）
  const incoming = {
    src: m.src, playing: !!m.playing, time: Math.max(0, num(m.time)) + (m.playing ? lat : 0),
    rev: Math.max(0, Math.floor(num(m.rev))), by: String(m.by ?? ''), atLocal: now(),
  };
  if (newer(incoming, S)) {
    if (incoming.src !== S.src) log(`${peers.get(peerId)?.name ?? '誰か'} が動画を変更`);
    S = incoming;
    applyToPlayer();
  } else if (m.tick && incoming.rev === S.rev && incoming.by === S.by) {
    S.time = incoming.time; S.atLocal = now(); // 基準時刻だけ更新
  } else if (m.tick && newer(S, incoming)) {
    act.sync.send(wire(), peerId); // 古い状態の相手に最新を教える
  }
}

// 1秒ごと: 共有状態とのずれを補正
setInterval(() => {
  if (!S.src || player.src !== S.src || player.suppressed() || player.ended()) return;
  if (player.playingStrict()) { blocked = false; $('#resumeBtn').hidden = true; }
  if (S.playing !== player.playing()) {
    if (!(S.playing && blocked)) applyToPlayer();
    return;
  }
  if (S.playing && now() - lastCorrection > 5000 && Math.abs(player.time() - expectedTime()) > 1.5) {
    player.seek(expectedTime());
    lastCorrection = now();
  }
}, 1000);

// 3秒ごと: 代表者（ID最小）が自分の実再生位置を基準として配信
setInterval(() => {
  if (!net || !S.src || !isLeader() || player.src !== S.src || player.suppressed()) return;
  if (player.playing() !== S.playing) return;
  S.time = player.time(); S.atLocal = now();
  act.sync.send({ ...wire(), tick: true });
}, 3000);

// 5秒ごと: 往復遅延の計測（同期の補正用）
setInterval(() => {
  for (const [id, p] of peers) net?.ping(id).then((ms) => { p.rtt = num(ms); }).catch(() => {});
}, 5000);

// ===================== ボイスチャット =====================
const vcVolume = () => $('#vcVol').value / 100;
function attachStream(peerId, stream) {
  const p = ensurePeer(peerId);
  if (!p.audioEl) {
    p.audioEl = document.createElement('audio');
    p.audioEl.autoplay = true;
    $('#audios').appendChild(p.audioEl);
  }
  p.audioEl.srcObject = stream;
  p.audioEl.volume = vcVolume();
  p.audioEl.play().catch(() => { $('#audioUnlockBtn').hidden = false; });
  log(`${p.name} の音声を受信`);
  renderMembers();
}

async function enableMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('この接続ではマイクを使えない（HTTPSまたはlocalhostが必要）');
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  if (net) net.addStream(localStream);
  updateMicBtn();
}
function updateMicBtn() {
  const b = $('#micBtn');
  const tr = localStream?.getAudioTracks()[0];
  b.textContent = !tr ? '🎤 マイクを有効化' : tr.enabled ? '🎤 マイクON' : '🔇 ミュート中';
  b.className = !tr ? '' : tr.enabled ? 'on' : 'off';
}

// ===================== 参加者・ログ =====================
function ensurePeer(id) {
  let p = peers.get(id);
  if (!p) { p = { name: `接続中(${id.slice(0, 4)})`, named: false, audioEl: null, rtt: 0, joinedAt: now() }; peers.set(id, p); }
  return p;
}
function renderMembers() {
  const ul = $('#members');
  ul.innerHTML = '';
  const add = (name, badge, ok) => {
    const li = document.createElement('li');
    const n = document.createElement('span'); n.className = 'name'; n.textContent = name;
    const b = document.createElement('span'); b.className = 'badge' + (ok ? ' ok' : ''); b.textContent = badge;
    li.append(n, b); ul.appendChild(li);
  };
  const tr = localStream?.getAudioTracks()[0];
  add(`${selfName}（自分）`, !tr ? 'マイクなし' : tr.enabled ? 'マイクON' : 'ミュート', !!tr?.enabled);
  for (const p of peers.values()) add(p.name, p.audioEl ? '音声受信中' : '音声なし', !!p.audioEl);
  $('#status').textContent = peers.size ? `${peers.size + 1}人` : '相手を検索中…';
}
function log(text) {
  const d = document.createElement('div');
  d.className = 'sys'; d.textContent = `[${clock()}] ${text}`;
  $('#chatLog').appendChild(d);
  $('#chatLog').scrollTop = 1e9;
}
function chatMsg(name, text) {
  const d = document.createElement('div');
  d.className = 'msg';
  const b = document.createElement('b'); b.textContent = name;
  d.append(b, document.createTextNode(text));
  $('#chatLog').appendChild(d);
  $('#chatLog').scrollTop = 1e9;
}

// ===================== 入室 =====================
$('#roomLabel').textContent = `部屋: ${roomId}`;
$('#nameInput').value = store.get('bt_name', '');
const joinStatus = (msg) => { $('#joinMsg').textContent = msg; };

$('#joinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#joinBtn').disabled = true;
  selfName = cleanName($('#nameInput').value);
  store.set('bt_name', selfName);
  let step = '';
  try {
    // 接続処理（Trystero）は暗号機能 crypto.subtle を使う。安全な接続でないと存在しない
    step = '安全な接続の確認';
    if (!window.isSecureContext || !window.crypto?.subtle) {
      throw new Error(`${location.origin} は安全な接続ではないため、暗号機能とマイクが使えない。`
        + 'http://localhost で開くか、HTTPS（GitHub Pages等）で開く');
    }

    if ($('#micInput').checked && !localStream) {
      step = 'マイクの許可';
      joinStatus('マイクの許可待ち…（アドレスバー付近の許可ダイアログを確認）');
      diag.set('mic', 'wait', '許可待ち');
      await withTimeout(enableMic(), 30000, step)
        .then(() => diag.set('mic', 'ok'))
        .catch((err) => {
          diag.set('mic', 'ng', `${err.name || ''} ${err.message}（聞き専で続行）`);
          toast(`マイクを使えない: ${err.message}。聞き専で参加`, 6000);
        });
    } else if (!localStream) diag.set('mic', 'skip', '使わない設定');

    step = 'ライブラリの読み込み';
    joinStatus(`${step}中…`);
    diag.set('lib', 'wait', CONFIG.trysteroUrl);
    const T = await withTimeout(import(CONFIG.trysteroUrl), 20000, step);
    if (typeof T.joinRoom !== 'function') throw new Error('joinRoom が見つからない（ライブラリのバージョン違いの可能性）');
    diag.set('lib', 'ok', `${CONFIG.trysteroUrl}（?lib= で切替可: ${CONFIG.trysteroVersions.join(' / ')}）`);

    step = '部屋への参加';
    joinStatus(`${step}中…`);
    diag.set('room', 'wait');
    selfId = T.selfId || randId(12);
    const config = { appId: CONFIG.appId };
    if (roomKey) config.password = roomKey;
    if (CONFIG.turn.length) config.turnConfig = CONFIG.turn;
    // 0.27系: joinRoom は引数2つのみ。エラーは room.onError(fn) で受け取る
    const raw = T.joinRoom(config, roomId);
    if (typeof raw.onError === 'function') {
      raw.onError((err) => {
        const code = err?.code || 'unknown';
        const msg = `${code}: ${err?.message || ''}${err?.peerId ? `（相手 ${String(err.peerId).slice(0, 4)}）` : ''}`;
        diag.error(`room.onError ${msg}`);
        diag.event(`エラー ${code}`);
        if (code === 'handshake-failed' || code === 'peer-error') {
          log('⚠ 相手との接続に失敗（TURNサーバが必要な可能性）');
          if (!peers.size) diag.set('peer', 'ng', `${code}（TURNが必要な可能性）`);
        } else if (code === 'room-full') {
          log('⚠ 部屋が満員');
        } else {
          log(`⚠ エラー: ${msg}`);
        }
      });
    }
    net = wrapRoom(raw);
    setupRoom();
    if (localStream) net.addStream(localStream);
    diag.set('room', 'ok', `部屋 ${roomId}`);
    diag.event(`入室（自分 ${String(selfId).slice(0, 4)}）`);
    diag.set('peer', 'wait', '相手を検索中（相手も同じURLで入室している必要あり）');
    watchRelays(T);
  } catch (err) {
    console.error(err);
    const key = step === '安全な接続の確認' ? 'secure' : step === 'ライブラリの読み込み' ? 'lib' : 'room';
    diag.set(key, 'ng', err?.message || String(err));
    diag.error(`入室失敗（${step}）: ${err?.stack || err?.message || err}`);
    joinStatus(`失敗（${step}）: ${err?.message || err}`);
    $('#joinBtn').disabled = false;
    if (net) { try { net.leave(); } catch { /* 無視 */ } net = null; }
    return;
  }

  $('#join').hidden = true;
  renderMembers();
  updateMicBtn();
  log('入室。相手が見つかるまで数秒〜数十秒かかる場合あり');
});

// リレー（接続の仲介サーバ）との接続状態と送受信を監視
// Nostrの応答: ["OK", id, true/false, 理由] / ["NOTICE", 内容] / ["CLOSED", id, 理由] / ["AUTH", …] / ["EVENT", …]
const relayStats = { sentEvent: 0, sentReq: 0, recvEvent: 0, okTrue: 0, okFalse: 0, notice: 0, closed: 0, auth: 0 };
const relayReasons = new Set();
function hookSocket(url, ws) {
  if (!ws || ws.__btHooked) return;
  ws.__btHooked = true;
  const host = String(url).replace(/^wss?:\/\//, '');
  const origSend = ws.send.bind(ws);
  ws.send = (data) => {
    const t = typeof data === 'string' ? data.slice(0, 10) : '';
    if (t.startsWith('["EVENT"')) relayStats.sentEvent++;
    else if (t.startsWith('["REQ"')) relayStats.sentReq++;
    return origSend(data);
  };
  ws.addEventListener('message', (e) => {
    if (typeof e.data !== 'string') return;
    const head = e.data.slice(0, 10);
    if (head.startsWith('["EVENT"')) { relayStats.recvEvent++; return; }
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    const reason = (k, msg) => {
      const key = `${host} ${k}: ${String(msg ?? '').slice(0, 120)}`;
      if (!relayReasons.has(key)) { relayReasons.add(key); diag.error(`リレー ${key}`); }
    };
    if (m[0] === 'OK') { if (m[2]) relayStats.okTrue++; else { relayStats.okFalse++; reason('拒否', m[3]); } }
    else if (m[0] === 'NOTICE') { relayStats.notice++; reason('NOTICE', m[1]); }
    else if (m[0] === 'CLOSED') { relayStats.closed++; reason('CLOSED', m[2]); }
    else if (m[0] === 'AUTH') { relayStats.auth++; reason('認証要求', ''); }
  });
  ws.addEventListener('close', () => diag.event(`リレー切断 ${host}`));
}
function watchRelays(T) {
  if (typeof T.getRelaySockets !== 'function') { diag.set('relay', 'skip', '確認手段なし'); return; }
  const startedAt = now();
  let reported30 = false;
  const check = () => {
    try {
      const socks = Object.entries(T.getRelaySockets() || {});
      socks.forEach(([url, ws]) => hookSocket(url, ws));
      const open = socks.filter(([, ws]) => ws?.readyState === 1).length;
      if (!socks.length) diag.set('relay', 'ng', '接続先が0件（部屋の初期化に失敗した可能性。エラー欄を確認）');
      else diag.set('relay', open ? 'ok' : 'ng',
        `${open}/${socks.length} 接続中` + (open ? '' : '（ネットワーク・ファイアウォールでWebSocketが遮断されている可能性）'));
      const rs = relayStats;
      const sigState = rs.okFalse && !rs.okTrue ? 'ng' : rs.recvEvent ? 'ok' : 'wait';
      diag.set('signal', sigState,
        `送信EVENT${rs.sentEvent}（受理${rs.okTrue}/拒否${rs.okFalse}）・購読REQ${rs.sentReq}・受信EVENT${rs.recvEvent}`
        + `・NOTICE${rs.notice}・CLOSED${rs.closed}` + (rs.auth ? `・認証要求${rs.auth}` : ''));
      updateRtcDiag();
      if (!reported30 && now() - startedAt > 30000) {
        reported30 = true;
        diag.event(`30秒経過: 相手${peers.size}人・${rtcSummary()}・受信EVENT${rs.recvEvent}`);
      }
    } catch (err) { diag.set('relay', 'skip', `確認失敗: ${err.message}`); }
  };
  check();
  setInterval(check, 2000);
}

function setupRoom() {
  act.hello = net.action('hello');
  act.sync = net.action('sync');
  act.chat = net.action('chat');

  net.on('onPeerJoin', (id) => {
    ensurePeer(id);
    log(`接続確立（${id.slice(0, 4)}）`);
    diag.event(`相手と接続確立 ${id.slice(0, 4)}`);
    diag.set('peer', 'ok', `${peers.size}人と接続`);
    act.hello.send({ name: selfName }, id);
    if (localStream) net.addStream(localStream, id);
    if (S.rev > 0) act.sync.send(wire(), id); // 途中参加者へ現在の再生状態
    renderMembers();
  });
  net.on('onPeerLeave', (id) => {
    const p = peers.get(id);
    const sec = p?.joinedAt ? Math.round((now() - p.joinedAt) / 1000) : '?';
    diag.event(`相手が切断 ${id.slice(0, 4)}（${p?.name ?? '不明'}、接続${sec}秒後）`);
    if (p) {
      if (p.audioEl) { p.audioEl.srcObject = null; p.audioEl.remove(); }
      peers.delete(id);
      log(`${p.name} が退室`);
    }
    diag.set('peer', peers.size ? 'ok' : 'wait', peers.size ? `${peers.size}人と接続` : '相手を検索中');
    renderMembers();
  });
  net.on('onPeerStream', (stream, id) => { diag.event(`音声ストリーム受信 ${id.slice(0, 4)}`); attachStream(id, stream); });

  act.hello.on((d, id) => {
    const p = ensurePeer(id);
    p.name = cleanName(d?.name);
    if (!p.named) { p.named = true; log(`${p.name} が入室`); diag.event(`名前受信 ${id.slice(0, 4)} = ${p.name}`); }
    renderMembers();
  });
  act.sync.on(onSync);
  act.chat.on((d, id) => {
    const text = String(d?.text ?? '').slice(0, 200);
    if (text) chatMsg(ensurePeer(id).name, text);
  });

  window.addEventListener('beforeunload', () => net?.leave());
}

// ===================== UI操作 =====================
$('#srcForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = $('#srcInput').value.trim();
  if (!Player.valid(v)) { toast('YouTube URL か http(s) の動画URLを入力'); return; }
  if (!net) return;
  S = { src: v, playing: false, time: 0, rev: S.rev + 1, by: selfId, atLocal: now() };
  act.sync.send(wire());
  await applyToPlayer();
  log('動画を読み込み。再生操作は全員に反映');
});
$('#resumeBtn').addEventListener('click', () => {
  blocked = false;
  $('#resumeBtn').hidden = true;
  applyToPlayer();
});
$('#audioUnlockBtn').addEventListener('click', () => {
  for (const p of peers.values()) p.audioEl?.play().catch(() => {});
  $('#audioUnlockBtn').hidden = true;
});
$('#vidVol').addEventListener('input', (e) => player.setVolume(+e.target.value));
$('#vcVol').addEventListener('input', () => {
  for (const p of peers.values()) if (p.audioEl) p.audioEl.volume = vcVolume();
});
$('#micBtn').addEventListener('click', async () => {
  if (!net) return;
  if (!localStream) {
    try { await enableMic(); } catch (err) { toast(`マイクを使えない: ${err.message}`); }
  } else {
    const tr = localStream.getAudioTracks()[0];
    tr.enabled = !tr.enabled;
    updateMicBtn();
  }
  renderMembers();
});
$('#chatForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('#chatInput').value.trim().slice(0, 200);
  if (!text || !net) return;
  act.chat.send({ text });
  chatMsg(selfName, text);
  $('#chatInput').value = '';
});
$('#copyBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(location.href); toast('招待URLをコピー'); }
  catch { window.prompt('このURLを共有', location.href); }
});
