// worker.js への窓口。画像（の一部）を渡すと特徴が返る。

const PATCH = 14;
let worker = null;
let seq = 0;
const waiting = new Map();
let progressFn = null;
let readyPromise = null;

// 係を捨てる。次の loadEngine で作り直す（失敗したままにすると、電波が戻っても使えないため）
function dropWorker(error) {
  if (worker) worker.terminate();
  worker = null;
  readyPromise = null;
  for (const w of waiting.values()) w.reject(error);
  waiting.clear();
}

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    if (!worker) { reject(new Error('AI の準備ができていません')); return; }
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
}

export function loadEngine(onProgress) {
  progressFn = onProgress || progressFn;
  if (readyPromise) return readyPromise;
  const mine = new Worker(new URL('./worker.js', import.meta.url));
  worker = mine;
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === 'progress') { if (progressFn) progressFn(m.value, m.note); return; }
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    if (m.ok) w.resolve(m.result); else w.reject(new Error(m.error));
  };
  let ready = false;
  worker.onerror = (e) => {
    console.error('worker.js', e.message);
    if (worker !== mine) return;
    dropWorker(new Error(ready ? 'AI が止まりました。もう一度お試しください' : 'AI の部品を読めませんでした。電波の良い所でもう一度お試しください'));
  };
  readyPromise = call({ type: 'init' }).then(
    (info) => { ready = true; return info; },
    (e) => {
      if (worker === mine) dropWorker(e);
      throw e;
    },
  );
  return readyPromise;
}

const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

// 14 の倍数に丸めた、モデルへ入れる大きさ
export function fitSize(srcW, srcH, longSide) {
  const scale = longSide / Math.max(srcW, srcH);
  const w = Math.max(PATCH * 4, Math.round((srcW * scale) / PATCH) * PATCH);
  const h = Math.max(PATCH * 4, Math.round((srcH * scale) / PATCH) * PATCH);
  return { w, h };
}

// source の rect（元画像のピクセル）を w×h にして特徴を取る
export async function embedRegion(source, rect, w, h) {
  canvas.width = w;
  canvas.height = h;
  ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  const rgba = new Uint8ClampedArray(data); // 複製を渡す
  return call({ type: 'embed', rgba, w, h }, [rgba.buffer]);
}
