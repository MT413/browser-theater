// 接続層: PeerJS（WebRTC P2P。接続の仲介は PeerJS Cloud）
// インターフェース:
//   join({appId, roomId, key}) / send(type, data, target?) / setLocalStream(stream) / replaceAudioTrack(track) / ping(id) / leave()
//   イベント: 'peer-join'(id) 'peer-leave'(id) 'message'(type, data, id) 'stream'(stream, id)
//
// 部屋の仕組み
//  - 部屋ごとに決まる「窓口ID」= hash(appId|roomId|key) を、最初に入った人が PeerJS Cloud に登録
//  - 後から来た人は窓口から名簿を受け取り、各参加者と直接つながる（メッシュ）
//  - 窓口の人が抜けたら、残った人が窓口IDを取り直す。接続の発信は「IDが小さい側」からのみ
//
// 中間者対策（相互検証）
//  - 仲介サーバ（PeerJS Cloud）は接続情報を差し替えて通信の間に入ることが理論上できる（RFC 8827）
//  - 対策: 接続後、双方が見ている暗号鍵の指紋（DTLS fingerprint）の組を、部屋のキーから作ったHMACで署名して交換
//    部屋のキーはURLの#以降にしかなく、仲介サーバには渡らないため、差し替えがあれば必ず不一致になる
//  - データ接続・音声接続の両方を検証し、不一致・応答なしは切断。検証が済むまで入室扱いにしない
//  - 窓口（名簿）も相互に検証: 窓口は参加者がキーを知っていることを、参加者は窓口がキーを知っていることを
//    ランダムな問い（nonce）へのHMACで確認してから名簿をやり取りする
//
// 配信の改ざん対策
//  - PeerJS本体は SRI（integrity属性）付きの <script> で読み込み、指紋が違えばブラウザが読み込みを拒否する
import { Emitter, now, short, withTimeout, sha256hex } from '../util.js?v=16';
import { diag } from '../diag.js?v=16';
import { CONFIG } from '../config.js?v=16';

const HB_INTERVAL = 3000;      // 心拍の送信間隔
const HB_TIMEOUT = 12000;      // これだけ応答がなければ切断とみなす
const OPEN_TIMEOUT = 15000;    // 接続確立の待ち時間
const VERIFY_TIMEOUT = 10000;  // 相互検証の待ち時間

const off = (em, ev, fn) => (em.off || em.removeListener).call(em, ev, fn);
const enc = new TextEncoder();
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const randHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

// PeerJS 単体版を SRI 付きで読み込む（window.peerjs.Peer を返す）
function loadPeerJs(url, integrity) {
  if (!integrity) return Promise.reject(new Error('SRIの指紋（integrity）が未設定'));
  if (window.peerjs?.Peer) return Promise.resolve(window.peerjs.Peer);
  return new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = url;
    sc.integrity = integrity;
    sc.crossOrigin = 'anonymous';
    sc.referrerPolicy = 'no-referrer';
    sc.onload = () => (window.peerjs?.Peer ? resolve(window.peerjs.Peer) : reject(new Error('Peer が見つからない')));
    sc.onerror = () => reject(new Error('読み込み失敗（ネットワーク障害、または指紋の不一致＝改ざんの可能性）'));
    document.head.appendChild(sc);
  });
}

// SDP から DTLS 指紋（例: "sha-256 AB:CD:..."）を取り出す
export function fingerprintOf(sdp) {
  const m = String(sdp || '').match(/a=fingerprint:\s*(\S+)\s+([0-9A-Fa-f:]+)/);
  return m ? `${m[1].toLowerCase()} ${m[2].toUpperCase()}` : null;
}
// 自分側と相手側の指紋の組（並べ替えて、両者で同じ文字列になるようにする）
export function fingerprintPair(pc) {
  const l = fingerprintOf(pc?.localDescription?.sdp);
  const r = fingerprintOf(pc?.remoteDescription?.sdp);
  return l && r ? [l, r].sort().join('|') : null;
}

export class PeerJsTransport extends Emitter {
  constructor() {
    super();
    this.label = 'PeerJS 1.5.5';
    this.selfId = '';
    this.localStream = null;
    this.conns = new Map();         // peerId -> { conn, lastSeen }（検証済みのみ）
    this.known = new Set();         // 窓口から知らされた参加者
    this.pending = new Set();       // 発信中
    this.outCalls = new Map();      // peerId -> 自分からの音声発信
    this.mediaPending = new Map();  // cid -> 受信中の音声（検証待ち）
    this.mediaMacs = new Map();     // cid -> 先に届いた音声の検証値
    this.pings = new Map();
    this.vstats = { ok: 0, ng: 0, mediaOk: 0, mediaNg: 0, dirOk: 0, dirNg: 0 };
    this.dir = { role: 'none', peer: null, members: new Map(), conn: null };
    this.closed = false;
  }

  _options() {
    const o = { debug: 1 };
    if (CONFIG.peerjs.server) Object.assign(o, CONFIG.peerjs.server);
    if (this.iceServers) o.config = { iceServers: this.iceServers };
    return o;
  }

  // ICEサーバ（STUN/TURN）の決定: 設定URLから取得 > 固定設定 > PeerJS標準（STUN＋PeerJSの共用TURN）
  async _resolveIceServers() {
    const p = CONFIG.peerjs;
    if (p.turnCredentialsUrl) {
      try {
        const res = await withTimeout(fetch(p.turnCredentialsUrl), 8000, 'TURN認証情報の取得');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const list = await res.json();
        if (!Array.isArray(list) || !list.length) throw new Error('形式が不正');
        diag.event(`TURN: 設定URLから${list.length}件取得`);
        return [{ urls: 'stun:stun.l.google.com:19302' }, ...list];
      } catch (err) {
        diag.error(`TURN認証情報の取得失敗（PeerJS標準で続行）: ${err.message}`);
      }
    }
    if (p.iceServers) { diag.event('TURN: 固定設定を使用'); return p.iceServers; }
    diag.event('TURN: PeerJS標準（共用）を使用');
    return null;
  }

  // シグナリングサーバに Peer を登録（id省略時はサーバが採番）
  _openPeer(id) {
    return new Promise((resolve, reject) => {
      const p = id ? new this.Peer(id, this._options()) : new this.Peer(this._options());
      const done = () => { clearTimeout(t); off(p, 'open', onOpen); off(p, 'error', onErr); };
      const onOpen = () => { done(); resolve(p); };
      const onErr = (err) => { done(); try { p.destroy(); } catch { /* 無視 */ } reject(err); };
      const t = setTimeout(() => onErr(Object.assign(new Error('シグナリングサーバへの接続がタイムアウト'), { type: 'timeout' })), OPEN_TIMEOUT);
      p.on('open', onOpen);
      p.on('error', onErr);
    });
  }

  async join({ appId, roomId, key }) {
    if (!key) throw new Error('部屋のキーがない（招待URLの #key= を確認）');
    const { url, integrity } = CONFIG.peerjs;
    diag.set('lib', 'wait', url);
    this.Peer = await withTimeout(loadPeerJs(url, integrity), 20000, 'ライブラリの読み込み');
    diag.set('lib', 'ok', `${url}（SRIで照合済み）`);

    // 窓口IDと検証用の鍵（どちらも部屋のキーを含めて作る。キー自体は外部へ送らない）
    this.dirId = 'bt-' + (await sha256hex(`dir|${appId}|${roomId}|${key}`)).slice(0, 40);
    const raw = await crypto.subtle.digest('SHA-256', enc.encode(`verify|${appId}|${roomId}|${key}`));
    this.macKey = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    diag.set('verify', 'wait', '相手の接続待ち');

    this.iceServers = await this._resolveIceServers();
    diag.set('signal', 'wait', 'PeerJS Cloud へ接続中');
    this.peer = await this._openPeer();
    this.selfId = this.peer.id;
    diag.event(`シグナリングサーバ接続（自分 ${short(this.selfId)}）`);

    this.peer.on('connection', (conn) => this._onIncoming(conn));
    this.peer.on('call', (call) => this._onCall(call));
    this.peer.on('error', (err) => this._onPeerError(err));
    this.peer.on('open', () => { diag.event('シグナリングサーバ再接続'); this._updateSignalDiag(); });
    this.peer.on('disconnected', () => {
      diag.event('シグナリングサーバから切断（既存の接続は維持）→ 再接続');
      this._updateSignalDiag();
      setTimeout(() => { if (!this.closed && this.peer.disconnected && !this.peer.destroyed) this.peer.reconnect(); }, 2000);
    });

    this.timers = [
      setInterval(() => this._heartbeat(), HB_INTERVAL),
      setInterval(() => this._retryDial(), 5000),
    ];
    await this._ensureDirectory();
  }

  async _mac(text) { return hex(await crypto.subtle.sign('HMAC', this.macKey, enc.encode(text))); }

  // ---------- 窓口（名簿） ----------
  async _ensureDirectory() {
    if (this.closed || this._ensuring) return;
    this._ensuring = true;
    try {
      const dp = await this._openPeer(this.dirId);
      this._becomeDirectory(dp);
    } catch (err) {
      if (err?.type === 'unavailable-id') this._registerWithDirectory(); // 既に窓口がいる
      else { diag.error(`窓口IDの取得失敗: ${err?.type || ''} ${err?.message || err}`); this._scheduleEnsure(3000); }
    } finally {
      this._ensuring = false;
      this._updateSignalDiag();
    }
  }

  _scheduleEnsure(base = 1000) {
    if (this.closed || this._ensureTimer) return;
    this._ensureTimer = setTimeout(() => { this._ensureTimer = null; this._ensureDirectory(); }, base + Math.random() * 2000);
  }

  _becomeDirectory(dp) {
    this.dir = { role: 'host', peer: dp, members: new Map(), conn: null };
    diag.event('部屋の窓口になった');
    dp.on('connection', (conn) => {
      const nonce = randHex(16);
      let authed = false;
      conn.on('open', () => { conn.__lastSeen = now(); conn.send({ t: 'challenge', d: nonce }); });
      const authTimer = setTimeout(() => {
        if (!authed) { diag.event(`窓口: 検証の応答がない接続を切断 ${short(conn.peer)}`); try { conn.close(); } catch { /* 無視 */ } }
      }, VERIFY_TIMEOUT);
      conn.on('data', async (m) => {
        conn.__lastSeen = now();
        if (authed || m?.t !== 'auth') return;
        const id = conn.peer;
        const expect = await this._mac(`dir-auth|${this.dirId}|${nonce}|${id}`);
        if (String(m.d?.mac || '') !== expect) {
          clearTimeout(authTimer);
          this.vstats.dirNg++;
          diag.error(`⚠ 窓口: キーを証明できない接続を拒否 ${short(id)}`);
          try { conn.close(); } catch { /* 無視 */ }
          this._updateVerifyDiag();
          return;
        }
        authed = true;
        clearTimeout(authTimer);
        this.vstats.dirOk++;
        const proof = await this._mac(`dir-host|${this.dirId}|${String(m.d?.nonce || '')}|${id}`);
        conn.send({ t: 'roster', d: [this.selfId, ...this.dir.members.keys()].filter((x) => x !== id), proof });
        for (const [mid, c] of this.dir.members) if (mid !== id && c.open) c.send({ t: 'member', d: id });
        this.dir.members.set(id, conn);
        this._learn(id);
        this._updateSignalDiag();
        this._updateVerifyDiag();
      });
      const drop = () => {
        clearTimeout(authTimer);
        if (this.dir.members.get(conn.peer) === conn) { this.dir.members.delete(conn.peer); this._updateSignalDiag(); }
      };
      conn.on('close', drop);
      conn.on('error', drop);
    });
    dp.on('disconnected', () => setTimeout(() => { if (!this.closed && !dp.destroyed && dp.disconnected) dp.reconnect(); }, 1000));
    dp.on('error', (err) => diag.error(`窓口: ${err?.type || ''} ${err?.message || err}`));
    dp.on('close', () => {
      if (this.dir.peer !== dp || this.closed) return;
      this.dir = { role: 'none', peer: null, members: new Map(), conn: null };
      diag.event('窓口の登録が失われた → 取り直し');
      this._scheduleEnsure(500);
    });
  }

  _registerWithDirectory() {
    const conn = this.peer.connect(this.dirId, { label: 'dir', serialization: 'json', reliable: true });
    this.dir = { role: 'member', peer: null, members: new Map(), conn };
    const myNonce = randHex(16);
    const t = setTimeout(() => { if (!conn.__authed) { diag.event('窓口への接続・検証がタイムアウト'); this._lostDirectory(conn); } }, OPEN_TIMEOUT);
    conn.on('open', () => { conn.__lastSeen = now(); this._updateSignalDiag(); });
    conn.on('data', async (m) => {
      conn.__lastSeen = now();
      if (m?.t === 'challenge') {
        const mac = await this._mac(`dir-auth|${this.dirId}|${String(m.d || '')}|${this.selfId}`);
        conn.send({ t: 'auth', d: { mac, nonce: myNonce } });
      } else if (m?.t === 'roster' && Array.isArray(m.d)) {
        const expect = await this._mac(`dir-host|${this.dirId}|${myNonce}|${this.selfId}`);
        if (m.proof !== expect) {
          this.vstats.dirNg++;
          diag.error('⚠ 窓口がキーを証明できない（偽の窓口の可能性）→ 切断');
          this._updateVerifyDiag();
          this._lostDirectory(conn);
          return;
        }
        clearTimeout(t);
        conn.__authed = true;
        this.vstats.dirOk++;
        diag.event('窓口に登録（相互検証OK）');
        m.d.forEach((id) => this._learn(String(id)));
        this._updateSignalDiag();
        this._updateVerifyDiag();
      } else if (m?.t === 'member' && conn.__authed) {
        this._learn(String(m.d));
      }
    });
    conn.on('close', () => { clearTimeout(t); this._lostDirectory(conn); });
    conn.on('error', () => { clearTimeout(t); this._lostDirectory(conn); });
  }

  _lostDirectory(conn) {
    if (this.closed || !conn || this.dir.conn !== conn) return;
    try { conn.close(); } catch { /* 無視 */ }
    this.dir = { role: 'none', peer: null, members: new Map(), conn: null };
    diag.event('窓口との接続が切れた → 引き継ぎを試行');
    this._updateSignalDiag();
    this._scheduleEnsure(500);
  }

  // ---------- 参加者同士の接続（メッシュ） ----------
  _learn(id) {
    if (!id || id === this.selfId) return;
    this.known.add(id);
    if (this.selfId < id && !this.conns.has(id)) this._dial(id);
    this._updateSignalDiag();
  }

  _retryDial() {
    for (const id of this.known) if (this.selfId < id && !this.conns.has(id)) this._dial(id);
  }

  _dial(id) {
    if (this.closed || this.pending.has(id) || this.peer?.disconnected) return;
    this.pending.add(id);
    const conn = this.peer.connect(id, { label: 'mesh', serialization: 'json', reliable: true });
    this._listen(conn);
    const t = setTimeout(() => {
      this.pending.delete(id);
      if (!conn.open) { diag.event(`接続タイムアウト ${short(id)}`); try { conn.close(); } catch { /* 無視 */ } }
    }, OPEN_TIMEOUT);
    conn.on('open', () => { clearTimeout(t); this.pending.delete(id); this._startVerify(conn); });
    conn.on('error', () => { clearTimeout(t); this.pending.delete(id); });
  }

  _onIncoming(conn) {
    if (conn.label !== 'mesh') { conn.on('open', () => conn.close()); return; }
    this._listen(conn);
    conn.on('open', () => this._startVerify(conn));
  }

  // 受信処理は接続の作成直後に登録。検証が済む前のメッセージはためておく（検証メッセージだけは即処理）
  _listen(conn) {
    conn.__queue = [];
    conn.on('data', (m) => {
      if (m?.t === '_verify') { conn.__theirMac = String(m.d || ''); this._checkVerify(conn); return; }
      if (conn.__adopted) this._onData(conn.peer, conn, m);
      else if (conn.__queue.length < 200) conn.__queue.push(m);
    });
    conn.on('close', () => { clearTimeout(conn.__verifyTimer); });
  }

  // ---------- 相互検証（データ接続） ----------
  async _startVerify(conn) {
    const pair = fingerprintPair(conn.peerConnection);
    if (!pair) { this._failVerify(conn, '暗号鍵の指紋を取得できない'); return; }
    conn.__myMac = await this._mac(`data|${pair}`);
    conn.send({ t: '_verify', d: conn.__myMac });
    conn.__verifyTimer = setTimeout(() => { if (!conn.__adopted) this._failVerify(conn, '相手から検証の応答がない'); }, VERIFY_TIMEOUT);
    this._checkVerify(conn);
  }

  _checkVerify(conn) {
    if (!conn.__myMac || !conn.__theirMac || conn.__adopted || conn.__failed) return;
    clearTimeout(conn.__verifyTimer);
    if (conn.__theirMac === conn.__myMac) {
      this.vstats.ok++;
      diag.event(`相互検証OK ${short(conn.peer)}`);
      this._adopt(conn);
    } else {
      this._failVerify(conn, '検証値の不一致（中間者攻撃、または部屋のキー違いの可能性）');
    }
    this._updateVerifyDiag();
  }

  _failVerify(conn, why) {
    if (conn.__failed) return;
    conn.__failed = true;
    clearTimeout(conn.__verifyTimer);
    this.vstats.ng++;
    diag.error(`⚠ 相手の検証に失敗 ${short(conn.peer)}: ${why} → 接続を拒否`);
    try { conn.close(); } catch { /* 無視 */ }
    this._updateVerifyDiag();
  }

  _adopt(conn) {
    const id = conn.peer;
    const prev = this.conns.get(id);
    if (prev && prev.conn !== conn) { try { prev.conn.close(); } catch { /* 無視 */ } } // 重複時は新しい方を採用
    this.conns.set(id, { conn, lastSeen: now() });
    this.known.add(id);
    const gone = () => { if (this.conns.get(id)?.conn === conn) this._dropPeer(id, '切断'); };
    conn.on('close', gone);
    conn.on('error', gone);
    conn.__adopted = true;
    if (!prev) { diag.event(`相手と接続 ${short(id)}`); this.emit('peer-join', id); }
    for (const m of conn.__queue.splice(0)) this._onData(id, conn, m);
    if (this.localStream) this._call(id);
    this._updateSignalDiag();
  }

  _dropPeer(id, why) {
    const ent = this.conns.get(id);
    if (!ent) return;
    this.conns.delete(id);
    try { ent.conn.close(); } catch { /* 無視 */ }
    try { this.outCalls.get(id)?.close(); } catch { /* 無視 */ }
    this.outCalls.delete(id);
    diag.event(`相手と切断 ${short(id)}（${why}）`);
    this.emit('peer-leave', id);
    this._updateSignalDiag();
  }

  _onData(id, conn, m) {
    const ent = this.conns.get(id);
    if (ent && ent.conn === conn) ent.lastSeen = now();
    if (!m || typeof m.t !== 'string') return;
    if (m.t === '_hb') return;
    if (m.t === '_ping') { conn.send({ t: '_pong', d: m.d }); return; }
    if (m.t === '_pong') { const r = this.pings.get(m.d); if (r) r(now()); return; }
    if (m.t === '_vmedia') { this._onMediaMac(id, m.d); return; }
    if (m.t.startsWith('_')) return;
    this.emit('message', m.t, m.d, id);
  }

  _heartbeat() {
    const t = now();
    // 窓口との心拍（突然いなくなった場合に close が届かないことがあるため）
    if (this.dir.role === 'host') {
      for (const [id, c] of [...this.dir.members]) {
        if (t - (c.__lastSeen || 0) > HB_TIMEOUT) { this.dir.members.delete(id); try { c.close(); } catch { /* 無視 */ } continue; }
        if (c.open) c.send({ t: '_hb' });
      }
    } else if (this.dir.role === 'member' && this.dir.conn?.open) {
      const c = this.dir.conn;
      if (t - (c.__lastSeen || 0) > HB_TIMEOUT) { diag.event('窓口から応答なし'); this._lostDirectory(c); }
      else c.send({ t: '_hb' });
    }
    for (const [id, ent] of [...this.conns]) {
      if (t - ent.lastSeen > HB_TIMEOUT) { this._dropPeer(id, `${HB_TIMEOUT / 1000}秒応答なし`); continue; }
      if (ent.conn.open) ent.conn.send({ t: '_hb' });
    }
    this._updateSignalDiag();
  }

  _onPeerError(err) {
    const type = err?.type || '';
    const msg = String(err?.message || err);
    if (type === 'peer-unavailable') {
      const id = (msg.match(/peer\s+(\S+)/i) || [])[1];
      if (id === this.dirId) { diag.event('窓口が見つからない'); this._lostDirectory(this.dir.conn); }
      else if (id) { this.known.delete(id); this.pending.delete(id); diag.event(`相手が見つからない ${short(id)}`); }
      return;
    }
    diag.error(`PeerJS ${type}: ${msg}`);
    this._updateSignalDiag();
  }

  // ---------- 送受信 ----------
  send(type, data, target) {
    const ids = target ? [target] : [...this.conns.keys()];
    for (const id of ids) {
      const c = this.conns.get(id)?.conn;
      if (c?.open) c.send({ t: type, d: data });
    }
  }

  ping(id) {
    const c = this.conns.get(id)?.conn;
    if (!c?.open) return Promise.resolve(0);
    const n = Math.random().toString(36).slice(2);
    const t0 = now();
    const p = new Promise((r) => { this.pings.set(n, r); c.send({ t: '_ping', d: n }); });
    return withTimeout(p, 5000, 'ping').then((t1) => t1 - t0).finally(() => this.pings.delete(n));
  }

  // ---------- 音声（検証付き） ----------
  // 自分の声は自分から各相手へ片方向で発信し、相手からの発信は受信のみで応答する。
  // 発信側は音声接続の指紋の組をHMACで署名し、検証済みのデータ接続で送る。受信側は一致した場合のみ再生する。
  setLocalStream(stream) {
    this.localStream = stream;
    for (const id of this.conns.keys()) this._call(id);
  }
  // 送る音声だけを差し替える（接続は張り直さない。プッシュトゥトーク用）
  replaceAudioTrack(track) {
    if (this.localStream) {
      for (const t of this.localStream.getAudioTracks()) if (t !== track) this.localStream.removeTrack(t);
      if (!this.localStream.getAudioTracks().includes(track)) this.localStream.addTrack(track);
    }
    for (const [id, call] of this.outCalls) {
      const senders = call.peerConnection?.getSenders?.() || [];
      const sender = senders.find((x) => x.track?.kind === 'audio') || senders.find((x) => !x.track);
      if (!sender) { diag.event(`音声の差し替え先なし ${short(id)}`); continue; }
      sender.replaceTrack(track).catch((e) => diag.event(`音声の差し替え失敗 ${short(id)}: ${e?.message || e}`));
    }
  }

  _call(id) {
    try { this.outCalls.get(id)?.close(); } catch { /* 無視 */ }
    const cid = Math.random().toString(36).slice(2, 12);
    const call = this.peer.call(id, this.localStream, { metadata: { kind: 'voice', cid } });
    if (!call) return;
    this.outCalls.set(id, call);
    call.on('close', () => { if (this.outCalls.get(id) === call) this.outCalls.delete(id); });
    call.on('error', (e) => diag.event(`音声送信エラー ${short(id)}: ${e?.type || e}`));
    const started = now();
    const iv = setInterval(async () => {
      const pair = fingerprintPair(call.peerConnection);
      if (pair) {
        clearInterval(iv);
        this.send('_vmedia', { cid, mac: await this._mac(`media|${cid}|${pair}`) }, id);
      } else if (now() - started > OPEN_TIMEOUT || this.closed) {
        clearInterval(iv);
        diag.event(`音声接続の確立待ちがタイムアウト ${short(id)}`);
      }
    }, 300);
  }

  _onCall(call, tries = 0) {
    const from = call.peer;
    const cid = String(call.metadata?.cid || '');
    // 検証済みの相手からの発信のみ受ける（データ接続の検証が少し遅れる場合に備えて最大3秒待つ）
    if (!this.conns.get(from)?.conn.__adopted) {
      if (tries < 10) { setTimeout(() => this._onCall(call, tries + 1), 300); return; }
      diag.event(`未検証の相手からの音声を拒否 ${short(from)}`);
      try { call.close(); } catch { /* 無視 */ }
      return;
    }
    if (!cid) { try { call.close(); } catch { /* 無視 */ } return; }
    const ent = { call, from, stream: null, mac: this.mediaMacs.get(cid) || null, done: false };
    this.mediaMacs.delete(cid);
    this.mediaPending.set(cid, ent);
    call.answer(); // 受信のみ
    call.on('stream', (s) => { ent.stream = s; this._checkMedia(cid); });
    call.on('error', (e) => diag.event(`音声受信エラー ${short(from)}: ${e?.type || e}`));
    setTimeout(() => {
      if (ent.done) return;
      ent.done = true; this.mediaPending.delete(cid);
      this.vstats.mediaNg++;
      diag.error(`⚠ 音声接続の検証が完了しない ${short(from)} → 拒否`);
      try { call.close(); } catch { /* 無視 */ }
      this._updateVerifyDiag();
    }, OPEN_TIMEOUT);
  }

  _onMediaMac(from, d) {
    const cid = String(d?.cid || '');
    const mac = String(d?.mac || '');
    const ent = this.mediaPending.get(cid);
    if (!ent) { if (this.mediaMacs.size < 50) this.mediaMacs.set(cid, mac); return; }
    if (ent.from !== from) return;
    ent.mac = mac;
    this._checkMedia(cid);
  }

  async _checkMedia(cid, tries = 0) {
    const ent = this.mediaPending.get(cid);
    if (!ent || ent.done || !ent.stream || !ent.mac) return;
    const pair = fingerprintPair(ent.call.peerConnection);
    if (!pair) { if (tries < 20) setTimeout(() => this._checkMedia(cid, tries + 1), 300); return; }
    const mine = await this._mac(`media|${cid}|${pair}`);
    if (ent.done) return;
    ent.done = true;
    this.mediaPending.delete(cid);
    if (mine === ent.mac) {
      this.vstats.mediaOk++;
      diag.event(`音声の検証OK ${short(ent.from)}`);
      this.emit('stream', ent.stream, ent.from);
    } else {
      this.vstats.mediaNg++;
      diag.error(`⚠ 音声接続の検証値が不一致 ${short(ent.from)}（中間者攻撃の可能性）→ 拒否`);
      try { ent.call.close(); } catch { /* 無視 */ }
    }
    this._updateVerifyDiag();
  }

  // ---------- 診断・終了 ----------
  _updateVerifyDiag() {
    const v = this.vstats;
    const ng = v.ng || v.mediaNg || v.dirNg;
    const state = ng ? 'ng' : v.ok || v.dirOk ? 'ok' : 'wait';
    diag.set('verify', state, `窓口 OK${v.dirOk}/NG${v.dirNg}・データ接続 OK${v.ok}/NG${v.ng}・音声 OK${v.mediaOk}/NG${v.mediaNg}`
      + (ng ? '（NGは接続を拒否済み）' : ''));
  }

  _updateSignalDiag() {
    const p = this.peer;
    const server = !p ? '未接続' : p.destroyed ? '破棄' : p.disconnected ? '切断中' : '接続中';
    const role = this.dir.role === 'host' ? `自分が窓口（登録${this.dir.members.size}人）`
      : this.dir.role === 'member' ? (this.dir.conn?.__authed ? '窓口に登録済み' : '窓口へ接続・検証中')
        : '窓口を探索中';
    const state = server !== '接続中' ? 'ng' : this.dir.role === 'host' || this.dir.conn?.__authed ? 'ok' : 'wait';
    diag.set('signal', state, `PeerJS Cloud ${server}・${role}・既知の参加者${this.known.size}・接続中${this.conns.size}`);
  }

  leave() {
    this.closed = true;
    (this.timers || []).forEach(clearInterval);
    clearTimeout(this._ensureTimer);
    for (const { conn } of this.conns.values()) { try { conn.close(); } catch { /* 無視 */ } }
    try { this.dir.peer?.destroy(); } catch { /* 無視 */ }
    try { this.peer?.destroy(); } catch { /* 無視 */ }
  }
}
