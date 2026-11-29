// 設定。変更したら index.html と各 import の ?v= を上げる（キャッシュ対策）
export const APP_VERSION = '11';

export const CONFIG = {
  // 他アプリと部屋が混ざらないよう、自分専用の文字列に変更する（全員が同じ値である必要あり）
  appId: 'browser-theater-CHANGE-ME',

  // 接続方式。URLの ?net=peerjs / ?net=trystero で切り替え（招待URLに含まれるので全員そろう）
  netDefault: 'peerjs',

  peerjs: {
    url: 'https://esm.run/peerjs@1.5.5',
    // 任意: 自前のPeerServerを使う場合 { host, port, path, secure }
    server: null,
    // 任意: ICEサーバを差し替える場合（未指定ならPeerJS標準のSTUN/TURNを使用）
    iceServers: null,
  },

  trystero: {
    versions: ['0.21.8', '0.27.0'], // URLの ?lib= で切り替え
    defaultVersion: '0.21.8',
    urlFor: (v) => `https://esm.run/trystero@${v}`,
    // Trystero 0.27.0 の標準一覧から選定したNostrリレー。?relays=default でライブラリ標準
    relays: [
      'wss://relay.primal.net',
      'wss://relay.snort.social',
      'wss://nostr-pub.wellorder.net',
      'wss://relay.nostr.net',
      'wss://nostr.azzamo.net',
      'wss://yabu.me',
    ],
    turn: [], // 例: [{ urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }]
  },
};

// URLパラメータから実際に使う設定を決める
export function resolveRuntime() {
  const q = new URLSearchParams(location.search);
  const net = ['peerjs', 'trystero'].includes(q.get('net')) ? q.get('net') : CONFIG.netDefault;
  const lib = CONFIG.trystero.versions.includes(q.get('lib')) ? q.get('lib') : CONFIG.trystero.defaultVersion;
  return { net, trysteroVersion: lib, useDefaultRelays: q.get('relays') === 'default' };
}
