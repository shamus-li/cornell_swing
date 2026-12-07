import { saleName, settleCardCharge, type DoorCharge } from '../../check-in/worker/door'
import type { CardReader, SquareFeed } from './finance'
import { logError } from './logging'
import { VERSION } from './square'

// The club's Square Terminal at the door. An officer pairs it from the Settings tab with a device code, and every
// laptop's card charges then wait in one line for it. If Square can't hand a charge to the Terminal, the charge
// and everyone behind it go to the iPhone's list instead.

// How long the Terminal gets to show a charge before it counts as unreachable.
const PICKUP_MS = 15_000
// Laptops ask every two seconds while someone pays, so only one request at a time looks at the Terminal.
const CHECK_EVERY_MS = 1_500
// How long a card charge waits in line, matching the iPhone's list.
const QUEUE_MS = 30 * 60_000

type Connection = { accessToken: string; deviceId: string | null; locationId: string | null; pairingCodeId: string | null; reader: CardReader }
type DeviceCode = { id: string; code: string; status: 'UNKNOWN' | 'UNPAIRED' | 'PAIRED' | 'EXPIRED'; device_id?: string; location_id?: string; pair_by: string }
type Checkout = { id: string; status: 'PENDING' | 'IN_PROGRESS' | 'CANCEL_REQUESTED' | 'CANCELED' | 'COMPLETED'; cancel_reason?: string; payment_ids?: string[]; updated_at: string }

// Square answered and refused. status 401 or 403 means the connection was made before the site asked for the Terminal.
class SquareRefused extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export class TerminalError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

async function square<T>(env: Env, token: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${env.SQUARE_API}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Square-Version': VERSION },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) throw new SquareRefused(response.status, await response.text())
  return response.json() as Promise<T>
}

const connection = (env: Env) =>
  env.EVENTS_DB.prepare('SELECT accessToken, deviceId, locationId, pairingCodeId, reader FROM square_connection').first<Connection>()

// What the Settings tab shows, after finishing a pairing the officer just entered on the Terminal.
export async function squareFeed(env: Env): Promise<SquareFeed> {
  const row = await env.EVENTS_DB.prepare('SELECT name, accessToken, deviceId, pairingCodeId, reader FROM square_connection').first<Connection & { name: string }>()
  if (!row) return { square: null, reader: 'phone', terminal: null }
  if (row.pairingCodeId) {
    // A code Square can't look up is dropped, so the officer can ask for another.
    const code = await square<{ device_code: DeviceCode }>(env, row.accessToken, `/v2/devices/codes/${row.pairingCodeId}`)
      .then(({ device_code }) => device_code, (error: unknown) => { logError('Square Terminal pairing check failed', error); return null })
    if (code?.status === 'PAIRED') {
      await env.EVENTS_DB.prepare("UPDATE square_connection SET deviceId = ?, locationId = ?, pairingCodeId = NULL, reader = 'terminal'").bind(code.device_id ?? null, code.location_id ?? null).run()
      return { square: row.name, reader: 'terminal', terminal: 'paired' }
    }
    if (code?.status === 'UNPAIRED') return { square: row.name, reader: row.reader, terminal: { code: code.code, pairBy: code.pair_by } }
    await env.EVENTS_DB.prepare('UPDATE square_connection SET pairingCodeId = NULL').run()
  }
  return { square: row.name, reader: row.reader, terminal: row.deviceId ? 'paired' : null }
}

// A device code the officer enters on the Terminal's sign-in screen. It works for five minutes.
export async function startPairing(env: Env): Promise<SquareFeed> {
  const row = await connection(env)
  if (!row) throw new TerminalError(409, 'Connect Square first.')
  try {
    const { device_code: code } = await square<{ device_code: DeviceCode }>(env, row.accessToken, '/v2/devices/codes', { idempotency_key: crypto.randomUUID(), device_code: { name: 'Door', product_type: 'TERMINAL_API' } })
    await env.EVENTS_DB.prepare('UPDATE square_connection SET pairingCodeId = ?').bind(code.id).run()
  } catch (error) {
    if (error instanceof SquareRefused && (error.status === 401 || error.status === 403)) throw new TerminalError(409, 'Disconnect and connect Square again to allow the Terminal.')
    throw error
  }
  return squareFeed(env)
}

// The Terminal stays signed in, but the site stops sending it charges.
export async function unpair(env: Env): Promise<SquareFeed> {
  await env.EVENTS_DB.prepare("UPDATE square_connection SET deviceId = NULL, locationId = NULL, pairingCodeId = NULL, reader = 'phone'").run()
  return squareFeed(env)
}

export async function chooseReader(env: Env, reader: CardReader): Promise<SquareFeed> {
  if (reader === 'terminal' && !(await connection(env))?.deviceId) throw new TerminalError(409, 'Pair the Terminal first.')
  await env.EVENTS_DB.prepare('UPDATE square_connection SET reader = ?').bind(reader).run()
  return squareFeed(env)
}

// Where a new card charge goes first.
export async function readerForCharges(env: Env): Promise<CardReader> {
  const row = await connection(env)
  return row?.deviceId && row.reader === 'terminal' ? 'terminal' : 'phone'
}

// Sends the charge and everyone waiting behind it to the iPhone's list. The Terminal's charge is let go even if it was
// canceled some other way meanwhile, so it can't hold up the line.
async function sendToPhone(env: Env, reason: string, error?: unknown): Promise<void> {
  logError(`Square Terminal unreachable: ${reason}`, error ?? new Error(reason))
  await env.EVENTS_DB.batch([
    env.EVENTS_DB.prepare("UPDATE door_charges SET reader = 'phone' WHERE status = 'pending' AND reader = 'terminal'"),
    env.EVENTS_DB.prepare('UPDATE door_charges SET checkoutKey = NULL, checkoutId = NULL, sentAt = NULL, cancelAsked = NULL WHERE checkoutKey IS NOT NULL'),
  ])
}

// Puts a charge on the Terminal. The order carries the attendee's name, which the Terminal shows above the amount, and the
// charge's ID, which lets the payment sync match the sale if no laptop is still asking about it. The keys make a retry
// after a lost answer get the same order and checkout back.
async function sendCheckout(env: Env, row: Connection, charge: DoorCharge, key: string): Promise<void> {
  const money = { amount: charge.amount, currency: 'USD' }
  const { order } = await square<{ order: { id: string } }>(env, row.accessToken, '/v2/orders', {
    idempotency_key: `order-${key}`,
    order: { location_id: row.locationId, line_items: [{ name: await saleName(env, charge), quantity: '1', base_price_money: money }] },
  })
  // The payment sync finds the charge by its order.
  await env.EVENTS_DB.prepare('UPDATE door_charges SET orderId = ? WHERE id = ?').bind(order.id, charge.id).run()
  // Goes straight to asking for a card.
  const { checkout } = await square<{ checkout: Checkout }>(env, row.accessToken, '/v2/terminals/checkouts', {
    idempotency_key: key,
    checkout: { amount_money: money, order_id: order.id, device_options: { device_id: row.deviceId, skip_receipt_screen: true, show_itemized_cart: false } },
  })
  await env.EVENTS_DB.prepare('UPDATE door_charges SET checkoutId = ? WHERE id = ? AND checkoutKey = ?').bind(checkout.id, charge.id, key).run()
}

// Follows the charge on the Terminal until its checkout ends, then sends the next one in line. A charge leaves the
// Terminal only once Square says its checkout is canceled or paid, so a card can't be charged after the person moved
// to cash or the iPhone.
async function checkActive(env: Env, row: Connection, charge: DoorCharge): Promise<void> {
  const waited = Date.now() - Date.parse(charge.sentAt!)
  if (!charge.checkoutId) {
    // Square never answered the send. The same key gets back a checkout it made, or makes it now.
    try {
      await sendCheckout(env, row, charge, charge.checkoutKey!)
    } catch (error) {
      if (error instanceof SquareRefused || waited > PICKUP_MS) await sendToPhone(env, 'Square refused the charge', error)
    }
    return
  }
  const { checkout } = await square<{ checkout: Checkout }>(env, row.accessToken, `/v2/terminals/checkouts/${charge.checkoutId}`)
  const done = env.EVENTS_DB.prepare('UPDATE door_charges SET checkoutKey = NULL, cancelAsked = NULL WHERE id = ?').bind(charge.id)
  if (checkout.status === 'COMPLETED') {
    // A charge canceled some other way is left for the payment sync, which alerts an officer.
    if (charge.status === 'pending') await settleCardCharge(env, charge, checkout.payment_ids?.[0] ?? null, Date.parse(checkout.updated_at))
    await done.run()
  } else if (checkout.status === 'CANCELED') {
    if (charge.cancelAsked === 'fallback') await sendToPhone(env, 'the Terminal didn’t show the charge')
    else await env.EVENTS_DB.prepare("UPDATE door_charges SET status = 'canceled' WHERE id = ? AND status = 'pending'").bind(charge.id).run()
    await done.run()
  } else if (checkout.status !== 'CANCEL_REQUESTED') {
    const fallback = checkout.status === 'PENDING' && waited > PICKUP_MS && !charge.cancelAsked
    if (fallback) await env.EVENTS_DB.prepare("UPDATE door_charges SET cancelAsked = 'fallback' WHERE id = ?").bind(charge.id).run()
    if (fallback || charge.cancelAsked || charge.status !== 'pending') await square(env, row.accessToken, `/v2/terminals/checkouts/${charge.checkoutId}/cancel`, {})
  }
}

// Moves the Terminal's line along. The laptops call this while they wait, so it runs only while someone is paying.
export async function advanceTerminal(env: Env): Promise<void> {
  const now = Date.now()
  const row = await env.EVENTS_DB.prepare('UPDATE square_connection SET terminalCheckedAt = ?1 WHERE terminalCheckedAt < ?2 RETURNING accessToken, deviceId, locationId, pairingCodeId, reader')
    .bind(new Date(now).toISOString(), new Date(now - CHECK_EVERY_MS).toISOString()).first<Connection>()
  if (!row) return
  try {
    // Once the Terminal's charge ends, the next one goes right away.
    const activeCharge = () => env.EVENTS_DB.prepare('SELECT * FROM door_charges WHERE checkoutKey IS NOT NULL').first<DoorCharge>()
    const active = await activeCharge()
    if (active) await checkActive(env, row, active)
    if (active && await activeCharge()) return
    const next = await env.EVENTS_DB.prepare("SELECT * FROM door_charges WHERE status = 'pending' AND reader = 'terminal' AND createdAt > ? ORDER BY createdAt LIMIT 1")
      .bind(new Date(now - QUEUE_MS).toISOString()).first<DoorCharge>()
    if (!next) return
    if (!row.deviceId) return await sendToPhone(env, 'the Terminal was unpaired')
    const key = crypto.randomUUID()
    await env.EVENTS_DB.prepare('UPDATE door_charges SET checkoutKey = ?, sentAt = ? WHERE id = ?').bind(key, new Date(now).toISOString(), next.id).run()
    await sendCheckout(env, row, { ...next, sentAt: new Date(now).toISOString() }, key).catch(async (error: unknown) => {
      if (error instanceof SquareRefused) await sendToPhone(env, 'Square refused the charge', error)
      else logError('Square Terminal send failed', error)
    })
  } catch (error) {
    logError('Square Terminal check failed', error)
  }
}

// Asks the Terminal to drop a charge the attendee will pay another way. The laptop waits until it's canceled.
export const cancelOnTerminal = (env: Env, id: string) =>
  env.EVENTS_DB.prepare("UPDATE door_charges SET cancelAsked = 'laptop' WHERE id = ? AND status = 'pending' AND checkoutKey IS NOT NULL").bind(id).run()

// Where a charge waiting for the Terminal stands: how many are ahead of it, and whether the Terminal is showing it.
export async function placeInLine(env: Env, charge: DoorCharge): Promise<{ ahead: number; onReader: boolean }> {
  const ahead = await env.EVENTS_DB.prepare("SELECT COUNT(*) AS n FROM door_charges WHERE status = 'pending' AND reader = 'terminal' AND createdAt < ? AND createdAt > ?")
    .bind(charge.createdAt, new Date(Date.now() - QUEUE_MS).toISOString()).first<number>('n')
  return { ahead: ahead ?? 0, onReader: !!charge.checkoutId }
}

// An amount an officer charges on the Terminal from Settings, for a sale the site doesn't know about.
// Canceling one on the Terminal is also how to check that it works without moving money.
export type ManualCharge = { status: Checkout['status'] }

async function onTerminal<T>(send: () => Promise<T>): Promise<T> {
  try {
    return await send()
  } catch (error) {
    if (!(error instanceof SquareRefused)) throw error
    if (error.status === 401 || error.status === 403) throw new TerminalError(409, 'Disconnect and connect Square again to allow the Terminal.')
    logError('Square refused a manual charge', error)
    throw new TerminalError(502, 'Square refused the charge. Check that the Terminal is paired and signed in.')
  }
}

export async function sendCharge(env: Env, cents: number, item: string): Promise<{ id: string }> {
  const row = await connection(env)
  if (!row?.deviceId) throw new TerminalError(409, 'Pair the Terminal first.')
  if (await env.EVENTS_DB.prepare('SELECT 1 FROM door_charges WHERE checkoutKey IS NOT NULL').first()) throw new TerminalError(409, 'The Terminal is taking a door payment. Try again when it’s done.')
  const key = crypto.randomUUID()
  const money = { amount: cents, currency: 'USD' }
  return onTerminal(async () => {
    const { order } = await square<{ order: { id: string } }>(env, row.accessToken, '/v2/orders', {
      idempotency_key: `order-${key}`,
      order: { location_id: row.locationId, line_items: [{ name: item, quantity: '1', base_price_money: money }] },
    })
    const { checkout } = await square<{ checkout: Checkout }>(env, row.accessToken, '/v2/terminals/checkouts', {
      idempotency_key: key,
      checkout: { amount_money: money, order_id: order.id, device_options: { device_id: row.deviceId, skip_receipt_screen: true, show_itemized_cart: false } },
    })
    return { id: checkout.id }
  })
}

export async function manualCharge(env: Env, id: string, cancel = false): Promise<ManualCharge> {
  const row = await connection(env)
  if (!row) throw new TerminalError(409, 'Connect Square first.')
  const path = `/v2/terminals/checkouts/${encodeURIComponent(id)}`
  const { checkout } = await onTerminal(() => square<{ checkout: Checkout }>(env, row.accessToken, cancel ? `${path}/cancel` : path, cancel ? {} : undefined))
  return { status: checkout.status }
}
