// The RSVP window. Each invitation may have its own deadline (invitations.rsvp_closes_at);
// otherwise the site-wide deadline applies. After it, invitation links, codes and QR codes no
// longer open the RSVP. (The photo-sharing page keeps working — it asks with purpose "memories".)

export function rsvpIsClosed(closesAt: string | null | undefined, now = Date.now()) {
  const end = Date.parse(closesAt ?? '');
  return Number.isFinite(end) && now > end;
}

// The deadline that applies to one invitation.
export function effectiveDeadline(invitationClosesAt: string | null | undefined, siteClosesAt: string) {
  return invitationClosesAt || siteClosesAt;
}

// A calendar date ("2027-01-15") → the end of that day in the Philippines.
export function endOfDayManila(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(`${date}T00:00:00Z`))) return null;
  return `${date}T23:59:59+08:00`;
}

// Invitations created after the site-wide deadline stay open this long unless a date is chosen.
export const LATE_INVITE_DAYS = 14;
export function lateInviteDeadline(now = Date.now()) {
  const manila = new Date(now + 8 * 3600_000 + LATE_INVITE_DAYS * 86400_000);
  return endOfDayManila(manila.toISOString().slice(0, 10))!;
}

// Deadline for a newly created invitation: the chosen date, or (after the main deadline) two weeks.
export function deadlineForNewInvitation(chosenDate: string | null | undefined, siteClosesAt: string, now = Date.now()) {
  if (chosenDate) return endOfDayManila(chosenDate);
  return rsvpIsClosed(siteClosesAt, now) ? lateInviteDeadline(now) : null;
}

export const closedMessage = (deadlineText: string, couple: string) =>
  `RSVPs closed on ${deadlineText}. Please contact ${couple} directly.`;
