// Automatic follow-ups: gather the facts, decide (rules.ts), send the fixed
// wording (templates.ts). One batch a weekday at about 10:00 Brisbane.
//
// FOLLOWUP_AUTOSEND=on sends, =dry (the default) only logs what it would
// send, =off skips. Independent of ENABLE_AUTO_SEND, which is never read here.
// Only these follow-ups auto-send; every other reply stays a draft.
//
// Safety, in order: a stamp per thread and stage (unique index) so nothing
// repeats; every rule in rules.ts; Xero and the bank for anything that could
// be a payment; a read of the thread by the model that can only veto; a fresh
// look at the thread just before sending.

import { db } from "../db/pool.js"
import { config } from "../config.js"
import {
  applyLabel,
  deleteDraft,
  draftIdsByThread,
  getDraftText,
  getThread,
  labelIdIfExists,
  searchMessageIds,
  sendInThreadReply,
  type ParsedMessage,
  type ParsedThread,
} from "../google/gmail.js"
import { dequote } from "../lib/dequote.js"
import type { InvoiceExtraction } from "../invoice/from-thread.js"
import {
  BATCH_CAP,
  PER_CUSTOMER_GAP_DAYS,
  RECENT_CONTACT_DAYS,
  addDays,
  batchWindowOpen,
  brisbaneParts,
  daysBetween,
  decide,
  emailOf,
  followupMode,
  isHello,
  isIsoDay,
  isOurNudgeDraft,
  isTarteAddress,
  MIN_DAYS_BEFORE_EVENT,
  pickBatch,
  type Decision,
  type Facts,
  type InvoiceFacts,
  type Mode,
  type Msg,
  type PendingDraft,
  type Stage,
} from "./rules.js"
import { buildBody } from "./templates.js"
import { judgeFollowup } from "./judge.js"
import { loadMoneyLines, safeXeroError, xeroInvoiceFacts, type MoneyFacts } from "./money.js"

export const AUTO_HANDLED = "Tarte / Auto-handled"
const CANCEL_LABEL = "Tarte / Cancel Function"
const FUNCTION_CATEGORIES = ["events_tea_garden_functions", "events_beach_house_functions"]
const JUDGE_LIMIT = 30

// ---------------------------------------------------------------------------
// Gmail, paced. hello@'s Gmail quota is shared with the minute tick and the
// hourly sweeps; back-to-back test runs at 400 ms gaps ran it out for a few
// minutes (28 Nov 2026), so one read a second. Reads
// wait between calls and retry a quota error twice. Sends are never retried.

const GMAIL_GAP_MS = 1000
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
let lastGmail = 0
async function gmailRead<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = lastGmail + GMAIL_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    lastGmail = Date.now()
    try {
      return await fn()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (attempt < 2 && /quota|rate ?limit|429|backend error|503|ECONNRESET|ETIMEDOUT/i.test(msg)) {
        await sleep(30_000 * (attempt + 1))
        continue
      }
      throw e
    }
  }
}
const isGone = (e: unknown): boolean => /404|not found|410/i.test(e instanceof Error ? e.message : String(e))
const shortErr = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 120)

// ---------------------------------------------------------------------------
// Gathering

function toMsg(p: ParsedMessage): Msg {
  return {
    id: p.id,
    from: p.from,
    to: p.to,
    cc: p.cc,
    subject: p.subject,
    date: p.date,
    text: dequote(p.bodyText ?? ""),
    labelIds: p.labelIds,
    attachmentNames: p.attachmentNames ?? [],
    messageIdHeader: p.messageIdHeader,
    references: p.references,
  }
}

const norm = (s: unknown): string => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "")
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : 0
  return Number.isFinite(n) ? n : 0
}

interface ThreadRow {
  thread_id: string
  category: string | null
  state: string | null
  info_followed_up_at: Date | null
  meta: Record<string, unknown>
}

interface BookingRow {
  state: string
  customer_name: string | null
  event_date: string | null
  nudged_at: Date | null
}

interface SendRow {
  thread_id: string
  stage: Stage
  to_addr: string
  status: string
  gmail_message_id: string | null
  created_at: Date
}

async function threadRow(threadId: string): Promise<ThreadRow | null> {
  const r = await db().query<ThreadRow>(
    `SELECT thread_id, category, state, info_followed_up_at, meta FROM inbox_threads WHERE thread_id = $1`,
    [threadId]
  )
  return r.rows[0] ?? null
}

async function bookingRow(threadId: string): Promise<BookingRow | null> {
  const r = await db().query<BookingRow>(
    `SELECT state, customer_name, to_char(event_date, 'YYYY-MM-DD') AS event_date, nudged_at
       FROM inbox_bookings WHERE thread_id = $1 ORDER BY id DESC LIMIT 1`,
    [threadId]
  )
  return r.rows[0] ?? null
}

interface RunContext {
  today: string
  now: Date
  hello: string
  sends: SendRow[]
  drafts: Map<string, string[]>
  cancelLabelId: string | null
  money: MoneyFacts | null
}

async function pendingDraftsFor(ctx: RunContext, thread: ParsedThread, row: ThreadRow | null): Promise<PendingDraft[]> {
  const threadId = thread.threadId
  const ids = ctx.drafts.get(threadId) ?? []
  const lastHello = lastHelloDate(thread.messages.map(toMsg), ctx.hello)
  const out: PendingDraft[] = []
  for (const id of ids) {
    const ourNudge = isOurNudgeDraft(row?.meta, id, lastHello)
    let unchanged = false
    if (ourNudge) {
      const d = await gmailRead(() => getDraftText(id)).catch(() => null)
      unchanged = Boolean(d && norm(d.body) === norm(row?.meta["draftBody"]))
    }
    out.push({ id, ourNudge, unchanged, nudgeForHuman: row?.meta["nudgeForHuman"] === true })
  }
  return out
}

function baseFacts(ctx: RunContext, stage: Stage, thread: ParsedThread, row: ThreadRow | null): Facts {
  const msgs = thread.messages.map(toMsg)
  const cancelLabel = ctx.cancelLabelId ? thread.messages.some((m) => m.labelIds.includes(ctx.cancelLabelId!)) : false
  const oq = row?.meta["openQuestions"]
  return {
    stage,
    threadId: thread.threadId,
    today: ctx.today,
    hello: ctx.hello,
    dbThreadState: row?.state ?? null,
    category: row?.category ?? null,
    messages: msgs,
    ourAutoMessageIds: ctx.sends.filter((s) => s.thread_id === thread.threadId && s.gmail_message_id).map((s) => s.gmail_message_id!),
    pendingDrafts: [],
    cancelLabel,
    stageAlreadySent: ctx.sends.some((s) => s.thread_id === thread.threadId && s.stage === stage),
    legacyNudge: "none",
    dbName: null,
    bookingState: null,
    bookingEventDate: null,
    cancelledAt: false,
    hasInvoice: false,
    paymentRows: 0,
    openQuestions: Array.isArray(oq) ? oq.length : 0,
    nbiHighTea: false,
    nbiBookingSinceTrigger: false,
  }
}

function lastCustomerAddr(msgs: Msg[]): string | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const a = emailOf(msgs[i]!.from)
    if (!isTarteAddress(a)) return a
  }
  return null
}

function lastHelloDate(msgs: Msg[], hello: string): Date | null {
  for (let i = msgs.length - 1; i >= 0; i--) if (isHello(msgs[i]!, hello)) return msgs[i]!.date
  return null
}

async function nbiFacts(addr: string | null, eventDate: string | null, since: Date | null, today: string): Promise<{ highTea: boolean; bookedSince: boolean }> {
  if (!addr) return { highTea: false, bookedSince: false }
  const r = await db().query<{ service: string; booking_date: string; booked_at: Date | null }>(
    `SELECT service, to_char(booking_date, 'YYYY-MM-DD') AS booking_date, booked_at
       FROM inbox_nbi_bookings WHERE lower(email) = $1 AND status <> 'Cancelled'`,
    [addr]
  )
  const highTea = r.rows.some(
    (b) => /high ?tea/i.test(b.service) && (eventDate ? b.booking_date === eventDate : b.booking_date >= today)
  )
  const bookedSince = Boolean(since) && r.rows.some((b) => b.booked_at && b.booked_at.getTime() > since!.getTime())
  return { highTea, bookedSince }
}

/** Optimistic stand-ins for the network checks: used for a first pass, so
 * Xero and Gmail are only asked about threads that pass everything else. */
function optimistic(f: Facts): Facts {
  return {
    ...f,
    xero: f.stage === "info" ? undefined : { invoiceId: "pending", status: "AUTHORISED", amountPaid: 0, amountCredited: 0, contactId: null },
    money: f.stage === "info" ? undefined : { lines: [] },
    crossThread: { customerEmailedSince: false, weEmailedRecently: false },
  }
}

async function crossThread(addr: string, since: Date): Promise<NonNullable<Facts["crossThread"]>> {
  try {
    const after = Math.floor(since.getTime() / 1000) + 1
    const theirs = await gmailRead(() => searchMessageIds(`from:${addr} after:${after} -in:drafts`, 5))
    const ours = await gmailRead(() => searchMessageIds(`in:sent to:${addr} newer_than:${RECENT_CONTACT_DAYS}d`, 5))
    return { customerEmailedSince: theirs.length > 0, weEmailedRecently: ours.length > 0 }
  } catch (e) {
    return { customerEmailedSince: true, weEmailedRecently: true, error: e instanceof Error ? e.message.slice(0, 120) : "error" }
  }
}

// --- info stage candidates ---

function unreadable(stage: Stage, threadId: string, e: unknown): Decision {
  return isGone(e)
    ? { stage, threadId, outcome: "skip", code: "thread_gone", detail: "the Gmail thread no longer exists" }
    : { stage, threadId, outcome: "skip", code: "gmail_unavailable", detail: `Gmail could not be read (${shortErr(e)}), tried again next weekday` }
}

async function infoFacts(ctx: RunContext, failed: Decision[]): Promise<Facts[]> {
  const { rows } = await db().query<ThreadRow>(
    `SELECT t.thread_id, t.category, t.state, t.info_followed_up_at, t.meta
       FROM inbox_threads t
      WHERE t.category = ANY($1)
        AND t.state IN ('sent_by_human','auto_sent','drafted')
        AND t.last_processed_at > now() - interval '45 days'
        AND NOT EXISTS (
          SELECT 1 FROM inbox_invoices i
           WHERE (i.thread_id = t.thread_id OR i.draft_thread_id = t.thread_id) AND i.invoice_number <> 'PENDING'
        )
      ORDER BY t.last_processed_at`,
    [FUNCTION_CATEGORIES]
  )
  const out: Facts[] = []
  for (const row of rows) {
    let thread: ParsedThread
    try {
      thread = await gmailRead(() => getThread(row.thread_id))
    } catch (e) {
      failed.push(unreadable("info", row.thread_id, e))
      continue
    }
    const f = baseFacts(ctx, "info", thread, row)
    const b = await bookingRow(row.thread_id)
    f.dbName = b?.customer_name ?? null
    f.bookingState = b?.state ?? null
    f.bookingEventDate = b?.event_date ?? null
    f.pendingDrafts = await pendingDraftsFor(ctx, thread, row)
    if (row.info_followed_up_at || b?.nudged_at) f.legacyNudge = f.pendingDrafts.some((d) => d.ourNudge) ? "pending" : "done"
    const addr = lastCustomerAddr(f.messages)
    const nbi = await nbiFacts(addr, null, lastHelloDate(f.messages, ctx.hello), ctx.today)
    f.nbiHighTea = nbi.highTea
    f.nbiBookingSinceTrigger = nbi.bookedSince
    out.push(f)
  }
  return out
}

// --- quote and deposit candidates ---

interface InvoiceRow {
  id: number
  invoice_number: string
  kind: string
  thread_id: string
  draft_thread_id: string | null
  editable: InvoiceExtraction & Record<string, unknown>
  cancelled_at: Date | null
  xero_invoice_id: string | null
  customer_name: string | null
  customer_email: string | null
}

export interface IgnoredNote {
  invoice: string
  why: string
}

async function invoiceFacts(ctx: RunContext, ignored: IgnoredNote[], failed: Decision[]): Promise<Facts[]> {
  const { rows } = await db().query<InvoiceRow>(
    `SELECT id, invoice_number, kind, thread_id, draft_thread_id, editable, cancelled_at, xero_invoice_id, customer_name, customer_email
       FROM inbox_invoices
      WHERE invoice_number <> 'PENDING' AND thread_id IS NOT NULL AND thread_id <> '' AND editable IS NOT NULL
        AND (thread_id NOT LIKE 'fn:%' OR drafted_at IS NOT NULL)
      ORDER BY thread_id, id`
  )
  const byThread = new Map<string, InvoiceRow[]>()
  for (const r of rows) byThread.set(r.thread_id, [...(byThread.get(r.thread_id) ?? []), r])
  const { expectedAmounts } = await import("../xero/deposit-sweep.js")
  const out: Facts[] = []
  for (const [dbThreadId, list] of byThread) {
    const standard = list.filter((r) => r.kind !== "balance")
    const latest = standard[standard.length - 1]
    if (!latest) continue // balance rows only: the deposit is in
    const x = latest.editable
    const eventDate = typeof x.event_date === "string" ? x.event_date : null
    if (!isIsoDay(eventDate)) {
      ignored.push({ invoice: latest.invoice_number, why: "no event date on the invoice" })
      continue
    }
    if (eventDate < ctx.today) continue // finished events are not candidates at all
    const numbers = list.map((r) => r.invoice_number)
    let amounts = { total: 0, deposit: 0 }
    try {
      amounts = expectedAmounts(x)
    } catch {
      /* stays 0: amount matching then relies on names, contacts and references */
    }
    const inv: InvoiceFacts = {
      number: latest.invoice_number,
      numbers,
      eventDate,
      venueSpace: typeof x.venue_space === "string" ? x.venue_space : null,
      customerName: latest.customer_name ?? (typeof x.customer_name === "string" ? x.customer_name : null),
      customerEmail: (typeof x.customer_email === "string" && x.customer_email) || latest.customer_email || null,
      confirmed: x.customer_confirmed === true,
      amountPaid: Math.max(...list.map((r) => num(r.editable?.amount_paid))),
      hasBalance: list.some((r) => r.kind === "balance"),
      bookingType: typeof x.booking_type === "string" ? x.booking_type : null,
      deposit: amounts.deposit,
      total: amounts.total,
    }
    const stage: Stage = inv.confirmed ? "deposit" : "quote"

    // The Gmail thread the invoice went out in.
    let gmailId = dbThreadId.startsWith("fn:")
      ? [...list].reverse().find((r) => r.draft_thread_id)?.draft_thread_id ?? null
      : dbThreadId
    let thread: ParsedThread | null = null
    try {
      if (gmailId) thread = await gmailRead(() => getThread(gmailId!)).catch((e) => (isGone(e) ? null : Promise.reject(e)))
      const carries = (t: ParsedThread | null): boolean =>
        Boolean(t?.messages.some((m) => m.labelIds.includes("SENT") && (m.attachmentNames ?? []).some((n) => numbers.some((no) => n.toLowerCase().includes(no.toLowerCase())))))
      if (!carries(thread)) {
        // The invoice can go out in another thread: find it in Sent.
        for (const no of [...numbers].reverse()) {
          const hits = await gmailRead(() => searchMessageIds(`in:sent filename:${no}`, 3))
          const other = hits.find((h) => h.threadId !== gmailId)
          if (!other) continue
          const t = await gmailRead(() => getThread(other.threadId)).catch((e) => (isGone(e) ? null : Promise.reject(e)))
          if (carries(t)) {
            thread = t
            gmailId = other.threadId
            break
          }
        }
      }
    } catch (e) {
      failed.push({ ...unreadable(stage, gmailId ?? dbThreadId, e), detail: `${inv.number}: Gmail could not be read (${shortErr(e)}), tried again next weekday` })
      continue
    }
    if (!thread || !gmailId) {
      ignored.push({ invoice: inv.number, why: "the Gmail thread could not be found" })
      continue
    }
    const row = await threadRow(gmailId)
    const f = baseFacts(ctx, stage, thread, row)
    const b = (await bookingRow(dbThreadId)) ?? (gmailId !== dbThreadId ? await bookingRow(gmailId) : null)
    f.invoice = inv
    f.hasInvoice = true
    f.dbName = inv.customerName ?? b?.customer_name ?? null
    f.bookingState = b?.state ?? null
    f.cancelledAt = list.some((r) => r.cancelled_at !== null)
    f.pendingDrafts = await pendingDraftsFor(ctx, thread, row)
    f.paymentRows = Number(
      (
        await db().query<{ n: string }>(
          `SELECT count(*) AS n FROM inbox_payments WHERE thread_id = ANY($1) OR invoice_number = ANY($2)`,
          [[dbThreadId, gmailId], numbers]
        )
      ).rows[0]?.n ?? 0
    )
    const nbi = await nbiFacts(inv.customerEmail?.toLowerCase() ?? lastCustomerAddr(f.messages), eventDate, null, ctx.today)
    f.nbiHighTea = nbi.highTea
    f.xeroInvoiceId = [...list].reverse().find((r) => r.xero_invoice_id)?.xero_invoice_id ?? null
    out.push(f)
  }
  return out
}

// ---------------------------------------------------------------------------
// Planning

export interface PlannedEmail {
  decision: Decision
  subject: string
  body: string
  invoiceNumber: string | null
}

export interface Plan {
  mode: Mode
  today: string
  decisions: Decision[]
  emails: PlannedEmail[] // the batch: what goes (or would go) out
  ignored: IgnoredNote[]
  moneyNote: string | null
  /** Who and what each decision is about, for reports. Key thread|stage. */
  context: Record<string, { name: string | null; invoice: string | null; eventDate: string | null; subject: string; customer: string | null }>
}

async function loadSends(): Promise<SendRow[]> {
  const r = await db().query<SendRow>(`SELECT thread_id, stage, to_addr, status, gmail_message_id, created_at FROM inbox_followup_sends`)
  return r.rows
}

export async function planFollowups(opts: { now?: Date; mode: Mode; onlyThreads?: string[] }): Promise<Plan> {
  const now = opts.now ?? new Date()
  const today = brisbaneParts(now).date
  const ctx: RunContext = {
    today,
    now,
    hello: config().HELLO_MAILBOX.toLowerCase(),
    sends: await loadSends(),
    drafts: await gmailRead(() => draftIdsByThread()),
    cancelLabelId: await gmailRead(() => labelIdIfExists(CANCEL_LABEL)),
    money: null,
  }
  const ignored: IgnoredNote[] = []
  const failed: Decision[] = []
  let facts = [...(await infoFacts(ctx, failed)), ...(await invoiceFacts(ctx, ignored, failed))]
  if (opts.onlyThreads?.length) facts = facts.filter((f) => opts.onlyThreads!.includes(f.threadId))

  // Pass 1 without the network checks; pass 2 fetches them for survivors.
  const decisions: Decision[] = [...failed]
  const byKey = new Map<string, Facts>()
  const context: Plan["context"] = {}
  for (const f of facts) {
    context[`${f.threadId}|${f.stage}`] = {
      name: f.invoice?.customerName ?? f.dbName,
      invoice: f.invoice?.number ?? null,
      eventDate: f.invoice?.eventDate ?? f.bookingEventDate,
      subject: f.messages[0]?.subject ?? "",
      customer: lastCustomerAddr(f.messages),
    }
    const first = decide(optimistic(f))
    if (first.outcome !== "send") {
      decisions.push(first)
      continue
    }
    if (f.stage !== "info") {
      const xid = f.xeroInvoiceId ?? null
      f.xero = xid ? await xeroInvoiceFacts(xid) : { invoiceId: null, status: null, amountPaid: 0, amountCredited: 0, contactId: null }
      if (!ctx.money) {
        // 120 days covers the 30-day rule and every invoice still in a stage window.
        ctx.money = await loadMoneyLines(addDays(today, -120), today).catch((e) => ({ lines: [], error: safeXeroError(e) }))
      }
      f.money = ctx.money
    }
    const trig = f.messages.find((m) => m.id === first.triggerId)
    f.crossThread = await crossThread(first.to!, trig?.date ?? now)
    const d = decide(f)
    decisions.push(d)
    byKey.set(`${d.threadId}|${d.stage}`, f)
  }

  // The model's read, for what is still eligible. It can only stop an email.
  let judged = 0
  for (const d of decisions.filter((x) => x.outcome === "send")) {
    if (judged >= JUDGE_LIMIT) {
      Object.assign(d, { outcome: "wait", code: "batch_full", detail: "too many eligible today, waits for the next weekday" })
      continue
    }
    judged++
    const f = byKey.get(`${d.threadId}|${d.stage}`)!
    const v = await judgeFollowup(d.stage, f.messages, ctx.hello, today)
    if (v.veto) {
      const skip = v.kind !== "human"
      Object.assign(d, { outcome: skip ? "skip" : "human", code: skip ? "safety_read_skip" : "safety_read_human", detail: v.veto })
      continue
    }
    if (d.stage === "info" && v.requestedDate && daysBetween(today, v.requestedDate) < MIN_DAYS_BEFORE_EVENT) {
      Object.assign(d, { outcome: "skip", code: "event_too_close", detail: `the date they asked about (${v.requestedDate}) is ${daysBetween(today, v.requestedDate)} days away` })
      continue
    }
    d.qualified = [...(d.qualified ?? []), "the model's read of the thread found no reason to hold it"]
  }

  // At most one per customer, none within 7 days of their last one, cap 10.
  const gapFrom = now.getTime() - PER_CUSTOMER_GAP_DAYS * 86400_000
  const recent = new Set(ctx.sends.filter((s) => s.created_at.getTime() > gapFrom).map((s) => s.to_addr.toLowerCase()))
  pickBatch(decisions, recent, BATCH_CAP)

  const emails: PlannedEmail[] = []
  for (const d of decisions.filter((x) => x.outcome === "send")) {
    const f = byKey.get(`${d.threadId}|${d.stage}`)!
    try {
      const body = buildBody(d.stage, {
        firstName: d.firstName ?? null,
        today,
        eventDate: f.invoice?.eventDate,
        venueSpace: f.invoice?.venueSpace,
        invoiceNumber: f.invoice?.number,
      })
      const subject = /^re:/i.test(d.subject ?? "") ? d.subject! : `Re: ${d.subject ?? ""}`
      emails.push({ decision: d, subject, body, invoiceNumber: f.invoice?.number ?? null })
    } catch (e) {
      Object.assign(d, { outcome: "skip", code: "template_failed", detail: e instanceof Error ? e.message : String(e) })
    }
  }
  const moneyNote = ctx.money?.error
    ? `Xero money check failed: ${ctx.money.error}`
    : ctx.money?.statementError
      ? `Unreconciled bank statement lines could not be read: ${ctx.money.statementError}`
      : null
  return { mode: opts.mode, today, decisions, emails, ignored, moneyNote, context }
}

// ---------------------------------------------------------------------------
// Sending

async function logDecision(runDate: string, mode: Mode, d: Decision, e?: PlannedEmail): Promise<void> {
  await db()
    .query(
      `INSERT INTO inbox_followup_log (run_date, mode, thread_id, stage, outcome, code, reason, to_addr, subject, body)
       VALUES ($1::date, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [runDate, mode, d.threadId, d.stage, d.outcome, d.code, d.detail, d.to ?? null, e?.subject ?? null, e?.body ?? null]
    )
    .catch((err) => console.error("[autofollow] log write failed:", err instanceof Error ? err.message : err))
}

/** Send one planned email. Re-reads the thread first; claims the stage
 * before sending, so a crash or a rerun can never send it twice. */
async function sendOne(e: PlannedEmail, hello: string): Promise<{ ok: boolean; code: string; detail: string }> {
  const d = e.decision
  const fresh = await gmailRead(() => getThread(d.threadId))
  const tail = fresh.messages[fresh.messages.length - 1]
  if (!tail || tail.id !== d.tailId) return { ok: false, code: "changed_since_check", detail: "the thread changed since it was checked" }
  if (fresh.messages.some((m) => m.labelIds.includes("TRASH") || m.labelIds.includes("SPAM")))
    return { ok: false, code: "trashed", detail: "thread moved to Trash or Spam" }
  const drafts = (await gmailRead(() => draftIdsByThread())).get(d.threadId) ?? []
  if (drafts.some((id) => !(d.deleteDraftIds ?? []).includes(id))) return { ok: false, code: "draft_appeared", detail: "a draft appeared on the thread" }
  if (!tail.messageIdHeader) return { ok: false, code: "no_message_id", detail: "last message has no Message-ID to reply to" }

  const claim = await db().query<{ id: number }>(
    `INSERT INTO inbox_followup_sends (thread_id, stage, to_addr, subject, body, invoice_number, status, reason)
     VALUES ($1, $2, $3, $4, $5, $6, 'sending', $7)
     ON CONFLICT (thread_id, stage) DO NOTHING RETURNING id`,
    [d.threadId, d.stage, d.to, e.subject, e.body, e.invoiceNumber, (d.qualified ?? []).join("; ")]
  )
  const id = claim.rows[0]?.id
  if (!id) return { ok: false, code: "stage_already_sent", detail: "another run claimed this stage" }

  for (const draftId of d.deleteDraftIds ?? []) await deleteDraft(draftId)
  let sentId: string
  try {
    sentId = await sendInThreadReply(
      {
        threadId: d.threadId,
        to: d.to!,
        subject: tail.subject,
        inReplyTo: tail.messageIdHeader,
        references: tail.references ?? "",
      },
      e.body,
      hello,
      "Tarte Team"
    )
  } catch (err) {
    // Never retried: if Gmail sent it before failing, a retry would double it.
    const msg = err instanceof Error ? err.message.slice(0, 300) : String(err)
    await db().query(`UPDATE inbox_followup_sends SET status = 'failed', error = $2 WHERE id = $1`, [id, msg])
    return { ok: false, code: "send_failed", detail: msg }
  }
  await db().query(`UPDATE inbox_followup_sends SET status = 'sent', gmail_message_id = $2, sent_at = now() WHERE id = $1`, [id, sentId])
  await applyLabel(d.threadId, AUTO_HANDLED).catch(() => {})
  // The tick must see our message as already known, never as a staff send
  // to learn from.
  await db().query(
    `UPDATE inbox_threads
        SET last_message_id = $2, last_action = 'followup_sent', last_processed_at = now(),
            info_followed_up_at = CASE WHEN $3 = 'info' THEN COALESCE(info_followed_up_at, now()) ELSE info_followed_up_at END,
            meta = meta || jsonb_build_object('autoFollowup', jsonb_build_object('stage', $3::text, 'messageId', $2::text, 'sentAt', now()))
      WHERE thread_id = $1`,
    [d.threadId, sentId, d.stage]
  )
  return { ok: true, code: "sent", detail: `sent ${sentId}` }
}

export interface RunSummary {
  mode: Mode
  today: string
  sent: number
  wouldSend: number
  human: number
  skipped: number
  waiting: number
  failed: number
  byStage: Record<string, number>
}

export async function runAutoFollowups(opts: { mode: Exclude<Mode, "off">; now?: Date }): Promise<{ plan: Plan; summary: RunSummary }> {
  const plan = await planFollowups({ mode: opts.mode, now: opts.now })
  const summary: RunSummary = { mode: opts.mode, today: plan.today, sent: 0, wouldSend: 0, human: 0, skipped: 0, waiting: 0, failed: 0, byStage: {} }
  const hello = config().HELLO_MAILBOX
  const planned = new Map(plan.emails.map((e) => [`${e.decision.threadId}|${e.decision.stage}`, e]))
  for (const d of plan.decisions) {
    const e = planned.get(`${d.threadId}|${d.stage}`)
    if (d.outcome === "send" && e) {
      if (opts.mode === "dry") {
        summary.wouldSend++
        summary.byStage[d.stage] = (summary.byStage[d.stage] ?? 0) + 1
        await logDecision(plan.today, "dry", d, e)
        continue
      }
      const r = await sendOne(e, hello).catch((err) => ({ ok: false, code: "send_failed", detail: err instanceof Error ? err.message : String(err) }))
      if (r.ok) {
        summary.sent++
        summary.byStage[d.stage] = (summary.byStage[d.stage] ?? 0) + 1
        console.log(`[autofollow] sent ${d.stage} to ${d.to} on ${d.threadId}`)
        await logDecision(plan.today, "on", { ...d, outcome: "send", code: "sent", detail: r.detail }, e)
      } else {
        if (r.code === "send_failed") summary.failed++
        else summary.skipped++
        console.log(`[autofollow] held ${d.stage} on ${d.threadId}: ${r.detail}`)
        await logDecision(plan.today, "on", { ...d, outcome: "skip", code: r.code, detail: r.detail }, e)
      }
      continue
    }
    if (d.outcome === "human") summary.human++
    else if (d.outcome === "wait") summary.waiting++
    else summary.skipped++
    if (d.code !== "not_due_yet") await logDecision(plan.today, opts.mode, d)
  }
  return { plan, summary }
}

let running = false

/** Scheduler entry, polled every 10 minutes: one batch per Brisbane weekday
 * between 10:00 and 11:59, claimed in the database so restarts never run it
 * twice. */
export async function maybeRunAutoFollowups(now = new Date()): Promise<void> {
  const mode = followupMode()
  if (mode === "off" || running || !batchWindowOpen(now)) return
  const runDate = brisbaneParts(now).date
  const claimed = await db().query(
    `INSERT INTO inbox_followup_runs (run_date, mode) VALUES ($1::date, $2) ON CONFLICT (run_date) DO NOTHING RETURNING run_date`,
    [runDate, mode]
  )
  if (!claimed.rows.length) return
  running = true
  try {
    const { summary, plan } = await runAutoFollowups({ mode, now })
    await db().query(`UPDATE inbox_followup_runs SET finished_at = now(), summary = $2::jsonb WHERE run_date = $1::date`, [
      runDate,
      JSON.stringify({ ...summary, moneyNote: plan.moneyNote }),
    ])
    console.log(
      `[autofollow] ${mode === "dry" ? "DRY RUN" : "LIVE"} ${runDate}: ${mode === "dry" ? `${summary.wouldSend} would send` : `${summary.sent} sent`}, ${summary.human} for a person, ${summary.skipped} skipped, ${summary.waiting} waiting, ${summary.failed} failed`
    )
  } catch (e) {
    console.error("[autofollow] run failed:", e instanceof Error ? e.message : e)
    await db().query(`UPDATE inbox_followup_runs SET finished_at = now(), summary = $2::jsonb WHERE run_date = $1::date`, [
      runDate,
      JSON.stringify({ error: e instanceof Error ? e.message.slice(0, 300) : String(e) }),
    ]).catch(() => {})
  } finally {
    running = false
  }
}

/** One line for the hello@ daily digest: the batch that finished in the last
 * 24 hours, if any. */
export async function followupDigestLine(): Promise<string> {
  const r = await db().query<{ run_date: string; mode: string; summary: Record<string, unknown> }>(
    `SELECT to_char(run_date, 'YYYY-MM-DD') AS run_date, mode, summary FROM inbox_followup_runs
      WHERE finished_at > now() - interval '24 hours' ORDER BY run_date DESC LIMIT 1`
  )
  const row = r.rows[0]
  if (!row) return ""
  const s = row.summary as Partial<RunSummary> & { error?: string }
  const day = new Date(`${row.run_date}T00:00:00Z`).toLocaleDateString("en-AU", { timeZone: "UTC", weekday: "short", day: "numeric", month: "numeric" })
  if (s.error) return `🔁 Auto follow-ups (${day}): the run failed, nothing was sent.`
  const stages = Object.entries(s.byStage ?? {})
    .map(([k, v]) => `${v} ${k}`)
    .join(", ")
  if (row.mode === "dry")
    return `🔁 Auto follow-ups, dry run (${day}): ${s.wouldSend ?? 0} would have been sent${stages ? ` (${stages})` : ""}, nothing went out; ${s.human ?? 0} need a person.`
  return `🔁 Auto follow-ups (${day}): ${s.sent ?? 0} sent from hello@${stages ? ` (${stages})` : ""}, ${s.human ?? 0} need a person${s.failed ? `, ${s.failed} failed` : ""}.`
}

/** In on mode the LLM follow-up drafter only writes for threads this run
 * left for a person (followups.ts). */
export const HUMAN_DRAFT_CODES = ["sensitive_topic", "we_owe_a_reply", "open_questions", "safety_read_human"]

export { followupMode }
