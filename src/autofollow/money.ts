// Read-only Xero facts for the automatic follow-ups, all from Tarte
// Currumbin: the org every function invoice is issued from and whose bank
// account the invoices give for the deposit. GETs only, nothing is written.
//
// Money that might be the customer's, from four places:
//   bank transactions   RECEIVE, RECEIVE-PREPAYMENT, RECEIVE-OVERPAYMENT,
//                       reconciled or not, any payer
//   prepayments         where Matt's regime puts every event deposit
//   overpayments
//   bank statement      the raw feed lines, including unreconciled ones
//                       (Reports/BankStatement; needs a reports grant the
//                       app does not hold on 28 Nov 2026, so it reports why)

import { xeroTenantAccess } from "../xero/client.js"
import type { MoneyLine, XeroFacts } from "./rules.js"

const API = "https://api.xero.com/api.xro/2.0"
const ORG = /^Tarte Currumbin$/i
const GAP_MS = 1100 // well under Xero's 60 calls a minute
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Xero errors can carry tokens. Keep the status and a short reason only. */
export function safeXeroError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  return msg
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [hidden]")
    .replace(/(access_token|refresh_token|client_secret)["'=:\s]+[^\s"',&]+/gi, "$1=[hidden]")
    .slice(0, 200)
}

let last = 0
async function xeroGet(path: string): Promise<Record<string, any>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = last + GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    last = Date.now()
    const { accessToken, tenantId } = await xeroTenantAccess(ORG)
    const res = await fetch(`${API}/${path}`, {
      headers: { Authorization: `Bearer ${accessToken}`, "xero-tenant-id": tenantId, Accept: "application/json" },
      signal: AbortSignal.timeout(60_000),
    })
    if (res.status === 429 && attempt === 0 && res.headers.get("x-rate-limit-problem") !== "day") {
      await sleep(Math.min(Number(res.headers.get("retry-after") ?? 60), 65) * 1000)
      continue
    }
    const text = await res.text()
    if (!res.ok) throw new Error(`Xero ${res.status} on ${path.split("?")[0]}: ${text.slice(0, 160)}`)
    return text ? (JSON.parse(text) as Record<string, any>) : {}
  }
  throw new Error("Xero rate limit")
}

/** Xero dates come as "/Date(1785196800000+0000)/" or DateString. */
export function xeroDay(o: Record<string, any>, key = "Date"): string {
  const ds = o[`${key}String`]
  if (typeof ds === "string" && /^\d{4}-\d{2}-\d{2}/.test(ds)) return ds.slice(0, 10)
  const v = o[key]
  if (typeof v === "string") {
    const m = /\/Date\((-?\d+)/.exec(v)
    if (m) return new Date(Number(m[1])).toISOString().slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10)
  }
  return ""
}

function whereSince(since: string): string {
  const [y, m, d] = since.split("-").map(Number)
  return `Date>=DateTime(${y},${m},${d})`
}

async function paged(path: string, key: string, maxPages = 20): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = []
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes("?") ? "&" : "?"
    const r = await xeroGet(`${path}${sep}page=${page}`)
    const items = (r[key] ?? []) as Array<Record<string, any>>
    out.push(...items)
    if (items.length < 100) return out
  }
  throw new Error(`${key}: more than ${maxPages} pages`)
}

const DEAD = new Set(["DELETED", "VOIDED"])

export async function xeroInvoiceFacts(invoiceId: string): Promise<XeroFacts> {
  try {
    const r = await xeroGet(`Invoices/${encodeURIComponent(invoiceId)}`)
    const inv = (r.Invoices ?? [])[0] as Record<string, any> | undefined
    if (!inv) return { invoiceId, status: null, amountPaid: 0, amountCredited: 0, contactId: null, error: "invoice not found in Xero" }
    return {
      invoiceId,
      status: String(inv.Status ?? "UNKNOWN"),
      amountPaid: Number(inv.AmountPaid ?? 0),
      amountCredited: Number(inv.AmountCredited ?? 0),
      contactId: inv.Contact?.ContactID ?? null,
    }
  } catch (e) {
    return { invoiceId, status: null, amountPaid: 0, amountCredited: 0, contactId: null, error: safeXeroError(e) }
  }
}

/** Parse Xero's BankStatement report into received lines. Throws when the
 * layout is not what we expect, so a check never passes by accident. */
export function parseBankStatement(report: Record<string, any>): MoneyLine[] {
  const rep = (report.Reports ?? [])[0] as Record<string, any> | undefined
  if (!rep) throw new Error("bank statement report missing")
  const rows = (rep.Rows ?? []) as Array<Record<string, any>>
  const header = rows.find((r) => r.RowType === "Header")
  const names = ((header?.Cells ?? []) as Array<Record<string, any>>).map((c) => String(c.Value ?? "").toLowerCase())
  const iDate = names.findIndex((n) => n.includes("date"))
  let iAmt = names.findIndex((n) => n.includes("received"))
  if (iAmt < 0) iAmt = names.findIndex((n) => n.includes("amount"))
  const iDesc = names.findIndex((n) => n.includes("description") || n.includes("payee"))
  const iRef = names.findIndex((n) => n.includes("reference"))
  if (iDate < 0 || iAmt < 0) throw new Error(`bank statement layout not recognised (${names.join(", ")})`)
  const out: MoneyLine[] = []
  const walk = (list: Array<Record<string, any>>): void => {
    for (const r of list) {
      if (r.RowType === "Section") walk((r.Rows ?? []) as Array<Record<string, any>>)
      if (r.RowType !== "Row") continue
      const cells = ((r.Cells ?? []) as Array<Record<string, any>>).map((c) => String(c.Value ?? ""))
      const amount = Number((cells[iAmt] ?? "").replace(/[^0-9.-]/g, ""))
      if (!Number.isFinite(amount) || amount <= 0) continue
      const date = (cells[iDate] ?? "").slice(0, 10)
      out.push({
        source: "bank statement line",
        amount,
        date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : "",
        name: iDesc >= 0 ? cells[iDesc] ?? "" : "",
        reference: iRef >= 0 ? cells[iRef] ?? "" : "",
      })
    }
  }
  walk(rows)
  return out
}

export interface MoneyFacts {
  lines: MoneyLine[]
  error?: string
  statementError?: string
}

/** Every incoming money line since `since` (YYYY-MM-DD). One pull per run. */
export async function loadMoneyLines(since: string, today: string): Promise<MoneyFacts> {
  const lines: MoneyLine[] = []
  try {
    const where = encodeURIComponent(`(Type=="RECEIVE" OR Type=="RECEIVE-PREPAYMENT" OR Type=="RECEIVE-OVERPAYMENT") AND ${whereSince(since)}`)
    for (const t of await paged(`BankTransactions?where=${where}`, "BankTransactions")) {
      if (DEAD.has(String(t.Status))) continue
      lines.push({
        source: "bank transaction",
        amount: Number(t.Total ?? 0),
        date: xeroDay(t),
        name: t.Contact?.Name ?? "",
        reference: t.Reference ?? "",
        contactId: t.Contact?.ContactID ?? null,
      })
    }
    // Prepayments and overpayments: everything dated in the window, plus
    // every one still holding credit whatever its date (a deposit paid
    // months ago still belongs to the customer).
    for (const [key, source, idKey] of [
      ["Prepayments", "prepayment", "PrepaymentID"],
      ["Overpayments", "overpayment", "OverpaymentID"],
    ] as const) {
      const seen = new Set<string>()
      const recent = await paged(`${key}?where=${encodeURIComponent(whereSince(since))}`, key)
      const open = await paged(`${key}?where=${encodeURIComponent('Status=="AUTHORISED"')}`, key)
      for (const p of [...open, ...recent]) {
        const id = String(p[idKey] ?? "")
        if (id && seen.has(id)) continue
        if (id) seen.add(id)
        if (DEAD.has(String(p.Status))) continue
        if (!String(p.Type ?? "").startsWith("RECEIVE")) continue
        lines.push({
          source,
          amount: Number(p.Total ?? 0),
          date: xeroDay(p),
          name: p.Contact?.Name ?? "",
          reference: p.Reference ?? "",
          contactId: p.Contact?.ContactID ?? null,
          open: p.Status === "AUTHORISED" && Number(p.RemainingCredit ?? 0) > 0,
        })
      }
    }
  } catch (e) {
    return { lines, error: safeXeroError(e) }
  }
  // Raw statement lines, every bank account in the org.
  try {
    const accts = (await xeroGet(`Accounts?where=${encodeURIComponent('Type=="BANK"')}`)).Accounts as Array<Record<string, any>> | undefined
    const banks = (accts ?? []).filter((a) => a.BankAccountType === "BANK" && a.Status === "ACTIVE")
    if (!banks.length) throw new Error("no active bank accounts found")
    for (const a of banks) {
      const r = await xeroGet(`Reports/BankStatement?bankAccountID=${a.AccountID}&fromDate=${since}&toDate=${today}`)
      lines.push(...parseBankStatement(r))
    }
  } catch (e) {
    return { lines, statementError: safeXeroError(e) }
  }
  return { lines }
}
