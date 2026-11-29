// 動画の同期制御
// 共有状態 S = { src, playing, time, rev, by, atLocal }
//  - rev（版番号）+ by（同値時の決着用ID）で新旧を判定し、新しい方を全員が採用
//  - 代表者（ID最小）が3秒ごとに自分の実再生位置を基準として配信し、ずれを補正
import { now, num, toast } from './util.js?v=10';
import { Player } from './player.js?v=10';

export class SyncController {
  /**
   * @param {object} o
   * @param {Player} o.player
   * @param {(data:object, target?:string)=>void} o.send   同期メッセージの送信
   * @param {()=>string} o.selfId
   * @param {()=>string[]} o.peerIds
   * @param {(id:string)=>number} o.rttOf                   往復遅延(ms)
   * @param {(id:string)=>string} o.nameOf
   * @param {(text:string)=>void} o.log
   * @param {(src:string)=>void} o.onSrcChange             UIの入力欄更新用
   * @param {(blocked:boolean)=>void} o.onBlockedChange    自動再生ブロック表示用
   */
  constructor(o) {
    Object.assign(this, o);
    this.S = { src: '', playing: false, time: 0, rev: 0, by: '', atLocal: now() };
    this.blocked = false;
    this.lastCorrection = 0;
    this.player.onLocal = (type) => this.onLocalPlayer(type);
    this.player.onBlocked = () => this.setBlocked(true);
    this.timers = [
      setInterval(() => this.reconcile(), 1000),
      setInterval(() => this.leaderTick(), 3000),
    ];
  }

  expectedTime() { const S = this.S; return S.time + (S.playing ? (now() - S.atLocal) / 1000 : 0); }
  wire(extra = {}) { const S = this.S; return { src: S.src, playing: S.playing, time: this.expectedTime(), rev: S.rev, by: S.by, ...extra }; }
  static newer(a, b) { return a.rev > b.rev || (a.rev === b.rev && a.by > b.by); }
  isLeader() { return [this.selfId(), ...this.peerIds()].sort()[0] === this.selfId(); }
  setBlocked(v) { this.blocked = v; this.onBlockedChange(v); }

  // 自分が新しい動画を読み込む
  async loadSrc(src) {
    this.S = { src, playing: false, time: 0, rev: this.S.rev + 1, by: this.selfId(), atLocal: now() };
    this.send(this.wire());
    await this.applyToPlayer();
  }

  // 途中参加者へ現在の状態を送る
  sendStateTo(peerId) { if (this.S.rev > 0) this.send(this.wire(), peerId); }

  // ローカル操作 → 共有状態と食い違う場合のみ全員へ配信
  onLocalPlayer(type) {
    const { player, S } = this;
    if (!S.src || player.src !== S.src) return;
    const p = player.playing();
    const t = player.time();
    if (p !== S.playing || (type === 'seek' && Math.abs(t - this.expectedTime()) > 1.5)) {
      this.S = { ...S, playing: p, time: t, rev: S.rev + 1, by: this.selfId(), atLocal: now() };
      this.send(this.wire());
    }
  }

  async applyToPlayer() {
    const { player, S } = this;
    if (!S.src) return;
    if (player.src !== S.src) {
      this.onSrcChange(S.src);
      try { await player.load(S.src); } catch (err) { toast(String(err.message || err)); return; }
    }
    const t = this.expectedTime();
    if (Math.abs(player.time() - t) > 1) player.seek(t);
    if (this.S.playing && !player.playing()) player.play();
    if (!this.S.playing && player.playing()) player.pause();
    this.lastCorrection = now();
  }

  // 受信
  receive(m, peerId) {
    if (!m || typeof m.src !== 'string' || !Player.valid(m.src)) return;
    const lat = (this.rttOf(peerId) || 0) / 2000; // 片道遅延の概算（秒）
    const incoming = {
      src: m.src, playing: !!m.playing, time: Math.max(0, num(m.time)) + (m.playing ? lat : 0),
      rev: Math.max(0, Math.floor(num(m.rev))), by: String(m.by ?? ''), atLocal: now(),
    };
    if (SyncController.newer(incoming, this.S)) {
      if (incoming.src !== this.S.src) this.log(`${this.nameOf(peerId)} が動画を変更`);
      this.S = incoming;
      this.applyToPlayer();
    } else if (m.tick && incoming.rev === this.S.rev && incoming.by === this.S.by) {
      this.S.time = incoming.time; this.S.atLocal = now(); // 基準時刻だけ更新
    } else if (m.tick && SyncController.newer(this.S, incoming)) {
      this.send(this.wire(), peerId); // 古い状態の相手に最新を教える
    }
  }

  // 1秒ごと: 共有状態とのずれを補正
  reconcile() {
    const { player, S } = this;
    if (!S.src || player.src !== S.src || player.suppressed() || player.ended()) return;
    if (player.playingStrict() && this.blocked) this.setBlocked(false);
    if (S.playing !== player.playing()) {
      if (!(S.playing && this.blocked)) this.applyToPlayer();
      return;
    }
    if (S.playing && now() - this.lastCorrection > 5000 && Math.abs(player.time() - this.expectedTime()) > 1.5) {
      player.seek(this.expectedTime());
      this.lastCorrection = now();
    }
  }

  // 3秒ごと: 代表者が実再生位置を基準として配信
  leaderTick() {
    const { player, S } = this;
    if (!S.src || !this.peerIds().length || !this.isLeader() || player.src !== S.src || player.suppressed()) return;
    if (player.playing() !== S.playing) return;
    S.time = player.time(); S.atLocal = now();
    this.send(this.wire({ tick: true }));
  }

  resume() { this.setBlocked(false); this.applyToPlayer(); }
}
