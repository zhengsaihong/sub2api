<template>
  <div class="space-y-4">
    <CredentialEncryptionSetup @ready="encryptionReady = $event" />
    <p class="input-hint">{{ t('admin.accounts.twoFaImport.hint') }}</p>
    <a href="/admin/token-guard-v2#relogin-service" target="_blank" rel="noopener noreferrer" class="text-sm text-primary-600">
      {{ t('admin.accounts.twoFaImport.settings') }}
    </a>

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

    <ul v-if="preview.length && !rows.length" class="space-y-1 text-sm text-gray-600 dark:text-gray-400">
      <li v-for="(item, index) in preview" :key="item.email">{{ index + 1 }}. {{ item.email }}</li>
    </ul>

    <p v-if="error" role="alert" class="text-sm text-red-600 dark:text-red-400">
      {{ error }}
    </p>

    <ul v-if="rows.length" class="space-y-2" aria-live="polite">
      <li
        v-for="(row, index) in rows"
        :key="row.entry.email"
        class="flex items-start justify-between gap-4 text-sm"
      >
        <div class="min-w-0">
          <span class="block truncate text-gray-800 dark:text-gray-200">{{ index + 1 }}. {{ row.entry.email }}</span>
          <small
            v-if="row.message"
            class="mt-1 block text-xs leading-5 text-red-600 dark:text-red-400"
          >
            {{ statusMessage(row.message) }}
          </small>
        </div>
        <span class="shrink-0" :class="statusClass(row.status)">
          {{ statusLabel(row) }}
        </span>
      </li>
    </ul>

    <div class="flex flex-wrap gap-3">
      <button
        v-if="!busy && (!rows.length || hasPending)"
        type="button"
        class="btn btn-primary"
        :disabled="!encryptionReady || raw.trim() === '' && !rows.length"
        :data-testid="rows.length ? 'two-fa-retry' : 'two-fa-start'"
        @click="run"
      >
        {{ t(rows.length ? 'admin.accounts.twoFaImport.retry' : 'admin.accounts.twoFaImport.start') }}
      </button>
      <button
        v-if="busy || hasOwnedJobs"
        type="button"
        class="btn btn-secondary"
        data-testid="two-fa-stop"
        @click="stop"
      >
        {{ t('admin.accounts.twoFaImport.stop') }}
      </button>
      <button
        v-if="!busy && rows.length && !hasOwnedJobs"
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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import CredentialEncryptionSetup from './CredentialEncryptionSetup.vue'
import {
  deleteOpenAITwoFAImport,
  getOpenAITwoFAImportStatus,
  parseOpenAITwoFAText,
  startOpenAITwoFAImport,
  type OpenAITwoFAImportAccountConfig,
  type OpenAITwoFAImportJob,
  type OpenAIReloginCredentials
} from '@/api/admin/openaiRelogin'

type RowStatus = 'waiting' | 'queued' | 'logging_in' | 'importing' | 'done' | 'skipped' | 'failed' | 'import_failed'
type Row = {
  entry: OpenAIReloginCredentials
  status: RowStatus
  message?: string
  queuePosition?: number
  waitingSeconds?: number
  accountId?: number
  jobId?: string
  cleanup?: Promise<void>
  retiring?: boolean
}

const props = defineProps<{
  config: OpenAITwoFAImportAccountConfig
}>()

const emit = defineEmits<{
  busy: [value: boolean]
  completed: [summary: { created: number; skipped: number; failed: number }]
}>()

const { t } = useI18n()
const pipelineLimit = 3
const raw = ref('')
const rows = ref<Row[]>([])
const error = ref('')
const busy = ref(false)
const encryptionReady = ref(false)
let disposed = false
let controller: AbortController | undefined

const preview = computed(() => {
  if (!raw.value.trim()) return []
  try {
    return parseOpenAITwoFAText(raw.value)
  } catch {
    return []
  }
})

const hasPending = computed(() =>
  rows.value.some(row => row.status !== 'done' && row.status !== 'skipped')
)
const hasOwnedJobs = computed(() => rows.value.some(row => row.jobId || row.cleanup))

watch(
  () => busy.value || hasOwnedJobs.value,
  value => {
    if (!disposed) emit('busy', value)
  },
  { flush: 'sync' }
)

watch(raw, () => { error.value = '' })

function statusClass(status: RowStatus) {
  return {
    'text-gray-400 dark:text-gray-500': status === 'waiting',
    'text-blue-600 dark:text-blue-400': status === 'queued' || status === 'logging_in' || status === 'importing',
    'text-green-600 dark:text-green-400': status === 'done',
    'text-amber-600 dark:text-amber-400': status === 'skipped',
    'text-red-600 dark:text-red-400': status === 'failed' || status === 'import_failed'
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
  login_response_timeout: 'admin.accounts.twoFaImport.messages.loginTimeout',
  login_service_timeout: 'admin.accounts.twoFaImport.messages.loginTimeout',
  login_service_unreachable: 'admin.accounts.twoFaImport.messages.loginServiceUnreachable',
  login_read_error: 'admin.accounts.twoFaImport.messages.loginReadError',
  login_job_expired: 'admin.accounts.twoFaImport.messages.loginJobExpired'
}

const statusMessagePrefixKeys: Array<[string, string]> = [
  ['challenge_not_found', 'admin.accounts.twoFaImport.messages.challengeNotFound'],
  ['oauth_authorization_incomplete', 'admin.accounts.twoFaImport.messages.oauthAuthorizationIncomplete'],
  ['oauth_login_required', 'admin.accounts.twoFaImport.messages.oauthLoginRequired']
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

function statusLabel(row: Row) {
  if (row.status === 'queued') {
    return t('admin.accounts.twoFaImport.states.queued', { position: row.queuePosition || '?' })
  }
  return t(`admin.accounts.twoFaImport.states.${row.status}`)
}

function pollDelay(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, 1500)
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted) finish()
  })
}

function requestStatus(cause: unknown) {
  const value = cause as { status?: number; response?: { status?: number } }
  return value?.status ?? value?.response?.status
}

function applyJob(row: Row, job: OpenAITwoFAImportJob) {
  if (job.status === 'running') {
    row.status = job.stage === 'importing' ? 'importing' : job.stage === 'queued' ? 'queued' : 'logging_in'
    row.queuePosition = job.queue_position
    row.waitingSeconds = job.waiting_seconds
    row.message = undefined
    return
  }
  row.queuePosition = undefined
  row.waitingSeconds = undefined
  row.accountId = job.account_id
  if (job.status === 'succeeded') {
    row.status = job.action === 'skipped' ? 'skipped' : 'done'
    row.message = undefined
    row.entry.password = ''
    row.entry.mfa_secret = ''
    return
  }
  row.status = job.stage === 'importing' ? 'import_failed' : 'failed'
  row.message = job.message || 'login_failed'
}

function discardJob(row: Row): Promise<void> {
  if (row.cleanup) return row.cleanup
  if (!row.jobId) return Promise.resolve()
  const id = row.jobId
  row.retiring = true
  row.cleanup = deleteOpenAITwoFAImport(id).then(() => {
    if (row.jobId === id) row.jobId = undefined
    row.retiring = false
  }).catch(cause => {
    if (requestStatus(cause) !== 404) throw cause
    if (row.jobId === id) row.jobId = undefined
    row.retiring = false
  }).finally(() => {
    row.cleanup = undefined
  })
  return row.cleanup
}

async function run() {
  if (busy.value || disposed || !encryptionReady.value) return
  error.value = ''
  if (!rows.value.length) {
    try {
      rows.value = parseOpenAITwoFAText(raw.value).map(entry => ({ entry, status: 'waiting' }))
      raw.value = ''
    } catch (cause: unknown) {
      error.value = cause instanceof Error ? cause.message : t('admin.accounts.twoFaImport.invalidBatch')
      return
    }
  }
  if (!rows.value.length) return

  busy.value = true
  controller = new AbortController()
  const { signal } = controller
  const batchRows = rows.value
  try {
    const pending = batchRows
      .filter(row => row.status !== 'done' && row.status !== 'skipped')
      .sort((a, b) => Number(Boolean(b.jobId)) - Number(Boolean(a.jobId)))
    let next = 0
    const worker = async () => {
      while (!signal.aborted && !disposed) {
        const row = pending[next++]
        if (!row) return
        if (!await runRow(row, signal)) return
      }
    }
    await Promise.all(Array.from({ length: Math.min(pipelineLimit, pending.length) }, worker))
  } finally {
    const cleanups = batchRows.flatMap(row => row.cleanup ? [row.cleanup.catch(() => {})] : [])
    await Promise.all(cleanups)
    controller = undefined
    busy.value = false
  }
  if (!signal.aborted && !disposed) emit('completed', {
    created: batchRows.filter(row => row.status === 'done').length,
    skipped: batchRows.filter(row => row.status === 'skipped').length,
    failed: batchRows.filter(row => row.status === 'failed' || row.status === 'import_failed').length
  })
}

async function runRow(row: Row, signal: AbortSignal): Promise<boolean> {
  try {
    if (row.retiring) await discardJob(row)
    signal.throwIfAborted()
    if (!row.jobId) {
      row.status = 'logging_in'
      row.queuePosition = undefined
      row.waitingSeconds = undefined
      row.message = undefined
      // Do not abort the short POST: an already accepted job ID must stay owned.
      const started = await startOpenAITwoFAImport({
        ...props.config,
        ...row.entry,
        credential_target: 'operations'
      })
      row.jobId = started.id
    }
    signal.throwIfAborted()
    let job = await getOpenAITwoFAImportStatus(row.jobId, { signal })
    signal.throwIfAborted()
    applyJob(row, job)
    while (job.status === 'running') {
      await pollDelay(signal)
      signal.throwIfAborted()
      job = await getOpenAITwoFAImportStatus(row.jobId, { signal })
      signal.throwIfAborted()
      applyJob(row, job)
    }
    await discardJob(row)
  } catch (cause: unknown) {
    if (signal.aborted) {
      try {
        await discardJob(row)
      } catch {
        // Keep ownership so an explicit cleanup/retry cannot create a duplicate.
      }
      if (row.status !== 'done' && row.status !== 'skipped') row.status = 'waiting'
      row.message = undefined
      return !row.jobId
    }
    if (!row.jobId) {
      row.status = 'failed'
      row.message = cause instanceof Error ? cause.message : 'start_failed'
      return true
    }
    if (requestStatus(cause) === 404) {
      row.jobId = undefined
      row.retiring = false
      row.status = 'failed'
      row.message = 'login_job_expired'
      return true
    }
    row.status = row.status === 'done' || row.status === 'skipped' ? 'failed' : row.status
    if (row.status !== 'failed' && row.status !== 'import_failed') {
      row.status = 'failed'
      row.message = cause instanceof Error ? cause.message : 'login_status_lost'
    }
  }
  return !row.jobId
}

async function stop() {
  controller?.abort()
  const ownsBusy = !busy.value
  if (ownsBusy) busy.value = true
  try {
    await Promise.all(rows.value.filter(row => row.jobId || row.cleanup)
      .map(row => discardJob(row).catch(() => {})))
  } finally {
    if (ownsBusy) busy.value = false
  }
}

function reset() {
  if (busy.value || hasOwnedJobs.value) return
  for (const row of rows.value) void discardJob(row).catch(() => {})
  rows.value = []
  raw.value = ''
  error.value = ''
}

onBeforeUnmount(() => {
  disposed = true
  controller?.abort()
  for (const row of rows.value) void discardJob(row).catch(() => {})
  rows.value = []
  raw.value = ''
})
</script>
