<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { emitTo } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { openUrl } from '@tauri-apps/plugin-opener'
import ServiceTile from './components/ServiceTile.vue'
import { load, quickAdd, remove, store } from './lib/store'
import { useMonth } from './lib/month'
import { nextOnDay, parseQuickAdd } from './lib/quickadd'
import { applyTheme } from './lib/theme'
import { daysBetween, fromISO, nextChargeOnOrAfter, relativeDay, today } from './lib/dates'
import { formatMoney, shareMinor, splitDecimals } from './lib/money'
import type { Subscription } from './lib/types'

const t = today()
const now = fromISO(t)
const { totals } = useMonth(ref(now.getFullYear()), ref(now.getMonth()))

const currency = computed(() => (totals.value.converted ? store.settings.currency : Object.keys(totals.value.all)[0] ?? store.settings.currency))
const allMinor = computed(() => totals.value.converted?.all.minor ?? totals.value.all[currency.value] ?? 0)
const paidMinor = computed(() => totals.value.converted?.paid.minor ?? totals.value.paid[currency.value] ?? 0)
const left = computed(() => splitDecimals(formatMoney(allMinor.value - paidMinor.value, currency.value)))
const monthName = now.toLocaleDateString(undefined, { month: 'long' })
const todayLabel = now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })

const active = computed(() => store.subscriptions.filter((s) => s.status === 'active'))
const trial = computed(() =>
  active.value.filter((s) => s.trial_ends && s.trial_ends >= t).sort((a, b) => a.trial_ends!.localeCompare(b.trial_ends!))[0] ?? null)
const upcoming = computed(() =>
  active.value
    .map((sub) => ({ sub, date: nextChargeOnOrAfter(sub, t) }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.sub.name.localeCompare(b.sub.name)))

const text = ref('')
const inputEl = ref<HTMLInputElement | null>(null)
const saving = ref(false)
const error = ref('')
const added = ref<{ id: number; name: string } | null>(null)
let addedTimer = 0

const parsed = computed(() => parseQuickAdd(text.value))
const parsedColor = computed(() => store.categories.find((c) => c.name === parsed.value.service?.category)?.color ?? null)
const duplicate = computed(() => {
  const name = parsed.value.name.toLocaleLowerCase()
  return !!name && active.value.some((s) => s.name.toLocaleLowerCase() === name)
})
const preview = computed(() => {
  const q = parsed.value
  if (!q.amountMinor) return 'Add a price — e.g. 229 or $9.99'
  const due = q.day ? nextOnDay(q.day, t) : t
  const every = q.count === 1 ? q.unit : `${q.count} ${q.unit}s`
  const date = fromISO(due).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  const next = due === t ? 'due today' : daysBetween(t, due) < 15 ? `next ${date} (${relativeDay(due, t)})` : `next ${date}`
  return `${formatMoney(q.amountMinor, q.currency ?? store.settings.currency)} / ${every} · ${next}`
})

function cycle(s: Subscription): string {
  return s.interval_count === 1 ? s.interval_unit : `${s.interval_count} ${s.interval_unit}s`
}
function when(date: string): string {
  const full = fromISO(date).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
  return daysBetween(t, date) < 15 ? `${full} · ${relativeDay(date, t)}` : full
}

function changed(): void {
  emitTo('main', 'subscriptions-changed')
}

async function submit(): Promise<void> {
  const q = parsed.value
  const amountMinor = q.amountMinor
  if (!q.name || !amountMinor || saving.value) return
  saving.value = true
  error.value = ''
  try {
    const id = await quickAdd({ ...q, amountMinor })
    text.value = ''
    added.value = { id, name: q.name }
    window.clearTimeout(addedTimer)
    addedTimer = window.setTimeout(() => { added.value = null }, 6000)
    changed()
  } catch (e) {
    error.value = String(e)
  } finally {
    saving.value = false
  }
}

async function undo(): Promise<void> {
  const a = added.value
  if (!a) return
  added.value = null
  await remove(a.id)
  changed()
}

function open(subscriptionId?: number): void {
  invoke('open_main', { subscriptionId: subscriptionId ?? null })
}
function quit(): void {
  invoke('quit')
}

async function onFocus(): Promise<void> {
  if (today() !== t) { location.reload(); return }
  applyTheme()
  await nextTick()
  inputEl.value?.focus()
  load()
}
function onKey(e: KeyboardEvent): void {
  if (e.key !== 'Escape') return
  if (text.value) text.value = ''
  else getCurrentWindow().hide()
}

onMounted(() => {
  load()
  window.addEventListener('focus', onFocus)
  window.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  window.removeEventListener('focus', onFocus)
  window.removeEventListener('keydown', onKey)
  window.clearTimeout(addedTimer)
})
</script>

<template>
  <div class="tray">
    <header class="top">
      <div class="caption-row"><span class="caption">Left in {{ monthName }}</span><span class="caption">{{ todayLabel }}</span></div>
      <div class="figure">{{ left[0] }}<span class="quiet">{{ left[1] }}</span></div>
      <div class="bar" role="img" :aria-label="`${formatMoney(paidMinor, currency)} paid this month`">
        <div class="paid" :style="{ flexGrow: Math.max(paidMinor, 0) }" />
        <div class="rest" :style="{ flexGrow: Math.max(allMinor - paidMinor, allMinor ? 0 : 1) }" />
      </div>
    </header>

    <form class="quick" @submit.prevent="submit">
      <input
        ref="inputEl" v-model="text" class="input" placeholder="Add — Netflix 229 15"
        aria-label="Quick add: name, price, payment day" aria-describedby="quick-status"
        autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" :disabled="saving"
      />
      <div v-if="parsed.name" class="preview">
        <ServiceTile :name="parsed.name" :color="parsedColor" :size="28" />
        <span class="grow">
          <strong>{{ parsed.name }}</strong>
          <span class="meta" :class="{ hint: !parsed.amountMinor }">{{ preview }}</span>
        </span>
        <kbd v-if="parsed.amountMinor" class="key" aria-hidden="true">↵</kbd>
      </div>
      <p id="quick-status" class="status meta" role="status">
        <template v-if="error"><span class="warn">{{ error }}</span></template>
        <template v-else-if="parsed.amountMinor && duplicate"><span class="warn">Already tracking {{ parsed.name }}. Enter adds another.</span></template>
        <template v-else-if="added">Added {{ added.name }} · <button type="button" class="link" @click="undo">Undo</button></template>
        <template v-else-if="!text">Name, price, payment day. Edit details in Subbrook.</template>
      </p>
    </form>

    <section v-if="trial" class="trial" aria-label="Trial ending">
      <ServiceTile :name="trial.name" :color="trial.category_color" :size="34" trial />
      <div class="grow">
        <strong>{{ trial.name }} trial ends {{ relativeDay(trial.trial_ends!, t) }}</strong>
        <span class="meta">Then {{ formatMoney(shareMinor(trial), trial.currency) }}/{{ cycle(trial) }}</span>
      </div>
      <a v-if="trial.cancel_url" :href="trial.cancel_url" @click.prevent="openUrl(trial.cancel_url)">Cancel</a>
    </section>

    <h2 class="caption heading-pad">Subscriptions<span v-if="upcoming.length"> · {{ upcoming.length }}</span></h2>
    <div class="list">
      <button v-for="n in upcoming" :key="n.sub.id" class="row" :class="{ fresh: added?.id === n.sub.id }" @click="open(n.sub.id)">
        <ServiceTile :name="n.sub.name" :color="n.sub.category_color" :size="34" />
        <span class="grow">
          <strong>{{ n.sub.name }}</strong>
          <span class="meta">{{ when(n.date) }}{{ n.sub.share_count > 1 ? ' · your share' : '' }}</span>
        </span>
        <span class="price">
          <strong>{{ formatMoney(shareMinor(n.sub), n.sub.currency) }}</strong>
          <span class="meta">/{{ cycle(n.sub) }}</span>
        </span>
      </button>
      <p v-if="store.ready && !upcoming.length" class="meta empty">Nothing tracked yet. Type a subscription above and press Enter.</p>
    </div>

    <footer class="foot">
      <button class="link" @click="open()">Open Subbrook</button>
      <button class="link quiet push" @click="quit">Quit</button>
    </footer>
  </div>
</template>

<style scoped>
.tray { height: 100vh; display: flex; flex-direction: column; overflow: hidden; background: var(--paper); }
.top { padding: 22px 22px 16px; display: flex; flex-direction: column; gap: 8px; }
.caption-row { display: flex; justify-content: space-between; }
.figure { font-size: 40px; line-height: 1; font-weight: 300; letter-spacing: -0.04em; }
.bar { display: flex; gap: 3px; height: 6px; margin-top: 6px; }
.bar .paid { background: var(--mint); border-radius: 3px; }
.bar .rest { border: 1.5px solid var(--line-strong); border-radius: 3px; }
.quick { margin: 0 14px; display: flex; flex-direction: column; gap: 8px; }
.quick .input { width: 100%; box-sizing: border-box; font-size: 14px; }
.quick .input:focus { outline: 2px solid var(--leaf); outline-offset: -1px; }
.preview { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: var(--radius-sm); background: var(--surface); box-shadow: var(--shadow-card); font-size: 13px; }
.key { font: inherit; font-size: 12px; font-weight: 700; color: var(--ink-3); border: 1px solid var(--line-strong); border-radius: 6px; padding: 1px 6px; }
.status { margin: 0; min-height: 16px; padding: 0 4px; }
.preview .meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hint { color: var(--ink-3); }
.warn { color: var(--rise); font-weight: 600; }
.trial { margin: 12px 14px 0; padding: 14px; border-radius: var(--radius-md); background: var(--trial-soft); display: flex; align-items: center; gap: 12px; }
.trial strong { font-size: 13px; }
.trial a { font-size: 12px; font-weight: 700; color: var(--trial); }
.grow { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.grow strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { font-size: 12px; }
.heading-pad { margin: 0; padding: 16px 22px 6px; }
.list { flex: 1; overflow: auto; padding: 0 8px; }
.row { all: unset; box-sizing: border-box; width: 100%; display: flex; align-items: center; gap: 12px; padding: 9px 14px; border-radius: var(--radius-sm); cursor: pointer; font-size: 13px; transition: background 0.6s; }
.row:hover, .row:focus-visible { background: var(--sunken); }
.row.fresh { background: var(--mint-soft); }
.price { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; white-space: nowrap; }
.empty { padding: 9px 14px; margin: 0; }
.foot { padding: 12px 20px 14px; border-top: 1px solid var(--line); display: flex; align-items: center; }
.link { border: 0; background: transparent; padding: 0; font-size: 12px; font-weight: 700; color: var(--brand); cursor: pointer; }
.link.quiet { color: var(--ink-3); }
.push { margin-left: auto; }
</style>
