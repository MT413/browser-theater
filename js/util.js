// 汎用の小さな道具
export const $ = (s) => document.querySelector(s);
export const now = () => performance.now();
export const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
export const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 20) || '名無し';
export const clock = () => new Date().toTimeString().slice(0, 8);
export const short = (id) => String(id ?? '').slice(0, 4);

export const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 無視 */ } },
};

export function toast(msg, ms = 3500) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), ms);
}

export function randId(n) {
  const chars = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32文字 → 偏りなし
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => chars[b % 32]).join('');
}

export function withTimeout(promise, ms, label) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${label}がタイムアウト（${ms / 1000}秒）`)), ms); }),
  ]).finally(() => clearTimeout(t));
}

export async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

// 最小のイベント発行器
export class Emitter {
  constructor() { this._h = {}; }
  on(type, fn) { (this._h[type] ||= []).push(fn); return this; }
  emit(type, ...args) {
    for (const fn of this._h[type] || []) {
      try { fn(...args); } catch (err) { console.error(err); }
    }
  }
}
