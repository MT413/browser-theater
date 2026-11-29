// 接続層: PeerJS（WebRTC P2P。接続の仲介は PeerJS Cloud、TURNはPeerJS標準設定を使用）
// 共通インターフェース:
//   join({appId, roomId, key}) / send(type, data, target?) / setLocalStream(stream) / ping(id) / leave()
//   イベント: 'peer-join'(id) 'peer-leave'(id) 'message'(type, data, id) 'stream'(stream, id)
//
// 部屋の仕組み（サーバなしで「部屋」を作るための工夫）
//  - 部屋ごとに決まった「窓口ID」= hash(appId|roomId|key) を、最初に入った人が PeerJS Cloud に登録
//  - 後から来た人は窓口に接続して名簿を受け取り、各参加者と直接つながる（メッシュ）
//  - 窓口の人が抜けたら、残った人が窓口IDを取り直す（早い者勝ち。サーバが重複登録を拒否）
//  - 二重接続を避けるため、接続の発信は「IDが小さい側」からのみ行う
import { Emitter, now, short, withTimeout, sha256hex } from '../util.js?v=10';
import { diag } from '../diag.js?v=10';
import { CONFIG } from '../config.js?v=10';

const HB_INTERVAL = 3000;   // 心拍の送信間隔
const HB_TIMEOUT = 12000;   // これだけ応答がなければ切断とみなす
const OPEN_TIMEOUT = 15000; // 接続確立の待ち時間

const off = (em, ev, fn) => (em.off || em.removeListener).call(em, ev, fn);

export class PeerJsTransport extends Emitter {
  constructor() {
    super();
    this.label = 'PeerJS 1.5.5';
    this.selfId = '';
    this.localStream = null;
    this.conns = new Map();    // peerId -> { conn, lastSeen }
    this.known = new Set();    // 窓口から知らされた参加者
    this.pending = new Set();  // 発信中
    this.outCalls = new Map(); // peerId -> 自分からの音声発信
    this.pings = new Map();
    this.dir = { role: 'none', peer: null, members: new Map(), conn: null };
    this.closed = false;
  }

  _options() {
    const o = { debug: 1 };
    if (CONFIG.peerjs.server) Object.assign(o, CONFIG.peerjs.server);
    if (CONFIG.peerjs.iceServers) o.config = { iceServers: CONFIG.peerjs.iceServers };
    return o;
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
    const url = CONFIG.peerjs.url;
    diag.set('lib', 'wait', url);
    const mod = await withTimeout(import(url), 20000, 'ライブラリの読み込み');
    this.Peer = mod.Peer || mod.default?.Peer || mod.default;
    if (typeof this.Peer !== 'function') throw new Error('Peer が見つからない（ライブラリの形式違いの可能性）');
    diag.set('lib', 'ok', url);

    this.dirId = 'bt-' + (await sha256hex(`${appId}|${roomId}|${key || ''}`)).slice(0, 40);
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
      conn.on('open', () => {
        const id = conn.peer;
        conn.send({ t: 'roster', d: [this.selfId, ...this.dir.members.keys()].filter((x) => x !== id) });
        for (const [mid, c] of this.dir.members) if (mid !== id && c.open) c.send({ t: 'member', d: id });
        this.dir.members.set(id, conn);
        conn.__lastSeen = now();
        this._learn(id);
        this._updateSignalDiag();
      });
      const drop = () => {
        if (this.dir.members.get(conn.peer) === conn) { this.dir.members.delete(conn.peer); this._updateSignalDiag(); }
      };
      conn.on('data', () => { conn.__lastSeen = now(); });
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
    const t = setTimeout(() => { if (!conn.open) { diag.event('窓口への接続がタイムアウト'); this._lostDirectory(conn); } }, OPEN_TIMEOUT);
    conn.on('open', () => { clearTimeout(t); conn.__lastSeen = now(); diag.event('窓口に登録'); this._updateSignalDiag(); });
    conn.on('data', (m) => {
      conn.__lastSeen = now();
      if (m?.t === 'roster' && Array.isArray(m.d)) m.d.forEach((id) => this._learn(String(id)));
      else if (m?.t === 'member') this._learn(String(m.d));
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
    conn.on('open', () => { clearTimeout(t); this.pending.delete(id); this._adopt(conn); });
    conn.on('error', () => { clearTimeout(t); this.pending.delete(id); });
  }

  _onIncoming(conn) {
    if (conn.label !== 'mesh') { conn.on('open', () => conn.close()); return; }
    this._listen(conn);
    conn.on('open', () => this._adopt(conn));
  }

  // 受信処理は接続の作成直後に登録する。入室処理（_adopt）より先に届いたメッセージはためておく
  _listen(conn) {
    conn.__queue = [];
    conn.on('data', (m) => {
      if (conn.__adopted) this._onData(conn.peer, conn, m);
      else conn.__queue.push(m);
    });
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
    if (!prev) { diag.event(`相手と接続 ${short(id)}`); this.emit('peer-join', id); }
    conn.__adopted = true;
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

  // ---------- 音声 ----------
  // 自分の声は自分から各相手へ片方向で発信し、相手からの発信は受信のみで応答する
  setLocalStream(stream) {
    this.localStream = stream;
    for (const id of this.conns.keys()) this._call(id);
  }

  _call(id) {
    try { this.outCalls.get(id)?.close(); } catch { /* 無視 */ }
    const call = this.peer.call(id, this.localStream, { metadata: { kind: 'voice' } });
    if (!call) return;
    this.outCalls.set(id, call);
    call.on('close', () => { if (this.outCalls.get(id) === call) this.outCalls.delete(id); });
    call.on('error', (e) => diag.event(`音声送信エラー ${short(id)}: ${e?.type || e}`));
  }

  _onCall(call) {
    call.answer(); // 受信のみ
    call.on('stream', (stream) => this.emit('stream', stream, call.peer));
    call.on('error', (e) => diag.event(`音声受信エラー ${short(call.peer)}: ${e?.type || e}`));
  }

  // ---------- 診断・終了 ----------
  _updateSignalDiag() {
    const p = this.peer;
    const server = !p ? '未接続' : p.destroyed ? '破棄' : p.disconnected ? '切断中' : '接続中';
    const role = this.dir.role === 'host' ? `自分が窓口（登録${this.dir.members.size}人）`
      : this.dir.role === 'member' ? (this.dir.conn?.open ? '窓口に登録済み' : '窓口へ接続中')
        : '窓口を探索中';
    const state = server !== '接続中' ? 'ng' : this.dir.role === 'host' || this.dir.conn?.open ? 'ok' : 'wait';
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
