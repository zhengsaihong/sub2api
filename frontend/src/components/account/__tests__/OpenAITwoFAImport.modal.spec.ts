import { defineComponent, nextTick } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createAccountMock,
  startOpenAITwoFAImportMock,
  getOpenAITwoFAImportStatusMock,
  deleteOpenAITwoFAImportMock
} = vi.hoisted(() => ({
  createAccountMock: vi.fn(),
  startOpenAITwoFAImportMock: vi.fn(),
  getOpenAITwoFAImportStatusMock: vi.fn(),
  deleteOpenAITwoFAImportMock: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({ showError: vi.fn(), showSuccess: vi.fn(), showWarning: vi.fn() })
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ isSimpleMode: true })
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
      createOpenAICodexPAT: vi.fn().mockResolvedValue({})
    },
    antigravity: {
      refreshAntigravityToken: vi.fn().mockResolvedValue({ access_token: 'tok' })
    },
    settings: {
      getWebSearchEmulationConfig: vi.fn().mockResolvedValue({ enabled: false, providers: [] }),
      getSettings: vi.fn().mockResolvedValue({})
    },
    tlsFingerprintProfiles: {
      list: vi.fn().mockResolvedValue([])
    }
  }
}))

vi.mock('@/api/admin/accounts', () => ({
  getAntigravityDefaultModelMapping: vi.fn().mockResolvedValue([])
}))

vi.mock('@/api/admin/openaiRelogin', async () => {
  const actual = await vi.importActual<typeof import('@/api/admin/openaiRelogin')>(
    '@/api/admin/openaiRelogin'
  )
  return {
    ...actual,
    startOpenAITwoFAImport: startOpenAITwoFAImportMock,
    getOpenAITwoFAImportStatus: getOpenAITwoFAImportStatusMock,
    deleteOpenAITwoFAImport: deleteOpenAITwoFAImportMock
  }
})

vi.mock('vue-i18n', async () => {
  const actual = await vi.importActual<typeof import('vue-i18n')>('vue-i18n')
  return {
    ...actual,
    useI18n: () => ({ t: (key: string) => key })
  }
})

import CreateAccountModal from '../CreateAccountModal.vue'

const BaseDialogStub = defineComponent({
  name: 'BaseDialog',
  props: { show: { type: Boolean, default: false } },
  template: '<div v-if="show"><slot /><slot name="footer" /></div>'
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
  template: '<div data-testid="oauth-flow">OAuthFlow</div>'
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
          template: '<div data-testid="credential-encryption-setup" />'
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
          template: '<div data-testid="group-selector"></div>'
        }),
        ModelWhitelistSelector: defineComponent({
          name: 'ModelWhitelistSelector',
          props: ['modelValue', 'platform', 'syncCredentials'],
          emits: ['update:modelValue', 'upstream-synced'],
          template: '<div data-testid="model-whitelist"></div>'
        }),
        QuotaLimitCard: true,
        HelpTooltip: true,
        CnBaseUrlPresets: true,
        UpstreamGroupSyncButton: true
      }
    }
  })
}

async function clickByText(wrapper: ReturnType<typeof mountModal>, text: string) {
  const btn = wrapper.findAll('button').find(button => button.text().includes(text))
  if (!btn) {
    throw new Error(`Button with text "${text}" not found. Buttons: ${wrapper.findAll('button').map(button => JSON.stringify(button.text())).join(', ')}`)
  }
  await btn.trigger('click')
  await nextTick()
}

async function openTwoFA(wrapper: ReturnType<typeof mountModal>) {
  await clickByText(wrapper, 'OpenAI')
  await flushPromises()
  await clickByText(wrapper, 'admin.accounts.types.twoFaLogin')
  await wrapper.get('form#create-account-form').trigger('submit.prevent')
  await flushPromises()
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job-1',
    email: 'test-only@example.invalid',
    status: 'succeeded',
    stage: '',
    action: 'created',
    created_at: '',
    ...overrides
  }
}

describe('OpenAI 2FA per-account import', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    createAccountMock.mockResolvedValue({ id: 1, platform: 'openai', type: 'oauth' })
    startOpenAITwoFAImportMock.mockReset()
    getOpenAITwoFAImportStatusMock.mockReset()
    deleteOpenAITwoFAImportMock.mockReset()
    deleteOpenAITwoFAImportMock.mockResolvedValue(undefined)
    startOpenAITwoFAImportMock.mockImplementation(async (payload: { email: string }) =>
      job({ id: `job-${payload.email}`, email: payload.email, status: 'running', stage: 'logging_in', action: '' })
    )
    getOpenAITwoFAImportStatusMock.mockResolvedValue(job())
  })
  afterEach(() => vi.useRealTimers())

  it('imports without an account name, keeps the result visible and closes on Back', async () => {
    let polls = 0
    getOpenAITwoFAImportStatusMock.mockImplementation(async () => {
      polls += 1
      return polls === 1
        ? job({ status: 'running', stage: 'logging_in', action: '' })
        : job({ status: 'succeeded', action: 'created', account_id: 42 })
    })
    const wrapper = mountModal()
    await openTwoFA(wrapper)

    expect(wrapper.find('[data-tour="account-form-name"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="two-fa-start"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.settings')
    await wrapper.get('#two-fa-credentials').setValue(
      'test-only@example.invalid----test-password----TESTSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(1)
    expect(startOpenAITwoFAImportMock.mock.calls[0][0]).toMatchObject({
      email: 'test-only@example.invalid',
      password: 'test-password',
      mfa_secret: 'TESTSECRET',
      credential_target: 'operations'
    })
    expect(startOpenAITwoFAImportMock.mock.calls[0][0]).not.toHaveProperty('name')

    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()

    expect(wrapper.emitted('created')).toHaveLength(1)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.done')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.importAnother')
    expect(deleteOpenAITwoFAImportMock).toHaveBeenCalledWith('job-test-only@example.invalid')

    await clickByText(wrapper, 'common.back')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('keeps failed accounts and retries only those accounts', async () => {
    const failed = 'failed@example.invalid'
    const done = 'done@example.invalid'
    startOpenAITwoFAImportMock.mockImplementation(async (payload: { email: string }) =>
      job({ id: `job-${payload.email}`, email: payload.email, status: 'running', stage: 'logging_in', action: '' })
    )
    getOpenAITwoFAImportStatusMock.mockImplementation(async (id: string) =>
      id === `job-${failed}`
        ? job({ id, email: failed, status: 'failed', stage: 'logging_in', action: '', message: 'invalid_credentials' })
        : job({ id, email: done, status: 'succeeded', action: 'created', account_id: 7 })
    )
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    const failedLine = `${failed}----failed-password----FAILEDSECRET`
    const doneLine = `${done}----done-password----DONESECRET`
    await wrapper.get('#two-fa-credentials').setValue(`${failedLine}\n${doneLine}`)
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(2)
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.find('[data-testid="two-fa-retry"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.failed')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.done')

    startOpenAITwoFAImportMock.mockClear()
    await wrapper.get('[data-testid="two-fa-retry"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(1)
    expect(startOpenAITwoFAImportMock.mock.calls[0][0].email).toBe(failed)
  })

  it('sends the optional email code URL and explains phone verification', async () => {
    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce(job({
      status: 'failed',
      stage: 'logging_in',
      action: '',
      message: 'phone_verification_required'
    }))
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    const line = 'mail@example.invalid----mail-password----MAILSECRET----https://mail.example.invalid/getcode?id=mail%40example.invalid'
    await wrapper.get('#two-fa-credentials').setValue(line)
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).toHaveBeenCalledTimes(1)
    expect(startOpenAITwoFAImportMock.mock.calls[0][0].email_code_url)
      .toBe('https://mail.example.invalid/getcode?id=mail%40example.invalid')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.messages.phoneVerificationRequired')
  })

  it('turns an idle login response into a clear timeout failure', async () => {
    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce(job({
      status: 'failed',
      stage: 'logging_in',
      action: '',
      message: 'login_response_timeout'
    }))
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    await wrapper.get('#two-fa-credentials').setValue(
      'timeout@example.invalid----timeout-password----TIMEOUTSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.messages.loginTimeout')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.failed')
  })

  it('clears an expired server job instead of leaving it stuck in progress', async () => {
    getOpenAITwoFAImportStatusMock.mockRejectedValueOnce({ response: { status: 404 } })
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    await wrapper.get('#two-fa-credentials').setValue(
      'expired@example.invalid----expired-password----EXPIREDSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.messages.loginJobExpired')
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.failed')
    expect(wrapper.find('[data-testid="two-fa-retry"]').exists()).toBe(true)
  })

  it('shows the Session Studio queue position instead of an unexplained spinner', async () => {
    let polls = 0
    getOpenAITwoFAImportStatusMock.mockImplementation(async () => {
      polls += 1
      return polls === 1
        ? job({
            status: 'running',
            stage: 'queued',
            action: '',
            queue_position: 32,
            waiting_seconds: 17
          })
        : job({ status: 'succeeded', action: 'created', account_id: 42 })
    })
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    await wrapper.get('#two-fa-credentials').setValue(
      'queued@example.invalid----queued-password----QUEUEDSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.queued')

    await vi.advanceTimersByTimeAsync(1500)
    await flushPromises()
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.done')
  })

  it('shows safe diagnostics when remote OAuth authorization is incomplete', async () => {
    getOpenAITwoFAImportStatusMock.mockResolvedValueOnce(job({
      status: 'failed',
      stage: 'logging_in',
      action: '',
      message: 'oauth_authorization_incomplete oauth_step=callback oauth_reason=callback_code_missing provider_status=502'
    }))
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    await wrapper.get('#two-fa-credentials').setValue(
      'oauth@example.invalid----oauth-password----OAUTHSECRET'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.messages.oauthAuthorizationIncomplete')
    expect(wrapper.text()).toContain('oauth_step=callback oauth_reason=callback_code_missing provider_status=502')
  })

  it('rejects a non-HTTPS email code URL before starting', async () => {
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    await wrapper.get('#two-fa-credentials').setValue(
      'mail@example.invalid----mail-password----MAILSECRET----http://mail.example.invalid/getcode'
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(startOpenAITwoFAImportMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('email code URL must use HTTPS')
  })

  it('starts at most three independent account jobs at once', async () => {
    const starters: Array<{ email: string; resolve: (value: ReturnType<typeof job>) => void }> = []
    startOpenAITwoFAImportMock.mockImplementation((payload: { email: string }) =>
      new Promise(resolve => starters.push({ email: payload.email, resolve }))
    )
    getOpenAITwoFAImportStatusMock.mockImplementation(async (id: string) =>
      job({ id, status: 'succeeded', action: 'created', account_id: 1 })
    )
    const wrapper = mountModal()
    await openTwoFA(wrapper)
    await wrapper.get('#two-fa-credentials').setValue(
      ['a', 'b', 'c', 'd'].map(name => `${name}@example.invalid----pw----SECRET`).join('\n')
    )
    await wrapper.get('[data-testid="two-fa-start"]').trigger('click')
    await flushPromises()

    expect(starters).toHaveLength(3)
    starters[0].resolve(job({
      id: `job-${starters[0].email}`,
      email: starters[0].email,
      status: 'succeeded',
      action: 'created',
      account_id: 1
    }))
    await flushPromises()
    expect(starters).toHaveLength(4)
    for (const starter of starters.slice(1)) {
      starter.resolve(job({
        id: `job-${starter.email}`,
        email: starter.email,
        status: 'succeeded',
        action: 'created',
        account_id: 1
      }))
    }
    await flushPromises()
    expect(wrapper.text()).toContain('admin.accounts.twoFaImport.states.done')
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
