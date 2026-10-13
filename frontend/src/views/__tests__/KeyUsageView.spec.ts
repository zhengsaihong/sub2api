import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'

import KeyUsageView from '../KeyUsageView.vue'

const { showInfo, showSuccess, showError, fetchPublicSettings } = vi.hoisted(() => ({
  showInfo: vi.fn(),
  showSuccess: vi.fn(),
  showError: vi.fn(),
  fetchPublicSettings: vi.fn(),
}))

const messages: Record<string, string> = {
  'keyUsage.title': 'API Key Usage',
  'keyUsage.subtitle': 'Usage status',
  'keyUsage.placeholder': 'sk-test',
  'keyUsage.query': 'Query',
  'keyUsage.querying': 'Querying...',
  'keyUsage.privacyNote': 'Privacy note',
  'keyUsage.dateRange': 'Date Range:',
  'keyUsage.dateRangeToday': 'Today',
  'keyUsage.dateRange7d': '7 Days',
  'keyUsage.dateRange30d': '30 Days',
  'keyUsage.dateRange90d': '90 Days',
  'keyUsage.dateRangeCustom': 'Custom',
  'keyUsage.apply': 'Apply',
  'keyUsage.used': 'Used',
  'keyUsage.detailInfo': 'Detail Information',
  'keyUsage.tokenStats': 'Token Statistics',
  'keyUsage.dailyDetail': 'Daily Detail',
  'keyUsage.date': 'Date',
  'keyUsage.requests': 'Requests',
  'keyUsage.inputTokens': 'Input Tokens',
  'keyUsage.outputTokens': 'Output Tokens',
  'keyUsage.cacheReadTokens': 'Cache Read',
  'keyUsage.cacheWriteTokens': 'Cache Write',
  'keyUsage.cost': 'Cost',
  'keyUsage.quotaMode': 'Key Quota Mode',
  'keyUsage.walletBalance': 'Wallet Balance',
  'keyUsage.totalQuota': 'Total Quota',
  'keyUsage.limit5h': '5-Hour Limit',
  'keyUsage.limitDaily': 'Daily Limit',
  'keyUsage.limit7d': '7-Day Limit',
  'keyUsage.limitWeekly': 'Weekly Limit',
  'keyUsage.limitMonthly': 'Monthly Limit',
  'keyUsage.remainingQuota': 'Remaining Quota',
  'keyUsage.usedQuota': 'Used Quota',
  'keyUsage.subscriptionType': 'Subscription Type',
  'keyUsage.billingType': 'Billing Type',
  'keyUsage.accountPool': 'Account Pool',
  'keyUsage.poolAccount': 'Account',
  'keyUsage.poolResetCount': 'Reset remaining {count}',
  'keyUsage.poolNoData': 'No usage data',
  'keyUsage.poolEmpty': 'No accounts in this group',
  'keyUsage.poolFailed': 'Account pool unavailable',
  'usage.resetPending': 'Awaiting refresh',
  'keyUsage.groupQuota': 'Group Account Quota',
  'keyUsage.groupQuota5h': '5-Hour Remaining',
  'keyUsage.groupQuota7d': '7-Day Remaining',
  'keyUsage.todayRequests': 'Today Requests',
  'keyUsage.todayInputTokens': 'Today Input',
  'keyUsage.todayOutputTokens': 'Today Output',
  'keyUsage.todayTokens': 'Today Tokens',
  'keyUsage.todayCacheCreation': 'Today Cache Creation',
  'keyUsage.todayCacheRead': 'Today Cache Read',
  'keyUsage.todayCost': 'Today Cost',
  'keyUsage.rpmTpm': 'RPM / TPM',
  'keyUsage.totalRequests': 'Total Requests',
  'keyUsage.totalInputTokens': 'Total Input',
  'keyUsage.totalOutputTokens': 'Total Output',
  'keyUsage.totalTokensLabel': 'Total Tokens',
  'keyUsage.totalCacheCreation': 'Total Cache Creation',
  'keyUsage.totalCacheRead': 'Total Cache Read',
  'keyUsage.totalCost': 'Total Cost',
  'keyUsage.avgDuration': 'Avg Duration',
  'keyUsage.querySuccess': 'Query successful',
  'keyUsage.queryFailed': 'Query failed',
  'keyUsage.queryFailedRetry': 'Query failed, please try again later',
  'home.viewDocs': 'Docs',
  'home.switchToLight': 'Light',
  'home.switchToDark': 'Dark',
  'home.footer.allRightsReserved': 'All rights reserved.',
}

vi.mock('vue-i18n', async () => {
  const actual = await vi.importActual<typeof import('vue-i18n')>('vue-i18n')
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, params?: Record<string, unknown>) => Object.entries(params ?? {}).reduce((value, [name, replacement]) => value.replace(`{${name}}`, String(replacement)), messages[key] ?? key),
      locale: { value: 'en' },
    }),
  }
})

const appStoreState = vi.hoisted(() => ({
  cachedPublicSettings: null as Record<string, unknown> | null,
}))

vi.mock('@/stores', () => ({
  useAppStore: () => ({
    get cachedPublicSettings() {
      return appStoreState.cachedPublicSettings
    },
    siteName: 'Sub2API',
    siteLogo: '',
    docUrl: '',
    publicSettingsLoaded: true,
    fetchPublicSettings,
    showInfo,
    showSuccess,
    showError,
  }),
}))

describe('KeyUsageView daily detail', () => {
  beforeEach(() => {
    showInfo.mockReset()
    showSuccess.mockReset()
    showError.mockReset()
    fetchPublicSettings.mockReset()
    localStorage.clear()

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 0))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        mode: 'quota_limited',
        isValid: true,
        status: 'active',
        quota: {
          limit: 10,
          used: 1,
          remaining: 9,
          unit: 'USD',
        },
        usage: {
          today: {
            requests: 1,
            input_tokens: 10,
            output_tokens: 20,
            cache_creation_tokens: 0,
            cache_read_tokens: 0,
            total_tokens: 30,
            actual_cost: 0.01,
          },
          total: {
            requests: 12,
            input_tokens: 100,
            output_tokens: 200,
            cache_creation_tokens: 10,
            cache_read_tokens: 30,
            total_tokens: 340,
            actual_cost: 0.12,
          },
          rpm: 0,
          tpm: 0,
        },
        daily_usage: [
          {
            date: '2026-05-19',
            requests: 12,
            input_tokens: 100,
            output_tokens: 200,
            cache_read_tokens: 30,
            cache_write_tokens: 10,
            total_tokens: 340,
            cost: 0.15,
            actual_cost: 0.12,
          },
        ],
      }),
    }))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('renders daily usage detail rows after a successful query', async () => {
    const wrapper = mount(KeyUsageView, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' },
          LocaleSwitcher: true,
          Icon: true,
        },
      },
    })

    await wrapper.find('input').setValue('sk-test-key')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    await nextTick()

    const fetchMock = vi.mocked(fetch)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/v1/usage?'),
      expect.objectContaining({
        headers: { Authorization: 'Bearer sk-test-key' },
      })
    )
    expect(String(fetchMock.mock.calls[0][0])).toContain('days=30')

    const text = wrapper.text()
    expect(text).toContain('Daily Detail')
    expect(text).toContain('Date')
    expect(text).toContain('Cache Read')
    expect(text).toContain('Cache Write')
    expect(text).toContain('2026-05-19')
    expect(text).toContain('12')
    expect(text).toContain('100')
    expect(text).toContain('200')
    expect(text).toContain('30')
    expect(text).toContain('10')
    expect(text).toContain('$0.12')

    wrapper.unmount()
  })

  it('renders the authenticated group quota summary', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockReset()
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          mode: 'quota_limited', isValid: true, status: 'active',
          quota: { limit: 100, used: 28, remaining: 72, unit: 'USD' },
          rate_limits: [
            { window: '5h', used: 32, limit: 100, reset_at: null },
            { window: '7d', used: 46, limit: 100, reset_at: null },
          ],
          usage: { today: {}, total: {}, rpm: 0, tpm: 0 }, daily_usage: [],
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ accounts: [], remaining_5h_percent: 62.5, remaining_7d_percent: 74.6 }),
      } as Response)

    const wrapper = mount(KeyUsageView, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' },
          LocaleSwitcher: true,
          Icon: true,
        },
      },
    })

    await wrapper.find('input').setValue('sk-test-key')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    await nextTick()

    expect(wrapper.text()).toContain('Group Account Quota')
    expect(wrapper.text()).toContain('63%')
    expect(wrapper.text()).toContain('75%')
    expect(wrapper.text()).not.toContain('$72.00')
    expect(wrapper.text()).not.toContain('$32.00 / $100.00')
    expect(wrapper.text()).not.toContain('$46.00 / $100.00')
    expect(wrapper.find('[data-testid="group-quota-5h-bar"] > div').attributes('style')).toContain('width: 62.5%')
    expect(wrapper.find('[data-testid="group-quota-7d-bar"] > div').attributes('style')).toContain('width: 74.6%')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[1][0])).toContain('/v1/sub2api/quota')

    wrapper.unmount()
  })

  it('shows each account usage and its independent reset countdown, including unknown and stale windows', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-10T12:00:00Z'))
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ mode: 'quota_limited', isValid: true, status: 'active' }),
    } as Response).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        accounts: [
          { id: 11, email: 'account11@example.com', status: 'available', reset_count: 2, five_hour: { utilization: 10, resets_at: '2026-10-10T14:08:00Z' }, seven_day: { utilization: 18, resets_at: '2026-10-17T04:00:00Z' } },
          { id: 12, email: 'account12@example.com', status: 'unavailable', five_hour: null, seven_day: null },
          { id: 13, email: 'account13@example.com', status: 'available', five_hour: { utilization: 90, resets_at: '2026-10-10T11:59:00Z' }, seven_day: null },
        ],
      }),
    } as Response)
    const wrapper = mount(KeyUsageView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, LocaleSwitcher: true, Icon: true } } })
    await wrapper.find('input').setValue('sk-test-key')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    const rows = wrapper.findAll('[data-testid="pool-account"]')
    expect(rows).toHaveLength(3)
    expect(rows[0].text()).toContain('account11@example.com')
    expect(rows[0].text()).toContain('Reset remaining 2')
    expect(rows[0].text()).not.toContain('#11')
    expect(rows[0].text()).toContain('10%')
    expect(rows[0].text()).toContain('18%')
    expect(rows[0].text()).toContain('2h 8m')
    expect(rows[0].text()).toContain('6d 16h')
    expect(rows[0].html()).toContain('width: 10%')
    expect(rows[0].html()).toContain('width: 18%')
    expect(rows[1].text()).toContain('No usage data')
    expect(rows[1].text()).not.toContain('Reset remaining')
    expect(rows[1].text()).not.toContain('0%')
    expect(rows[2].text()).toContain('Awaiting refresh')
    await vi.advanceTimersByTimeAsync(60000)
    expect(rows[0].text()).toContain('2h 7m')
    wrapper.unmount()
  })

  it('paginates account pools larger than one page', async () => {
    const accounts = Array.from({ length: 11 }, (_, index) => ({
      id: index + 1,
      email: `account${index + 1}@example.com`,
      status: 'available',
      five_hour: null,
      seven_day: null,
    }))
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ mode: 'quota_limited', isValid: true, status: 'active' }),
    } as Response).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ accounts }),
    } as Response)

    const wrapper = mount(KeyUsageView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, LocaleSwitcher: true, Icon: true } } })
    await wrapper.find('input').setValue('sk-test-key')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()

    expect(wrapper.findAll('[data-testid="pool-account"]')).toHaveLength(10)
    expect(wrapper.text()).toContain('pagination.showing')
    await wrapper.find('button[aria-label="pagination.next"]').trigger('click')
    expect(wrapper.findAll('[data-testid="pool-account"]')).toHaveLength(1)
    expect(wrapper.text()).toContain('account11@example.com')
    expect(wrapper.text()).not.toContain('account1@example.com')

    wrapper.unmount()
  })

  it.each([
    [{ ok: true, json: async () => ({ accounts: [] }) }, 'No accounts in this group'],
    [{ ok: false, status: 503 }, 'Account pool unavailable'],
  ])('clears the previous key account pool on a new query', async (poolResponse, message) => {
    const usage = { ok: true, json: async () => ({ mode: 'quota_limited', isValid: true, status: 'active' }) } as Response
    vi.mocked(fetch).mockReset()
    vi.mocked(fetch)
      .mockResolvedValueOnce(usage)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: [{ id: 99, email: 'account99@example.com', status: 'available', five_hour: null, seven_day: null }] }) } as Response)
      .mockResolvedValueOnce(usage)
      .mockResolvedValueOnce(poolResponse as Response)
    const wrapper = mount(KeyUsageView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, LocaleSwitcher: true, Icon: true } } })
    await wrapper.find('input').setValue('sk-first-group')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    expect(wrapper.findAll('[data-testid="pool-account"]')).toHaveLength(1)
    await wrapper.find('input').setValue('sk-second-group')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    expect(wrapper.findAll('[data-testid="pool-account"]')).toHaveLength(0)
    expect(wrapper.text()).not.toContain('account99@example.com')
    expect(wrapper.text()).toContain(message)
    wrapper.unmount()
  })

  it('queries the current local calendar date near midnight', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 6, 13, 0, 30))

    const wrapper = mount(KeyUsageView, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' },
          LocaleSwitcher: true,
          Icon: true,
        },
      },
    })

    await wrapper.find('input').setValue('sk-test-key')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()

    const requestUrl = String(vi.mocked(fetch).mock.calls[0][0])
    expect(requestUrl).toContain('start_date=2026-07-13')
    expect(requestUrl).toContain('end_date=2026-07-13')

    wrapper.unmount()
  })
})

describe('KeyUsageView subscription feature flag', () => {
  beforeEach(() => {
    localStorage.clear()
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => window.setTimeout(() => cb(0), 0))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        mode: 'wallet',
        isValid: true,
        status: 'active',
        balance: 5.5,
        usage: {
          today: { requests: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 0, actual_cost: 0 },
          total: { requests: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 0, actual_cost: 0 },
          rpm: 0,
          tpm: 0,
        },
        daily_usage: [],
      }),
    }))
  })

  afterEach(() => {
    appStoreState.cachedPublicSettings = null
    vi.unstubAllGlobals()
  })

  async function mountAndQuery() {
    const wrapper = mount(KeyUsageView, {
      global: {
        stubs: {
          RouterLink: { template: '<a><slot /></a>' },
          LocaleSwitcher: true,
          Icon: true,
        },
      },
    })
    await wrapper.find('input').setValue('sk-test-key')
    await wrapper.find('input').trigger('keydown.enter')
    await flushPromises()
    await nextTick()
    return wrapper
  }

  it('does not render wallet balance details while subscriptions are enabled', async () => {
    const wrapper = await mountAndQuery()

    expect(wrapper.text()).not.toContain('Wallet Balance')
    wrapper.unmount()
  })

  it('does not render wallet balance details when subscriptions are disabled', async () => {
    appStoreState.cachedPublicSettings = { subscription_enabled: false }
    const wrapper = await mountAndQuery()

    expect(wrapper.text()).not.toContain('Wallet Balance')
    wrapper.unmount()
  })
})
