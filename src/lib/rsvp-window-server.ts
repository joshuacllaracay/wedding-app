import type { db } from './server';
import { wedding } from '../config/wedding';
import { closedMessage, effectiveDeadline, rsvpIsClosed } from './rsvp-window';
import { InputError } from './validation';

type Store = ReturnType<typeof db>;
// Postgres "undefined column": migration 009 has not been run yet → fall back to the site-wide deadline.
const missingColumn = (error: { code?: string; message?: string } | null) => error?.code === '42703' || !!error?.message?.includes('rsvp_closes_at');

// The invitation's own deadline (or null when it follows the site-wide one).
export async function invitationClosesAt(store: Store, by: { token?: string; id?: string }) {
  let query = store.from('invitations').select('rsvp_closes_at').is('removed_at', null);
  query = by.id ? query.eq('id', by.id) : query.eq('token', by.token ?? '');
  const { data, error } = await query.maybeSingle();
  if (missingColumn(error)) return null;
  if (error) throw error;
  return (data?.rsvp_closes_at as string | null | undefined) ?? null;
}

// Throws a friendly 403 when this invitation's RSVP window has closed.
export async function assertRsvpOpen(store: Store, by: { token?: string; id?: string }) {
  const own = await invitationClosesAt(store, by);
  if (rsvpIsClosed(effectiveDeadline(own, wedding.rsvpClosesAt))) {
    const text = own ? new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'Asia/Manila' }).format(new Date(own)) : wedding.rsvpDeadline;
    throw new InputError(closedMessage(text, `${wedding.bride} & ${wedding.groom}`), 403);
  }
}

export { missingColumn };
