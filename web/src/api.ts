export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    headers: options.body === undefined ? undefined : { 'content-type': 'application/json' },
    ...options,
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
  return payload as T
}
