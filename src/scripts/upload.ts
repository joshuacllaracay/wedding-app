import { MAX_PHOTO_BYTES, PHOTO_MIMES } from '../lib/memories';
import { confirmDialog } from '../lib/confirm-dialog';
// Photo-sharing page (/upload). Guests enter their invitation code (or arrive with ?code=
// from their upload QR). The code resolves to the private invitation, so the 10-photo
// limit per guest is enforced exactly as before.
type Photo = { id:string;guest_id:string;filename:string;status:string;expires_at:string;thumbnailUrl?:string|null };
type Status = { open:boolean;household:string;guests:{id:string;name:string}[];photos:Photo[] };
type Upload = { file:File; id:string; preview:string; uploadUrl?:string; uploaded?:boolean; saved?:boolean; label:HTMLElement; card:HTMLElement };
const LIMIT = 10;
const tiles = new Map<string, HTMLLIElement>();
let tilesShown = false;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// Fade an element out, then remove it.
async function leave(el: HTMLElement) { el.classList.add('is-leaving'); await pause(260); el.remove(); }
const $ = <T extends HTMLElement>(s:string)=>document.querySelector<T>(s)!;
const params = new URLSearchParams(location.search);
const SESSION_KEY = 'wedding-upload-invite';
const message = $('#memory-status');
const guestSelect = $<HTMLSelectElement>('#upload-guest');
const fileInput = $<HTMLInputElement>('#photo-files');
const send = $<HTMLButtonElement>('#upload-submit');
const codeForm = $<HTMLFormElement>('#code-form');
const codeInput = $<HTMLInputElement>('#upload-code');
let token = '';
let state:Status|undefined, queue:Upload[] = [], busy = false;

const remember = (value:string) => { try { if (value) sessionStorage.setItem(SESSION_KEY, value); else sessionStorage.removeItem(SESSION_KEY); } catch { /* storage may be blocked */ } };
const recall = () => { try { return sessionStorage.getItem(SESSION_KEY) ?? ''; } catch { return ''; } };
async function post(path:string, data:Record<string,unknown>) {
  const response = await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Please try again.'); return result;
}
const api = (data:Record<string,unknown>) => post('/api/memories', {...data, token});
function tell(error:unknown) { message.textContent = error instanceof Error ? error.message : 'Unable to complete the upload. Please try again.'; }
function showOnly(panel: 'closed' | 'code' | 'upload') {
  $('#memory-closed').hidden = panel !== 'closed';
  $('#code-panel').hidden = panel !== 'code';
  $('#upload-panel').hidden = panel !== 'upload';
}

function render() {
  if (!state) return;
  if (!state.open) { showOnly('closed'); clearQueue(); remember(''); return; }
  showOnly('upload');
  $('#upload-household').textContent = state.household;
  const photos = state.photos.filter(p=>p.guest_id===guestSelect.value);
  const ready = photos.filter(p=>p.status==='ready');
  const slots = Math.max(0, LIMIT - photos.length);
  const full = slots === 0;
  $('#photo-allowance').textContent = full ? `${ready.length} of ${LIMIT} photos shared · all slots used.${ready.length ? ' Remove a photo below to share another.' : ''}` : `${ready.length} of ${LIMIT} photos shared · ${slots} slot${slots===1?'':'s'} available`;
  // Reuse tiles already on screen (no flicker); only new photos are created, and they pop in.
  const keep = new Set(ready.map(p => p.id));
  for (const id of [...tiles.keys()]) if (!keep.has(id)) tiles.delete(id);
  $('#uploaded-photos').replaceChildren(...ready.map(photo => {
    let tile = tiles.get(photo.id);
    if (!tile) { tile = sharedTile(photo); if (tilesShown) tile.classList.add('is-new'); tiles.set(photo.id, tile); }
    return tile;
  }));
  tilesShown = true;
  $('#shared-empty').hidden = ready.length > 0;
  // All 10 used: nothing more can be chosen or shared until one is removed.
  $('#photo-form').classList.toggle('is-full', full);
  fileInput.disabled = busy || full;
  // Only real unfinished uploads offer "Finish pending uploads". Photos being removed just wait for cleanup.
  const pending = photos.filter(p=>p.status==='pending');
  const clearing = photos.filter(p=>p.status!=='ready'&&p.status!=='pending').length;
  $('#pending-uploads').hidden = !pending.length && !clearing;
  $('#finish-pending').hidden = !pending.length;
  $('#pending-copy').textContent = [
    pending.length ? `${pending.length} unfinished upload${pending.length===1?'':'s'} reserve photo slots. If the transfer finished, use the button below. If it was interrupted, retry your selected files.` : '',
    clearing ? `${clearing} removed photo${clearing===1?' is':'s are'} still being cleared and will free ${clearing===1?'its slot':'their slots'} soon. Please check back a little later.` : '',
  ].filter(Boolean).join(' ');
  send.disabled = busy || full || !queue.some(item=>!item.saved);
}
// One shared photo: a small thumbnail with a ✕ that shows on hover, keyboard focus, or a tap.
function sharedTile(photo: Photo) {
  const li = document.createElement('li'); li.className = 'shared-tile';
  if (photo.thumbnailUrl) { const img = document.createElement('img'); img.src = photo.thumbnailUrl; img.alt = 'A photo you shared'; img.loading = 'lazy'; li.append(img); }
  else li.classList.add('no-thumb');
  li.tabIndex = 0;
  li.addEventListener('click', event => {
    if ((event.target as HTMLElement).closest('.shared-remove')) return;
    document.querySelectorAll('.shared-tile.is-active').forEach(t => { if (t !== li) t.classList.remove('is-active'); });
    li.classList.toggle('is-active');
  });
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'shared-remove';
  remove.setAttribute('aria-label', 'Remove this photo'); remove.textContent = '✕';
  remove.addEventListener('click', async () => {
    if (busy) return;
    if (!await confirmDialog({ tone: 'danger', title: 'Remove this photo?', message: 'It will be deleted from what you shared with the couple, and the slot frees up for another photo.', confirmLabel: 'Remove photo', cancelLabel: 'Keep it' })) return;
    li.classList.add('is-removing'); remove.disabled = true;
    try {
      const result = await api({ action: 'remove', id: photo.id });
      message.textContent = result.cleanupPending ? 'Photo removed. Its slot will free up shortly.' : 'Photo removed.';
      await leave(li); tiles.delete(photo.id);
      await refresh();
    } catch (error) { li.classList.remove('is-removing'); remove.disabled = false; tell(error); }
  });
  li.append(remove);
  return li;
}
async function refresh() {
  state = await api({action:'status'});
  // Sharing closed: the server sends nothing else, so lock the page.
  if (!state!.open) { render(); return; }
  const selected=guestSelect.value;
  guestSelect.replaceChildren(...state!.guests.map(g=>{ const option=document.createElement('option');option.value=g.id;option.textContent=g.name;return option; }));
  if (state!.guests.some(g=>g.id===selected)) guestSelect.value=selected;
  render();
}

// Turn a typed code (or an old ?invite= link) into the private invitation.
async function openWith(entered:string) {
  const button = $<HTMLButtonElement>('#code-submit');
  button.disabled = true; message.textContent = 'Finding your invitation…';
  try {
    const found = await post('/api/invitation', { token: entered.trim(), purpose: 'memories' });
    token = found.token; remember(token);
    await refresh();
    message.textContent = '';
  } catch (error) {
    token = ''; remember(''); showOnly('code'); tell(error); codeInput.focus();
  } finally { button.disabled = false; }
}
codeForm.addEventListener('submit', event => { event.preventDefault(); void openWith(codeInput.value); });
$('#change-code').addEventListener('click', () => {
  if (busy) return;
  token = ''; state = undefined; remember(''); clearQueue(); tiles.clear(); tilesShown = false;
  const url = new URL(location.href); url.searchParams.delete('code'); url.searchParams.delete('invite'); history.replaceState(null, '', url);
  codeInput.value = ''; message.textContent = ''; showOnly('code'); codeInput.focus();
});

function clearQueue() { queue.forEach(item=>URL.revokeObjectURL(item.preview));queue=[];$('#upload-previews').replaceChildren();fileInput.value=''; }
guestSelect.addEventListener('change',()=>{ clearQueue();tiles.clear();tilesShown=false;render(); });
fileInput.addEventListener('change',()=>{
  const files=[...(fileInput.files ?? [])];
  const remaining=LIMIT-(state?.photos.filter(p=>p.guest_id===guestSelect.value).length ?? 0);
  if (files.length>remaining) { message.textContent=`Choose up to ${remaining} more photos for this person.`;fileInput.value='';return; }
  if (files.some(f=>!PHOTO_MIMES.includes(f.type)||f.size<1||f.size>MAX_PHOTO_BYTES)) {message.textContent='Choose JPG, PNG, or WebP files, each 10 MB or smaller.';fileInput.value='';return;}
  clearQueue();message.textContent='';
  queue=files.map(file=>{
    const card=document.createElement('div');card.className='upload-preview';
    const preview=URL.createObjectURL(file);const image=document.createElement('img');image.src=preview;image.alt=file.name;
    const name=document.createElement('p');name.textContent=file.name;const label=document.createElement('small');label.textContent='Ready to share';card.append(image,name,label);$('#upload-previews').append(card);
    const spinner=document.createElement('span');spinner.className='preview-spinner';spinner.setAttribute('aria-hidden','true');card.append(spinner);
    return {file,preview,id:crypto.randomUUID(),label,card};
  }); render();
});
function lock(value:boolean) { busy=value;send.classList.toggle('is-loading',value);guestSelect.disabled=value;fileInput.disabled=value;send.disabled=value;$<HTMLButtonElement>('#finish-pending').disabled=value;$<HTMLButtonElement>('#change-code').disabled=value; }
$('#photo-form').addEventListener('submit',async event=>{
  event.preventDefault(); if (busy) return;lock(true);message.textContent='Keep this page open while your photos upload.';
  $('#upload-previews').classList.add('is-busy');
  const todo=queue.filter(item=>!item.saved);const sendLabel=$('#upload-submit-label');let done=0;
  for (const item of todo) {
    sendLabel.textContent=`Uploading ${done+1} of ${todo.length}…`;
    item.card.classList.remove('has-error');item.card.classList.add('is-uploading');
    try {
      item.label.textContent='Preparing…';
      if (!item.uploadUrl && !item.uploaded) {
        const ticket=await api({action:'reserve',id:item.id,guestId:guestSelect.value,filename:item.file.name,mimeType:item.file.type,byteSize:item.file.size});
        if (ticket.saved) {item.saved=true;item.label.textContent='Shared with love';continue;}
        item.uploadUrl=ticket.uploadUrl;
      }
      if (!item.uploaded) {
        item.label.textContent='Uploading…';
        const result=await fetch(item.uploadUrl!,{method:'PUT',headers:{'Content-Type':item.file.type,'x-upsert':'false'},body:item.file});
        // A lost success response may leave an existing immutable object. Finish validates it.
        if (!result.ok && result.status!==400 && result.status!==409) throw new Error('Photo transfer interrupted. Tap Share photos to retry.');
        item.uploaded=true;
      }
      item.label.textContent='Saving your memory…';await api({action:'finish',id:item.id});
      item.saved=true;
      // Saved: take it out of the selection and show it in "Your shared moments".
      await leave(item.card);URL.revokeObjectURL(item.preview);
      try {await refresh();} catch {/* shown after the loop */}
    } catch(error) { item.card.classList.add('has-error');item.label.textContent=error instanceof Error?error.message:'Upload interrupted.';item.uploaded=false; }
    item.card.classList.remove('is-uploading');done++;
  }
  sendLabel.textContent='Share photos with the couple';
  $('#upload-previews').classList.remove('is-busy');
  const count=queue.filter(item=>item.saved).length;
  message.textContent=count===queue.length?'Your memories are saved. Thank you for sharing our day!':`${count} of ${queue.length} selected photos saved. Review the messages below and retry any unfinished photos.`;
  if (count===queue.length) clearQueue(); else queue=queue.filter(item=>!item.saved);
  lock(false);try {await refresh();} catch(error) {tell(error);}
});
$('#finish-pending').addEventListener('click',async()=>{
  if (busy||!state) return;lock(true);let completed=0;
  const pending=state.photos.filter(p=>p.guest_id===guestSelect.value&&p.status==='pending');
  for (const photo of pending) {try{await api({action:'finish',id:photo.id});completed++;}catch{/* Keep other pending uploads recoverable. */}}
  message.textContent=`${completed} pending photos saved. Any remaining uploads need their original files retried, or expired slots released by the couple.`;
  lock(false);try{await refresh();}catch(error){tell(error);}
});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!busy&&token)void refresh().catch(tell);});
window.addEventListener('beforeunload',event=>{if(busy)event.preventDefault();});

// Start: only when the couple has photo sharing open (Open now, or inside the scheduled window)
// do we ask for a code. Then use ?code= (upload QR), an old ?invite= link, or this tab's last code.
(async () => {
  try {
    const response = await fetch('/api/memories', { cache: 'no-store' });
    const { open } = await response.json();
    if (!response.ok || !open) { message.textContent = ''; showOnly('closed'); return; }
  } catch {
    // Can't confirm sharing is open, so stay locked.
    showOnly('closed'); message.textContent = 'We couldn’t check photo sharing just now. Please refresh the page in a moment.'; return;
  }
  const fromLink = params.get('code') || params.get('invite') || recall();
  if (fromLink) { codeInput.value = params.get('code') ?? ''; await openWith(fromLink); }
  else { message.textContent = ''; showOnly('code'); }
})();
