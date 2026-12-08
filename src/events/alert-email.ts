import type { Options } from 'ky'
import { HttpError } from '../lib/http'
import { cloudflare } from '../redirects/cloudflare'

// The officer who gets check-in alerts. Cloudflare only delivers to verified Email Routing destination
// addresses, so saving an address asks Cloudflare to send it a verification email.
export class AlertEmailError extends HttpError {
  constructor(message: string) { super(502, message) }
}

type Address = { email: string; verified: string | null }
type CloudflareResult<T> = { result: T; result_info?: { total_pages?: number } }

export async function readAlertEmail(env: Env): Promise<string> {
  return (await env.EVENTS_DB.prepare('SELECT alertEmail FROM settings WHERE id = 1').first<string>('alertEmail'))!
}

export async function sendAlert(env: Env, subject: string, paragraphs: string[]): Promise<void> {
  await env.ALERT_EMAIL.send({
    to: await readAlertEmail(env),
    from: { email: "check-in@swingsyndicate.club", name: "Swing Syndicate check-in" },
    subject,
    text: paragraphs.join("\n\n"),
  })
}

// Cloudflare's refusals all answer the manager with 502.
async function addresses<T>(env: Env, path: string, options?: Options): Promise<CloudflareResult<T>> {
  try { return await cloudflare(env, `/email/routing/addresses${path}`, options) as CloudflareResult<T> }
  catch (error) { throw error instanceof HttpError ? new AlertEmailError(error.message) : error }
}

async function findAddress(env: Env, email: string): Promise<Address | undefined> {
  for (let page = 1; ; page++) {
    const { result, result_info } = await addresses<Address[]>(env, `?per_page=50&page=${page}`)
    const match = result.find(address => address.email.toLowerCase() === email)
    if (match || page >= (result_info?.total_pages ?? 1)) return match
  }
}

export async function alertEmailStatus(env: Env): Promise<{ email: string; verified: boolean }> {
  const email = await readAlertEmail(env)
  return { email, verified: !!(await findAddress(env, email))?.verified }
}

export async function saveAlertEmail(env: Env, email: string): Promise<{ email: string; verified: boolean }> {
  const address = await findAddress(env, email) ?? (await addresses<Address>(env, '', { method: 'post', json: { email } })).result
  await env.EVENTS_DB.prepare('UPDATE settings SET alertEmail = ? WHERE id = 1').bind(email).run()
  return { email, verified: !!address.verified }
}
