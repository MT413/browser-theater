// エントリポイント: 画面操作と各モジュールの接続
import { APP_VERSION, CONFIG, resolveRuntime } from './config.js?v=12';
import { $, now, num, cleanName, clock, short, store, toast, randId, withTimeout } from './util.js?v=12';
import { diag, installRtcMonitor, updateRtcDiag } from './diag.js?v=12';
import { Player } from './player.js?v=12';
import { SyncController } from './sync.js?v=12';
import { PeerJsTransport } from './net/peerjs.js?v=12';
import { TrysteroTransport } from './net/trystero.js?v=12';

window.BT_APP_VERSION = APP_VERSION;
diag.set('app', 'ok', `v${APP_VERSION}`);

// ---------- 部屋（URLハッシュ: #room=xxx&key=yyy。ハッシュはサーバへ送信されない） ----------
function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  let room = p.get('room');
  let key = p.get('key');
  if (!room) {
    room = randId(10);
    key = randId(16);
    history.replaceState(null, '', `${location.pathname}${location.search}#room=${room}&key=${key}`);
  }
  return { room, key };
}
window.addEventListener('hashchange', () => location.reload());

const runtime = resolveRuntime();
const { room: roomId, key: roomKey } = parseHash();
diag.set('net', 'ok', runtime.net === 'peerjs'
  ? 'PeerJS（?net=trystero で切替）'
  : `Trystero ${runtime.trysteroVersion}（?net=peerjs で切替）`);

// ---------- 状態 ----------
let net = null;              // 接続層（PeerJsTransport / TrysteroTransport）
let selfName = '';
let localStream = null;
const peers = new Map();     // peerId -> { name, named, audioEl, rtt, joinedAt }

installRtcMonitor(() => peers.size);

const player = new Player($('#playerHost'), () => {});
const sync = new SyncController({
  player,
  send: (data, target) => net?.send('sync', data, target),
  selfId: () => net?.selfId || '',
  peerIds: () => [...peers.keys()],
  rttOf: (id) => peers.get(id)?.rtt || 0,
  nameOf: (id) => peers.get(id)?.name ?? '誰か',
  log,
  onSrcChange: (src) => { $('#srcInput').value = src; },
  onBlockedChange: (mode) => {
    const b = $('#resumeBtn');
    b.hidden = !mode;
    b.classList.toggle('corner', mode === 'muted');
    b.textContent = mode === 'muted' ? '🔇 タップで音声ON' : '▶ タップして同期再生';
  },
  onCountdown: (ms) => toast(`${(ms / 1000).toFixed(1)}秒後に全員で再生`, Math.max(1500, ms)),
  trace: (t) => diag.event(`[再生] ${t}`),
});

// 5秒ごと: 往復遅延の計測（同期の補正用）
setInterval(() => {
  for (const [id, p] of peers) net?.ping(id).then((ms) => { p.rtt = num(ms); }).catch(() => {});
}, 5000);

// ---------- 参加者・ログ ----------
function ensurePeer(id) {
  let p = peers.get(id);
  if (!p) { p = { name: `接続中(${short(id)})`, named: false, audioEl: null, rtt: 0, joinedAt: now() }; peers.set(id, p); }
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
  diag.set('peer', peers.size ? 'ok' : 'wait', peers.size ? `${peers.size}人と接続` : '相手を検索中');
  updateRtcDiag();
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

// ---------- ボイスチャット ----------
const vcVolume = () => $('#vcVol').value / 100;
function attachStream(peerId, stream) {
  const p = ensurePeer(peerId);
  if (!p.audioEl) {
    p.audioEl = document.createElement('audio');
    p.audioEl.autoplay = true;
    p.audioEl.playsInline = true;
    $('#audios').appendChild(p.audioEl);
  }
  if (p.audioEl.srcObject !== stream) {
    p.audioEl.srcObject = stream;
    diag.event(`音声受信 ${short(peerId)}`);
    log(`${p.name} の音声を受信`);
  }
  p.audioEl.volume = vcVolume();
  p.audioEl.play().catch(() => { $('#audioUnlockBtn').hidden = false; });
  renderMembers();
}
async function enableMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('この接続ではマイクを使えない（HTTPSまたはlocalhostが必要）');
  localStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  net?.setLocalStream(localStream);
  updateMicBtn();
}
function updateMicBtn() {
  const b = $('#micBtn');
  const tr = localStream?.getAudioTracks()[0];
  b.textContent = !tr ? '🎤 マイクを有効化' : tr.enabled ? '🎤 マイクON' : '🔇 ミュート中';
  b.className = !tr ? '' : tr.enabled ? 'on' : 'off';
}

// ---------- 接続層のイベント ----------
function wireTransport(t) {
  t.on('peer-join', (id) => {
    const p = ensurePeer(id);
    p.joinedAt = now();
    log(`接続確立（${short(id)}）`);
    diag.event(`入室通知 ${short(id)}`);
    t.send('hello', { name: selfName }, id);
    sync.sendStateTo(id);
    renderMembers();
  });
  t.on('peer-leave', (id) => {
    const p = peers.get(id);
    if (!p) return;
    const sec = Math.round((now() - p.joinedAt) / 1000);
    if (p.audioEl) { p.audioEl.srcObject = null; p.audioEl.remove(); }
    peers.delete(id);
    log(`${p.name} が退室`);
    diag.event(`退室通知 ${short(id)}（${p.name}、接続${sec}秒後）`);
    renderMembers();
  });
  t.on('stream', (stream, id) => attachStream(id, stream));
  t.on('message', (type, data, id) => {
    if (type === 'hello') {
      const p = ensurePeer(id);
      p.name = cleanName(data?.name);
      if (!p.named) { p.named = true; log(`${p.name} が入室`); diag.event(`名前受信 ${short(id)} = ${p.name}`); }
      renderMembers();
    } else if (type === 'sync') {
      sync.receive(data, id);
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
        .then(() => diag.set('mic', 'ok'))
        .catch((err) => {
          diag.set('mic', 'ng', `${err.name || ''} ${err.message}（聞き専で続行）`);
          toast(`マイクを使えない: ${err.message}。聞き専で参加`, 6000);
        });
    } else if (!localStream) diag.set('mic', 'skip', '使わない設定');

    step = '部屋への参加';
    joinStatus('接続中…');
    diag.set('room', 'wait');
    net = runtime.net === 'peerjs'
      ? new PeerJsTransport()
      : new TrysteroTransport({ version: runtime.trysteroVersion, useDefaultRelays: runtime.useDefaultRelays });
    wireTransport(net);
    await withTimeout(net.join({ appId: CONFIG.appId, roomId, key: roomKey }), 40000, step);
    if (localStream) net.setLocalStream(localStream);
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
  renderMembers();
  updateMicBtn();
  log(`入室（${net.label}）。相手が見つかるまで数秒〜数十秒かかる場合あり`);
  setTimeout(() => diag.event(`30秒経過: 相手${peers.size}人`), 30000);
  window.addEventListener('beforeunload', () => net?.leave());
});

// ---------- 画面操作 ----------
$('#srcForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = $('#srcInput').value.trim();
  if (!Player.valid(v)) { toast('YouTube URL か http(s) の動画URLを入力'); return; }
  if (!net) return;
  await sync.loadSrc(v);
  log('動画を読み込み。再生操作は全員に反映');
});
$('#resumeBtn').addEventListener('click', () => sync.resume());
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
    try { await enableMic(); diag.set('mic', 'ok'); } catch (err) { toast(`マイクを使えない: ${err.message}`); }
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
  net.send('chat', { text });
  chatMsg(selfName, text);
  $('#chatInput').value = '';
});
$('#copyBtn').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(location.href); toast('招待URLをコピー'); }
  catch { window.prompt('このURLを共有', location.href); }
});
