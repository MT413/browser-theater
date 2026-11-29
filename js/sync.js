// 動画の同期制御
// 共有状態 S = { src, playing, time, atLocal, rev, by }
//  - 再生中の位置 = time + (now - atLocal)。atLocal が未来なら「カウントダウン中（time で待機）」
//  - rev（版番号）+ by（同値時の決着用ID）で新旧を判定し、新しい方を全員が採用
//  - 再生開始は LEAD_MS 後に全員で一斉に開始（その間に各自が読み込みを済ませる）
//  - 代表者（ID最小）が3秒ごとに自分の実再生位置を基準として配信し、ずれを補正
//  - 自動再生が拒否されたら、ミュートで再生を続け「タップで音声ON」を表示
import { now, num, toast } from './util.js?v=12';
import { Player } from './player.js?v=12';

const LEAD_MS = 2000;       // 再生開始までの猶予（読み込み待ちの吸収）
const DRIFT_SEC = 1.0;      // これ以上ずれたら位置を補正
const CORRECT_COOLDOWN = 5000;
const STALL_MS = 2500;      // 再生を指示してもこの時間再生されなければ「拒否された」とみなす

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
   * @param {(mode:null|'muted'|'blocked')=>void} o.onBlockedChange  自動再生ブロックの表示
   * @param {(ms:number)=>void} o.onCountdown              一斉再生までのカウントダウン表示
   * @param {(text:string)=>void} [o.trace]                診断用の記録
   */
  constructor(o) {
    Object.assign(this, o);
    this.S = { src: '', playing: false, time: 0, rev: 0, by: '', atLocal: now() };
    this.fallback = 0; // 0: 通常 / 1: ミュートで再生中 / 2: タップ待ち
    this.lastCorrection = 0;
    this.startTimer = null;
    this.player.onLocal = (type) => this.onLocalPlayer(type);
    this.player.onBlocked = () => this.onBlocked();
    this.trace ||= () => {};
    this.player.onTrace = (t) => this.trace(t);
    this.stallTimer = null;
    this.timers = [
      setInterval(() => this.reconcile(), 1000),
      setInterval(() => this.leaderTick(), 3000),
    ];
  }

  expectedTime() { const S = this.S; return S.time + (S.playing ? Math.max(0, now() - S.atLocal) / 1000 : 0); }
  inCountdown() { return this.S.playing && now() < this.S.atLocal - 5; } // 5ms未満の誤差は開始済みとみなす
  wire(extra = {}) {
    const S = this.S;
    const lead = this.inCountdown() ? Math.round(S.atLocal - now()) : 0;
    return { src: S.src, playing: S.playing, time: this.expectedTime(), lead, rev: S.rev, by: S.by, ...extra };
  }
  static newer(a, b) { return a.rev > b.rev || (a.rev === b.rev && a.by > b.by); }
  isLeader() { return [this.selfId(), ...this.peerIds()].sort()[0] === this.selfId(); }
  _commit(patch) {
    this.S = { ...this.S, ...patch, rev: this.S.rev + 1, by: this.selfId() };
    this.send(this.wire());
  }

  // 自分が新しい動画を読み込む
  async loadSrc(src) {
    this._commit({ src, playing: false, time: 0, atLocal: now() });
    await this.applyToPlayer();
  }

  // 途中参加者へ現在の状態を送る
  sendStateTo(peerId) { if (this.S.rev > 0) this.send(this.wire(), peerId); }

  // ローカル操作 → 共有状態と食い違う場合のみ全員へ配信
  //  - シークのイベントでは位置の変更だけを扱い、再生/停止の判定はしない
  //    （再生が拒否されて止まっている端末が「停止した」と誤配信するのを防ぐ）
  //  - 再生を指示した直後の停止は、拒否による可能性があるため配信しない
  onLocalPlayer(type) {
    const { player, S } = this;
    if (!S.src || player.src !== S.src) return;
    const t = player.time();
    if (type === 'seek') {
      if (Math.abs(t - this.expectedTime()) > 1.5) {
        this.trace(`シーク操作 → ${t.toFixed(1)}秒`);
        this._commit({ time: t, atLocal: this.inCountdown() ? S.atLocal : now() });
        if (this.inCountdown()) this.applyToPlayer();
      }
      return;
    }
    const p = player.playing();
    if (p && !S.playing) {
      // 再生開始: 自分もいったん止め、全員で LEAD_MS 後に一斉開始
      this.trace('再生操作 → 一斉再生を予約');
      this._commit({ playing: true, time: t, atLocal: now() + LEAD_MS });
      this.onCountdown(LEAD_MS);
      this.applyToPlayer();
    } else if (!p && S.playing && !this.inCountdown()) {
      if (now() - player.lastPlayAt < STALL_MS + 500) { this.trace('再生指示直後の停止 → 拒否の可能性として配信しない'); return; }
      this.trace('停止操作');
      this._commit({ playing: false, time: t, atLocal: now() });
      this.applyToPlayer();
    }
  }

  async applyToPlayer() {
    const { player } = this;
    if (!this.S.src) return;
    if (player.src !== this.S.src) {
      this.onSrcChange(this.S.src);
      try { await player.load(this.S.src); } catch (err) { toast(String(err.message || err)); return; }
    }
    clearTimeout(this.startTimer);
    const S = this.S;
    if (this.inCountdown()) {
      this.trace(`一斉再生まで待機 ${Math.round(S.atLocal - now())}ms`);
      // 開始位置で待機して読み込みを進め、開始時刻に再生
      if (Math.abs(player.time() - S.time) > 0.3) player.seek(S.time);
      if (player.playing()) player.pause();
      this.startTimer = setTimeout(() => this.applyToPlayer(), Math.max(0, S.atLocal - now()));
      this.lastCorrection = now();
      return;
    }
    const t = this.expectedTime();
    if (Math.abs(player.time() - t) > 0.5) player.seek(t);
    if (S.playing && !player.playing() && this.fallback !== 2) { player.play(); this._watchStall(); }
    if (!S.playing && player.playing()) player.pause();
    this.lastCorrection = now();
  }

  // 受信
  receive(m, peerId) {
    if (!m || typeof m.src !== 'string' || !Player.valid(m.src)) return;
    const latMs = (this.rttOf(peerId) || 0) / 2; // 片道遅延の概算
    const lead = Math.min(10000, Math.max(0, num(m.lead)));
    const incoming = {
      src: m.src, playing: !!m.playing, time: Math.max(0, num(m.time)),
      atLocal: now() + lead - latMs,
      rev: Math.max(0, Math.floor(num(m.rev))), by: String(m.by ?? ''),
    };
    if (SyncController.newer(incoming, this.S)) {
      if (incoming.src !== this.S.src) this.log(`${this.nameOf(peerId)} が動画を変更`);
      const startsLater = incoming.playing && lead > 0 && !(this.S.playing && this.S.rev === incoming.rev);
      this.S = incoming;
      if (startsLater) this.onCountdown(lead);
      this.applyToPlayer();
    } else if (m.tick && incoming.rev === this.S.rev && incoming.by === this.S.by) {
      this.S.time = incoming.time; this.S.atLocal = incoming.atLocal; // 基準時刻だけ更新
    } else if (m.tick && SyncController.newer(this.S, incoming)) {
      this.send(this.wire(), peerId); // 古い状態の相手に最新を教える
    }
  }

  // 再生の指示が黙って無視される場合（拒否の通知が来ない場合）に備え、一定時間後に再生状態を確認
  //  同じ状態（rev・段階）の監視が動いている間はやり直さない（1秒ごとの補正で延長され続けるのを防ぐ）
  _watchStall() {
    const key = `${this.S.rev}:${this.fallback}`;
    if (this.stallTimer && this.stallKey === key) return;
    clearTimeout(this.stallTimer);
    this.stallKey = key;
    const rev = this.S.rev;
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.S.rev !== rev || !this.S.playing || this.inCountdown() || this.player.playing()) return;
      this.trace(`再生指示から${STALL_MS / 1000}秒たっても再生されない → 拒否とみなす`);
      this.onBlocked();
    }, STALL_MS);
  }

  // 自動再生の拒否: まずミュートで再生、それも再生されなければタップ待ち
  onBlocked() {
    if (this.fallback === 0) {
      this.fallback = 1;
      this.trace('ミュートで再生を試行');
      this.player.mute();
      this.player.play();
      this.onBlockedChange('muted');
      this._watchStall();
    } else if (this.fallback === 1 && !this.player.playing()) {
      this.fallback = 2;
      this.trace('ミュートでも再生されない → タップ待ち');
      this.onBlockedChange('blocked');
    }
  }

  // 利用者のタップ（この中でミュート解除と再生を行う）
  resume() {
    this.trace('タップで再開');
    this.player.unmute();
    this.fallback = 0;
    this.onBlockedChange(null);
    this.applyToPlayer();
  }

  // 1秒ごと: 共有状態とのずれを補正
  reconcile() {
    const { player, S } = this;
    if (!S.src || player.src !== S.src || player.suppressed() || player.ended() || this.inCountdown()) return;
    if (this.fallback === 2 && player.playingStrict()) {
      this.fallback = player.muted ? 1 : 0;
      this.onBlockedChange(player.muted ? 'muted' : null);
    }
    if (S.playing !== player.playing()) {
      if (!(S.playing && this.fallback === 2)) this.applyToPlayer();
      return;
    }
    if (S.playing && now() - this.lastCorrection > CORRECT_COOLDOWN && Math.abs(player.time() - this.expectedTime()) > DRIFT_SEC) {
      player.seek(this.expectedTime());
      this.lastCorrection = now();
    }
  }

  // 3秒ごと: 代表者が実再生位置を基準として配信
  leaderTick() {
    const { player, S } = this;
    if (!S.src || !this.peerIds().length || !this.isLeader() || player.src !== S.src || player.suppressed()) return;
    if (this.inCountdown() || player.playing() !== S.playing || !player.playingStrict() && S.playing) return;
    S.time = player.time(); S.atLocal = now();
    this.send(this.wire({ tick: true }));
  }
}
