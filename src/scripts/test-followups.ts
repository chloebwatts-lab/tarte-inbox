// Offline checks for the automatic follow-ups (no Gmail, Xero, model or
// database). npm run test:followups
//
// Names, addresses, numbers and amounts are made up (this repo is public).
// The shapes copy two real cases from Nov 2026: a quote the customer turned
// down minutes after the invoice went out, and a deposit paid by a friend of
// the customer (so payer names did not match).

import {
  BATCH_CAP,
  addDays,
  batchWindowOpen,
  brisbaneDate,
  brisbaneParts,
  customerDeclined,
  customerMentionsPayment,
  daysBetween,
  decide,
  displayNameOf,
  emailOf,
  firstNameIfCertain,
  followupMode,
  isOurNudgeDraft,
  isTarteAddress,
  moneySince,
  nextWeekday,
  paymentEvidence,
  pickBatch,
  sensitiveTopic,
  unsafeRecipient,
  weOwePromise,
  weSaidUnavailable,
  type Decision,
  type Facts,
  type MoneyLine,
  type Msg,
} from "../autofollow/rules.js"
import { bodyProblems, buildBody, formatEventDate, venuePhrase } from "../autofollow/templates.js"
import { parseVerdict } from "../autofollow/judge.js"
import { parseBankStatement, xeroDay } from "../autofollow/money.js"
import { SIGNOFF, enforceSignoff } from "../lib/signoff.js"

let failed = 0
let passed = 0
function check(name: string, ok: boolean, got?: unknown): void {
  if (ok) passed++
  else failed++
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`)
}
function code(name: string, f: Facts, want: string): Decision {
  const d = decide(f)
  check(name, d.code === want, `${d.outcome}/${d.code}: ${d.detail}`)
  return d
}

const HELLO = "hello@tarte.com.au"
const CUST = `"Hazel Moore" <hazel.moore@example.com>`
const CUST_ADDR = "hazel.moore@example.com"
const TODAY = "2026-12-01" // a Tuesday
let seq = 0
// Noon in Brisbane on that day.
const at = (day: string, hh = 2): Date => new Date(`${day}T${String(hh).padStart(2, "0")}:00:00Z`)

function msg(p: Partial<Msg> & { from: string; day: string; text: string; hh?: number }): Msg {
  seq++
  return {
    id: `m${seq}`,
    to: [],
    cc: [],
    subject: "Lunch for a family group",
    labelIds: [],
    attachmentNames: [],
    messageIdHeader: `<m${seq}@mail>`,
    ...p,
    date: at(p.day, p.hh ?? 2),
  } as Msg
}
type Extra = Partial<Msg> & { hh?: number }
const cust = (day: string, text: string, extra: Extra = {}): Msg => msg({ from: CUST, to: [`Tarte <${HELLO}>`], day, text, ...extra })
const ours = (day: string, text: string, extra: Extra = {}): Msg =>
  msg({ from: `Tarte Bakery <${HELLO}>`, to: [CUST], labelIds: ["SENT"], day, text, ...extra })
const invoiceEmail = (day: string, extra: Extra = {}): Msg =>
  ours(day, "Please find your deposit invoice attached. Paying the deposit secures your date.", {
    attachmentNames: ["Tarte Invoice TARTE-2026-09031.pdf"],
    subject: "Re: Lunch booking | EVENT Wed 13 Jan 2027 | TARTE-2026-09031",
    ...extra,
  })

function base(stage: Facts["stage"], messages: Msg[], over: Partial<Facts> = {}): Facts {
  return {
    stage,
    threadId: "t1",
    today: TODAY,
    hello: HELLO,
    dbThreadState: "sent_by_human",
    category: "events_beach_house_functions",
    messages,
    ourAutoMessageIds: [],
    pendingDrafts: [],
    cancelLabel: false,
    stageAlreadySent: false,
    legacyNudge: "none",
    dbName: "Hazel Moore",
    bookingState: "enquiry_received",
    bookingEventDate: null,
    cancelledAt: false,
    hasInvoice: false,
    paymentRows: 0,
    openQuestions: 0,
    nbiHighTea: false,
    nbiBookingSinceTrigger: false,
    crossThread: { customerEmailedSince: false, weEmailedRecently: false },
    ...over,
  }
}

function infoF(over: Partial<Facts> = {}, msgs?: Msg[]): Facts {
  return base(
    "info",
    msgs ?? [
      cust("2026-11-20", "Hi, could you fit a family lunch for 16 in January? Thanks, Hazel"),
      ours("2026-11-24", "Hi Hazel, thanks for your enquiry. I have attached our functions pack with the menu options and pricing. Kind Regards, Tarte Management", {
        subject: "Re: Lunch for a family group",
      }),
    ],
    over
  )
}

const INVOICE = {
  number: "TARTE-2026-09031",
  numbers: ["TARTE-2026-09031"],
  eventDate: "2027-01-13",
  venueSpace: "The Hideout",
  customerName: "Hazel Moore",
  customerEmail: CUST_ADDR,
  confirmed: false,
  amountPaid: 0,
  hasBalance: false,
  bookingType: "private_hire",
  deposit: 640,
  total: 1280,
}

function quoteF(over: Partial<Facts> = {}, msgs?: Msg[], inv: Partial<typeof INVOICE> = {}): Facts {
  return base(
    "quote",
    msgs ?? [
      cust("2026-11-18", "Could we do the Hideout from 12 to 3 for 16?"),
      ours("2026-11-19", "Yes, the Hideout works for 16. Here are the options."),
      cust("2026-11-20", "Lovely, the lunch package looks good."),
      invoiceEmail("2026-11-24"),
    ],
    {
      hasInvoice: true,
      invoice: { ...INVOICE, ...inv },
      xero: { invoiceId: "x1", status: "DRAFT", amountPaid: 0, amountCredited: 0, contactId: "c-hazel" },
      money: { lines: [] },
      ...over,
    }
  )
}

function depositF(over: Partial<Facts> = {}, msgs?: Msg[], inv: Partial<typeof INVOICE> = {}): Facts {
  return base(
    "deposit",
    msgs ?? [
      cust("2026-11-18", "Could we do the Hideout from 12 to 3 for 16?"),
      ours("2026-11-19", "Yes, the Hideout works for 16. Here are the options."),
      cust("2026-11-20", "Yes please, we would love to lock it in. Please send the invoice."),
      invoiceEmail("2026-11-23"),
    ],
    {
      hasInvoice: true,
      invoice: { ...INVOICE, confirmed: true, ...inv },
      xero: { invoiceId: "x1", status: "AUTHORISED", amountPaid: 0, amountCredited: 0, contactId: "c-hazel" },
      money: { lines: [] },
      ...over,
    }
  )
}

// --- the switch -----------------------------------------------------------
check("mode defaults to dry", followupMode(undefined) === "dry")
check("mode on", followupMode("on") === "on")
check("mode ON with spaces", followupMode("  ON ") === "on")
check("mode off", followupMode("off") === "off")
check("mode garbage stays dry", followupMode("yes please") === "dry")
process.env.ENABLE_AUTO_SEND = "true"
delete process.env.FOLLOWUP_AUTOSEND
check("ENABLE_AUTO_SEND=true does not switch follow-ups on", followupMode() === "dry")

// --- Brisbane time on a UTC server ------------------------------------------
check("Mon 09:59 Brisbane (Sun 23:59 UTC) is closed", !batchWindowOpen(new Date("2026-11-29T23:59:00Z")))
check("Mon 10:00 Brisbane (Mon 00:00 UTC) is open", batchWindowOpen(new Date("2026-11-30T00:00:00Z")))
check("Mon 11:59 Brisbane is open", batchWindowOpen(new Date("2026-11-30T01:59:00Z")))
check("Mon 12:00 Brisbane is closed", !batchWindowOpen(new Date("2026-11-30T02:00:00Z")))
check("Fri 10:30 Brisbane is open", batchWindowOpen(new Date("2026-12-04T00:30:00Z")))
check("Sat 09:30 Brisbane (still Friday in UTC) is closed", !batchWindowOpen(new Date("2026-12-04T23:30:00Z")))
check("Sat 10:30 Brisbane is closed", !batchWindowOpen(new Date("2026-12-05T00:30:00Z")))
check("Sun 10:30 Brisbane is closed", !batchWindowOpen(new Date("2026-12-06T00:30:00Z")))
check("Brisbane date rolls over at 14:00 UTC", brisbaneParts(new Date("2026-11-28T14:00:00Z")).date === "2026-11-29")
check("Brisbane date still the 28th at 13:59 UTC", brisbaneDate(new Date("2026-11-28T13:59:00Z")) === "2026-11-28")
check("Brisbane weekday from UTC instant", brisbaneParts(new Date("2026-11-29T23:30:00Z")).weekday === 1)
check("daysBetween across a month end", daysBetween("2026-11-28", "2026-12-03") === 5)
check("daysBetween across a year end", daysBetween("2026-12-30", "2027-01-02") === 3)
check("addDays", addDays("2026-12-31", 1) === "2027-01-01")
check("nextWeekday from Saturday is Monday", nextWeekday("2026-12-05") === "2026-12-07")
check("nextWeekday on a weekday is that day", nextWeekday("2026-12-02") === "2026-12-02")
check("event date words come from the date, not the clock", formatEventDate("2027-01-13", "2026-11-28") === "Wednesday 13 January 2027")
check("event date this year has no year", formatEventDate("2026-12-05", "2026-11-28") === "Saturday 5 December")
check("Sunday stays Sunday", formatEventDate("2026-08-02", "2026-06-12") === "Sunday 2 August")
{
  // Our email late on the 25th UTC is the 26th in Brisbane: on the 30th that
  // is day 4, not day 5, so the info follow-up must still wait.
  const f = infoF({ today: "2026-11-30" }, [
    cust("2026-11-20", "Hi, a function for 20 please"),
    ours("2026-11-25", "Here is our functions pack.", { hh: 15 }),
  ])
  code("day counting uses the Brisbane date of our email", f, "not_due_yet")
  const g = infoF({ today: "2026-12-01" }, f.messages)
  code("...and it is due one Brisbane day later", g, "eligible")
}

// --- addresses and names ----------------------------------------------------
check("emailOf", emailOf(CUST) === CUST_ADDR)
check("displayNameOf strips quotes", displayNameOf(CUST) === "Hazel Moore")
check("displayNameOf bare address", displayNameOf("hazel@example.com") === "")
check("Tarte address", isTarteAddress("shawna@tarte.com.au") && isTarteAddress("hello@tarte.com.au"))
check("not a Tarte address", !isTarteAddress("me@tartecakes.com"))
check("relay address unsafe", unsafeRecipient("form-submission@squarespace.info"))
check("noreply unsafe", unsafeRecipient("no-reply@example.com"))
check("person is safe", !unsafeRecipient(CUST_ADDR))
check("name certain when both agree", firstNameIfCertain("Hazel Moore", ["Hazel Moore"]) === "Hazel")
check("name certain with first name only on record", firstNameIfCertain("Hazel", ["Hazel Moore"]) === "Hazel")
check("name not certain when they differ", firstNameIfCertain("Nina", ["Coastal Bloom"]) === null)
check("name not certain with no display name", firstNameIfCertain("Hazel Moore", [""]) === null)
check("name not certain for a nickname", firstNameIfCertain("Kate Hardy", ["Katherine Hardy"]) === null)
check("name not certain for Last, First", firstNameIfCertain("Hazel Moore", ["Moore, Hazel"]) === null)
check("name not certain for a company record", firstNameIfCertain("Coastal Bloom Pty Ltd", ["Coastal Bloom"]) === null)
check("name not certain for initials", firstNameIfCertain("J Smith", ["J Smith"]) === null)
check("name not certain if one of their emails disagrees", firstNameIfCertain("Hazel Moore", ["Hazel Moore", "Mark Moore"]) === null)
check("ALL CAPS display name is proper cased", firstNameIfCertain("ROSA QUINN", ["ROSA QUINN"]) === "Rosa")
check("lowercase is proper cased", firstNameIfCertain("sam l", ["sam l"]) === "Sam")
check("hyphenated first name", firstNameIfCertain("Mary-Jane Hill", ["Mary-Jane Hill"]) === "Mary-Jane")
check("role word is never a name", firstNameIfCertain("Admin Team", ["Admin Team"]) === null)

// --- words -------------------------------------------------------------------
check("allergy is sensitive", sensitiveTopic("My son has a severe nut allergy") !== null)
check("coeliac is sensitive", sensitiveTopic("Two guests are coeliac") !== null)
check("complaint is sensitive", sensitiveTopic("I want to make a complaint about Saturday") !== null)
check("refund is sensitive", sensitiveTopic("Could we get a refund of the deposit?") !== null)
check("gluten free alone is not sensitive", sensitiveTopic("2 gluten free and 1 vegan please") === null)
check("declined: will not be proceeding", customerDeclined("sorry but we will not be proceeding, thanks anyway") !== null)
check("declined: booked elsewhere", customerDeclined("We have booked elsewhere, thanks") !== null)
check("declined: postponed", customerDeclined("We have had to postpone the party") !== null)
check("not declined: happy to go ahead", customerDeclined("Yes we are happy to go ahead") === null)
check("payment talk: transferred", customerMentionsPayment("I transferred the deposit this morning") !== null)
check("payment talk: will pay Friday", customerMentionsPayment("I will pay on Friday") !== null)
check("no payment talk", customerMentionsPayment("Can we add two more guests?") === null)
check("we owe: get back to you", weOwePromise("I'll check with the kitchen and get back to you tomorrow.") !== null)
check("we owe: let you know", weOwePromise("We will let you know once the chef confirms.") !== null)
check("we do not owe: please let us know", weOwePromise("Please let us know if you would like to go ahead.") === null)
check("we said unavailable", weSaidUnavailable("Unfortunately the Hideout is booked that day.") !== null)
check("we did not say unavailable", weSaidUnavailable("The Hideout is free that day.") === null)

// --- the info stage, every rule ---------------------------------------------
code("info: eligible on day 7", infoF(), "eligible")
check("info: eligible carries the name", decide(infoF()).firstName === "Hazel")
code("info: day 4 waits", infoF({ today: "2026-11-28" }), "not_due_yet")
code("info: day 22 is too old", infoF({ today: "2026-12-16" }), "too_old")
code("info: already sent once", infoF({ stageAlreadySent: true }), "stage_already_sent")
code("info: trashed", infoF({}, [cust("2026-11-20", "hi"), ours("2026-11-24", "pack", { labelIds: ["SENT", "TRASH"] })]), "trashed")
code("info: spam", infoF({}, [cust("2026-11-20", "hi", { labelIds: ["SPAM"] }), ours("2026-11-24", "pack")]), "trashed")
code("info: dismissed", infoF({ dbThreadState: "dismissed_by_staff" }), "dismissed")
code("info: staff took over", infoF({ dbThreadState: "handled_manual" }), "staff_handling")
code("info: handed to Shawna", infoF({ dbThreadState: "handed_off" }), "staff_handling")
code("info: booking cancelled", infoF({ bookingState: "cancelled" }), "cancelled")
code("info: Cancel label", infoF({ cancelLabel: true }), "cancelled")
code("info: high tea category", infoF({ category: "events_tea_garden_high_tea" }), "nbi_high_tea")
code("info: NBI high tea booking", infoF({ nbiHighTea: true }), "nbi_high_tea")
code("info: customer wrote last", infoF({}, [cust("2026-11-20", "hi"), ours("2026-11-22", "pack"), cust("2026-11-24", "thanks")]), "customer_wrote_last")
code(
  "info: Shawna wrote last",
  infoF({}, [cust("2026-11-20", "hi"), ours("2026-11-22", "pack"), msg({ from: "Shawna <shawna@tarte.com.au>", to: [CUST], day: "2026-11-24", text: "call me" })]),
  "staff_wrote_last"
)
code("info: no customer in thread", infoF({}, [ours("2026-11-24", "pack")]), "no_customer_address")
code(
  "info: customer is a Tarte address",
  infoF({}, [msg({ from: "Georgia <georgia@tarte.com.au>", to: [HELLO], day: "2026-11-20", text: "test" }), ours("2026-11-24", "pack", { to: ["georgia@tarte.com.au"] })]),
  "no_customer_address"
)
code(
  "info: relay sender",
  infoF({}, [msg({ from: "Squarespace <form-submission@squarespace.info>", to: [HELLO], day: "2026-11-20", text: "Name: x" }), ours("2026-11-24", "pack", { to: ["form-submission@squarespace.info"] })]),
  "unsafe_address"
)
code("info: our last email went to someone else", infoF({}, [cust("2026-11-20", "hi"), ours("2026-11-24", "fwd", { to: ["shawna@tarte.com.au"] })]), "trigger_not_to_customer")
code("info: thread has an invoice", infoF({ hasInvoice: true }), "has_invoice")
code("info: booking already paid", infoF({ bookingState: "deposit_paid" }), "booking_committed")
code("info: staff sent or deleted our old nudge", infoF({ legacyNudge: "done" }), "earlier_nudge_done")
code("info: they booked on Now Book It since", infoF({ nbiBookingSinceTrigger: true }), "booked_on_nbi")
code("info: asked-about date 6 days away", infoF({ bookingEventDate: "2026-12-07" }), "event_too_close")
code("info: asked-about date 7 days away is fine", infoF({ bookingEventDate: "2026-12-08" }), "eligible")
code("info: allergy talk needs a person", infoF({}, [cust("2026-11-20", "My daughter has an anaphylactic nut allergy, is that ok?"), ours("2026-11-24", "pack")]), "sensitive_topic")
code(
  "info: the customer said no (then we said no worries)",
  infoF({}, [cust("2026-11-18", "function for 16?"), ours("2026-11-19", "pack"), cust("2026-11-20", "Thanks, but we will not be proceeding"), ours("2026-11-24", "No worries at all, thanks Hazel")]),
  "customer_declined"
)
code("info: our email promised to come back", infoF({}, [cust("2026-11-20", "Can we bring a cake?"), ours("2026-11-24", "Let me check with the team and get back to you.")]), "we_owe_a_reply")
code("info: our email said unavailable", infoF({}, [cust("2026-11-20", "Is 6 Jan free?"), ours("2026-11-24", "Unfortunately the Hideout is booked out that day.")]), "we_said_unavailable")
code("info: fact-checker left questions open", infoF({ openQuestions: 2 }), "open_questions")
code("info: another draft pending", infoF({ pendingDrafts: [{ id: "d1", ourNudge: false, unchanged: false, nudgeForHuman: false }] }), "draft_pending")
code("info: our nudge draft was edited", infoF({ legacyNudge: "pending", pendingDrafts: [{ id: "d1", ourNudge: true, unchanged: false, nudgeForHuman: false }] }), "draft_pending")
code("info: our nudge draft is for a person", infoF({ legacyNudge: "pending", pendingDrafts: [{ id: "d1", ourNudge: true, unchanged: true, nudgeForHuman: true }] }), "draft_pending")
code("info: our nudge draft went missing", infoF({ legacyNudge: "pending", pendingDrafts: [] }), "draft_pending")
{
  const d = code(
    "info: an untouched old nudge draft is replaced",
    infoF({ legacyNudge: "pending", pendingDrafts: [{ id: "d9", ourNudge: true, unchanged: true, nudgeForHuman: false }] }),
    "eligible"
  )
  check("...and is deleted first", JSON.stringify(d.deleteDraftIds) === '["d9"]', d.deleteDraftIds)
}
code("info: Gmail cross-check failed", infoF({ crossThread: { customerEmailedSince: true, weEmailedRecently: true, error: "quota" } }), "gmail_check_failed")
code("info: Gmail cross-check missing", infoF({ crossThread: undefined }), "gmail_check_failed")
code("info: customer emailed us elsewhere", infoF({ crossThread: { customerEmailedSince: true, weEmailedRecently: false } }), "customer_emailed_elsewhere")
code("info: we emailed them 2 days ago", infoF({ crossThread: { customerEmailedSince: false, weEmailedRecently: true } }), "we_emailed_recently")

// --- the quote stage ---------------------------------------------------------
code("quote: eligible on day 7", quoteF(), "eligible")
code("quote: works with no Xero invoice", quoteF({ xero: { invoiceId: null, status: null, amountPaid: 0, amountCredited: 0, contactId: null } }), "eligible")
code("quote: day 4 waits", quoteF({ today: "2026-11-28" }), "not_due_yet")
code("quote: no invoice email in the thread", quoteF({}, [cust("2026-11-18", "hi"), ours("2026-11-24", "no attachment")]), "invoice_email_not_found")
code("quote: an unsent draft carrying the invoice does not count", quoteF({}, [cust("2026-11-18", "hi"), ours("2026-11-24", "x", { labelIds: [], attachmentNames: ["TARTE-2026-09031.pdf"] })]), "invoice_email_not_found")
code("quote: staff chased after the invoice", quoteF({}, [cust("2026-11-18", "hi"), invoiceEmail("2026-11-20"), ours("2026-11-24", "Just checking you got the invoice?")]), "staff_followed_up")
{
  // Real shape: invoice emailed, the customer said no minutes later.
  const declinedAfterInvoice = [cust("2026-11-18", "Lunch for 16 in January?"), invoiceEmail("2026-11-24"), cust("2026-11-24", "Sorry, we won't be proceeding, thanks anyway.", { hh: 3 })]
  code("quote: the customer said no after the invoice", quoteF({}, declinedAfterInvoice), "customer_wrote_last")
  code("quote: ...and after staff said no worries", quoteF({}, [...declinedAfterInvoice, ours("2026-11-25", "No worries, thanks Hazel")]), "staff_followed_up")
}
code("quote: customer replied after the invoice", quoteF({}, [cust("2026-11-18", "hi"), invoiceEmail("2026-11-20"), cust("2026-11-21", "thanks!"), ours("2026-11-24", "pleasure")]), "staff_followed_up")
code("quote: already confirmed", quoteF({}, undefined, { confirmed: true }), "already_confirmed")
code("quote: invoice made out to another address", quoteF({}, undefined, { customerEmail: "someone.else@example.com" }), "invoice_address_differs")
code("quote: no event date", quoteF({}, undefined, { eventDate: null as unknown as string }), "no_event_date")
code("quote: event 6 days away", quoteF({ today: "2026-12-01" }, undefined, { eventDate: "2026-12-07" }), "event_too_close")
code("quote: event 7 days away is fine", quoteF({ today: "2026-12-01" }, undefined, { eventDate: "2026-12-08" }), "eligible")
code("quote: invoice cancelled", quoteF({ cancelledAt: true }), "cancelled")
code("quote: Cancel label", quoteF({ cancelLabel: true }), "cancelled")
code("quote: table booking, not a function", quoteF({}, undefined, { bookingType: "table_booking" }), "not_private_hire")
code("quote: money on the invoice", quoteF({}, undefined, { amountPaid: 500 }), "money_recorded")
code("quote: balance invoice exists", quoteF({}, undefined, { hasBalance: true }), "balance_invoice_exists")
code("quote: booking deposit_paid", quoteF({ bookingState: "deposit_paid" }), "booking_paid")
code("quote: a payment claim on record", quoteF({ paymentRows: 1 }), "payment_on_record")
code("quote: customer said they paid", quoteF({}, [cust("2026-11-18", "I have paid the deposit, see you then"), invoiceEmail("2026-11-24")]), "customer_mentions_payment")
code("quote: Xero failed", quoteF({ xero: { invoiceId: "x1", status: null, amountPaid: 0, amountCredited: 0, contactId: null, error: "Xero 500" } }), "xero_check_failed")
code("quote: Xero voided", quoteF({ xero: { invoiceId: "x1", status: "VOIDED", amountPaid: 0, amountCredited: 0, contactId: null } }), "xero_voided")
code("quote: Xero shows money", quoteF({ xero: { invoiceId: "x1", status: "AUTHORISED", amountPaid: 640, amountCredited: 0, contactId: null } }), "xero_paid")
code("quote: bank check failed", quoteF({ money: { lines: [], error: "Xero 503" } }), "bank_check_failed")
code(
  "quote: a deposit-sized payment from someone else blocks it",
  quoteF({ money: { lines: [{ source: "prepayment", amount: 640, date: "2026-11-26", name: "Priya Nolan", reference: "" }] } }),
  "possible_payment"
)
code("quote: statement lines unreadable does not block a quote", quoteF({ money: { lines: [], statementError: "Xero 401" } }), "eligible")
code("quote: NBI high tea", quoteF({ nbiHighTea: true }), "nbi_high_tea")

// --- the deposit stage -------------------------------------------------------
code("deposit: eligible on day 8", depositF(), "eligible")
code("deposit: day 6 waits", depositF({ today: "2026-11-29" }), "not_due_yet")
code("deposit: day 29 is too old", depositF({ today: "2026-12-22" }), "too_old")
code("deposit: not confirmed", depositF({}, undefined, { confirmed: false }), "not_confirmed")
code("deposit: no Xero invoice", depositF({ xero: { invoiceId: null, status: null, amountPaid: 0, amountCredited: 0, contactId: null } }), "xero_no_invoice")
code("deposit: Xero DRAFT is not AUTHORISED", depositF({ xero: { invoiceId: "x1", status: "DRAFT", amountPaid: 0, amountCredited: 0, contactId: null } }), "xero_not_authorised")
code("deposit: Xero PAID", depositF({ xero: { invoiceId: "x1", status: "PAID", amountPaid: 640, amountCredited: 0, contactId: null } }), "xero_paid")
code("deposit: Xero credit applied", depositF({ xero: { invoiceId: "x1", status: "AUTHORISED", amountPaid: 0, amountCredited: 640, contactId: null } }), "xero_paid")
code("deposit: Xero error", depositF({ xero: { invoiceId: "x1", status: null, amountPaid: 0, amountCredited: 0, contactId: null, error: "timeout" } }), "xero_check_failed")
code("deposit: statement lines unreadable", depositF({ money: { lines: [], statementError: "Xero 401" } }), "statement_lines_unreadable")
code("deposit: bank check failed", depositF({ money: { lines: [], error: "Xero 500" } }), "bank_check_failed")
code("deposit: verified payment row", depositF({ paymentRows: 1 }), "payment_on_record")
code("deposit: amount_paid typed", depositF({}, undefined, { amountPaid: 640 }), "money_recorded")
code("deposit: booking paid", depositF({ bookingState: "paid" }), "booking_paid")
code("deposit: customer wrote they will pay Friday", depositF({}, [cust("2026-11-18", "Lock it in, I will pay on Friday"), invoiceEmail("2026-11-23")]), "customer_mentions_payment")
{
  // Real shape: the deposit came from a friend, not the customer.
  const jessica: MoneyLine = { source: "bank statement line", amount: 640, date: "2026-11-26", name: "OSKO PRIYA NOLAN", reference: "5550123" }
  code("deposit: paid by a different person (amount alone blocks it)", depositF({ money: { lines: [jessica] } }), "possible_payment")
  const total: MoneyLine = { source: "bank transaction", amount: 1280, date: "2026-11-25", name: "Somebody", reference: "" }
  code("deposit: the whole total paid by anyone blocks it", depositF({ money: { lines: [total] } }), "possible_payment")
  const contact: MoneyLine = { source: "prepayment", amount: 100, date: "2026-11-25", name: "H Moore", reference: "", contactId: "c-hazel" }
  code("deposit: any prepayment on their Xero contact blocks it", depositF({ money: { lines: [contact] } }), "possible_payment")
  const oldOpen: MoneyLine = { source: "prepayment", amount: 500, date: "2026-08-01", name: "Hazel Moore", reference: "", open: true }
  code("deposit: an old prepayment still holding their credit blocks it", depositF({ money: { lines: [oldOpen] } }), "possible_payment")
  const cutRef: MoneyLine = { source: "prepayment", amount: 1, date: "2026-11-25", name: "Wattle Studio", reference: "TARTE-2026-0903" }
  code("deposit: a reference the bank cut short still blocks it", depositF({ money: { lines: [cutRef] } }), "possible_payment")
  const named: MoneyLine = { source: "bank transaction", amount: 42, date: "2026-11-25", name: "HAZEL J MOORE", reference: "" }
  code("deposit: their name on any payment blocks it", depositF({ money: { lines: [named] } }), "possible_payment")
  const unrelated: MoneyLine = { source: "bank transaction", amount: 640, date: "2026-09-01", name: "Other Person", reference: "" }
  code("deposit: same amount from a stranger long before the window does not block", depositF({ money: { lines: [unrelated] } }), "eligible")
  const oldOther: MoneyLine = { source: "prepayment", amount: 640, date: "2026-08-01", name: "Other Person", reference: "", open: true }
  code("deposit: a stranger's old open credit of the same size does not block", depositF({ money: { lines: [oldOther] } }), "eligible")
}
check("money window is 30 days for a recent invoice", moneySince("2026-12-01", "2026-11-23") === "2026-11-01")
check("money window reaches back before an older invoice", moneySince("2026-12-22", "2026-11-10") === "2026-11-07")

// --- payment evidence, direct -------------------------------------------------
check(
  "evidence: reference with full invoice number",
  paymentEvidence([{ source: "bank transaction", amount: 5, date: "2026-11-25", name: "", reference: "Deposit TARTE-2026-09031" }], {
    amounts: [640],
    customerName: "X",
    invoiceNumbers: ["TARTE-2026-09031"],
    contactId: null,
    since: "2026-11-01",
  }) !== null
)
check(
  "evidence: nothing that could be theirs",
  paymentEvidence([{ source: "bank transaction", amount: 89, date: "2026-11-25", name: "Lightspeed", reference: "takings" }], {
    amounts: [640, 1280],
    customerName: "Hazel Moore",
    invoiceNumbers: ["TARTE-2026-09031"],
    contactId: "c-hazel",
    since: "2026-11-01",
  }) === null
)

// --- idempotency ----------------------------------------------------------------
{
  // Run 1 sends the info follow-up; run 2 the next weekday sees the stamp and
  // our own message as the thread's last, and holds.
  const first = decide(infoF())
  check("idempotency: run 1 is eligible", first.outcome === "send")
  const autoMsg = ours("2026-12-01", "Just checking in...", { id: "auto1" } as Partial<Msg>)
  const second = decide(infoF({ today: "2026-12-02", stageAlreadySent: true, ourAutoMessageIds: ["auto1"] }, [...infoF().messages, autoMsg]))
  check("idempotency: run 2 holds on the stamp", second.code === "stage_already_sent", second)
  const noStamp = decide(infoF({ today: "2026-12-02", ourAutoMessageIds: ["auto1"] }, [...infoF().messages, autoMsg]))
  check("idempotency: even without the stamp, our own email after the trigger holds it", noStamp.code === "auto_followed_up", noStamp)
  // One automatic email per silence: a quote follow-up already sent on the
  // invoice email means no deposit reminder on that same email.
  const quoteAuto = ours("2026-11-29", "Just checking in on the invoice", { id: "auto2" } as Partial<Msg>)
  const dep = decide(depositF({ ourAutoMessageIds: ["auto2"] }, [...depositF().messages, quoteAuto]))
  check("idempotency: no second automatic email on the same silence", dep.code === "auto_followed_up", dep)
  const same = infoF()
  check("idempotency: same facts, same decision", JSON.stringify(decide(same)) === JSON.stringify(decide(same)))
}

// --- the batch: one per customer, 7-day gap, cap 10 ---------------------------------
{
  const mk = (i: number, stage: Facts["stage"] = "info", to = `c${i}@example.com`, trig = "2026-11-24"): Decision => ({
    stage,
    threadId: `t${i}`,
    outcome: "send",
    code: "eligible",
    detail: "",
    to,
    triggerDate: trig,
  })
  const ds = Array.from({ length: 12 }, (_, i) => mk(i))
  pickBatch(ds, new Set())
  check(`cap: ${BATCH_CAP} go`, ds.filter((d) => d.outcome === "send").length === BATCH_CAP)
  check("cap: overflow waits for the next weekday", ds.filter((d) => d.code === "batch_full").length === 2)

  const gap = [mk(1, "info", "hazel.moore@example.com")]
  pickBatch(gap, new Set(["hazel.moore@example.com"]))
  check("7-day cap: a customer emailed automatically this week is held", gap[0]!.code === "customer_gap", gap[0])

  const two = [mk(1, "info", "same@example.com", "2026-11-20"), mk(2, "quote", "Same@Example.com", "2026-11-22")]
  pickBatch(two, new Set())
  check("7-day cap: two threads, one customer, one email", two.filter((d) => d.outcome === "send").length === 1)
  check("7-day cap: the quote goes before the info", two.find((d) => d.outcome === "send")?.stage === "quote")
  check("7-day cap: the other waits", two.some((d) => d.code === "one_per_customer"))

  const order = [mk(1, "info", "a@x.com", "2026-11-20"), mk(2, "deposit", "b@x.com", "2026-11-23"), mk(3, "quote", "c@x.com", "2026-11-21")]
  pickBatch(order, new Set(), 2)
  check("cap order: deposit and quote before info", order.find((d) => d.stage === "info")?.code === "batch_full")
  const notEligible = [{ ...mk(1), outcome: "skip" as const, code: "cancelled" }]
  pickBatch(notEligible, new Set())
  check("batch never promotes a skip", notEligible[0]!.code === "cancelled")
}

// --- the words ----------------------------------------------------------------------
{
  const info = buildBody("info", { firstName: "Hazel", today: TODAY })
  check(
    "info wording",
    info ===
      "Hi Hazel,\n\nJust checking in to see if the function information we sent through was helpful. If you have any questions, or would like to go ahead with a booking, just reply to this email and we will be happy to help.\n\nKind Regards,\nTarte Management",
    info
  )
  const quote = buildBody("quote", { firstName: null, today: TODAY, eventDate: "2027-01-13", venueSpace: "The Hideout", invoiceNumber: "TARTE-2026-09031" })
  check(
    "quote wording, Hi there",
    quote ===
      "Hi there,\n\nJust checking in on the invoice we sent through for your function at The Hideout on Wednesday 13 January 2027 (TARTE-2026-09031). If you would like to go ahead, or if anything needs changing, just reply to this email and we will be happy to help.\n\nKind Regards,\nTarte Management",
    quote
  )
  const dep = buildBody("deposit", { firstName: "Hazel", today: TODAY, eventDate: "2026-12-12", venueSpace: "Tea Garden", invoiceNumber: "TARTE-2026-09031" })
  check(
    "deposit wording",
    dep ===
      "Hi Hazel,\n\nThank you again for booking your function with us in the Tea Garden on Saturday 12 December. Just a friendly reminder that your date is secured once the deposit on invoice TARTE-2026-09031 is paid, and the payment details are on the invoice. If you have already paid, thank you and please ignore this.\n\nKind Regards,\nTarte Management",
    dep
  )
  check("deposit says 'if you have already paid'", dep.includes("If you have already paid, thank you and please ignore this."))
  for (const [n, b] of [["info", info], ["quote", quote], ["deposit", dep]] as const) {
    check(`${n}: no em or en dash`, !/[\u2013\u2014]/.test(b))
    check(`${n}: no price or amount`, !/\$|\d+\.\d\d/.test(b))
    check(`${n}: signed exactly`, b.endsWith("\n\nKind Regards,\nTarte Management"))
    check(`${n}: passes its own checks`, bodyProblems(b).length === 0, bodyProblems(b))
  }
  check("unknown venue says nothing about the venue", venuePhrase("Somewhere") === "" && venuePhrase(null) === "")
  check("Beach House venue", venuePhrase("Beach House") === "at Tarte Beach House ")
  let threw = false
  try {
    buildBody("quote", { firstName: "Hazel", today: TODAY, eventDate: null, invoiceNumber: "TARTE-2026-09031" })
  } catch {
    threw = true
  }
  check("quote without an event date refuses to build", threw)
  check("checks catch an em dash", bodyProblems(enforceSignoff("Hi Hazel,\n\nThanks \u2014 see you")).length > 0)
  check("checks catch a price", bodyProblems(enforceSignoff("Hi Hazel,\n\nThe deposit is $6400")).length > 0)
  check("checks catch a missing sign-off", bodyProblems("Hi Hazel,\n\nThanks").length > 0)
  check("shared sign-off is the drafter's", SIGNOFF === "Kind Regards,\nTarte Management" && enforceSignoff("Hi\n\nCheers,\nThe Tarte Team").endsWith(SIGNOFF))
}

// --- the model's read can only stop an email -------------------------------------------
{
  const ok = JSON.stringify({ waiting_on_us: false, declined: false, sensitive: false, paid_or_paying: false, already_booked: false, requested_date: null, safe_to_follow_up: true, reason: "quiet" })
  check("judge: all clear passes", parseVerdict(ok).veto === null)
  check("judge: a missing flag stops it", parseVerdict(JSON.stringify({ declined: false, safe_to_follow_up: true })).veto !== null)
  const dec = parseVerdict(ok.replace('"declined":false', '"declined":true'))
  check("judge: declined is a skip", dec.veto !== null && dec.kind === "skip")
  const wait = parseVerdict(ok.replace('"waiting_on_us":false', '"waiting_on_us":true'))
  check("judge: waiting on us needs a person", wait.veto !== null && wait.kind === "human")
  check("judge: unsure stops it", parseVerdict(ok.replace('"safe_to_follow_up":true', '"safe_to_follow_up":false')).veto !== null)
  check("judge: garbage stops it", parseVerdict("sure, go for it").veto !== null)
  check("judge: date read", parseVerdict(ok.replace('"requested_date":null', '"requested_date":"2027-01-13"')).requestedDate === "2027-01-13")
}

// --- our own nudge drafts ------------------------------------------------------------
{
  const lastHello = new Date("2026-11-24T02:00:00Z")
  check("nudge: new nudges by id", isOurNudgeDraft({ nudgeDraftId: "d1" }, "d1", lastHello))
  check("nudge: legacy nudge newer than our email", isOurNudgeDraft({ nudge: true, draftId: "d1", draftedAt: "2026-11-28T00:00:00Z" }, "d1", lastHello))
  check("nudge: a stale flag on an older reply draft is not ours", !isOurNudgeDraft({ nudge: true, draftId: "d1", draftedAt: "2026-11-20T00:00:00Z" }, "d1", lastHello))
  check("nudge: a different draft is not ours", !isOurNudgeDraft({ nudge: true, draftId: "d2", draftedAt: "2026-11-28T00:00:00Z" }, "d1", lastHello))
  check("nudge: cleared flag", !isOurNudgeDraft({ nudge: false, nudgeDraftId: null, draftId: "d1" }, "d1", lastHello))
}

// --- Xero shapes ----------------------------------------------------------------------
check("Xero /Date()/ day", xeroDay({ Date: "/Date(1794787200000+0000)/" }) === "2026-11-16")
check("Xero DateString day", xeroDay({ DateString: "2026-11-16T00:00:00" }) === "2026-11-16")
{
  const report = {
    Reports: [
      {
        Rows: [
          { RowType: "Header", Cells: [{ Value: "Date" }, { Value: "Description" }, { Value: "Reference" }, { Value: "Reconciled" }, { Value: "Source" }, { Value: "Amount" }, { Value: "Balance" }] },
          {
            RowType: "Section",
            Rows: [
              { RowType: "Row", Cells: [{ Value: "2026-11-16T00:00:00" }, { Value: "OSKO PRIYA NOLAN" }, { Value: "5550123" }, { Value: "No" }, { Value: "Bank feed" }, { Value: "853.50" }, { Value: "1000.00" }] },
              { RowType: "Row", Cells: [{ Value: "2026-11-17T00:00:00" }, { Value: "Card fee" }, { Value: "" }, { Value: "Yes" }, { Value: "Bank feed" }, { Value: "-12.00" }, { Value: "988.00" }] },
            ],
          },
        ],
      },
    ],
  }
  const lines = parseBankStatement(report)
  check("statement: received line read", lines.length === 1 && lines[0]!.amount === 853.5 && lines[0]!.date === "2026-11-16" && lines[0]!.name.includes("PRIYA"), lines)
  let threw = false
  try {
    parseBankStatement({ Reports: [{ Rows: [{ RowType: "Header", Cells: [{ Value: "Foo" }] }] }] })
  } catch {
    threw = true
  }
  check("statement: an unknown layout fails closed", threw)
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
