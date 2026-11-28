// What the automatic follow-ups WOULD send right now, ignoring the weekday
// and 10:00 window. Read only: no email, no draft deleted, no stamp, no log.
// It does ask the model to read each eligible thread (that read only stops).
//
//   docker compose exec -T inbox node dist/scripts/followups-dry-run.js [--json /tmp/out.json] [--as-of YYYY-MM-DD]
//
// --as-of previews a later weekday's batch (10:30 Brisbane that day) on the
// threads as they stand now: what would go if nobody replies meanwhile.
//
// The repo is public: the output names customers, so keep it off GitHub.

import { writeFileSync } from "node:fs"
import { planFollowups } from "../autofollow/run.js"

const args = process.argv.slice(2)
const jsonAt = args.indexOf("--json")
const asOfAt = args.indexOf("--as-of")
const asOf = asOfAt >= 0 ? args[asOfAt + 1] : undefined
if (asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new Error("--as-of needs YYYY-MM-DD")
const now = asOf ? new Date(`${asOf}T00:30:00Z`) : new Date()
const plan = await planFollowups({ mode: "dry", now })
const out = {
  today: plan.today,
  moneyNote: plan.moneyNote,
  ignored: plan.ignored,
  emails: plan.emails.map((e) => ({
    threadId: e.decision.threadId,
    stage: e.decision.stage,
    to: e.decision.to,
    subject: e.subject,
    body: e.body,
    triggerDate: e.decision.triggerDate,
    deleteDraftIds: e.decision.deleteDraftIds,
    qualified: e.decision.qualified,
    ...plan.context[`${e.decision.threadId}|${e.decision.stage}`],
  })),
  decisions: plan.decisions.map((d) => ({
    threadId: d.threadId,
    stage: d.stage,
    outcome: d.outcome,
    code: d.code,
    detail: d.detail,
    to: d.to ?? null,
    ...plan.context[`${d.threadId}|${d.stage}`],
  })),
}
if (jsonAt >= 0 && args[jsonAt + 1]) writeFileSync(args[jsonAt + 1]!, JSON.stringify(out, null, 2))
console.log(`DRY RUN ${plan.today}: ${plan.emails.length} would send, ${plan.decisions.length} thread-stage(s) checked`)
const counts = new Map<string, number>()
for (const d of plan.decisions) counts.set(`${d.outcome} ${d.code}`, (counts.get(`${d.outcome} ${d.code}`) ?? 0) + 1)
for (const [k, n] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)}  ${k}`)
if (plan.moneyNote) console.log(`Note: ${plan.moneyNote}`)
process.exit(0)
