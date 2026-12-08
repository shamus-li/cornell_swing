import { env } from "cloudflare:workers"
import { listDurableObjectIds, runInDurableObject } from "cloudflare:test"
import { HttpResponse, http } from "msw"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { handleApiRequest } from "../../worker"
import { callApi } from "../api"
import { storeMemberCache } from "../../worker/cache"
import { dateKeyInTimeZone } from "../../worker/google"
import { resetEventsDb } from "../events-db"
import { network } from "../network"

vi.mock("../../worker/google", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../worker/google")>(),
  getGoogleAccessToken: vi.fn(async () => "test-token"),
}))

// The door's card flow against Square's sandbox, whose test device IDs act as Terminals that approve a card, are
// canceled by the buyer, or never show the charge. Only the Google Sheet and the member list are faked. It runs when SQUARE_SANDBOX_TOKEN
// holds a sandbox access token from Square's developer dashboard, in the shell or in .env.local:
//   npx vitest run --project sandbox
const token = (env as Env & { SQUARE_SANDBOX_TOKEN?: string }).SQUARE_SANDBOX_TOKEN
const APPROVES = "9fa747a2-25ff-48ee-b078-04381f7c828f"
const BUYER_CANCELS = "841100b9-ee60-4537-9bcf-e30b2ba5e215"
const NEVER_SHOWN = "da40d603-c2ea-4a65-8cfd-f42e36dab0c7"

type Status = { status: string; reader?: string; onReader?: boolean }
const attendee = { memberId: null, name: "Ada Lovelace", email: "ada@example.com", phone: "607-555-0100", affiliation: "Staff", ticketId: "general" }
const post = (path: string, body: unknown) =>
  callApi(new Request(`https://example.com/check-in/api/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }))

// Asks the way a waiting laptop does, every two seconds, until the charge leaves the Terminal.
async function waitForTerminal(id: string): Promise<Status> {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2000))
    const status = (await (await handleApiRequest(new Request(`https://example.com/check-in/api/door/charges/${id}`), env)).json()) as Status
    if (status.status !== "pending" || status.reader === "phone") return status
  }
}

async function chargeOn(deviceId: string): Promise<string> {
  await env.EVENTS_DB.prepare("UPDATE square_connection SET deviceId = ?").bind(deviceId).run()
  const response = await post("door/charges", attendee)
  expect(response.status).toBe(201)
  return ((await response.json()) as { id: string }).id
}

describe.skipIf(!token)("the door's card flow in Square's sandbox", () => {
  let locationId = ""
  beforeAll(async () => {
    const response = await fetch(`${env.SQUARE_API}/v2/locations`, { headers: { Authorization: `Bearer ${token}` } })
    locationId = ((await response.json()) as { locations: { id: string }[] }).locations[0].id
  })

  beforeEach(async () => {
    await resetEventsDb()
    await storeMemberCache(env, [])
    for (const id of await listDurableObjectIds(env.CHECKIN_GUARD)) {
      await runInDurableObject(env.CHECKIN_GUARD.get(id), async (_instance, state) => {
        state.storage.sql.exec("DELETE FROM checkin_keys")
        state.storage.sql.exec("DELETE FROM pending")
        await state.storage.deleteAlarm()
      })
    }
    const today = dateKeyInTimeZone(Date.now(), "America/New_York")
    await env.EVENTS_DB.prepare("INSERT INTO events (id, kind, title, date, startTime, endTime, tickets, updatedAt) VALUES ('test', 'special', 'Sandbox test', ?, '00:00', '23:59', ?, '')")
      .bind(today, JSON.stringify([{ id: "general", name: "General", price: "15", days: 1 }])).run()
    await env.EVENTS_DB.prepare("INSERT INTO square_connection (id, merchantId, name, accessToken, refreshToken, expiresAt, syncedAt, locationId, reader) VALUES (1, 'sandbox', 'Sandbox', ?, '', '2099-01-01T00:00:00Z', ?, ?, 'terminal')")
      .bind(token, new Date().toISOString(), locationId).run()
    network.use(
      http.get("https://sheets.googleapis.com/v4/spreadsheets/:id/values:batchGet", () => HttpResponse.json({ valueRanges: [{}, {}, {}] })),
      http.post("https://sheets.googleapis.com/v4/spreadsheets/:id/values:batchUpdate", () => HttpResponse.json({})),
      http.post("https://sheets.googleapis.com/v4/spreadsheets/:id/values/:range\\:append", () => HttpResponse.json({})),
    )
  })

  it("checks the attendee in when the Terminal approves the card", async () => {
    const id = await chargeOn(APPROVES)
    expect(await waitForTerminal(id)).toMatchObject({ status: "paid" })
    expect(await env.EVENTS_DB.prepare("SELECT status FROM door_charges WHERE id = ?").bind(id).first("status")).toBe("card")
    // The sale reads as who paid and for which event, on the order the site matches the payment by.
    const square = async (path: string) => (await fetch(`${env.SQUARE_API}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json()
    const paymentId = await env.EVENTS_DB.prepare("SELECT paymentId FROM door_charges WHERE id = ?").bind(id).first<string>("paymentId")
    const { payment } = (await square(`/v2/payments/${paymentId}`)) as { payment: { order_id: string } }
    expect(payment.order_id).toBe(await env.EVENTS_DB.prepare("SELECT orderId FROM door_charges WHERE id = ?").bind(id).first("orderId"))
    const { order } = (await square(`/v2/orders/${payment.order_id}`)) as { order: { line_items: { name: string }[] } }
    expect(order.line_items.map((line) => line.name)).toEqual(["Ada Lovelace · Sandbox test"])
  }, 120_000)

  it("goes back to the payment choice when the buyer cancels on the Terminal", async () => {
    const id = await chargeOn(BUYER_CANCELS)
    expect(await waitForTerminal(id)).toEqual({ status: "canceled", reader: "terminal" })
  }, 120_000)

  it("moves the charge to the iPhone when the Terminal never shows it", async () => {
    const id = await chargeOn(NEVER_SHOWN)
    expect(await waitForTerminal(id)).toEqual({ status: "pending", reader: "phone" })
  }, 120_000)
})
