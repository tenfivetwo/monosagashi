// 画面の動き。判定そのものは scan.js / matcher.js にある。
import { loadEngine } from './engine.js';
import { embedView, embedNegative, scanRegion, WHOLE_LONG } from './scan.js';
import { makeProfile } from './profile.js';
import { SENSITIVITY, thresholdFor, MAX_NEGATIVES } from './matcher.js';
import { listItems, getItem, saveItem, updateItem, deleteItem } from './store.js';
import { toBackup, parseBackup, backupFileName } from './backup.js';

const FULL = { x: 0, y: 0, w: 1, h: 1 };
const CENTER = { x: 0.22, y: 0.22, w: 0.56, h: 0.56 };
const CORNERS = [
  { x: 0, y: 0, w: 0.55, h: 0.55 }, { x: 0.45, y: 0, w: 0.55, h: 0.55 },
  { x: 0, y: 0.45, w: 0.55, h: 0.55 }, { x: 0.45, y: 0.45, w: 0.55, h: 0.55 },
];
const MAX_PHOTOS = 6; // 自分で撮る写真
const MAX_LEARNED = 4; // 「これだ！」で覚える、見つかったときの姿（古いものから入れ替える）
const PHOTO_LONG = 1024;

const $ = (id) => document.getElementById(id);
const screens = ['home', 'register', 'shoot', 'crop', 'search'];
let moves = 0; // 画面を移った回数。待っている間に別の画面へ移ったかを見分ける
function show(name) {
  moves++;
  for (const s of screens) $(s).hidden = s !== name;
}

let toastTimer = 0;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureEngine() {
  const el = $('loading');
  const timer = setTimeout(() => { el.hidden = false; }, 200);
  try {
    return await loadEngine((p, note) => {
      $('loadingBar').style.width = Math.round(p * 100) + '%';
      $('loadingText').textContent = note === 'prepare' ? 'AI を起動しています…' : 'AI を準備しています… ' + Math.round(p * 100) + '%';
    });
  } finally {
    clearTimeout(timer);
    el.hidden = true;
  }
}

// ---------- 一覧 ----------
function renderHome() {
  show('home');
  return refreshHome();
}

let homeTurn = 0;
async function refreshHome() {
  const turn = ++homeTurn;
  dropPrepared();
  const items = await listItems();
  if (turn !== homeTurn) return;
  const ul = $('items');
  ul.textContent = '';
  $('empty').hidden = items.length > 0;
  for (const item of items) {
    const li = document.createElement('li');
    li.className = 'item';
    const img = document.createElement('img');
    img.alt = '';
    // 写真がこわれていても、その品物だけ絵なしで出す
    const first = item.photos.find((p) => p && p.blob instanceof Blob);
    if (first) {
      img.src = URL.createObjectURL(first.blob);
      img.onload = () => URL.revokeObjectURL(img.src);
      img.onerror = () => { URL.revokeObjectURL(img.src); img.removeAttribute('src'); };
    }
    const body = document.createElement('div');
    body.className = 'itemBody';
    const name = document.createElement('div');
    name.className = 'itemName';
    name.textContent = item.name;
    const sub = document.createElement('div');
    sub.className = 'itemSub';
    const learned = item.photos.filter((p) => p && p.learned).length;
    sub.textContent = '写真 ' + (item.photos.length - learned) + ' 枚' + (learned ? '・覚えた姿 ' + learned + ' 枚' : '');
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'link';
    edit.textContent = '写真を足す・直す';
    edit.onclick = () => startEdit(item.id);
    body.append(name, sub, edit);
    img.onclick = () => startEdit(item.id);
    const actions = document.createElement('div');
    actions.className = 'itemActions';
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'plain danger';
    del.textContent = '×';
    del.setAttribute('aria-label', item.name + ' を削除');
    del.onclick = async () => {
      if (!window.confirm('「' + item.name + '」を削除しますか？')) return;
      await deleteItem(item.id);
      refreshHome();
    };
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'primary';
    go.textContent = '探す';
    go.onclick = () => startSearch(item.id);
    actions.append(del, go);
    li.append(img, body, actions);
    ul.append(li);
  }
}

// ---------- 登録 ----------
// photos は画面に並べる写真、removed は外した登録済みの写真の目印（photoKey）
let draft = null;

function startRegister() {
  draft = { item: null, photos: [], removed: [], changed: false, saving: false };
  $('regTitle').textContent = '品物の登録';
  $('regName').value = '';
  renderDraft();
  show('register');
}

// 登録済みの品物に写真を足す・外す。前からある写真の読み取り結果はそのまま使う
async function startEdit(id) {
  const from = moves;
  const item = await getItem(id);
  if (!item) { toast('品物が見つかりません。'); return; }
  const photos = [];
  for (const p of item.photos) {
    let thumb = '';
    try {
      const bmp = await createImageBitmap(p.blob);
      thumb = makeThumb(bmp, bmp.width, bmp.height, p.box);
      bmp.close();
    } catch { /* 見本が作れなくても続ける */ }
    photos.push({ saved: p, thumb, learned: !!p.learned });
  }
  if (from !== moves) return; // 待っている間に別の画面へ移った
  draft = { item, photos, removed: [], changed: false, saving: false };
  $('regTitle').textContent = '写真を足す・直す';
  $('regName').value = item.name;
  renderDraft();
  show('register');
}

// 登録済みの写真を見分ける目印。読み直した品物の中から、外した写真を探すのに使う
function photoKey(p) {
  const { x, y, w, h } = p.box;
  return [p.blob ? p.blob.size : 0, x, y, w, h, p.at || 0].join('|');
}

function renderDraft() {
  const { saving } = draft;
  const wrap = $('regPhotos');
  wrap.textContent = '';
  draft.photos.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'thumb';
    const img = document.createElement('img');
    img.alt = (i + 1) + '枚目' + (p.learned ? '（見つけたときに覚えた姿）' : '');
    if (p.thumb) img.src = p.thumb;
    if (p.learned) {
      d.classList.add('learned');
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = '覚えた';
      d.append(tag);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.textContent = '×';
    x.setAttribute('aria-label', (i + 1) + '枚目を外す');
    x.disabled = saving;
    x.onclick = () => {
      if (p.saved) draft.removed.push(photoKey(p.saved));
      draft.photos.splice(i, 1);
      draft.changed = true;
      renderDraft();
    };
    d.append(img, x);
    wrap.append(d);
  });
  const learned = draft.photos.filter((p) => p.learned).length;
  const n = draft.photos.length - learned; // 自分で撮った写真の数
  const added = draft.photos.filter((p) => !p.saved).length;
  // 読み取り中は、保存する中身と画面がずれないように全部止める
  $('regBack').disabled = saving;
  $('regName').disabled = saving;
  $('regSave').disabled = saving || draft.photos.length === 0;
  $('regCamera').disabled = saving || n >= MAX_PHOTOS;
  $('regPick').disabled = saving || n >= MAX_PHOTOS;
  $('regLearned').hidden = learned === 0;
  $('regHint').textContent = n >= MAX_PHOTOS
    ? '写真は ' + MAX_PHOTOS + ' 枚までです。足すときは、どれかを × で外してください。'
    : n === 0
      ? '違う向きから3〜5枚撮っておくと、どの向きで転がっていても見つけやすくなります。'
      : n < 3
        ? 'あと ' + (3 - n) + ' 枚、別の向きから撮ると見つけやすくなります（1枚でも保存はできます）。'
        : draft.item && added === 0
          ? '今は ' + n + ' 枚です。まだ撮っていない向きや、置きそうな場所の明るさで撮って足せます。'
          : n + ' 枚撮りました。';
}

// カメラ
let stream = null;
let torchOn = false;

function stopTracks(s) { for (const t of s.getTracks()) t.stop(); }

// wanted()：許可を待つ間に「やめる」などで要らなくなっていないか。要らなければ、開いたカメラだけ止めて null を返す
async function openCamera(video, wanted) {
  stopCamera();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('この環境ではカメラを使えません（https で開く必要があります）');
  }
  const mine = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  if (!wanted()) { stopTracks(mine); return null; }
  stopCamera();
  stream = mine;
  video.srcObject = mine;
  await video.play().catch(() => {});
  if (stream !== mine) return null;
  if (!wanted()) { stopCamera(); return null; }
  return mine;
}

function stopCamera() {
  if (stream) stopTracks(stream);
  stream = null;
  torchOn = false;
  $('torch').hidden = true;
  $('torch').textContent = 'ライト';
  $('shootVideo').srcObject = null;
  $('searchVideo').srcObject = null;
}

function cameraMessage(e) {
  if (e && e.name === 'NotAllowedError') return 'カメラの使用が許可されていません。ブラウザの設定で許可してください。';
  if (e && e.name === 'NotFoundError') return 'カメラが見つかりません。';
  return (e && e.message) || 'カメラを開けませんでした。';
}

async function openShoot() {
  show('shoot');
  const here = moves;
  const wanted = () => here === moves; // 「やめる」を押すと画面が移る
  try {
    await openCamera($('shootVideo'), wanted);
  } catch (e) {
    if (!wanted()) return;
    stopCamera();
    show('register');
    toast(cameraMessage(e) + ' 「写真を選ぶ」も使えます。');
  }
}

function shrinkToCanvas(source, srcW, srcH) {
  const s = Math.min(1, PHOTO_LONG / Math.max(srcW, srcH));
  const c = document.createElement('canvas');
  c.width = Math.round(srcW * s);
  c.height = Math.round(srcH * s);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}

// 枠の調整
let cropState = null;

function openCrop(photoCanvas) {
  cropState = {
    photo: photoCanvas,
    box: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    drag: null,
  };
  show('crop');
  layoutCrop();
}

// 空いている広さに合わせて絵の大きさを決める。スマホの向きが変わったときにも呼ぶ
function layoutCrop() {
  const { photo } = cropState;
  const c = $('cropCanvas');
  const page = c.parentElement;
  const maxW = Math.min(page.clientWidth - 32, 640);
  const full = page.clientHeight - 32;
  const withNote = full - $('cropNote').offsetHeight - 32;
  const maxH = Math.max(200, withNote >= 260 ? withNote : full); // 狭いときは絵を優先し、説明は下へ送る
  const s = Math.min(maxW / photo.width, maxH / photo.height);
  c.width = Math.max(1, Math.round(photo.width * s));
  c.height = Math.max(1, Math.round(photo.height * s));
  drawCrop();
}

function drawCrop() {
  const c = $('cropCanvas');
  const g = c.getContext('2d');
  const { photo, box } = cropState;
  g.drawImage(photo, 0, 0, c.width, c.height);
  const x = box.x * c.width;
  const y = box.y * c.height;
  const w = box.w * c.width;
  const h = box.h * c.height;
  g.fillStyle = 'rgba(0,0,0,.5)';
  g.fillRect(0, 0, c.width, y);
  g.fillRect(0, y + h, c.width, c.height - y - h);
  g.fillRect(0, y, x, h);
  g.fillRect(x + w, y, c.width - x - w, h);
  g.strokeStyle = '#f2b134';
  g.lineWidth = 3;
  g.strokeRect(x, y, w, h);
  g.fillStyle = '#f2b134';
  for (const [px, py] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
    g.beginPath();
    g.arc(px, py, 9, 0, Math.PI * 2);
    g.fill();
  }
}

function cropPointer(ev) {
  const c = $('cropCanvas');
  const r = c.getBoundingClientRect();
  return { x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height, r };
}

function setupCropEvents() {
  const c = $('cropCanvas');
  c.addEventListener('pointerdown', (ev) => {
    if (!cropState) return;
    const p = cropPointer(ev);
    const { box } = cropState;
    const tx = 32 / p.r.width;
    const ty = 32 / p.r.height;
    const corners = [
      ['nw', box.x, box.y], ['ne', box.x + box.w, box.y],
      ['sw', box.x, box.y + box.h], ['se', box.x + box.w, box.y + box.h],
    ];
    let mode = null;
    for (const [m, cx, cy] of corners) {
      if (Math.abs(p.x - cx) < tx && Math.abs(p.y - cy) < ty) { mode = m; break; }
    }
    if (!mode && p.x > box.x && p.x < box.x + box.w && p.y > box.y && p.y < box.y + box.h) mode = 'move';
    if (!mode) {
      // 枠の外を押したら、そこから新しい枠を引く
      cropState.box = { x: p.x, y: p.y, w: 0.001, h: 0.001 };
      mode = 'se';
    }
    cropState.drag = { mode, sx: p.x, sy: p.y, start: { ...cropState.box } };
    c.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  c.addEventListener('pointermove', (ev) => {
    if (!cropState || !cropState.drag) return;
    const p = cropPointer(ev);
    const { mode, sx, sy, start } = cropState.drag;
    const dx = p.x - sx;
    const dy = p.y - sy;
    let x0 = start.x;
    let y0 = start.y;
    let x1 = start.x + start.w;
    let y1 = start.y + start.h;
    if (mode === 'move') {
      const nx = Math.min(1 - start.w, Math.max(0, start.x + dx));
      const ny = Math.min(1 - start.h, Math.max(0, start.y + dy));
      cropState.box = { x: nx, y: ny, w: start.w, h: start.h };
    } else {
      if (mode.includes('w')) x0 += dx;
      if (mode.includes('e')) x1 += dx;
      if (mode.includes('n')) y0 += dy;
      if (mode.includes('s')) y1 += dy;
      x0 = Math.max(0, Math.min(1, x0));
      x1 = Math.max(0, Math.min(1, x1));
      y0 = Math.max(0, Math.min(1, y0));
      y1 = Math.max(0, Math.min(1, y1));
      const w = Math.max(0.02, Math.abs(x1 - x0));
      const h = Math.max(0.02, Math.abs(y1 - y0));
      cropState.box = { x: Math.min(x0, x1, 1 - w), y: Math.min(y0, y1, 1 - h), w, h };
    }
    drawCrop();
  });
  const end = () => { if (cropState) cropState.drag = null; };
  c.addEventListener('pointerup', end);
  c.addEventListener('pointercancel', end);
  window.addEventListener('resize', () => { if (cropState && !$('crop').hidden) layoutCrop(); });
}

function canvasToBlob(c, q) {
  return new Promise((resolve, reject) => {
    c.toBlob((blob) => { if (blob) resolve(blob); else reject(new Error('写真を作れませんでした')); }, 'image/jpeg', q);
  });
}

// 枠のあたりを正方形に切り抜いた小さな見本
function makeThumb(source, srcW, srcH, box) {
  const t = document.createElement('canvas');
  t.width = 168;
  t.height = 168;
  const side = Math.max(box.w * srcW, box.h * srcH);
  const sx = box.x * srcW + (box.w * srcW - side) / 2;
  const sy = box.y * srcH + (box.h * srcH - side) / 2;
  const tg = t.getContext('2d');
  tg.fillStyle = '#000';
  tg.fillRect(0, 0, 168, 168);
  tg.drawImage(source, sx, sy, side, side, 0, 0, 168, 168);
  return t.toDataURL('image/jpeg', 0.8);
}

function acceptCrop() {
  if (!cropState || !draft) return;
  const { photo, box } = cropState;
  if (box.w * photo.width < 28 || box.h * photo.height < 28) {
    toast('枠が小さすぎます。もう少し広げてください。');
    return;
  }
  draft.photos.push({ canvas: photo, box: { ...box }, thumb: makeThumb(photo, photo.width, photo.height, box) });
  draft.changed = true;
  cropState = null;
  renderDraft();
  show('register');
}

async function saveDraft() {
  const my = draft;
  if (!my || my.saving || my.photos.length === 0) return;
  const btn = $('regSave');
  const old = my.item;
  const typed = $('regName').value.trim();
  my.saving = true;
  renderDraft();
  try {
    await ensureEngine();
    btn.textContent = '読み取り中…';
    const fresh = my.photos.filter((p) => !p.saved);
    const views = [];
    const photos = [];
    for (const p of fresh) {
      btn.textContent = '読み取り中… ' + (photos.length + 1) + '/' + fresh.length;
      views.push(await embedView(p.canvas, p.box));
      photos.push({ blob: await canvasToBlob(p.canvas, 0.85), box: p.box, w: p.canvas.width, h: p.canvas.height });
    }
    if (old) {
      // 開いてから保存するまでに「これだ！」や「違う」で増えた分を消さないよう、今の内容に、変えた所だけを当てる
      const saved = await updateItem(old.id, (now) => {
        const nextPhotos = [...now.photos];
        const nextViews = [...now.views];
        for (const key of my.removed) {
          const i = nextPhotos.findIndex((p) => photoKey(p) === key);
          if (i < 0) continue;
          nextPhotos.splice(i, 1);
          nextViews.splice(i, 1);
        }
        return {
          ...now,
          name: typed && typed !== old.name ? typed : now.name,
          photos: [...nextPhotos, ...photos],
          views: [...nextViews, ...views],
        };
      });
      if (!saved) throw new Error('この品物は、もう削除されています');
      toast('「' + saved.name + '」の写真を ' + saved.photos.length + ' 枚にしました。');
    } else {
      await saveItem({
        id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8),
        name: typed || '品物 ' + new Date().toLocaleDateString('ja-JP'),
        createdAt: Date.now(), photos, views, negatives: [],
      });
    }
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* 任意 */ }
    draft = null;
    renderHome().catch((e) => toast('一覧を出せませんでした：' + e.message));
  } catch (e) {
    toast('保存できませんでした：' + e.message);
  } finally {
    my.saving = false;
    btn.textContent = '保存する';
    if (draft === my) renderDraft();
    else $('regBack').disabled = $('regName').disabled = false;
  }
}

// ---------- 探す ----------
let session = null;
let audio = null;

function beep(freq, ms) {
  try {
    if (!audio) return;
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.frequency.value = freq;
    g.gain.value = 0.18;
    o.connect(g).connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + ms / 1000);
  } catch { /* 音が出なくても続ける */ }
}

// 判定役（matcher.js）は、覚えた姿がまだないときだけ使う（試験でその方が良かったため）
function useHead(item) { return !item.photos.some((p) => p.learned); }

async function startSearch(id) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) { audio = audio || new Ctx(); audio.resume(); }
  } catch { audio = null; }
  stopSession(); // 素早く2回押したときなど、前の探索が残らないように
  const my = {
    item: null,
    running: true,
    sheet: false, // 「これですか？」を出している
    still: false, // 「写真で試す」の写真を出している
    stillTurn: 0,
    cameraFailed: false,
    broken: false, // AI がエラーで止まった
    stream: null,
    openedAt: 0,
    sens: session ? session.sens : 'mid',
    long: WHOLE_LONG,
    slow: [],
    count: 0,
    history: [],
    scores: [],
    profile: null,
    wantWake: false,
    wake: null,
    current: null,
    foundFrame: null,
  };
  session = my;
  show('search');
  $('searchName').textContent = '';
  $('status').textContent = '準備中…';
  $('found').hidden = true;
  $('stillCanvas').hidden = true;
  $('searchVideo').hidden = false;
  $('meterBar').style.width = '0';
  updateCamBack(my);
  clearOverlay();
  markSens();

  try {
    const item = await getItem(id);
    if (!my.running) return;
    if (!item) { toast('品物が見つかりません。'); endSearch(); return; }
    my.item = item;
    $('searchName').textContent = item.name + ' を探す';
    await ensureEngine();
    if (!my.running) return;
    my.profile = await profileOf(item);
  } catch (e) {
    if (my.running) $('status').textContent = 'AI を準備できませんでした：' + e.message;
    return;
  }
  if (my.running) loop(my);
}

function profileOf(item) {
  if (item.views.length === 0) return Promise.reject(new Error('この品物の写真の読み取り結果がありません'));
  return makeProfile(item.views, item.negatives, { head: useHead(item) });
}

// 探索を1つ止める。カメラと、画面を消さない設定は、その探索が持っている分だけを片づける
function stopSession() {
  const my = session;
  if (!my || !my.running) return;
  my.running = false;
  if (my.wake) my.wake.release().catch(() => {});
  my.wake = null;
  if (my.stream && my.stream === stream) stopCamera();
  my.stream = null;
}

function endSearch() {
  stopSession();
  clearOverlay();
  renderHome();
}

// 画面を消さない設定。アプリから離れると外れるので、戻ったときにも呼ぶ
async function holdWake(my) {
  if (!navigator.wakeLock || !my.running || (my.wake && my.wake.released === false)) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!my.running) { lock.release().catch(() => {}); return; }
    const old = my.wake;
    my.wake = lock;
    if (old && old !== lock) old.release().catch(() => {});
  } catch { /* 任意 */ }
}

async function openSearchCamera(my) {
  try {
    const mine = await openCamera($('searchVideo'), () => my.running);
    if (!mine || !my.running) return;
    my.stream = mine;
    my.openedAt = performance.now();
    setupTorch();
    my.wantWake = true;
    holdWake(my);
    if (!my.still && !my.sheet) $('status').textContent = 'ゆっくり動かしてください';
  } catch (e) {
    if (my.running) cameraFailed(my, cameraMessage(e));
  }
}

function cameraFailed(my, message) {
  my.cameraFailed = true;
  my.stream = null;
  if (!my.still && !my.sheet) $('status').textContent = message + ' 「写真で試す」も使えます。';
  updateCamBack(my);
}

function updateCamBack(my) {
  const btn = $('camBack');
  btn.hidden = !(my.still || my.cameraFailed || my.broken);
  btn.textContent = my.still ? 'カメラに戻る' : my.broken ? 'もう一度調べる' : 'カメラを開き直す';
}

// 「写真で試す」の写真を片づけて、カメラの映像に戻る（カメラやAIが止まっていれば、やり直す）
async function backToCamera() {
  const my = session;
  if (!my || !my.running || !my.profile) return;
  my.stillTurn++; // 写真を調べている途中なら、やめさせる
  my.still = false;
  my.sheet = false;
  my.cameraFailed = false;
  my.history = [];
  $('stillCanvas').hidden = true;
  $('searchVideo').hidden = false;
  $('meterBar').style.width = '0';
  $('status').textContent = my.stream ? 'ゆっくり動かしてください' : '準備中…';
  clearOverlay();
  if (my.broken) {
    try { await ensureEngine(); } catch (e) {
      if (my.running) $('status').textContent = 'AI を準備できませんでした：' + e.message;
      return;
    }
    if (!my.running || !my.broken) return;
    my.broken = false;
    loop(my);
  }
  updateCamBack(my);
}

function markSens() {
  for (const b of document.querySelectorAll('.seg button')) {
    b.classList.toggle('on', session && b.dataset.sens === session.sens);
  }
}

function setupTorch() {
  const btn = $('torch');
  btn.hidden = true;
  if (!stream) return;
  const track = stream.getVideoTracks()[0];
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  if (caps.torch) btn.hidden = false;
}

async function toggleTorch() {
  if (!stream) return;
  const mine = stream;
  const want = !torchOn;
  const btn = $('torch');
  btn.disabled = true;
  try {
    await mine.getVideoTracks()[0].applyConstraints({ advanced: [{ torch: want }] });
    if (stream !== mine) return; // 待っている間にカメラを閉じた
    torchOn = want;
    btn.textContent = torchOn ? 'ライト消' : 'ライト';
  } catch { toast('ライトを切り替えられませんでした。'); } finally { btn.disabled = false; }
}

const snap = document.createElement('canvas');

function takeSnapshot(video) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const s = Math.min(1, 1280 / Math.max(vw, vh));
  snap.width = Math.round(vw * s);
  snap.height = Math.round(vh * s);
  snap.getContext('2d').drawImage(video, 0, 0, snap.width, snap.height);
  return snap;
}

// カメラが開いているかを確かめる。開いていなければ開き、すぐ調べられるときだけ true を返す
async function cameraReady(my) {
  const track = my.stream && my.stream.getVideoTracks()[0];
  if (track && track.readyState !== 'ended') return true;
  if (my.cameraFailed) { await sleep(200); return false; }
  if (my.stream) {
    // 途中でカメラが止まった（別のアプリに使われた、など）。最後の1枚を調べ続けないよう、開き直す
    if (document.visibilityState !== 'visible') { await sleep(300); return false; }
    clearOverlay();
    $('meterBar').style.width = '0';
    if (performance.now() - my.openedAt < 3000) { cameraFailed(my, 'カメラが止まりました。'); return false; }
    $('status').textContent = 'カメラが止まったので、開き直しています…';
    my.history = [];
    my.stream = null;
  }
  await openSearchCamera(my);
  return false;
}

async function loop(my) {
  const video = $('searchVideo');
  let tick = 0;
  while (my.running) {
    if (my.sheet || my.still) { await sleep(120); continue; }
    if (!(await cameraReady(my))) continue;
    if (video.readyState < 2 || !video.videoWidth) { await sleep(120); continue; }
    const frame = takeSnapshot(video);
    const region = tick++ % 2 === 0 ? FULL : CENTER;
    let scan;
    try {
      scan = await scanRegion(frame, region, my.profile, {
        longSide: my.long,
        maxCandidates: region === FULL && my.long === WHOLE_LONG ? 2 : 1,
      });
    } catch (e) {
      if (!my.running) return;
      my.broken = true;
      if (!my.still) $('status').textContent = '判定でエラーが起きました：' + e.message;
      updateCamBack(my);
      return;
    }
    if (!my.running) return;
    if (my.sheet || my.still) continue; // 調べている間に「写真で試す」へ移った。この結果は使わない
    my.count++;
    adaptSpeed(my, scan.ms);
    drawScan(scan, video.videoWidth, video.videoHeight, 'cover');
    judge(my, scan, frame);
    await sleep(20);
  }
}

// 遅い端末では入力を小さくして、かざす動きに付いていけるようにする。
// 始めの1回だけ遅い、ということがよくあるので、新しい6回のうち3回遅かったときだけ下げる
function adaptSpeed(my, ms) {
  my.slow.push(ms > 2600);
  if (my.slow.length > 6) my.slow.shift();
  if (my.long <= 252 || my.slow.filter(Boolean).length < 3) return;
  my.long = my.long > 294 ? 294 : 252;
  my.slow = [];
}

function judge(my, scan, frame) {
  const conf = SENSITIVITY[my.sens];
  const top = scan.results[0];
  const threshold = thresholdFor(my.sens, my.scores);
  const isHit = top && top.score >= threshold;
  if (top) {
    my.scores.push(top.score);
    if (my.scores.length > 30) my.scores.shift();
  }
  my.history.push(isHit ? { center: top.center, score: top.score } : null);
  if (my.history.length > 5) my.history.shift();

  const level = top ? Math.max(0, Math.min(1, (top.score - (threshold - 0.14)) / 0.14)) : 0;
  $('meterBar').style.width = Math.round(level * 100) + '%';

  if (!isHit) {
    const secs = (scan.ms / 1000).toFixed(1);
    $('status').textContent = 'ゆっくり動かしてください（' + my.count + ' 回調べました・1回 ' + secs + ' 秒）';
    return;
  }
  // 少し前にも近い場所で反応していれば「見つかった」とする
  const near = my.history.filter((h) => h && Math.hypot(h.center.x - top.center.x, h.center.y - top.center.y) < 0.35);
  if (near.length >= conf.need) {
    showFound(my, top, frame);
  } else {
    beep(660, 70);
    $('status').textContent = '怪しい物があります。そのまま映してください';
    drawBox(top.box, frame.width, frame.height, 'cover', '#f2b134');
  }
}

function showFound(my, top, frame) {
  my.sheet = true;
  my.current = top;
  // 印を描く前の映像を取っておく（「これだ！」で覚える・「違う」で覚えるときに使う）
  const clean = document.createElement('canvas');
  clean.width = frame.width;
  clean.height = frame.height;
  clean.getContext('2d').drawImage(frame, 0, 0);
  my.foundFrame = clean;
  try { if (navigator.vibrate) navigator.vibrate([120, 60, 120]); } catch { /* 任意 */ }
  beep(880, 120);
  setTimeout(() => beep(1175, 160), 140);
  const c = $('foundCanvas');
  c.width = frame.width;
  c.height = frame.height;
  const g = c.getContext('2d');
  g.drawImage(frame, 0, 0);
  g.strokeStyle = '#38c172';
  g.lineWidth = Math.max(4, frame.width / 160);
  g.strokeRect(top.box.x * frame.width, top.box.y * frame.height, top.box.w * frame.width, top.box.h * frame.height);
  $('foundNote').textContent = '枠の中をよく見てください。違うときは「違う」を押すと、同じ物に反応しにくくなります。';
  $('found').hidden = false;
  $('status').textContent = '見つかったかもしれません';
}

async function answerNo() {
  const my = session;
  if (!my || !my.running) return;
  $('found').hidden = true;
  const { current, foundFrame, stillTurn } = my;
  my.current = null;
  if (current) {
    // この枠のあたりを「違う物」として覚える（次回の探索にも残す）
    $('status').textContent = '違う物として覚えています…';
    try {
      const negative = await embedNegative(foundFrame || $('foundCanvas'), current.box);
      const add = (item) => ({ ...item, negatives: [...item.negatives, negative].slice(-MAX_NEGATIVES) });
      let item = add(my.item);
      try {
        // 今の内容に足す（探し始めたあとに増えた写真などを消さないため）。削除された品物は作り直さない
        item = (await updateItem(my.item.id, add)) || item;
      } catch { /* 保存できなくても、この探索では使う */ }
      if (!my.running) return;
      my.profile = await profileOf(item);
      my.item = item;
    } catch { /* 覚えられなくても探索は続ける */ }
  }
  if (!my.running || my.stillTurn !== stillTurn) return; // 待っている間に、やめたか、別の写真を選んだ
  my.history = [];
  my.sheet = false;
  clearOverlay();
  // 写真で試していたときは、写真のまま止めておく（裏でカメラの判定を始めない）
  $('status').textContent = my.still ? '違う物として覚えました。別の写真で試すか、カメラに戻れます' : 'ゆっくり動かしてください';
}

// 「これだ！」のとき、見つかったときの姿を見本に足す。部屋の明るさや遠さで映った姿なので、次に探すときの手がかりになる
async function learnFound(my) {
  const top = my.current;
  const frame = my.foundFrame;
  if (!top || !frame) return false;
  const view = await embedView(frame, top.box);
  const blob = await canvasToBlob(frame, 0.85);
  const saved = await updateItem(my.item.id, (item) => {
    const photos = [...item.photos, { blob, box: { ...top.box }, w: frame.width, h: frame.height, learned: true, at: Date.now() }];
    const views = [...item.views, view];
    while (photos.filter((p) => p.learned).length > MAX_LEARNED) {
      const i = photos.findIndex((p) => p.learned);
      photos.splice(i, 1);
      views.splice(i, 1);
    }
    return { ...item, photos, views };
  });
  return !!saved;
}

// ---------- 写真で試す（カメラがないPCでも確かめられる） ----------
async function tryStill(file) {
  const my = session;
  if (!my || !my.running) return;
  if (!my.profile) { toast('まだ準備中です。少し待ってから選んでください。'); return; }
  const turn = ++my.stillTurn;
  const current = () => my.running && my.stillTurn === turn; // やめた・別の写真を選んだ・カメラに戻った、でないか
  const before = my.still;
  const beforeText = $('status').textContent;
  my.still = true; // 読んでいる間に、カメラの判定が割り込まないように
  my.sheet = false;
  my.current = null;
  $('found').hidden = true;
  let still;
  try {
    still = await pickerToCanvas(file);
  } catch {
    if (!current()) return;
    my.still = before;
    $('status').textContent = before ? 'その写真は読めませんでした' : beforeText;
    toast('その写真は読めませんでした。');
    return;
  }
  if (!current()) return;
  const view = $('stillCanvas');
  view.width = still.width;
  view.height = still.height;
  view.getContext('2d').drawImage(still, 0, 0);
  view.hidden = false;
  $('searchVideo').hidden = true;
  updateCamBack(my);
  clearOverlay();
  const threshold = SENSITIVITY[my.sens].fixed;
  let best = null;
  const regions = [FULL, ...CORNERS];
  try {
    for (let i = 0; i < regions.length; i++) {
      $('status').textContent = '調べています… ' + (i + 1) + '/' + regions.length;
      $('meterBar').style.width = Math.round(((i + 1) / regions.length) * 100) + '%';
      const scan = await scanRegion(still, regions[i], my.profile, { maxCandidates: 2 });
      if (!current()) return;
      if (i === 0) drawScan(scan, still.width, still.height, 'contain');
      if (scan.results[0] && (!best || scan.results[0].score > best.score)) best = scan.results[0];
    }
  } catch (e) {
    if (current()) $('status').textContent = '判定でエラーが起きました：' + e.message;
    return;
  }
  if (best && best.score >= threshold) {
    drawBox(best.box, still.width, still.height, 'contain', '#38c172');
    showFound(my, best, still);
  } else {
    if (best) drawBox(best.box, still.width, still.height, 'contain', 'rgba(255,255,255,.6)');
    $('status').textContent = 'この写真には見つかりませんでした';
  }
}

// ---------- バックアップ ----------
// 書き出す中身を作るのに時間がかかると、押した操作とみなされなくなり、共有の画面を開けないことがある。
// そのときは作ったファイルを取っておき、もう一度押してもらう
let prepared = null;
function dropPrepared() {
  prepared = null;
  $('exportBtn').textContent = 'ファイルに書き出す';
}

async function exportBackup() {
  const btn = $('exportBtn');
  btn.disabled = true;
  try {
    if (!prepared) {
      const items = await listItems();
      if (items.length === 0) { toast('まだ品物が登録されていません。'); return; }
      btn.textContent = '準備しています…';
      const { data, skipped } = await toBackup(items, getItem);
      if (data.items.length === 0) throw new Error('写真を読めませんでした');
      prepared = {
        file: new File([JSON.stringify(data)], backupFileName(), { type: 'application/json' }),
        note: data.items.length + ' 件',
        warn: skipped ? '（読めない写真 ' + skipped + ' 枚は入っていません）' : '',
      };
    }
    const ready = prepared; // 一覧の描き直しで prepared が消えても続けられるように
    const { file, note, warn } = ready;
    // スマホでは共有の画面から保存先（ファイル・ドライブなど）を選べる。使えないときはダウンロード
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: '物探しカメラのバックアップ' });
        dropPrepared();
        toast(note + 'を書き出しました。' + warn);
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') { dropPrepared(); return; } // やめた
        if (e && e.name === 'NotAllowedError' && !ready.asked) {
          ready.asked = true;
          prepared = ready;
          btn.textContent = '保存先を選ぶ';
          toast('準備ができました。「保存先を選ぶ」を押してください。');
          return;
        }
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = file.name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    dropPrepared();
    toast(note + 'を「' + file.name + '」に書き出しました。' + warn);
  } catch (e) {
    dropPrepared();
    toast('書き出せませんでした：' + e.message);
  } finally {
    btn.disabled = false;
  }
}

async function importBackup(file) {
  let items;
  try {
    items = parseBackup(await file.text());
  } catch (e) {
    toast('戻せませんでした：' + e.message);
    return;
  }
  if (items.length === 0) { toast('ファイルに品物が入っていません。'); return; }
  const now = await listItems();
  const same = items.filter((it) => now.some((n) => n.id === it.id)).length;
  const msg = items.length + ' 件の品物を戻します。'
    + (same ? '\nそのうち ' + same + ' 件は今もあるので、ファイルの内容で置き換えます。' : '')
    + '\n写真を AI で読み取り直すので、少し時間がかかります。';
  if (!window.confirm(msg)) return;
  const total = items.reduce((n, it) => n + it.photos.length, 0);
  let done = 0;
  let restored = 0;
  let skipped = 0; // 開けなかった写真。その写真だけ飛ばして、ほかは戻す
  try {
    await ensureEngine();
    $('loading').hidden = false;
    for (const it of items) {
      const photos = [];
      const views = [];
      for (const p of it.photos) {
        $('loadingText').textContent = '戻しています… ' + (done + 1) + '/' + total + ' 枚';
        $('loadingBar').style.width = Math.round((done / total) * 100) + '%';
        done++;
        const bmp = await createImageBitmap(p.blob).catch(() => null);
        if (!bmp) { skipped++; continue; }
        try {
          views.push(await embedView(bmp, p.box));
          photos.push(p);
        } finally {
          bmp.close();
        }
      }
      if (photos.length === 0) continue;
      await saveItem({ ...it, photos, views });
      restored++;
    }
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* 任意 */ }
    toast(restored + ' 件の品物を戻しました。' + (skipped ? '（開けない写真 ' + skipped + ' 枚は飛ばしました）' : ''));
  } catch (e) {
    toast('途中で止まりました（' + items.length + ' 件のうち ' + restored + ' 件は戻しました）：' + e.message);
  } finally {
    $('loading').hidden = true;
    renderHome();
  }
}

// ---------- 重ね描き ----------
function overlayContext() {
  const c = $('overlay');
  const w = c.clientWidth;
  const h = c.clientHeight;
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  return c.getContext('2d');
}

function clearOverlay() {
  const c = $('overlay');
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
}

function mapper(srcW, srcH, fit) {
  const c = $('overlay');
  const s = fit === 'cover' ? Math.max(c.clientWidth / srcW, c.clientHeight / srcH) : Math.min(c.clientWidth / srcW, c.clientHeight / srcH);
  const dw = srcW * s;
  const dh = srcH * s;
  const ox = (c.clientWidth - dw) / 2;
  const oy = (c.clientHeight - dh) / 2;
  return { x: (n) => ox + n * dw, y: (n) => oy + n * dh, sw: dw, sh: dh };
}

// 似ている所を薄い点で見せる（調べている感じを出す）
function drawScan(scan, srcW, srcH, fit) {
  const g = overlayContext();
  g.clearRect(0, 0, g.canvas.width, g.canvas.height);
  const m = mapper(srcW, srcH, fit);
  const { map, gw, gh, region } = scan;
  let mean = 0;
  for (const v of map) mean += v;
  mean /= map.length;
  let vari = 0;
  for (const v of map) vari += (v - mean) * (v - mean);
  const sd = Math.sqrt(vari / map.length) || 1e-6;
  for (let y = 0; y < gh; y++) {
    for (let x = 0; x < gw; x++) {
      const z = (map[y * gw + x] - mean) / sd;
      if (z < 1.6) continue;
      const a = Math.min(0.6, (z - 1.6) * 0.3);
      const nx = region.x + ((x + 0.5) / gw) * region.w;
      const ny = region.y + ((y + 0.5) / gh) * region.h;
      g.fillStyle = 'rgba(242,177,52,' + a.toFixed(2) + ')';
      g.beginPath();
      g.arc(m.x(nx), m.y(ny), 5, 0, Math.PI * 2);
      g.fill();
    }
  }
}

function drawBox(box, srcW, srcH, fit, color) {
  const g = overlayContext();
  const m = mapper(srcW, srcH, fit);
  g.strokeStyle = color;
  g.lineWidth = 4;
  g.strokeRect(m.x(box.x), m.y(box.y), box.w * m.sw, box.h * m.sh);
}

// ---------- ボタンの結び付け ----------
function pickerToCanvas(file) {
  return createImageBitmap(file).then((bmp) => {
    const c = shrinkToCanvas(bmp, bmp.width, bmp.height);
    bmp.close();
    return c;
  });
}

function bind() {
  $('addBtn').onclick = startRegister;
  $('exportBtn').onclick = exportBackup;
  $('importBtn').onclick = () => $('importFile').click();
  $('importFile').onchange = (ev) => {
    const f = ev.target.files[0];
    ev.target.value = '';
    if (f) importBackup(f);
  };
  $('regBack').onclick = () => {
    if (draft && draft.changed && !window.confirm(draft.item ? '足した写真・外した写真を取り消して戻りますか？' : '撮った写真を捨てて戻りますか？')) return;
    draft = null;
    renderHome();
  };
  $('regCamera').onclick = openShoot;
  $('regPick').onclick = () => $('regFile').click();
  $('regFile').onchange = async (ev) => {
    const f = ev.target.files[0];
    ev.target.value = '';
    if (!f) return;
    const from = moves;
    try {
      const c = await pickerToCanvas(f);
      if (from === moves && draft && !draft.saving) openCrop(c); // 待っている間に戻っていたら開かない
    } catch { if (from === moves) toast('その写真は読めませんでした。'); }
  };
  $('regSave').onclick = saveDraft;
  $('shootBack').onclick = () => { stopCamera(); show('register'); };
  $('shutter').onclick = () => {
    const v = $('shootVideo');
    if (!v.videoWidth) return;
    const c = shrinkToCanvas(v, v.videoWidth, v.videoHeight);
    stopCamera();
    openCrop(c);
  };
  $('cropBack').onclick = () => { cropState = null; show('register'); };
  $('cropOk').onclick = acceptCrop;
  setupCropEvents();

  $('searchBack').onclick = endSearch;
  $('torch').onclick = toggleTorch;
  for (const b of document.querySelectorAll('.seg button')) {
    b.onclick = () => { if (session) { session.sens = b.dataset.sens; session.history = []; markSens(); } };
  }
  $('stillPick').onclick = () => $('stillFile').click();
  $('stillFile').onchange = (ev) => {
    const f = ev.target.files[0];
    ev.target.value = '';
    if (f) tryStill(f).catch((e) => toast('試せませんでした：' + e.message));
  };
  $('foundYes').onclick = async () => {
    const my = session;
    const name = my ? my.item.name : '';
    const learning = my && my.running ? learnFound(my).catch(() => false) : Promise.resolve(false);
    endSearch();
    toast('「' + name + '」が見つかりました！');
    if (await learning) {
      toast('「' + name + '」が見つかりました！ 見つかったときの姿を覚えました（次から見つけやすくなります）。');
      if (!$('home').hidden) refreshHome();
    }
  };
  $('foundNo').onclick = answerNo;
  $('camBack').onclick = backToCamera;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && session && session.running && session.wantWake) holdWake(session);
  });
}

bind();
renderHome().catch((e) => toast('起動できませんでした：' + e.message));

// 開発用（ブラウザの開発ツールから写真で試すときに使う）。本番の動きには影響しない
window.__monosagashi = { tryStill, pickerToCanvas, openCrop, acceptCrop, saveDraft, startRegister, startEdit, startSearch, learnFound, exportBackup, importBackup, session: () => session };
