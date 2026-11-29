# Browser Theater (lite)

URLを知っている人が同じ部屋に入り、動画の同期視聴・ボイスチャット・テキストチャットを行う最小構成。
HTML / CSS / JS のみ。サーバ不要（GitHub Pages 等の静的ホスティングで公開可能）。

## ローカルで試す
```
py -m http.server 8000
```
→ `http://localhost:8000/` を開き、生成された `#room=…&key=…` 付きURLを別タブ／別ブラウザでも開く。

## 公開手順（GitHub Pages）
1. `app.js` 冒頭の `CONFIG.appId` を自分専用の文字列に変更
2. `index.html` / `style.css` / `app.js` をリポジトリ直下に置いて push
3. Settings → Pages で公開元ブランチを指定

## 外部依存
- jsDelivr（esm.run）: Trystero 0.27.0 の配信
- 公開Nostrリレー: 接続の仲介（シグナリング）のみ。動画操作・音声・チャットの中身はP2Pで直接送受信
- YouTube IFrame API: YouTube動画の再生

## 切り分け用の表示
- 入室画面: 処理段階（マイク許可待ち／ライブラリ読み込み／部屋への参加）と失敗理由
- 参加者一覧: 各参加者の「音声受信中／音声なし」
- チャット欄: 接続確立・入室・退室・音声受信などのログ（時刻付き）

## デバッグ
- 画面左下の「診断」: 各段階の ✅/❌ と収集したエラーを表示。問題があると赤枠で自動展開。「診断情報をコピー」で共有用テキストを取得
- ファイル更新後は `index.html` の `app.js?v=3` の数字を上げる、または開発者ツールの Network で「Disable cache」をONにして再読み込み
- 詳細は開発者ツール（F12 / Ctrl+Shift+J）の Console と Network

## Test
