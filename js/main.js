// エントリポイント: 画面操作と各モジュールの接続
import { APP_VERSION, CONFIG } from './config.js?v=16';
import { $, now, num, cleanName, clock, short, store, toast, randId, withTimeout } from './util.js?v=16';
import { diag, installRtcMonitor, updateRtcDiag } from './diag.js?v=16';
import { Player } from './player.js?v=16';
import { HostSync, QUEUE_MAX } from './hostsync.js?v=16';
import { VcMixer, canSetMediaVolume, GAIN_MAX, MASTER_MAX } from './vcmix.js?v=16';
import { PushToTalk, isPhone } from './ptt.js?v=16';
import { PeerJsTransport } from './net/peerjs.js?v=16';

window.BT_APP_VERSION = APP_VERSION;
diag.set('app', 'ok', `v${APP_VERSION}`);

// ---------- 部屋（URLハッシュ: #room=xxx&key=yyy。ハッシュはサーバへ送信されない） ----------
function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  let room = p.get('room');
  let key = p.get('key');
  if (!room || !key) {
    room = randId(10);
    key = randId(16); // 32文字種×16文字 = 80ビット
    history.replaceState(null, '', `${location.pathname}${location.search}#room=${room}&key=${key}`);
  }
  return { room, key };
}
window.addEventListener('hashchange', () => location.reload());
const { room: roomId, key: roomKey } = parseHash();

// ---------- 状態 ----------
let net = null;              // 接続層（PeerJsTransport）
let selfName = '';
let localStream = null;
const peers = new Map();     // peerId -> { name, named, audioEl, rtt, joinedAt }
const VOL_SETTABLE = canSetMediaVolume(); // false = iPhone等（<video>/<audio>の音量をJSで変えられない）
const PTT_MODE = isPhone();              // スマホはプッシュトゥトークのみ
let ptt = null;                          // PushToTalk（スマホでマイクを使う場合のみ）
let pttCtx = null;                       // 無音の音声を作る AudioContext（互換再生時用）

installRtcMonitor(() => peers.size);

const fmt = (sec) => {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(ss).padStart(2, '0')}`;
};

const player = new Player($('#playerHost'), () => {});
const sync = new HostSync({
  player,
  send: (type, data, target) => net?.send(type, data, target),
  selfId: () => net?.selfId || '',
  peerIds: () => [...peers.keys()],
  nameOf: (id) => (id === net?.selfId ? selfName : peers.get(id)?.name ?? '誰か'),
  rttOf: (id) => peers.get(id)?.rtt || 0,
  log,
  onSrcChange: (src) => { $('#srcInput').value = src; },
  onView: renderSync,
  trace: (t) => diag.event(`[再生] ${t}`),
  onQueueView: () => renderQueue(),
});

// ---------- ボイスチャットの出力（参加者ごとの音量・左右） ----------
const mixer = new VcMixer({
  mode: store.get('bt_vc_mode', 'webaudio') === 'element' ? 'element' : 'webaudio',
  onState: (st) => {
    if (st.blocked) { $('#audioUnlockBtn').hidden = false; return; }
    $('#audioUnlockBtn').hidden = !net || st.running;
    const mode = st.mode === 'webaudio' ? `個別調整（${st.state}）` : '互換再生';
    const extra = [st.panner ? '' : '左右なし', st.fallback ? `互換で再生${st.fallback}人` : '', st.note].filter(Boolean).join('・');
    diag.set('vc', st.running ? (st.fallback ? 'ng' : 'ok') : 'wait', mode + (extra ? `・${extra}` : ''));
    renderVcPanel();
    for (const id of rows.keys()) renderRow(id);
  },
});
const vcKey = (name) => `bt_vc:${name}`;
function vcSettings(name) {
  try { const v = JSON.parse(store.get(vcKey(name), '{}')); return { g: num(v.g, 1), p: num(v.p, 0) }; } catch { return { g: 1, p: 0 }; }
}
function saveVc(id) {
  const p = peers.get(id); const ch = mixer.chans.get(id);
  if (p?.named && ch) store.set(vcKey(p.name), JSON.stringify({ g: ch.g, p: ch.p }));
}

// 5秒ごと: 往復遅延の計測（同期位置の補正用）
setInterval(() => {
  for (const [id, p] of peers) net?.ping(id).then((ms) => { p.rtt = num(ms); }).catch(() => {});
}, 5000);

// ---------- 同期バーの表示 ----------
let lastRole = '';
function renderSync(v) {
  const info = $('#syncInfo');
  const btn = $('#syncBtn');
  const isHost = v.role === 'host';
  btn.hidden = v.role !== 'visitor';
  info.classList.remove('warn');
  if (v.role === 'undecided') {
    info.textContent = 'ホストを確認中…';
  } else if (isHost) {
    info.textContent = peers.size
      ? '👑 あなたがホスト：あなたの再生が全員の基準'
      : '👑 あなたがホスト（相手を待っています）';
  } else if (!v.hasState) {
    info.textContent = `👑 ホスト: ${v.hostName}（再生情報を待っています）`;
  } else if (!v.hostSrc) {
    info.textContent = `👑 ホスト: ${v.hostName}（動画未選択）`;
  } else {
    const st = v.hostPlaying ? `▶ ${fmt(v.hostTime)}` : `⏸ ${fmt(v.hostTime)}`;
    let d = '';
    if (v.drift == null) d = '／未読み込み';
    else {
      const ds = (v.drift >= 0 ? '+' : '') + v.drift.toFixed(1);
      const stateDiff = v.hostPlaying !== v.localPlaying;
      d = `／ずれ ${ds}秒${stateDiff ? '（再生状態が違う）' : ''}`;
      if (Math.abs(v.drift) > 1 || stateDiff) info.classList.add('warn');
    }
    info.textContent = `👑 ホスト: ${v.hostName} ${st}${d}`;
  }
  // 動画の変更はホストのみ
  const input = $('#srcInput');
  const srcBtn = $('#srcForm button');
  input.disabled = !isHost;
  srcBtn.disabled = !isHost;
  input.placeholder = isHost ? 'YouTube URL または .mp4 / .webm の直リンク' : '動画の変更はホストのみ';
  $('#enqueueBtn').disabled = !isHost;
  if (v.role !== lastRole) { lastRole = v.role; renderMembers(); renderQueue(); }
  diag.set('host', v.role === 'undecided' ? 'wait' : 'ok',
    v.role === 'undecided' ? '確認中' : isHost ? '自分' : `${v.hostName}（${short(v.hostId)}）`);
}

// ---------- 参加者・ログ ----------
function ensurePeer(id) {
  let p = peers.get(id);
  if (!p) { p = { name: `接続中(${short(id)})`, named: false, audioEl: null, rtt: 0, joinedAt: now() }; peers.set(id, p); }
  return p;
}
const rows = new Map();      // peerId -> 参加者一覧の行（スライダー操作中に作り直さないよう使い回す）
let selfRow = null;
const pct = (v) => `${Math.round(v * 100)}%`;
const panText = (p) => (Math.abs(p) < 0.05 ? '中央' : `${p < 0 ? '左' : '右'}${Math.round(Math.abs(p) * 100)}`);
function makeRow(id) {
  const li = document.createElement('li');
  li.innerHTML = '<div class="top"><span class="name"></span><span class="badge"></span>'
    + '<button type="button" class="vcBtn" title="この人の音量・左右">🎚</button></div>'
    + '<div class="vcCtl" hidden>'
    + `<label class="small">音量 <span class="gv"></span><input type="range" class="g" min="0" max="${GAIN_MAX * 100}" step="5"></label>`
    + '<label class="small pl">左右 <span class="pv"></span><input type="range" class="p" min="-100" max="100" step="5"></label>'
    + '<button type="button" class="reset small">元に戻す</button><span class="small muted note"></span></div>';
  const r = {
    li, name: li.querySelector('.name'), badge: li.querySelector('.badge'), btn: li.querySelector('.vcBtn'),
    ctl: li.querySelector('.vcCtl'), g: li.querySelector('.g'), gv: li.querySelector('.gv'),
    p: li.querySelector('.p'), pv: li.querySelector('.pv'), pl: li.querySelector('.pl'), note: li.querySelector('.note'),
  };
  r.btn.addEventListener('click', () => { r.ctl.hidden = !r.ctl.hidden; renderRow(id); });
  r.g.addEventListener('input', () => { mixer.setGain(id, r.g.value / 100); saveVc(id); renderRow(id); });
  r.p.addEventListener('input', () => { mixer.setPan(id, r.p.value / 100); saveVc(id); renderRow(id); });
  r.li.querySelector('.reset').addEventListener('click', () => { mixer.setGain(id, 1); mixer.setPan(id, 0); saveVc(id); renderRow(id); });
  $('#members').appendChild(li);
  rows.set(id, r);
  return r;
}
function renderRow(id) {
  const r = rows.get(id); const p = peers.get(id);
  if (!r || !p) return;
  r.name.textContent = (sync.hostId === id ? '👑 ' : '') + p.name;
  r.badge.textContent = p.audioEl ? '音声受信中' : '音声なし';
  r.badge.className = 'badge' + (p.audioEl ? ' ok' : '');
  const ch = mixer.chans.get(id);
  r.btn.hidden = !ch;
  if (!ch || r.ctl.hidden) return;
  const adj = mixer.adjustable(id);
  // 互換再生では <audio>.volume のみ（100%まで、iPhoneでは効かない）。左右は Web Audio の場合のみ
  r.g.max = adj ? GAIN_MAX * 100 : 100;
  r.g.disabled = !adj && !VOL_SETTABLE;
  if (document.activeElement !== r.g) r.g.value = Math.round(Math.min(ch.g, r.g.max / 100) * 100);
  if (document.activeElement !== r.p) r.p.value = Math.round(ch.p * 100);
  r.gv.textContent = pct(ch.g);
  r.pv.textContent = panText(ch.p);
  r.pl.hidden = !(adj && mixer.hasPanner);
  r.note.textContent = adj ? '' : VOL_SETTABLE ? '互換再生中（左右の調整なし）' : 'この端末の互換再生では調整できない';
}
function renderMembers() {
  const ul = $('#members');
  if (!selfRow) {
    selfRow = document.createElement('li');
    selfRow.innerHTML = '<div class="top"><span class="name"></span><span class="badge"></span></div>';
    ul.prepend(selfRow);
  }
  const tr = localStream?.getAudioTracks()[0];
  selfRow.querySelector('.name').textContent = (sync.isHost() ? '👑 ' : '') + `${selfName}（自分）`;
  const b = selfRow.querySelector('.badge');
  if (ptt) {
    b.textContent = ptt.state === 'talking' ? '話し中' : ptt.state === 'starting' ? '準備中' : 'PTT待機';
    b.className = 'badge' + (ptt.state === 'talking' ? ' ok' : '');
  } else {
    b.textContent = !tr ? 'マイクなし' : tr.enabled ? 'マイクON' : 'ミュート';
    b.className = 'badge' + (tr?.enabled ? ' ok' : '');
  }
  for (const id of peers.keys()) { if (!rows.has(id)) makeRow(id); renderRow(id); }
  for (const [id, r] of rows) if (!peers.has(id)) { r.li.remove(); rows.delete(id); }
  $('#status').textContent = peers.size ? `${peers.size + 1}人` : '相手を検索中…';
  diag.set('peer', peers.size ? 'ok' : 'wait', peers.size ? `${peers.size}人と接続` : '相手を検索中');
  updateRtcDiag();
}

// ---------- 再生キューの表示 ----------
function srcLabel(src) {
  const id = Player.ytId(src);
  if (id) return `YouTube ${id}`;
  try {
    const u = new URL(src);
    const f = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return f ? `${f}（${u.hostname}）` : u.hostname;
  } catch { return src; }
}
function renderQueue() {
  const isHost = sync.isHost();
  const ol = $('#queueList');
  ol.innerHTML = '';
  sync.queue.forEach((src, i) => {
    const li = document.createElement('li');
    const t = document.createElement('span'); t.className = 'qt'; t.textContent = `${i + 1}. ${srcLabel(src)}`; t.title = src;
    li.appendChild(t);
    if (isHost) {
      const up = document.createElement('button'); up.type = 'button'; up.textContent = '↑'; up.title = '上へ';
      up.disabled = i === 0; up.addEventListener('click', () => sync.moveUp(i));
      const rm = document.createElement('button'); rm.type = 'button'; rm.textContent = '✕'; rm.title = '削除';
      rm.addEventListener('click', () => sync.removeAt(i));
      li.append(up, rm);
    }
    ol.appendChild(li);
  });
  $('#queueCount').textContent = sync.queue.length ? `${sync.queue.length}件` : '';
  $('#queueEmpty').hidden = sync.queue.length > 0;
  $('#queueEmpty').textContent = isHost ? `空。入力欄にURLを入れて「＋キュー」で追加（最大${QUEUE_MAX}件）` : '空（追加・操作はホストのみ）';
  $('#nextBtn').hidden = !isHost;
  $('#nextBtn').disabled = !sync.queue.length;
}

// ---------- 音量欄（iPhone等は動画音量を変えられないため案内に置き換える） ----------
function renderVcPanel() {
  const web = mixer.mode === 'webaudio';
  const vc = $('#vcVol');
  vc.max = web ? MASTER_MAX * 100 : 100;
  vc.disabled = !web && !VOL_SETTABLE;
  $('#vcVolVal').textContent = pct(mixer.masterVol);
  $('#vcCompat').checked = mixer.mode === 'element';
  const note = [];
  if (!VOL_SETTABLE) note.push('この端末は動画の音量を画面で変えられない（本体の音量ボタンで調整）。VC全体の音量で動画との釣り合いを取る');
  if (!web && !VOL_SETTABLE) note.push('互換再生ではVCの音量も本体ボタンのみ');
  $('#volNote').textContent = note.join('。');
  $('#volNote').hidden = !note.length;
}
$('#vidVolLabel').hidden = !VOL_SETTABLE;
renderVcPanel();
renderQueue();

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

// ---------- ボイスチャット ----------
function attachStream(peerId, stream) {
  const p = ensurePeer(peerId);
  if (!p.audioEl) {
    p.audioEl = document.createElement('audio');
    p.audioEl.autoplay = true;
    p.audioEl.playsInline = true;
    $('#audios').appendChild(p.audioEl);
  }
  if (p.audioEl.srcObject !== stream || !mixer.chans.has(peerId)) {
    mixer.attach(peerId, stream, p.audioEl, p.named ? vcSettings(p.name) : {});
    diag.event(`音声受信 ${short(peerId)}${mixer.adjustable(peerId) ? '' : '（互換再生）'}`);
    log(`${p.name} の音声を受信`);
  }
  renderMembers();
}
async function enableMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('この接続ではマイクを使えない（HTTPSまたはlocalhostが必要）');
  if (PTT_MODE) return setupPtt();
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  net?.setLocalStream(localStream);
  updateMicBtn();
}
// スマホ: 押している間だけマイクを使う。許可だけ先に取り、相手へは無音を送っておく
async function setupPtt() {
  const ctx = mixer.ctx || pttCtx || (pttCtx = new (window.AudioContext || window.webkitAudioContext)());
  const p = new PushToTalk({
    ctx,
    replaceTrack: (t) => net?.replaceAudioTrack(t),
    onState: () => { renderPtt(); renderMembers(); },
    trace: (t) => diag.event(`[PTT] ${t}`),
  });
  await p.prime();
  ptt = p;
  localStream = p.initialStream();
  net?.setLocalStream(localStream);
  renderPtt();
  updateMicBtn();
}
function renderPtt() {
  const b = $('#pttBtn');
  b.hidden = !ptt || !net;
  document.body.classList.toggle('ptt', !b.hidden);
  if (!ptt) return;
  b.className = ptt.state;
  b.innerHTML = ptt.state === 'talking' ? '🎙<br>話し中' : ptt.state === 'starting' ? '⏳<br>準備中' : ptt.state === 'error' ? '⚠<br>押して再試行' : '🎤<br>押して話す';
}
function updateMicBtn() {
  const b = $('#micBtn');
  if (PTT_MODE) {
    // スマホでは常時オンのマイクは使わない。マイクなし入室時だけ「PTTを使う」を出す
    b.hidden = !!ptt;
    b.textContent = '🎤 PTTを使う';
    b.className = '';
    return;
  }
  const tr = localStream?.getAudioTracks()[0];
  b.textContent = !tr ? '🎤 マイクを有効化' : tr.enabled ? '🎤 マイクON' : '🔇 ミュート中';
  b.className = !tr ? '' : tr.enabled ? 'on' : 'off';
}

// ---------- 接続層のイベント ----------
function wireTransport(t) {
  t.on('peer-join', (id) => {
    const p = ensurePeer(id);
    p.joinedAt = now();
    log(`接続確立（${short(id)}・相互検証OK）`);
    diag.event(`入室通知 ${short(id)}`);
    t.send('hello', { name: selfName }, id);
    sync.sendPresenceTo(id);
    if (sync.isHost()) { sync.broadcast(id); sync.sendQueueTo(id); } // 途中参加者へホストの状態とキューを即送る
    renderMembers();
  });
  t.on('peer-leave', (id) => {
    const p = peers.get(id);
    if (!p) return;
    const sec = Math.round((now() - p.joinedAt) / 1000);
    mixer.detach(id);
    if (p.audioEl) { p.audioEl.srcObject = null; p.audioEl.remove(); }
    peers.delete(id);
    log(`${p.name} が退室`);
    diag.event(`退室通知 ${short(id)}（${p.name}、接続${sec}秒後）`);
    sync.onPeerLeave(id);
    renderMembers();
  });
  t.on('stream', (stream, id) => attachStream(id, stream));
  t.on('message', (type, data, id) => {
    if (type === 'hello') {
      const p = ensurePeer(id);
      p.name = cleanName(data?.name);
      if (!p.named) {
        p.named = true; log(`${p.name} が入室`); diag.event(`名前受信 ${short(id)} = ${p.name}`);
        const v = vcSettings(p.name); mixer.setGain(id, v.g); mixer.setPan(id, v.p); // この人用に保存した音量・左右
      }
      renderMembers();
    } else if (type === 'presence') {
      sync.onPresence(id, data);
    } else if (type === 'hstate') {
      sync.onHostState(id, data);
    } else if (type === 'queue') {
      sync.onQueue(id, data);
    } else if (type === 'qreq') {
      sync.onQueueReq(id);
    } else if (type === 'chat') {
      const text = String(data?.text ?? '').slice(0, 200);
      if (text) chatMsg(ensurePeer(id).name, text);
    }
  });
}

// ---------- 入室 ----------
$('#roomLabel').textContent = `部屋: ${roomId}`;
$('#nameInput').value = store.get('bt_name', '');
const joinStatus = (msg) => { $('#joinMsg').textContent = msg; };

$('#joinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  mixer.ensure(); // iPhone: 音声の出力はタップの中で開始する必要がある（await より前に呼ぶ）
  if (PTT_MODE && !mixer.ctx && $('#micInput').checked) {
    try { pttCtx ||= new (window.AudioContext || window.webkitAudioContext)(); pttCtx.resume(); } catch { /* 無視 */ }
  }
  $('#joinBtn').disabled = true;
  selfName = cleanName($('#nameInput').value);
  store.set('bt_name', selfName);
  let step = '';
  try {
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
        .then(() => diag.set('mic', 'ok', ptt ? 'プッシュトゥトーク（押している間だけマイクを取得）' : ''))
        .catch((err) => {
          diag.set('mic', 'ng', `${err.name || ''} ${err.message}（聞き専で続行）`);
          toast(`マイクを使えない: ${err.message}。聞き専で参加`, 6000);
        });
    } else if (!localStream) diag.set('mic', 'skip', '使わない設定');

    step = '部屋への参加';
    joinStatus('接続中…');
    diag.set('room', 'wait');
    net = new PeerJsTransport();
    wireTransport(net);
    await withTimeout(net.join({ appId: CONFIG.appId, roomId, key: roomKey }), 40000, step);
    if (localStream) net.setLocalStream(localStream);
    sync.start();
    diag.set('room', 'ok', `部屋 ${roomId}`);
    diag.event(`入室（${net.label}、自分 ${short(net.selfId)}）`);
  } catch (err) {
    console.error(err);
    diag.set(step === '安全な接続の確認' ? 'secure' : 'room', 'ng', err?.message || String(err));
    diag.error(`入室失敗（${step}）: ${err?.stack || err?.message || err}`);
    joinStatus(`失敗（${step}）: ${err?.message || err}`);
    $('#joinBtn').disabled = false;
    try { net?.leave(); } catch { /* 無視 */ }
    net = null;
    return;
  }

  $('#join').hidden = true;
  mixer.resume();
  renderPtt();
  updateMicBtn();
  renderMembers();
  updateMicBtn();
  log(`入室（${net.label}）。相手が見つかるまで数秒〜数十秒かかる場合あり`);
  setTimeout(() => diag.event(`30秒経過: 相手${peers.size}人`), 30000);
  window.addEventListener('beforeunload', () => { ptt?.stop(); net?.leave(); });
});

// ---------- 画面操作 ----------
$('#srcForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = $('#srcInput').value.trim();
  if (!Player.valid(v)) { toast('YouTube URL か http(s) の動画URLを入力'); return; }
  if (!net) return;
  await sync.loadSrc(v);
  log('動画を読み込み（あなたの再生操作が全員の基準）');
});
$('#syncBtn').addEventListener('click', () => sync.syncNow());
$('#enqueueBtn').addEventListener('click', () => {
  if (!net) return;
  const v = $('#srcInput').value.trim();
  if (sync.enqueue(v)) $('#srcInput').value = '';
});
$('#nextBtn').addEventListener('click', () => sync.next());
$('#audioUnlockBtn').addEventListener('click', () => {
  mixer.unlock().then(() => { $('#audioUnlockBtn').hidden = mixer.running; });
});
$('#vidVol').addEventListener('input', (e) => player.setVolume(+e.target.value));
$('#vcVol').value = Math.round(num(store.get('bt_vc_master', '1'), 1) * 100);
mixer.setMaster($('#vcVol').value / 100);
$('#vcVol').addEventListener('input', (e) => {
  mixer.setMaster(e.target.value / 100);
  store.set('bt_vc_master', String(mixer.masterVol));
  renderVcPanel();
});
$('#vcCompat').addEventListener('change', (e) => {
  const mode = e.target.checked ? 'element' : 'webaudio';
  store.set('bt_vc_mode', mode);
  mixer.setMode(mode);
  toast(mode === 'element' ? '互換再生に切り替え（個人ごとの左右・増幅なし）' : '個別調整に切り替え');
});
// ---------- プッシュトゥトークのボタン ----------
{
  const b = $('#pttBtn');
  const down = (e) => {
    e.preventDefault();
    try { b.setPointerCapture(e.pointerId); } catch { /* 無視 */ }
    ptt?.press().catch((err) => toast(`マイクを使えない: ${err?.message || err}`));
  };
  const up = () => ptt?.release();
  b.addEventListener('pointerdown', down);
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, up);
  b.addEventListener('contextmenu', (e) => e.preventDefault()); // 長押しメニューを出さない
  window.addEventListener('blur', up);
}

// iPhone: アプリ切り替えから戻ったら音声経路を作り直す
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') { ptt?.release(); return; }
  if (!net) return;
  mixer.resume().then(() => { mixer.rebuild(); $('#audioUnlockBtn').hidden = mixer.running; });
});
$('#micBtn').addEventListener('click', async () => {
  if (!net) return;
  if (!localStream) {
    try { await enableMic(); diag.set('mic', 'ok', ptt ? 'プッシュトゥトーク（押している間だけマイクを取得）' : ''); } catch (err) { toast(`マイクを使えない: ${err.message}`); }
  } else if (!ptt) {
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
  net.send('chat', { text });
  chatMsg(selfName, text);
  $('#chatInput').value = '';
});
$('#copyBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(location.href); toast('招待URLをコピー'); }
  catch { window.prompt('このURLを共有', location.href); }
});
