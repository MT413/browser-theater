// 診断: index.html 内の診断パネル（window.BTDiag）への報告と、WebRTCの監視
export const diag = window.BTDiag || { set() {}, error() {}, event() {} };

// ---- WebRTC 監視 ----
// ブラウザ標準の RTCPeerConnection を包み、接続の試行・状態・経路候補・データチャネルを記録する
// 経路候補: host=端末自身のアドレス / srflx=STUNで判明した外向きアドレス / relay=TURN経由
export const rtcStats = {
  created: 0, connected: 0, failed: 0, disconnected: 0,
  dtlsOk: 0, dtlsFail: 0, dcOpen: 0, dcMsg: 0,
  cand: { host: 0, srflx: 0, relay: 0, prflx: 0 },
};
let peerCount = () => 0;

export function rtcSummary() {
  const s = rtcStats, c = s.cand;
  return `試行${s.created} / ICE確立${s.connected} / 失敗${s.failed} / 切断${s.disconnected}`
    + `・DTLS確立${s.dtlsOk}/失敗${s.dtlsFail}・データチャネル開通${s.dcOpen}・受信${s.dcMsg}件`
    + `・経路候補 host${c.host} srflx${c.srflx} relay${c.relay}`;
}

export function updateRtcDiag() {
  const s = rtcStats;
  const state = s.connected ? 'ok' : s.failed ? 'ng' : s.created ? 'wait' : 'skip';
  let hint = '';
  if (peerCount()) hint = '';
  else if (!s.created) hint = '（まだ試行なし）';
  else if (s.connected && !s.dcOpen) hint = '（経路は確立したがデータチャネルが開いていない）';
  else if (s.dcOpen && !s.dcMsg) hint = '（データチャネルは開いたがデータが届いていない）';
  else if (s.dcMsg) hint = '（データは届いているが入室処理が完了していない）';
  else if (s.failed) hint = '（P2P失敗＝TURNが必要な可能性）';
  else if (!c().srflx && !c().relay && c().host) hint = '（外向きアドレスが取れていない＝STUNに届かない可能性）';
  diag.set('webrtc', state, rtcSummary() + hint);
  function c() { return s.cand; }
}

export function installRtcMonitor(getPeerCount) {
  peerCount = getPeerCount;
  const Native = window.RTCPeerConnection;
  if (!Native) { diag.set('webrtc', 'ng', 'RTCPeerConnection がない'); return; }
  if (Native.__btWrapped) return;

  const watchChannel = (n, ch, side) => {
    let first = true;
    ch.addEventListener('open', () => {
      rtcStats.dcOpen++;
      diag.event(`WebRTC#${n} データチャネル開通（${side} "${ch.label}"）`);
      updateRtcDiag();
    });
    ch.addEventListener('close', () => diag.event(`WebRTC#${n} データチャネル閉鎖（"${ch.label}"）`));
    ch.addEventListener('error', (e) => diag.event(`WebRTC#${n} データチャネルエラー: ${e?.error?.message || e?.type}`));
    ch.addEventListener('message', () => {
      rtcStats.dcMsg++;
      if (first) { first = false; diag.event(`WebRTC#${n} 初回データ受信（"${ch.label}"）`); }
    });
  };

  class MonitoredPC extends Native {
    constructor(...args) {
      super(...args);
      const n = ++rtcStats.created;
      this.__btN = n;
      let lastIce = '', lastConn = '';
      this.addEventListener('datachannel', (e) => watchChannel(n, e.channel, '相手から'));
      this.addEventListener('icecandidate', (e) => {
        const cand = e.candidate;
        if (cand) {
          const t = cand.type || (String(cand.candidate).match(/ typ (\w+)/) || [])[1];
          if (t) rtcStats.cand[t] = (rtcStats.cand[t] || 0) + 1;
        }
        updateRtcDiag();
      });
      this.addEventListener('iceconnectionstatechange', () => {
        const st = this.iceConnectionState;
        if (st === lastIce) return;
        lastIce = st;
        if (st === 'connected' || st === 'completed') rtcStats.connected++;
        if (st === 'failed') rtcStats.failed++;
        if (st === 'disconnected') rtcStats.disconnected++;
        if (['checking', 'connected', 'failed', 'disconnected'].includes(st)) diag.event(`WebRTC#${n} ICE: ${st}`);
        updateRtcDiag();
      });
      this.addEventListener('connectionstatechange', () => {
        const st = this.connectionState;
        if (st === lastConn) return;
        lastConn = st;
        if (st === 'connected') rtcStats.dtlsOk++;
        if (st === 'failed') rtcStats.dtlsFail++;
        if (['connected', 'failed'].includes(st)) diag.event(`WebRTC#${n} 接続状態(DTLS含む): ${st}`);
        updateRtcDiag();
      });
      updateRtcDiag();
    }
    createDataChannel(...args) {
      const ch = super.createDataChannel(...args);
      watchChannel(this.__btN, ch, '自分から');
      return ch;
    }
  }
  MonitoredPC.__btWrapped = true;
  window.RTCPeerConnection = MonitoredPC;
}
