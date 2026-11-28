// Automatic follow-ups: the decision rules, with no Gmail, Xero or database.
// run.ts gathers the facts, this file decides, templates.ts writes the words.
//
// Chloe, 28 Nov 2026: "auto but maybe less hectic and make sure you are 100%
// right". So every rule here fails closed: when a fact is missing, unclear or
// could not be checked, the answer is "do not send".
//
// Stages, one email each per thread, ever:
//   info     function information sent, the customer went quiet (day 5)
//   quote    invoice emailed, the customer has not said yes (day 5)
//   deposit  customer confirmed, deposit not paid (day 7 after the invoice)

export type Stage = "info" | "quote" | "deposit"
export type Mode = "off" | "dry" | "on"

/** FOLLOWUP_AUTOSEND=off|dry|on, default dry. Deliberately separate from
 * ENABLE_AUTO_SEND, which this feature never reads and never changes. */
export function followupMode(raw = process.env.FOLLOWUP_AUTOSEND): Mode {
  const v = (raw ?? "dry").trim().toLowerCase()
  if (v === "on") return "on"
  if (v === "off") return "off"
  return "dry" // anything unexpected stays read only
}

export const STAGE_TIMING: Record<Stage, { minDays: number; maxDays: number }> = {
  // Older than maxDays and a "just checking in" reads oddly: left for a person.
  info: { minDays: 5, maxDays: 21 },
  quote: { minDays: 5, maxDays: 21 },
  deposit: { minDays: 7, maxDays: 28 },
}
export const MIN_DAYS_BEFORE_EVENT = 7
export const PER_CUSTOMER_GAP_DAYS = 7
export const RECENT_CONTACT_DAYS = 3
export const BATCH_CAP = 10
export const BATCH_HOUR = 10 // Brisbane
export const BATCH_LAST_HOUR = 11 // the window closes at 12:00; a late start waits for the next weekday

// ---------------------------------------------------------------------------
// Time. The container runs UTC. Queensland has no daylight saving, so Brisbane
// is always UTC+10: shift the instant and read the UTC fields. Never use
// Date#getDay() or getHours() on a raw instant (in June 2026 that put a
// Sunday's slot on "Saturday" for a customer).

const BRISBANE_OFFSET_MS = 10 * 3600_000
const WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

export function brisbaneParts(now: Date): { date: string; weekday: number; hour: number; minute: number } {
  const b = new Date(now.getTime() + BRISBANE_OFFSET_MS)
  return {
    date: b.toISOString().slice(0, 10),
    weekday: b.getUTCDay(),
    hour: b.getUTCHours(),
    minute: b.getUTCMinutes(),
  }
}

export function brisbaneDate(d: Date): string {
  return brisbaneParts(d).date
}

/** Monday to Friday, 10:00 to 11:59 Brisbane. */
export function batchWindowOpen(now: Date): boolean {
  const p = brisbaneParts(now)
  if (p.weekday === 0 || p.weekday === 6) return false
  return p.hour >= BATCH_HOUR && p.hour <= BATCH_LAST_HOUR
}

export function isIsoDay(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`))
}

/** Whole calendar days from a to b (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400_000)
}

export function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10)
}

/** The first Monday to Friday on or after this day. */
export function nextWeekday(iso: string): string {
  let d = iso
  for (let i = 0; i < 7; i++) {
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay()
    if (wd !== 0 && wd !== 6) return d
    d = addDays(d, 1)
  }
  return d
}

export function weekdayName(iso: string): string {
  return WEEKDAY[new Date(`${iso}T00:00:00Z`).getUTCDay()]!
}

// ---------------------------------------------------------------------------
// Addresses and names

export function emailOf(from: string): string {
  const m = /<([^>]+)>/.exec(from)
  return (m ? m[1]! : from).trim().toLowerCase()
}

export function displayNameOf(from: string): string {
  const i = from.indexOf("<")
  if (i <= 0) return ""
  return from.slice(0, i).trim().replace(/^["']|["']$/g, "").trim()
}

export function isTarteAddress(addr: string): boolean {
  return /@([a-z0-9-]+\.)*tarte\.com\.au$/i.test(addr.trim())
}

const UNSAFE_RECIPIENT =
  /(^|[._+-])(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce[s]?|notifications?|alerts?)([._+-]|@)|@(.*\.)?(squarespace(\.info)?|squarespace-mail\.com|wix(forms)?\.com|jotform\.com|nowbookit\.com|bopple\.(app|com)|uber\.com|ubereats\.com|xero\.com|google\.com)$/i

/** Never auto-email a relay, a robot or a platform. */
export function unsafeRecipient(addr: string): boolean {
  return !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr) || UNSAFE_RECIPIENT.test(addr)
}

const NOT_A_FIRST_NAME = new Set([
  "info", "admin", "hello", "hi", "team", "accounts", "account", "office", "reception", "events", "event",
  "bookings", "booking", "enquiries", "enquiry", "sales", "support", "contact", "mail", "the", "mr", "mrs",
  "ms", "miss", "dr", "mx", "manager", "hr", "payroll", "finance", "marketing", "no", "noreply",
  "family", "dear", "customer", "guest", "unknown", "there", "tarte",
])
const COMPANY_WORD =
  /\b(pty|ltd|limited|inc|llc|group|company|co|corp|trust|school|council|services|experiences|childcare|elc|kindy|club|association|church|clinic|studio|law|lawyers|legal|realty|properties|agency|australia|events)\b/i

function firstToken(name: string): string | null {
  const t = name.trim().split(/[\s,]+/)[0] ?? ""
  const tok = t.replace(/^[("'`]+|[)"'`.:;!]+$/g, "")
  if (!/^[A-Za-z][A-Za-z-]*[A-Za-z]$/.test(tok)) return null
  if (NOT_A_FIRST_NAME.has(tok.toLowerCase())) return null
  return tok
}

function properCase(tok: string): string {
  const mixed = /^[A-Z][a-z]/.test(tok) && tok !== tok.toUpperCase()
  if (mixed) return tok
  return tok
    .split("-")
    .map((p) => (p ? p[0]!.toUpperCase() + p.slice(1).toLowerCase() : p))
    .join("-")
}

/**
 * The customer's first name, only when it is certain: the name on our
 * booking or invoice record and the display name on every one of their own
 * emails that has one start with the same word. Anything else (no display
 * name, a company, initials, "Kate" against "Katherine") gives null, and the
 * email says "Hi there".
 */
export function firstNameIfCertain(dbName: string | null | undefined, displayNames: string[]): string | null {
  if (!dbName || COMPANY_WORD.test(dbName)) return null
  const fromDb = firstToken(dbName)
  if (!fromDb) return null
  const named = displayNames.map((d) => d.trim()).filter(Boolean)
  if (!named.length) return null
  let chosen: string | null = null
  for (const d of named) {
    if (COMPANY_WORD.test(d)) return null
    const tok = firstToken(d)
    if (!tok || tok.toLowerCase() !== fromDb.toLowerCase()) return null
    chosen ??= tok
  }
  return chosen ? properCase(chosen) : null
}

// ---------------------------------------------------------------------------
// What the words in a thread say. Customer text is dequoted first, so our own
// quoted email never counts as theirs.

function firstMatch(re: RegExp, text: string): string | null {
  const m = re.exec(text)
  return m ? m[0].trim() : null
}

const SENSITIVE_RE =
  /\b(allerg\w*|anaphyla\w*|epi-?pens?|coeliac|celiac|intoleran\w*|complain\w*|disappoint\w*|unhappy|not happy|upset|terrible|awful|appalling|unacceptable|rude|refund\w*|charge-?back|dispute\w*|food poisoning|unwell|hospital|passed away|funeral|memorial|celebration of life|wake for|condolence\w*)\b/i

/** Allergies, a complaint, a refund, illness or a death: never automatic. */
export function sensitiveTopic(text: string): string | null {
  return firstMatch(SENSITIVE_RE, text)
}

const DECLINE_RE =
  /\b(not (be )?proceed\w*|won'?t be proceed\w*|not go(ing)? ahead|not be going ahead|won'?t be going ahead|decided (not|against)|gone with (another|a different|somewhere)|go(ing)? with (another|a different|somewhere else)|booked (somewhere|elsewhere|another)|found (another|a different|somewhere)|no longer (need|require|going|proceed\w*|be (needing|requiring))|cancel\w*|postpon\w*|change of plans?|plans have changed|not (be )?(needed|required)|pass on (this|it)|give it a miss|maybe next time|another time|not interested|unsubscribe|stop (emailing|contacting)|please remove)\b/i

/** The customer said no, cancelled, postponed or asked us to stop. */
export function customerDeclined(text: string): string | null {
  return firstMatch(DECLINE_RE, text)
}

const PAID_RE =
  /\b(paid|transferred|remittance|receipt|payment (has been |was |is )?(made|sent|done|through|processed)|sent (the |a |our )?(payment|deposit|money|funds)|deposit (has been |was |is )?(paid|sent|made|done|transferred)|made (the |a )?(payment|transfer|deposit)|will (pay|transfer)|going to (pay|transfer)|pay (it |the deposit )?(today|tomorrow|this week|on|next))\b/i

/** The customer said they have paid or will pay: no deposit chaser. */
export function customerMentionsPayment(text: string): string | null {
  return firstMatch(PAID_RE, text)
}

const PROMISE_RE =
  /\b(get back to you|come back to you|be in touch|let you know|check (with|on|in with) (the |our )?(team|chef|kitchen|manager|shawna|chloe|georgia|events)|confirm (with|back)|find out|look into|follow (up|this up)|chase (this|it)|waiting (on|for) (the |our )?(team|chef|kitchen|manager|confirmation)|once (we|i) (hear|have|know|confirm|check)|(i|we)('| wi)ll (send|forward|email|call|ring|confirm|check|get|have|organise|sort|pop)|(i|we) will (send|forward|email|call|ring|confirm|check|get|have|organise|sort)|touch base|bear with us|give (me|us) a (day|couple|few))\b/i

/** Our last email said we would come back to them: the ball is in our court. */
export function weOwePromise(text: string): string | null {
  return firstMatch(PROMISE_RE, text)
}

const UNAVAILABLE_RE =
  /\b(unfortunately|fully booked|booked out|not available|unavailable|no availability|can'?t (accommodate|fit|host|do|offer)|cannot (accommodate|fit|host|do|offer)|unable to (accommodate|host|fit|offer|do)|don'?t (do|offer|host)|do not (do|offer|host))\b/i

/** Our last email said no or not that day: a "keen to book?" would jar. */
export function weSaidUnavailable(text: string): string | null {
  return firstMatch(UNAVAILABLE_RE, text)
}

// ---------------------------------------------------------------------------
// Money. A deposit reminder to someone who has paid is the worst email this
// can send (28 Nov 2026: a customer's deposit was paid by a friend, so the
// payer name did not match). Any line that could be theirs blocks it.

export interface MoneyLine {
  source: "bank transaction" | "prepayment" | "overpayment" | "bank statement line"
  amount: number
  date: string // YYYY-MM-DD
  name: string
  reference: string
  contactId?: string | null
  /** A prepayment or overpayment still holding credit: counts whatever its date. */
  open?: boolean
}

const round2 = (n: number): number => Math.round(n * 100) / 100

/** How far back money counts: 30 days, or 3 days before the invoice email
 * when that is earlier. */
export function moneySince(today: string, triggerDate: string): string {
  const a = addDays(today, -30)
  const b = addDays(triggerDate, -3)
  return a < b ? a : b
}

function nameWords(name: string | null | undefined): string[] {
  return (name ?? "")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((w) => w.length > 2 && !NOT_A_FIRST_NAME.has(w))
}

function refMentions(reference: string, numbers: string[]): boolean {
  const ref = reference.toLowerCase().replace(/\s+/g, "")
  if (!ref) return false
  for (const raw of numbers) {
    const n = raw.toLowerCase()
    if (ref.includes(n)) return true
    // Banks cut references short (one arrived as "TARTE-2026-0007", Nov 2026).
    const m = /tarte-?\d{4}-?\d{2,5}/.exec(ref)
    if (m && m[0].length >= 13 && n.replace(/-/g, "").startsWith(m[0].replace(/-/g, ""))) return true
    const tail = n.split("-").pop() ?? ""
    if (tail.length >= 5 && ref.includes(tail)) return true
  }
  return false
}

/** Why we cannot rule out that this customer has already paid, or null. */
export function paymentEvidence(
  lines: MoneyLine[],
  expect: { amounts: number[]; customerName: string | null; invoiceNumbers: string[]; contactId: string | null; since: string }
): string | null {
  const amounts = expect.amounts.filter((a) => a > 0).map(round2)
  const words = nameWords(expect.customerName)
  for (const l of lines) {
    const inWindow = !l.date || l.date >= expect.since
    if (!inWindow && !l.open) continue
    const what = `${l.source} ${l.amount.toFixed(2)} on ${l.date} from "${l.name || "?"}"`
    if (expect.contactId && l.contactId && l.contactId === expect.contactId && l.source !== "bank statement line")
      return `${what} is on this customer's Xero contact`
    if (refMentions(l.reference, expect.invoiceNumbers)) return `${what} quotes the invoice number`
    if (words.length && words.some((w) => l.name.toLowerCase().includes(w))) return `${what} carries the customer's name`
    // Amount alone only counts in the window: someone else's old credit of
    // the same size cannot be this customer's payment.
    if (inWindow && amounts.some((a) => Math.abs(Math.abs(l.amount) - a) < 0.01)) return `${what} is exactly the deposit or total`
  }
  return null
}

// ---------------------------------------------------------------------------
// The thread

export interface Msg {
  id: string
  from: string
  to: string[]
  cc: string[]
  subject: string
  date: Date
  text: string // dequoted plain text
  labelIds: string[]
  attachmentNames: string[]
  messageIdHeader?: string
  references?: string
}

export interface PendingDraft {
  id: string
  ourNudge: boolean // the LLM nudge draft we recorded on this thread
  nudgeForHuman: boolean // drafted because a person is needed: never replaced
  unchanged: boolean // its text is still exactly what we drafted
}

export interface InvoiceFacts {
  number: string // latest standard invoice on the thread
  numbers: string[] // every invoice number on the thread
  eventDate: string | null
  venueSpace: string | null
  customerName: string | null
  customerEmail: string | null
  confirmed: boolean
  amountPaid: number
  hasBalance: boolean
  bookingType: string | null
  deposit: number
  total: number
}

export interface XeroFacts {
  error?: string
  invoiceId: string | null
  status: string | null
  amountPaid: number
  amountCredited: number
  contactId: string | null
}

export interface Facts {
  stage: Stage
  threadId: string
  today: string // Brisbane YYYY-MM-DD
  hello: string
  dbThreadState: string | null
  category: string | null
  messages: Msg[]
  ourAutoMessageIds: string[]
  pendingDrafts: PendingDraft[]
  cancelLabel: boolean
  stageAlreadySent: boolean
  /** info stage: an earlier LLM nudge. none, ours still pending, or done
   * (staff sent or deleted it). */
  legacyNudge: "none" | "pending" | "done"
  dbName: string | null
  bookingState: string | null
  bookingEventDate: string | null
  cancelledAt: boolean
  hasInvoice: boolean
  invoice?: InvoiceFacts
  xeroInvoiceId?: string | null
  paymentRows: number
  openQuestions: number
  nbiHighTea: boolean
  nbiBookingSinceTrigger: boolean
  xero?: XeroFacts
  money?: { lines: MoneyLine[]; error?: string; statementError?: string }
  crossThread?: { customerEmailedSince: boolean; weEmailedRecently: boolean; error?: string }
}

export type Outcome = "send" | "wait" | "skip" | "human"

export interface Decision {
  stage: Stage
  threadId: string
  outcome: Outcome
  code: string // stable grouping key
  detail: string
  to?: string
  firstName?: string | null
  triggerDate?: string
  triggerId?: string
  tailId?: string
  subject?: string
  deleteDraftIds?: string[]
  qualified?: string[] // what passed, for the report
}

/** Is this pending draft our own LLM nudge? New nudges record their id in
 * meta.nudgeDraftId. Older ones only set meta.nudge, which a later normal
 * draft could leave behind, so for those the draft must also be newer than
 * hello@'s last email (a nudge follows our email; a stale reply draft that
 * staff answered by hand is older than their answer). */
export function isOurNudgeDraft(meta: Record<string, unknown> | undefined, draftId: string, lastHelloAt: Date | null): boolean {
  if (!meta) return false
  if (meta["nudgeDraftId"] === draftId) return true
  if (meta["nudge"] !== true || meta["draftId"] !== draftId) return false
  const at = typeof meta["draftedAt"] === "string" ? Date.parse(meta["draftedAt"]) : NaN
  return Number.isFinite(at) && lastHelloAt !== null && at > lastHelloAt.getTime()
}

const COMMITTED_BOOKING = new Set(["slot_selected", "deposit_invoiced", "deposit_paid", "balance_invoiced", "paid", "cancelled"])
const PAID_BOOKING = new Set(["deposit_paid", "balance_invoiced", "paid"])

export function isHello(m: Msg, hello: string): boolean {
  return emailOf(m.from) === hello.toLowerCase()
}

export function isCustomer(m: Msg): boolean {
  return !isTarteAddress(emailOf(m.from))
}

export function mentionsInvoice(m: Msg, numbers: string[]): boolean {
  const names = m.attachmentNames.map((f) => f.toLowerCase())
  return names.some((f) => numbers.some((n) => f.includes(n.toLowerCase())))
}

/** Find the email this stage follows up, or say why there is none. Every
 * stage needs: hello@ wrote last, nobody but our own earlier auto
 * follow-ups after the trigger, and no customer message after it. */
export function locateTrigger(
  f: Facts
): { ok: true; trigger: Msg; tail: Msg; lastCustomerBefore: Msg | null } | { ok: false; outcome: Outcome; code: string; detail: string } {
  const msgs = f.messages
  const auto = new Set(f.ourAutoMessageIds)
  const tail = msgs[msgs.length - 1]
  if (!tail) return { ok: false, outcome: "skip", code: "no_messages", detail: "thread has no messages" }
  if (!isHello(tail, f.hello)) {
    return isCustomer(tail)
      ? { ok: false, outcome: "skip", code: "customer_wrote_last", detail: `the customer wrote last (${brisbaneDate(tail.date)}), the normal reply flow owns it` }
      : { ok: false, outcome: "skip", code: "staff_wrote_last", detail: `${emailOf(tail.from)} wrote last, not hello@` }
  }
  let idx = -1
  if (f.stage === "info") {
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (isHello(msgs[i]!, f.hello) && !auto.has(msgs[i]!.id)) {
        idx = i
        break
      }
    }
  } else {
    const nums = f.invoice?.numbers ?? []
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!
      if (isHello(m, f.hello) && m.labelIds.includes("SENT") && mentionsInvoice(m, nums)) {
        idx = i
        break
      }
    }
    if (idx < 0) return { ok: false, outcome: "skip", code: "invoice_email_not_found", detail: "no email from hello@ carrying the invoice PDF in this thread" }
    for (let i = idx + 1; i < msgs.length; i++) {
      const m = msgs[i]!
      if (isHello(m, f.hello) && !auto.has(m.id))
        return { ok: false, outcome: "skip", code: "staff_followed_up", detail: `staff emailed again on ${brisbaneDate(m.date)} after the invoice` }
    }
  }
  if (idx < 0) return { ok: false, outcome: "skip", code: "no_hello_message", detail: "hello@ never wrote in this thread" }
  const trigger = msgs[idx]!
  for (let i = idx + 1; i < msgs.length; i++) {
    const m = msgs[i]!
    // Belt and braces with the stamp: one automatic email per silence.
    if (auto.has(m.id))
      return { ok: false, outcome: "skip", code: "auto_followed_up", detail: `we already followed this email up automatically on ${brisbaneDate(m.date)}` }
    if (isCustomer(m)) return { ok: false, outcome: "skip", code: "customer_replied", detail: `the customer replied on ${brisbaneDate(m.date)}` }
    if (!isHello(m, f.hello)) return { ok: false, outcome: "skip", code: "staff_wrote_after", detail: `${emailOf(m.from)} wrote after our email` }
  }
  let lastCustomerBefore: Msg | null = null
  for (let i = idx - 1; i >= 0; i--) {
    if (isCustomer(msgs[i]!)) {
      lastCustomerBefore = msgs[i]!
      break
    }
  }
  return { ok: true, trigger, tail, lastCustomerBefore }
}

const STAGE_WORD: Record<Stage, string> = { info: "function info", quote: "invoice", deposit: "invoice" }

/**
 * Every rule but the cross-checks that need a network (the LLM read, the
 * per-customer gap and the batch cap, applied in run.ts and pickBatch).
 * First failing rule wins. "send" here means "eligible".
 */
export function decide(f: Facts): Decision {
  const base = { stage: f.stage, threadId: f.threadId }
  const no = (outcome: Outcome, code: string, detail: string, extra: Partial<Decision> = {}): Decision => ({ ...base, outcome, code, detail, ...extra })
  const passed: string[] = []

  if (f.stageAlreadySent) return no("skip", "stage_already_sent", `this thread already had its ${f.stage} follow-up`)
  if (!f.messages.length) return no("skip", "no_messages", "thread has no messages")
  if (f.messages.some((m) => m.labelIds.includes("TRASH") || m.labelIds.includes("SPAM")))
    return no("skip", "trashed", "thread is in Trash or Spam")
  if (f.dbThreadState === "dismissed_by_staff") return no("skip", "dismissed", "staff dismissed this thread")
  if (f.stage === "info" && (f.dbThreadState === "handled_manual" || f.dbThreadState === "handed_off"))
    return no("skip", "staff_handling", `staff took this thread over (${f.dbThreadState})`)

  // Cancelled, three ways.
  if (f.bookingState === "cancelled") return no("skip", "cancelled", "booking is cancelled")
  if (f.cancelledAt) return no("skip", "cancelled", "invoice is marked cancelled")
  if (f.cancelLabel) return no("skip", "cancelled", "thread carries the Cancel Function label")
  passed.push("not cancelled (booking, invoice, label)")

  if (f.category === "events_tea_garden_high_tea" || f.nbiHighTea)
    return no("skip", "nbi_high_tea", "a Now Book It high tea, not a function")

  // What the records say: booking, invoice, money, event date. Checked
  // before the thread so the reason given is the real one.
  if (f.stage === "info") {
    if (f.hasInvoice) return no("skip", "has_invoice", "thread has an invoice (quote and deposit stages apply instead)")
    if (f.bookingState && COMMITTED_BOOKING.has(f.bookingState)) return no("skip", "booking_committed", `booking is ${f.bookingState}`)
    if (f.legacyNudge === "done") return no("skip", "earlier_nudge_done", "an earlier follow-up draft was sent or deleted by staff")
    if (f.nbiBookingSinceTrigger) return no("skip", "booked_on_nbi", "the customer made a Now Book It booking after our email")
    if (f.bookingEventDate && isIsoDay(f.bookingEventDate)) {
      const until = daysBetween(f.today, f.bookingEventDate)
      if (until < MIN_DAYS_BEFORE_EVENT) return no("skip", "event_too_close", `the date they asked about (${f.bookingEventDate}) is ${until} days away`)
      passed.push(`asked-about date ${f.bookingEventDate} is ${until} days away`)
    }
  } else {
    const inv = f.invoice
    if (!inv) return no("skip", "no_invoice", "no invoice facts")
    if (!isIsoDay(inv.eventDate)) return no("skip", "no_event_date", "invoice has no event date")
    const until = daysBetween(f.today, inv.eventDate)
    if (until < MIN_DAYS_BEFORE_EVENT) return no("skip", "event_too_close", `event ${inv.eventDate} is ${until} days away`)
    passed.push(`event ${inv.eventDate} is ${until} days away`)
    if (f.stage === "quote" && inv.confirmed) return no("skip", "already_confirmed", "customer already confirmed (deposit stage applies)")
    if (f.stage === "deposit" && !inv.confirmed) return no("skip", "not_confirmed", "customer has not confirmed (quote stage applies)")
    if (inv.bookingType && inv.bookingType !== "private_hire") return no("skip", "not_private_hire", `invoice booking type is ${inv.bookingType}`)
    if (inv.amountPaid > 0) return no("skip", "money_recorded", `amount paid ${inv.amountPaid.toFixed(2)} is on the invoice`)
    if (inv.hasBalance) return no("skip", "balance_invoice_exists", "a balance invoice exists, so the deposit is in")
    if (f.bookingState && PAID_BOOKING.has(f.bookingState)) return no("skip", "booking_paid", `booking is ${f.bookingState}`)
    if (f.paymentRows > 0) return no("skip", "payment_on_record", "a payment (claimed or verified) is on record for this thread")
    passed.push("nothing paid on the invoice, booking or payments record")
  }

  // Thread shape: hello@ last, nobody since, customer quiet.
  const loc = locateTrigger(f)
  if (!loc.ok) return no(loc.outcome, loc.code, loc.detail)
  const { trigger, tail, lastCustomerBefore } = loc
  const triggerDate = brisbaneDate(trigger.date)
  passed.push(`hello@ wrote last; nothing from the customer since our ${STAGE_WORD[f.stage]} email of ${triggerDate}`)

  // Who it goes to.
  let to: string | null = lastCustomerBefore ? emailOf(lastCustomerBefore.from) : null
  if (!to && f.stage !== "info") {
    const outside = [...trigger.to, ...trigger.cc].map(emailOf).filter((a) => !isTarteAddress(a))
    if (outside.length === 1 && f.invoice?.customerEmail && outside[0] === f.invoice.customerEmail.toLowerCase()) to = outside[0]!
  }
  if (!to) return no("skip", "no_customer_address", "could not tell who the customer is")
  if (isTarteAddress(to)) return no("skip", "tarte_address", `${to} is a Tarte address`)
  if (unsafeRecipient(to)) return no("skip", "unsafe_address", `${to} is a relay or robot address`)
  const ourRecipients = [...trigger.to, ...trigger.cc].map(emailOf)
  if (!ourRecipients.includes(to)) return no("skip", "trigger_not_to_customer", `our last email went to ${ourRecipients.join(", ") || "nobody"}, not ${to}`)
  if (f.invoice?.customerEmail && f.invoice.customerEmail.toLowerCase() !== to)
    return no("skip", "invoice_address_differs", `invoice is made out to ${f.invoice.customerEmail.toLowerCase()}, the thread customer is ${to}`)
  passed.push(`to ${to}, the customer on the thread${f.invoice ? " and on the invoice" : ""}`)

  // When.
  const age = daysBetween(triggerDate, f.today)
  const t = STAGE_TIMING[f.stage]
  if (age < t.minDays) {
    const due = nextWeekday(addDays(triggerDate, t.minDays))
    return no("wait", "not_due_yet", `day ${age} of ${t.minDays}, due ${due}`, { to, triggerDate })
  }
  if (age > t.maxDays) return no("skip", "too_old", `our email was ${age} days ago (limit ${t.maxDays}), left for a person`, { to, triggerDate })
  passed.push(`day ${age} after our email (stage needs ${t.minDays} to ${t.maxDays})`)

  // Words.
  const customerText = f.messages.filter(isCustomer).map((m) => m.text).join("\n")
  const sens = sensitiveTopic(customerText)
  if (sens) return no("human", "sensitive_topic", `the customer wrote "${sens}" (allergy, complaint, refund or similar)`)
  const declined = customerDeclined(customerText)
  if (declined) return no("skip", "customer_declined", `the customer wrote "${declined}"`)
  if (f.stage !== "info") {
    const paid = customerMentionsPayment(customerText)
    if (paid) return no("skip", "customer_mentions_payment", `the customer wrote "${paid}"`)
  }
  const promise = weOwePromise(trigger.text)
  if (promise) return no("human", "we_owe_a_reply", `our last email said "${promise}"`)
  if (f.stage === "info") {
    const unavailable = weSaidUnavailable(trigger.text)
    if (unavailable) return no("skip", "we_said_unavailable", `our last email said "${unavailable}"`)
  }
  if (f.openQuestions > 0) return no("human", "open_questions", `the fact-checker left ${f.openQuestions} customer question(s) unanswered on our last draft`)
  passed.push("no allergy, complaint, refund, decline or payment talk; we promised nothing")

  // Drafts on the thread.
  const deleteDraftIds: string[] = []
  for (const d of f.pendingDrafts) {
    if (d.ourNudge && d.unchanged && !d.nudgeForHuman) deleteDraftIds.push(d.id)
    else return no("human", "draft_pending", d.ourNudge ? "our old nudge draft was edited or is waiting for a person" : "a draft is waiting on the thread")
  }
  if (f.stage === "info" && f.legacyNudge === "pending" && !deleteDraftIds.length)
    return no("human", "draft_pending", "our earlier nudge draft is not where we left it")
  passed.push(deleteDraftIds.length ? `old unsent nudge draft ${deleteDraftIds.join(", ")} will be deleted first` : "no draft pending")

  // Xero and the bank (quote and deposit only).
  if (f.stage !== "info") {
    const inv = f.invoice!
    const x = f.xero
    if (x?.error) return no("skip", "xero_check_failed", `Xero invoice check could not run: ${x.error}`)
    if (x?.invoiceId) {
      if (x.status === "VOIDED" || x.status === "DELETED") return no("skip", "xero_voided", `Xero invoice is ${x.status}`)
      if (x.status === "PAID" || x.amountPaid > 0 || x.amountCredited > 0)
        return no("skip", "xero_paid", `Xero invoice is ${x.status}, paid ${x.amountPaid.toFixed(2)}, credited ${x.amountCredited.toFixed(2)}`)
    }
    if (f.stage === "deposit") {
      if (!x?.invoiceId) return no("skip", "xero_no_invoice", "no Xero invoice to check")
      if (x.status !== "AUTHORISED") return no("skip", "xero_not_authorised", `Xero invoice is ${x.status ?? "unknown"}, not AUTHORISED`)
    }
    passed.push(x?.invoiceId ? `Xero invoice ${x.status}, nothing paid or credited` : "no Xero invoice (quote stage does not need one)")
    if (!f.money) return no("skip", "bank_check_failed", "bank check did not run")
    if (f.money.error) return no("skip", "bank_check_failed", `bank check could not run: ${f.money.error}`)
    if (f.stage === "deposit" && f.money.statementError)
      return no("skip", "statement_lines_unreadable", `unreconciled bank statement lines could not be read: ${f.money.statementError}`)
    // The last 30 days, or back to 3 days before the invoice went out if
    // that is longer ago.
    const since = moneySince(f.today, triggerDate)
    const ev = paymentEvidence(f.money.lines, {
      amounts: [inv.deposit, inv.total],
      customerName: inv.customerName ?? f.dbName,
      invoiceNumbers: inv.numbers,
      contactId: x?.contactId ?? null,
      since,
    })
    if (ev) return no("skip", "possible_payment", ev)
    passed.push(`no bank line, prepayment or overpayment that could be theirs since ${since}${f.money.statementError ? " (unreconciled statement lines not readable)" : ""}`)
  }

  // Elsewhere in Gmail.
  const ct = f.crossThread
  if (!ct || ct.error) return no("skip", "gmail_check_failed", `cross-thread Gmail check could not run${ct?.error ? `: ${ct.error}` : ""}`)
  if (ct.customerEmailedSince) return no("skip", "customer_emailed_elsewhere", "the customer has emailed hello@ since, in another thread")
  if (ct.weEmailedRecently) return no("skip", "we_emailed_recently", `hello@ emailed them in the last ${RECENT_CONTACT_DAYS} days`)
  passed.push("customer has not emailed us anywhere since; we have not emailed them in the last 3 days")

  const names = f.messages.filter((m) => emailOf(m.from) === to).map((m) => displayNameOf(m.from))
  const firstName = firstNameIfCertain(f.invoice?.customerName ?? f.dbName, names)
  passed.push(firstName ? `name "${firstName}" matches the record and their emails` : `name not certain, "Hi there"`)

  return {
    ...base,
    outcome: "send",
    code: "eligible",
    detail: "all checks passed",
    to,
    firstName,
    triggerDate,
    triggerId: trigger.id,
    tailId: tail.id,
    subject: tail.subject,
    deleteDraftIds,
    qualified: passed,
  }
}

// ---------------------------------------------------------------------------
// The batch: at most BATCH_CAP, one per customer, and none to a customer who
// had an auto follow-up in the last PER_CUSTOMER_GAP_DAYS days.

const STAGE_ORDER: Record<Stage, number> = { deposit: 0, quote: 1, info: 2 }

export function pickBatch(
  decisions: Decision[],
  recentlyAutoEmailed: Set<string>,
  cap = BATCH_CAP
): Decision[] {
  const eligible = decisions
    .filter((d) => d.outcome === "send")
    .sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || (a.triggerDate ?? "").localeCompare(b.triggerDate ?? "") || a.threadId.localeCompare(b.threadId))
  const seen = new Set<string>()
  let taken = 0
  for (const d of eligible) {
    const to = (d.to ?? "").toLowerCase()
    if (recentlyAutoEmailed.has(to)) {
      Object.assign(d, { outcome: "skip", code: "customer_gap", detail: `this customer had an automatic follow-up in the last ${PER_CUSTOMER_GAP_DAYS} days` })
      continue
    }
    if (seen.has(to)) {
      Object.assign(d, { outcome: "wait", code: "one_per_customer", detail: "another follow-up to this customer goes first; this one waits at least 7 days" })
      continue
    }
    if (taken >= cap) {
      Object.assign(d, { outcome: "wait", code: "batch_full", detail: `batch cap of ${cap} reached, waits for the next weekday` })
      continue
    }
    seen.add(to)
    taken++
  }
  return decisions
}
