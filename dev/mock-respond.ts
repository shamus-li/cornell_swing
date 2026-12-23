import { validateEvent, type ManagedEvent } from "../src/events/model"
import { baseSlug } from "../src/events/slugs"
import { activity, danceFeeds, eventRsvps, events as sampleEvents, finance, outsideEvents, places, redirects as sampleRedirects, serviceAccountEmail, sheet, square } from "./mock-data"

export type MockRequest = { method: string; body: () => Promise<any> }

// The Worker's API on sample data. `npm run dev` runs it in the dev server, where saves last until this code changes or the
// server restarts, and demo mode runs it in the browser, where they last until the page reloads.
const withSlug = (event: ManagedEvent) => ({ ...event, slug: baseSlug(event) })
export let events = sampleEvents.map(withSlug)
export let outside = [...outsideEvents]
let feeds = [...danceFeeds]
let redirects = [...sampleRedirects]
let sheetConnection: typeof sheet | null = sheet
let financeData = finance
let squareFeed = square
let pairingChecks = 0
let testChecks = 0
const template: Record<string, string> = {}
const rsvps: Record<string, { name: string; email: string; createdAt: string }[]> = { "mock-special-1": eventRsvps }
// In the Worker's order: by date, undated events last.
const sorted = () => [...events].sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || a.startTime.localeCompare(b.startTime))
export const published = () => sorted().filter(event => event.published)

// Lists, adds to, replaces in or deletes from a collection; returns the new contents and the response.
async function crud<T extends { id: string }>(req: MockRequest, items: T[], id: string | undefined, key: string): Promise<[T[], object]> {
  if (req.method === "DELETE") return [items.filter(item => item.id !== id), { success: true }]
  const item = { ...await req.body(), id: id ?? crypto.randomUUID(), updatedAt: new Date().toISOString() } as T
  return [id ? items.map(current => current.id === id ? item : current) : [...items, item], { [key]: item }]
}

async function saveEvent(req: MockRequest, id?: string) {
  const draft = await req.body()
  const saved = withSlug({ ...draft, ...validateEvent(draft), id: id ?? crypto.randomUUID(), rsvpCount: draft.rsvpCount ?? 0, updatedAt: new Date().toISOString() })
  events = id ? events.map(event => event.id === id ? saved : event) : [...events, saved]
  return { event: saved }
}

export async function respond(req: MockRequest, path: string): Promise<object | null> {
  const { method } = req
  const rsvp = path.match(/^\/api\/events\/([^/]+)\/rsvp$/)
  if (rsvp) { (rsvps[rsvp[1]] ??= []).push({ ...await req.body(), createdAt: new Date().toISOString() }); return { success: true } }
  if (path === "/api/event-requests") return { success: true }
  if (path === "/redirects/api") {
    if (method === "GET") return redirects
    const change = await req.body()
    if (method === "POST") redirects = [...redirects, change]
    if (method === "PUT") redirects = redirects.map(rule => rule.source === change.source ? change.redirect : rule)
    if (method === "DELETE") redirects = redirects.filter(rule => rule.source !== change.source)
    return { success: true }
  }
  if (!path.startsWith("/manage/api/")) return null
  const route = path.slice("/manage/api".length)
  if (/^\/events\/[^/]+\/activity$/.test(route)) return activity
  const ticketEdit = route.match(/^\/events\/([^/]+)\/tickets$/)
  if (ticketEdit && method === "PUT") {
    const { memberId, ticket, paid } = await req.body()
    const name = ticket === "volunteer" ? "Volunteer" : events.find(item => item.id === ticketEdit[1])?.tickets?.find(item => item.id === ticket)?.name ?? ticket
    activity.checkins = activity.checkins.map(checkin => checkin.memberId === memberId ? { ...checkin, ticket: { name, paid, method: paid ? "cash" : ticket === "volunteer" ? "waived" : "free" } } : checkin)
    return activity
  }
  const event = route.match(/^\/events\/([^/]+)(\/rsvps)?$/)
  if (event?.[2]) return { rsvps: rsvps[event[1]] ?? [] }
  if (route === "/events") return method === "POST" ? saveEvent(req) : { events: sorted() }
  if (event && method === "DELETE") { events = events.filter(item => item.id !== event[1]); return { success: true } }
  if (event) return saveEvent(req, event[1])
  const other = route.match(/^\/outside-events(?:\/([^/]+))?$/)
  if (other) {
    if (method === "GET") return { events: [...outside].sort((a, b) => a.date.localeCompare(b.date)), groups: [...new Set(outside.map(item => item.groupName))] }
    const [next, result] = await crud(req, outside, other[1], "event"); outside = next.map(item => item.published ? { ...item, needsReview: false } : item); return result
  }
  const feed = route.match(/^\/dance-feeds(?:\/([^/]+))?$/)
  if (feed) {
    if (method === "GET") return { feeds }
    const [next, result] = await crud(req, feeds, feed[1], "feed"); feeds = next; return result
  }
  if (route === "/newsletter-template") {
    if (method === "GET") return { parts: template }
    const { part, html } = await req.body()
    if (method === "PUT") template[part] = html; else delete template[part]
    return { success: true }
  }
  if (route.startsWith("/locations")) return { places }
  if (route === "/square" && method === "DELETE") return (squareFeed = { square: null, reader: "phone", terminal: null })
  // Pairing shows a code, and the Terminal counts as paired the third time the Settings tab asks.
  if (route === "/square" && typeof squareFeed.terminal === "object" && squareFeed.terminal && ++pairingChecks >= 3) squareFeed = { ...squareFeed, reader: "terminal", terminal: "paired" }
  if (route === "/square") return squareFeed
  if (route === "/square/terminal") {
    squareFeed = method === "DELETE" ? { ...squareFeed, reader: "phone", terminal: null } : (pairingChecks = 0, { ...squareFeed, terminal: { code: "XKJW4T", pairBy: new Date(Date.now() + 5 * 60_000).toISOString() } })
    return squareFeed
  }
  // A charge the Terminal shows after two checks, until it's canceled.
  if (route === "/square/terminal/charge") { testChecks = 0; return { id: "charge-1" } }
  if (route === "/square/terminal/charge/charge-1") {
    if (method === "DELETE") testChecks = -1
    return { status: testChecks < 0 ? "CANCELED" : ++testChecks > 2 ? "IN_PROGRESS" : "PENDING" }
  }
  if (route === "/square/terminal/health") return squareFeed.terminal === "paired" ? { state: "ready", battery: 82, charging: false } : null
  if (route === "/square/reader") return (squareFeed = { ...squareFeed, reader: (await req.body()).reader })
  if (route === "/finance") return financeData
  if (route === "/finance/file") return financeData
  if (route === "/finance/link") {
    const { id, eventId } = await req.body()
    const eventName = financeData.eventOptions.find(option => option.id === eventId)?.title ?? null
    financeData = { ...financeData, transactions: financeData.transactions.map(item => item.id === id ? { ...item, eventId, eventName } : item) }
    return financeData
  }
  if (route === "/finance/campusgroups") return { ...financeData, campusGroupsUploadedAt: new Date().toISOString() }
  if (route === "/alert-email") return { email: "alerts@example.com", verified: true }
  if (route.startsWith("/rsvp-sheet")) {
    if (method === "PUT") sheetConnection = { ...sheet, url: (await req.body()).url }
    if (method === "DELETE") sheetConnection = null
    return { connection: sheetConnection, serviceAccountEmail }
  }
  if (route === "/campusgroups") return { uploadedAt: null, count: null, members: null, generalRisk: null }
  return { success: true }
}
