// ホスト基準の動画同期
//  - ホスト = 部屋に最も長くいる人（最初に部屋を建てた人）。抜けたら次に長い人へ自動で引き継ぐ
//    在室時間は各自が「入室からの経過時間」を送り合って比べる（端末の時計のずれに影響されない）
//  - ホストは再生状態（動画・再生中か・再生位置）を定期的に、また操作のたびに配信する
//  - ビジターは自由に操作できる（配信しない）。「ホストに合わせる」を押すと、ホストの現在位置に合わせて再生/停止
//    再生はボタンのタップの中で始めるため、iPhoneの自動再生制限にかからない
//  - ホストが動画を変えたら、ビジター側は自動で読み込み（再生はしない）
import { now, num, toast } from './util.js?v=13';
import { Player } from './player.js?v=13';
import { CONFIG } from './config.js?v=13';

const UNDECIDED_GRACE_MS = 5000; // 入室直後、在室情報がそろうまでホスト判定を保留する最長時間
const NEAR_MS = 1000;            // 在室時間の差がこれ未満ならIDの順で決める（観測誤差による食い違い防止）
const STALE_MS = 10000;          // ホストからの配信がこれ以上途絶えたら古い情報とみなす

export class HostSync {
  /**
   * @param {object} o
   * @param {Player} o.player
   * @param {(type:string, data:object, target?:string)=>void} o.send
   * @param {()=>string} o.selfId
   * @param {()=>string[]} o.peerIds
   * @param {(id:string)=>string} o.nameOf
   * @param {(id:string)=>number} o.rttOf
   * @param {(text:string)=>void} o.log
   * @param {(src:string)=>void} o.onSrcChange
   * @param {(view:object)=>void} o.onView   画面表示用の状態
   * @param {(text:string)=>void} [o.trace]  診断用の記録
   */
  constructor(o) {
    Object.assign(this, o);
    this.trace ||= () => {};
    this.joinedAt = null;
    this.presence = new Map(); // peerId -> { uptime, at }
    this.hostId = null;
    this.hostState = null;     // { src, playing, time, receivedAt, from }
    this.player.onLocal = () => { if (this.isHost()) this.broadcast(); };
    this.player.onTrace = (t) => this.trace(t);
  }

  start() {
    this.joinedAt = now();
    this.timers = [
      setInterval(() => this.send('presence', { uptime: this.uptime() }), CONFIG.sync.presenceMs),
      setInterval(() => this.elect(), 1000),
      setInterval(() => { if (this.isHost()) this.broadcast(); }, CONFIG.sync.hostBroadcastMs),
      setInterval(() => this.render(), 500),
    ];
    this.elect();
  }

  uptime() { return this.joinedAt == null ? 0 : now() - this.joinedAt; }
  isHost() { return this.hostId === this.selfId(); }

  // ---- 在室情報とホスト選出 ----
  sendPresenceTo(id) { this.send('presence', { uptime: this.uptime() }, id); }
  onPresence(id, d) { this.presence.set(id, { uptime: Math.max(0, num(d?.uptime)), at: now() }); }
  onPeerLeave(id) {
    this.presence.delete(id);
    if (this.hostState?.from === id) this.hostState = null;
    this.elect();
  }
  estUptime(id) {
    if (id === this.selfId()) return this.uptime();
    const p = this.presence.get(id);
    return p ? p.uptime + (now() - p.at) : -1;
  }

  elect() {
    if (this.joinedAt == null) return;
    const self = this.selfId();
    const peers = this.peerIds();
    const missing = peers.filter((id) => !this.presence.has(id));
    // 入室直後に在室情報がそろっていなければ保留（新しく来た人が一瞬ホストになるのを防ぐ）
    if (missing.length && this.uptime() < UNDECIDED_GRACE_MS) { this._setHost(null); return; }
    const ids = [self, ...peers.filter((id) => this.presence.has(id))];
    ids.sort((a, b) => {
      const d = this.estUptime(b) - this.estUptime(a);
      return Math.abs(d) >= NEAR_MS ? d : (a < b ? -1 : 1);
    });
    this._setHost(ids[0]);
  }

  _setHost(id) {
    if (id === this.hostId) return;
    const prev = this.hostId;
    this.hostId = id;
    if (id == null) return;
    if (id === this.selfId()) {
      this.log(prev ? 'ホストを引き継いだ（あなたの再生が全員の基準）' : 'あなたがホスト（あなたの再生が全員の基準）');
      this.trace('ホストになった');
      this.hostState = null;
      this.broadcast();
    } else {
      this.log(`${this.nameOf(id)} がホスト`);
      this.trace(`ホスト: ${this.nameOf(id)}`);
      if (this.hostState?.from !== id) this.hostState = null;
    }
    this.render();
  }

  // ---- ホスト側 ----
  broadcast(target) {
    if (!this.isHost()) return;
    const p = this.player;
    this.send('hstate', { src: p.src || '', playing: p.playing(), time: p.time(), uptime: this.uptime() }, target);
  }

  // ホストだけが動画を変更できる
  async loadSrc(src) {
    if (!this.isHost()) { toast('動画の変更はホストのみ'); return; }
    try { await this.player.load(src); } catch (err) { toast(String(err.message || err)); return; }
    this.broadcast();
  }

  // ---- ビジター側 ----
  onHostState(from, d) {
    this.onPresence(from, { uptime: d?.uptime });
    this.elect();
    if (from !== this.hostId || this.isHost()) return;
    const src = typeof d?.src === 'string' && (d.src === '' || Player.valid(d.src)) ? d.src : null;
    if (src == null) return;
    const prevSrc = this.hostState?.src;
    this.hostState = { src, playing: !!d.playing, time: Math.max(0, num(d.time)), receivedAt: now(), from };
    if (src && src !== this.player.src && src !== prevSrc) {
      this.onSrcChange(src);
      this.log('ホストが動画を変更（「ホストに合わせる」で再生）');
      this.player.load(src).catch((err) => toast(String(err.message || err)));
    }
    this.render();
  }

  hostTimeNow() {
    const h = this.hostState;
    if (!h) return 0;
    const lat = (this.rttOf(h.from) || 0) / 2000; // 片道遅延の概算（秒）
    return h.time + (h.playing ? (now() - h.receivedAt) / 1000 + lat : 0);
  }

  drift() {
    const h = this.hostState;
    if (!h || !h.src || this.player.src !== h.src) return null;
    return this.player.time() - this.hostTimeNow();
  }

  // 「ホストに合わせる」（必ずタップ操作の中から呼ぶ）
  syncNow() {
    const h = this.hostState;
    const p = this.player;
    if (!h || now() - h.receivedAt > STALE_MS) { toast('ホストの再生情報がまだ届いていない'); return; }
    if (!h.src) { toast('ホストはまだ動画を選んでいない'); return; }
    if (p.src !== h.src) {
      p.load(h.src).then(() => toast('読み込み完了。もう一度「ホストに合わせる」を押す')).catch((err) => toast(String(err.message || err)));
      return;
    }
    p.unmute();
    const t = this.hostTimeNow();
    p.seek(t);
    if (h.playing) p.play(); else p.pause();
    this.trace(`ホストに合わせた → ${t.toFixed(1)}秒・${h.playing ? '再生' : '停止'}`);
    if (h.playing) {
      setTimeout(() => {
        if (!p.playing()) toast('再生が始まらない場合は、動画の ▶ を押してから、もう一度「ホストに合わせる」を押す', 6000);
      }, 2500);
    }
  }

  // ---- 画面表示用 ----
  render() {
    const h = this.hostState;
    const fresh = !!h && now() - h.receivedAt <= STALE_MS;
    this.onView({
      role: this.hostId == null ? 'undecided' : this.isHost() ? 'host' : 'visitor',
      hostId: this.hostId,
      hostName: this.hostId ? this.nameOf(this.hostId) : '',
      hasState: fresh,
      hostSrc: h?.src || '',
      hostPlaying: !!h?.playing,
      hostTime: fresh ? this.hostTimeNow() : 0,
      drift: fresh ? this.drift() : null,
      localPlaying: this.player.playing(),
    });
  }
}
