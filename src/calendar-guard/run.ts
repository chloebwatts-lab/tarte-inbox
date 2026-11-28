// Calendar guard: every real upcoming function booking must be on hello@'s
// primary calendar, the diary the team works from. Hourly from nbiTick.
//
// Why (28 Nov 2026): a paid Hideout lunch for 12 was missed at Currumbin. The
// invoice went out from hello@ on 11 Nov, the deposit landed on 16 Nov, and
// nobody ever wrote it on the calendar, so on the day nobody knew. Every other
// booking was there except one (a 17 guest set lunch on 5 Dec).
//
// What it does, per booking (one per email thread, from inbox_invoices):
//   real     = customer confirmed AND (the invoice was emailed from hello@,
//              seen in its Sent mail, OR money is recorded), not cancelled,
//              event today to 15 months out.
//   matched  = an entry that day names the customer (rules.ts), or the only
//              unexplained entry on a day with one unexplained booking.
//   tbc      = invoice emailed (seen in Sent) but the customer has not said
//              yes yet, same window. Treated the same way, but the entry
//              starts "TBC" (as the team writes "TBC <first name> Hideout").
//              Same fixed event id, so when they confirm or pay the guard
//              updates its own entry to BOOKED / DEPOSIT PAID.
//              A TBC quote must still be open (tbcVerdict in rules.ts, built on
//              the follow-ups checks): hello@ wrote last, the invoice went out
//              in the last 30 days, and nothing the customer wrote after it
//              reads as a no. When a quote leaves that tier (declined, aged
//              out, customer wrote last) the guard deletes its OWN TBC entry
//              (never a team entry). A decline is recorded as state
//              'declined' and the quote is never shown again.
//   missing  = add an entry in the team's own style, with a fixed event id so
//              a rerun can never add it twice.
// It never edits, moves or deletes an entry the team made. It only updates
// entries it created itself (date, guests, time, payment status), and marks
// them CANCELLED when the booking is cancelled with the Gmail label.
//
// CALENDAR_GUARD=on writes, =dry (the default) only reports, =off skips.

import { createHash } from "node:crypto"
import { google, type calendar_v3, type gmail_v1 } from "googleapis"
import { ensureGoogleAuthed } from "../google/oauth.js"
import { getThread } from "../google/gmail.js"
import { config } from "../config.js"
import { dequote } from "../lib/dequote.js"
import type { Msg } from "../autofollow/rules.js"
import { db } from "../db/pool.js"
import type { InvoiceExtraction } from "../invoice/from-thread.js"
import {
  GUARD_ID_PREFIX,
  dedupe,
  guardEventBody,
  guardEventId,
  isCancelledTitle,
  matchByName,
  matchLeftovers,
  nextDay,
  sameCustomer,
  tbcVerdict,
  type TbcVerdict,
  type CalEntry,
  type Decision,
  type GuardBooking,
  type GuardEventBody,
} from "./rules.js"

export const GUARD_CALENDAR_ID = "primary"
const WINDOW_MONTHS = 15
const CALL_GAP_MS = 400
const pace = (): Promise<void> => new Promise((r) => setTimeout(r, CALL_GAP_MS))

export type GuardMode = "on" | "dry" | "off"

export function guardMode(raw = process.env.CALENDAR_GUARD): GuardMode {
  const v = (raw ?? "dry").trim().toLowerCase()
  if (v === "on") return "on"
  if (v === "off") return "off"
  return "dry" // anything unexpected stays read only
}

/** Google and Xero errors can carry bearer tokens. Never log one. */
export function safeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return msg
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [hidden]")
    .replace(/ya29\.[A-Za-z0-9._-]+/g, "[hidden]")
    .replace(/(access_token|refresh_token|client_secret)["'=:\s]+[^\s"',&]+/gi, "$1=[hidden]")
    .slice(0, 300)
}

function todayBrisbane(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Brisbane" }).format(new Date())
}

function addMonths(iso: string, months: number): string {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + months)
  return d.toISOString().slice(0, 10)
}

function brisbaneDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Brisbane" }).format(new Date(iso))
}

function hashBody(b: GuardEventBody): string {
  return createHash("sha256").update(JSON.stringify(b)).digest("hex").slice(0, 32)
}

// ---------------------------------------------------------------------------
// Bookings from the invoice rows

interface InvoiceRow {
  id: number
  invoice_number: string
  kind: string
  thread_id: string
  draft_thread_id: string | null
  editable: Record<string, unknown>
  sent_seen_at: Date | null
  cancelled_at: Date | null
  booking_state: string | null
  verified: string | null
}

export interface Candidate {
  booking: GuardBooking
  confirmed: boolean
  cancelled: boolean
  moneyIn: boolean
  sentSeen: boolean
  gmailThreads: string[]
}

const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : 0
  return Number.isFinite(n) ? n : 0
}
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

async function loadCandidates(): Promise<Candidate[]> {
  const { rows } = await db().query<InvoiceRow>(
    `SELECT i.id, i.invoice_number, i.kind, i.thread_id, i.draft_thread_id, i.editable,
            i.sent_seen_at, i.cancelled_at, b.state AS booking_state,
            (SELECT COALESCE(SUM(p.amount), 0) FROM inbox_payments p
              WHERE p.status = 'verified' AND p.invoice_number = i.invoice_number) AS verified
       FROM inbox_invoices i
       LEFT JOIN LATERAL (
         SELECT state FROM inbox_bookings WHERE thread_id = i.thread_id ORDER BY id DESC LIMIT 1
       ) b ON TRUE
      WHERE i.thread_id IS NOT NULL AND i.thread_id <> ''
        AND i.invoice_number <> 'PENDING'
        AND i.editable IS NOT NULL
        AND (i.thread_id NOT LIKE 'fn:%' OR i.drafted_at IS NOT NULL)
      ORDER BY i.thread_id, i.id`
  )
  const byThread = new Map<string, InvoiceRow[]>()
  for (const r of rows) byThread.set(r.thread_id, [...(byThread.get(r.thread_id) ?? []), r])

  const { lineItemsFromExtraction } = await import("../invoice/from-thread.js")
  const out: Candidate[] = []
  for (const [threadId, list] of byThread) {
    const latest = list[list.length - 1]!
    const x = latest.editable
    const eventDate = str(x.event_date)
    if (!eventDate || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) continue
    const amountPaid = Math.max(...list.map((r) => num(r.editable.amount_paid)), 0)
    const verified = Math.max(...list.map((r) => num(r.verified)), 0)
    let total: number | null = null
    try {
      const items = lineItemsFromExtraction({ add_ons: [], ...x } as unknown as InvoiceExtraction)
      const t = items.reduce((s, li) => s + li.qty * li.unitPrice, 0)
      total = t > 0 ? Math.round(t * 100) / 100 : null
    } catch {
      total = null
    }
    const standard = list.filter((r) => r.kind !== "balance")
    const first = (standard[0] ?? list[0])!
    out.push({
      booking: {
        threadId,
        invoiceNumber: first.invoice_number,
        invoices: list.map((r) => ({ number: r.invoice_number, kind: r.kind })),
        latestId: latest.id,
        eventDate,
        customerName: str(x.customer_name),
        customerEmail: str(x.customer_email),
        guests: num(x.guests) || null,
        venueSpace: str(x.venue_space),
        timeLabel: str(x.time_label),
        packageName: str(x.package_name),
        dietaries: str(x.dietaries),
        bookingType: str(x.booking_type),
        amountPaid: Math.max(amountPaid, verified),
        total,
      },
      confirmed: x.customer_confirmed === true,
      cancelled: list.some((r) => r.booking_state === "cancelled" || r.cancelled_at !== null),
      // Money in: typed or swept onto the invoice, a bank-verified payment, or
      // the booking moved to deposit_paid / paid.
      moneyIn:
        amountPaid > 0 ||
        verified > 0 ||
        list.some((r) => r.booking_state === "deposit_paid" || r.booking_state === "paid"),
      sentSeen: list.some((r) => r.sent_seen_at !== null),
      gmailThreads: threadId.startsWith("fn:")
        ? [...new Set(list.map((r) => r.draft_thread_id).filter((t): t is string => Boolean(t)))]
        : [threadId],
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Google

async function clients(): Promise<{ cal: calendar_v3.Calendar; gmail: gmail_v1.Gmail }> {
  const auth = await ensureGoogleAuthed()
  return { cal: google.calendar({ version: "v3", auth }), gmail: google.gmail({ version: "v1", auth }) }
}

function toEntry(e: calendar_v3.Schema$Event): CalEntry | null {
  if (!e.id) return null
  let days: string[] = []
  if (e.start?.dateTime) days = [brisbaneDay(e.start.dateTime)]
  else if (e.start?.date) {
    const end = e.end?.date ?? nextDay(e.start.date)
    for (let d = e.start.date; d < end && days.length < 31; d = nextDay(d)) days.push(d)
    if (!days.length) days = [e.start.date]
  }
  if (!days.length) return null
  const guardThread = e.extendedProperties?.private?.tarteGuardThread ?? null
  return {
    id: e.id,
    days,
    summary: (e.summary ?? "").trim(),
    eventType: e.eventType ?? null,
    organizerEmail: e.organizer?.email ?? null,
    status: e.status ?? null,
    guardThreadId: guardThread ?? (e.id.startsWith(GUARD_ID_PREFIX) ? `?${e.id}` : null),
  }
}

async function listEntries(cal: calendar_v3.Calendar, from: string, to: string): Promise<CalEntry[]> {
  const out: CalEntry[] = []
  let pageToken: string | undefined
  let pages = 0
  do {
    const r = await cal.events.list({
      calendarId: GUARD_CALENDAR_ID,
      timeMin: new Date(`${from}T00:00:00+10:00`).toISOString(),
      timeMax: new Date(`${nextDay(to)}T00:00:00+10:00`).toISOString(),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 250,
      pageToken,
    })
    for (const e of r.data.items ?? []) {
      const entry = toEntry(e)
      if (entry) out.push(entry)
    }
    pageToken = r.data.nextPageToken ?? undefined
    pages++
  } while (pageToken && pages < 20)
  return out
}

function partFilenames(p: gmail_v1.Schema$MessagePart | undefined, acc: string[] = []): string[] {
  if (!p) return acc
  if (p.filename) acc.push(p.filename)
  for (const s of p.parts ?? []) partFilenames(s, acc)
  return acc
}

function sentWithInvoice(m: gmail_v1.Schema$Message, numbers: string[]): boolean {
  const labels = m.labelIds ?? []
  if (!labels.includes("SENT") || labels.includes("DRAFT")) return false
  const names = partFilenames(m.payload ?? undefined).map((f) => f.toLowerCase())
  return names.some((f) => numbers.some((n) => f.includes(n.toLowerCase())))
}

const isNotFound = (msg: string): boolean => /404|not found|410|deleted/i.test(msg)

/** Was one of these invoice PDFs emailed from hello@? Looks in the booking's
 * own thread first, then searches Sent mail for the file name (an invoice can
 * go out in a different thread). Unsent drafts never count. */
async function invoiceWasSent(gmail: gmail_v1.Gmail, threadIds: string[], numbers: string[]): Promise<boolean> {
  for (const id of threadIds) {
    await pace()
    try {
      const t = await gmail.users.threads.get({ userId: "me", id, format: "full" })
      if ((t.data.messages ?? []).some((m) => sentWithInvoice(m, numbers))) return true
    } catch (e) {
      if (!isNotFound(safeError(e))) throw e
    }
  }
  for (const n of numbers) {
    await pace()
    const r = await gmail.users.messages.list({ userId: "me", q: `in:sent filename:${n}`, maxResults: 5 })
    for (const m of r.data.messages ?? []) {
      if (!m.id) continue
      await pace()
      const full = await gmail.users.messages.get({ userId: "me", id: m.id, format: "full" })
      if (sentWithInvoice(full.data, numbers)) return true
    }
  }
  return false
}

/** The "Function CANCELLED" notice hello@ sends accounts@ when the cancel
 * label is used. Before 28 Nov 2026 a cancellation on a thread with no booking
 * row left no other trace, so an add is checked against it first. */
async function cancellationNoticeSent(gmail: gmail_v1.Gmail, b: GuardBooking): Promise<boolean> {
  const terms = [...b.invoices.map((i) => `"${i.number}"`), `"${b.threadId}"`].join(" OR ")
  await pace()
  const r = await gmail.users.messages.list({
    userId: "me",
    q: `in:sent subject:"Function CANCELLED" (${terms})`,
    maxResults: 1,
  })
  return (r.data.messages ?? []).length > 0
}

const isTbcTitle = (s: string): boolean => /^\s*tbc\b/i.test(s)

function toMsg(p: Awaited<ReturnType<typeof getThread>>["messages"][number]): Msg {
  return {
    id: p.id, from: p.from, to: p.to, cc: p.cc, subject: p.subject, date: p.date,
    text: dequote(p.bodyText ?? ""), labelIds: p.labelIds, attachmentNames: p.attachmentNames ?? [],
    messageIdHeader: p.messageIdHeader, references: p.references,
  }
}

/** Delete an entry the guard made itself. Already gone is fine. */
async function deleteOurEntry(cal: calendar_v3.Calendar, id: string): Promise<void> {
  await pace()
  try {
    await cal.events.delete({ calendarId: GUARD_CALENDAR_ID, eventId: id })
  } catch (e) {
    if (!isNotFound(safeError(e))) throw e
  }
}

function eventResource(b: GuardBooking, body: GuardEventBody): calendar_v3.Schema$Event {
  return {
    ...body,
    status: "confirmed",
    extendedProperties: { private: { tarteGuardThread: b.threadId, tarteGuardInvoice: b.invoiceNumber } },
  }
}

/** Insert with the fixed id; if Google already knows the id (a rerun, or an
 * entry that was deleted), update writes or revives it. */
async function writeOurEntry(cal: calendar_v3.Calendar, id: string, ev: calendar_v3.Schema$Event): Promise<void> {
  await pace()
  try {
    await cal.events.insert({ calendarId: GUARD_CALENDAR_ID, requestBody: { ...ev, id } })
  } catch (e) {
    if (!/409|already exists|duplicate|410/i.test(safeError(e))) throw e
    await pace()
    await cal.events.update({ calendarId: GUARD_CALENDAR_ID, eventId: id, requestBody: ev })
  }
}

// ---------------------------------------------------------------------------
// The run

interface GuardRow {
  thread_id: string
  invoice_number: string
  event_id: string
  payload_hash: string
  state: string
}

export interface PlanLine {
  date: string
  invoice: string
  customer: string
  outcome:
    | "on calendar"
    | "on calendar (ours)"
    | "add"
    | "update ours"
    | "mark ours cancelled"
    | "remove ours"
    | "skip"
  detail: string
  eventId?: string
  summary?: string
}

export interface GuardResult {
  mode: "on" | "dry"
  window: { from: string; to: string }
  checked: number
  lines: PlanLine[]
  added: PlanLine[]
  updated: PlanLine[]
  errors: string[]
}

let running = false

export async function runCalendarGuard(opts: { dryRun: boolean }): Promise<GuardResult> {
  const mode = opts.dryRun ? "dry" : "on"
  const from = todayBrisbane()
  const to = addMonths(from, WINDOW_MONTHS)
  const result: GuardResult = { mode, window: { from, to }, checked: 0, lines: [], added: [], updated: [], errors: [] }
  if (running) {
    result.errors.push("a guard run is already in progress")
    return result
  }
  running = true
  try {
    await runOnce(opts.dryRun, from, to, result)
  } finally {
    running = false
  }
  return result
}

async function runOnce(dryRun: boolean, from: string, to: string, result: GuardResult): Promise<void> {
  const all = await loadCandidates()
  const { cal, gmail } = await clients()
  const entries = await listEntries(cal, from, to)
  const guardRows = new Map(
    (await db().query<GuardRow>(`SELECT thread_id, invoice_number, event_id, payload_hash, state FROM inbox_calendar_guard`)).rows.map(
      (r) => [r.thread_id, r]
    )
  )

  const line = (b: GuardBooking, outcome: PlanLine["outcome"], detail: string, extra: Partial<PlanLine> = {}): PlanLine => {
    const l: PlanLine = { date: b.eventDate, invoice: b.invoiceNumber, customer: b.customerName ?? b.customerEmail ?? "unknown", outcome, detail, ...extra }
    result.lines.push(l)
    return l
  }

  const inWindow = all.filter((c) => c.booking.eventDate >= from && c.booking.eventDate <= to)

  // Our own entries, by thread: from the event's private property, else the
  // database row (an entry the team moved out of the window still counts).
  const ourEntryByThread = new Map<string, string>()
  const liveIds = new Map(entries.map((e) => [e.id, e]))
  for (const e of entries) {
    if (e.guardThreadId && !e.guardThreadId.startsWith("?")) ourEntryByThread.set(e.guardThreadId, e.id)
  }
  for (const [threadId, row] of guardRows) {
    if (ourEntryByThread.has(threadId) || row.state !== "live") continue
    if (liveIds.has(row.event_id)) {
      ourEntryByThread.set(threadId, row.event_id)
      continue
    }
    if (!inWindow.some((c) => c.booking.threadId === threadId)) continue
    try {
      await pace()
      const got = await cal.events.get({ calendarId: GUARD_CALENDAR_ID, eventId: row.event_id })
      if (got.data.status && got.data.status !== "cancelled") ourEntryByThread.set(threadId, row.event_id)
    } catch (e) {
      if (!isNotFound(safeError(e))) result.errors.push(`check our entry ${row.event_id}: ${safeError(e)}`)
    }
  }

  // Cancelled bookings: our own entry (only ours) gets a CANCELLED title once.
  for (const c of inWindow.filter((c) => c.cancelled)) {
    const b = c.booking
    const ourId = ourEntryByThread.get(b.threadId)
    if (!ourId) {
      line(b, "skip", "booking cancelled")
      continue
    }
    const current = liveIds.get(ourId)?.summary ?? ""
    if (isCancelledTitle(current) || guardRows.get(b.threadId)?.state === "cancelled") {
      line(b, "skip", "booking cancelled, our entry already marked")
      continue
    }
    if (isTbcTitle(current)) {
      // A quote that was never booked: no CANCELLED line, just take our TBC entry off.
      const l = line(b, "remove ours", "quote cancelled, our TBC entry removed", { eventId: ourId })
      if (dryRun) {
        result.updated.push(l)
        continue
      }
      try {
        await deleteOurEntry(cal, ourId)
        await markRow(b, ourId, "dropped")
        ourEntryByThread.delete(b.threadId)
        result.updated.push(l)
      } catch (e) {
        result.errors.push(`${b.invoiceNumber}: ${safeError(e)}`)
      }
      continue
    }
    const summary = `CANCELLED ${current || b.customerName || b.invoiceNumber}`
    const l = line(b, "mark ours cancelled", "booking cancelled with the Gmail label", { eventId: ourId, summary })
    if (dryRun) {
      result.updated.push(l)
      continue
    }
    try {
      await pace()
      await cal.events.patch({ calendarId: GUARD_CALENDAR_ID, eventId: ourId, requestBody: { summary } })
      await db().query(`UPDATE inbox_calendar_guard SET state = 'cancelled', updated_at = now() WHERE thread_id = $1`, [b.threadId])
      result.updated.push(l)
    } catch (e) {
      result.errors.push(`${b.invoiceNumber}: ${safeError(e)}`)
    }
  }

  const live = inWindow.filter((c) => !c.cancelled)
  const confirmed = live.filter((c) => c.confirmed)
  const { keep: keepConfirmed, dropped: droppedConfirmed } = dedupe(confirmed.map((c) => c.booking))
  // Invoiced but not confirmed: a TBC tier. A quote for a customer and date
  // that already has a confirmed booking is that booking's, never a second one.
  const unconfirmed = live.filter((c) => !c.confirmed)
  const { keep: keepUnconfirmed, dropped: droppedUnconfirmed } = dedupe(unconfirmed.map((c) => c.booking))
  const tbcKept = keepUnconfirmed.filter((u) => !keepConfirmed.some((k) => k.eventDate === u.eventDate && sameCustomer(k, u)))
  const byThread = new Map(live.map((c) => [c.booking.threadId, c]))
  for (const u of keepUnconfirmed) {
    if (!tbcKept.includes(u)) line(u, "skip", "customer has not confirmed, a confirmed booking covers it")
  }
  for (const b of tbcKept) b.tbc = true
  const hello = config().HELLO_MAILBOX.toLowerCase()
  const today = todayBrisbane()
  const verdicts = new Map<string, TbcVerdict | null>()
  /** The thread's verdict for a TBC quote; null when Gmail could not be read. */
  const verdictFor = async (b: GuardBooking): Promise<TbcVerdict | null> => {
    if (verdicts.has(b.threadId)) return verdicts.get(b.threadId)!
    let out: TbcVerdict | null = null
    try {
      let last: TbcVerdict | null = null
      for (const tid of byThread.get(b.threadId)!.gmailThreads) {
        await pace()
        let msgs: Msg[]
        try {
          msgs = (await getThread(tid)).messages.map(toMsg)
        } catch (e) {
          if (isNotFound(safeError(e))) continue
          throw e
        }
        const v = tbcVerdict(msgs, b.invoices.map((i) => i.number), hello, today)
        if (v.ok || v.code !== "invoice_email_not_found") {
          last = v
          break
        }
        last = last ?? v
      }
      out = last ?? { ok: false, code: "invoice_email_not_found", detail: "thread not found" }
    } catch (e) {
      result.errors.push(`${b.invoiceNumber}: could not read the thread for the TBC check (${safeError(e)}), retry next hour`)
    }
    verdicts.set(b.threadId, out)
    return out
  }
  const goneFromTbc = new Set<string>()
  for (const b of tbcKept) {
    const row = guardRows.get(b.threadId)
    const ourId = ourEntryByThread.get(b.threadId)
    if (row?.state === "declined") {
      goneFromTbc.add(b.threadId)
      line(b, "skip", "the customer declined, never shown as TBC again")
      if (!ourId) continue
    }
    if (!ourId) continue
    const v = row?.state === "declined" ? ({ ok: false, code: "declined", detail: "recorded as declined" } as TbcVerdict) : await verdictFor(b)
    // null: Gmail unreadable, leave things as they are. Invoice not found: cannot tell, leave it.
    if (v === null || v.ok || v.code === "invoice_email_not_found") continue
    goneFromTbc.add(b.threadId)
    const current = liveIds.get(ourId)?.summary ?? ""
    if (!isTbcTitle(current)) {
      line(b, "skip", `no longer TBC (${v.detail}) but our entry no longer says TBC, left alone`)
      continue
    }
    const l = line(b, "remove ours", `no longer TBC: ${v.detail}`, { eventId: ourId, summary: current })
    if (dryRun) {
      result.updated.push(l)
      continue
    }
    try {
      await deleteOurEntry(cal, ourId)
      await markRow(b, ourId, v.code === "declined" ? "declined" : "dropped")
      ourEntryByThread.delete(b.threadId)
      liveIds.delete(ourId)
      result.updated.push(l)
    } catch (e) {
      result.errors.push(`${b.invoiceNumber}: remove failed (${safeError(e)})`)
    }
  }
  for (const [threadId, of] of [...droppedConfirmed, ...droppedUnconfirmed]) {
    line(byThread.get(threadId)!.booking, "skip", `same customer and date as ${of}`)
  }
  const keep = [...keepConfirmed, ...tbcKept.filter((b) => !goneFromTbc.has(b.threadId))].sort(
    (a, b) => a.eventDate.localeCompare(b.eventDate) || a.latestId - b.latestId
  )
  result.checked = keep.length

  const { decisions, claimed } = matchByName(keep, entries, ourEntryByThread)
  // An entry naming a cancelled or duplicate booking is that booking's,
  // never a stand-in for someone else's on the same day.
  const others = inWindow.filter((c) => !keep.some((k) => k.threadId === c.booking.threadId)).map((c) => c.booking)
  for (const id of matchByName(others, entries, new Map()).claimed) claimed.add(id)

  // Bookings nothing explains yet: only real ones (sent or paid) go further.
  const unexplained: GuardBooking[] = []
  for (const b of keep) {
    if (decisions.get(b.threadId) !== null) continue
    const c = byThread.get(b.threadId)!
    // A TBC quote is real only once the invoice has been emailed; money
    // alone (with no yes) does not make it one.
    let real = b.tbc ? c.sentSeen : c.moneyIn || c.sentSeen
    if (!real) {
      try {
        real = await invoiceWasSent(gmail, c.gmailThreads, b.invoices.map((i) => i.number))
        if (real) {
          // A fact, not an action: cached even in a dry run to save Gmail quota.
          await db().query(`UPDATE inbox_invoices SET sent_seen_at = now() WHERE thread_id = $1 AND sent_seen_at IS NULL`, [b.threadId])
        }
      } catch (e) {
        result.errors.push(`${b.invoiceNumber}: could not check Sent mail (${safeError(e)}), retry next hour`)
        line(b, "skip", "could not check Sent mail this hour")
        continue
      }
    }
    if (real && b.tbc) {
      const v = await verdictFor(b)
      if (v === null) {
        line(b, "skip", "could not read the thread for the TBC check this hour")
        continue
      }
      if (!v.ok) {
        line(b, "skip", `not TBC: ${v.detail}`)
        if (v.code === "declined" && !dryRun) await markRow(b, guardEventId(b.invoiceNumber), "declined")
        continue
      }
    }
    if (!real) {
      line(b, "skip", b.tbc ? "customer has not confirmed and the invoice is not emailed yet" : "invoice not emailed yet and no money recorded")
      continue
    }
    unexplained.push(b)
  }
  const leftovers = matchLeftovers(unexplained, entries, claimed)

  for (const b of keep) {
    const d: Decision | undefined = decisions.get(b.threadId) ?? leftovers.get(b.threadId)
    if (!d) continue // already reported as skipped
    if (d.kind === "matched") {
      line(b, "on calendar", `${d.how === "name" ? "named in" : "only entry that day:"} "${d.summary}"`, { eventId: d.entryId })
      const row = guardRows.get(b.threadId)
      if (row && row.state === "live" && !dryRun) {
        // Our entry was deleted and the team now has their own: leave it gone.
        await db().query(`UPDATE inbox_calendar_guard SET state = 'superseded', updated_at = now() WHERE thread_id = $1`, [b.threadId])
      }
      continue
    }
    if (d.kind === "cancelled_on_calendar") {
      line(b, "skip", `the team marked it cancelled on the calendar: "${d.summary}" (apply the Cancel Function label to settle it)`)
      continue
    }
    if (d.kind === "duplicate") continue
    const body = guardEventBody(b)
    const hash = hashBody(body)
    if (d.kind === "ours") {
      const row = guardRows.get(b.threadId)
      if (row && row.payload_hash === hash) {
        line(b, "on calendar (ours)", "no change", { eventId: d.entryId })
        continue
      }
      const l = line(b, "update ours", row ? "booking details changed" : "our entry had no record, rewriting it", { eventId: d.entryId, summary: body.summary })
      if (dryRun) {
        result.updated.push(l)
        continue
      }
      try {
        await pace()
        await cal.events.patch({
          calendarId: GUARD_CALENDAR_ID,
          eventId: d.entryId,
          requestBody: { summary: body.summary, description: body.description, start: body.start, end: body.end },
        })
        await saveRow(b, d.entryId, hash, "live")
        result.updated.push(l)
      } catch (e) {
        result.errors.push(`${b.invoiceNumber}: ${safeError(e)}`)
      }
      continue
    }
    // d.kind === "add"
    const c = byThread.get(b.threadId)!
    try {
      if (await cancellationNoticeSent(gmail, b)) {
        line(b, "skip", "a Function CANCELLED notice was sent for this booking")
        continue
      }
    } catch (e) {
      result.errors.push(`${b.invoiceNumber}: could not check for a cancellation notice (${safeError(e)}), retry next hour`)
      line(b, "skip", "could not check for a cancellation notice this hour")
      continue
    }
    const eventId = guardRows.get(b.threadId)?.event_id ?? guardEventId(b.invoiceNumber)
    const why = b.tbc ? "invoice emailed, customer has not confirmed yet, TBC" : c.moneyIn ? "money recorded" : "invoice emailed from hello@"
    const l = line(b, "add", `not on the calendar (${why})`, { eventId, summary: body.summary })
    if (dryRun) {
      result.added.push(l)
      continue
    }
    try {
      await writeOurEntry(cal, eventId, eventResource(b, body))
      await saveRow(b, eventId, hash, "live")
      result.added.push(l)
    } catch (e) {
      result.errors.push(`${b.invoiceNumber}: add failed (${safeError(e)})`)
    }
  }
  result.lines.sort((a, b) => a.date.localeCompare(b.date) || a.invoice.localeCompare(b.invoice))
}

async function markRow(b: GuardBooking, eventId: string, state: string): Promise<void> {
  await db().query(
    `INSERT INTO inbox_calendar_guard (thread_id, invoice_number, calendar_id, event_id, event_date, payload_hash, state)
     VALUES ($1, $2, $3, $4, $5::date, '', $6)
     ON CONFLICT (thread_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
    [b.threadId, b.invoiceNumber, GUARD_CALENDAR_ID, eventId, b.eventDate, state]
  )
}

async function saveRow(b: GuardBooking, eventId: string, hash: string, state: string): Promise<void> {
  await db().query(
    `INSERT INTO inbox_calendar_guard (thread_id, invoice_number, calendar_id, event_id, event_date, payload_hash, state)
     VALUES ($1, $2, $3, $4, $5::date, $6, $7)
     ON CONFLICT (thread_id) DO UPDATE
       SET invoice_number = EXCLUDED.invoice_number, event_id = EXCLUDED.event_id,
           event_date = EXCLUDED.event_date, payload_hash = EXCLUDED.payload_hash,
           state = EXCLUDED.state, updated_at = now()`,
    [b.threadId, b.invoiceNumber, GUARD_CALENDAR_ID, eventId, b.eventDate, hash, state]
  )
}

/** One line per booking, for the script and the logs. */
export function formatPlan(r: GuardResult): string {
  const out = [
    `Calendar guard ${r.mode === "dry" ? "DRY RUN" : "LIVE"}: ${r.checked} booking(s) from ${r.window.from} to ${r.window.to}`,
    ...r.lines.map(
      (l) =>
        `${l.date}  ${l.invoice}  ${l.customer.padEnd(20)}  ${l.outcome.toUpperCase()}: ${l.detail}` +
        (l.summary ? `\n    -> "${l.summary}" [${l.eventId}]` : "")
    ),
  ]
  if (r.errors.length) out.push(`Errors:`, ...r.errors.map((e) => `  ${e}`))
  return out.join("\n")
}
