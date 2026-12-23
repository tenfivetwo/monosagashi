// 自分のサイトの応答に COOP/COEP を足す（複数スレッドで速く動かすため）。
// 通信がないときは、前回読んだ画面の部品で動くようにもする。
const CACHE = 'monosagashi-app-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function withHeaders(res) {
  if (res.status === 0) return res;
  const headers = new Headers(res.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// 控えを取る。容量不足などで取れなくても、画面を出すことには影響させない
async function keep(request, res) {
  try {
    const cache = await caches.open(CACHE);
    await cache.put(request, res);
    // アイコンなどの ?v= が上がったら、古い番号の控えを消す
    const url = new URL(request.url);
    if (!url.searchParams.has('v')) return;
    for (const old of await cache.keys(request, { ignoreSearch: true })) {
      const o = new URL(old.url);
      if (o.searchParams.has('v') && o.search !== url.search) await cache.delete(old);
    }
  } catch { /* 控えがなくても動く */ }
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const big = url.pathname.endsWith('.onnx'); // モデルは worker.js が別に保管する
    try {
      const res = await fetch(e.request);
      if (res.ok && !big) e.waitUntil(keep(e.request, res.clone()));
      return withHeaders(res);
    } catch (err) {
      const hit = await caches.match(e.request);
      if (hit) return withHeaders(hit);
      throw err;
    }
  })());
});
