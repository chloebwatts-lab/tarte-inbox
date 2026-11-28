// The only words the automatic follow-ups ever send. Fixed text, no model.
// Facts come from the database and the thread: first name (only when
// certain), event date, venue and invoice number. Never a price or an amount.

import { enforceSignoff, SIGNOFF } from "../lib/signoff.js"
import type { Stage } from "./rules.js"

const MONTH = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const
const DAY = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const

/** "Wednesday 6 January", with the year when it is not this year. Built from
 * the date string itself, so the server's UTC clock cannot shift the day. */
export function formatEventDate(iso: string, todayIso: string): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number]
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  const sameYear = todayIso.slice(0, 4) === iso.slice(0, 4)
  return `${DAY[wd]} ${d} ${MONTH[m - 1]}${sameYear ? "" : ` ${y}`}`
}

/** Venue words exactly as the invoice names the space, or nothing. */
export function venuePhrase(space: string | null | undefined): string {
  const s = (space ?? "").trim().toLowerCase()
  if (!s) return ""
  if (/hideout/.test(s)) return "at The Hideout "
  if (/tea ?garden/.test(s)) return "in the Tea Garden "
  if (/beach ?house|restaurant/.test(s)) return "at Tarte Beach House "
  return ""
}

export interface TemplateFacts {
  firstName: string | null
  today: string
  eventDate?: string | null
  venueSpace?: string | null
  invoiceNumber?: string | null
}

export function buildBody(stage: Stage, f: TemplateFacts): string {
  const hi = `Hi ${f.firstName ?? "there"},`
  let para: string
  if (stage === "info") {
    para =
      "Just checking in to see if the function information we sent through was helpful. " +
      "If you have any questions, or would like to go ahead with a booking, just reply to this email and we will be happy to help."
  } else {
    if (!f.eventDate || !f.invoiceNumber) throw new Error(`${stage} follow-up needs an event date and an invoice number`)
    const when = `${venuePhrase(f.venueSpace)}on ${formatEventDate(f.eventDate, f.today)}`
    para =
      stage === "quote"
        ? `Just checking in on the invoice we sent through for your function ${when} (${f.invoiceNumber}). ` +
          "If you would like to go ahead, or if anything needs changing, just reply to this email and we will be happy to help."
        : `Thank you again for booking your function with us ${when}. ` +
          `Just a friendly reminder that your date is secured once the deposit on invoice ${f.invoiceNumber} is paid, and the payment details are on the invoice. ` +
          "If you have already paid, thank you and please ignore this."
  }
  const body = enforceSignoff(`${hi}\n\n${para}`)
  const problems = bodyProblems(body)
  if (problems.length) throw new Error(`follow-up body failed its checks: ${problems.join("; ")}`)
  return body
}

/** Last line of defence on the finished text. */
export function bodyProblems(body: string): string[] {
  const out: string[] = []
  if (/[\u2013\u2014]/.test(body)) out.push("contains an en or em dash")
  if (/\$|\baud\b|\bdollars?\b|\d+\.\d{2}\b/i.test(body)) out.push("mentions money")
  if (!body.endsWith(`\n\n${SIGNOFF}`)) out.push("sign-off is not exactly Kind Regards, Tarte Management")
  if (/\{|\}|undefined|null|NaN/.test(body)) out.push("has an unfilled placeholder")
  if (!/^Hi [A-Z][A-Za-z-]*,|^Hi there,/.test(body)) out.push("greeting is not Hi <first name> or Hi there")
  if (body.length > 700) out.push("too long")
  return out
}
