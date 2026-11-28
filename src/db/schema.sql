-- tarte-inbox schema. Lives in the shared tarte Postgres alongside TK tables.
-- All tables are prefixed `inbox_` so they don't collide with TK's schema.

CREATE TABLE IF NOT EXISTS inbox_oauth_tokens (
  provider          text PRIMARY KEY,                 -- 'google' | 'xero'
  access_token      text NOT NULL,
  refresh_token     text,
  scope             text,
  token_type        text,
  expiry            timestamptz,
  extra             jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Tracks every thread we've touched so we don't re-classify endlessly.
-- We re-process a thread only when historyId / last_message_id changes.
CREATE TABLE IF NOT EXISTS inbox_threads (
  thread_id         text PRIMARY KEY,
  last_message_id   text NOT NULL,
  last_history_id   text,
  category          text,
  confidence        real,
  state             text NOT NULL DEFAULT 'classified',
  last_action       text,
  last_processed_at timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  meta              jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS inbox_threads_state_idx ON inbox_threads(state);
CREATE INDEX IF NOT EXISTS inbox_threads_category_idx ON inbox_threads(category);

-- Per-category playbook. Editable from TK admin (later).
CREATE TABLE IF NOT EXISTS inbox_playbooks (
  category          text PRIMARY KEY,
  description       text NOT NULL,
  voice_guidance    text NOT NULL,                   -- "how Chloe writes"
  reply_template    text,                            -- optional skeleton
  auto_send         boolean NOT NULL DEFAULT false,  -- can this category auto-send?
  min_confidence    real NOT NULL DEFAULT 0.85,      -- threshold for auto-action
  examples          jsonb NOT NULL DEFAULT '[]'::jsonb, -- [{incoming, reply}]
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Filenames (relative to /app/attachments inside the container) to attach
-- on the FIRST reply we send in a thread. Empty array = no auto-attach.
ALTER TABLE inbox_playbooks
  ADD COLUMN IF NOT EXISTS default_attachment_paths jsonb NOT NULL DEFAULT '[]'::jsonb;

-- When non-NULL, instead of drafting a reply to the original sender, the
-- agent forwards the incoming email to this address. Used for categories
-- that always get handed to another team (e.g. job_applications → work@).
ALTER TABLE inbox_playbooks
  ADD COLUMN IF NOT EXISTS forward_to text;

-- Per-category FAQ / cheat sheet. Array of {question, answer} pairs the
-- agent reads as authoritative facts when drafting. Questions with an
-- empty answer are flagged in the admin UI for Shawna/Chloe to fill in.
ALTER TABLE inbox_playbooks
  ADD COLUMN IF NOT EXISTS faq jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Now Book It bookings, ingested from the daily summary CSV email.
-- One row per booking reference. Re-ingesting overwrites the row so
-- status / payment changes flow through.
CREATE TABLE IF NOT EXISTS inbox_nbi_bookings (
  booking_ref       text PRIMARY KEY,
  booking_date      date NOT NULL,
  booking_time      time NOT NULL,
  service           text NOT NULL,   -- e.g. "Tea Garden High Tea", "Restaurant Menu"
  pax               int NOT NULL,
  first_name        text,
  last_name         text,
  email             text,
  phone             text,
  notes             text,
  tags              text,
  status            text NOT NULL,   -- "Confirmed" / "Unconfirmed" / "Cancelled" / "Seated"
  seat_location     text,            -- e.g. "Main Dining Room", "Tea Garden (next door)"
  booked_at         timestamptz,
  last_modified_at  timestamptz,
  payment_type      text,
  total_amount      numeric(10,2),
  ingested_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inbox_nbi_bookings_date_idx
  ON inbox_nbi_bookings(booking_date) WHERE status != 'Cancelled';
CREATE INDEX IF NOT EXISTS inbox_nbi_bookings_service_idx
  ON inbox_nbi_bookings(service);

-- Function booking state machine (Beach House + Tea Garden >12 pax).
CREATE TABLE IF NOT EXISTS inbox_bookings (
  id                bigserial PRIMARY KEY,
  thread_id         text NOT NULL REFERENCES inbox_threads(thread_id) ON DELETE CASCADE,
  venue             text NOT NULL,                   -- 'tea_garden' | 'beach_house'
  state             text NOT NULL,                   -- enquiry_received | slots_proposed | slot_selected | deposit_invoiced | deposit_paid | balance_invoiced | paid | cancelled
  customer_email    text,
  customer_name     text,
  pax               int,
  proposed_slots    jsonb NOT NULL DEFAULT '[]'::jsonb,
  confirmed_at      timestamptz,
  event_date        date,
  event_start       timestamptz,
  event_end         timestamptz,
  calendar_event_id text,
  xero_contact_id   text,
  xero_deposit_invoice_id  text,
  xero_balance_invoice_id  text,
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inbox_bookings_thread_idx ON inbox_bookings(thread_id);
CREATE INDEX IF NOT EXISTS inbox_bookings_state_idx ON inbox_bookings(state);

-- Captures the diff between what we drafted and what the human ultimately sent.
-- Feeds back into playbook refinement.
CREATE TABLE IF NOT EXISTS inbox_learnings (
  id                bigserial PRIMARY KEY,
  thread_id         text NOT NULL,
  category          text,
  our_draft         text NOT NULL,
  sent_reply        text NOT NULL,
  edit_distance     int,
  noted_at          timestamptz NOT NULL DEFAULT now()
);

-- One nudge per stale booking: set when we draft a follow-up to a customer
-- who went quiet after we proposed slots.
ALTER TABLE inbox_bookings
  ADD COLUMN IF NOT EXISTS nudged_at timestamptz;

-- One follow-up per thread that received generic function info but went quiet,
-- asking if we can help get the function booked. Set when that nudge is drafted.
ALTER TABLE inbox_threads
  ADD COLUMN IF NOT EXISTS info_followed_up_at timestamptz;

-- Post-event close-out: set once when the day-after sweep has flagged a
-- finished-but-unsettled event to Louise (approve draft / apply money / chase).
-- Lives on the INVOICE rows (set for every row of the thread) because most
-- bookings never get event_date populated — the invoice extraction does.
ALTER TABLE inbox_bookings
  ADD COLUMN IF NOT EXISTS post_event_flagged_at timestamptz;
ALTER TABLE inbox_invoices
  ADD COLUMN IF NOT EXISTS post_event_flagged_at timestamptz;

-- Tarte-issued deposit invoices (our own PDF, not Xero). One row per invoice;
-- the bigserial id forms the human invoice number (PREFIX-YYYY-000123).
CREATE TABLE IF NOT EXISTS inbox_invoices (
  id                bigserial PRIMARY KEY,
  invoice_number    text UNIQUE NOT NULL,
  booking_id        bigint REFERENCES inbox_bookings(id) ON DELETE SET NULL,
  thread_id         text,
  customer_name     text,
  customer_email    text,
  amount            numeric(10,2) NOT NULL,
  description       text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

-- Keep the generated PDF bytes so we can upload a copy to Google Drive once the
-- invoice draft is actually sent by a human (detected via edit-capture).
-- drive_file_id is set after a successful upload so it's idempotent + retryable.
ALTER TABLE inbox_invoices
  ADD COLUMN IF NOT EXISTS pdf_bytes         bytea,
  ADD COLUMN IF NOT EXISTS drive_file_id     text,
  ADD COLUMN IF NOT EXISTS drive_uploaded_at timestamptz;

-- The DRAFT Xero invoice mirroring this event invoice (dated the EVENT date
-- per Matt's rule, Louise approves + applies payments). Shared per thread.
ALTER TABLE inbox_invoices
  ADD COLUMN IF NOT EXISTS xero_invoice_id text;

-- kind distinguishes the deposit/standard invoice from a later balance invoice
-- (remaining 50% once the deposit is paid) so the two get separate numbers and
-- are idempotent independently. editable stores the extracted booking details
-- so staff can tweak a field and regenerate the PDF (the quick-amend form).
ALTER TABLE inbox_invoices
  ADD COLUMN IF NOT EXISTS kind     text NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS editable jsonb;

-- Record of guest payment confirmations. A guest tells us they've paid → we
-- log a 'claimed' row; once a matching bank transaction is found in Xero it
-- becomes 'verified'; 'unmatched' means we couldn't find it yet (human checks).
CREATE TABLE IF NOT EXISTS inbox_payments (
  id                   bigserial PRIMARY KEY,
  thread_id            text NOT NULL,
  invoice_number       text,
  booking_id           bigint REFERENCES inbox_bookings(id) ON DELETE SET NULL,
  amount               numeric(10,2),
  status               text NOT NULL DEFAULT 'claimed', -- claimed | verified | unmatched
  matched_txn_id       text,
  matched_reference    text,
  claimed_at           timestamptz NOT NULL DEFAULT now(),
  verified_at          timestamptz,
  confirmation_drafted_at timestamptz
);
CREATE INDEX IF NOT EXISTS inbox_payments_thread_idx ON inbox_payments(thread_id);

-- Weekly synthesis of staff edits: what the girls consistently change in our
-- drafts, distilled into proposed playbook guidance. Proposals only — a human
-- (Chris) decides what gets applied to the playbooks.
CREATE TABLE IF NOT EXISTS inbox_learning_notes (
  id          bigserial PRIMARY KEY,
  week_start  date NOT NULL,
  category    text NOT NULL,
  proposal    text NOT NULL,
  sample_size int NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (week_start, category)
);

-- Watchdog state: one row per health check. Alerts fire on ok->fail
-- transitions (and re-fire daily while broken) so nothing breaks silently.
CREATE TABLE IF NOT EXISTS inbox_health (
  check_name    text PRIMARY KEY,
  ok            boolean NOT NULL DEFAULT true,
  detail        text,
  since         timestamptz NOT NULL DEFAULT now(),
  last_alert_at timestamptz
);

-- One row per daily digest sent, keyed by Brisbane calendar date.
CREATE TABLE IF NOT EXISTS inbox_digest_log (
  sent_date         date PRIMARY KEY,
  sent_at           timestamptz NOT NULL DEFAULT now(),
  summary           jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Tracks which TK ingredients have had their allergens assessed (and how).
-- The allergen tags themselves live on TK's "Ingredient".allergens so staff
-- can see/correct them in the TK UI; this table only records coverage, so
-- "no allergens tagged" can be distinguished from "never assessed".
-- An ingredient only counts as covered when confident = true.
CREATE TABLE IF NOT EXISTS inbox_allergen_assessments (
  ingredient_id     text PRIMARY KEY,
  ingredient_name   text NOT NULL,
  allergens         jsonb NOT NULL DEFAULT '[]'::jsonb,
  confident         boolean NOT NULL,
  rationale         text,
  assessed_at       timestamptz NOT NULL DEFAULT now(),
  source            text NOT NULL DEFAULT 'llm'   -- 'llm' | 'human'
);

-- Staff "house notes" + suggestions, written from the TK /inbox-playbooks
-- admin (Caddy basic-auth gated). kind='note' rows are LIVE drafter guidance:
-- injected into the drafting prompt on the next tick, layered UNDER the
-- hard-coded rules (sign-off, no AI tells, no comps, etc) which always win.
-- kind='suggestion' rows are parked for human/Claude review and never reach
-- the model. Rows are soft-deleted (active=false) so there's always a trail
-- of who added and removed what. NEVER populate this table from customer
-- email content — staff input only (it feeds the system prompt).
CREATE TABLE IF NOT EXISTS inbox_house_notes (
  id             bigserial PRIMARY KEY,
  kind           text NOT NULL DEFAULT 'note' CHECK (kind IN ('note', 'suggestion')),
  body           text NOT NULL CHECK (char_length(body) BETWEEN 3 AND 1000),
  author         text NOT NULL,            -- typed name, e.g. "Georgia"
  auth_user      text,                     -- basic-auth account that saved it
  active         boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  deactivated_at timestamptz,
  deactivated_by text
);
CREATE INDEX IF NOT EXISTS inbox_house_notes_active_idx
  ON inbox_house_notes(kind, created_at) WHERE active;

-- Audit log of every run.
CREATE TABLE IF NOT EXISTS inbox_runs (
  id                bigserial PRIMARY KEY,
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  threads_seen      int NOT NULL DEFAULT 0,
  threads_acted     int NOT NULL DEFAULT 0,
  error             text
);

-- Dine-in booking confirmation emails (NBI bookings -> guest ack of location).
-- One row per booking_ref, created when we decide what to do with it:
--   state 'sent'                — confirmation email sent, awaiting guest reply
--   state 'acknowledged'        — guest replied confirming
--   state 'skipped_preexisting' — booking predates the feature (seed pass; never emailed)
--   state 'skipped_no_email'    — NBI gave us no guest email address
-- venue is our classification at send time: 'tea_garden_high_tea',
-- 'tea_garden' (regular menu in the Tea Garden, asked the high-tea question)
-- or 'restaurant' (Main Dining Room).
CREATE TABLE IF NOT EXISTS inbox_nbi_confirmations (
  booking_ref     text PRIMARY KEY REFERENCES inbox_nbi_bookings(booking_ref),
  state           text NOT NULL,
  venue           text,
  guest_email     text,
  message_id      text,
  thread_id       text,
  sent_at         timestamptz,
  acknowledged_at timestamptz,
  high_tea_answer text,            -- 'yes' | 'no' | 'unclear' (tea_garden asks only)
  ack_summary     text,            -- one-line summary of the guest's reply
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbox_nbi_confirmations_thread_idx
  ON inbox_nbi_confirmations(thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inbox_nbi_confirmations_state_idx
  ON inbox_nbi_confirmations(state, sent_at);

-- Functions-app invoices (thread_id = 'fn:<function id>'): the Gmail draft the
-- app asked for, so a repeat press replaces it and the sent copy can be
-- archived. drafted_at also marks the invoice as real (in Xero, in sweeps).
ALTER TABLE inbox_invoices
  ADD COLUMN IF NOT EXISTS draft_id        text,
  ADD COLUMN IF NOT EXISTS draft_thread_id text,
  ADD COLUMN IF NOT EXISTS drafted_at      timestamptz;

-- One knowledge base for every draft (Chloe, 18 Nov 2026). Rows imported from
-- the staff handover sheets (the Functions knowledge base, the Manager Starter Pack).
-- The live playbook FAQs stay in inbox_playbooks; knowledge.ts merges both and
-- puts ALL of it in front of EVERY draft, whatever the email's category (a
-- donations email once said "we don't do SUP" because the SUP answer only
-- lived under general_enquiries). status: 'confirmed' | 'draft' | 'check'.
CREATE TABLE IF NOT EXISTS inbox_knowledge (
  id          text PRIMARY KEY,
  source      text NOT NULL,
  category    text,
  venue       text,
  question    text NOT NULL,
  keywords    text,
  answer      text NOT NULL,
  status      text NOT NULL DEFAULT 'draft',
  active      boolean NOT NULL DEFAULT true,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Questions the fact-checker found a customer asking that no knowledge row
-- answers. One human answer (a house note or FAQ) fixes it for good.
CREATE TABLE IF NOT EXISTS inbox_knowledge_gaps (
  id          bigserial PRIMARY KEY,
  thread_id   text,
  category    text,
  question    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS inbox_knowledge_gaps_open_idx
  ON inbox_knowledge_gaps(created_at) WHERE resolved_at IS NULL;

-- Calendar guard (28 Nov 2026, src/calendar-guard). A paid function was
-- missed because nobody put it on hello@'s calendar. sent_seen_at: the invoice
-- PDF was seen in hello@'s Sent mail (a fact, cached so Gmail is asked once).
-- cancelled_at: set on every row of the thread by the Cancel Function label,
-- so a cancellation is on record even when the thread has no booking row.
ALTER TABLE inbox_invoices
  ADD COLUMN IF NOT EXISTS sent_seen_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

-- Entries the guard itself added to hello@'s primary calendar, one per thread.
-- Only these are ever updated (date, guests, time, payment) or marked
-- CANCELLED; the team's own entries are never touched. state: live |
-- superseded (ours was deleted and the team has their own) | cancelled.
CREATE TABLE IF NOT EXISTS inbox_calendar_guard (
  thread_id      text PRIMARY KEY,
  invoice_number text NOT NULL,
  calendar_id    text NOT NULL DEFAULT 'primary',
  event_id       text NOT NULL,
  event_date     date NOT NULL,
  payload_hash   text NOT NULL,
  state          text NOT NULL DEFAULT 'live',
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Automatic follow-ups (src/autofollow, 28 Nov 2026, Chloe: "auto but maybe
-- less hectic and make sure you are 100% right"). One row per email the
-- feature sent or tried to send. The unique index IS the once-per-stage
-- stamp: a thread can never get the same stage twice, whatever reruns.
-- stage: info | quote | deposit. status: sending | sent | failed (a failed
-- send is never retried, Gmail may have sent it before erroring).
CREATE TABLE IF NOT EXISTS inbox_followup_sends (
  id               bigserial PRIMARY KEY,
  thread_id        text NOT NULL,
  stage            text NOT NULL,
  to_addr          text NOT NULL,
  subject          text NOT NULL,
  body             text NOT NULL,
  invoice_number   text,
  status           text NOT NULL DEFAULT 'sending',
  gmail_message_id text,
  error            text,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_followup_sends_stage_uq ON inbox_followup_sends(thread_id, stage);
CREATE INDEX IF NOT EXISTS inbox_followup_sends_to_idx ON inbox_followup_sends(lower(to_addr), created_at);

-- Every decision of every batch, dry or live: what would go or went, and
-- why everything else was held. For the digest line and audits.
CREATE TABLE IF NOT EXISTS inbox_followup_log (
  id         bigserial PRIMARY KEY,
  run_date   date NOT NULL,
  mode       text NOT NULL,
  thread_id  text NOT NULL,
  stage      text,
  outcome    text NOT NULL,
  code       text NOT NULL,
  reason     text NOT NULL,
  to_addr    text,
  subject    text,
  body       text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbox_followup_log_run_idx ON inbox_followup_log(run_date);
CREATE INDEX IF NOT EXISTS inbox_followup_log_thread_idx ON inbox_followup_log(thread_id, created_at);

-- One batch per Brisbane weekday, claimed before it starts.
CREATE TABLE IF NOT EXISTS inbox_followup_runs (
  run_date    date PRIMARY KEY,
  mode        text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  summary     jsonb NOT NULL DEFAULT '{}'::jsonb
);
