import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import RuleList from '../AccountOpsRuleList.vue'
import type { AccountOpsConfig, AccountOpsThresholdAccount } from '@/api/admin/accountOps'

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key: string, values?: Record<string, unknown>) => values ? `${key}:${JSON.stringify(values)}` : key }) }))

const config: AccountOpsConfig = {
  enabled: false, recipient: '', balance_low: true, weekly_quota: true, cooldown_minutes: 60,
  balance_thresholds: [{ account_id: 1, enabled: true, threshold: 5, unit: 'USD' }],
  quota_thresholds: [{ account_id: 2, enabled: true, threshold_percent: 80, window: 'weekly' }]
}
const accounts: AccountOpsThresholdAccount[] = [
  { account_id: 1, account_name: 'Alpha key', platform: 'openai', type: 'apikey', balance: 3, unit: 'USD', balance_status: 'ok', received_at: null, usage_windows: [] },
  { account_id: 2, account_name: 'Beta oauth', platform: 'openai', type: 'oauth', balance: null, unit: 'USD', balance_status: 'unsupported', received_at: null, usage_windows: [{ window: 'weekly', label: 'Weekly', used_percent: 50, status: 'ok' }] },
  { account_id: 3, account_name: 'Gamma key', platform: 'openai', type: 'apikey', balance: 10, unit: 'USD', balance_status: 'ok', received_at: null, usage_windows: [] }
]
function create() {
  return mount(RuleList, { props: { accounts, config, loading: false, ready: true, error: '', busy: false } })
}

describe('individual account rule selection', () => {
  it('groups interleaved accounts by platform and counts only matching rows', async () => {
    const wrapper = create()
    await wrapper.setProps({ accounts: [accounts[0], { ...accounts[1], platform: 'grok' }, accounts[2]] })
    const sections = wrapper.findAll('tbody')
    expect(sections.map(section => section.get('th').text())).toEqual([
      'Grokadmin.groups.accountsCount:{"count":1}', 'OpenAIadmin.groups.accountsCount:{"count":2}'
    ])
    expect(sections[1].findAll('[data-testid^="rule-row-"]').map(row => row.attributes('data-testid'))).toEqual(['rule-row-1', 'rule-row-3'])
    await wrapper.get('input[aria-label="accountOps.search"]').setValue('Gamma')
    expect(wrapper.findAll('tbody')).toHaveLength(1)
    expect(wrapper.get('tbody th').text()).toContain('{"count":1}')
    wrapper.unmount()
  })

  it('selects only the explicitly checked accounts for bulk editing', async () => {
    const wrapper = create()
    expect(wrapper.get('[data-testid="select-visible-accounts"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-testid="select-visible-accounts"]').setValue(true)
    await wrapper.get('[data-testid="batch-edit-rules"]').trigger('click')
    expect(wrapper.emitted('batch-edit')).toEqual([[accounts]])
    await wrapper.get('[data-testid="select-account-1"]').setValue(false)
    await wrapper.get('[data-testid="batch-edit-rules"]').trigger('click')
    expect(wrapper.emitted('batch-edit')?.[1]).toEqual([[accounts[1], accounts[2]]])
    wrapper.unmount()
  })

  it('filters by account and prunes selection after filtering', async () => {
    const wrapper = create()
    await wrapper.get('[data-testid="select-account-1"]').setValue(true)
    await wrapper.get('input[aria-label="accountOps.search"]').setValue('Gamma')
    expect((wrapper.get('[data-testid="select-account-3"]').element as HTMLInputElement).checked).toBe(false)
    await wrapper.get('[data-testid="select-account-3"]').setValue(true)
    await wrapper.get('[data-testid="batch-edit-rules"]').trigger('click')
    expect(wrapper.emitted('batch-edit')?.[0]).toEqual([[accounts[2]]])
    wrapper.unmount()
  })

  it('edits one account directly and disables editing while saving', async () => {
    const wrapper = create()
    await wrapper.get('[data-testid="edit-rule-2"]').trigger('click')
    expect(wrapper.emitted('edit')).toEqual([[accounts[1]]])
    await wrapper.setProps({ busy: true })
    expect(wrapper.get('[data-testid="edit-rule-2"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-testid="select-account-3"]').attributes('disabled')).toBeDefined()
    wrapper.unmount()
  })

  it('shows independent statuses for accounts with the same old group', () => {
    const wrapper = mount(RuleList, { props: { accounts: accounts.map(a => ({ ...a, group_id: 'manual-old', group_name: 'Old group', group_mode: 'manual' as const })), config, loading: false, ready: true, error: '' } })
    expect(wrapper.findAll('[data-testid^="rule-row-"]')).toHaveLength(3)
    expect(wrapper.get('[data-testid="rule-row-1"]').text()).toContain('accountOps.ruleStates.warning')
    expect(wrapper.get('[data-testid="rule-row-2"]').text()).toContain('accountOps.ruleStates.normal')
    expect(wrapper.get('[data-testid="rule-row-3"]').text()).toContain('accountOps.ruleStates.unconfigured')
    expect(wrapper.text()).not.toContain('Old group')
    wrapper.unmount()
  })
})

describe('saved threshold currency', () => {
  it('shows the saved rule unit separately from a changed sample unit', () => {
    const account = { ...accounts[0], balance: 36, unit: 'CNY' }
    const wrapper = mount(RuleList, { props: { accounts: [account], config, loading: false, ready: true, error: '' } })
    expect(wrapper.text()).toContain('36.00 CNY')
    expect(wrapper.text()).toContain('≤ 5.00 USD')
    expect(wrapper.text()).toContain('accountOps.ruleStates.unknown')
    wrapper.unmount()
  })
})
