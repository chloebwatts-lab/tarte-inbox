// Offline checks for the calendar guard rules (no Google, no database).
//   npm run test:calendar-guard
//
// The cases copy the shapes of hello@'s real calendar on 28 Nov 2026, with
// names, emails and companies changed (this repo is public). Two bookings
// were missing that day: a Hideout family lunch for 12 on a day with no
// entries, and a 17 guest restaurant set lunch on a day whose only function
// entry was someone else's. Everything else was there under a hand typed title.

import type { Msg } from "../autofollow/rules.js"
import {
  ADDED_LINE,
  dedupe,
  guardDescription,
  guardEventBody,
  guardEventId,
  guardSummary,
  isFunctionEntry,
  matchByName,
  nameKeys,
  parseTimeLabel,
  planGuard,
  statusWord,
  tbcVerdict,
  titleNames,
  type CalEntry,
  type GuardBooking,
} from "../calendar-guard/rules.js"

let failed = 0
function check(name: string, ok: boolean, got?: unknown): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`)
  if (!ok) failed++
}

let seq = 0
function booking(p: Partial<GuardBooking> & { eventDate: string; customerName: string | null }): GuardBooking {
  seq++
  const n = `TARTE-2026-${String(seq).padStart(5, "0")}`
  return {
    threadId: `t${seq}`,
    invoiceNumber: n,
    invoices: [{ number: n, kind: "standard" }],
    latestId: seq,
    customerEmail: null,
    guests: null,
    venueSpace: null,
    timeLabel: null,
    packageName: null,
    dietaries: null,
    bookingType: "private_hire",
    amountPaid: 0,
    total: null,
    ...p,
  }
}

function entry(id: string, day: string, summary: string, extra: Partial<CalEntry> = {}): CalEntry {
  return { id, days: [day], summary, eventType: "default", organizerEmail: "hello@tarte.com.au", status: "confirmed", guardThreadId: null, ...extra }
}

// --- the real day, anonymised -------------------------------------------
const lunchFor12 = booking({
  eventDate: "2026-11-28",
  customerName: "Nora Ashby",
  customerEmail: "ashbynora87@example.com",
  guests: 12,
  venueSpace: "The Hideout",
  timeLabel: "12:00pm - 2:00pm",
  packageName: "Family Style Lunch in The Hideout",
  bookingType: "private_hire",
})
const ruby = booking({ eventDate: "2026-11-29", customerName: "Ruby Clarke" })
const bella = booking({ eventDate: "2026-12-02", customerName: "Bella", customerEmail: "inspire@acmeexperiences.com.au" })
const olive = booking({ eventDate: "2026-12-04", customerName: "Olive Dunn" })
const setLunch17 = booking({
  eventDate: "2026-12-05",
  customerName: "Sam Ortiz",
  customerEmail: "samuel.ortiz3@uni.example.edu.au",
  guests: 17,
  timeLabel: "1:30pm",
  packageName: "Set Lunch",
  bookingType: "table_booking",
})
const tara = booking({ eventDate: "2026-12-05", customerName: "Tara Quinn" })
const ines = booking({ eventDate: "2026-12-06", customerName: "Ines Morrow", amountPaid: 500 })
const rosaM = booking({ eventDate: "2026-12-06", customerName: "Rosa M" })
const gwen = booking({ eventDate: "2026-12-06", customerName: "Gwen Abbott" })
const edie = booking({ eventDate: "2027-01-23", customerName: "Edie Shaw" })
const lucy = booking({ eventDate: "2027-01-30", customerName: "Lucy Ferris" })

const calendar: CalEntry[] = [
  entry("e1", "2026-11-29", "Ruby Clarke Hideout Family lunch function "),
  entry("e2", "2026-12-02", "ELLA ACME FUNCTION - deposit sent"),
  entry("e3", "2026-12-03", "Hideout Save Date Tess Orr"),
  entry("e4", "2026-12-04", "Olive hideout lunch"),
  entry("e5", "2026-12-05", "Hideout High Tea Tara Quinn deposit sent "),
  entry("e6", "2026-12-05", "Reservation at Tarte Beach House, Currumbin", { eventType: "fromGmail" }),
  entry("e7", "2026-12-06", "Gwen hideout lunch 80th birthday "),
  entry("e8", "2026-12-06", " DEPOSIT INVOICE paid INES MORROW PRIVATE TG HIGH TEA "),
  entry("e9", "2026-12-06", "Rosa M TBC 40pax 2-5pm baby shower "),
  entry("e10", "2026-12-16", "Pia Nolan: Paddleboard Hire (Tarte Paddle Hire)"),
  entry("e11", "2027-01-23", "TBC Edie Hideout "),
  entry("e12", "2027-01-30", "Deposit Sent Hideout Lucy Babyshower high tea"),
]

const all = [lunchFor12, ruby, bella, olive, setLunch17, tara, ines, rosaM, gwen, edie, lucy]
const plan = planGuard(all, calendar)
const adds = all.filter((b) => plan.get(b.threadId)?.kind === "add").map((b) => b.customerName)
check("exactly the two missing bookings are added", JSON.stringify(adds) === JSON.stringify(["Nora Ashby", "Sam Ortiz"]), adds)
check("full name in title matches", plan.get(ruby.threadId)?.kind === "matched")
check("first name only matches (hideout lunch)", plan.get(olive.threadId)?.kind === "matched")
check("first name only matches (TBC hold)", plan.get(edie.threadId)?.kind === "matched")
check("first name only matches (deposit sent)", plan.get(lucy.threadId)?.kind === "matched")
check("upper case full name matches", plan.get(ines.threadId)?.kind === "matched")
check("first name plus initial matches", plan.get(rosaM.threadId)?.kind === "matched")
check("three bookings on one day each match their own", plan.get(gwen.threadId)?.kind === "matched")
const bellaD = plan.get(bella.threadId)
check(
  "only entry on the day, under a shortened name, counts as the booking",
  bellaD?.kind === "matched" && bellaD.how === "only_entry" && bellaD.entryId === "e2",
  bellaD
)
const ortiz = plan.get(setLunch17.threadId)
check("a day's only entry naming someone else is not borrowed", ortiz?.kind === "add", ortiz)
check("Gmail reservation card is ignored", !isFunctionEntry(calendar[5]!))
check("paddle board hire is ignored", !isFunctionEntry(calendar[9]!))
check("outside organiser is ignored", !isFunctionEntry(entry("x", "2026-12-01", "Coffee catch up", { organizerEmail: "rep@supplier.com" })))
check("deleted entry is ignored", !isFunctionEntry(entry("x", "2026-12-01", "Hideout lunch", { status: "cancelled" })))

// --- names -----------------------------------------------------------------
check("keys: first, last, email local part and its words",
  JSON.stringify(nameKeys({ customerName: "Sam Ortiz", customerEmail: "samuel.ortiz3@x.com" })) ===
    JSON.stringify(["sam", "ortiz", "samuelortiz3", "samuel"]),
  nameKeys({ customerName: "Sam Ortiz", customerEmail: "samuel.ortiz3@x.com" }))
check("two letter names are not keys", !nameKeys({ customerName: "Jo Li", customerEmail: null }).length)
check("generic email names are not keys", !nameKeys({ customerName: null, customerEmail: "info@x.com" }).includes("info"))
check("names match case-insensitively", titleNames("DEPOSIT PAID SMITH", ["smith"]))
check("a name starting a longer word matches (plural)", titleNames("Smiths hideout", ["smith"]))
check("a name inside another word does not match", !titleNames("Ashlee Price Hideout", ["lee"]))
check("apostrophes are ignored", titleNames("O'BRIEN high tea", nameKeys({ customerName: "Kate O'Brien", customerEmail: null })))
check("email local part in a title matches", titleNames("Hideout lunch for ashbynora87", nameKeys(lunchFor12)))

// --- cancelled, ours, duplicates --------------------------------------------
const cx = booking({ eventDate: "2027-02-01", customerName: "Rita Vance" })
const cxPlan = planGuard([cx], [entry("c1", "2027-02-01", "CANCELLED Rita hideout high tea")])
check("a CANCELLED entry naming the customer stops an add", cxPlan.get(cx.threadId)?.kind === "cancelled_on_calendar", cxPlan.get(cx.threadId))
const cxOther = booking({ eventDate: "2027-02-02", customerName: "Rita Vance" })
check("a CANCELLED entry for someone else does not", planGuard([cxOther], [entry("c2", "2027-02-02", "CANCELLED Pam lunch")]).get(cxOther.threadId)?.kind === "add")

const ours = booking({ eventDate: "2026-12-10", customerName: "Ivy Holt" })
const oursPlan = planGuard([ours], [entry("tarteguard202600099", "2026-12-10", "BOOKED Ivy Holt Hideout lunch", { guardThreadId: ours.threadId })], new Map([[ours.threadId, "tarteguard202600099"]]))
check("our own entry covers the booking", oursPlan.get(ours.threadId)?.kind === "ours")
const lone = booking({ eventDate: "2026-12-11", customerName: "Zed Quill" })
const lonePlan = planGuard([lone], [entry("tarteguard202600100", "2026-12-11", "BOOKED Ann Lee lunch", { guardThreadId: "other" })])
check("another booking's guard entry is never borrowed as the only entry", lonePlan.get(lone.threadId)?.kind === "add")

const dupA = booking({ eventDate: "2027-03-01", customerName: "Molly Fern", customerEmail: "molly@x.com" })
const dupB = booking({ eventDate: "2027-03-01", customerName: "Molly Fern", customerEmail: "molly@x.com" })
const dd = dedupe([dupA, dupB])
check("same customer and date across two threads is one booking (newest kept)", dd.keep.length === 1 && dd.keep[0]!.threadId === dupB.threadId)

const unconfirmedClaims = matchByName([booking({ eventDate: "2027-01-06", customerName: "Fay Gale" })], [entry("u1", "2027-01-06", "TBC Fay hideout")], new Map())
check("an entry naming a booking is claimed by it", unconfirmedClaims.claimed.has("u1"))

// --- what gets written ---------------------------------------------------
check("event id from the invoice number", guardEventId("TARTE-2026-00078") === "tarteguard202600078")
check("event id is a valid Google id", /^[a-v0-9]{5,1024}$/.test(guardEventId("TARTE-2026-00061")))
check("summary in the team's style", guardSummary(lunchFor12) === "BOOKED Nora Ashby Hideout family lunch 12pax", guardSummary(lunchFor12))
check("table booking summary", guardSummary(setLunch17) === "BOOKED Sam Ortiz restaurant set lunch 17pax", guardSummary(setLunch17))
check("space not repeated from the package", guardSummary(booking({ eventDate: "2027-01-01", customerName: "A Bee", venueSpace: "The Hideout", packageName: "Hideout High Tea", guests: 20 })) === "BOOKED A Bee Hideout high tea 20pax")
check("deposit paid", statusWord({ amountPaid: 500, total: 2000 }) === "DEPOSIT PAID")
check("paid in full", statusWord({ amountPaid: 1424, total: 1424 }) === "PAID IN FULL")
check("blank payment says BOOKED, never unpaid", statusWord({ amountPaid: 0, total: 1068 }) === "BOOKED")

const body = guardEventBody(lunchFor12)
check("timed from the time label (Brisbane)", body.start.dateTime === "2026-11-28T12:00:00+10:00" && body.end.dateTime === "2026-11-28T14:00:00+10:00", body)
const body17 = guardEventBody(setLunch17)
check("start only runs 3 hours", body17.start.dateTime === "2026-12-05T13:30:00+10:00" && body17.end.dateTime === "2026-12-05T16:30:00+10:00", body17)
const allDay = guardEventBody(ruby)
check("no time = all day, end is the next day", allDay.start.date === "2026-11-29" && allDay.end.date === "2026-11-30", allDay)
const desc = guardDescription({ ...lunchFor12, invoices: [{ number: "TARTE-2026-00078", kind: "standard" }, { number: "TARTE-2026-00090", kind: "balance" }] })
check("description says why it was added", desc.includes(ADDED_LINE))
check("description lists invoices, guests, package, space, time, dietaries, email",
  ["TARTE-2026-00078", "TARTE-2026-00090 (balance)", "Guests: 12", "Family Style Lunch in The Hideout", "Space: The Hideout", "Time: 12:00pm - 2:00pm", "Dietaries: none noted", "ashbynora87@example.com"].every((s) => desc.includes(s)))
check("no em or en dashes in anything written", ![desc, guardSummary(lunchFor12), guardDescription(setLunch17)].some((s) => /[–—]/.test(s)))

// --- TBC tier: invoiced, customer has not said yes -------------------------
const fiona = booking({ eventDate: "2027-01-06", customerName: "Fiona Green", customerEmail: "fgreen@example.com", venueSpace: "The Hideout", packageName: "Family Style Lunch in The Hideout", guests: 17, timeLabel: "12:00pm - 2:00pm", tbc: true })
const fionaTbc = guardSummary(fiona)
check("TBC summary in the team's style", fionaTbc === "TBC Fiona Green Hideout family lunch 17pax", fionaTbc)
check("TBC description explains it", guardDescription(fiona).includes("has not said yes yet") && !/[\u2013\u2014]/.test(guardDescription(fiona)))
check("TBC and BOOKED share one event id", guardEventId(fiona.invoiceNumber) === guardEventId(fiona.invoiceNumber) && /^tarteguard\d+$/.test(guardEventId(fiona.invoiceNumber)))
check("TBC entry is added when nothing is on the day", planGuard([fiona], []).get(fiona.threadId)?.kind === "add")
check("team's own TBC entry is matched, never touched", planGuard([fiona], [entry("x1", "2027-01-06", "TBC Fiona Hideout")]).get(fiona.threadId)?.kind === "matched")
check("CANCELLED entry naming her blocks the add", planGuard([fiona], [entry("x2", "2027-01-06", "CANCELLED Fiona Green")]).get(fiona.threadId)?.kind === "cancelled_on_calendar")
const ourTbc = planGuard([fiona], [entry("tarteguard00031", "2027-01-06", fionaTbc, { guardThreadId: fiona.threadId })], new Map([[fiona.threadId, "tarteguard00031"]]))
check("our TBC entry is ours on the next run", ourTbc.get(fiona.threadId)?.kind === "ours")
const confirmedFiona: GuardBooking = { ...fiona, tbc: false }
const upgraded = guardSummary(confirmedFiona)
check("on confirm the same entry is rewritten to BOOKED", upgraded === "BOOKED Fiona Green Hideout family lunch 17pax" && upgraded !== fionaTbc, upgraded)
check("on deposit the same entry says DEPOSIT PAID", guardSummary({ ...confirmedFiona, amountPaid: 300, total: 1000 }).startsWith("DEPOSIT PAID Fiona Green"))
check("guard rewrites our entry because the body hash changes", JSON.stringify(guardEventBody(fiona)) !== JSON.stringify(guardEventBody(confirmedFiona)))
check("TBC with a different customer on the day is still added", planGuard([fiona], [entry("x3", "2027-01-06", "Jess Hideout lunch"), entry("x4", "2027-01-06", "Pat cake")]).get(fiona.threadId)?.kind === "add")

// --- TBC must still be open: Fiona Green's exact case ---------------------
const HELLO = "hello@tarte.com.au"
let mid = 0
const msg = (from: string, at: string, text: string, extra: Partial<Msg> = {}): Msg => ({
  id: `m${++mid}`, from, to: [], cc: [], subject: "Your quote", date: new Date(at), text, labelIds: from.includes("tarte.com.au") ? ["SENT"] : ["INBOX"], attachmentNames: [], ...extra,
})
const inv = ["TARTE-2026-00031"]
const invoiceMail = (at: string) => msg(`Tarte <${HELLO}>`, at, "Please find your invoice attached.", { attachmentNames: ["Invoice TARTE-2026-00031.pdf"] })
const fionaSays = (at: string, text: string) => msg("Fiona Green <fgreen@example.com>", at, text)

const sentAt = "2026-08-19T09:00:00+10:00"
const declined = [invoiceMail(sentAt), fionaSays("2026-08-19T09:17:00+10:00", "Thanks for this but we will not be proceeding.")]
const v1 = tbcVerdict(declined, inv, HELLO, "2026-08-19")
check("Fiona: decline 17 minutes after the invoice, same day: no TBC entry", !v1.ok && v1.code === "declined", v1)
const v2 = tbcVerdict([...declined, msg(`Tarte <${HELLO}>`, "2026-08-19T10:00:00+10:00", "No worries at all, thanks for letting us know.")], inv, HELLO, "2026-08-19")
check("a decline stays a decline even when hello@ answers last", !v2.ok && v2.code === "declined", v2)
const v3 = tbcVerdict([invoiceMail(sentAt), fionaSays("2026-08-19T09:17:00+10:00", "Could you tell me the parking options?")], inv, HELLO, "2026-08-19")
check("customer wrote last, no decline: normal reply flow owns it", !v3.ok && v3.code === "customer_wrote_last", v3)
const open = tbcVerdict([invoiceMail("2026-11-20T09:00:00+10:00")], inv, HELLO, "2026-11-28")
check("hello@ last, invoice 8 days old, no reply: open TBC", open.ok, open)
const answered = tbcVerdict([invoiceMail("2026-11-20T09:00:00+10:00"), fionaSays("2026-11-21T09:00:00+10:00", "Is the Hideout heated?"), msg(`Tarte <${HELLO}>`, "2026-11-21T11:00:00+10:00", "Yes it is.")], inv, HELLO, "2026-11-28")
check("customer asked, hello@ answered last: still open", answered.ok, answered)
const old = tbcVerdict([invoiceMail("2026-10-20T09:00:00+10:00")], inv, HELLO, "2026-11-28")
check("aged out: invoice 39 days ago is no longer TBC", !old.ok && old.code === "too_old", old)
check("30 days is still in, 31 is out", tbcVerdict([invoiceMail("2026-10-29T09:00:00+10:00")], inv, HELLO, "2026-11-28").ok && !tbcVerdict([invoiceMail("2026-10-28T09:00:00+10:00")], inv, HELLO, "2026-11-28").ok)
const nothing = tbcVerdict([msg(`Tarte <${HELLO}>`, "2026-11-20T09:00:00+10:00", "Hi, here is the info.")], inv, HELLO, "2026-11-28")
check("no email carrying the invoice: cannot tell", !nothing.ok && nothing.code === "invoice_email_not_found", nothing)

// --- time labels seen in real invoices -------------------------------------
const t = (s: string | null) => JSON.stringify(parseTimeLabel(s))
check("12:00pm - 2:00pm", t("12:00pm - 2:00pm") === JSON.stringify({ start: "12:00", end: "14:00" }), t("12:00pm - 2:00pm"))
check("10:00am-1:00pm", t("10:00am-1:00pm") === JSON.stringify({ start: "10:00", end: "13:00" }))
check("10:30am - 12:00pm", t("10:30am - 12:00pm") === JSON.stringify({ start: "10:30", end: "12:00" }))
check("11-2pm", t("11-2pm") === JSON.stringify({ start: "11:00", end: "14:00" }), t("11-2pm"))
check("3:00pm onwards", t("3:00pm onwards") === JSON.stringify({ start: "15:00", end: null }))
check("12:00pm (arrival from 11:30am)", t("12:00pm (arrival from 11:30am)") === JSON.stringify({ start: "12:00", end: null }))
check("7:30am", t("7:30am") === JSON.stringify({ start: "07:30", end: null }))
check("no time", parseTimeLabel("") === null && parseTimeLabel(null) === null && parseTimeLabel("lunch") === null)

console.log(failed ? `\n${failed} FAILED` : "\nall passed")
process.exit(failed ? 1 : 0)
