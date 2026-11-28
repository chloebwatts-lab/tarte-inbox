// Calendar guard rules: pure functions, no Google, no database.
//
// 28 Nov 2026: Currumbin missed a paid function (Hideout lunch, 12 guests,
// deposit paid 16 Nov) because nobody wrote it on hello@'s own calendar, the
// diary the team works from. The guard checks every real upcoming booking
// against that calendar and adds an entry when there is none. These rules
// decide when a booking is already there, and what an added entry says.
//
// Matching is deliberately generous to the team's own entries: they title
// functions by hand ("<first name> hideout lunch", "TBC <first name> Hideout",
// "<nickname> <company> FUNCTION - deposit sent"), so a first name, a last
// name or the email name is enough. When nothing names the customer but
// exactly one unexplained entry sits on the date of exactly one unexplained
// booking, that entry is taken to be it (a booking under one first name whose
// entry was typed under a shortened one plus the company name).

import { brisbaneDate, customerDeclined, daysBetween, isCustomer, isHello, locateTrigger, mentionsInvoice, type Facts, type Msg } from "../autofollow/rules.js"

/** One real booking, read from the invoice rows of one email thread. */
export interface GuardBooking {
  threadId: string
  /** The first invoice raised on the thread (deposit or table booking invoice). */
  invoiceNumber: string
  /** Every invoice on the thread, oldest first, with its kind. */
  invoices: { number: string; kind: string }[]
  /** Highest inbox_invoices.id on the thread, used to keep the newest of duplicates. */
  latestId: number
  eventDate: string // YYYY-MM-DD, Brisbane
  customerName: string | null
  customerEmail: string | null
  guests: number | null
  venueSpace: string | null
  timeLabel: string | null
  packageName: string | null
  dietaries: string | null
  bookingType: string | null
  /** Money recorded against the booking (0 when blank). */
  amountPaid: number
  /** Invoice total incl GST, when it can be worked out. */
  total: number | null
  /** True for a quote that has been invoiced but not yet accepted: the entry
   * says "TBC" until the customer confirms or pays. */
  tbc?: boolean
}

/** One entry on hello@'s primary calendar, as the guard sees it. */
export interface CalEntry {
  id: string
  /** Every Brisbane day the entry covers (multi-day all-day entries cover several). */
  days: string[]
  summary: string
  eventType?: string | null
  organizerEmail?: string | null
  status?: string | null
  /** Thread id when the guard itself made this entry, else null. */
  guardThreadId: string | null
}

export type Decision =
  | { kind: "ours"; entryId: string }
  | { kind: "matched"; entryId: string; summary: string; how: "name" | "only_entry" }
  | { kind: "cancelled_on_calendar"; entryId: string; summary: string }
  | { kind: "duplicate"; of: string }
  | { kind: "add" }

/** Prefix every guard event id starts with (Google ids: [a-v0-9]{5,1024}). */
export const GUARD_ID_PREFIX = "tarteguard"

/** Deterministic Google event id for a booking, from its first invoice number,
 * so a rerun (or a lost database row) can never add the same booking twice. */
export function guardEventId(invoiceNumber: string): string {
  const digits = invoiceNumber.replace(/[^0-9]/g, "")
  const id = `${GUARD_ID_PREFIX}${digits}`
  if (!/^[a-v0-9]{5,1024}$/.test(id) || !digits) throw new Error(`cannot make an event id from ${invoiceNumber}`)
  return id
}

// ---------------------------------------------------------------------------
// Which calendar entries are bookings at all

const HIRE_RE = /paddle\s*-?\s*board\s*hire|kayak\s*hire|paddle\s*hire|\bsup\s*hire\b|tarte paddle hire/i
const CANCELLED_TITLE_RE = /^\s*cancell?ed\b/i

export function isCancelledTitle(summary: string): boolean {
  return CANCELLED_TITLE_RE.test(summary)
}

/** Same rules as Tarte Kitchen's functions page (src/lib/functions/calendar.ts
 * isTeamBooking): drop Gmail's own "Reservation at ..." cards, invites from
 * outside Tarte, Acuity paddle board and kayak hire, CANCELLED titles and
 * deleted or empty entries. */
export function isFunctionEntry(e: CalEntry): boolean {
  if (e.status === "cancelled") return false
  if (e.eventType === "fromGmail") return false
  const org = e.organizerEmail?.toLowerCase()
  if (org && !org.endsWith("@tarte.com.au")) return false
  const s = (e.summary ?? "").trim()
  if (!s) return false
  if (/^reservation at\b/i.test(s)) return false
  if (HIRE_RE.test(s)) return false
  if (isCancelledTitle(s)) return false
  return true
}

// ---------------------------------------------------------------------------
// Names

/** Lower case, apostrophes dropped (O'Brien = OBrien), everything else that is
 * not a letter or digit becomes a space. */
export function normalise(s: string): string {
  return ` ${s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['\u2019`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `
}

const NAME_STOP = new Set(["mr", "mrs", "ms", "miss", "dr", "the", "and", "unknown"])
const EMAIL_STOP = new Set([
  "info", "admin", "hello", "contact", "mail", "email", "enquiries", "enquiry", "accounts",
  "office", "bookings", "booking", "events", "event", "team", "sales", "reception", "gmail",
])

/** The words a title can name the customer by: first name, last name (3+
 * letters each) and the email local part (whole, and its words). */
export function nameKeys(b: Pick<GuardBooking, "customerName" | "customerEmail">): string[] {
  const keys = new Set<string>()
  const words = normalise(b.customerName ?? "").trim().split(" ").filter(Boolean)
  const nameWords = words.filter((w) => w.length >= 3 && !NAME_STOP.has(w) && /[a-z]/.test(w))
  if (nameWords.length) {
    keys.add(nameWords[0]!)
    keys.add(nameWords[nameWords.length - 1]!)
  }
  const local = (b.customerEmail ?? "").split("@")[0] ?? ""
  if (local) {
    const whole = local.toLowerCase().replace(/[^a-z0-9]/g, "")
    if (whole.length >= 3 && !EMAIL_STOP.has(whole)) keys.add(whole)
    for (const w of local.toLowerCase().split(/[^a-z]+/)) {
      if (w.length >= 3 && !EMAIL_STOP.has(w) && !NAME_STOP.has(w)) keys.add(w)
    }
  }
  return [...keys]
}

/** Does this title name the customer? A key must start a word in the title
 * ("smith" finds "SMITHS", "kat" finds "Katie"), so "lee" does not hit
 * "Ashlee" and "ann" does not hit "Joanne". */
export function titleNames(summary: string, keys: string[]): boolean {
  const t = normalise(summary)
  return keys.some((k) => t.includes(` ${k}`))
}

// ---------------------------------------------------------------------------
// Matching

export function sameCustomer(a: GuardBooking, b: GuardBooking): boolean {
  const ea = a.customerEmail?.trim().toLowerCase()
  const eb = b.customerEmail?.trim().toLowerCase()
  if (ea && eb && ea === eb) return true
  const na = normalise(a.customerName ?? "").trim()
  const nb = normalise(b.customerName ?? "").trim()
  return Boolean(na && nb && na === nb && na.includes(" "))
}

/** The same customer on the same date across two threads (re-sent quotes,
 * a fresh thread for the balance) is one booking. Keep the newest. */
export function dedupe(bookings: GuardBooking[]): { keep: GuardBooking[]; dropped: Map<string, string> } {
  const sorted = [...bookings].sort((a, b) => b.latestId - a.latestId)
  const keep: GuardBooking[] = []
  const dropped = new Map<string, string>()
  for (const b of sorted) {
    const twin = keep.find((k) => k.eventDate === b.eventDate && sameCustomer(k, b))
    if (twin) dropped.set(b.threadId, twin.invoiceNumber)
    else keep.push(b)
  }
  keep.sort((a, b) => a.eventDate.localeCompare(b.eventDate) || a.latestId - b.latestId)
  return { keep, dropped }
}

/**
 * Phase 1, no Gmail needed: bookings already covered by the guard's own entry,
 * named by a team entry, or marked CANCELLED by the team on that date. Returns
 * a decision per thread, or null when the booking is still unexplained.
 * `claimed` collects the team entries a booking was matched to by name.
 */
export function matchByName(
  bookings: GuardBooking[],
  entries: CalEntry[],
  ourEntryByThread: Map<string, string>
): { decisions: Map<string, Decision | null>; claimed: Set<string> } {
  const decisions = new Map<string, Decision | null>()
  const claimed = new Set<string>()
  for (const b of bookings) {
    const ours = ourEntryByThread.get(b.threadId)
    if (ours) {
      decisions.set(b.threadId, { kind: "ours", entryId: ours })
      continue
    }
    const keys = nameKeys(b)
    const onDay = entries.filter((e) => e.days.includes(b.eventDate))
    const named = onDay.filter((e) => isFunctionEntry(e) && titleNames(e.summary, keys))
    if (named.length) {
      // Prefer the team's own entry over one the guard made for another thread.
      const pick = named.find((e) => !e.guardThreadId) ?? named[0]!
      for (const e of named) if (!e.guardThreadId) claimed.add(e.id)
      decisions.set(b.threadId, { kind: "matched", entryId: pick.id, summary: pick.summary, how: "name" })
      continue
    }
    const cancelled = onDay.find(
      (e) => e.status !== "cancelled" && isCancelledTitle(e.summary) && titleNames(e.summary, keys)
    )
    if (cancelled) {
      decisions.set(b.threadId, { kind: "cancelled_on_calendar", entryId: cancelled.id, summary: cancelled.summary })
      continue
    }
    decisions.set(b.threadId, null)
  }
  return { decisions, claimed }
}

/**
 * Phase 2, only for real bookings still unexplained after phase 1: on a date
 * with exactly one such booking and exactly one team function entry nobody
 * claimed, that entry is the booking. Everything else gets added.
 */
export function matchLeftovers(
  unexplained: GuardBooking[],
  entries: CalEntry[],
  claimed: Set<string>
): Map<string, Decision> {
  const out = new Map<string, Decision>()
  const byDay = new Map<string, GuardBooking[]>()
  for (const b of unexplained) byDay.set(b.eventDate, [...(byDay.get(b.eventDate) ?? []), b])
  for (const [day, list] of byDay) {
    const free = entries.filter(
      (e) => e.days.includes(day) && !e.guardThreadId && !claimed.has(e.id) && isFunctionEntry(e)
    )
    if (list.length === 1 && free.length === 1) {
      out.set(list[0]!.threadId, { kind: "matched", entryId: free[0]!.id, summary: free[0]!.summary, how: "only_entry" })
      continue
    }
    for (const b of list) out.set(b.threadId, { kind: "add" })
  }
  return out
}

/** Both phases in one go, for tests and for callers that already know which
 * bookings are real. */
export function planGuard(
  bookings: GuardBooking[],
  entries: CalEntry[],
  ourEntryByThread: Map<string, string> = new Map()
): Map<string, Decision> {
  const { keep, dropped } = dedupe(bookings)
  const { decisions, claimed } = matchByName(keep, entries, ourEntryByThread)
  const left = keep.filter((b) => decisions.get(b.threadId) === null)
  const rest = matchLeftovers(left, entries, claimed)
  const out = new Map<string, Decision>()
  for (const [t, of] of dropped) out.set(t, { kind: "duplicate", of })
  for (const b of keep) out.set(b.threadId, decisions.get(b.threadId) ?? rest.get(b.threadId) ?? { kind: "add" })
  return out
}

// ---------------------------------------------------------------------------
// The TBC tier (28 Nov 2026). Fiona Green declined 17 minutes after her
// invoice went out and still got a TBC entry, so a quote is only TBC while the
// thread says it is still open. The checks are the follow-ups code's own
// (src/autofollow/rules.ts): locateTrigger's customer_wrote_last, its decline
// words, and its way of finding the invoice email.

/** A TBC entry is only for an invoice emailed this recently. */
export const TBC_MAX_DAYS = 30

export type TbcVerdict =
  | { ok: true; invoiceSentOn: string }
  | { ok: false; code: "declined" | "customer_wrote_last" | "too_old" | "invoice_email_not_found" | "not_hello_last"; detail: string }

/**
 * Is this invoiced, unconfirmed quote still an open TBC? All must hold:
 * hello@ sent the last message (a customer who wrote last belongs to the
 * normal reply flow), the invoice email is at most TBC_MAX_DAYS old, and
 * nothing the customer wrote after the invoice reads as a no. A decline is
 * checked first and is permanent ("declined"), whoever wrote last.
 */
export function tbcVerdict(msgs: Msg[], invoiceNumbers: string[], hello: string, today: string): TbcVerdict {
  let idx = -1
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!
    if (isHello(m, hello) && m.labelIds.includes("SENT") && mentionsInvoice(m, invoiceNumbers)) {
      idx = i
      break
    }
  }
  if (idx < 0) return { ok: false, code: "invoice_email_not_found", detail: "no email from hello@ carrying the invoice in this thread" }
  for (let i = idx + 1; i < msgs.length; i++) {
    const m = msgs[i]!
    if (!isCustomer(m)) continue
    const no = customerDeclined(m.text)
    if (no) return { ok: false, code: "declined", detail: `the customer wrote "${no}" on ${brisbaneDate(m.date)}` }
  }
  const located = locateTrigger({ stage: "quote", messages: msgs, ourAutoMessageIds: [], hello, invoice: { numbers: invoiceNumbers } } as unknown as Facts)
  if (!located.ok) {
    if (located.code === "customer_wrote_last") return { ok: false, code: "customer_wrote_last", detail: located.detail }
    if (located.code === "staff_wrote_last" || located.code === "no_messages") return { ok: false, code: "not_hello_last", detail: located.detail }
    // staff or our own follow-up after the invoice, hello@ still last: still open.
  }
  const sentOn = brisbaneDate(msgs[idx]!.date)
  const age = daysBetween(sentOn, today)
  if (age > TBC_MAX_DAYS) return { ok: false, code: "too_old", detail: `the invoice went out ${age} days ago (limit ${TBC_MAX_DAYS})` }
  return { ok: true, invoiceSentOn: sentOn }
}

// ---------------------------------------------------------------------------
// What an added entry says

/** "12:00pm - 2:00pm", "10:00am-1:00pm", "1:30pm", "3:00pm onwards",
 * "12:00pm (arrival from 11:30am)", "11-2pm". Returns 24h HH:MM, or null when
 * there is no time (the entry is then all day). */
export function parseTimeLabel(label: string | null | undefined): { start: string; end: string | null } | null {
  if (!label) return null
  const s = label.toLowerCase().replace(/\bnoon\b/g, "12:00pm").replace(/\bmidday\b/g, "12:00pm")
  const to24 = (h: number, m: number, mer: string): string => {
    let hh = h % 12
    if (mer === "pm") hh += 12
    return `${String(hh).padStart(2, "0")}:${String(m).padStart(2, "0")}`
  }
  const range = s.match(
    /(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s*(?:-|\u2013|\u2014|to|until|till)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)/
  )
  if (range) {
    const [, h1, m1, mer1, h2, m2, mer2] = range
    const eh = Number(h2), em = Number(m2 ?? 0), sh = Number(h1), sm = Number(m1 ?? 0)
    if (eh >= 1 && eh <= 12 && sh >= 1 && sh <= 12 && em < 60 && sm < 60) {
      const end = to24(eh, em, mer2!)
      let start = to24(sh, sm, mer1 ?? mer2!)
      // "11-2pm": 11pm would be after 2pm, so it is 11am.
      if (!mer1 && start > end) start = to24(sh, sm, "am")
      return { start, end }
    }
  }
  const one = s.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)/)
  if (one) {
    const h = Number(one[1]), m = Number(one[2] ?? 0)
    if (h >= 1 && h <= 12 && m < 60) return { start: to24(h, m, one[3]!), end: null }
  }
  return null
}

/** Default length of a function with a start time and no end. */
export const DEFAULT_FUNCTION_MINUTES = 180

export function addMinutes(hhmm: string, minutes: number): { time: string; nextDay: boolean } {
  const [h, m] = hhmm.split(":").map(Number) as [number, number]
  const total = h * 60 + m + minutes
  const nextDay = total >= 24 * 60
  const t = total % (24 * 60)
  return { time: `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`, nextDay }
}

export function nextDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

function spaceShort(b: GuardBooking): string {
  const v = (b.venueSpace ?? "").toLowerCase()
  if (/hide\s?-?out/.test(v)) return "Hideout"
  if (/tea\s?garden/.test(v)) return "Tea Garden"
  if (/beach\s?house/.test(v)) return "Beach House"
  if (b.bookingType === "table_booking") return "restaurant"
  return b.venueSpace?.trim() ?? ""
}

function packageShort(b: GuardBooking, space: string): string {
  let p = (b.packageName ?? "").trim()
  if (!p) return "function"
  p = p
    .replace(/\s+in\s+(the\s+)?(hide\s?-?out|tea\s?garden|restaurant|beach\s?house|main dining room)\b.*$/i, "")
    .replace(/\bfamily\s+style\b/i, "family")
    .replace(/\bpackage\b/i, "")
  if (space) p = p.replace(new RegExp(`\\b${space.replace(/\s+/g, "\\s?")}\\b`, "i"), "")
  p = p.replace(/\s+/g, " ").trim().toLowerCase()
  return p || "function"
}

/** Status word the team would write: what money we know about. amount_paid is
 * often blank even when the customer has paid, so blank means BOOKED, never
 * "unpaid". */
export function statusWord(b: Pick<GuardBooking, "amountPaid" | "total">): string {
  if (b.amountPaid > 0 && b.total && b.amountPaid >= b.total - 0.005) return "PAID IN FULL"
  if (b.amountPaid > 0) return "DEPOSIT PAID"
  return "BOOKED"
}

/** e.g. "BOOKED Jane Smith Hideout family lunch 12pax". */
export function guardSummary(b: GuardBooking): string {
  const who = b.customerName?.trim() || (b.customerEmail ?? "").split("@")[0] || "Unknown customer"
  const space = spaceShort(b)
  const parts = [b.tbc ? "TBC" : statusWord(b), who, space, packageShort(b, space)]
  if (b.guests) parts.push(`${b.guests}pax`)
  return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim()
}

export const ADDED_LINE = "Added automatically because this booking was not on the calendar."

export const TBC_LINE =
  "Quote invoiced, customer has not said yes yet. This entry changes to BOOKED by itself when they confirm or pay."

export function guardDescription(b: GuardBooking): string {
  const money = (n: number): string => `$${n.toFixed(2)}`
  const invoices = b.invoices
    .map((i) => (i.kind === "balance" ? `${i.number} (balance)` : i.number))
    .join(", ")
  const paid =
    b.amountPaid > 0
      ? `Paid so far: ${money(b.amountPaid)}${b.total ? ` of ${money(b.total)}` : ""}`
      : `Payment: none recorded in Tarte Inbox yet, check Xero before chasing${b.total ? ` (invoice total ${money(b.total)})` : ""}`
  return [
    `Invoice: ${invoices}`,
    `Guests: ${b.guests ?? "not set"}`,
    `Package: ${b.packageName ?? "not set"}`,
    `Space: ${b.venueSpace ?? (b.bookingType === "table_booking" ? "restaurant table booking" : "not set")}`,
    `Time: ${b.timeLabel ?? "not set"}`,
    `Dietaries: ${b.dietaries?.trim() || "none noted"}`,
    `Customer: ${[b.customerName, b.customerEmail].filter(Boolean).join(", ") || "not set"}`,
    paid,
    ...(b.tbc ? [``, TBC_LINE] : []),
    ``,
    ADDED_LINE,
    `Keep this entry, or replace it with your own. If the function is cancelled, put the Gmail label "Tarte / Cancel Function" on the email thread.`,
  ].join("\n")
}

export interface GuardEventBody {
  summary: string
  description: string
  start: { dateTime?: string; date?: string; timeZone?: string }
  end: { dateTime?: string; date?: string; timeZone?: string }
}

/** The calendar entry for a booking: timed when the time label parses
 * (Brisbane, 3 hours when there is no end), otherwise all day. */
export function guardEventBody(b: GuardBooking): GuardEventBody {
  const summary = guardSummary(b)
  const description = guardDescription(b)
  const t = parseTimeLabel(b.timeLabel)
  if (!t) {
    return { summary, description, start: { date: b.eventDate }, end: { date: nextDay(b.eventDate) } }
  }
  let endDate = b.eventDate
  let end = t.end
  if (!end || end <= t.start) {
    const e = addMinutes(t.start, DEFAULT_FUNCTION_MINUTES)
    end = e.time
    if (e.nextDay) endDate = nextDay(b.eventDate)
  }
  return {
    summary,
    description,
    start: { dateTime: `${b.eventDate}T${t.start}:00+10:00`, timeZone: "Australia/Brisbane" },
    end: { dateTime: `${endDate}T${end}:00+10:00`, timeZone: "Australia/Brisbane" },
  }
}
