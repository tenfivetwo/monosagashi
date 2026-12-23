// 登録した品物の保存（端末の中の IndexedDB）
//   items    … 名前・写真・枠（一覧に出すもの）
//   features … AI の読み取り結果（views）と「違う」の記録（negatives）。大きいので、使うときだけ読む
// 2026-12-23 より前は、全部を items に入れていた（版1）。その形のままの品物も読めるようにし、
// 一覧を出したあとで1件ずつ今の形へ移す。途中で止まっても（容量不足など）、前の形のまま使える。

const DB_NAME = 'monosagashi';
const DB_VERSION = 2;
const ITEMS = 'items';
const FEATURES = 'features';

function open() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const names = req.result.objectStoreNames;
      if (!names.contains(ITEMS)) req.result.createObjectStore(ITEMS, { keyPath: 'id' });
      if (!names.contains(FEATURES)) req.result.createObjectStore(FEATURES, { keyPath: 'id' });
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

// fn(items, features, done) の done に渡した値が、書き込みまで終わってから返る
async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    let result;
    let failed = null;
    const t = db.transaction(stores, mode);
    const guard = (cb) => (ev) => {
      try { cb(ev.target.result); } catch (e) { failed = e; t.abort(); }
    };
    t.oncomplete = () => { db.close(); resolve(result); };
    t.onabort = () => { db.close(); reject(failed || t.error || new Error('保存を取りやめました')); };
    try { fn(t, guard, (value) => { result = value; }); } catch (e) { failed = e; t.abort(); }
  });
}

const isOldForm = (row) => 'views' in row || 'negatives' in row;

function light(row) {
  const { views, negatives, ...rest } = row;
  return rest;
}

function join(row, features) {
  if (!row) return null;
  if (isOldForm(row)) return { ...row, views: row.views || [], negatives: row.negatives || [] };
  return { ...row, views: (features && features.views) || [], negatives: (features && features.negatives) || [] };
}

function putBoth(t, item) {
  t.objectStore(ITEMS).put(light(item));
  t.objectStore(FEATURES).put({ id: item.id, views: item.views || [], negatives: item.negatives || [] });
}

// 品物を読み、change(品物) が返した内容で書き直す。読んでから書くまでに、ほかの書き込みは割り込めない。
// 品物がないか、change が null を返したら、何も書かずに null を返す
export function updateItem(id, change) {
  return tx([ITEMS, FEATURES], 'readwrite', (t, guard, done) => {
    done(null);
    t.objectStore(ITEMS).get(id).onsuccess = guard((row) => {
      if (!row) return;
      t.objectStore(FEATURES).get(id).onsuccess = guard((features) => {
        const next = change(join(row, features));
        if (!next) return;
        putBoth(t, next);
        done(next);
      });
    });
  });
}

let moving = false;
async function moveOldForm(ids) {
  if (moving) return;
  moving = true;
  try {
    for (const id of ids) await updateItem(id, (item) => item);
  } catch { /* 移せなくても前の形のまま使える。次に一覧を出したときにまた試す */ } finally {
    moving = false;
  }
}

// 一覧に使う分だけ。views と negatives は入らない
export async function listItems() {
  const rows = await tx([ITEMS], 'readonly', (t, guard, done) => {
    t.objectStore(ITEMS).getAll().onsuccess = guard(done);
  });
  const old = rows.filter(isOldForm).map((r) => r.id);
  if (old.length > 0) moveOldForm(old);
  return rows.map(light).sort((a, b) => b.createdAt - a.createdAt);
}

export function getItem(id) {
  return tx([ITEMS, FEATURES], 'readonly', (t, guard, done) => {
    t.objectStore(ITEMS).get(id).onsuccess = guard((row) => {
      t.objectStore(FEATURES).get(id).onsuccess = guard((features) => done(join(row, features)));
    });
  });
}

export function saveItem(item) {
  return tx([ITEMS, FEATURES], 'readwrite', (t) => putBoth(t, item));
}

export function deleteItem(id) {
  return tx([ITEMS, FEATURES], 'readwrite', (t) => {
    t.objectStore(ITEMS).delete(id);
    t.objectStore(FEATURES).delete(id);
  });
}
