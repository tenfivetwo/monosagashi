// profile-worker.js への窓口。別スレッドを使えない環境では、その場で計算する。
import { buildProfile } from './matcher.js';

let worker = null;
let seq = 0;
const waiting = new Map();

function dropWorker() {
  if (worker) worker.terminate();
  worker = null;
  for (const w of waiting.values()) w.fallback();
  waiting.clear();
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./profile-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (ev) => {
    const w = waiting.get(ev.data.id);
    if (!w) return;
    waiting.delete(ev.data.id);
    if (ev.data.ok) w.resolve(ev.data.profile); else w.reject(new Error(ev.data.error));
  };
  worker.onerror = dropWorker;
  return worker;
}

export function makeProfile(views, negatives, opts) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const fallback = () => {
      try { resolve(buildProfile(views, negatives, opts)); } catch (e) { reject(e); }
    };
    waiting.set(id, { resolve, reject, fallback });
    try {
      getWorker().postMessage({ id, views, negatives, opts });
    } catch {
      waiting.delete(id);
      fallback();
    }
  });
}
