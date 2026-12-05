import type { APIRoute } from 'astro';
import { db, failure, json, readJson, requireAdmin } from '../../lib/server';
import { InputError, isUuid } from '../../lib/validation';
import { MEMORY_BUCKET, parseMemorySettings } from '../../lib/memories';
export const prerender = false;
const LIMIT = 10;
// Slots that can be released: expired unfinished uploads (after a 10-minute grace for in-flight
// finishes), plus photos that were finished and then removed (their files are already deleted).
const releasable = () => `and(status.neq.ready,expires_at.lt."${new Date(Date.now()-10*60_000).toISOString()}"),and(status.eq.cleaning,completed_at.not.is.null)`;
export const GET: APIRoute = async context => {
  try {
    await requireAdmin(context);
    const store = db();
    const guest = context.url.searchParams.get('guest');
    if (guest) {
      // One guest's photos (at most 10), with short-lived thumbnail links. Fetched only when the admin opens that guest.
      if (!isUuid(guest)) throw new InputError('Invalid guest.');
      const { data: photos, error } = await store.from('memory_photos').select('id,guest_id,filename,byte_size,completed_at,thumbnail_path').eq('status', 'ready').eq('guest_id', guest).order('completed_at', { ascending: false }).order('id').limit(50);
      if (error) throw error;
      const { data: urls, error: urlError } = photos.length ? await store.storage.from(MEMORY_BUCKET).createSignedUrls(photos.map(p => p.thumbnail_path), 1800) : { data: [], error: null };
      if (urlError) throw urlError;
      return json({ photos: photos.map(({ thumbnail_path: _path, ...p }, i) => ({ ...p, thumbnailUrl: urls?.[i]?.signedUrl ?? null })), urlsValidFor: 1800 });
    }
    // Summary: who shared, and how many. No images or signed links, so it stays fast.
    const rows: { guest_id: string; completed_at: string; invitation_guests: unknown }[] = [];
    for (let start = 0; ; start += 1000) {
      const { data, error } = await store.from('memory_photos').select('guest_id,completed_at,invitation_guests(name,invitations(household))').eq('status', 'ready').order('id').range(start, start + 999);
      if (error) throw error;
      rows.push(...(data as typeof rows)); if (data.length < 1000) break;
    }
    const one = <T,>(v: T | T[] | null | undefined) => (Array.isArray(v) ? v[0] : v) ?? undefined;
    const guests = new Map<string, { id: string; name: string; household: string; count: number; latest: string }>();
    for (const row of rows) {
      const g = one(row.invitation_guests as { name: string; invitations: { household: string } | { household: string }[] } | null);
      const entry = guests.get(row.guest_id) ?? { id: row.guest_id, name: g?.name ?? 'Guest', household: one(g?.invitations)?.household ?? '', count: 0, latest: '' };
      entry.count++; if ((row.completed_at ?? '') > entry.latest) entry.latest = row.completed_at ?? '';
      guests.set(row.guest_id, entry);
    }
    const { data: settings, error: settingsError } = await store.from('memory_settings').select('*').eq('id',true).single();
    if (settingsError) throw settingsError;
    const { count: expired, error: expiredError } = await store.from('memory_photos').select('id', { count:'exact', head: true }).or(releasable());
    if (expiredError) throw expiredError;
    return json({ guests: [...guests.values()].sort((a, b) => b.latest.localeCompare(a.latest)), total: rows.length, limit: LIMIT, settings, expired: expired ?? 0 });
  } catch (error) { return failure(error); }
};
export const POST: APIRoute = async context => {
  try {
    await requireAdmin(context);
    const body = await readJson(context.request);
    const store = db();
    if (body.action === 'settings') {
      const values = parseMemorySettings(body);
      const { error } = await store.from('memory_settings').update(values).eq('id',true);
      if (error) throw error;
      return json({ saved: true });
    }
    if (body.action === 'remove') {
      if (!isUuid(body.id)) throw new InputError('Invalid photo.');
      const { data: photo, error } = await store.rpc('remove_memory_photo', { p_id: body.id });
      if (error) throw error;
      if (!photo) return json({ removed: true });
      const { error: removeError } = await store.storage.from(MEMORY_BUCKET).remove([photo.original_path, photo.thumbnail_path]);
      // A Storage failure must not return the photo to the gallery. Cleanup can retry.
      if (removeError) return json({ removed: true, cleanupPending: true });
      // Files are gone: delete the row too, so the guest's photo slot frees up straight away.
      const { error: deleteError } = await store.from('memory_photos').delete().eq('id', body.id).eq('status', 'cleaning');
      if (deleteError) throw deleteError;
      return json({ removed: true });
    }
    if (body.action === 'cleanup') {
      // Claim expired unfinished uploads before touching Storage. Ready photos never qualify.
      // Ten-minute grace also allows an in-flight finalization to finish before removal.
      const { data: expired, error } = await store.from('memory_photos').select('id').or(releasable()).limit(50);
      if (error) throw error;
      if (!expired.length) return json({ released: 0 });
      const { data: claimed, error: claimError } = await store.from('memory_photos').update({ status:'cleaning' }).in('id',expired.map(p=>p.id)).neq('status','ready').select('id,original_path,thumbnail_path');
      if (claimError) throw claimError;
      const { error: removeError } = await store.storage.from(MEMORY_BUCKET).remove(claimed.flatMap(p => [p.original_path,p.thumbnail_path]));
      if (removeError) throw removeError;
      const { error: deleteError } = await store.from('memory_photos').delete().in('id',claimed.map(p=>p.id)).eq('status','cleaning');
      if (deleteError) throw deleteError;
      return json({ released: claimed.length });
    }
    if (body.action === 'download') {
      if (!Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 10 || !body.ids.every(isUuid)) throw new InputError('Select between 1 and 10 photos.');
      const { data: photos, error } = await store.from('memory_photos').select('id,filename,original_path,byte_size,invitation_guests(name)').eq('status','ready').in('id',body.ids);
      if (error) throw error;
      if (photos.length !== new Set(body.ids).size) throw new InputError('One of these photos is no longer available.',404);
      const downloads = [];
      for (const photo of photos) {
        const { data, error: urlError } = await store.storage.from(MEMORY_BUCKET).createSignedUrl(photo.original_path, 300, body.view === true ? undefined : { download: photo.filename });
        if (urlError) throw urlError;
        downloads.push({ id:photo.id, filename:photo.filename, byteSize:photo.byte_size, url:data.signedUrl });
      }
      return json({ downloads });
    }
    throw new InputError('Unknown action.');
  } catch (error) { return failure(error); }
};
