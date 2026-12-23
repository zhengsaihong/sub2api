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

export type OpenAITwoFAAuthMode = 'password_2fa' | 'email_otp'

export interface ParsedOpenAITwoFAEntry {
  email: string
  authMode: OpenAITwoFAAuthMode
}

type CredentialRecord = Record<string, unknown>

function recordString(record: CredentialRecord, keys: string[]) {
  const credentials = record.credentials && typeof record.credentials === 'object' && !Array.isArray(record.credentials)
    ? record.credentials as CredentialRecord
    : undefined
  for (const key of keys) {
    const direct = record[key]
    if (typeof direct === 'string' && direct.trim()) return direct.trim()
    const nested = credentials?.[key]
    if (typeof nested === 'string' && nested.trim()) return nested.trim()
  }
  return ''
}

function normalizeParsedEntry(entry: {
  email: string
  password?: string
  mfaSecret?: string
  emailCodeURL?: string
  authMode?: string
}): ParsedOpenAITwoFAEntry {
  const email = entry.email.trim().toLowerCase()
  const password = entry.password?.trim() || ''
  const mfaSecret = entry.mfaSecret?.trim() || ''
  const emailCodeURL = entry.emailCodeURL?.trim() || ''
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('invalid email')
  let authMode = (entry.authMode || '').trim().toLowerCase()
  if (!authMode || authMode === 'auto') {
    authMode = !password && emailCodeURL ? 'email_otp' : 'password_2fa'
  }
  if (authMode === 'password_2fa') {
    if (!password) throw new Error('password required')
    if (!mfaSecret) throw new Error('TOTP secret required')
  } else if (authMode === 'email_otp') {
    if (!emailCodeURL) throw new Error('email code URL required')
  } else {
    throw new Error('invalid login mode')
  }
  if (emailCodeURL) {
    let parsedURL: URL
    try {
      parsedURL = new URL(emailCodeURL)
    } catch {
      throw new Error('invalid email code URL')
    }
    if (
      parsedURL.protocol !== 'https:' ||
      !parsedURL.hostname ||
      parsedURL.username ||
      parsedURL.password ||
      parsedURL.hash
    ) {
      throw new Error('email code URL must use HTTPS without credentials or fragments')
    }
  }
  return { email, authMode: authMode as OpenAITwoFAAuthMode }
}

function parseJSONRecord(record: CredentialRecord): ParsedOpenAITwoFAEntry | null {
  const email = recordString(record, ['email', 'email_address', 'user_email', 'username'])
  if (!email) return null
  const password = recordString(record, ['password', 'passwd', 'pwd', 'account_password'])
  const mfaSecret = recordString(record, ['mfa_secret', 'totp_secret', 'otp_secret', 'mfaSecret', 'totpSecret'])
  const emailCodeURL = recordString(record, ['email_code_url', 'inbox_url', 'inboxUrl', 'mailbox_url'])
  const authMode = recordString(record, ['auth_mode', 'authMode', 'login_mode'])
  if (!password && !mfaSecret && !emailCodeURL && !authMode) return null
  return normalizeParsedEntry({ email, password, mfaSecret, emailCodeURL, authMode })
}

function collectJSONRecords(value: unknown, out: ParsedOpenAITwoFAEntry[]) {
  if (Array.isArray(value)) {
    for (const item of value) collectJSONRecords(item, out)
    return
  }
  if (!value || typeof value !== 'object') return
  const record = value as CredentialRecord
  const parsed = parseJSONRecord(record)
  if (parsed) {
    out.push(parsed)
    return
  }
  for (const [key, item] of Object.entries(record)) {
    if (key !== 'credentials') collectJSONRecords(item, out)
  }
}

function parseTextLine(line: string): ParsedOpenAITwoFAEntry {
  const separator = line.includes('----') ? '----' : ','
  const parts: string[] = []
  let remainder = line
  for (let index = 0; index < 3; index += 1) {
    const separatorIndex = remainder.indexOf(separator)
    if (separatorIndex < 0) break
    parts.push(remainder.slice(0, separatorIndex))
    remainder = remainder.slice(separatorIndex + separator.length)
  }
  parts.push(remainder)
  if (parts.length < 2 || parts.length > 4) {
    throw new Error(`expected email${separator}password${separator}totp[${separator}email_code_url] or email${separator}email_code_url`)
  }
  if (parts.length === 2) {
    return normalizeParsedEntry({ email: parts[0], emailCodeURL: parts[1], authMode: 'email_otp' })
  }
  return normalizeParsedEntry({
    email: parts[0],
    password: parts[1],
    mfaSecret: parts[2],
    emailCodeURL: parts[3],
    authMode: 'password_2fa'
  })
}

/**
 * Auto-detect text lines, JSON objects/arrays and JSONL for preview.
 * The backend repeats the same detection authoritatively before starting jobs.
 */
export function parseOpenAITwoFAText(raw: string): ParsedOpenAITwoFAEntry[] {
  const trimmed = raw.trim()
  const entries: ParsedOpenAITwoFAEntry[] = []
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      collectJSONRecords(JSON.parse(trimmed), entries)
      if (entries.length) return validateParsedEntries(entries)
    } catch {
      // JSONL and text formats are handled below.
    }
  }
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('{')) {
      const records: ParsedOpenAITwoFAEntry[] = []
      try {
        collectJSONRecords(JSON.parse(line), records)
      } catch {
        throw new Error('invalid JSON record')
      }
      if (!records.length) throw new Error('no account credentials found')
      entries.push(...records)
    } else {
      entries.push(parseTextLine(line))
    }
  }
  return validateParsedEntries(entries)
}

function validateParsedEntries(entries: ParsedOpenAITwoFAEntry[]) {
  if (!entries.length || entries.length > 100) throw new Error('invalid_batch')
  const seen = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.email)) throw new Error(`duplicate email ${entry.email}`)
    seen.add(entry.email)
  }
  return entries
}
