// The one sign-off every customer email ends with (Chris, 12 Jun 2026):
// "Kind Regards," then "Tarte Management". Enforced in code, not prompted,
// because the model dropped or varied it often enough that staff noticed.
// Shared by the drafter and the fixed-wording auto follow-ups.

export const SIGNOFF = "Kind Regards,\nTarte Management"

// Matches a trailing signoff block: a closing line ("Kind regards," etc.)
// followed by a Tarte name line. Both lines required, so genuine content
// ending in "thanks" is never stripped.
const SIGNOFF_RE =
  /\n\s*(kind regards|warm regards|best regards|regards|cheers|best|many thanks|thanks so much|thanks),?\s*\n+\s*(the )?tarte[a-z ]*\.?\s*$/i

export function enforceSignoff(body: string): string {
  if (!body) return body
  const stripped = body.replace(SIGNOFF_RE, "").trimEnd()
  return stripped + "\n\n" + SIGNOFF
}
