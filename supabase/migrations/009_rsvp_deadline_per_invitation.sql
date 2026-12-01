-- Each invitation can have its own RSVP deadline.
-- Empty (null) = follow the main deadline in src/config/wedding.ts (rsvpClosesAt).
-- Set by the admin page when an invitation is created late or reopened.
alter table public.invitations add column if not exists rsvp_closes_at timestamptz;

comment on column public.invitations.rsvp_closes_at is
  'Optional per-invitation RSVP deadline. Null means the site-wide deadline applies.';
