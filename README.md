# Browser Theater

URLを知っている人が同じ部屋に入り、動画の同期視聴・ボイスチャット・テキストチャットを行う。
HTML / CSS / JS のみ。サーバ不要（GitHub Pages 等の静的ホスティングで公開可能）。

## ファイル構成
```
index.html          画面と診断パネル（診断パネルは本体と独立して動く）
style.css
js/
  config.js         設定（appId・接続方式・リレー・TURN）
  main.js           画面操作と各モジュールの接続
  util.js           汎用の小さな道具
  diag.js           診断パネルへの報告・WebRTCの監視
  player.js         動画プレイヤー（YouTube / mp4・webm）
  sync.js           動画の同期制御
  net/
    peerjs.js       接続層: PeerJS（既定）
    trystero.js     接続層: Trystero（比較用）
```

## 接続方式の切り替え（URLのクエリ。招待URLに含まれるので全員そろう）
| URL | 接続方式 |
|---|---|
| `/browser-theater/` | PeerJS（既定） |
| `/browser-theater/?net=trystero` | Trystero 0.21.8 |
| `/browser-theater/?net=trystero&lib=0.27.0` | Trystero 0.27.0 |
| `/browser-theater/?net=trystero&relays=default` | Trystero（ライブラリ標準のリレー） |

## PeerJS版の部屋の仕組み
- 部屋ごとに決まる「窓口ID」= hash(appId|部屋ID|キー) を、最初の入室者が PeerJS Cloud に登録
- 後から来た人は窓口から名簿を受け取り、各参加者と直接つながる（メッシュ）
- 窓口の人が抜けたら、残った人が窓口IDを取り直す
- 心拍で切断を検出（12秒応答なしで切断扱い）

## 動画同期の仕様
- 誰かが再生を押すと、全員が同じ位置で読み込みを済ませ、2秒後に一斉に再生開始
- 自動再生が拒否された端末（iPhoneなど）はミュートで同時に再生し、右上の「🔇 タップで音声ON」で音声を有効化
- 再生中のずれは代表者の位置を基準に補正（1秒以上ずれたら位置合わせ）

## 公開・更新の手順
1. `js/config.js` の `appId` を自分専用の文字列に変更
2. リポジトリ直下に `index.html` `style.css` と `js` フォルダごとアップロード
3. 更新時は `index.html` と `js/` 内の `?v=12` をすべて同じ新しい番号に置換してからアップロード
4. 反映後、`?v=番号` を付けたURLで開くとキャッシュを避けられる

## デバッグ
- 画面左下の「診断」: 各段階の ✅/❌、エラー、接続履歴。「診断情報をコピー」で共有用テキスト
- 開発者ツール（F12 / Ctrl+Shift+J）の Console と Network

## 外部依存
- jsDelivr（esm.run）: PeerJS 1.5.5 / Trystero の配信
- PeerJS Cloud（0.peerjs.com）: 接続の仲介。PeerJS標準設定のSTUN/TURNも使用
- 公開Nostrリレー: Trystero使用時の接続の仲介
- YouTube IFrame API
