<template>
  <section
    class="rounded-xl border border-gray-200 bg-white dark:border-dark-700 dark:bg-dark-900"
    data-testid="account-ops-rules"
  >
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-5 py-4 dark:border-dark-700">
      <div>
        <h3 class="text-sm font-semibold">{{ t('accountOps.accountRules') }}</h3>
        <p class="mt-1 text-xs text-gray-500">{{ t('accountOps.rulesOnceSummary') }}</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <input v-model="search" class="input w-48 text-sm" :placeholder="t('accountOps.search')" :aria-label="t('accountOps.search')" />
        <select v-model="type" class="input w-auto text-sm" :aria-label="t('accountOps.accountType')">
          <option value="all">{{ t('accountOps.allAccounts') }}</option>
          <option value="apikey">API Key</option>
          <option value="oauth">OAuth</option>
        </select>
        <select v-model="state" class="input w-auto text-sm" :aria-label="t('accountOps.ruleState')">
          <option value="all">{{ t('accountOps.allStates') }}</option>
          <option v-for="value in states" :key="value" :value="value">{{ t(`accountOps.ruleStates.${value}`) }}</option>
        </select>
      </div>
    </div>
    <slot name="global-settings" />
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 px-5 py-3 dark:border-dark-700">
      <div class="min-w-0 space-y-1">
        <p class="text-sm font-medium" aria-live="polite">
          {{ t('accountOps.selectedAccounts', { count: selectedRows.length }) }}
          <span v-if="selectedTypes.length" class="ml-2 text-xs text-gray-500">{{ selectedTypes.join(' / ') }}</span>
        </p>
        <p class="text-xs leading-5 text-gray-500">{{ t('accountOps.batchSelectionHint') }}</p>
      </div>
      <div class="flex shrink-0 items-center gap-3">
        <button v-if="selectedRows.length" type="button" class="text-sm text-gray-500 hover:underline" :disabled="busy" @click="clearSelection">{{ t('accountOps.clearSelection') }}</button>
        <button type="button" class="btn btn-secondary text-sm" data-testid="batch-edit-rules" :disabled="selectionUnavailable || !selectedRows.length || !selectedAccounts.length" @click="editBatch">{{ t('accountOps.batchEditRules') }}</button>
      </div>
    </div>
    <div class="overflow-x-auto">
      <table class="w-full min-w-[820px] text-left text-sm">
        <thead class="bg-gray-50 text-xs text-gray-500 dark:bg-dark-800">
          <tr>
            <th class="w-12 py-3 pl-5 pr-2">
              <input type="checkbox" data-testid="select-visible-accounts" :aria-label="t('accountOps.selectVisibleAccounts')" :checked="allVisibleSelected" :indeterminate="selectedRows.length > 0 && !allVisibleSelected" :disabled="selectionUnavailable || !filtered.length" @change="selectVisible(($event.target as HTMLInputElement).checked)" />
            </th>
            <th class="px-3 py-3">{{ t('nav.accounts') }}</th>
            <th class="px-4 py-3">{{ t('accountOps.metric') }}</th>
            <th class="px-4 py-3">{{ t('accountOps.currentValue') }}</th>
            <th class="px-4 py-3">{{ t('accountOps.ruleSummary') }}</th>
            <th class="px-5 py-3 text-right">{{ t('common.actions') }}</th>
          </tr>
        </thead>
        <tbody v-for="[platform, platformRows] in byPlatform" :key="platform">
          <tr>
            <th scope="rowgroup" colspan="6" class="border-y border-gray-200 bg-gray-100 px-5 py-2.5 dark:border-dark-700 dark:bg-dark-800">
              <span class="font-semibold">{{ platformLabel(platform) }}</span>
              <span class="ml-2 text-xs font-normal text-gray-500">{{ t('admin.groups.accountsCount', { count: platformRows.length }) }}</span>
            </th>
          </tr>
          <tr v-for="row in platformRows" :key="row.account.account_id" class="border-t border-gray-100 dark:border-dark-700" :data-testid="`rule-row-${row.account.account_id}`">
            <td class="py-4 pl-5 pr-2">
              <input type="checkbox" :data-testid="`select-account-${row.account.account_id}`" :aria-label="t('accountOps.selectAccount', { name: row.account.account_name })" :checked="selectedIds.has(row.account.account_id)" :disabled="selectionUnavailable" @change="selectAccount(row.account.account_id, ($event.target as HTMLInputElement).checked)" />
            </td>
            <td class="px-3 py-4">
              <p class="font-medium text-gray-900 dark:text-gray-100">{{ row.account.account_name }}</p>
              <p class="mt-1 text-xs text-gray-500">#{{ row.account.account_id }} · {{ row.account.type === 'apikey' ? 'API Key' : 'OAuth' }}</p>
            </td>
            <td class="px-4 py-4 text-xs text-gray-500">
              <span v-if="row.account.type === 'apikey'" class="block">{{ t('accountOps.balanceMetric') }}</span>
              <span v-if="row.account.type === 'oauth'" class="mt-1 block">{{ t('accountOps.quotaMetric') }}</span>
              <span v-if="row.quotaWindow" class="mt-1 block">{{ row.quotaWindow }}</span>
            </td>
            <td class="px-4 py-4">
              <p v-if="row.balanceValue" class="font-mono text-xs">{{ row.balanceValue }}</p>
              <p v-if="row.quotaValue" class="mt-1 font-mono text-xs">{{ row.quotaValue }}</p>
              <span class="mt-1 inline-block text-xs" :class="row.state === 'warning' ? 'text-amber-700 dark:text-amber-400' : row.state === 'normal' ? 'text-emerald-700 dark:text-emerald-400' : 'text-gray-500'">{{ t(`accountOps.ruleStates.${row.state}`) }}</span>
            </td>
            <td class="px-4 py-4">
              <template v-if="row.balanceRule || row.quotaRule">
                <p v-if="row.balanceRule" class="text-xs">≤ {{ row.balanceRule.threshold.toFixed(2) }} {{ row.balanceRule.unit }}</p>
                <p v-if="row.quotaRule" class="mt-1 text-xs">≥ {{ row.quotaRule.threshold_percent }}%</p>
                <p class="mt-1 text-xs text-gray-500">{{ policy(row) }}</p>
              </template>
              <span v-else class="text-xs text-gray-400">{{ t('accountOps.ruleStates.unconfigured') }}</span>
            </td>
            <td class="px-5 py-4">
              <div class="flex items-center justify-end gap-4">
                <label v-if="row.balanceRule || row.quotaRule" class="flex items-center gap-1.5 text-xs text-gray-500">
                  <input type="checkbox" :checked="row.balanceRule?.enabled ?? row.quotaRule?.enabled" :disabled="busy" :aria-label="`${row.account.account_name} ${t('accountOps.ruleEnabled')}`" @change="emit('toggle', row.account, ($event.target as HTMLInputElement).checked)" />
                  {{ t('accountOps.channelEnabled') }}
                </label>
                <button type="button" class="text-sm text-primary-600 hover:underline" :data-testid="`edit-rule-${row.account.account_id}`" :disabled="selectionUnavailable" @click="emit('edit', row.account)">{{ t('common.edit') }}</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="loading" role="status" class="p-8 text-center text-sm text-gray-500">{{ t('common.loading') }}</p>
    <p v-else-if="!filtered.length && !error" class="p-8 text-center text-sm text-gray-500">{{ t('accountOps.noThresholdAccounts') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AccountOpsConfig, AccountOpsThresholdAccount } from '@/api/admin/accountOps'
import { platformLabel } from '@/utils/platformColors'

interface AccountRow {
  account: AccountOpsThresholdAccount
  balanceRule?: NonNullable<AccountOpsConfig['balance_thresholds']>[number]
  quotaRule?: NonNullable<AccountOpsConfig['quota_thresholds']>[number]
  balanceValue: string
  quotaValue: string
  quotaWindow: string
  state: string
}

const props = defineProps<{ accounts: AccountOpsThresholdAccount[]; config: AccountOpsConfig; loading: boolean; ready: boolean; error: string; busy?: boolean }>()
const emit = defineEmits<{ (event: 'batch-edit', accounts: AccountOpsThresholdAccount[]): void; (event: 'edit', account: AccountOpsThresholdAccount): void; (event: 'toggle', account: AccountOpsThresholdAccount, enabled: boolean): void }>()
const { t } = useI18n()
const search = ref(''), type = ref('all'), state = ref('all'), selectedIds = ref(new Set<number>())
const states = ['warning', 'normal', 'unknown', 'unconfigured', 'disabled']
function metricState(account: AccountOpsThresholdAccount, rule: AccountRow['balanceRule'] | AccountRow['quotaRule'] | undefined): string {
  if (!rule) return 'unconfigured'
  if (!rule.enabled) return 'disabled'
  if ('unit' in rule) {
    if (account.balance_status !== 'ok' || account.balance == null || rule.unit !== account.unit) return 'unknown'
    return account.balance <= rule.threshold ? 'warning' : 'normal'
  }
  const selected = rule.window || 'any'
  const windows = account.usage_windows.filter(item => selected === 'any' || selected === '' || selected === item.window)
  const valid = windows.filter(item => item.status === 'ok' && item.used_percent != null && Number.isFinite(item.used_percent))
  if (!windows.length || valid.length !== windows.length) return 'unknown'
  return valid.some(item => item.used_percent! >= rule.threshold_percent) ? 'warning' : 'normal'
}
function metricValue(account: AccountOpsThresholdAccount, rule: AccountRow['balanceRule'] | AccountRow['quotaRule'] | undefined): string {
  if (!rule) return ''
  if ('unit' in rule) return account.balance_status === 'ok' && account.balance != null ? `${account.balance.toFixed(2)} ${account.unit}` : t(`accountOps.observations.${account.balance_status}`)
  const selected = rule.window || 'any'
  const current = account.usage_windows.find(item => (selected === 'any' || selected === '' || selected === item.window) && item.status === 'ok' && item.used_percent != null)
  return current ? `${current.used_percent!.toFixed(1)}%` : t('accountOps.observations.unknown')
}
const rows = computed<AccountRow[]>(() => props.accounts.map(account => {
  const balanceRule = account.type === 'apikey' ? props.config.balance_thresholds?.find(rule => rule.account_id === account.account_id) : undefined
  const quotaRule = account.type === 'oauth' ? props.config.quota_thresholds?.find(rule => rule.account_id === account.account_id) : undefined
  const rule = balanceRule ?? quotaRule
  return { account, balanceRule, quotaRule, balanceValue: balanceRule ? metricValue(account, balanceRule) : '', quotaValue: quotaRule ? metricValue(account, quotaRule) : '', quotaWindow: quotaRule?.window && quotaRule.window !== 'any' ? quotaRule.window : '', state: metricState(account, rule) }
}))
const filtered = computed(() => {
  const needle = search.value.trim().toLowerCase()
  return rows.value.filter(row => (type.value === 'all' || row.account.type === type.value)
    && (state.value === 'all' || row.state === state.value)
    && (!needle || `${row.account.account_name} ${row.account.account_id} ${row.account.platform} ${platformLabel(row.account.platform)}`.toLowerCase().includes(needle)))
})
const byPlatform = computed(() => {
  const groups = new Map<string, AccountRow[]>()
  for (const row of filtered.value) {
    const platform = row.account.platform
    const group = groups.get(platform)
    if (group) group.push(row)
    else groups.set(platform, [row])
  }
  return [...groups].sort(([a], [b]) => platformLabel(a).localeCompare(platformLabel(b)))
})
const selectionUnavailable = computed(() => props.busy || props.loading || !props.ready || !!props.error)
const selectedRows = computed(() => filtered.value.filter(row => selectedIds.value.has(row.account.account_id)))
const selectedAccounts = computed(() => selectedRows.value.map(row => row.account))
const selectedTypes = computed(() => [...(selectedAccounts.value.some(account => account.type === 'apikey') ? ['API Key'] : []), ...(selectedAccounts.value.some(account => account.type === 'oauth') ? ['OAuth'] : [])])
const allVisibleSelected = computed(() => filtered.value.length > 0 && filtered.value.every(row => selectedIds.value.has(row.account.account_id)))
const policy = (row: AccountRow) => {
  const rules = [row.balanceRule, row.quotaRule].filter(Boolean)
  const alert = rules.some(rule => rule?.notify_alert ?? true), recovery = rules.some(rule => rule?.notify_recovery ?? true)
  return t(alert ? (recovery ? 'accountOps.policyBoth' : 'accountOps.policyAlert') : (recovery ? 'accountOps.policyRecovery' : 'accountOps.policyRecord'))
}
function clearSelection() { selectedIds.value = new Set() }
watch([type, state], clearSelection, { flush: 'sync' })
watch(filtered, visible => { const visibleIDs = new Set(visible.map(row => row.account.account_id)); selectedIds.value = new Set([...selectedIds.value].filter(id => visibleIDs.has(id))) }, { flush: 'sync' })
function selectAccount(id: number, checked: boolean) { if (selectionUnavailable.value) return; const next = new Set(selectedIds.value); if (checked) next.add(id); else next.delete(id); selectedIds.value = next }
function selectVisible(checked: boolean) { if (selectionUnavailable.value) return; selectedIds.value = new Set(checked ? filtered.value.map(row => row.account.account_id) : []) }
function editBatch() { if (!selectionUnavailable.value && selectedAccounts.value.length) emit('batch-edit', selectedAccounts.value) }
defineExpose({ clearSelection })
</script>
