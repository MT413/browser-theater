// プッシュトゥトーク（スマホ向け）: ボタンを押している間だけマイクを取得して送る
//
// 目的: iPhone はマイク取得中、iOS の音声処理で動画の音量が下がり出力がモノラルになる。
//       押している間だけマイクを持つことで、劣化を「話している間」だけに限る。
// 仕組み:
//  - 入室時に一度だけマイクの許可を取り、すぐ手放す（押した瞬間に許可ダイアログが出ないように）
//  - 相手への音声接続は入室時から「無音の音声」で張っておき、押したらマイクの音に差し替える
//    （押すたびに接続を張り直さないので速い）
//  - 離した後 GRACE_MS はマイクを保持（続けて押したときに速くするため）。過ぎたら手放す
//  - 手放した後は iOS の音声状態を通常の再生向けに戻す（navigator.audioSession。対応端末のみ）
export const GRACE_MS = 1500;
const MIC = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

// スマホ（指で操作する小さい画面）か。?ptt=1 で強制（試験・PCでの確認用）
export function isPhone() {
  const q = new URLSearchParams(location.search).get('ptt');
  if (q === '1') return true;
  if (q === '0') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches;
  return !!coarse && Math.min(screen.width, screen.height) < 600;
}

function setSession(type) { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch { /* 非対応 */ } }
// マイクを手放した後、iOS を通常の再生状態に戻す（報告されている対処: playback → auto）
function resetSession() { setSession('playback'); setSession('auto'); }

export class PushToTalk {
  /**
   * @param {object} o
   * @param {AudioContext} o.ctx  無音の音声を作るための AudioContext
   * @param {(track: MediaStreamTrack) => void} o.replaceTrack  相手へ送る音声を差し替える
   * @param {(state: string) => void} [o.onState]  'idle' | 'starting' | 'talking' | 'error'
   * @param {(text: string) => void} [o.trace]
   */
  constructor(o) {
    Object.assign(this, o);
    this.onState ||= () => {};
    this.trace ||= () => {};
    this.silent = this.ctx.createMediaStreamDestination().stream.getAudioTracks()[0]; // 何もつながない＝無音
    this.mic = null;
    this.pressed = false;
    this.state = 'idle';
    this.graceTimer = null;
    this.acquiring = null;
  }

  // 入室時: マイクの許可だけ取ってすぐ手放す
  async prime() {
    setSession('play-and-record');
    const s = await navigator.mediaDevices.getUserMedia({ audio: MIC });
    s.getTracks().forEach((t) => t.stop());
    resetSession();
  }

  // 相手へ最初に送る音声（無音）
  initialStream() { return new MediaStream([this.silent]); }

  async press() {
    if (this.pressed) return;
    this.pressed = true;
    clearTimeout(this.graceTimer); this.graceTimer = null;
    if (this.mic && this.mic.readyState === 'live') { this.mic.enabled = true; this._set('talking'); return; }
    this._set('starting');
    try {
      this.acquiring ||= (async () => {
        setSession('play-and-record');
        const s = await navigator.mediaDevices.getUserMedia({ audio: MIC });
        return s.getAudioTracks()[0];
      })();
      const t0 = performance.now();
      const track = await this.acquiring;
      this.acquiring = null;
      this.mic = track;
      this.replaceTrack(track);
      this.trace(`マイク取得 ${Math.round(performance.now() - t0)}ms`);
      track.onended = () => { if (this.mic === track) this._drop('マイクが外部要因で停止'); };
      if (this.pressed) { track.enabled = true; this._set('talking'); }
      else { track.enabled = false; this._scheduleDrop(); this._set('idle'); }
    } catch (err) {
      this.acquiring = null;
      this._set('error');
      this.trace(`マイク取得失敗: ${err?.name || ''} ${err?.message || err}`);
      throw err;
    }
  }

  release() {
    if (!this.pressed) return;
    this.pressed = false;
    if (this.mic) { this.mic.enabled = false; this._scheduleDrop(); }
    if (this.state !== 'error') this._set('idle');
  }

  _scheduleDrop() {
    clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => this._drop('離して一定時間経過'), GRACE_MS);
  }

  _drop(reason) {
    clearTimeout(this.graceTimer); this.graceTimer = null;
    const t = this.mic;
    if (!t) return;
    this.mic = null;
    this.replaceTrack(this.silent);
    try { t.stop(); } catch { /* 無視 */ }
    resetSession();
    this.trace(`マイクを手放した（${reason}）`);
    if (this.pressed) { this.pressed = false; this._set('idle'); }
  }

  // 退室・画面を離れたとき
  stop() { this.pressed = false; this._drop('停止'); this._set('idle'); }

  _set(s) { if (this.state !== s) { this.state = s; this.onState(s); } }
}
