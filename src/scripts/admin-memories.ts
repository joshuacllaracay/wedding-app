import QRCode from 'qrcode';
import { confirmDialog } from '../lib/confirm-dialog';
import { uploadLink } from '../lib/invitation-link';
// Admin photos: a list of guests who shared (name + "7/10"). Clicking a name opens a modal and
// only then asks the server for that guest's photos. Results are cached for a while, so opening
// the same guest again is instant.
type Sharer = { id: string; name: string; household: string; count: number; latest: string };
type Photo = { id: string; guest_id: string; filename: string; byte_size: number; completed_at: string; thumbnailUrl: string | null };
type Download = { id: string; filename: string; byteSize: number; url: string };
const $ = <T extends HTMLElement>(s: string) => document.querySelector<T>(s)!;
const status = $('#memories-admin-status');
const mode = $<HTMLSelectElement>('#memory-mode');
const modal = $<HTMLDialogElement>('#guest-photos');
const closeButton = $<HTMLButtonElement>('#guest-photos-close');
const grid = $('#guest-photos-grid');
const moreButton = $<HTMLButtonElement>('#guest-photos-more');
const menu = $('#guest-photos-menu');
const viewer = $<HTMLDialogElement>('#photo-viewer');
let sharers: Sharer[] = [], limit = 10, settingsLoaded = false, summaryVersion = 0;
let openGuest: Sharer | undefined, current: Photo | undefined, loadingPhotos = false, bulkBusy = false;
// Names typed in capitals read more gently in title case ("JOSHUA CEZAR" → "Joshua Cezar").
const nice = (name: string) => name === name.toUpperCase() ? name.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase()) : name;
const tell = (error: unknown) => { status.textContent = error instanceof Error ? error.message : 'Unable to complete this action.'; };

// Cache of each guest's photos. Thumbnail links last 30 minutes, so entries expire after 25.
const CACHE_MS = 25 * 60_000;
const cache = new Map<string, { photos: Photo[]; at: number }>();
const cached = (id: string) => { const hit = cache.get(id); return hit && Date.now() - hit.at < CACHE_MS ? hit.photos : undefined; };

async function request(path: string, data?: unknown, signal?: AbortSignal) {
  const response = await fetch(path, data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal } : { signal });
  if (response.status === 401) { location.assign('/login'); throw new Error('Please sign in again.'); }
  const result = await response.json(); if (!response.ok) throw new Error(result.error); return result;
}
const post = (data: unknown) => request('/api/admin-memories', data);

// ---------- Guest list ----------
function renderSharers() {
  const list = $('#sharer-list'); const q = $<HTMLInputElement>('#sharer-search').value.trim().toLowerCase();
  const shown = sharers.filter(s => `${s.name} ${s.household}`.toLowerCase().includes(q));
  list.replaceChildren(...shown.map(s => {
    const li = document.createElement('li');
    const button = document.createElement('button'); button.type = 'button'; button.className = 'sharer';
    button.setAttribute('aria-label', `See ${s.count} photos from ${s.name}`);
    const initial = document.createElement('span'); initial.className = 'sharer-initial'; initial.setAttribute('aria-hidden', 'true'); initial.textContent = s.name.trim().charAt(0).toUpperCase();
    const text = document.createElement('span'); text.className = 'sharer-text';
    const name = document.createElement('strong'); name.textContent = nice(s.name);
    const sub = document.createElement('small'); sub.textContent = s.household && s.household.toLowerCase() !== s.name.toLowerCase() ? s.household : 'Tap to see photos';
    text.append(name, sub);
    const count = document.createElement('span'); count.className = `sharer-count${s.count >= limit ? ' is-full' : ''}`;
    const bar = document.createElement('i'); bar.style.setProperty('--fill', `${Math.min(100, (s.count / limit) * 100)}%`);
    const num = document.createElement('b'); num.textContent = `${s.count}/${limit}`;
    count.append(num, bar);
    const chevron = document.createElement('span'); chevron.className = 'sharer-chevron'; chevron.setAttribute('aria-hidden', 'true'); chevron.textContent = '›';
    button.append(initial, text, count, chevron);
    button.addEventListener('click', () => { void openPhotos(s); });
    li.append(button); return li;
  }));
  $('#gallery-empty').hidden = sharers.length > 0;
  $('#gallery-empty').textContent = sharers.length ? '' : 'Your memories will appear here when guests share their photos.';
  if (sharers.length && !shown.length) { const li = document.createElement('li'); li.className = 'sharer-none'; li.textContent = 'No guest matches that name.'; list.append(li); }
}
function renderTotals(total: number) {
  $('#gallery-total').textContent = `${total} photo${total === 1 ? '' : 's'} from ${sharers.length} guest${sharers.length === 1 ? '' : 's'}`;
}
function singaporeInput(value: string | null) { return value ? new Date(Date.parse(value) + 8 * 60 * 60 * 1000).toISOString().slice(0, 16) : ''; }
function scheduleFields() { const scheduled = mode.value === 'scheduled'; $('#memory-schedule').hidden = !scheduled; $<HTMLInputElement>('#memory-opens').required = scheduled; $<HTMLInputElement>('#memory-closes').required = scheduled; }
async function loadSummary() {
  const version = ++summaryVersion; status.textContent = 'Loading your memories…';
  try {
    const data = await request('/api/admin-memories');
    if (version !== summaryVersion) return;
    sharers = data.guests; limit = data.limit ?? 10;
    renderSharers(); renderTotals(data.total);
    $('#cleanup-panel').hidden = data.expired === 0; $('#expired-photo-count').textContent = String(data.expired);
    if (!settingsLoaded) { mode.value = data.settings.mode; $<HTMLInputElement>('#memory-opens').value = singaporeInput(data.settings.opens_at); $<HTMLInputElement>('#memory-closes').value = singaporeInput(data.settings.closes_at); scheduleFields(); settingsLoaded = true; }
    status.textContent = '';
  } catch (error) { if (version === summaryVersion) tell(error); }
}

// ---------- One guest's photos (modal) ----------
function setLoading(value: boolean) {
  loadingPhotos = value;
  // While photos load the modal can't be closed (button disabled, Esc ignored). A 20 s limit stops it ever getting stuck.
  closeButton.disabled = value; modal.classList.toggle('is-loading', value); updateMenu();
  $('#guest-photos-loading').hidden = !value;
}
modal.addEventListener('cancel', event => {
  if (!menu.hidden) { event.preventDefault(); closeMenu(); moreButton.focus(); return; }
  if (loadingPhotos || bulkBusy) event.preventDefault();
});
const photosOf = () => (openGuest ? cached(openGuest.id) ?? [] : []);
// The ⋯ menu (Download all / Delete all) works once photos have loaded and nothing else is running.
function updateMenu() {
  moreButton.disabled = loadingPhotos || bulkBusy || photosOf().length === 0;
  if (moreButton.disabled) closeMenu();
}
function closeMenu() { menu.hidden = true; moreButton.setAttribute('aria-expanded', 'false'); }
function renderPhotos(photos: Photo[]) {
  $('#guest-photos-meta').textContent = `${photos.length}/${limit} photos shared`;
  grid.replaceChildren(...photos.map(photo => {
    const tile = document.createElement('figure'); tile.className = 'gp-tile is-pending';
    const view = document.createElement('button'); view.type = 'button'; view.className = 'gp-view'; view.setAttribute('aria-label', 'View larger');
    const img = document.createElement('img'); img.alt = `Photo from ${openGuest?.name ?? 'a guest'}`; img.decoding = 'async';
    img.addEventListener('load', () => tile.classList.remove('is-pending'), { once: true });
    img.addEventListener('error', () => tile.classList.remove('is-pending'), { once: true });
    if (photo.thumbnailUrl) img.src = photo.thumbnailUrl; else tile.classList.remove('is-pending');
    view.append(img); view.addEventListener('click', () => { void showLarge(photo); });
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'gp-remove'; remove.setAttribute('aria-label', 'Remove photo'); remove.textContent = '✕';
    remove.addEventListener('click', () => { void removePhoto(photo, remove); });
    const download = document.createElement('button'); download.type = 'button'; download.className = 'gp-download'; download.setAttribute('aria-label', 'Download original'); download.textContent = '↓';
    download.addEventListener('click', () => { void downloadOne(photo).catch(tell); });
    tile.append(view, remove, download); return tile;
  }));
  if (!photos.length) { const p = document.createElement('p'); p.className = 'guest-photos-none'; p.textContent = 'This guest has no photos right now.'; grid.append(p); }
  updateMenu();
}
function skeleton(count: number) {
  grid.replaceChildren(...Array.from({ length: Math.max(1, Math.min(count, limit)) }, () => { const d = document.createElement('div'); d.className = 'gp-tile gp-skeleton'; return d; }));
}
async function openPhotos(sharer: Sharer, force = false) {
  openGuest = sharer; closeMenu();
  $('#guest-photos-name').textContent = nice(sharer.name);
  $('#guest-photos-error').hidden = true;
  if (!modal.open) modal.showModal();
  const hit = force ? undefined : cached(sharer.id);
  if (hit) { setLoading(false); renderPhotos(hit); return; }   // seen recently: instant
  $('#guest-photos-meta').textContent = `${sharer.count}/${limit} photos shared`;
  skeleton(sharer.count); setLoading(true); updateMenu();
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const data = await request(`/api/admin-memories?guest=${encodeURIComponent(sharer.id)}`, undefined, controller.signal);
    cache.set(sharer.id, { photos: data.photos, at: Date.now() });
    if (openGuest?.id !== sharer.id) return;
    setLoading(false); renderPhotos(data.photos);
  } catch (error) {
    if (openGuest?.id !== sharer.id) return;
    setLoading(false); grid.replaceChildren();
    const box = $('#guest-photos-error'); box.hidden = false;
    box.textContent = controller.signal.aborted ? 'This is taking too long. Please check your connection and try again.' : error instanceof Error ? error.message : 'Unable to load these photos.';
    updateMenu();
  } finally { clearTimeout(timer); }
}
closeButton.addEventListener('click', () => { if (!loadingPhotos && !bulkBusy) modal.close(); });
modal.addEventListener('click', event => {
  if (!(event.target as HTMLElement).closest('.gp-menu-wrap')) closeMenu();
  if (event.target === modal && !loadingPhotos && !bulkBusy) modal.close();
});
modal.addEventListener('close', () => { openGuest = undefined; closeMenu(); grid.replaceChildren(); });
async function showLarge(photo: Photo) {
  current = photo; const image = $<HTMLImageElement>('#photo-viewer-image');
  image.src = photo.thumbnailUrl ?? ''; image.alt = `Photo from ${openGuest?.name ?? 'a guest'}`;
  $('#photo-viewer-caption').textContent = openGuest?.name ?? '';
  viewer.showModal();
  try { const result = await post({ action: 'download', ids: [photo.id], view: true }); if (current?.id === photo.id) image.src = result.downloads[0].url; } catch (error) { tell(error); }
}
async function downloadOne(photo: Photo) {
  const result = await post({ action: 'download', ids: [photo.id] }); const item = result.downloads[0] as Download;
  const anchor = document.createElement('a'); anchor.href = item.url; anchor.download = item.filename; anchor.rel = 'noreferrer'; anchor.click();
}
// Update the cache, the modal and the guest list locally after a delete: no need to reload everything.
function dropPhoto(guest: Sharer, id: string) {
  const left = (cached(guest.id) ?? []).filter(p => p.id !== id);
  cache.set(guest.id, { photos: left, at: cache.get(guest.id)?.at ?? Date.now() });
  guest.count = left.length;
  if (!guest.count) sharers = sharers.filter(s => s.id !== guest.id);
  renderSharers(); renderTotals(sharers.reduce((n, s) => n + s.count, 0));
  if (openGuest?.id === guest.id) renderPhotos(left);
}
async function removePhoto(photo: Photo, button: HTMLButtonElement) {
  const guest = openGuest; if (!guest || bulkBusy) return;
  if (!await confirmDialog({ tone: 'danger', title: 'Remove this photo?', message: `This photo shared by ${nice(guest.name)} will be permanently deleted.`, details: ['It disappears from the gallery.', 'The original and thumbnail files are deleted.', 'This cannot be undone.'], confirmLabel: 'Remove photo', cancelLabel: 'Keep photo' })) return;
  button.disabled = true;
  try {
    const result = await post({ action: 'remove', id: photo.id });
    if (current?.id === photo.id) { current = undefined; viewer.close(); $<HTMLImageElement>('#photo-viewer-image').removeAttribute('src'); }
    dropPhoto(guest, photo.id);
    status.textContent = result.cleanupPending ? 'Photo removed. File cleanup needs a retry; use Release expired slots once it becomes available.' : 'Photo removed.';
  } catch (error) { tell(error); } finally { button.disabled = false; }
}
moreButton.addEventListener('click', () => {
  const open = menu.hidden; menu.hidden = !open; moreButton.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector<HTMLButtonElement>('button')?.focus();
});
// Download all: the originals download one after another (no ZIP). Browsers may ask once to allow several downloads.
$('#gp-download-all').addEventListener('click', async () => {
  const guest = openGuest; const photos = photosOf(); closeMenu(); if (!guest || !photos.length || bulkBusy) return;
  bulkBusy = true; updateMenu(); status.textContent = `Downloading ${photos.length} photo${photos.length === 1 ? '' : 's'} from ${nice(guest.name)}…`;
  try {
    const result = await post({ action: 'download', ids: photos.map(p => p.id) });
    for (const item of result.downloads as Download[]) {
      const anchor = document.createElement('a'); anchor.href = item.url; anchor.download = item.filename; anchor.rel = 'noreferrer'; anchor.click();
      await new Promise(r => setTimeout(r, 450));
    }
    status.textContent = `${result.downloads.length} photo${result.downloads.length === 1 ? '' : 's'} from ${nice(guest.name)} sent to your downloads. If only one arrived, allow multiple downloads for this site and try again.`;
  } catch (error) { tell(error); } finally { bulkBusy = false; updateMenu(); }
});
// Delete all: one confirmation, then each photo is removed; the list and counts update as it goes.
$('#gp-delete-all').addEventListener('click', async () => {
  const guest = openGuest; const photos = photosOf(); closeMenu(); if (!guest || !photos.length || bulkBusy) return;
  if (!await confirmDialog({ tone: 'danger', title: `Delete all ${photos.length} photos?`, message: `Every photo shared by ${nice(guest.name)} will be permanently deleted.`, details: ['They disappear from the gallery.', 'The original and thumbnail files are deleted.', `${nice(guest.name)} can share new photos afterwards while sharing is open.`, 'This cannot be undone.'], confirmLabel: `Delete ${photos.length} photos`, cancelLabel: 'Keep photos' })) return;
  bulkBusy = true; updateMenu(); modal.classList.add('is-busy'); closeButton.disabled = true;
  let removed = 0, failed = 0, cleanupPending = false;
  for (const photo of photos) {
    status.textContent = `Deleting ${removed + failed + 1} of ${photos.length}…`;
    try { const result = await post({ action: 'remove', id: photo.id }); cleanupPending ||= !!result.cleanupPending; removed++; dropPhoto(guest, photo.id); }
    catch { failed++; }
  }
  bulkBusy = false; modal.classList.remove('is-busy'); closeButton.disabled = false; updateMenu();
  status.textContent = failed ? `${removed} deleted, ${failed} could not be deleted. Please try again.` : `All ${removed} photos from ${nice(guest.name)} deleted.${cleanupPending ? ' Some file cleanup needs a retry later.' : ''}`;
  if (!failed && modal.open) modal.close();
});

// ---------- Viewer, settings, cleanup, QR ----------
$('#close-photo-viewer').addEventListener('click', () => viewer.close());
$('#photo-viewer-download').addEventListener('click', () => { if (current) void downloadOne(current).catch(tell); });
$('#photo-viewer-remove').addEventListener('click', () => { if (current) void removePhoto(current, $<HTMLButtonElement>('#photo-viewer-remove')); });
$('#sharer-search').addEventListener('input', renderSharers);
// Refresh drops the cache so the next open fetches fresh photos.
$('#gallery-refresh').addEventListener('click', () => { cache.clear(); void loadSummary(); });
mode.addEventListener('change', scheduleFields);
$('#memory-settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = $<HTMLButtonElement>('#memory-settings-form button'); button.disabled = true;
  try {
    const start = $<HTMLInputElement>('#memory-opens').value, end = $<HTMLInputElement>('#memory-closes').value;
    await post({ action: 'settings', mode: mode.value, opensAt: start ? `${start}:00+08:00` : null, closesAt: end ? `${end}:00+08:00` : null });
    status.textContent = 'Photo-sharing settings saved. Guests can upload on the photo-sharing page while sharing is open.';
  } catch (error) { tell(error); } finally { button.disabled = false; }
});
$('#cleanup-photos').addEventListener('click', async () => {
  const button = $<HTMLButtonElement>('#cleanup-photos'); button.disabled = true;
  try { const result = await post({ action: 'cleanup' }); await loadSummary(); status.textContent = `${result.released} expired upload slots released. Completed memories are kept.`; } catch (error) { tell(error); } finally { button.disabled = false; }
});
// One general QR for the photo-sharing page (e.g. printed on tables). Guests type their own code.
$('#upload-page-qr').addEventListener('click', async () => {
  try {
    const url = await QRCode.toDataURL(uploadLink(), { width: 900, margin: 4, color: { dark: '#493b32', light: '#ffffff' }, errorCorrectionLevel: 'M' });
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = 'photo-upload-page.png'; anchor.click();
    status.textContent = 'Photo-sharing page QR downloaded. Guests who scan it enter their own code.';
  } catch (error) { tell(error); }
});
$('#copy-upload-page').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(uploadLink()); status.textContent = 'Photo-sharing page link copied.'; }
  catch { status.textContent = `Photo-sharing page: ${uploadLink()}`; }
});
void loadSummary();
