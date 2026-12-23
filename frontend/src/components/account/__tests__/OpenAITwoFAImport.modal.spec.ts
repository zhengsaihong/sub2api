import { defineComponent, nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createAccountMock,
  getOpenAITwoFAImportConfigMock,
  startOpenAITwoFAImportMock,
  getOpenAITwoFAImportStatusMock,
} = vi.hoisted(() => ({
  createAccountMock: vi.fn(),
  getOpenAITwoFAImportConfigMock: vi.fn().mockResolvedValue({ enabled: true }),
  startOpenAITwoFAImportMock: vi.fn().mockResolvedValue({ id: 'batch-1' }),
  getOpenAITwoFAImportStatusMock: vi.fn().mockResolvedValue({
    id: 'batch-1',
    status: 'running',
    tasks: [],
    created_at: '',
  }),
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({ showError: vi.fn(), showSuccess: vi.fn(), showWarning: vi.fn() }),
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isSimpleMode: true }),
}))

vi.mock('@/api/admin', () => ({
  adminAPI: {
    accounts: {
      create: createAccountMock,
      probeUpstreamBilling: vi.fn().mockResolvedValue({}),
      previewUpstreamGroup: vi.fn().mockResolvedValue({}),
      syncUpstreamModels: vi.fn().mockResolvedValue({ models: [], metadata: {} }),
      checkMixedChannelRisk: vi.fn().mockResolvedValue({ has_risk: false }),
      importCodexSession: vi.fn().mockResolvedValue({}),
      createOpenAICodexPAT: vi.fn().mockResolvedValue({}),
    },
    antigravity: {
      refreshAntigravityToken: vi.fn().mockResolvedValue({ access_token: 'tok' }),
    },
    settings: {
      getWebSearchEmulationConfig: vi.fn().mockResolvedValue({ enabled: false, providers: [] }),
      getSettings: vi.fn().mockResolvedValue({}),
    },
    tlsFingerprintProfiles: {
      list: vi.fn().mockResolvedValue([]),
    },
  },
}))

vi.mock('@/api/admin/accounts', () => ({
  getAntigravityDefaultModelMapping: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/api/admin/openaiTwoFAImport', async () => {
  const actual = await vi.importActual<typeof import('@/api/admin/openaiTwoFAImport')>(
    '@/api/admin/openaiTwoFAImport'
  )
  return {
    ...actual,
    getOpenAITwoFAImportConfig: getOpenAITwoFAImportConfigMock,
    startOpenAITwoFAImport: startOpenAITwoFAImportMock,
    getOpenAITwoFAImportStatus: getOpenAITwoFAImportStatusMock,
  }
})

vi.mock('vue-i18n', async () => {
  const actual = await vi.importActual<typeof import('vue-i18n')>('vue-i18n')
  return {
    ...actual,
    useI18n: () => ({ t: (key: string) => key }),
  }
})

import CreateAccountModal from '../CreateAccountModal.vue'

const BaseDialogStub = defineComponent({
  name: 'BaseDialog',
  props: { show: { type: Boolean, default: false } },
  template: '<div v-if="show"><slot /><slot name="footer" /></div>',
})

const OAuthAuthorizationFlowStub = defineComponent({
  name: 'OAuthAuthorizationFlow',
  props: ['addMethod', 'authUrl', 'sessionId', 'loading', 'error', 'showHelp',
    'showProxyWarning', 'allowMultiple', 'showCookieOption', 'showRefreshTokenOption',
    'showMobileRefreshTokenOption', 'showSessionTokenOption', 'showAccessTokenOption',
    'showCodexSessionImportOption', 'showAgentIdentityOption', 'showCodexPatOption',
    'showSsoOption', 'showEmailPasswordOption', 'showManualOption', 'initialInputMethod',
    'platform', 'showProjectId'],
  data: () => ({ inputMethod: 'manual' }),
  emits: ['generate-url', 'cookie-auth', 'validate-refresh-token', 'validate-mobile-refresh-token',
    'validate-session-token', 'import-codex-session', 'import-codex-pat', 'import-sso', 'authorize-password'],
  template: '<div data-testid="oauth-flow">OAuthFlow</div>',
})

function mountModal() {
  return mount(CreateAccountModal, {
    props: { show: true, proxies: [], groups: [] },
    global: {
      stubs: {
        BaseDialog: BaseDialogStub,
        CredentialEncryptionSetup: defineComponent({
          name: 'CredentialEncryptionSetup',
          emits: ['ready'],
          mounted() { this.$emit('ready', true) },
          template: '<div data-testid="credential-encryption-setup" />',
        }),
        OAuthAuthorizationFlow: OAuthAuthorizationFlowStub,
        ConfirmDialog: true,
        Select: true,
        Icon: true,
        PlatformIcon: true,
        ProxySelector: true,
        ProxyAdBanner: true,
        GroupSelector: defineComponent({
          name: 'GroupSelector',
          props: ['modelValue', 'groups', 'platform', 'mixedScheduling'],
          emits: ['update:modelValue'],
          template: '<div data-testid="group-selector"></div>',
        }),
        ModelWhitelistSelector: defineComponent({
          name: 'ModelWhitelistSelector',
          props: ['modelValue', 'platform', 'syncCredentials'],
          emits: ['update:modelValue', 'upstream-synced'],
          template: '<div data-testid="model-whitelist"></div>',
        }),
        QuotaLimitCard: true,
        HelpTooltip: true,
        CnBaseUrlPresets: true,
        UpstreamGroupSyncButton: true,
      },
    },
  })
}

async function clickByText(wrapper: ReturnType<typeof mountModal>, text: string) {
  const btn = wrapper.findAll('button').find(b => b.text().includes(text))
  if (!btn) throw new Error(`Button with text "${text}" not found. Buttons: ${wrapper.findAll('button').map(b => JSON.stringify(b.text())).join(', ')}`)
  await btn.trigger('click')
  await nextTick()
}

describe('OpenAI 2FA import – step 2 rendering', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    createAccountMock.mockResolvedValue({ id: 1, platform: 'openai', type: 'oauth' })
    getOpenAITwoFAImportConfigMock.mockResolvedValue({ enabled: true })
    startOpenAITwoFAImportMock.mockResolvedValue({ id: 'batch-1' })
    getOpenAITwoFAImportStatusMock.mockResolvedValue({
      id: 'batch-1',
      status: 'running',
      tasks: [],
      created_at: '',
    })
  })
  afterEach(() => vi.useRealTimers())

  it('allows 2FA without an account name and keeps the result visible', async () => {
    const wrapper = mountModal()

    // Select OpenAI platform
    await clickByText(wrapper, 'OpenAI')
    await flushPromises()

    // Should show 2FA login card; click it
    await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
    await flushPromises()

    expect(wrapper.find('[data-tour="account-form-name"]').exists()).toBe(false)

    // Submit step 1 → advances to step 2
    await wrapper.get('form#create-account-form').trigger('submit.prevent')
    await nextTick()
    await flushPromises()

    // Step 2 content should be present
    expect(wrapper.find('[id="two-fa-credentials"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="two-fa-start"]').exists()).toBe(true)

    await wrapper.get('#two-fa-credentials').setValue(
      'test-only@example.invalid----test-password----TESTSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(1)
    expect(startOpenAITwoFAImportMock.mock.calls[0][0]).not.toHaveProperty('name')

    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce({
      id: 'batch-1',
      status: 'finished',
      created_at: '',
      tasks: [{ index: 0, email: 'test-only@example.invalid', status: 'done' }],
    })
    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()

    expect(wrapper.emitted('created')).toHaveLength(1)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.done')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.importAnother')
    expect(wrapper.find('[id="two-fa-credentials"]').exists()).toBe(false)
  })

  it('keeps failed records in memory and retries only incomplete entries', async () => {
    const wrapper = mountModal()
    await clickByText(wrapper, 'OpenAI')
    await flushPromises()
    await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
    await wrapper.get('form#create-account-form').trigger('submit.prevent')
    await flushPromises()

    const failedLine = 'failed@example.invalid----failed-password----FAILEDSECRET'
    const doneLine = 'done@example.invalid----done-password----DONESECRET'
    await wrapper.get('#two-fa-credentials').setValue(`${failedLine}\n${doneLine}`)
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce({
      id: 'batch-1',
      status: 'finished',
      created_at: '',
      tasks: [
        { index: 0, email: 'failed@example.invalid', status: 'failed', message: 'login_failed' },
        { index: 1, email: 'done@example.invalid', status: 'done' },
      ],
    })
    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()

    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.find('[data-testid="two-fa-retry"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.retry')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.failed')

    startOpenAITwoFAImportMock.mockClear()
    await wrapper.get('[data-testid="two-fa-retry"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(1)
    expect(startOpenAITwoFAImportMock.mock.calls[0][0].content).toBe(failedLine)
  })

  it('accepts an optional email code URL and explains phone verification failures', async () => {
    startOpenAITwoFAImportMock.mockClear()
    const wrapper = mountModal()
    await clickByText(wrapper, 'OpenAI')
    await flushPromises()
    await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
    await wrapper.get('form#create-account-form').trigger('submit.prevent')
    await flushPromises()

    const line = 'mail@example.invalid----mail-password----MAILSECRET----https://mail.example.invalid/getcode?id=mail%40example.invalid'
    await wrapper.get('#two-fa-credentials').setValue(line)
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(1)
    expect(startOpenAITwoFAImportMock.mock.calls[0][0].content).toBe(line)

    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce({
      id: 'batch-1',
      status: 'finished',
      created_at: '',
      tasks: [{
        index: 0,
        email: 'mail@example.invalid',
        status: 'failed',
        message: 'phone_verification_required',
      }],
    })
    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()

    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.messages.phoneVerificationRequired')
  })

  it('shows safe diagnostics when remote OAuth authorization is incomplete', async () => {
    startOpenAITwoFAImportMock.mockClear()
    const wrapper = mountModal()
    await clickByText(wrapper, 'OpenAI')
    await flushPromises()
    await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
    await wrapper.get('form#create-account-form').trigger('submit.prevent')
    await flushPromises()

    await wrapper.get('#two-fa-credentials').setValue(
      'oauth@example.invalid----oauth-password----OAUTHSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce({
      id: 'batch-1',
      status: 'finished',
      created_at: '',
      tasks: [{
        index: 0,
        email: 'oauth@example.invalid',
        status: 'failed',
        message: 'oauth_authorization_incomplete oauth_step=callback oauth_reason=callback_code_missing provider_status=502',
      }],
    })
    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()

    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.messages.oauthAuthorizationIncomplete')
    expect(wrapper.text()).toContain('oauth_step=callback oauth_reason=callback_code_missing provider_status=502')
  })

  it('rejects a non-HTTPS email code URL before starting', async () => {
    startOpenAITwoFAImportMock.mockClear()
    const wrapper = mountModal()
    await clickByText(wrapper, 'OpenAI')
    await flushPromises()
    await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
    await wrapper.get('form#create-account-form').trigger('submit.prevent')
    await flushPromises()

    await wrapper.get('#two-fa-credentials').setValue(
      'mail@example.invalid----mail-password----MAILSECRET----http://mail.example.invalid/getcode'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('email code URL must use HTTPS')
  })

  it('moves back to the regular OAuth form when OAuth is selected', async () => {
    const wrapper = mountModal()

    await clickByText(wrapper, 'OpenAI')
    await flushPromises()
    await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
    await clickByText(wrapper, 'admin.accounts.types.chatgptOauth')
    await wrapper.get('[data-tour="account-form-name"]').setValue('Test OAuth account')
    await wrapper.get('form#create-account-form').trigger('submit.prevent')
    await flushPromises()

    expect(wrapper.find('[id="two-fa-credentials"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="oauth-flow"]').exists()).toBe(true)
  })
})
