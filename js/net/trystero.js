// 接続層: Trystero（WebRTC P2P。接続の仲介は公開Nostrリレー）
// 共通インターフェース:
//   join({appId, roomId, key}) / send(type, data, target?) / setLocalStream(stream) / ping(id) / leave()
//   イベント: 'peer-join'(id) 'peer-leave'(id) 'message'(type, data, id) 'stream'(stream, id)
import { Emitter, now, withTimeout } from '../util.js?v=11';
import { diag } from '../diag.js?v=11';
import { CONFIG } from '../config.js?v=11';

// 0.27系: 登録は action.onMessage(fn) / room.onPeerJoin(fn) の「関数呼び出し」（代入はエラー）
// 0.21系: makeAction が配列 [send, receive, progress] を返す
function subscribe(obj, key, cb) {
  if (typeof obj[key] === 'function') obj[key](cb);
  else obj[key] = cb;
}

export class TrysteroTransport extends Emitter {
  constructor({ version, useDefaultRelays }) {
    super();
    this.version = version;
    this.useDefaultRelays = useDefaultRelays;
    this.selfId = '';
    this.localStream = null;
    this.legacy = false;
    this.label = `Trystero ${version}`;
  }

  async join({ appId, roomId, key }) {
    const url = CONFIG.trystero.urlFor(this.version);
    diag.set('lib', 'wait', url);
    const T = await withTimeout(import(url), 20000, 'ライブラリの読み込み');
    if (typeof T.joinRoom !== 'function') throw new Error('joinRoom が見つからない（ライブラリのバージョン違いの可能性）');
    diag.set('lib', 'ok', url);
    this.T = T;

    const config = { appId };
    if (key) config.password = key;
    if (CONFIG.trystero.turn.length) config.turnConfig = CONFIG.trystero.turn;
    // リレー指定のキー名は版で異なる（0.21系: relayUrls / 0.27系: relayConfig.urls）
    if (!this.useDefaultRelays) {
      if (this.version.startsWith('0.21')) config.relayUrls = CONFIG.trystero.relays;
      else config.relayConfig = { urls: CONFIG.trystero.relays };
    }
    diag.event(`リレー: ${this.useDefaultRelays ? 'ライブラリ標準' : `指定${CONFIG.trystero.relays.length}件`}`);

    // 0.27系は joinRoom の引数が2つのみ。エラーは room.onError(fn) で受け取る
    const room = T.joinRoom(config, roomId);
    this.room = room;
    this.selfId = T.selfId;
    if (typeof room.onError === 'function') {
      room.onError((err) => {
        const code = err?.code || 'unknown';
        diag.error(`room.onError ${code}: ${err?.message || ''}`);
        diag.event(`エラー ${code}`);
      });
    }

    // メッセージは1つのアクション 'msg' に {t, d} で載せる
    const a = room.makeAction('msg');
    if (Array.isArray(a)) {
      this.legacy = true;
      const [send, get] = a;
      this._send = (data, target) => send(data, target ?? null);
      get((m, id) => this._onMsg(m, id));
    } else {
      this._send = (data, target) => a.send(data, target ? { target } : undefined);
      subscribe(a, 'onMessage', (m, info) => this._onMsg(m, typeof info === 'string' ? info : info?.peerId));
    }

    subscribe(room, 'onPeerJoin', (id) => {
      if (this.localStream) this._addStream(this.localStream, id);
      this.emit('peer-join', id);
    });
    subscribe(room, 'onPeerLeave', (id) => this.emit('peer-leave', id));
    subscribe(room, 'onPeerStream', (stream, id) => this.emit('stream', stream, id));

    this._watchRelays();
  }

  _onMsg(m, id) {
    if (!m || typeof m.t !== 'string') return;
    this.emit('message', m.t, m.d, id);
  }

  send(type, data, target) { this._send({ t: type, d: data }, target); }

  _addStream(stream, target) {
    if (this.legacy) this.room.addStream(stream, target ?? null);
    else this.room.addStream(stream, target ? { target } : undefined);
  }
  setLocalStream(stream) { this.localStream = stream; this._addStream(stream); }

  ping(id) { return this.room?.ping ? this.room.ping(id) : Promise.resolve(0); }
  leave() { try { this.room?.leave?.(); } catch { /* 無視 */ } }

  // ---- リレーの監視（Nostrの応答 OK/NOTICE/CLOSED/AUTH を集計） ----
  _watchRelays() {
    const T = this.T;
    if (typeof T.getRelaySockets !== 'function') { diag.set('signal', 'skip', '確認手段なし'); return; }
    const st = { sentEvent: 0, sentReq: 0, recvEvent: 0, okTrue: 0, okFalse: 0, notice: 0, closed: 0, auth: 0 };
    const reasons = new Set();
    const hook = (url, ws) => {
      if (!ws || ws.__btHooked) return;
      ws.__btHooked = true;
      const host = String(url).replace(/^wss?:\/\//, '');
      const orig = ws.send.bind(ws);
      ws.send = (data) => {
        const t = typeof data === 'string' ? data.slice(0, 10) : '';
        if (t.startsWith('["EVENT"')) st.sentEvent++;
        else if (t.startsWith('["REQ"')) st.sentReq++;
        return orig(data);
      };
      ws.addEventListener('message', (e) => {
        if (typeof e.data !== 'string') return;
        if (e.data.slice(0, 10).startsWith('["EVENT"')) { st.recvEvent++; return; }
        let m; try { m = JSON.parse(e.data); } catch { return; }
        const note = (k, msg) => {
          const key = `${host} ${k}: ${String(msg ?? '').slice(0, 120)}`;
          if (!reasons.has(key)) { reasons.add(key); diag.error(`リレー ${key}`); }
        };
        if (m[0] === 'OK') { if (m[2]) st.okTrue++; else { st.okFalse++; note('拒否', m[3]); } }
        else if (m[0] === 'NOTICE') { st.notice++; note('NOTICE', m[1]); }
        else if (m[0] === 'CLOSED') { st.closed++; note('CLOSED', m[2]); }
        else if (m[0] === 'AUTH') { st.auth++; note('認証要求', ''); }
      });
      ws.addEventListener('close', () => diag.event(`リレー切断 ${host}`));
    };
    const check = () => {
      try {
        const socks = Object.entries(T.getRelaySockets() || {});
        socks.forEach(([u, ws]) => hook(u, ws));
        const open = socks.filter(([, ws]) => ws?.readyState === 1).length;
        const ok = open > 0 && st.okTrue > 0;
        diag.set('signal', !socks.length || !open ? 'ng' : ok ? 'ok' : 'wait',
          `リレー${open}/${socks.length}接続・送信${st.sentEvent}（受理${st.okTrue}/拒否${st.okFalse}）`
          + `・受信${st.recvEvent}・NOTICE${st.notice}・CLOSED${st.closed}` + (st.auth ? `・認証要求${st.auth}` : ''));
      } catch (err) { diag.set('signal', 'skip', `確認失敗: ${err.message}`); }
    };
    check();
    this._relayTimer = setInterval(check, 2000);
  }
}
