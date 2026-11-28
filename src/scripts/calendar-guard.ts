// Calendar guard, run once by hand. Read only unless --apply is given.
//   docker compose exec -T inbox node dist/scripts/calendar-guard.js          (dry run)
//   docker compose exec -T inbox node dist/scripts/calendar-guard.js --apply  (writes)
// Prints every confirmed upcoming booking and what the guard does with it.
// --apply writes whatever CALENDAR_GUARD is set to; the hourly run follows
// CALENDAR_GUARD (on | dry | off). Sends no email.

import { formatPlan, runCalendarGuard, safeError } from "../calendar-guard/run.js"

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply")
  const r = await runCalendarGuard({ dryRun: !apply })
  console.log(formatPlan(r))
  console.log(
    `\n${apply ? "Added" : "Would add"} ${r.added.length}, ${apply ? "updated" : "would update"} ${r.updated.length}.` +
      (apply ? "" : " Nothing was written to the calendar.")
  )
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("calendar guard failed:", safeError(e))
    process.exit(1)
  })
