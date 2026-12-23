/**
 * Shared relogin service configuration and per-account OpenAI 2FA login jobs.
 */

import { apiClient } from '../client'

export interface OpenAIReloginConfig {
  relogin_endpoint: string
  relogin_headers: Record<string, string> | null
}

export interface OpenAIReloginCredentials {
  email: string
  password: string
  mfa_secret: string
  email_code_url: string
}

export type OpenAITwoFAImportAccountConfig = Omit<
  OpenAITwoFAImportStartRequest,
  'email' | 'password' | 'mfa_secret' | 'email_code_url' | 'credential_target'
>

export interface OpenAITwoFAImportStartRequest {
  email: string
  password: string
  mfa_secret: string
  email_code_url?: string
  credential_target: 'operations'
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

export interface OpenAITwoFAImportJob {
  id: string
  email: string
  status: 'running' | 'succeeded' | 'failed'
  stage?: 'queued' | 'logging_in' | 'importing'
  message?: string
  action?: 'created' | 'updated' | 'skipped'
  queue_position?: number
  waiting_seconds?: number
  account_id?: number
  created_at: string
}

export async function getReloginConfig(options?: { signal?: AbortSignal }): Promise<OpenAIReloginConfig> {
  return (await apiClient.get('/admin/account-ops/relogin/config', options)).data
}

export async function saveReloginConfig(
  config: OpenAIReloginConfig,
  options?: { signal?: AbortSignal }
): Promise<OpenAIReloginConfig> {
  return (await apiClient.put('/admin/account-ops/relogin/config', config, options)).data
}

const twoFALoginPath = '/admin/account-ops/relogin/two-fa-login'

export async function startOpenAITwoFAImport(
  payload: OpenAITwoFAImportStartRequest,
  options?: { signal?: AbortSignal }
): Promise<OpenAITwoFAImportJob> {
  return (await apiClient.post(twoFALoginPath, payload, options)).data
}

export async function getOpenAITwoFAImportStatus(
  id: string,
  options?: { signal?: AbortSignal }
): Promise<OpenAITwoFAImportJob> {
  return (await apiClient.get(`${twoFALoginPath}/${id}`, options)).data
}

export async function deleteOpenAITwoFAImport(id: string): Promise<void> {
  await apiClient.delete(`${twoFALoginPath}/${id}`)
}

/** Parse email----password----TOTP[----email_code_url] lines for validation and preview. */
export function parseOpenAITwoFAText(raw: string): OpenAIReloginCredentials[] {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (!lines.length || lines.length > 100) throw new Error('invalid_batch')
  const seen = new Set<string>()
  return lines.map((line, index) => {
    const separator = line.includes('----') ? '----' : ','
    const parts: string[] = []
    let remainder = line
    for (let part = 0; part < 3; part += 1) {
      const separatorIndex = remainder.indexOf(separator)
      if (separatorIndex < 0) break
      parts.push(remainder.slice(0, separatorIndex))
      remainder = remainder.slice(separatorIndex + separator.length)
    }
    parts.push(remainder)
    if (parts.length < 3 || parts.length > 4) {
      throw new Error(`line ${index + 1}: expected email${separator}password${separator}totp[${separator}email_code_url]`)
    }
    const email = parts[0].trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`line ${index + 1}: invalid email`)
    if (!parts[1].trim()) throw new Error(`line ${index + 1}: password required`)
    if (!parts[2].trim()) throw new Error(`line ${index + 1}: TOTP secret required`)
    const emailCodeURL = (parts[3] ?? '').trim()
    if (emailCodeURL) {
      let parsedURL: URL
      try {
        parsedURL = new URL(emailCodeURL)
      } catch {
        throw new Error(`line ${index + 1}: invalid email code URL`)
      }
      if (
        parsedURL.protocol !== 'https:' ||
        !parsedURL.hostname ||
        parsedURL.username ||
        parsedURL.password ||
        parsedURL.hash
      ) {
        throw new Error(`line ${index + 1}: email code URL must use HTTPS without credentials or fragments`)
      }
    }
    if (seen.has(email)) throw new Error(`line ${index + 1}: duplicate email ${email}`)
    seen.add(email)
    return {
      email,
      password: parts[1].trim(),
      mfa_secret: parts[2].trim(),
      email_code_url: emailCodeURL
    }
  })
}
