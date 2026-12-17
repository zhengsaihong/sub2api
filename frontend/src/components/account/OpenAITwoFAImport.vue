<template>
  <div class="space-y-4">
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
        :key="row.index"
        class="flex items-start justify-between gap-4 text-sm"
      >
        <div class="min-w-0">
          <span class="block truncate text-gray-800 dark:text-gray-200">{{ row.index + 1 }}. {{ row.email }}</span>
          <p
            v-if="row.message"
            class="mt-1 break-words text-xs text-red-600 dark:text-red-400"
          >
            {{ row.message }}
          </p>
        </div>
        <span class="shrink-0" :class="statusClass(row.status)">
          {{ t(`admin.accounts.twoFaImport.states.${row.status}`) }}
        </span>
      </li>
    </ul>

    <!-- Summary when finished -->
    <div v-if="batchStatus === 'finished' && rows.length" role="status">
      <p class="text-sm font-medium" :class="summaryClass">
        {{ t('admin.accounts.twoFaImport.summary', summaryParams) }}
      </p>
      <p v-if="summaryParams.failed > 0" class="mt-1 text-xs text-red-600 dark:text-red-400">
        {{ t('admin.accounts.twoFaImport.failureHint') }}
      </p>
    </div>

    <!-- Action buttons -->
    <div class="flex gap-3">
      <button
        v-if="!busy && !allFinished"
        type="button"
        class="btn btn-primary"
        :disabled="endpointMissing || (raw.trim() === '' && !rows.length)"
        data-testid="two-fa-start"
        @click="run"
      >
        {{ t(rows.length ? 'admin.accounts.twoFaImport.retry' : 'admin.accounts.twoFaImport.start') }}
      </button>
      <button v-if="busy" type="button" class="btn btn-secondary" @click="stopPolling">
        {{ t('admin.accounts.twoFaImport.stop') }}
      </button>
      <button v-if="!busy && rows.length" type="button" class="btn btn-secondary" @click="reset">
        {{ t('admin.accounts.twoFaImport.importAnother') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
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
const parseError = ref('')
const busy = ref(false)
const batchId = ref<string | null>(null)
const batchStatus = ref<'running' | 'finished' | null>(null)
const endpointMissing = ref(false)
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

const allFinished = computed(
  () => batchStatus.value === 'finished'
)

const summaryParams = computed(() => ({
  done: rows.value.filter(r => r.status === 'done').length,
  skipped: rows.value.filter(r => r.status === 'skipped').length,
  failed: rows.value.filter(r => r.status === 'failed').length,
}))

const summaryClass = computed(() =>
  summaryParams.value.failed > 0 ? 'text-red-600 dark:text-red-400' : 'text-green-700 dark:text-green-400'
)

function statusClass(status: OpenAITwoFATaskStatus) {
  return {
    'text-gray-400 dark:text-gray-500': status === 'waiting',
    'text-blue-600 dark:text-blue-400': status === 'logging_in' || status === 'importing',
    'text-green-600 dark:text-green-400': status === 'done',
    'text-amber-600 dark:text-amber-400': status === 'skipped',
    'text-red-600 dark:text-red-400': status === 'failed',
  }
}

async function run() {
  if (busy.value || endpointMissing.value) return
  parseError.value = ''

  if (!rows.value.length) {
    try {
      parseOpenAITwoFAText(raw.value)
    } catch (e: unknown) {
      parseError.value = e instanceof Error ? e.message : t('admin.accounts.twoFaImport.invalidBatch')
      return
    }
  }

  setBusy(true)
  try {
    const startRes = await startOpenAITwoFAImport({ ...props.config, content: raw.value })
    batchId.value = startRes.id
    raw.value = ''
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
      rows.value = snap.tasks
      batchStatus.value = snap.status
      if (snap.status !== 'finished') {
        schedulePoll()
      } else {
        setBusy(false)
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

function reset() {
  stopPolling()
  rows.value = []
  raw.value = ''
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
})
</script>
