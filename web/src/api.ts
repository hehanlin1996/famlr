import type { z } from 'zod'

const WEB_TOKEN_SESSION_KEY = 'famlr.webToken'

function readNonEmptyQueryToken(search: string): string | undefined {
  if (search === '') {
    return undefined
  }
  const token = new URLSearchParams(search).get('token')?.trim()
  return token !== undefined && token !== '' ? token : undefined
}

function resolveBrowserWebToken(): string | undefined {
  try {
    const queryToken = readNonEmptyQueryToken(globalThis.location?.search ?? '')
    if (queryToken !== undefined) {
      globalThis.sessionStorage?.setItem(WEB_TOKEN_SESSION_KEY, queryToken)
      return queryToken
    }
    const stored = globalThis.sessionStorage?.getItem(WEB_TOKEN_SESSION_KEY)?.trim()
    return stored !== undefined && stored !== '' ? stored : undefined
  }
  catch {
    return undefined
  }
}

export function buildSseUrl(pathname: string): string {
  const token = resolveBrowserWebToken()
  if (token === undefined) {
    return pathname
  }
  const separator = pathname.includes('?') ? '&' : '?'
  return `${pathname}${separator}token=${encodeURIComponent(token)}`
}

export async function apiFetch(url: string, options?: RequestInit): Promise<Record<string, unknown>>
export async function apiFetch<T>(url: string, options: RequestInit | undefined, schema: z.ZodType<T>): Promise<T>
export async function apiFetch<T>(
  url: string,
  options: RequestInit = {},
  schema?: z.ZodType<T>,
): Promise<T | Record<string, unknown>> {
  const token = resolveBrowserWebToken()
  const headers: Record<string, string> = {
    ...(options.body !== undefined && { 'content-type': 'application/json' }),
    ...(token !== undefined && { authorization: `Bearer ${token}` }),
  }
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: Object.keys(headers).length > 0 ? { ...headers, ...(options.headers as Record<string, string> | undefined) } : options.headers,
  })
  let payload: { error?: { message?: string } } = {}
  try {
    payload = (await response.json()) as { error?: { message?: string } }
  }
  catch {
    payload = {}
  }
  if (!response.ok) {
    throw new Error(payload.error?.message ?? `HTTP ${response.status}`)
  }
  return schema ? schema.parse(payload) : payload
}
