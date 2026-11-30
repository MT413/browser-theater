// 動画プレイヤー: YouTube（IFrame API）と <video>（mp4/webm直リンク）を同じ操作で扱う
import { now, toast } from './util.js?v=16';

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

export class Player {
  constructor(host, onLocal) {
    this.host = host;
    this.onLocal = onLocal;   // ユーザー操作による変化の通知
    this.onBlocked = null;    // 自動再生ブロック時
    this.onEnded = null;      // 再生が最後まで終わった時
    this.kind = null;         // 'yt' | 'video' | null
    this.src = '';
    this.yt = null;
    this.video = null;
    this.ready = Promise.resolve();
    this.volume = 80;
    this.muted = false;       // 自動再生ブロック時のミュート再生用
    this.onTrace = null;      // 診断用の記録
    this.lastPlayAt = 0;      // 最後に再生を指示した時刻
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
  // 再生・停止はプログラム操作直後のイベントを無視する。
  // シークは抑止せず、受け手（同期制御）が共有状態の位置との差で利用者操作かを判定する
  _emit(type) { if (type === 'seek' || !this.suppressed()) this.onLocal(type); }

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
    v.muted = this.muted;
    v.addEventListener('play', () => this._emit('state'));
    v.addEventListener('pause', () => this._emit('state'));
    v.addEventListener('seeked', () => this._emit('seek'));
    v.addEventListener('ended', () => this.onEnded?.());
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
          onReady: () => { this.yt.setVolume(this.volume); if (this.muted) this.yt.mute(); resolve(); },
          onStateChange: (e) => {
            this.onTrace?.(`YouTube状態: ${({ '-1': '未開始', 0: '終了', 1: '再生中', 2: '一時停止', 3: '読み込み中', 5: '準備完了' })[e.data] ?? e.data}`);
            if (e.data === 1 || e.data === 2) this._emit('state');
            if (e.data === 0) this.onEnded?.();
          },
          onAutoplayBlocked: () => { this.onTrace?.('YouTube: 自動再生ブロックの通知'); this.onBlocked?.(); },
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
    this.lastPlayAt = now();
    this.onTrace?.(`再生を指示${this.muted ? '（ミュート）' : ''}`);
    if (this.kind === 'yt') this.yt?.playVideo?.();
    else if (this.kind === 'video') this.video.play().catch(() => { this.onTrace?.('動画: 再生が拒否された'); this.onBlocked?.(); });
  }
  restart() { this.seek(0); this.play(); }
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
  // ミュートの解除は必ず利用者の操作（タップ）の中で呼ぶ（iOSは操作なしの解除で再生が止まる）
  mute() {
    this.muted = true;
    if (this.kind === 'yt') this.yt?.mute?.();
    else if (this.kind === 'video') this.video.muted = true;
  }
  unmute() {
    this.muted = false;
    if (this.kind === 'yt') this.yt?.unMute?.();
    else if (this.kind === 'video') this.video.muted = false;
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
