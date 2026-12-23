// 手本作りと判定役の学習をする係。写真が多いと1秒ほどかかるので、画面が固まらないよう別スレッドで動かす。
import { buildProfile } from './matcher.js';

self.onmessage = (ev) => {
  const { id, views, negatives, opts } = ev.data;
  try {
    const profile = buildProfile(views, negatives, opts);
    const buffers = new Set();
    for (const a of [profile.cls, profile.fgAll, profile.bg, profile.negatives, profile.head && profile.head.w, ...profile.views.map((v) => v.fg)]) {
      if (a) buffers.add(a.buffer);
    }
    self.postMessage({ id, ok: true, profile }, [...buffers]);
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e && e.message ? e.message : e) });
  }
};
