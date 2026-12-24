import { SERVICES, findService, type Service } from './catalog'
import { fromISO, toISO } from './dates'
import { parseAmount } from './money'
import { fold } from './statement'
import type { IntervalUnit } from './types'

export interface QuickAdd {
  name: string
  service: Service | null
  amountMinor: number | null
  currency: string | null
  unit: IntervalUnit
  count: number
  day: number | null
}

const CURRENCY: Record<string, string> = {
  '₺': 'TRY', tl: 'TRY', try: 'TRY',
  $: 'USD', usd: 'USD',
  '€': 'EUR', eur: 'EUR',
  '£': 'GBP', gbp: 'GBP',
}

const INTERVAL: Record<string, [IntervalUnit, number]> = {
  monthly: ['month', 1], month: ['month', 1], months: ['month', 1], mo: ['month', 1], aylik: ['month', 1], ay: ['month', 1], ayda: ['month', 1],
  yearly: ['year', 1], annual: ['year', 1], annually: ['year', 1], year: ['year', 1], years: ['year', 1], yr: ['year', 1],
  yillik: ['year', 1], yil: ['year', 1], yilda: ['year', 1],
  weekly: ['week', 1], week: ['week', 1], weeks: ['week', 1], wk: ['week', 1], haftalik: ['week', 1], hafta: ['week', 1],
  quarterly: ['month', 3],
}

const PRICE = /^([₺$€£])?(\d[\d.,]*)(₺|\$|€|£|tl|try|usd|eur|gbp)?$/
const DAY = /^(\d{1,2})(st|nd|rd|th|\.)?$/
const FILLER = new Set(['on', 'the', 'every', 'per', 'a', 'her', 'gunu', 'of'])

function servicePrefix(text: string): { service: Service; rest: string } | null {
  const folded = fold(text)
  let best: Service | null = null
  for (const s of SERVICES) {
    const name = fold(s.name)
    if ((folded === name || folded.startsWith(`${name} `)) && name.length > (best ? best.name.length : 0)) best = s
  }
  return best ? { service: best, rest: text.slice(best.name.length).trim() } : null
}

export function parseQuickAdd(input: string): QuickAdd {
  const text = input.trim().replace(/\s+/g, ' ')
  const prefix = servicePrefix(text)
  const tokens = (prefix ? prefix.rest : text).split(' ').filter(Boolean)

  let amountMinor: number | null = null
  let currency: string | null = null
  let interval: [IntervalUnit, number] | null = null
  let day: number | null = null
  const words: string[] = []

  for (const token of tokens) {
    const t = fold(token).replace(/^\/+/, '')
    const price: RegExpMatchArray | null = amountMinor === null ? t.match(PRICE) : null
    const dayMatch: RegExpMatchArray | null = amountMinor !== null && day === null ? t.match(DAY) : null
    if (CURRENCY[t]) currency = CURRENCY[t]
    else if (INTERVAL[t]) interval = INTERVAL[t]
    else if (price && (words.length || prefix)) {
      amountMinor = parseAmount(price[2])
      const sign = price[1] ?? price[3]
      if (sign) currency = CURRENCY[sign]
    } else if (dayMatch && Number(dayMatch[1]) >= 1 && Number(dayMatch[1]) <= 31) day = Number(dayMatch[1])
    else if (!FILLER.has(t) || (!prefix && !words.length)) words.push(token)
  }

  const joined = words.join(' ')
  const typed = joined.charAt(0).toLocaleUpperCase() + joined.slice(1)
  const service = prefix?.service ?? (typed ? findService(typed) ?? null : null)
  const name = prefix ? [prefix.service.name, typed].filter(Boolean).join(' ') : service && fold(typed).length <= fold(service.name).length ? service.name : typed
  const [unit, count] = interval ?? [service?.unit ?? 'month', 1]
  return { name, service, amountMinor, currency, unit, count, day }
}

export function nextOnDay(day: number, from: string): string {
  const d = fromISO(from)
  const clamp = (y: number, m: number): Date => new Date(y, m, Math.min(day, new Date(y, m + 1, 0).getDate()), 12)
  let next = clamp(d.getFullYear(), d.getMonth())
  if (toISO(next) < from) next = clamp(d.getFullYear(), d.getMonth() + 1)
  return toISO(next)
}
