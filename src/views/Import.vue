<script setup lang="ts">
import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import ServiceTile from '../components/ServiceTile.vue'
import { applyCheck, store } from '../lib/store'
import { decodeText, guessColumns, parseCsv, toTransactions, type ColumnMap, type Transaction } from '../lib/statement'
import { detectRecurring, type Candidate } from '../lib/recurring'
import { checkStatement, type Missing, type StatementCheck } from '../lib/reconcile'
import { pdfRows } from '../lib/pdf'
import { sumInPrimary } from '../lib/fx'
import { CURRENCIES, formatMoney, monthlyMinor } from '../lib/money'
import { daysBetween, fromISO, today } from '../lib/dates'
import type { Subscription } from '../lib/types'

type MissingAction = 'leave' | 'skipped' | 'cancelled'

const emit = defineEmits<{ done: [] }>()

const step = ref<1 | 2 | 3>(1)
const fileInput = ref<HTMLInputElement | null>(null)
const fileName = ref('')
const rows = ref<string[][]>([])
const map = ref<ColumnMap | null>(null)
const currency = ref(store.settings.currency)
const busy = ref(false)
const error = ref('')
const adjusting = ref(false)
const check = ref<StatementCheck | null>(null)
const candidates = ref<Candidate[]>([])
const selected = ref(new Set<string>())
const reprice = ref(new Set<number>())
const missingActions = ref<Record<string, MissingAction>>({})
const showPaid = ref(false)
const summary = ref('')

const transactions = computed<Transaction[]>(() => (map.value ? toTransactions(rows.value, map.value) : []))
const headers = computed(() => {
  const width = Math.max(0, ...rows.value.map((r) => r.length))
  const head = map.value && map.value.headerRow >= 0 ? rows.value[map.value.headerRow] : []
  return Array.from({ length: width }, (_, i) => head[i] || `Column ${i + 1}`)
})
function shortDate(iso: string): string {
  return fromISO(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
function span(from: string, to: string): string {
  const fmt = (d: string) => fromISO(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
  return `${fmt(from)} – ${fmt(to)}`
}
const range = computed(() => {
  const dates = transactions.value.map((t) => t.date).sort()
  return dates.length ? span(dates[0], dates[dates.length - 1]) : ''
})
const months = computed(() => {
  const dates = transactions.value.map((t) => t.date).sort()
  return dates.length ? Math.max(1, Math.round(daysBetween(dates[0], dates[dates.length - 1]) / 30.4)) : 0
})
const chosen = computed(() => candidates.value.filter((c) => selected.value.has(c.key)))
const attention = computed(() => (check.value ? check.value.priceChanges.length + check.value.missing.length : 0) + candidates.value.length)

function asSubscription(c: Candidate): Subscription {
  return { amount_minor: c.amountMinor, currency: c.currency, interval_unit: c.unit, interval_count: c.intervalCount, share_count: 1 } as Subscription
}
const addsPerMonth = computed(() => {
  const items = chosen.value.map((c) => ({ minor: monthlyMinor(asSubscription(c)), currency: c.currency }))
  const converted = sumInPrimary(items)
  if (converted) return `${converted.approx ? '≈ ' : ''}${formatMoney(converted.minor, store.settings.currency)}`
  const byCurrency: Record<string, number> = {}
  for (const i of items) byCurrency[i.currency] = (byCurrency[i.currency] ?? 0) + i.minor
  return Object.entries(byCurrency).map(([c, v]) => formatMoney(v, c)).join(' + ') || formatMoney(0, store.settings.currency)
})

function missingKey(m: Missing): string {
  return `${m.sub.id}:${m.due}`
}
function actionFor(m: Missing): MissingAction {
  return missingActions.value[missingKey(m)] ?? 'leave'
}
function setAction(m: Missing, action: MissingAction): void {
  missingActions.value = { ...missingActions.value, [missingKey(m)]: action }
}
function change(sub: Subscription, minor: number): string {
  const pct = Math.round(((minor - sub.amount_minor) / sub.amount_minor) * 100)
  return `${pct > 0 ? '+' : ''}${pct}%`
}

const plan = computed(() => {
  const c = check.value
  if (!c) return null
  const reprices = c.priceChanges.filter((x) => reprice.value.has(x.sub.id))
  const confirm = [...c.paid, ...c.priceChanges.filter((x) => !reprice.value.has(x.sub.id))]
  const decided = c.missing.filter((m) => actionFor(m) !== 'leave')
  const cancel = [...new Set(decided.filter((m) => actionFor(m) === 'cancelled').map((m) => m.sub.id))]
  return { confirm, reprice: reprices, skip: decided, cancel, add: chosen.value }
})
const planText = computed(() => {
  const p = plan.value
  if (!p) return ''
  const paid = p.confirm.length + p.reprice.length
  const skipped = p.skip.filter((m) => !p.cancel.includes(m.sub.id)).length
  return [
    paid && `${paid} paid`,
    p.reprice.length && `${p.reprice.length} ${p.reprice.length === 1 ? 'price' : 'prices'} updated`,
    skipped && `${skipped} skipped`,
    p.cancel.length && `${p.cancel.length} cancelled`,
    p.add.length && `${p.add.length} added`,
  ].filter(Boolean).join(' · ')
})

async function readRows(file: File): Promise<string[][]> {
  const buffer = await file.arrayBuffer()
  const ext = file.name.split('.').pop()?.toLowerCase()
  if (ext === 'xlsx' || ext === 'xls' || ext === 'xlsm' || ext === 'ods') return invoke<string[][]>('read_spreadsheet', new Uint8Array(buffer))
  if (ext === 'pdf') return pdfRows(buffer)
  return parseCsv(decodeText(buffer))
}

async function choose(e: Event): Promise<void> {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (!file) return
  error.value = ''
  busy.value = true
  try {
    rows.value = await readRows(file)
    map.value = guessColumns(rows.value)
    fileName.value = file.name
    adjusting.value = !transactions.value.length
    if (!transactions.value.length) error.value = "Couldn't find dated charges automatically. Pick the columns above."
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
    if (fileInput.value) fileInput.value.value = ''
  }
}

function runCheck(): void {
  const result = checkStatement(transactions.value, store.subscriptions, currency.value)
  check.value = result
  candidates.value = detectRecurring(result.unmatched, store.subscriptions, currency.value, today()).filter((c) => !c.trackedId)
  selected.value = new Set(candidates.value.filter((c) => c.confidence === 'sure').map((c) => c.key))
  reprice.value = new Set(result.priceChanges.map((c) => c.sub.id))
  missingActions.value = {}
  showPaid.value = !attention.value
  rows.value = []
  step.value = 2
}

function toggle(key: string): void {
  const next = new Set(selected.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  selected.value = next
}

function toggleReprice(id: number): void {
  const next = new Set(reprice.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  reprice.value = next
}

async function apply(): Promise<void> {
  const p = plan.value
  if (!p) return
  busy.value = true
  error.value = ''
  try {
    const text = planText.value
    await applyCheck(p)
    summary.value = text
    check.value = null
    candidates.value = []
    step.value = 3
  } catch (err) {
    error.value = String(err)
  } finally {
    busy.value = false
  }
}

function restart(): void {
  step.value = 1
  fileName.value = ''
  map.value = null
  check.value = null
  candidates.value = []
  summary.value = ''
  error.value = ''
}
</script>

<template>
  <main class="page">
    <div class="head">
      <span class="caption">Step {{ step }} of 3 · {{ ['Choose a statement', 'Review', 'Done'][step - 1] }}</span>
      <h1 v-if="step === 1" class="figure-l">Check a bank statement</h1>
      <h1 v-else-if="step === 2" class="figure-l">{{ attention ? `${attention} ${attention === 1 ? 'thing' : 'things'} to look at` : 'Everything matches' }}</h1>
      <h1 v-else class="figure-l">Statement checked</h1>
      <p v-if="step === 1" class="meta lead">
        Upload last month's statement as CSV, Excel or PDF. Subbrook marks charges as paid, spots price changes, flags subscriptions that weren't charged and finds ones you aren't tracking.
        The file is read on this computer, never uploaded, and isn't kept.
      </p>
      <p v-else-if="step === 2 && check" class="meta lead">
        {{ span(check.from, check.to) }} · {{ check.paid.length }} {{ check.paid.length === 1 ? 'charge' : 'charges' }} as expected{{ months > 1 ? ` · ${months} months` : '' }}
      </p>
      <p v-else-if="step === 3" class="meta lead">{{ summary || 'Nothing changed.' }}</p>
    </div>

    <input ref="fileInput" type="file" class="sr-only" accept=".csv,.txt,.xlsx,.xls,.xlsm,.ods,.pdf" aria-label="Statement file" @change="choose" />

    <section v-if="step === 1" class="stack">
      <div class="file card">
        <span class="file-icon" aria-hidden="true">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6zM14 3v4h4M9 13h6M9 17h6" /></svg>
        </span>
        <div class="grow">
          <strong>{{ fileName || 'No file yet' }}</strong>
          <span class="meta">{{ fileName ? `${transactions.length} charges · ${range}` : 'Export your card or account statement from online banking.' }}</span>
        </div>
        <button class="btn" :disabled="busy" @click="fileInput?.click()">{{ busy ? 'Reading…' : fileName ? 'Change file' : 'Choose file' }}</button>
      </div>

      <template v-if="map && fileName">
        <button class="text-btn" :aria-expanded="adjusting" @click="adjusting = !adjusting">{{ adjusting ? 'Hide columns' : 'Check columns' }}</button>
        <div v-if="adjusting" class="columns">
          <label class="field">Date
            <select v-model.number="map.date" class="input"><option v-for="(h, i) in headers" :key="i" :value="i">{{ h }}</option></select>
          </label>
          <label class="field">Description
            <select v-model.number="map.description" class="input"><option v-for="(h, i) in headers" :key="i" :value="i">{{ h }}</option></select>
          </label>
          <label class="field">Amount
            <select v-model.number="map.amount" class="input"><option :value="-1">—</option><option v-for="(h, i) in headers" :key="i" :value="i">{{ h }}</option></select>
          </label>
          <label class="field">Debit column
            <select v-model.number="map.debit" class="input"><option :value="-1">None</option><option v-for="(h, i) in headers" :key="i" :value="i">{{ h }}</option></select>
          </label>
          <label class="field">Charges are
            <select v-model="map.chargesNegative" class="input"><option :value="false">positive</option><option :value="true">negative</option></select>
          </label>
          <label class="field">Currency
            <select v-model.number="map.currency" class="input"><option :value="-1">All in…</option><option v-for="(h, i) in headers" :key="i" :value="i">{{ h }}</option></select>
          </label>
          <label v-if="map.currency < 0" class="field">Statement currency
            <select v-model="currency" class="input"><option v-for="c in CURRENCIES" :key="c" :value="c">{{ c }}</option></select>
          </label>
        </div>
        <div v-if="transactions.length" class="preview">
          <span class="caption">Preview · first {{ Math.min(5, transactions.length) }} of {{ transactions.length }} charges</span>
          <span class="meta">These are all kinds of charges, not subscriptions. Subbrook picks out the subscriptions in the next step.</span>
          <div v-for="(t, i) in transactions.slice(0, 5)" :key="i" class="line">
            <span class="quiet date">{{ t.date }}</span>
            <span class="grow ellipsis">{{ t.description }}</span>
            <strong>{{ formatMoney(t.amountMinor, t.currency ?? currency) }}</strong>
          </div>
        </div>
      </template>

      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button class="btn btn-primary" :disabled="!transactions.length" @click="runCheck">Check statement</button>
      </div>
    </section>

    <section v-else-if="step === 2 && check" class="stack">
      <div v-if="check.priceChanges.length" class="group">
        <h2 class="caption">Price changed · {{ check.priceChanges.length }}</h2>
        <div v-for="c in check.priceChanges" :key="c.sub.id" class="row" :class="{ off: !reprice.has(c.sub.id) }">
          <button class="box" :aria-pressed="reprice.has(c.sub.id)" :aria-label="`Update ${c.sub.name} price`" @click="toggleReprice(c.sub.id)">{{ reprice.has(c.sub.id) ? '✓' : '' }}</button>
          <ServiceTile :name="c.sub.name" :color="c.sub.category_color" :size="36" />
          <span class="grow">
            <strong>{{ c.sub.name }}</strong>
            <span class="meta ellipsis">Charged {{ shortDate(c.date) }} · {{ c.description }}</span>
          </span>
          <span class="badge badge-rise">{{ change(c.sub, c.amountMinor) }}</span>
          <span class="amount"><span class="quiet strike">{{ formatMoney(c.sub.amount_minor, c.sub.currency) }}</span> <strong>{{ formatMoney(c.amountMinor, c.currency) }}</strong></span>
        </div>
      </div>

      <div v-if="check.missing.length" class="group">
        <h2 class="caption">Not on this statement · {{ check.missing.length }}</h2>
        <div v-for="m in check.missing" :key="missingKey(m)" class="row">
          <ServiceTile :name="m.sub.name" :color="m.sub.category_color" :size="36" />
          <span class="grow">
            <strong>{{ m.sub.name }}</strong>
            <span class="meta ellipsis">Expected {{ shortDate(m.due) }} · {{ formatMoney(m.sub.amount_minor, m.sub.currency) }} · maybe another card</span>
          </span>
          <div class="segmented" role="radiogroup" :aria-label="`${m.sub.name} on ${shortDate(m.due)}`">
            <button v-for="a in (['leave', 'skipped', 'cancelled'] as const)" :key="a" role="radio" :aria-checked="actionFor(m) === a" @click="setAction(m, a)">
              {{ { leave: 'Leave', skipped: 'Skipped', cancelled: 'Cancelled' }[a] }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="candidates.length" class="group">
        <h2 class="caption">Not tracked yet · {{ candidates.length }}</h2>
        <div v-for="c in candidates" :key="c.key" class="row" :class="{ off: !selected.has(c.key) }">
          <button class="box" :aria-pressed="selected.has(c.key)" :aria-label="`${selected.has(c.key) ? 'Exclude' : 'Include'} ${c.name}`" @click="toggle(c.key)">{{ selected.has(c.key) ? '✓' : '' }}</button>
          <ServiceTile :name="c.name" :color="store.categories.find((x) => x.name === c.category)?.color" :size="36" />
          <span class="grow">
            <strong>{{ c.name }}</strong>
            <span class="meta ellipsis">{{ c.raw }} · {{ c.pattern }}</span>
          </span>
          <span class="badge" :class="c.confidence === 'sure' ? 'badge-paid' : 'badge-muted'">{{ c.confidence === 'sure' ? 'Sure' : 'Maybe' }}</span>
          <strong class="amount">{{ formatMoney(c.amountMinor, c.currency) }}</strong>
        </div>
        <p v-if="chosen.length" class="meta note">Adds <strong>{{ addsPerMonth }}</strong> per month to your total</p>
      </div>

      <div v-if="check.paid.length" class="group">
        <div class="group-head">
          <h2 class="caption">Charged as expected · {{ check.paid.length }}</h2>
          <button class="text-btn" :aria-expanded="showPaid" @click="showPaid = !showPaid">{{ showPaid ? 'Hide' : 'Show' }}</button>
        </div>
        <template v-if="showPaid">
          <div v-for="c in check.paid" :key="`${c.sub.id}:${c.due}`" class="row">
            <ServiceTile :name="c.sub.name" :color="c.sub.category_color" :size="36" />
            <span class="grow">
              <strong>{{ c.sub.name }}</strong>
              <span class="meta ellipsis">{{ shortDate(c.date) }} · {{ c.description }}</span>
            </span>
            <span class="badge badge-paid">Paid</span>
            <strong class="amount">{{ formatMoney(c.amountMinor, c.currency) }}</strong>
          </div>
        </template>
      </div>

      <p v-if="!attention && !check.paid.length" class="meta">
        None of your subscriptions show up on this statement, and no repeating charges were found. Check the columns, or try a statement from the card you pay subscriptions with.
      </p>

      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <div class="actions">
        <button class="btn" @click="restart">Start over</button>
        <span v-if="planText" class="meta push">{{ planText }}</span>
        <button class="btn btn-primary" :disabled="!planText || busy" @click="apply">{{ busy ? 'Saving…' : 'Apply' }}</button>
      </div>
    </section>

    <section v-else-if="step === 3" class="stack">
      <p class="meta lead">Payments are in each subscription's history. Statements don't say when a plan renews, so check the dates of anything new once.</p>
      <div class="actions">
        <button class="btn" @click="restart">Check another</button>
        <button class="btn btn-primary" @click="emit('done')">See subscriptions</button>
      </div>
    </section>
  </main>
</template>

<style scoped>
.page { width: 100%; max-width: 920px; margin: 0 auto; padding: 48px 48px 64px; display: flex; flex-direction: column; gap: 28px; }
.head { display: flex; flex-direction: column; gap: 10px; }
.head h1 { margin: 0; }
.lead { margin: 0; max-width: 620px; line-height: 1.55; }
.stack { display: flex; flex-direction: column; gap: 18px; }
.file { display: flex; align-items: center; gap: 14px; padding: 14px 18px; flex-wrap: wrap; }
.file-icon { width: 36px; height: 36px; border-radius: 12px; background: var(--sunken); color: var(--ink-2); display: flex; align-items: center; justify-content: center; }
.grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.text-btn { align-self: flex-start; border: 0; background: transparent; padding: 0; color: var(--brand); font-size: 13px; font-weight: 700; cursor: pointer; }
.columns { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 12px; }
.field { font-size: 12px; font-weight: 700; color: var(--ink-2); }
.preview { display: flex; flex-direction: column; }
.line { display: flex; align-items: center; gap: 14px; padding: 9px 0; border-bottom: 1px solid var(--line); font-size: 13px; }
.line .grow { display: block; }
.date { width: 90px; flex: none; }
.row { display: flex; align-items: center; gap: 14px; padding: 14px 0; border-top: 1px solid var(--line); }
.row.off { opacity: 0.5; }
.box { width: 24px; height: 24px; flex: none; border-radius: 8px; border: 1.5px solid var(--line-strong); background: transparent; color: transparent; font-size: 13px; font-weight: 700; cursor: pointer; padding: 0; }
.box[aria-pressed='true'] { border: 0; background: var(--primary); color: var(--on-primary); }
.amount { min-width: 110px; text-align: right; white-space: nowrap; }
.group { display: flex; flex-direction: column; }
.group > .caption, .group-head { margin: 0; padding-bottom: 8px; }
.group-head { display: flex; align-items: center; justify-content: space-between; }
.group-head .caption { margin: 0; }
.strike { text-decoration: line-through; font-weight: 500; }
.note { margin: 0; padding-top: 10px; }
.actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-top: 8px; }
.actions .btn-primary { margin-left: auto; }
.push { margin-left: auto; }
.push + .btn-primary { margin-left: 0; }
.error { margin: 0; color: var(--rise); font-weight: 600; }
</style>
