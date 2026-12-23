<template>
  <section id="relogin-service" class="card space-y-4 p-5">
    <div>
      <h2 class="text-base font-semibold">{{ t('tokenGuardV2.reloginServiceTitle') }}</h2>
      <p class="mt-1 text-sm leading-6 text-gray-500 dark:text-gray-400">
        {{ t('tokenGuardV2.reloginServiceDescription') }}
      </p>
    </div>
    <button v-if="!draft" type="button" class="btn btn-secondary" :disabled="busy" @click="load">
      {{ t('tokenGuardV2.editReloginService') }}
    </button>
    <form v-else class="space-y-3" @submit.prevent="save">
      <label class="block text-sm">
        {{ t('tokenGuardV2.reloginEndpoint') }}
        <input
          v-model.trim="draft.relogin_endpoint"
          type="url"
          required
          class="input mt-1 w-full"
          :disabled="busy"
        />
      </label>
      <label class="block text-sm">
        {{ t('tokenGuardV2.reloginHeaders') }}
        <textarea
          v-model="headers"
          rows="4"
          class="input mt-1 w-full font-mono"
          autocomplete="off"
          spellcheck="false"
          :disabled="busy"
        />
      </label>
      <button type="submit" class="btn btn-primary" :disabled="busy">
        {{ t('tokenGuardV2.save') }}
      </button>
    </form>
    <p v-if="error" role="alert" class="text-sm text-red-600">{{ error }}</p>
    <p v-if="saved" role="status" class="text-sm text-green-600">{{ t('tokenGuardV2.reloginServiceSaved') }}</p>
  </section>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  getReloginConfig,
  saveReloginConfig,
  type OpenAIReloginConfig
} from '@/api/admin/openaiRelogin'

const { t } = useI18n()
const draft = ref<OpenAIReloginConfig | null>(null)
const headers = ref('{}')
const busy = ref(false)
const error = ref('')
const saved = ref(false)

async function load() {
  busy.value = true
  error.value = ''
  try {
    draft.value = await getReloginConfig()
    headers.value = JSON.stringify(draft.value.relogin_headers ?? {}, null, 2)
  } catch {
    error.value = t('tokenGuardV2.reloginServiceLoadFailed')
  } finally {
    busy.value = false
  }
}

async function save() {
  if (!draft.value) return
  busy.value = true
  saved.value = false
  error.value = ''
  try {
    const parsed: unknown = JSON.parse(headers.value)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Object.values(parsed).some(value => typeof value !== 'string')
    ) {
      throw new Error('invalid_headers')
    }
    draft.value = await saveReloginConfig({
      ...draft.value,
      relogin_headers: parsed as Record<string, string>
    })
    headers.value = JSON.stringify(draft.value.relogin_headers ?? {}, null, 2)
    saved.value = true
  } catch {
    error.value = t('tokenGuardV2.reloginServiceSaveFailed')
  } finally {
    busy.value = false
  }
}
</script>
