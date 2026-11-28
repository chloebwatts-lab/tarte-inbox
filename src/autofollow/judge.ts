// A second pair of eyes before an automatic follow-up goes out. The model
// writes nothing that is sent: it only reads the thread and can stop the
// email. Any doubt, a parse failure or an API error stops it too.

import { anthropic, MODEL } from "../llm/client.js"
import type { Msg, Stage } from "./rules.js"

export interface JudgeVerdict {
  veto: string | null // why not, or null when it is fine to send
  /** skip: nothing to do (they said no, paid or booked). human: a person
   * should look (a question, a promise of ours, a sensitive topic, doubt). */
  kind: "skip" | "human" | null
  requestedDate: string | null
}

const SYSTEM = `You check whether Tarte (a Queensland cafe and function venue) may send ONE short, polite, fixed-wording follow-up email in an email thread. The email itself is already written; you only decide yes or no.

The follow-up types:
- info: "Just checking in to see if the function information we sent through was helpful."
- quote: "Just checking in on the invoice we sent through for your function."
- deposit: "A friendly reminder that your date is secured once the deposit is paid. If you have already paid, thank you and please ignore this."

Answer STRICT JSON only:
{"waiting_on_us": bool, "declined": bool, "sensitive": bool, "paid_or_paying": bool, "already_booked": bool, "requested_date": "YYYY-MM-DD" | null, "safe_to_follow_up": bool, "reason": "<one short line>"}

- waiting_on_us: the customer asked something our team has not clearly answered, or our team said it would get back, check, confirm or send something and has not yet.
- declined: the customer said no, is not going ahead, booked elsewhere, cancelled, postponed, or asked us to stop.
- sensitive: allergies or a medical need, a complaint, a refund, a dispute, illness, a death or a wake.
- paid_or_paying: the customer said they have paid, sent a transfer or will pay on a given day.
- already_booked: the booking is already settled (for info: they booked a table or event another way).
- requested_date: the event date the customer asked about, if they gave one, as YYYY-MM-DD.
- safe_to_follow_up: true ONLY if all the flags above are false and a gentle check-in of this type would read as natural and welcome. When unsure, false.

Quoted replies have been removed from each email, and a very long email may end with "[rest of this email trimmed for length]": that marker is ours, the sender's email was complete.`

const MAX_CHARS = 4000

function render(messages: Msg[], hello: string): string {
  return messages
    .slice(-10)
    .map((m) => {
      const who = m.from.toLowerCase().includes(hello.toLowerCase()) ? "TARTE (hello@)" : /tarte\.com\.au/i.test(m.from) ? "TARTE STAFF" : "CUSTOMER"
      // Trimming is ours and marked, so a long email never reads as cut off
      // by its sender (that alone stopped a good follow-up in testing).
      const text = m.text.length > MAX_CHARS ? `${m.text.slice(0, MAX_CHARS)}\n[rest of this email trimmed for length]` : m.text
      return `--- ${who} on ${m.date.toISOString().slice(0, 10)}\n${text}`
    })
    .join("\n\n")
}

export async function judgeFollowup(stage: Stage, messages: Msg[], hello: string, today: string): Promise<JudgeVerdict> {
  try {
    const r = await anthropic().messages.create({
      model: MODEL,
      max_tokens: 400,
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: `Today is ${today}. Follow-up type: ${stage}.\n\nThread (oldest first, quoted text removed):\n\n${render(messages, hello)}`,
        },
      ],
    })
    const text = r.content.map((b) => (b.type === "text" ? b.text : "")).join("")
    return parseVerdict(text)
  } catch (e) {
    return { veto: `the safety read could not run (${e instanceof Error ? e.message.slice(0, 120) : "error"})`, kind: "skip", requestedDate: null }
  }
}

export function parseVerdict(text: string): JudgeVerdict {
  const m = /\{[\s\S]*\}/.exec(text)
  if (!m) return { veto: "the safety read gave no answer", kind: "skip", requestedDate: null }
  let o: Record<string, unknown>
  try {
    o = JSON.parse(m[0]) as Record<string, unknown>
  } catch {
    return { veto: "the safety read gave an unreadable answer", kind: "skip", requestedDate: null }
  }
  const date = typeof o.requested_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(o.requested_date) ? o.requested_date : null
  const reason = typeof o.reason === "string" ? o.reason.slice(0, 200) : ""
  // A missing flag counts as raised: the read must say false to pass.
  const skipFlags = ["declined", "paid_or_paying", "already_booked"].filter((k) => o[k] !== false)
  const humanFlags = ["waiting_on_us", "sensitive"].filter((k) => o[k] !== false)
  const why = reason ? ` (${reason})` : ""
  if (skipFlags.length) return { veto: `safety read: ${[...skipFlags, ...humanFlags].join(", ")}${why}`, kind: "skip", requestedDate: date }
  if (humanFlags.length) return { veto: `safety read: ${humanFlags.join(", ")}${why}`, kind: "human", requestedDate: date }
  if (o.safe_to_follow_up !== true) return { veto: `safety read: not natural to follow up${why}`, kind: "human", requestedDate: date }
  return { veto: null, kind: null, requestedDate: date }
}
