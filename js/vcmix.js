// ボイスチャットの出力: 参加者ごとの音量・定位（左右）
//
// 方式
//  - 'webaudio'（既定）: 受信音声 → 音量（GainNode）→ 定位（StereoPannerNode）→ 全体音量 → スピーカー
//      iPhone は <audio> の音量を JavaScript から変えられないため、この方式でのみ音量が効く
//  - 'element'（互換）: 受信音声を <audio> で直接再生。定位なし。音量は <audio>.volume（iPhoneでは効かない）
//      Web Audio 経由で問題（エコー等）が出る環境向けの逃げ道
//
// 既知のブラウザの癖への対処
//  - Chrome は受信音声を <audio> で再生していないと Web Audio に音が来ない → 消音した <audio> を常に再生しておく
//  - iPhone は AudioContext の開始にタップが必要 → ensure() / unlock() はタップ操作の中で呼ぶ
//  - iPhone はアプリ切り替え後に Web Audio 経路が無音になる場合がある → 画面復帰時に rebuild()
export const GAIN_MAX = 2;   // 個別・全体とも最大200%
export const MASTER_MAX = 2;

// <audio>/<video> の音量を JavaScript から変えられる端末か（iPhoneは不可: 設定しても 1 のまま）
export function canSetMediaVolume() {
  try {
    const a = document.createElement('audio');
    a.volume = 0.5;
    return Math.abs(a.volume - 0.5) < 0.01;
  } catch { return false; }
}

export class VcMixer {
  constructor({ mode = 'webaudio', onState } = {}) {
    this.onState = onState || (() => {});
    this.mode = mode;
    this.ctx = null;
    this.master = null;
    this.masterVol = 1;
    this.chans = new Map(); // id -> { stream, el, src, gain, pan, g, p, fallback }
    this.hasPanner = false;
  }

  // ---- 準備（タップ操作の中で呼ぶ） ----
  ensure() {
    if (this.mode !== 'webaudio') { this._report(); return Promise.resolve(); }
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { this.mode = 'element'; this._report('Web Audio 非対応 → 互換方式'); return Promise.resolve(); }
      this.ctx = new AC();
      this.hasPanner = typeof this.ctx.createStereoPanner === 'function';
      this.master = this.ctx.createGain();
      this.master.gain.value = this.masterVol;
      this.master.connect(this.ctx.destination);
      // 出力の左右レベル（診断・試験用。スピーカーには影響しない）
      const sp = this.ctx.createChannelSplitter(2);
      this.master.connect(sp);
      this.outL = this.ctx.createAnalyser(); this.outR = this.ctx.createAnalyser();
      sp.connect(this.outL, 0); sp.connect(this.outR, 1);
      this.ctx.onstatechange = () => this._report();
    }
    return this.resume();
  }

  resume() {
    const c = this.ctx;
    if (!c || c.state === 'running') { this._report(); return Promise.resolve(); }
    return c.resume().then(() => this._report()).catch((e) => this._report(`再開失敗: ${e?.message || e}`));
  }

  // 音が出せる状態か（false なら「VC音声を有効化」のタップが必要）
  get running() { return this.mode === 'element' || this.ctx?.state === 'running'; }
  get webaudio() { return this.mode === 'webaudio' && !!this.ctx; }

  // ---- 参加者の音声 ----
  attach(id, stream, el, { g = 1, p = 0 } = {}) {
    let ch = this.chans.get(id);
    if (!ch) { ch = { g, p }; this.chans.set(id, ch); }
    ch.stream = stream;
    ch.el = el;
    this._wire(id);
  }

  detach(id) {
    const ch = this.chans.get(id);
    if (!ch) return;
    this._unwire(ch);
    this.chans.delete(id);
  }

  _unwire(ch) {
    for (const n of [ch.src, ch.gain, ch.pan]) { try { n?.disconnect(); } catch { /* 無視 */ } }
    ch.src = ch.gain = ch.pan = null;
  }

  _wire(id) {
    const ch = this.chans.get(id);
    if (!ch?.stream || !ch.el) return;
    this._unwire(ch);
    ch.fallback = false;
    const el = ch.el;
    if (el.srcObject !== ch.stream) el.srcObject = ch.stream;
    if (this.webaudio) {
      el.muted = true; // 音は Web Audio から出す（<audio> は Chrome の癖への対処で再生だけ続ける）
      try {
        ch.src = this.ctx.createMediaStreamSource(ch.stream);
        ch.gain = this.ctx.createGain();
        ch.src.connect(ch.gain);
        let last = ch.gain;
        if (this.hasPanner) { ch.pan = this.ctx.createStereoPanner(); ch.gain.connect(ch.pan); last = ch.pan; }
        last.connect(this.master);
      } catch (e) {
        this._report(`音声経路の作成失敗（${e?.message || e}）→ この人は互換方式`);
        this._unwire(ch);
        ch.fallback = true;
        el.muted = false;
      }
    } else {
      el.muted = false;
    }
    this._apply(ch);
    el.play().catch(() => this.onState({ blocked: true }));
  }

  _apply(ch) {
    if (ch.gain) {
      ch.gain.gain.value = ch.g;
      if (ch.pan) ch.pan.pan.value = ch.p;
    } else if (ch.el) {
      // 互換方式: <audio>.volume は 0〜1 のみ（iPhoneでは無視される）
      try { ch.el.volume = Math.min(1, ch.g * this.masterVol); } catch { /* 無視 */ }
    }
  }

  setGain(id, g) { const ch = this.chans.get(id); if (!ch) return; ch.g = clamp(g, 0, GAIN_MAX); this._apply(ch); }
  setPan(id, p) { const ch = this.chans.get(id); if (!ch) return; ch.p = clamp(p, -1, 1); this._apply(ch); }
  setMaster(v) {
    this.masterVol = clamp(v, 0, MASTER_MAX);
    if (this.master) this.master.gain.value = this.masterVol;
    for (const ch of this.chans.values()) if (!ch.gain) this._apply(ch);
  }
  // 個別調整（音量の増幅・左右）が効く相手か
  adjustable(id) { const ch = this.chans.get(id); return !!ch?.gain; }

  // 方式の切り替え（タップ操作の中で呼ぶ）
  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === 'webaudio') this.ensure();
    this.rebuild();
    this._report();
  }

  // 全員の音声経路を作り直す（iPhoneのアプリ切り替えからの復帰時など）
  rebuild() { for (const id of this.chans.keys()) this._wire(id); }

  // 止められていた音声を再開（タップ操作の中で呼ぶ）
  unlock() {
    const p = this.ensure();
    for (const ch of this.chans.values()) ch.el?.play().catch(() => {});
    return p;
  }

  // ---- 診断・試験用 ----
  static rms(an) {
    if (!an) return null;
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    let s = 0;
    for (const v of buf) s += v * v;
    return Math.sqrt(s / buf.length);
  }
  outLevels() { return { L: VcMixer.rms(this.outL), R: VcMixer.rms(this.outR) }; }

  _report(note) {
    const c = this.ctx;
    const fb = [...this.chans.values()].filter((ch) => ch.fallback).length;
    this.onState({
      mode: this.mode,
      state: this.mode === 'element' ? '—' : c ? c.state : '未作成',
      running: this.running,
      panner: this.hasPanner,
      fallback: fb,
      note: note || '',
    });
  }
}

function clamp(v, lo, hi) { v = +v; return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo; }
