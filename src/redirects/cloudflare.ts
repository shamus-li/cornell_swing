import ky, { type Options } from 'ky'
import { canonicalSource, parseRedirect, type Redirect } from './redirect'
import { isRecord } from '../lib/is-record'
import { HttpError } from '../lib/http'

// Redirects live in a Cloudflare Bulk Redirect List, which Cloudflare applies before the Worker runs.
// Each redirect is stored as two list items, with and without a trailing slash.
export class RedirectError extends HttpError {}

type Item = { id: string; redirect: Redirect }

export async function listRedirects(env: Env): Promise<Redirect[]> {
  const redirects = new Map<string, Redirect>()
  for (const { redirect } of await readItems(env)) {
    const existing = redirects.get(redirect.source)
    if (existing && (existing.destination !== redirect.destination || existing.code !== redirect.code)) throw new RedirectError(409, `Conflicting stored redirects for ${redirect.source}`)
    redirects.set(redirect.source, redirect)
  }
  return [...redirects.values()]
}

export async function createRedirect(env: Env, redirect: Redirect): Promise<void> {
  rejectDuplicate(await readItems(env), redirect.source)
  await addItems(env, redirect)
}

export async function updateRedirect(env: Env, source: string, redirect: Redirect): Promise<void> {
  const items = await readItems(env)
  const previous = itemsFor(items, source)
  const renamed = redirect.source !== canonicalSource(source)
  if (renamed) rejectDuplicate(items, redirect.source)
  // Adding replaces items with the same source URL. A renamed redirect is added before the old one is
  // deleted, so a failure between the two steps never loses it.
  await addItems(env, redirect)
  if (renamed) await runOperation(env, 'delete', { items: previous.map(({ id }) => ({ id })) })
}

export async function deleteRedirect(env: Env, source: string): Promise<void> {
  await runOperation(env, 'delete', { items: itemsFor(await readItems(env), source).map(({ id }) => ({ id })) })
}

function itemsFor(items: Item[], source: string): Item[] {
  const canonical = canonicalSource(source)
  const matches = items.filter(item => item.redirect.source === canonical)
  if (!matches.length) throw new RedirectError(404, `No redirect exists for ${canonical}`)
  return matches
}

function rejectDuplicate(items: Item[], source: string): void {
  if (items.some(item => item.redirect.source === source)) throw new RedirectError(409, `A redirect for ${source} already exists`)
}

function addItems(env: Env, redirect: Redirect): Promise<void> {
  return runOperation(env, 'post', [redirect.source, `${redirect.source}/`].map(source => ({
    redirect: { source_url: `${env.REDIRECT_HOSTNAME}${source}`, target_url: redirect.destination, status_code: redirect.code, preserve_query_string: false, preserve_path_suffix: false, subpath_matching: false, include_subdomains: false },
  })))
}

// Items for other hostnames are skipped, so the list can be shared.
async function readItems(env: Env): Promise<Item[]> {
  const hostname = env.REDIRECT_HOSTNAME
  const items: Item[] = []
  let cursor = ''
  do {
    const query = new URLSearchParams({ per_page: '500' })
    if (cursor) query.set('cursor', cursor)
    const { result, result_info } = await cloudflare(env, `/rules/lists/${env.REDIRECT_LIST_ID}/items?${query}`)
    if (!Array.isArray(result)) throw new RedirectError(502, 'Cloudflare returned invalid redirect-list items')
    for (const item of result) {
      const redirect = isRecord(item) && isRecord(item.redirect) ? item.redirect : null
      const url = typeof redirect?.source_url === 'string' ? redirect.source_url.replace(/^https?:\/\//, '') : ''
      if (!redirect || !url.startsWith(`${hostname}/`)) continue
      if (typeof item.id !== 'string') throw new RedirectError(502, 'Cloudflare returned a redirect item without an id')
      try { items.push({ id: item.id, redirect: parseRedirect({ source: url.slice(hostname.length), destination: redirect.target_url, code: redirect.status_code ?? 301 }) }) }
      catch (error) { throw new RedirectError(502, (error as Error).message) }
    }
    cursor = isRecord(result_info) && isRecord(result_info.cursors) && typeof result_info.cursors.after === 'string' ? result_info.cursors.after : ''
  } while (cursor)
  return items
}

// List changes are asynchronous; wait until Cloudflare reports the operation finished.
async function runOperation(env: Env, method: 'post' | 'delete', body: unknown): Promise<void> {
  const { result } = await cloudflare(env, `/rules/lists/${env.REDIRECT_LIST_ID}/items`, { method, json: body })
  if (!isRecord(result) || typeof result.operation_id !== 'string') throw new RedirectError(502, 'Cloudflare redirect update did not return an operation_id')
  for (let attempt = 0; attempt < 20; attempt++) {
    const { result: operation } = await cloudflare(env, `/rules/lists/bulk_operations/${result.operation_id}`)
    if (!isRecord(operation)) throw new RedirectError(502, 'Cloudflare returned an invalid bulk-operation response')
    if (operation.status === 'completed') return
    if (operation.status === 'failed') throw new RedirectError(502, typeof operation.error === 'string' ? operation.error : 'Cloudflare redirect update failed')
    await scheduler.wait(300)
  }
  throw new RedirectError(504, 'The change is taking longer than usual. Reload in a minute to see whether it was saved.')
}

// The club's Cloudflare account. A failure carries Cloudflare's own messages, or the HTTP status when it gave none.
export async function cloudflare(env: Env, path: string, options?: Options): Promise<{ result: unknown; result_info?: unknown }> {
  const response = await ky(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${path}`, { headers: { authorization: `Bearer ${env.REDIRECT_API_TOKEN}` }, retry: 0, timeout: false, throwHttpErrors: false, ...options })
  const data: unknown = await response.json().catch(() => null)
  const status = response.ok ? 502 : response.status
  if (!isRecord(data)) throw new RedirectError(status, response.ok ? 'Cloudflare returned an invalid response' : `${response.status} ${response.statusText}`)
  if (!response.ok || data.success === false) {
    const messages = Array.isArray(data.errors) ? data.errors.map(error => isRecord(error) && typeof error.message === 'string' ? error.message : '').filter(Boolean) : []
    throw new RedirectError(status, messages.join('; ') || `${response.status} ${response.statusText}`)
  }
  return { result: data.result, result_info: data.result_info }
}
