import { DurableObject } from "cloudflare:workers"

import {
  isAffiliation,
  isValidEmail,
  isValidName,
  normalizeName,
  normalizePhone,
  PARTICIPANT_WAIVER_AFFILIATIONS,
  signatureMatchesName,
  type Attendee,
  type NextSteps,
  type Member,
} from "../src/lib/checkin"
import type { CheckinStats } from "../src/lib/member-search"
import { cachedMembers, searchCachedMembers, storeCheckinStats, storeMemberCache } from "./cache"
import { cancelCharge, findCharge, findTicket, isVerifying, justPaidCharges, openCardCharge, queuedCharges, saleName, settleAtDoor, settleCardCharge, ticketsToOffer, useHeldTicket, volunteerTicket, type DoorCharge } from "./door"
import { eventAtSheetTimestamp, eventChoices, findCheckinEvent, type EventSession } from "./events"
import {
  type CheckinRow,
  appendWaiver,
  dateKeyForSheetTimestamp,
  getGoogleAccessToken,
  readCheckins,
  readWaivers,
  sortCheckins,
  timestampForSheet,
  updateCheckinRow,
} from "./google"
import { googleAccessToken } from "./google-token"
import { dateKeyInTimeZone } from "../../src/lib/dates"
import { logError } from "../../src/events/logging"
import { sendAlert } from "../../src/events/alert-email"
import { MEMBER_ID_PATTERN } from "./member-id"
import { matchMember, MemberConflict } from "./member-match"
import {
  type AttendanceEvent,
  findAttendanceEvent,
  findOrCreateAttendanceEvent,
  loadMemberRoster,
  type MemberRecord,
  type MemberRoster,
  setGeneralRiskWaiver,
  syncEventWaivers,
  rosterMembers,
  RowProblem,
  syncEventAttendance,
  syncMemberAttendance,
} from "./notion"
import { isRecord } from "../../src/lib/is-record"
import { loadWaiverForm, readWaiver, submitWaiver, WAIVER_FORM_URL, WaiverFormChanged, waiverEventName } from "./waiver"
import { generalRiskTag } from "../../src/events/campusgroups"
import { sendUnsentCash, syncPayments } from "../../src/events/square"
import { advanceTerminal, cancelOnTerminal, placeInLine, readerForCharges, terminalHealth } from "../../src/events/terminal"
import { campusGroupsKey, type CampusGroupsData } from "../../src/events/campusgroups"
import { readLimitedText } from "../../src/lib/request-body"
import { json } from "../../src/lib/http"
import { Hono, type Context } from "hono"

export { CheckinGuard } from "./checkin-guard"

type AccessTokenProvider = (env: Env) => Promise<string>

export const ATTENDANCE_SYNC_STATE_KEY = "attendance-sync:v1"
export const ATTENDANCE_SYNC_STATE_VERSION = 3

// Includes the row's event, which for rows without an Event ID depends on the events in /manage.
function checkinFingerprint(row: CheckinRow, eventId: string): string {
  return JSON.stringify([row.timestamp, row.name, row.email, row.affiliation, row.memberId, row.phone, eventId])
}

// Missing, outdated, or unreadable state means every night is synced again, which is safe because
// syncing a night is idempotent.
async function readAttendanceSyncState(env: Env): Promise<Set<string> | null> {
  const value: unknown = await env.MEMBER_CACHE.get(ATTENDANCE_SYNC_STATE_KEY, "json")
  if (!isRecord(value) || value.version !== ATTENDANCE_SYNC_STATE_VERSION || !Array.isArray(value.fingerprints)) return null
  return new Set(value.fingerprints.filter((fingerprint) => typeof fingerprint === "string"))
}

function sameFingerprints(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((fingerprint) => right.has(fingerprint))
}

async function writeAttendanceSyncState(env: Env, fingerprints: Set<string>): Promise<void> {
  await env.MEMBER_CACHE.put(
    ATTENDANCE_SYNC_STATE_KEY,
    JSON.stringify({ version: ATTENDANCE_SYNC_STATE_VERSION, fingerprints: [...fingerprints] }),
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// The kiosk must send a name and phone; older Sheet rows may lack both.
function validateAttendee(value: unknown, fromKiosk = false): Attendee | null {
  if (!isRecord(value)) return null
  const email = typeof value.email === "string" ? value.email.trim().toLowerCase() : ""
  const memberId = typeof value.memberId === "string" ? value.memberId.trim() : null
  const enteredName = typeof value.name === "string" ? normalizeName(value.name) : ""
  const name = enteredName.toLowerCase() === email ? "" : enteredName
  const enteredPhone = typeof value.phone === "string" ? value.phone.trim() : ""
  const phone = fromKiosk ? normalizePhone(enteredPhone) : enteredPhone
  if (
    (memberId !== null && !MEMBER_ID_PATTERN.test(memberId)) ||
    (name ? !isValidName(name) : fromKiosk) ||
    (fromKiosk && !phone) ||
    phone.length > 40 ||
    !email ||
    !isValidEmail(email) ||
    !isAffiliation(value.affiliation)
  ) {
    return null
  }
  return { memberId, name, email, affiliation: value.affiliation, phone }
}

// Reads a kiosk's JSON body, or returns the error response. `what` names the data in the error, like "Check-in data".
async function readKioskJson(request: Request, what: string): Promise<unknown> {
  const text = await readLimitedText(request, 4096)
  if (text === null) return json({ message: `${what} is too large` }, 413)
  try {
    return JSON.parse(text)
  } catch {
    return json({ message: `Invalid ${what.toLowerCase()}` }, 400)
  }
}

async function handleMemberSearch(request: Request, env: Env): Promise<Response> {
  const payload = await readKioskJson(request, "Search data")
  if (payload instanceof Response) return payload
  if (!isRecord(payload) || typeof payload.q !== "string") {
    return json({ message: "Invalid search data" }, 400)
  }
  const query = payload.q.trim()
  if (!query) return json({ members: [] })
  if (query.length > 100) return json({ message: "Search is too long" }, 400)

  const identity = request.headers.get("Cf-Access-Authenticated-User-Email")?.trim().toLocaleLowerCase()
    || "access-identity-missing"
  const { success } = await env.MEMBER_SEARCH_RATE_LIMITER.limit({ key: identity })
  if (!success) {
    const response = json({ message: "Too many member searches. Wait a minute and try again." }, 429)
    response.headers.set("Retry-After", "60")
    return response
  }
  return json({ members: await searchCachedMembers(env, query) })
}

// The event a check-in at this moment belongs to, and the moment in Sheet form. The kiosk names the event in
// the URL when the day has several to choose from.
async function eventNow(request: Request, env: Env, timestamp: number): Promise<{ event: EventSession; sheetTimestamp: number } | Response> {
  const sheetTimestamp = timestampForSheet(timestamp, env.TIME_ZONE)
  const chosen = new URL(request.url).searchParams.get("event")
  if (!chosen) return { event: await eventAtSheetTimestamp(env, sheetTimestamp), sheetTimestamp }
  const event = (await eventChoices(env, sheetTimestamp)).find(({ id }) => id === chosen)
  return event ? { event, sheetTimestamp } : json({ message: "That event isn't available anymore. Choose another event." }, 400)
}

// Reads a kiosk check-in, given its body from readKioskJson, and links it to an existing member record. Returns the
// attendee with the event they're checking into and that night's guard, or the error response.
async function checkinContext(request: Request, env: Env, payload: unknown, timestamp: number) {
  if (payload instanceof Response) return payload
  const attendee = validateAttendee(payload, true)
  if (!attendee) return json({ message: "Enter a valid name, email, phone number, and affiliation" }, 400)

  const [members, now] = await Promise.all([cachedMembers(env), eventNow(request, env, timestamp)])
  // A Member ID only comes from picking a name in the dropdown, so it must still be on the roster.
  if (attendee.memberId && !members.some((member) => member.id === attendee.memberId)) {
    return json(
      { message: "That member record is no longer available. Select “Not you?” and choose again." },
      400,
    )
  }
  try {
    attendee.memberId = matchMember(members, attendee)?.id ?? null
  } catch (error) {
    if (error instanceof MemberConflict) return json({ message: error.message }, 400)
    throw error
  }
  if (now instanceof Response) return now
  return { attendee, ...now, guard: env.CHECKIN_GUARD.getByName(now.event.sessionDate) }
}

// The kiosk's first request sends waiverFirst, so someone who still has a waiver to sign gets 428 and signs it
// before the check-in is recorded. The request after the waiver leaves it out.
export async function handleCheckin(request: Request, env: Env, timestamp = Date.now()): Promise<Response> {
  const payload = await readKioskJson(request, "Check-in data")
  const context = await checkinContext(request, env, payload, timestamp)
  if (context instanceof Response) return context
  const { attendee, event, sheetTimestamp, guard } = context
  const [checkedIn, next] = await Promise.all([guard.isCheckedIn(attendee, event.id), nextSteps(env, attendee)])
  if (!checkedIn) {
    const waiverFirst = isRecord(payload) && payload.waiverFirst === true
    if (waiverFirst && (next.waiver || PARTICIPANT_WAIVER_AFFILIATIONS.includes(attendee.affiliation))) return json({ message: "Sign the waiver first", next }, 428)
    const tickets = ticketsToOffer(event)
    if (tickets.length && !await useHeldTicket(env, event, attendee)) return json({ message: "Choose a ticket", event: event.title, tickets }, 402)
  }
  const memberId = await guard.checkin(attendee, event.id, sheetTimestamp)
  return memberId === null
    ? json({ message: "Already checked in", next }, 409)
    : json({ message: "Checked in", next }, 201)
}

// Runs work the attendee doesn't wait for after the response is sent, logging any failure.
const afterResponse = (c: Context, what: string, work: Promise<unknown>) =>
  c.executionCtx.waitUntil(work.catch((error: unknown) => logError(what, error)))

const firstName = (charge: DoorCharge) => (JSON.parse(charge.attendee) as Attendee).name.split(/\s+/)[0]
const isPaid = (charge: DoorCharge) => charge.status !== "pending" && charge.status !== "canceled"

async function syncSquareQuietly(env: Env): Promise<void> {
  await syncPayments(env).catch((error: unknown) => logError("Square sync failed", error))
}

// Several laptops and the phone all ask while someone is paying, so only one of them gets to look at Square
// every few seconds. Moving syncedAt early is safe because each sync lists the last few days again.
const SYNC_EVERY_MS = 5_000
async function syncSquareIfStale(env: Env): Promise<void> {
  const claimed = await env.EVENTS_DB.prepare("UPDATE square_connection SET syncedAt = ? WHERE syncedAt < ?")
    .bind(new Date().toISOString(), new Date(Date.now() - SYNC_EVERY_MS).toISOString()).run()
  if (claimed.meta.changes) await syncSquareQuietly(env)
}

// Whether the attendee already checked into tonight's event and what they still need to do. Kiosks still running a page
// from before check-ins took waiverFirst ask this before the waivers.
export async function handleCheckinStatus(request: Request, env: Env, timestamp = Date.now()): Promise<Response> {
  const context = await checkinContext(request, env, await readKioskJson(request, "Check-in data"), timestamp)
  if (context instanceof Response) return context
  const { attendee, event, guard } = context
  const [checkedIn, next] = await Promise.all([guard.isCheckedIn(attendee, event.id), nextSteps(env, attendee)])
  return json({ checkedIn, next })
}

// What the attendee still needs to do, from the latest CampusGroups member upload.
async function nextSteps(env: Env, attendee: Attendee): Promise<NextSteps> {
  if (PARTICIPANT_WAIVER_AFFILIATIONS.includes(attendee.affiliation)) return { waiver: null, joinCampusGroups: false }
  const campusGroups = await env.MEMBER_CACHE.get<CampusGroupsData>(campusGroupsKey, "json")
  const person = campusGroups?.people[attendee.email]
  return { waiver: person?.generalRisk ? null : "cornell", joinCampusGroups: !person?.member }
}

// The events the kiosk can choose between right now.
async function handleEvents(env: Env, timestamp = Date.now()): Promise<Response> {
  const sessions = await eventChoices(env, timestampForSheet(timestamp, env.TIME_ZONE))
  return json({ events: sessions.map(({ id, title, time }) => ({ id, title, time })) })
}

async function handleWaiver(request: Request, env: Env, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.method === "GET") {
    const now = await eventNow(request, env, Date.now())
    return now instanceof Response ? now : json(await readWaiver(now.event))
  }
  if (request.method !== "POST") return json({ message: "Method not allowed" }, 405)
  const payload = await readKioskJson(request, "Waiver data")
  if (payload instanceof Response) return payload
  const name = isRecord(payload) && typeof payload.name === "string" ? normalizeName(payload.name) : ""
  const email = isRecord(payload) && typeof payload.email === "string" ? payload.email.trim().toLowerCase() : ""
  const phone = isRecord(payload) && typeof payload.phone === "string" ? normalizePhone(payload.phone) : ""
  const signature = isRecord(payload) && typeof payload.signature === "string" ? normalizeName(payload.signature) : ""
  if (!isValidName(name) || !isValidEmail(email) || !phone || !isValidName(signature)) {
    return json({ message: "Enter your name, email, phone number, and signature." }, 400)
  }
  if (!signatureMatchesName(signature, name)) {
    return json({ message: `Sign with your full name: ${name}` }, 400)
  }
  const timestamp = Date.now()
  const now = await eventNow(request, env, timestamp)
  if (now instanceof Response) return now
  const { event } = now
  const eventName = waiverEventName(event)
  const responseId = await submitWaiver({ name, phone, signature }, eventName)
  // CampusGroups holds the signed waiver, so the attendee doesn't wait for the log entry, and a failed one is only logged.
  waitUntil(
    googleAccessToken(env)
      .then((token) => appendWaiver(env, token, { name, email, phone, eventName, responseId, eventId: event.id }, timestamp))
      .catch((error: unknown) => console.error(JSON.stringify({ message: "waiver log append failed", email, error: errorMessage(error) }))),
  )
  return json({ message: "Waiver signed" }, 201)
}

// The event in a stored fingerprint, so a deleted row still marks its event as changed.
function fingerprintEvent(fingerprint: string): string | null {
  try {
    const eventId = (JSON.parse(fingerprint) as unknown[])[6]
    return typeof eventId === "string" && eventId ? eventId : null
  } catch {
    return null
  }
}

function rowAttendee(row: CheckinRow): Attendee {
  if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp)) {
    throw new RowProblem("Check-in timestamp is not a Google Sheets date")
  }
  const attendee = validateAttendee({
    memberId: row.memberId || null,
    name: row.name,
    email: row.email,
    affiliation: row.affiliation,
    phone: row.phone,
  })
  if (!attendee) throw new RowProblem("Check-in row has invalid member data")
  return attendee
}

// The Sheet is the source of truth, so a member's Notion details come from their newest check-in,
// even when an older night is the one being synced. People can share an email, so a row with a Member
// ID only takes details from rows with that ID. Rows are in time order, so the last one wins.
function newestDetails(rows: CheckinRow[]): (attendee: Attendee) => Attendee {
  const newest = new Map<string, Attendee>()
  const person = (attendee: Attendee) => attendee.memberId ? `id:${attendee.memberId}` : `email:${attendee.email}`
  for (const row of rows) {
    try {
      const attendee = rowAttendee(row)
      newest.set(person(attendee), attendee)
    } catch { continue }
  }
  return (attendee) => newest.get(person(attendee)) ?? attendee
}

// How far back member search counts nights, about one semester.
const RECENT_DAYS = 120

// Uses the Member IDs the sync wrote back, so rows that failed to sync are left out until they sync.
function checkinStats(rows: CheckinRow[], today: string): CheckinStats {
  const cutoff = new Date(Date.parse(today) - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10)
  const recentNights = new Map<string, Set<string>>()
  const last = new Map<string, string>()
  for (const row of rows) {
    const date = dateKeyForSheetTimestamp(row.timestamp)
    if (!date || !row.memberId) continue
    if (date >= cutoff) recentNights.set(row.memberId, (recentNights.get(row.memberId) ?? new Set()).add(date))
    if (date > (last.get(row.memberId) ?? "")) last.set(row.memberId, date)
  }
  return Object.fromEntries(
    [...last].map(([memberId, date]) => [memberId, { nights: recentNights.get(memberId)?.size ?? 0, last: date }]),
  )
}

async function syncAttendance(env: Env, accessToken: string, storage: DurableObjectStorage): Promise<{
  synced: number
  failed: number
  attempted: number
  previousFingerprints: Set<string> | null
  nextFingerprints: Set<string>
  members: Member[]
  stats: CheckinStats
}> {
  const rows = (await readCheckins(env, accessToken))
    .filter((row) => row.timestamp !== null && row.email)
    .sort((left, right) => Number(left.timestamp) - Number(right.timestamp))
  const previousFingerprints = await readAttendanceSyncState(env)
  const roster = await loadMemberRoster(env, { assignMissingIds: true })
  const details = newestDetails(rows)

  // Rows from before check-ins named their event, and rows officers add by hand, belong to the
  // event at their time.
  const eventIds = new Map<CheckinRow, string>()
  for (const row of rows) {
    const assigned = !row.eventId && typeof row.timestamp === "number"
    eventIds.set(row, assigned ? (await eventAtSheetTimestamp(env, row.timestamp as number)).id : row.eventId)
  }
  const fingerprint = (row: CheckinRow) => checkinFingerprint(row, eventIds.get(row)!)

  // An event needs syncing when any of its rows was added, edited, or deleted since the last run.
  // Rows with no event, whose timestamp isn't a date, are checked every run so they're reported until fixed.
  const currentFingerprints = new Set(rows.map(fingerprint))
  const changedEvents = new Set<string>()
  for (const row of rows) {
    if (!eventIds.get(row) || !previousFingerprints?.has(fingerprint(row))) changedEvents.add(eventIds.get(row)!)
  }
  for (const previous of previousFingerprints ?? []) {
    const eventId = currentFingerprints.has(previous) ? null : fingerprintEvent(previous)
    if (eventId) changedEvents.add(eventId)
  }

  const events = new Map<string, AttendanceEvent>()
  const attendees = new Map<string, Set<string>>()
  const eventsWithRows = new Set<string>()
  const syncedRows: CheckinRow[] = []
  // Events with a temporary failure keep their previous state and sync again on the next run.
  const retryEvents = new Set<string>()
  let failed = 0
  let attempted = 0

  for (const row of rows) {
    const eventId = eventIds.get(row)!
    if (!changedEvents.has(eventId)) continue
    eventsWithRows.add(eventId)
    if (!previousFingerprints?.has(fingerprint(row))) attempted += 1
    try {
      const attendee = rowAttendee(row)
      const date = dateKeyForSheetTimestamp(row.timestamp)!
      let event = events.get(eventId)
      if (!event) {
        const record = await findCheckinEvent(env, eventId)
        // The Notion event's name keeps the title from /manage even if the event is later deleted there.
        const name = record ? `${record.date} ${record.title}` : date
        event = await findOrCreateAttendanceEvent(env, { id: eventId, date: record?.date || date, name }, storage)
        events.set(eventId, event)
      }
      const member = await syncMemberAttendance(env, roster, attendee, details(attendee), date, event.id, storage)
      attendees.set(eventId, (attendees.get(eventId) ?? new Set()).add(member.pageId))
      // Write back only this row's own cleaned-up values and its Member ID.
      const values = { name: attendee.name, email: attendee.email, affiliation: attendee.affiliation, memberId: member.id, phone: attendee.phone }
      if (values.name !== row.name || values.email !== row.email || values.affiliation !== row.affiliation || values.memberId !== row.memberId || values.phone !== row.phone) {
        await updateCheckinRow(env, accessToken, row, values)
        Object.assign(row, values)
      }
      syncedRows.push(row)
    } catch (error) {
      failed += 1
      if (!(error instanceof RowProblem)) retryEvents.add(eventId)
      console.error(
        JSON.stringify({
          message: "attendance row sync failed",
          row: row.rowNumber,
          error: errorMessage(error),
        }),
      )
    }
  }

  // Each changed event's attendees become exactly its synced rows. An event whose rows were all
  // deleted is looked up so its attendees can be cleared.
  for (const eventId of changedEvents) {
    if (retryEvents.has(eventId)) continue
    try {
      const event = events.get(eventId) ?? (eventsWithRows.has(eventId) ? null : await findAttendanceEvent(env, eventId))
      if (event) await syncEventAttendance(env, event, attendees.get(eventId) ?? [])
    } catch (error) {
      failed += 1
      retryEvents.add(eventId)
      console.error(JSON.stringify({ message: "event attendance sync failed", eventId, error: errorMessage(error) }))
    }
  }

  const nextFingerprints = new Set<string>()
  for (const row of rows) {
    if (!changedEvents.has(eventIds.get(row)!)) nextFingerprints.add(fingerprint(row))
  }
  let synced = 0
  for (const row of syncedRows) {
    if (retryEvents.has(eventIds.get(row)!)) continue
    if (!previousFingerprints?.has(fingerprint(row))) synced += 1
    nextFingerprints.add(fingerprint(row))
  }
  for (const previous of previousFingerprints ?? []) {
    const eventId = fingerprintEvent(previous)
    if (eventId && retryEvents.has(eventId)) nextFingerprints.add(previous)
  }

  failed += await syncWaivers(env, accessToken, roster)
  failed += await syncGeneralRisk(env, roster)

  return {
    synced,
    failed,
    attempted,
    previousFingerprints,
    nextFingerprints,
    members: rosterMembers(roster),
    stats: checkinStats(rows, dateKeyInTimeZone(Date.now(), env.TIME_ZONE)),
  }
}

// Lists each event's participant waiver signers on its Notion event. Returns how many items failed.
async function syncWaivers(env: Env, accessToken: string, roster: MemberRoster): Promise<number> {
  const signers = new Map<string, Set<string>>()
  let failed = 0
  for (const row of await readWaivers(env, accessToken)) {
    let member: MemberRecord | null = null
    try {
      member = matchMember(roster.records, { memberId: null, email: row.email, name: row.name })
    } catch (error) {
      if (!(error instanceof MemberConflict)) throw error
    }
    if (typeof row.timestamp !== "number" || !member) {
      failed += 1
      console.error(JSON.stringify({ message: "waiver row has no single matching member", email: row.email }))
      continue
    }
    // Waivers from before they named their event belong to the event at their time.
    const eventId = row.eventId || (await eventAtSheetTimestamp(env, row.timestamp)).id
    signers.set(eventId, (signers.get(eventId) ?? new Set()).add(member.pageId))
  }
  for (const [eventId, pageIds] of signers) {
    try {
      const event = await findAttendanceEvent(env, eventId)
      if (!event) throw new RowProblem(`No Notion event for ${eventId}`)
      await syncEventWaivers(env, event, pageIds)
    } catch (error) {
      failed += 1
      console.error(JSON.stringify({ message: "event waiver sync failed", eventId, error: errorMessage(error) }))
    }
  }
  return failed
}

// Marks members whose General Risk waiver appears in the latest CampusGroups upload with that academic year.
async function syncGeneralRisk(env: Env, roster: MemberRoster): Promise<number> {
  const campusGroups = await env.MEMBER_CACHE.get<CampusGroupsData>(campusGroupsKey, "json")
  if (!campusGroups) return 0
  const academicYear = generalRiskTag(new Date(campusGroups.uploadedAt)).replace(" - General Risk", "")
  let failed = 0
  for (const member of roster.records) {
    if (!campusGroups.people[member.email]?.generalRisk) continue
    try {
      await setGeneralRiskWaiver(env, member, academicYear)
    } catch (error) {
      failed += 1
      console.error(JSON.stringify({ message: "general risk sync failed", member: member.id, error: errorMessage(error) }))
    }
  }
  return failed
}

export async function runNightlySync(
  env: Env,
  getAccessToken: AccessTokenProvider = getGoogleAccessToken,
): Promise<{ synced: number; failed: number }> {
  const accessToken = await getAccessToken(env)
  const outcome = await env.ATTENDANCE_SYNC.getByName("nightly").run(accessToken)
  if ("error" in outcome) throw new Error(outcome.error)
  return outcome
}

// A failed run comes back as its error message, because the runtime logs any error thrown across RPC as uncaught.
type SyncOutcome = { synced: number; failed: number } | { error: string }

export class AttendanceSync extends DurableObject<Env> {
  private running: Promise<SyncOutcome> | null = null

  async run(accessToken: string): Promise<SyncOutcome> {
    this.running ??= performNightlySync(this.env, accessToken, this.ctx.storage)
      .catch((error: unknown) => ({ error: errorMessage(error) }))
      .finally(() => {
        this.running = null
      })
    return this.running
  }
}

async function performNightlySync(
  env: Env,
  accessToken: string,
  storage: DurableObjectStorage,
): Promise<{ synced: number; failed: number }> {
  const {
    attempted,
    members,
    stats,
    previousFingerprints,
    nextFingerprints,
    ...result
  } = await syncAttendance(env, accessToken, storage)
  await storeMemberCache(env, members)
  await storeCheckinStats(env, stats)
  if (attempted > 0) {
    await sortCheckins(env, accessToken)
  }
  if (previousFingerprints === null || !sameFingerprints(previousFingerprints, nextFingerprints)) {
    await writeAttendanceSyncState(env, nextFingerprints)
    if (previousFingerprints === null) {
      console.log(
        JSON.stringify({ message: "attendance sync state initialized", rows: nextFingerprints.size }),
      )
    }
  }
  if (result.failed > 0) {
    throw new Error(`Nightly attendance sync incomplete: ${result.synced} synced, ${result.failed} failed`)
  }
  return result
}

// The kiosk's API. Paths are matched as sent, without decoding.
const api = new Hono<{ Bindings: Env }>({ getPath: (request) => new URL(request.url).pathname }).basePath("/check-in/api")
const notAllowed = () => json({ message: "Method not allowed" }, 405)
api.post("/members", (c) => handleMemberSearch(c.req.raw, c.env))
api.post("/checkins", (c) => handleCheckin(c.req.raw, c.env))
api.post("/checkins/status", (c) => handleCheckinStatus(c.req.raw, c.env))
api.get("/events", (c) => handleEvents(c.env))
api.on("ALL", ["/members", "/checkins", "/checkins/status", "/events"], notAllowed)
api.all("/waiver", async (c) => {
  try {
    return await handleWaiver(c.req.raw, c.env, (work) => c.executionCtx.waitUntil(work))
  } catch (error) {
    if (error instanceof WaiverFormChanged) {
      // The kiosk skips the waiver without telling the attendee; an officer gets the email.
      await alertWaiverFormChanged(c.env, error)
      return json({ formChanged: true }, 503)
    }
    // CampusGroups is down or refused the submission, so the kiosk has the attendee sign on their phone.
    logError("waiver request failed", error)
    return json({ unavailable: true }, 503)
  }
})

// The laptop's payment step and the iPhone's list. A card charge is settled by Square's return, or by its
// payment showing up in Square if the return never arrives.
api.get("/door/queue", async (c) => {
  const { env } = c
  let charges = await queuedCharges(env)
  if (charges.some(isVerifying)) {
    await syncSquareIfStale(env)
    charges = await queuedCharges(env)
  }
  const [justPaid, rows] = await Promise.all([
    justPaidCharges(env),
    Promise.all(charges.map(async (charge) => ({ id: charge.id, label: (JSON.parse(charge.attendee) as Attendee).name, ticketName: charge.ticketName, amount: charge.amount, note: await saleName(env, charge), createdAt: charge.createdAt, verifying: isVerifying(charge) }))),
  ])
  return json({ applicationId: env.SQUARE_APPLICATION_ID, justPaid: justPaid.map(firstName), charges: rows })
})
// The payment choice pings the Terminal, so it has answered by the time someone chooses card.
api.post("/door/terminal", async (c) => {
  if (await readerForCharges(c.env) === "terminal") await terminalHealth(c.env)
  return json({ success: true })
})
api.post("/door/charges", async (c) => {
  const { env } = c, request = c.req.raw
  const payload = await readKioskJson(request, "Check-in data")
  const { ticketId } = (isRecord(payload) ? payload : {}) as { ticketId?: unknown }
  const context = await checkinContext(request, env, payload, Date.now())
  if (context instanceof Response) return context
  const { attendee, event, guard } = context
  const ticket = findTicket(event, ticketId)
  if (!ticket?.amount) return json({ message: "Choose a ticket" }, 400)
  const [checkedIn, reader] = await Promise.all([guard.isCheckedIn(attendee, event.id), readerForCharges(env)])
  if (checkedIn) return json({ message: "Already checked in", next: await nextSteps(env, attendee) }, 409)
  // A Terminal that hasn't answered its ping sends the charge straight to the iPhone.
  const unreachable = reader === "terminal" && (await terminalHealth(env))?.state === "not responding"
  const charge = await openCardCharge(env, event, attendee, ticket, unreachable ? "phone" : reader)
  // The laptop's polling moves the line along too, so a failure here is only logged.
  if (charge.reader === "terminal") afterResponse(c, "Square Terminal check failed", advanceTerminal(env))
  return json({ id: charge.id, amount: charge.amount, reader: charge.reader, ...(unreachable && { unreachable }) }, 201)
})
api.post("/door/settle", async (c) => {
  const { env } = c, request = c.req.raw, timestamp = Date.now()
  const payload = await readKioskJson(request, "Check-in data")
  const { id, method, ticketId } = (isRecord(payload) ? payload : {}) as { id?: unknown; method?: unknown; ticketId?: unknown }
  if (typeof id !== "string" || !id) return json({ message: "Invalid payment" }, 400)
  if (method !== "cash" && method !== "free" && method !== "waived") return json({ message: "Choose how to pay" }, 400)
  const context = await checkinContext(request, env, payload, timestamp)
  if (context instanceof Response) return context
  const { attendee, event, guard } = context
  const ticket = method === "waived" ? volunteerTicket(event) : findTicket(event, ticketId)
  if (!ticket || (method === "cash") !== ticket.amount > 0) return json({ message: "Choose a ticket" }, 400)
  // Another laptop already checked them in, unless this is a retry of the same payment.
  const [retry, checkedIn, next] = await Promise.all([findCharge(env, id), guard.isCheckedIn(attendee, event.id), nextSteps(env, attendee)])
  if (!retry && checkedIn) return json({ message: "Already checked in", next }, 409)
  const recorded = await settleAtDoor(env, id, event, attendee, ticket, method, timestamp)
  // Cash Square doesn't take now stays queued for the next sync.
  if (method === "cash") afterResponse(c, "Door cash not sent to Square", sendUnsentCash(env))
  return json({ message: recorded ? "Checked in" : "Already checked in", next }, recorded ? 201 : 409)
})
const doorCharge = async (c: Context<{ Bindings: Env }>) => {
  const { env } = c, method = c.req.method, action = c.req.param("action"), timestamp = Date.now()
  const charge = await findCharge(env, c.req.param("id")!)
  if (!charge) return json({ message: "Not found" }, 404)
  // Going to Square locks the name on the iPhone until Square answers, so a lost return can't charge twice by accident.
  if (action === "tap" && method === "POST") {
    await env.EVENTS_DB.prepare("UPDATE door_charges SET tappedAt = ? WHERE id = ? AND status = 'pending'").bind(new Date(timestamp).toISOString(), charge.id).run()
    return json({ success: true })
  }
  if (action === "return" && method === "POST") {
    const payload = await readKioskJson(c.req.raw, "Payment data")
    if (payload instanceof Response) return payload
    const { ok, orderId } = (isRecord(payload) ? payload : {}) as { ok?: boolean; orderId?: unknown }
    // Square's sale ID is its order's ID, which the payment sync matches the payment by.
    if (ok && typeof orderId === "string" && orderId.length <= 100) await env.EVENTS_DB.prepare("UPDATE door_charges SET orderId = ? WHERE id = ? AND paymentId IS NULL").bind(orderId, charge.id).run()
    if (!ok) await env.EVENTS_DB.prepare("UPDATE door_charges SET tappedAt = NULL WHERE id = ? AND status IN ('pending', 'canceled')").bind(charge.id).run()
    else if (charge.status === "pending") await settleCardCharge(env, charge, null, timestamp)
    const current = (await findCharge(env, charge.id))!
    return json({ status: isPaid(current) ? "paid" : "pending", name: firstName(current) })
  }
  // The laptop asks too, because the phone's page stops while Square's app is open. Its asking also moves the
  // Terminal's line along.
  if (method === "GET") {
    if (charge.reader === "terminal" && charge.status === "pending") await advanceTerminal(env)
    else if (isVerifying(charge)) await syncSquareIfStale(env)
    const current = (await findCharge(env, charge.id))!
    if (isPaid(current)) return json({ status: "paid", next: await nextSteps(env, JSON.parse(current.attendee) as Attendee) })
    if (current.status === "canceled") return json({ status: "canceled", reader: current.reader })
    if (current.reader === "phone") return json({ status: "pending", reader: "phone" })
    return json({ status: current.cancelAsked === "laptop" ? "canceling" : "pending", reader: "terminal", ...await placeInLine(env, current) })
  }
  // A charge the Terminal is showing is canceled once the Terminal lets it go, which the laptop waits for.
  if (method === "DELETE") {
    if (charge.checkoutKey) await cancelOnTerminal(env, charge.id)
    else await cancelCharge(env, charge.id)
    return json({ success: true })
  }
  return notAllowed()
}
api.all("/door/charges/:id", doorCharge)
api.all("/door/charges/:id/:action{tap|return}", doorCharge)
api.notFound(() => json({ message: "Not found" }, 404))
api.onError((error, c) => {
  const path = new URL(c.req.url).pathname
  console.error(JSON.stringify({ message: "request failed", path, error: errorMessage(error) }))
  return json({ message: path === "/check-in/api/members" ? "Member search unavailable" : "Check-in failed" }, 503)
})

export async function handleApiRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  return api.fetch(request, env, ctx)
}

// Checked each morning so a changed form is caught before the next event.
export async function checkWaiverForm(env: Env): Promise<void> {
  try {
    await loadWaiverForm()
  } catch (error) {
    if (!(error instanceof WaiverFormChanged)) throw error
    await alertWaiverFormChanged(env, error)
  }
}

// Emails an officer, at most once a day, when the CampusGroups waiver form no longer has the fields
// the kiosk fills in. The kiosk skips the waiver until waiver.ts is updated to match.
async function alertWaiverFormChanged(env: Env, error: WaiverFormChanged): Promise<void> {
  logError("waiver form check failed", error)
  const key = `waiver-form-alert:${dateKeyInTimeZone(Date.now(), env.TIME_ZONE)}`
  if (await env.MEMBER_CACHE.get(key)) return
  await sendAlert(env, "The CampusGroups waiver form changed", [
    "The check-in kiosk can't fill in the non-Cornell participant waiver anymore, so it skips the waiver for community members and alumni.",
    `Form: ${WAIVER_FORM_URL}`,
    "Ask whoever looks after the club website to update the kiosk to match the new form.",
  ])
  await env.MEMBER_CACHE.put(key, "sent", { expirationTtl: 2 * 24 * 60 * 60 })
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    return new URL(request.url).pathname.startsWith("/check-in/api/")
      ? handleApiRequest(request, env, ctx)
      : env.ASSETS.fetch(request)
  },

  async scheduled(_controller, env): Promise<void> {
    try {
      const result = await runNightlySync(env)
      console.log(JSON.stringify({ message: "nightly attendance sync complete", ...result }))
    } catch (error) {
      logError("nightly attendance sync failed", error)
      throw error
    }
  },
} satisfies ExportedHandler<Env>
