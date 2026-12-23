<template>
  <div class="space-y-4">
    <CredentialEncryptionSetup @ready="encryptionReady = $event" />
    <p class="input-hint">
      {{ t('admin.accounts.twoFaImport.hint') }}
    </p>

    <!-- Endpoint not configured warning -->
    <div
      v-if="endpointMissing"
      class="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800/40 dark:bg-amber-900/20 dark:text-amber-200"
    >
      {{ t('admin.accounts.twoFaImport.endpointNotConfigured') }}
    </div>

    <!-- Credential textarea -->
    <template v-if="!rows.length">
      <label for="two-fa-credentials" class="input-label">
        {{ t('admin.accounts.twoFaImport.title') }}
      </label>
      <textarea
        id="two-fa-credentials"
        v-model="raw"
        class="input font-mono"
        rows="6"
        autocomplete="off"
        autocapitalize="off"
        :spellcheck="false"
        :disabled="busy"
        :placeholder="t('admin.accounts.twoFaImport.placeholder')"
      />
    </template>

    <!-- Per-entry validation preview (before start) -->
    <ul v-if="preview.length && !rows.length" class="space-y-1 text-sm text-gray-600 dark:text-gray-400">
      <li v-for="(item, i) in preview" :key="i">{{ i + 1 }}. {{ item.email }}</li>
    </ul>

    <!-- Parse error -->
    <p v-if="parseError" role="alert" class="text-sm text-red-600 dark:text-red-400">
      {{ parseError }}
    </p>

    <!-- Status list (while running or finished) -->
    <ul v-if="rows.length" class="space-y-2" aria-live="polite">
      <li
        v-for="row in rows"
        :key="row.email"
        class="flex items-start justify-between gap-4 text-sm"
      >
        <div class="min-w-0">
          <span class="block truncate text-gray-800 dark:text-gray-200">{{ row.index + 1 }}. {{ row.email }}</span>
          <small
            v-if="row.message"
            class="mt-1 block text-xs leading-5 text-red-600 dark:text-red-400"
          >
            {{ statusMessage(row.message) }}
          </small>
        </div>
        <span class="shrink-0" :class="statusClass(row.status)">
          {{ t(`admin.accounts.twoFaImport.states.${row.status}`) }}
        </span>
      </li>
    </ul>

    <!-- Action buttons -->
    <div class="flex gap-3">
      <button
        v-if="!busy && !rows.length"
        type="button"
        class="btn btn-primary"
        :disabled="endpointMissing || !encryptionReady || raw.trim() === ''"
        data-testid="two-fa-start"
        @click="run"
      >
        {{ t('admin.accounts.twoFaImport.start') }}
      </button>
      <button
        v-if="!busy && hasRetryable && batchStatus === 'finished'"
        type="button"
        class="btn btn-primary"
        data-testid="two-fa-retry"
        :disabled="endpointMissing || !encryptionReady"
        @click="retryFailed"
      >
        {{ t('admin.accounts.twoFaImport.retry') }}
      </button>
      <button v-if="busy" type="button" class="btn btn-secondary" @click="stopPolling">
        {{ t('admin.accounts.twoFaImport.stop') }}
      </button>
      <button
        v-if="!busy && batchStatus === 'running' && batchId"
        type="button"
        class="btn btn-secondary"
        @click="resumePolling"
      >
        {{ t('admin.accounts.twoFaImport.resume') }}
      </button>
      <button
        v-if="!busy && batchStatus === 'finished' && rows.length"
        type="button"
        class="btn btn-secondary"
        @click="reset"
      >
        {{ t('admin.accounts.twoFaImport.importAnother') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import CredentialEncryptionSetup from './CredentialEncryptionSetup.vue'
import {
  getOpenAITwoFAImportConfig,
  getOpenAITwoFAImportStatus,
  parseOpenAITwoFAText,
  startOpenAITwoFAImport,
  type OpenAITwoFABatchSnapshot,
  type OpenAITwoFATaskSnapshot,
  type OpenAITwoFATaskStatus,
  type OpenAITwoFAImportStartRequest,
} from '@/api/admin/openaiTwoFAImport'

type Row = OpenAITwoFATaskSnapshot

const props = defineProps<{
  config: Omit<OpenAITwoFAImportStartRequest, 'content'>
}>()

const emit = defineEmits<{
  busy: [value: boolean]
  completed: [snapshot: OpenAITwoFABatchSnapshot]
}>()

const { t } = useI18n()

const raw = ref('')
const rows = ref<Row[]>([])
const submittedRaw = ref('')
const parseError = ref('')
const busy = ref(false)
const batchId = ref<string | null>(null)
const batchStatus = ref<'running' | 'finished' | null>(null)
const endpointMissing = ref(false)
const encryptionReady = ref(false)
let pollTimer: ReturnType<typeof setTimeout> | null = null
let disposed = false

onMounted(async () => {
  try {
    const cfg = await getOpenAITwoFAImportConfig()
    endpointMissing.value = !cfg.enabled
  } catch {
    endpointMissing.value = true
  }
})

const preview = computed(() => {
  if (!raw.value.trim()) return []
  try {
    return parseOpenAITwoFAText(raw.value)
  } catch {
    return []
  }
})

watch(raw, () => { parseError.value = '' })

const hasRetryable = computed(() =>
  rows.value.some(r => r.status === 'failed' || r.status === 'import_failed')
)

function statusClass(status: OpenAITwoFATaskStatus) {
  return {
    'text-gray-400 dark:text-gray-500': status === 'waiting',
    'text-blue-600 dark:text-blue-400': status === 'logging_in' || status === 'importing',
    'text-green-600 dark:text-green-400': status === 'done',
    'text-amber-600 dark:text-amber-400': status === 'skipped',
    'text-red-600 dark:text-red-400': status === 'failed' || status === 'import_failed',
  }
}

const statusMessageKeys: Record<string, string> = {
  email_verification_required: 'admin.accounts.twoFaImport.messages.emailVerificationRequired',
  email_code_request_failed: 'admin.accounts.twoFaImport.messages.emailCodeRequestFailed',
  email_code_timeout: 'admin.accounts.twoFaImport.messages.emailCodeTimeout',
  email_code_rejected: 'admin.accounts.twoFaImport.messages.emailCodeRejected',
  phone_verification_required: 'admin.accounts.twoFaImport.messages.phoneVerificationRequired',
  unsupported_verification_required: 'admin.accounts.twoFaImport.messages.unsupportedVerificationRequired',
  human_verification_required: 'admin.accounts.twoFaImport.messages.humanVerificationRequired',
  local_login_runtime_unavailable: 'admin.accounts.twoFaImport.messages.localLoginRuntimeUnavailable',
  local_login_timeout: 'admin.accounts.twoFaImport.messages.localLoginTimeout',
  local_login_credentials_incomplete: 'admin.accounts.twoFaImport.messages.localLoginCredentialsIncomplete',
  local_login_security_verification_required: 'admin.accounts.twoFaImport.messages.localLoginSecurityVerificationRequired',
  local_login_email_verification_required: 'admin.accounts.twoFaImport.messages.localLoginEmailVerificationRequired',
  local_login_password_rejected: 'admin.accounts.twoFaImport.messages.localLoginPasswordRejected',
  local_login_totp_rejected: 'admin.accounts.twoFaImport.messages.localLoginTotpRejected',
  local_login_phone_verification_required: 'admin.accounts.twoFaImport.messages.localLoginPhoneVerificationRequired',
  local_login_failed: 'admin.accounts.twoFaImport.messages.localLoginFailed',
  local_login_no_result: 'admin.accounts.twoFaImport.messages.localLoginFailed',
  local_login_invalid_request: 'admin.accounts.twoFaImport.messages.localLoginFailed',
}

const statusMessagePrefixKeys: Array<[string, string]> = [
  ['challenge_not_found', 'admin.accounts.twoFaImport.messages.challengeNotFound'],
  ['oauth_authorization_incomplete', 'admin.accounts.twoFaImport.messages.oauthAuthorizationIncomplete'],
  ['oauth_login_required', 'admin.accounts.twoFaImport.messages.oauthLoginRequired'],
]

function statusMessage(message: string) {
  const normalized = message.trim().toLowerCase()
  const exactKey = statusMessageKeys[normalized]
  if (exactKey) return t(exactKey)
  for (const [prefix, key] of statusMessagePrefixKeys) {
    if (!normalized.startsWith(prefix)) continue
    const rest = normalized.slice(prefix.length)
    if (rest && !/^[\s:]/.test(rest)) continue
    const details = rest.replace(/^[\s:]+/, '')
    const translated = t(key)
    return details ? `${translated} (${details})` : translated
  }
  return message
}

async function run() {
  if (busy.value || endpointMissing.value || !encryptionReady.value) return
  parseError.value = ''
  let parsed: Array<{ email: string }>
  try {
    parsed = parseOpenAITwoFAText(raw.value)
  } catch (e: unknown) {
    parseError.value = e instanceof Error ? e.message : t('admin.accounts.twoFaImport.invalidBatch')
    return
  }

  setBusy(true)
  try {
    const enteredRaw = raw.value
    const startRes = await startOpenAITwoFAImport({ ...props.config, content: enteredRaw })
    batchId.value = startRes.id
    submittedRaw.value = enteredRaw
    rows.value = parsed.map((entry, index) => ({
      index,
      email: entry.email,
      status: 'waiting',
    }))
    batchStatus.value = 'running'
    raw.value = ''
    schedulePoll()
  } catch (e: unknown) {
    parseError.value = e instanceof Error ? e.message : t('admin.accounts.twoFaImport.startFailed')
    setBusy(false)
  }
}

async function retryFailed() {
  if (busy.value || endpointMissing.value || !encryptionReady.value || !hasRetryable.value) return
  const failed = new Set(
    rows.value
      .filter(row => row.status === 'failed' || row.status === 'import_failed')
      .map(row => row.email)
  )
  const content = submittedRaw.value
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => {
      const separator = line.includes('----') ? '----' : ','
      return failed.has(line.split(separator)[0].trim().toLowerCase())
    })
    .join('\n')
  if (!content) return

  setBusy(true)
  parseError.value = ''
  try {
    const startRes = await startOpenAITwoFAImport({ ...props.config, content })
    batchId.value = startRes.id
    for (const row of rows.value) {
      if (failed.has(row.email)) {
        row.status = 'waiting'
        row.message = undefined
      }
    }
    batchStatus.value = 'running'
    schedulePoll()
  } catch (e: unknown) {
    parseError.value = e instanceof Error ? e.message : t('admin.accounts.twoFaImport.startFailed')
    setBusy(false)
  }
}

function schedulePoll() {
  if (disposed) return
  pollTimer = setTimeout(async () => {
    if (!batchId.value || disposed) return
    try {
      const snap = await getOpenAITwoFAImportStatus(batchId.value)
      const updates = new Map(snap.tasks.map(task => [task.email, task]))
      rows.value = rows.value.map(row => {
        const update = updates.get(row.email)
        return update
          ? {
              ...row,
              status: update.status,
              message: update.message,
              account_id: update.account_id,
            }
          : row
      })
      batchStatus.value = snap.status
      if (snap.status !== 'finished') {
        schedulePoll()
      } else {
        setBusy(false)
        if (!hasRetryable.value) submittedRaw.value = ''
        emit('completed', snap)
      }
    } catch {
      schedulePoll()
    }
  }, 1500)
}

function stopPolling() {
  if (pollTimer != null) clearTimeout(pollTimer)
  pollTimer = null
  setBusy(false)
}

function resumePolling() {
  if (busy.value || !batchId.value || batchStatus.value !== 'running') return
  setBusy(true)
  schedulePoll()
}

function reset() {
  stopPolling()
  rows.value = []
  raw.value = ''
  submittedRaw.value = ''
  parseError.value = ''
  batchId.value = null
  batchStatus.value = null
}

function setBusy(val: boolean) {
  busy.value = val
  emit('busy', val)
}

onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  submittedRaw.value = ''
})
</script>
