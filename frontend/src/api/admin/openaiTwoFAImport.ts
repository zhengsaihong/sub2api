/**
 * OpenAI 2FA batch login import API
 * POST /admin/openai/two-fa/import — start a batch job
 * GET  /admin/openai/two-fa/import/:id — poll batch status
 * GET  /admin/openai/two-fa/import/config — check endpoint readiness
 */

import { apiClient } from '../client'

export type OpenAITwoFATaskStatus =
  | 'waiting'
  | 'logging_in'
  | 'importing'
  | 'done'
  | 'skipped'
  | 'failed'
  | 'import_failed'

export interface OpenAITwoFATaskSnapshot {
  index: number
  email: string
  status: OpenAITwoFATaskStatus
  message?: string
  account_id?: number
}

export interface OpenAITwoFABatchSnapshot {
  id: string
  status: 'running' | 'finished'
  tasks: OpenAITwoFATaskSnapshot[]
  created_at: string
}

export interface OpenAITwoFAImportStartRequest {
  content: string
  notes?: string | null
  group_ids?: number[]
  proxy_id?: number | null
  concurrency?: number
  priority?: number
  rate_multiplier?: number
  load_factor?: number | null
  expires_at?: number | null
  auto_pause_on_expired?: boolean
  credential_extras?: Record<string, unknown>
  extra?: Record<string, unknown>
  skip_default_group_bind?: boolean
}

/** Start a new 2FA batch import job and return the batch ID. */
export async function startOpenAITwoFAImport(
  payload: OpenAITwoFAImportStartRequest
): Promise<{ id: string }> {
  const { data } = await apiClient.post<{ id: string }>('/admin/openai/two-fa/import', payload, {
    timeout: 30000
  })
  return data
}

/** Poll batch status by ID. */
export async function getOpenAITwoFAImportStatus(id: string): Promise<OpenAITwoFABatchSnapshot> {
  const { data } = await apiClient.get<OpenAITwoFABatchSnapshot>(
    `/admin/openai/two-fa/import/${id}`
  )
  return data
}

/** Check whether the backend has a login endpoint configured. */
export async function getOpenAITwoFAImportConfig(): Promise<{ enabled: boolean }> {
  const { data } = await apiClient.get<{ enabled: boolean }>(
    '/admin/openai/two-fa/import/config'
  )
  return data
}

/** Parse a multi-line credential string into individual entries for preview.
 *  Lines must be: email----password----totp_secret[----email_code_url]
 *  (or comma-separated).
 *  Throws on bad input so the UI can show an inline validation error.
 */
export function parseOpenAITwoFAText(raw: string): Array<{ email: string }> {
  const lines = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (!lines.length || lines.length > 100) throw new Error('invalid_batch')
  const seen = new Set<string>()
  return lines.map((line, i) => {
    const sep = line.includes('----') ? '----' : ','
    const parts: string[] = []
    let remainder = line
    for (let index = 0; index < 3; index += 1) {
      const separatorIndex = remainder.indexOf(sep)
      if (separatorIndex < 0) break
      parts.push(remainder.slice(0, separatorIndex))
      remainder = remainder.slice(separatorIndex + sep.length)
    }
    parts.push(remainder)
    if (parts.length < 3 || parts.length > 4) {
      throw new Error(`line ${i + 1}: expected email${sep}password${sep}totp[${sep}email_code_url]`)
    }
    const email = parts[0].trim().toLowerCase()
    if (!email.includes('@')) throw new Error(`line ${i + 1}: invalid email`)
    if (!parts[1].trim()) throw new Error(`line ${i + 1}: password required`)
    if (!parts[2].trim()) throw new Error(`line ${i + 1}: TOTP secret required`)
    if (parts.length === 4) {
      const rawURL = parts[3].trim()
      let parsedURL: URL
      try {
        parsedURL = new URL(rawURL)
      } catch {
        throw new Error(`line ${i + 1}: invalid email code URL`)
      }
      if (
        parsedURL.protocol !== 'https:' ||
        !parsedURL.hostname ||
        parsedURL.username ||
        parsedURL.password ||
        parsedURL.hash
      ) {
        throw new Error(`line ${i + 1}: email code URL must use HTTPS without credentials or fragments`)
      }
    }
    if (seen.has(email)) throw new Error(`line ${i + 1}: duplicate email ${email}`)
    seen.add(email)
    return { email }
  })
}
