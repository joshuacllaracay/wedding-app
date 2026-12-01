import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deadlineForNewInvitation, effectiveDeadline, endOfDayManila, lateInviteDeadline, rsvpIsClosed } from '../src/lib/rsvp-window';

const site = '2026-12-31T23:59:59+08:00';
test('RSVP stays open until the end of 31 December 2026 (Philippine time)', () => {
  assert.equal(rsvpIsClosed(site, Date.parse('2026-12-31T23:59:58+08:00')), false);
  assert.equal(rsvpIsClosed(site, Date.parse('2027-01-01T00:00:00+08:00')), true);
  // 31 Dec 23:00 in Manila is still open even though it is already 1 Jan somewhere else.
  assert.equal(rsvpIsClosed(site, Date.parse('2026-12-31T15:00:00Z')), false);
});
test('an empty or invalid deadline never closes the RSVP', () => {
  assert.equal(rsvpIsClosed('', Date.parse('2030-01-01T00:00:00Z')), false);
  assert.equal(rsvpIsClosed(null, Date.parse('2030-01-01T00:00:00Z')), false);
  assert.equal(rsvpIsClosed('not a date', Date.parse('2030-01-01T00:00:00Z')), false);
});
test('an invitation with its own deadline overrides the site-wide one (reopened)', () => {
  const reopened = endOfDayManila('2027-01-15')!;
  const now = Date.parse('2027-01-10T12:00:00+08:00');
  assert.equal(rsvpIsClosed(effectiveDeadline(null, site), now), true);
  assert.equal(rsvpIsClosed(effectiveDeadline(reopened, site), now), false);
  assert.equal(rsvpIsClosed(effectiveDeadline(reopened, site), Date.parse('2027-01-16T00:00:00+08:00')), true);
});
test('dates become the end of that day in Manila; bad dates are rejected', () => {
  assert.equal(endOfDayManila('2027-01-15'), '2027-01-15T23:59:59+08:00');
  for (const bad of ['', '2027-1-5', '15/01/2027', '2027-13-40', 'soon']) assert.equal(endOfDayManila(bad), null);
});
test('invitations created after the main deadline stay open two weeks, not closed straight away', () => {
  const now = Date.parse('2027-01-03T10:00:00+08:00');
  assert.equal(lateInviteDeadline(now), '2027-01-17T23:59:59+08:00');
  assert.equal(deadlineForNewInvitation(null, site, now), '2027-01-17T23:59:59+08:00');
  assert.equal(rsvpIsClosed(deadlineForNewInvitation(null, site, now), now), false);
  // Before the main deadline a new invitation simply follows it.
  assert.equal(deadlineForNewInvitation(null, site, Date.parse('2026-12-10T10:00:00+08:00')), null);
  // A chosen date always wins.
  assert.equal(deadlineForNewInvitation('2027-01-20', site, now), '2027-01-20T23:59:59+08:00');
});
