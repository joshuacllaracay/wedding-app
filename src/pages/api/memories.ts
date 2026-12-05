import type { APIRoute } from 'astro';
import { db, failure, json, readJson } from '../../lib/server';
import { InputError, isUuid } from '../../lib/validation';
import { MEMORY_BUCKET, memoryError, parsePhoto } from '../../lib/memories';
import { finishPhoto, invitationByToken } from '../../lib/memories-server';
export const prerender = false;
// Public: only says whether photo sharing is open right now (no invitation details).
export const GET: APIRoute = async () => {
  try {
    const { data: open, error } = await db().rpc('memories_are_open'); memoryError(error);
    return json({ open: !!open });
  } catch (error) { return failure(error); }
};
export const POST: APIRoute = async ({ request }) => {
  try {
    const body = await readJson(request);
    const invite = await invitationByToken(body.token);
    const token = body.token as string;
    const store = db();
    if (body.action === 'status') {
      const { data: open, error: openError } = await store.rpc('memories_are_open'); memoryError(openError);
      // While sharing is closed (or outside the scheduled window), reveal nothing about the invitation.
      if (!open) return json({ open: false });
      const { data: photos, error } = await store.from('memory_photos').select('id,guest_id,filename,status,expires_at,thumbnail_path').in('guest_id', invite.invitation_guests.map(g => g.id)).order('created_at');
      if (error) throw error;
      // Short-lived links to the small thumbnails of this invitation's finished photos.
      const ready = photos.filter(p => p.status === 'ready');
      const { data: urls } = ready.length ? await store.storage.from(MEMORY_BUCKET).createSignedUrls(ready.map(p => p.thumbnail_path), 1800) : { data: [] };
      const thumbs = new Map(ready.map((p, i) => [p.id, urls?.[i]?.signedUrl ?? null]));
      return json({ open: !!open, household: invite.household, guests: invite.invitation_guests.sort((a,b) => a.position-b.position),
        photos: photos.map(({ thumbnail_path: _path, ...p }) => ({ ...p, thumbnailUrl: thumbs.get(p.id) ?? null })) });
    }
    if (body.action === 'remove') {
      // A guest removes one of their own shared photos (this invitation only, while sharing is open).
      if (!isUuid(body.id)) throw new InputError('Invalid photo.');
      const { data: open, error: openError } = await store.rpc('memories_are_open'); memoryError(openError);
      if (!open) throw new InputError('Photo sharing is currently closed.', 403);
      const { data: claimed, error } = await store.from('memory_photos').update({ status: 'cleaning' }).eq('id', body.id).eq('status', 'ready')
        .in('guest_id', invite.invitation_guests.map(g => g.id)).select('id,original_path,thumbnail_path').maybeSingle();
      if (error) throw error;
      if (!claimed) throw new InputError('This photo was not found. Please refresh the page.', 404);
      const { error: removeError } = await store.storage.from(MEMORY_BUCKET).remove([claimed.original_path, claimed.thumbnail_path]);
      if (removeError) return json({ removed: true, cleanupPending: true });
      // Files are gone: free the slot straight away so the guest can share another photo.
      const { error: deleteError } = await store.from('memory_photos').delete().eq('id', claimed.id).eq('status', 'cleaning');
      if (deleteError) throw deleteError;
      return json({ removed: true });
    }
    if (body.action === 'finish') {
      if (!isUuid(body.id)) throw new InputError('Invalid photo.');
      await finishPhoto(token, body.id); return json({ saved: true });
    }
    if (body.action !== 'reserve' || !isUuid(body.guestId) || !isUuid(body.id)) throw new InputError('Invalid upload request.');
    const photo = parsePhoto(body);
    const { data, error } = await store.rpc('reserve_memory_photo', { p_token: token, p_guest: body.guestId, p_id: body.id, p_filename: photo.filename, p_mime: photo.mimeType, p_bytes: photo.byteSize });
    memoryError(error);
    if (data.status === 'ready') return json({ id: data.id, saved: true });
    // Never renew a ticket late: cleanup waits 125 minutes, longer than its 2h validity.
    if (data.status !== 'pending' || Date.now() - Date.parse(data.created_at) > 60_000) throw new InputError('This upload was already started. Use “Finish pending uploads” or retry with the original upload selection.', 409);
    const { data: ticket, error: ticketError } = await store.storage.from(MEMORY_BUCKET).createSignedUploadUrl(data.original_path, { upsert: false });
    if (ticketError) throw ticketError;
    return json({ id: data.id, uploadUrl: ticket.signedUrl });
  } catch (error) { return failure(error); }
};
