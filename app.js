'use strict';
/* Gallery: local-first photo/video library (IndexedDB) + optional email-login cloud backup. */
const $ = (s) => document.querySelector(s);

// ================= IndexedDB =================
let _db;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('gallery', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('media', { keyPath: 'id' });   // metadata
      d.createObjectStore('thumbs');                      // id -> Blob
      d.createObjectStore('blobs');                       // id -> Blob (original)
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function tx(store, mode, fn) {
  return new Promise((res, rej) => {
    const t = _db.transaction(store, mode);
    const out = fn(t);
    t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
    t.onerror = t.onabort = () => rej(t.error);
  });
}
const dbAll = (s) => tx(s, 'readonly', (t) => t.objectStore(s).getAll());
const dbGet = (s, k) => tx(s, 'readonly', (t) => t.objectStore(s).get(k));
const dbPut = (s, v, k) => tx(s, 'readwrite', (t) => t.objectStore(s).put(v, k));
async function dbAllThumbs() {
  return new Promise((res, rej) => {
    const out = new Map(); const t = _db.transaction('thumbs', 'readonly');
    const c = t.objectStore('thumbs').openCursor();
    c.onsuccess = () => { const cur = c.result; if (cur) { out.set(cur.key, cur.value); cur.continue(); } else res(out); };
    c.onerror = () => rej(c.error);
  });
}
function dbDelete(id) {
  return new Promise((res, rej) => {
    const t = _db.transaction(['media', 'thumbs', 'blobs'], 'readwrite');
    t.objectStore('media').delete(id); t.objectStore('thumbs').delete(id); t.objectStore('blobs').delete(id);
    t.oncomplete = res; t.onerror = () => rej(t.error);
  });
}

// ================= state =================
let items = [];                 // metadata
const thumbUrl = new Map();     // id -> object URL
let filter = 'all', query = '', selecting = false;
const selected = new Set();
let view = [];                  // currently displayed (filtered+sorted)
let vIndex = -1, vUrl = null;

// ================= helpers =================
const fmtSize = (n) => n > 1e9 ? (n / 1e9).toFixed(2) + ' GB' : n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB';
const fmtDur = (s) => { s = Math.round(s || 0); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
const fmtDay = (ts) => new Date(ts).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
function setStatus(msg) { const s = $('#status'); s.textContent = msg || ''; s.hidden = !msg; }

// ================= thumbnails =================
function canvasThumb(src, w, h) {
  const max = 360, sc = Math.min(1, max / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', 0.8));
}
async function imageInfo(file) {
  try {
    const bmp = await createImageBitmap(file);
    const out = { w: bmp.width, h: bmp.height, thumb: await canvasThumb(bmp, bmp.width, bmp.height) };
    bmp.close && bmp.close(); return out;
  } catch {
    return new Promise((res) => {
      const u = URL.createObjectURL(file), im = new Image();
      im.onload = async () => { const o = { w: im.naturalWidth, h: im.naturalHeight, thumb: await canvasThumb(im, im.naturalWidth, im.naturalHeight) }; URL.revokeObjectURL(u); res(o); };
      im.onerror = () => { URL.revokeObjectURL(u); res({ w: 0, h: 0, thumb: null }); };
      im.src = u;
    });
  }
}
function videoInfo(file) {
  return new Promise((res) => {
    const u = URL.createObjectURL(file), v = document.createElement('video');
    let done = false;
    const finish = (o) => { if (done) return; done = true; URL.revokeObjectURL(u); v.removeAttribute('src'); v.load(); res(o); };
    v.muted = true; v.preload = 'metadata'; v.playsInline = true;
    v.onloadedmetadata = () => { try { v.currentTime = Math.min(1, (v.duration || 2) / 2); } catch { finish({ w: 0, h: 0, dur: v.duration, thumb: null }); } };
    v.onseeked = async () => finish({ w: v.videoWidth, h: v.videoHeight, dur: v.duration, thumb: await canvasThumb(v, v.videoWidth || 320, v.videoHeight || 320).catch(() => null) });
    v.onerror = () => finish({ w: 0, h: 0, dur: 0, thumb: null });
    setTimeout(() => finish({ w: 0, h: 0, dur: v.duration || 0, thumb: null }), 10000);
    v.src = u;
  });
}

// ================= add / delete =================
async function addFiles(fileList, opts = {}) {
  const files = [...fileList].filter((f) => /^(image|video)\//.test(f.type) || /\.(heic|heif|jpe?g|png|gif|webp|avif|bmp|mp4|mov|m4v|webm|mkv|3gp)$/i.test(f.name));
  if (!files.length) { toast('No photos or videos found'); return []; }
  const added = []; let n = 0, skipped = 0;
  for (const f of files) {
    setStatus(`Adding ${++n} of ${files.length}…`);
    if (items.some((i) => i.name === f.name && i.size === f.size && i.takenAt === f.lastModified)) { skipped++; continue; }
    const kind = f.type.startsWith('video') || /\.(mp4|mov|m4v|webm|mkv|3gp)$/i.test(f.name) ? 'video' : 'image';
    const info = kind === 'video' ? await videoInfo(f) : await imageInfo(f);
    const meta = { id: crypto.randomUUID(), name: f.name, mime: f.type || (kind === 'video' ? 'video/mp4' : 'image/jpeg'), kind, size: f.size, takenAt: f.lastModified || Date.now(), addedAt: Date.now(), fav: false, cloudId: null, w: info.w, h: info.h, dur: info.dur || 0 };
    try {
      await dbPut('blobs', f, meta.id);
      if (info.thumb) { await dbPut('thumbs', info.thumb, meta.id); thumbUrl.set(meta.id, URL.createObjectURL(info.thumb)); }
      await dbPut('media', meta);
    } catch (e) { toast('Storage full or blocked — could not save ' + f.name, 4000); break; }
    items.push(meta); added.push(meta);
    if (n % 10 === 0) render();
  }
  setStatus(''); render();
  toast(`Added ${added.length}${skipped ? `, skipped ${skipped} duplicate${skipped > 1 ? 's' : ''}` : ''}`);
  if (added.length && !opts.noAuto && auth.token && localStorage.auto === '1') backup(added.map((m) => m.id));
  return added;
}
async function removeItems(ids, alsoCloud) {
  for (const id of ids) {
    const m = items.find((i) => i.id === id); if (!m) continue;
    if (alsoCloud && m.cloudId && auth.token) { try { await api('/api/backup/' + m.cloudId, { method: 'DELETE' }); } catch {} }
    await dbDelete(id);
    const u = thumbUrl.get(id); if (u) { URL.revokeObjectURL(u); thumbUrl.delete(id); }
    items = items.filter((i) => i.id !== id); selected.delete(id);
  }
  render();
}
function confirmDelete(ids) {
  return new Promise((res) => {
    const hasCloud = auth.token && ids.some((id) => items.find((i) => i.id === id)?.cloudId);
    $('#cText').textContent = `Delete ${ids.length} item${ids.length > 1 ? 's' : ''} from this device?`;
    $('#cCloudWrap').hidden = !hasCloud; $('#cCloud').checked = false;
    const d = $('#confirm'); d.showModal();
    const done = (v) => { d.close(); $('#cYes').onclick = $('#cNo').onclick = null; res(v); };
    $('#cYes').onclick = () => done({ ok: true, cloud: $('#cCloud').checked });
    $('#cNo').onclick = () => done({ ok: false });
  });
}
async function deleteWithConfirm(ids) {
  if (!ids.length) return false;
  const r = await confirmDelete(ids);
  if (!r.ok) return false;
  await removeItems(ids, r.cloud); toast('Deleted'); return true;
}

// ================= render =================
function computeView() {
  const q = query.trim().toLowerCase();
  view = items.filter((m) =>
    (filter === 'all' || (filter === 'fav' ? m.fav : filter === 'nobackup' ? !m.cloudId : m.kind === filter)) &&
    (!q || m.name.toLowerCase().includes(q) || fmtDay(m.takenAt).toLowerCase().includes(q))
  ).sort((a, b) => b.takenAt - a.takenAt);
}
function render() {
  computeView();
  const grid = $('#grid'); grid.innerHTML = '';
  grid.classList.toggle('selecting', selecting);
  $('#empty').hidden = items.length > 0; grid.hidden = items.length === 0;
  let sec, tiles, last = '';
  const frag = document.createDocumentFragment();
  for (const m of view) {
    const key = new Date(m.takenAt).toDateString();
    if (key !== last) {
      last = key; sec = document.createElement('section');
      const h = document.createElement('h2'); h.textContent = fmtDay(m.takenAt);
      tiles = document.createElement('div'); tiles.className = 'tiles';
      sec.append(h, tiles); frag.append(sec);
    }
    const b = document.createElement('button');
    b.className = 'tile' + (selected.has(m.id) ? ' sel' : ''); b.dataset.id = m.id; b.setAttribute('aria-label', m.name);
    const u = thumbUrl.get(m.id);
    b.innerHTML = (u ? `<img loading="lazy" alt="" src="${u}">` : `<div class="ph">${m.kind === 'video' ? '▶' : '🖼'}<br>${esc(m.name)}</div>`) +
      `<span class="chk">${selected.has(m.id) ? '✓' : ''}</span>` +
      (m.kind === 'video' ? `<span class="badge b-dur">▶ ${fmtDur(m.dur)}</span>` : '') +
      (m.fav ? '<span class="badge b-fav">♥</span>' : '') +
      (m.cloudId ? '<span class="badge b-cloud">☁</span>' : '');
    tiles.append(b);
  }
  grid.append(frag);
  if (items.length && !view.length) grid.innerHTML = '<p class="empty muted">Nothing matches.</p>';
  $('#selCount').textContent = `${selected.size} selected`;
  $('#selbar').hidden = !selecting;
  $('#btnSelect').textContent = selecting ? 'Cancel' : 'Select';
}
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ================= selection + grid events =================
let pressT, pressed = false;
$('#grid').addEventListener('pointerdown', (e) => {
  const t = e.target.closest('.tile'); if (!t) return;
  pressed = false; clearTimeout(pressT);
  pressT = setTimeout(() => { pressed = true; selecting = true; toggleSel(t.dataset.id); if (navigator.vibrate) navigator.vibrate(15); }, 450);
});
['pointerup', 'pointerleave', 'pointercancel', 'scroll'].forEach((ev) => $('#grid').addEventListener(ev, () => clearTimeout(pressT), true));
$('#grid').addEventListener('click', (e) => {
  const t = e.target.closest('.tile'); if (!t) return;
  if (pressed) { pressed = false; return; }
  if (selecting) toggleSel(t.dataset.id); else openViewer(view.findIndex((m) => m.id === t.dataset.id));
});
$('#grid').addEventListener('contextmenu', (e) => { if (e.target.closest('.tile')) e.preventDefault(); });
function toggleSel(id) { selected.has(id) ? selected.delete(id) : selected.add(id); render(); }
function endSelect() { selecting = false; selected.clear(); render(); }
$('#btnSelect').onclick = () => (selecting ? endSelect() : ((selecting = true), render()));
$('#selCancel').onclick = endSelect;
$('#selAll').onclick = () => { view.forEach((m) => selected.add(m.id)); render(); };
$('#selFav').onclick = async () => { const ids = [...selected]; const to = !ids.every((id) => items.find((i) => i.id === id).fav); for (const id of ids) await setFav(id, to); render(); };
$('#selBackup').onclick = () => backup([...selected]);
$('#selDel').onclick = async () => { if (await deleteWithConfirm([...selected])) endSelect(); };

$('#chips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  filter = b.dataset.f; document.querySelectorAll('#chips button').forEach((x) => x.classList.toggle('on', x === b)); render();
});
let st; $('#search').addEventListener('input', (e) => { clearTimeout(st); st = setTimeout(() => { query = e.target.value; render(); }, 150); });

async function setFav(id, v) {
  const m = items.find((i) => i.id === id); if (!m) return;
  m.fav = v; await dbPut('media', m);
  if (m.cloudId && auth.token) api('/api/backup/' + m.cloudId, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fav: v }) }).catch(() => {});
}

// ================= add inputs + drag/drop =================
const picker = $('#picker');
['#btnAdd', '#emptyAdd', '#fab'].forEach((s) => ($(s).onclick = () => picker.click()));
picker.onchange = async () => { const f = [...picker.files]; picker.value = ''; await addFiles(f); };
let dragN = 0;
addEventListener('dragenter', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { dragN++; $('#dropHint').hidden = false; } });
addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('#dropHint').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', async (e) => { e.preventDefault(); dragN = 0; $('#dropHint').hidden = true; if (e.dataTransfer?.files?.length) await addFiles(e.dataTransfer.files); });

// ================= viewer =================
async function openViewer(i) {
  if (i < 0 || i >= view.length) return;
  vIndex = i; const m = view[i];
  $('#viewer').hidden = false; document.body.style.overflow = 'hidden';
  if (vUrl) { URL.revokeObjectURL(vUrl); vUrl = null; }
  const blob = await dbGet('blobs', m.id);
  if (vIndex !== i) return; // user moved on
  const stage = $('#vStage'); stage.innerHTML = '';
  if (!blob) { stage.textContent = 'File missing'; return; }
  vUrl = URL.createObjectURL(blob);
  const el = document.createElement(m.kind === 'video' ? 'video' : 'img');
  if (m.kind === 'video') { el.controls = true; el.autoplay = true; el.playsInline = true; }
  el.src = vUrl; el.alt = m.name; stage.append(el);
  $('#vTitle').textContent = m.name;
  $('#vFav').textContent = m.fav ? '♥' : '♡'; $('#vFav').classList.toggle('on', m.fav);
  $('#vBackup').style.opacity = m.cloudId ? 1 : .6; $('#vBackup').title = m.cloudId ? 'Backed up' : 'Back up';
  $('#vInfoBox').hidden = true;
}
function closeViewer() {
  $('#viewer').hidden = true; document.body.style.overflow = ''; vIndex = -1;
  $('#vStage').innerHTML = ''; if (vUrl) { URL.revokeObjectURL(vUrl); vUrl = null; }
}
const step = (d) => { if (vIndex >= 0) { const n = vIndex + d; if (n >= 0 && n < view.length) openViewer(n); } };
$('#vClose').onclick = closeViewer; $('#vPrev').onclick = () => step(-1); $('#vNext').onclick = () => step(1);
$('#vFav').onclick = async () => { const m = view[vIndex]; await setFav(m.id, !m.fav); $('#vFav').textContent = m.fav ? '♥' : '♡'; $('#vFav').classList.toggle('on', m.fav); render(); };
$('#vBackup').onclick = async () => { const m = view[vIndex]; if (m.cloudId) toast('Already backed up'); else { await backup([m.id]); $('#vBackup').style.opacity = view[vIndex]?.cloudId ? 1 : .6; } };
$('#vDown').onclick = async () => { const m = view[vIndex]; const b = await dbGet('blobs', m.id); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = m.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
$('#vShare').onclick = async () => {
  const m = view[vIndex]; const b = await dbGet('blobs', m.id); const f = new File([b], m.name, { type: m.mime });
  if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch {} } else toast('Sharing not supported here — use Download');
};
$('#vDel').onclick = async () => {
  const m = view[vIndex]; const idx = vIndex;
  if (await deleteWithConfirm([m.id])) { if (!view.length) closeViewer(); else openViewer(Math.min(idx, view.length - 1)); }
};
$('#vInfo').onclick = () => {
  const m = view[vIndex], box = $('#vInfoBox'); if (!box.hidden) { box.hidden = true; return; }
  const row = (a, b) => `<div><span>${a}</span><span>${esc(String(b))}</span></div>`;
  box.innerHTML = row('Name', m.name) + row('Date', new Date(m.takenAt).toLocaleString()) + row('Size', fmtSize(m.size)) +
    (m.w ? row('Dimensions', `${m.w} × ${m.h}`) : '') + (m.kind === 'video' ? row('Duration', fmtDur(m.dur)) : '') + row('Type', m.mime) + row('Cloud backup', m.cloudId ? 'Yes' : 'No');
  box.hidden = false;
};
addEventListener('keydown', (e) => {
  if ($('#viewer').hidden) return;
  if (e.key === 'Escape') closeViewer(); else if (e.key === 'ArrowLeft') step(-1); else if (e.key === 'ArrowRight') step(1);
  else if (e.key === 'Delete') $('#vDel').click();
});
let sx = 0, sy = 0;
$('#vStage').addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
$('#vStage').addEventListener('touchend', (e) => {
  const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  else if (dy > 110 && Math.abs(dy) > Math.abs(dx) * 1.5) closeViewer();
}, { passive: true });

// ================= cloud: account + backup + restore =================
const auth = {
  get token() { return localStorage.token || ''; }, get email() { return localStorage.email || ''; },
  get server() { return (localStorage.server || '').replace(/\/+$/, ''); },
  set(t, e) { localStorage.token = t; localStorage.email = e; }, clear() { delete localStorage.token; delete localStorage.email; },
};
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) }; if (auth.token) headers.Authorization = 'Bearer ' + auth.token;
  let r;
  try { r = await fetch(auth.server + path, { ...opts, headers }); } catch { throw new Error('Cannot reach the backup server. Check your connection.'); }
  if (r.status === 401 && auth.token && !path.startsWith('/api/login')) { auth.clear(); refreshAcct(); throw new Error('Session expired — please log in again'); }
  if (!r.ok) { let m; try { m = (await r.json()).error; } catch {} throw new Error(m || 'Server error ' + r.status); }
  return r;
}
function acctMsg(t, ok) { const m = $('#aMsg'); m.textContent = t || ''; m.classList.toggle('ok', !!ok); }
async function refreshAcct() {
  const on = !!auth.token;
  $('#acctOut').hidden = on; $('#acctIn').hidden = !on; $('#acctDot').hidden = !on;
  $('#aServer').value = localStorage.server || ''; $('#aAuto').checked = localStorage.auto === '1';
  if (on) {
    $('#aWho').textContent = auth.email;
    try {
      const me = await (await api('/api/me')).json();
      $('#aBar').style.width = Math.min(100, (me.bytes / me.quota) * 100) + '%';
      $('#aUse').textContent = `${me.count} files in cloud · ${fmtSize(me.bytes)} of ${fmtSize(me.quota)} used`;
    } catch (e) { $('#aUse').textContent = ''; }
  }
  if (navigator.storage?.estimate) {
    const e = await navigator.storage.estimate();
    $('#aStorage').textContent = `Device storage used by gallery: ${fmtSize(e.usage || 0)}${e.quota ? ' of ~' + fmtSize(e.quota) + ' available' : ''}`;
  }
}
$('#btnAcct').onclick = () => { acctMsg(''); $('#acct').showModal(); refreshAcct(); };
async function authCall(kind) {
  const email = $('#aEmail').value.trim(), password = $('#aPass').value;
  if (!email || !password) return acctMsg('Enter email and password');
  acctMsg('Please wait…', true);
  try {
    const r = await (await api('/api/' + kind, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })).json();
    auth.set(r.token, r.email); $('#aPass').value = ''; acctMsg(''); await refreshAcct(); render();
    toast(kind === 'register' ? 'Account created' : 'Logged in');
    if (kind === 'login' && items.length === 0) toast('Tip: tap “Restore from cloud” to bring your photos back', 5000);
  } catch (e) { acctMsg(e.message); }
}
$('#aLogin').onclick = () => authCall('login'); $('#aRegister').onclick = () => authCall('register');
$('#aPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') authCall('login'); });
$('#aLogout').onclick = () => { auth.clear(); refreshAcct(); toast('Logged out'); };
$('#aServer').onchange = (e) => { localStorage.server = e.target.value.trim(); };
$('#aAuto').onchange = (e) => { localStorage.auto = e.target.checked ? '1' : '0'; };
$('#aBackupNow').onclick = async () => { $('#acct').close(); await backup(items.filter((m) => !m.cloudId).map((m) => m.id)); };
$('#aRestore').onclick = async () => { $('#acct').close(); await restore(); };

let busy = false;
async function backup(ids) {
  if (!auth.token) { acctMsg('Log in to back up'); $('#acct').showModal(); refreshAcct(); return; }
  if (busy) return toast('Another backup/restore is running');
  const todo = ids.map((id) => items.find((i) => i.id === id)).filter((m) => m && !m.cloudId);
  if (!todo.length) return toast('Everything selected is already backed up');
  busy = true; let ok = 0, err = '';
  try {
    for (const m of todo) {
      setStatus(`Backing up ${ok + 1} of ${todo.length}: ${m.name}`);
      const blob = await dbGet('blobs', m.id); if (!blob) continue;
      const fd = new FormData();
      fd.append('clientId', m.id); fd.append('name', m.name); fd.append('mime', m.mime); fd.append('kind', m.kind);
      fd.append('takenAt', m.takenAt); fd.append('fav', m.fav);
      fd.append('file', blob, m.name);
      try { const r = await (await api('/api/backup', { method: 'POST', body: fd })).json(); m.cloudId = r.id; await dbPut('media', m); ok++; render(); }
      catch (e) { err = e.message; break; }
    }
  } finally { busy = false; setStatus(''); }
  toast(err ? `Backed up ${ok}. Stopped: ${err}` : `Backed up ${ok} file${ok === 1 ? '' : 's'} ☁`, err ? 5000 : 2600);
}
async function restore() {
  if (!auth.token) return;
  if (busy) return toast('Another backup/restore is running');
  busy = true; let ok = 0, err = '';
  try {
    setStatus('Checking cloud backup…');
    const list = await (await api('/api/backup')).json();
    const have = new Map(items.map((i) => [i.id, i]));
    const missing = [];
    for (const c of list) {
      const local = c.clientId && have.get(c.clientId);
      if (local) { if (!local.cloudId) { local.cloudId = c.id; await dbPut('media', local); } continue; }
      if (!items.some((i) => i.cloudId === c.id)) missing.push(c);
    }
    let n = 0;
    for (const c of missing) {
      setStatus(`Restoring ${++n} of ${missing.length}: ${c.name}`);
      const blob = await (await api(`/api/backup/${c.id}/file`)).blob();
      const f = new File([blob], c.name, { type: c.mime, lastModified: c.takenAt });
      const info = c.kind === 'video' ? await videoInfo(f) : await imageInfo(f);
      const meta = { id: c.clientId || crypto.randomUUID(), name: c.name, mime: c.mime, kind: c.kind, size: c.size, takenAt: c.takenAt, addedAt: Date.now(), fav: !!c.fav, cloudId: c.id, w: info.w, h: info.h, dur: info.dur || 0 };
      await dbPut('blobs', f, meta.id);
      if (info.thumb) { await dbPut('thumbs', info.thumb, meta.id); thumbUrl.set(meta.id, URL.createObjectURL(info.thumb)); }
      await dbPut('media', meta); items.push(meta); ok++;
      if (ok % 5 === 0) render();
    }
  } catch (e) { err = e.message; } finally { busy = false; setStatus(''); render(); }
  toast(err ? `Restored ${ok}. Stopped: ${err}` : ok ? `Restored ${ok} file${ok === 1 ? '' : 's'}` : 'Already up to date', err ? 5000 : 2600);
}

// ================= boot =================
(async function init() {
  try { _db = await openDB(); }
  catch { setStatus('Storage is unavailable in this browser mode (private window?). Open in a normal window.'); return; }
  items = await dbAll('media');
  const th = await dbAllThumbs();
  th.forEach((b, id) => thumbUrl.set(id, URL.createObjectURL(b)));
  render(); refreshAcct();
  if (navigator.storage?.persist) navigator.storage.persist(); // ask browser not to evict our data
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (auth.token && localStorage.auto === '1' && navigator.onLine) backup(items.filter((m) => !m.cloudId).map((m) => m.id));
})();
