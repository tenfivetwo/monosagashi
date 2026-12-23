// 登録した品物のバックアップ（1つの JSON ファイルに書き出す・読み込む）。
// 入れるのは写真・枠・名前・「これだ！」で覚えた姿・「違う」で教えたこと。
// AI の読み取り結果（views）は大きいので入れず、読み込むときに写真から読み取り直す。

import { DIM, MAX_NEGATIVES } from './matcher.js';

export const BACKUP_APP = 'monosagashi';
export const BACKUP_FORMAT = 1;
const EDGE = 0.03; // 枠のはみ出しをこの分までは写真に合わせて直す（前の版の枠は、端で少しはみ出すことがあった）

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// 一覧の品物 → 書き出す中身。load(id) で1件ずつ全部を読む（まとめて読むとメモリを使いすぎるため）
// 読めない写真は飛ばし、その枚数を skipped で返す
export async function toBackup(list, load) {
  const out = [];
  let skipped = 0;
  for (const { id } of list) {
    const item = await load(id);
    if (!item) continue;
    const photos = [];
    for (const p of item.photos) {
      let jpeg = '';
      try { jpeg = await blobToBase64(p.blob); } catch { /* 下で飛ばす */ }
      if (!jpeg) { skipped++; continue; }
      photos.push({
        jpeg,
        box: p.box, w: p.w, h: p.h,
        ...(p.learned ? { learned: true, at: p.at || 0 } : {}),
      });
    }
    if (photos.length === 0) continue;
    const negatives = [];
    for (const n of (item.negatives || []).slice(-MAX_NEGATIVES)) {
      negatives.push(await blobToBase64(new Blob([n])));
    }
    out.push({ id: item.id, name: item.name, createdAt: item.createdAt, photos, negatives });
  }
  return { data: { app: BACKUP_APP, format: BACKUP_FORMAT, exportedAt: new Date().toISOString(), items: out }, skipped };
}

// 枠が写真に収まるかを見る。端の少しのはみ出しは収まるように直し、だめなら null
function readBox(b) {
  if (!b || !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(b[k]))) return null;
  if (b.w <= 0 || b.h <= 0 || b.x < -EDGE || b.y < -EDGE || b.x + b.w > 1 + EDGE || b.y + b.h > 1 + EDGE) return null;
  const x = Math.max(0, b.x);
  const y = Math.max(0, b.y);
  const w = Math.min(1, b.x + b.w) - x;
  const h = Math.min(1, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

// 「違う」の記録。1マス分の長さで割り切れ、全部が数でなければ null（計算に使うと点が出なくなるため）
function readNegative(b64) {
  const bytes = base64ToBytes(b64);
  if (bytes.length === 0 || bytes.length % (DIM * 4) !== 0) return null;
  const values = new Float32Array(bytes.buffer);
  return values.every(Number.isFinite) ? values : null;
}

// 読めなければ null（atob の誤りは英語で出るので、ここで受け止める）
function orNull(fn) {
  try { return fn(); } catch { return null; }
}

// 読み込んだ文字列を確かめて、写真の Blob などに戻す（AI の読み取りはまだ）
export function parseBackup(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('バックアップのファイルではありません'); }
  if (!data || data.app !== BACKUP_APP || !Array.isArray(data.items)) throw new Error('物探しカメラのバックアップではありません');
  if (data.format > BACKUP_FORMAT) throw new Error('新しい版で書き出したファイルです。アプリを新しくしてから読み込んでください');
  return data.items.map((it, i) => {
    if (!it || typeof it.id !== 'string' || typeof it.name !== 'string' || !Array.isArray(it.photos) || it.photos.length === 0) {
      throw new Error((i + 1) + '件目の中身が読めません');
    }
    const photos = it.photos.map((p) => {
      const bytes = p && typeof p.jpeg === 'string' ? orNull(() => base64ToBytes(p.jpeg)) : null;
      const box = p && readBox(p.box);
      if (!bytes || bytes.length === 0 || !box) throw new Error('「' + it.name + '」の写真が読めません（ファイルがこわれているようです）');
      return {
        blob: new Blob([bytes], { type: 'image/jpeg' }),
        box,
        w: p.w, h: p.h,
        ...(p.learned ? { learned: true, at: Number(p.at) || 0 } : {}),
      };
    });
    const negatives = (Array.isArray(it.negatives) ? it.negatives : []).map((b64) => {
      const negative = orNull(() => readNegative(String(b64)));
      if (!negative) throw new Error('「' + it.name + '」の「違う」の記録が読めません（ファイルがこわれているようです）');
      return negative;
    }).slice(-MAX_NEGATIVES);
    return { id: it.id, name: it.name.slice(0, 30), createdAt: Number(it.createdAt) || Date.now(), photos, negatives };
  });
}

export function backupFileName() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return 'monosagashi-backup-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '.json';
}
