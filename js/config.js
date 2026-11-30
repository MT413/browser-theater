// 設定。変更したら index.html と各 import の ?v= を上げる（キャッシュ対策）
export const APP_VERSION = '13';

export const CONFIG = {
  // 他アプリと部屋が混ざらないよう、自分専用の文字列に変更する（全員が同じ値である必要あり）
  appId: 'browser-theater-CHANGE-ME',

  peerjs: {
    // PeerJS 単体版。SRI（指紋の照合）で固定し、1バイトでも違えばブラウザが読み込みを拒否する
    url: 'https://cdn.jsdelivr.net/npm/peerjs@1.5.5/dist/peerjs.min.js',
    integrity: 'sha256-dgTYwxvsTxNLDRXC2AsdCV6hivAFNU9DnxQpH817QWg=',
    // 任意: 自前のPeerServerを使う場合 { host, port, path, secure, key }
    server: null,
    // 任意: TURN認証情報を返すURL（公開キー型。例: Metered Open Relay の
    //   'https://<アプリ名>.metered.live/api/v1/turn/credentials?apiKey=<公開キー>'）
    //   未設定なら PeerJS 標準（STUN＋PeerJSの共用TURN）を使う
    turnCredentialsUrl: '',
    // 任意: ICEサーバの固定設定（turnCredentialsUrl より優先度は低い）
    iceServers: null,
  },

  sync: {
    hostBroadcastMs: 2000, // ホストが再生状態を配信する間隔
    presenceMs: 3000,      // 在室情報（ホスト選出用）を送る間隔
  },
};
