import { addInterval, daysBetween, occurrencesBetween } from './dates'
import { findService } from './catalog'
import { merchantKey } from './recurring'
import { fold, type Transaction } from './statement'
import type { Subscription } from './types'

export interface Charge {
  sub: Subscription
  due: string
  date: string
  description: string
  amountMinor: number
  currency: string
}

export interface Missing {
  sub: Subscription
  due: string
}

export interface StatementCheck {
  from: string
  to: string
  paid: Charge[]
  priceChanges: Charge[]
  missing: Missing[]
  unmatched: Transaction[]
}

const SAME_PRICE = 0.02
const POSTING_DAYS = 3

function normalized(text: string): string {
  return fold(text).replace(/[^a-z0-9]+/g, ' ').trim()
}

const APPLE_BILLED = /^(apple-|icloud$)/

export function sameMerchant(sub: Subscription, description: string): boolean {
  const service = findService(sub.name)
  if (service?.match.test(fold(description))) return true
  if (service && APPLE_BILLED.test(service.id) && findService(description)?.id === 'apple-other') return true
  const own = normalized(sub.name)
  const key = normalized(merchantKey(description))
  if (!own || !key) return false
  return own === key || (own.length >= 4 && key.length >= 4 && (own.includes(key) || key.includes(own)))
}

function tolerance(sub: Subscription): number {
  const cycle = daysBetween(sub.next_due, addInterval(sub.next_due, sub.interval_unit, sub.interval_count))
  return Math.min(10, Math.floor(cycle / 2))
}

export function checkStatement(transactions: Transaction[], subscriptions: Subscription[], statementCurrency: string): StatementCheck {
  const dates = transactions.map((t) => t.date).sort()
  const from = dates[0]
  const to = dates[dates.length - 1]
  const used = new Set<Transaction>()
  const charges: Charge[] = []
  const missing: Missing[] = []

  const expected = subscriptions
    .filter((sub) => sub.status === 'active')
    .flatMap((sub) => {
      const days = tolerance(sub)
      const merchant = transactions.filter((t) => sameMerchant(sub, t.description))
      return occurrencesBetween(sub, addInterval(from, 'day', -days), addInterval(to, 'day', days))
        .filter((o) => !sub.trial_ends || o.date >= sub.trial_ends)
        .map((o) => ({ sub, due: o.date, days, merchant }))
    })
    .sort((a, b) => a.due.localeCompare(b.due))

  for (const e of expected) {
    const price = e.sub.amount_minor
    const gap = (t: Transaction): number => Math.abs(daysBetween(e.due, t.date))
    const cost = (t: Transaction): number => ((t.currency ?? statementCurrency) === e.sub.currency ? Math.abs(t.amountMinor - price) : 0)
    const tx = e.merchant
      .filter((t) => !used.has(t) && gap(t) <= e.days)
      .sort((a, b) => cost(a) - cost(b) || gap(a) - gap(b))[0]
    if (!tx) {
      if (e.due >= addInterval(from, 'day', POSTING_DAYS) && e.due <= addInterval(to, 'day', -POSTING_DAYS)) missing.push({ sub: e.sub, due: e.due })
      continue
    }
    used.add(tx)
    charges.push({ sub: e.sub, due: e.due, date: tx.date, description: tx.description, amountMinor: tx.amountMinor, currency: tx.currency ?? statementCurrency })
  }

  const latest = new Map<number, Charge>()
  for (const c of charges) {
    const prev = latest.get(c.sub.id)
    if (!prev || c.due > prev.due) latest.set(c.sub.id, c)
  }
  const changed = (c: Charge): boolean =>
    latest.get(c.sub.id) === c && c.currency === c.sub.currency && Math.abs(c.amountMinor - c.sub.amount_minor) > c.sub.amount_minor * SAME_PRICE

  return {
    from, to,
    paid: charges.filter((c) => !changed(c)),
    priceChanges: charges.filter(changed),
    missing,
    unmatched: transactions.filter((t) => !used.has(t)),
  }
}
