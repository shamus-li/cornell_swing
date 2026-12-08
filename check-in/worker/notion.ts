import ky, { isHTTPError, type Options } from "ky"

import { isAffiliation, type Affiliation, type Member } from "../src/lib/checkin"
import { isRecord } from "../../src/lib/is-record"
import { createMemberId } from "./member-id"
import { matchMember, MemberConflict } from "./member-match"

const NOTION_API = "https://api.notion.com/v1"
const NOTION_VERSION = "2026-03-11"
const MAX_RELATION_ITEMS = 100

type NotionPage = {
  id: string
  properties: Record<string, unknown>
}

type QueryResult = {
  pages: NotionPage[]
  nextCursor: string | null
}

const unresolvedCreation = (identity: string) =>
  new Error(`Notion creation for ${identity} is unresolved; refusing to create another page`)

// A problem with a row's data or the matching Notion pages that needs an officer to fix it. It fails
// only that row; the rest of the night's attendance still syncs.
export class RowProblem extends Error {}

// generalRiskWaiver is the academic year of the member's Cornell General Risk waiver, e.g. "AY 26/27".
export type MemberRecord = Member & { pageId: string; generalRiskWaiver: string }

export type MemberRoster = {
  records: MemberRecord[]
  duplicateIds: Set<string>
}

type MemberDetails = { name: string; email: string; affiliation: Affiliation; phone: string }

export type AttendanceEvent = {
  id: string
  attendeePageIds: string[]
  waiverPageIds: string[]
}

type AttendanceDetails = {
  memberId: string | null
  name: string
  email: string
  affiliation: Affiliation
  phone: string
}

function asPage(value: unknown): NotionPage | null {
  if (!isRecord(value) || typeof value.id !== "string" || !isRecord(value.properties)) return null
  return { id: value.id, properties: value.properties }
}

function property(page: NotionPage, name: string): Record<string, unknown> | null {
  const value = page.properties[name]
  return isRecord(value) ? value : null
}

function plainText(value: unknown): string {
  if (!Array.isArray(value)) return ""
  return value
    .map((item) => (isRecord(item) && typeof item.plain_text === "string" ? item.plain_text : ""))
    .join("")
    .trim()
}

const richText = (content: string) => [{ type: "text", text: { content } }]
const relation = (ids: string[]) => ({ relation: ids.map((id) => ({ id })) })

function pageToMemberRecord(page: NotionPage): MemberRecord {
  const memberId = plainText(property(page, "Member ID")?.rich_text)
  const emailProperty = property(page, "Email")
  const phoneProperty = property(page, "Phone")
  const affiliationProperty = property(page, "Affiliation")
  const select = affiliationProperty && isRecord(affiliationProperty.select) ? affiliationProperty.select : null
  const generalRiskProperty = property(page, "General Risk Waiver")
  const generalRisk = generalRiskProperty && isRecord(generalRiskProperty.select) ? generalRiskProperty.select.name : null
  const affiliation = select?.name

  return {
    pageId: page.id,
    id: memberId,
    name: plainText(property(page, "Name")?.title),
    email: typeof emailProperty?.email === "string" ? emailProperty.email.trim().toLowerCase() : "",
    phone: typeof phoneProperty?.phone_number === "string" ? phoneProperty.phone_number.trim() : "",
    affiliation: isAffiliation(affiliation) ? affiliation : "",
    generalRiskWaiver: typeof generalRisk === "string" ? generalRisk : "",
  }
}


// Notion limits each integration to an average request rate (NOTION_REQUESTS_PER_SECOND). Requests
// spend from a small burst allowance that refills at that rate, so a long sync never outpaces it.
const REQUEST_BURST = 10
let requestAllowance = REQUEST_BURST
let allowanceUpdatedAt = 0

async function waitForRequestSlot(env: Env): Promise<void> {
  const rate = Number(env.NOTION_REQUESTS_PER_SECOND)
  const now = Date.now()
  requestAllowance = Math.min(REQUEST_BURST, requestAllowance + ((now - allowanceUpdatedAt) / 1000) * rate)
  allowanceUpdatedAt = now
  if (requestAllowance < 1) {
    await scheduler.wait(((1 - requestAllowance) / rate) * 1000)
    requestAllowance = 1
    allowanceUpdatedAt = Date.now()
  }
  requestAllowance -= 1
}

const RETRYABLE_STATUSES = [429, 500, 502, 503, 504]

// Tries a request up to five times, waiting as long as Notion asks (at most a minute) or 500 ms doubling, then for a
// request slot. A create that fails may still have committed, so it is retried only after a rate limit, which Notion
// rejects without processing.
async function notionRequest(env: Env, path: string, options: Options): Promise<unknown> {
  const isCreate = path === "/pages" && options.method === "POST"
  const slot = () => waitForRequestSlot(env)
  return ky(path, {
    ...options,
    prefix: NOTION_API,
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_VERSION },
    timeout: false,
    hooks: { beforeRequest: [slot], beforeRetry: [slot] },
    retry: {
      limit: 4,
      methods: ["get", "post", "patch"],
      statusCodes: RETRYABLE_STATUSES,
      afterStatusCodes: RETRYABLE_STATUSES,
      maxRetryAfter: 60_000,
      delay: (attempt) => 500 * 2 ** (attempt - 1),
      shouldRetry: ({ error }) => isHTTPError(error) ? (isCreate ? error.response.status === 429 : undefined) : !isCreate,
    },
  }).json()
}

async function queryPages(
  env: Env,
  dataSourceId: string,
  body: Record<string, unknown>,
  filterProperties: string[],
): Promise<QueryResult> {
  const query = new URLSearchParams()
  for (const name of filterProperties) query.append("filter_properties[]", name)
  const payload = await notionRequest(
    env,
    `/data_sources/${encodeURIComponent(dataSourceId)}/query?${query.toString()}`,
    {
      method: "POST",
      json: { ...body, result_type: "page" },
    },
  )
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new Error("Notion returned an invalid query response")
  }
  const nextCursor =
    payload.has_more === true && typeof payload.next_cursor === "string" ? payload.next_cursor : null
  return {
    pages: payload.results.map(asPage).filter((page): page is NotionPage => page !== null),
    nextCursor,
  }
}

// Notion creates have no idempotency key, so each created page is recorded in Durable Object storage:
// the time a create started while its outcome is unknown, then the created page's ID.
const CREATION_SETTLE_MS = 60 * 60 * 1000

async function retrievePage(env: Env, pageId: string): Promise<NotionPage | null> {
  try {
    const page = await notionRequest(env, `/pages/${pageId}`, { method: "GET" })
    return isRecord(page) && !page.in_trash && !page.archived ? asPage(page) : null
  } catch (error) {
    if (isHTTPError(error) && error.response.status === 404) return null
    throw error
  }
}

async function createPageOnce(
  env: Env,
  storage: DurableObjectStorage,
  identity: string,
  lookup: () => Promise<NotionPage | null>,
  body: Record<string, unknown>,
): Promise<{ id: string; recovered: NotionPage | null }> {
  const key = `notion-creation:${identity}`
  const reconcile = async () => {
    let page: NotionPage | null
    try {
      page = await lookup()
    } catch {
      throw unresolvedCreation(identity)
    }
    if (!page) return null
    await storage.put(key, page.id)
    return { id: page.id, recovered: page }
  }

  const marker = await storage.get<string | number>(key)
  if (typeof marker === "string") {
    // Read the page directly; database queries can briefly miss a new page.
    const page = await retrievePage(env, marker)
    if (page) return { id: page.id, recovered: page }
    // Someone deleted the page in Notion, so create it again.
  } else if (typeof marker === "number") {
    const found = await reconcile()
    if (found) return found
    // Queries catch up within minutes; a page still missing after that was never created.
    if (Date.now() - marker < CREATION_SETTLE_MS) throw unresolvedCreation(identity)
  }

  // Persist before sending so a restart cannot repeat an uncertain creation.
  await storage.put(key, Date.now())
  let created: unknown
  try {
    created = await notionRequest(env, "/pages", { method: "POST", json: body })
  } catch (error) {
    const status = isHTTPError(error) ? error.response.status : 0
    if (status >= 400 && status < 500 && status !== 408) {
      await storage.delete(key)
      throw error
    }
    const found = await reconcile()
    if (found) return found
    throw unresolvedCreation(identity)
  }
  if (!isRecord(created) || typeof created.id !== "string" || !created.id) {
    const found = await reconcile()
    if (found) return found
    throw unresolvedCreation(identity)
  }
  await storage.put(key, created.id)
  return { id: created.id, recovered: null }
}

function addRosterRecord(roster: MemberRoster, record: MemberRecord): void {
  if (roster.records.some((existing) => existing.id === record.id)) roster.duplicateIds.add(record.id)
  roster.records.push(record)
}

async function updatePage(env: Env, pageId: string, properties: Record<string, unknown>): Promise<void> {
  await notionRequest(env, `/pages/${encodeURIComponent(pageId)}`, { method: "PATCH", json: { properties } })
}

// Members added by hand in Notion have no Member ID; give them one so check-ins can match them.
async function assignMemberId(env: Env, record: MemberRecord): Promise<MemberRecord> {
  const id = createMemberId()
  await updatePage(env, record.pageId, { "Member ID": { rich_text: richText(id) } })
  return { ...record, id }
}

export async function loadMemberRoster(env: Env, { assignMissingIds = false } = {}): Promise<MemberRoster> {
  const pages: NotionPage[] = []
  let startCursor: string | null = null

  do {
    const result = await queryPages(
      env,
      env.NOTION_MEMBERS_DATA_SOURCE_ID,
      {
        page_size: 100,
        ...(startCursor ? { start_cursor: startCursor } : {}),
      },
      ["Name", "Email", "Phone", "Affiliation", "Member ID", "General Risk Waiver"],
    )
    pages.push(...result.pages)
    startCursor = result.nextCursor
  } while (startCursor)

  const roster: MemberRoster = { records: [], duplicateIds: new Set() }
  for (const page of pages) {
    const record = pageToMemberRecord(page)
    if (record.id) addRosterRecord(roster, record)
    else if (assignMissingIds) addRosterRecord(roster, await assignMemberId(env, record))
  }
  return roster
}

// The members the kiosk can search: anyone with a name or email.
export function rosterMembers(roster: MemberRoster): Member[] {
  return roster.records
    .filter((record) => record.name || record.email)
    .map(({ id, name, email, phone, affiliation }) => ({ id, name, email, phone, affiliation }))
}

export async function listMembers(env: Env): Promise<Member[]> {
  return rosterMembers(await loadMemberRoster(env))
}

function inlineRelation(
  page: NotionPage,
  name: string,
): { propertyId: string; relationIds: string[]; hasMore: boolean } {
  const relationProperty = property(page, name)
  if (!relationProperty || typeof relationProperty.id !== "string" || !Array.isArray(relationProperty.relation)) {
    throw new Error(`Notion page is missing the ${name} relation`)
  }
  return {
    propertyId: relationProperty.id,
    relationIds: relationProperty.relation.flatMap((item) =>
      isRecord(item) && typeof item.id === "string" ? [item.id] : [],
    ),
    hasMore: relationProperty.has_more === true,
  }
}

async function retrieveRelationIds(env: Env, pageId: string, propertyId: string): Promise<string[]> {
  const relationIds: string[] = []
  let cursor: string | null = null
  const encodedPropertyId = encodeURIComponent(decodeURIComponent(propertyId))

  do {
    const query = new URLSearchParams({ page_size: "100" })
    if (cursor) query.set("start_cursor", cursor)
    const payload = await notionRequest(
      env,
      `/pages/${encodeURIComponent(pageId)}/properties/${encodedPropertyId}?${query.toString()}`,
      { method: "GET" },
    )
    if (!isRecord(payload) || !Array.isArray(payload.results)) {
      throw new Error("Notion returned an invalid relation response")
    }
    for (const item of payload.results) {
      if (isRecord(item) && isRecord(item.relation) && typeof item.relation.id === "string") {
        relationIds.push(item.relation.id)
      }
    }
    cursor = payload.has_more === true && typeof payload.next_cursor === "string" ? payload.next_cursor : null
  } while (cursor)

  return relationIds
}

async function relationIds(env: Env, page: NotionPage, name: string): Promise<string[]> {
  const relation = inlineRelation(page, name)
  return relation.hasMore ? retrieveRelationIds(env, page.id, relation.propertyId) : relation.relationIds
}

const EVENT_PROPERTIES = ["Name", "Date", "Event ID", "Attendees", "Waivers Signed"]

async function eventPageById(env: Env, eventId: string): Promise<NotionPage | null> {
  const result = await queryPages(
    env,
    env.NOTION_EVENTS_DATA_SOURCE_ID,
    { page_size: 2, filter: { property: "Event ID", rich_text: { equals: eventId } } },
    EVENT_PROPERTIES,
  )
  if (result.pages.length > 1) {
    throw new RowProblem(`Expected at most one Notion event with Event ID ${eventId}, found ${result.pages.length}`)
  }
  return result.pages[0] ?? null
}

async function attendanceEvent(env: Env, page: NotionPage): Promise<AttendanceEvent> {
  return {
    id: page.id,
    attendeePageIds: await relationIds(env, page, "Attendees"),
    waiverPageIds: await relationIds(env, page, "Waivers Signed"),
  }
}

export async function findAttendanceEvent(env: Env, eventId: string): Promise<AttendanceEvent | null> {
  const page = await eventPageById(env, eventId)
  return page ? attendanceEvent(env, page) : null
}

// Notion events made before check-ins named their event have only a date, from when there was one
// event a night. The first event synced on that date takes over the page.
async function claimDatedEvent(env: Env, event: { id: string; date: string }): Promise<NotionPage | null> {
  const result = await queryPages(
    env,
    env.NOTION_EVENTS_DATA_SOURCE_ID,
    {
      page_size: 2,
      filter: { and: [{ property: "Date", date: { equals: event.date } }, { property: "Event ID", rich_text: { is_empty: true } }] },
    },
    EVENT_PROPERTIES,
  )
  if (result.pages.length > 1) {
    throw new RowProblem(`Expected at most one Notion event without an Event ID on ${event.date}, found ${result.pages.length}`)
  }
  const page = result.pages[0]
  if (!page) return null
  await updatePage(env, page.id, { "Event ID": { rich_text: richText(event.id) } })
  return page
}

// event.id is the event's ID in /manage.
export async function findOrCreateAttendanceEvent(
  env: Env,
  event: { id: string; date: string; name: string },
  storage: DurableObjectStorage,
): Promise<AttendanceEvent> {
  const existing = await eventPageById(env, event.id) ?? await claimDatedEvent(env, event)
  if (existing) return attendanceEvent(env, existing)
  const created = await createPageOnce(env, storage, `event:${event.id}`, () => eventPageById(env, event.id), {
    parent: { type: "data_source_id", data_source_id: env.NOTION_EVENTS_DATA_SOURCE_ID },
    properties: {
      Name: { title: richText(event.name) },
      Date: { date: { start: event.date } },
      "Event ID": { rich_text: richText(event.id) },
    },
  })
  return created.recovered ? attendanceEvent(env, created.recovered) : { id: created.id, attendeePageIds: [], waiverPageIds: [] }
}

function detailProperties(details: MemberDetails): Record<string, unknown> {
  return {
    Name: { title: details.name ? richText(details.name) : [] },
    Email: { email: details.email },
    Affiliation: { select: { name: details.affiliation } },
    Phone: { phone_number: details.phone || null },
  }
}

async function createMember(
  env: Env,
  attendee: { memberId: string } & MemberDetails,
  date: string,
  eventId: string,
  storage: DurableObjectStorage,
): Promise<MemberRecord> {
  const lookup = async (): Promise<NotionPage | null> => {
    const result = await queryPages(env, env.NOTION_MEMBERS_DATA_SOURCE_ID, {
      page_size: 2,
      filter: { property: "Member ID", rich_text: { equals: attendee.memberId } },
    }, ["Name", "Email", "Phone", "Affiliation", "Member ID", "General Risk Waiver"])
    if (result.pages.length > 1) throw new Error(`More than one Notion member has Member ID ${attendee.memberId}`)
    return result.pages[0] ?? null
  }
  const created = await createPageOnce(env, storage, `member:${attendee.memberId}`, lookup, {
    parent: { type: "data_source_id", data_source_id: env.NOTION_MEMBERS_DATA_SOURCE_ID },
    properties: {
      ...detailProperties(attendee),
      "Member ID": { rich_text: richText(attendee.memberId) },
      "Member Since": { date: { start: date } },
      "Events Attended": relation([eventId]),
    },
  })
  if (created.recovered) return pageToMemberRecord(created.recovered)
  return {
    pageId: created.id,
    id: attendee.memberId,
    name: attendee.name,
    email: attendee.email,
    phone: attendee.phone,
    affiliation: attendee.affiliation,
    generalRiskWaiver: "",
  }
}

export async function syncMemberAttendance(
  env: Env,
  roster: MemberRoster,
  attendee: AttendanceDetails,
  details: MemberDetails,
  date: string,
  eventId: string,
  storage: DurableObjectStorage,
): Promise<MemberRecord> {
  // A new check-in gets a fresh Member ID before the person reaches Notion, so an unknown ID falls
  // through to the email and name rules, as at the kiosk.
  let member: MemberRecord | null
  try {
    member = matchMember(roster.records, attendee)
  } catch (error) {
    if (error instanceof MemberConflict) throw new RowProblem(error.message)
    throw error
  }
  const memberId = member?.id ?? attendee.memberId
  if (memberId && roster.duplicateIds.has(memberId)) {
    throw new RowProblem(`More than one Notion member has Member ID ${memberId}`)
  }

  if (!member) {
    // Keep the generated identity stable when a create response is lost.
    const generatedIdKey = `notion-member-id:${attendee.email}`
    const newId = attendee.memberId ?? await storage.get<string>(generatedIdKey) ?? createMemberId()
    if (!attendee.memberId) await storage.put(generatedIdKey, newId)
    member = await createMember(env, { ...details, memberId: newId }, date, eventId, storage)
    addRosterRecord(roster, member)
  }

  if (
    member.name !== details.name ||
    member.email !== details.email ||
    member.affiliation !== details.affiliation ||
    member.phone !== details.phone
  ) {
    await updatePage(env, member.pageId, detailProperties(details))
    member.name = details.name
    member.email = details.email
    member.affiliation = details.affiliation
    member.phone = details.phone
  }
  return member
}

// Notion sets at most 100 related pages per request, and each write replaces the whole list. A larger
// event sets its first 100 attendees, then adds the rest through each member's two-way relation.
async function addEventToMember(env: Env, memberPageId: string, eventId: string): Promise<void> {
  const page = await retrievePage(env, memberPageId)
  if (!page) throw new Error(`Notion member page ${memberPageId} is missing`)
  const eventIds = await relationIds(env, page, "Events Attended")
  if (eventIds.includes(eventId)) return
  if (eventIds.length >= MAX_RELATION_ITEMS) {
    throw new RowProblem(`A member has attended ${eventIds.length} events, more than Notion can update in one request`)
  }
  await updatePage(env, memberPageId, { "Events Attended": relation([...eventIds, eventId]) })
}

const sameIds = (ids: string[], existing: string[]) =>
  ids.length === new Set(existing).size && ids.every((id) => existing.includes(id))

export async function syncEventAttendance(
  env: Env,
  event: AttendanceEvent,
  attendeePageIds: Iterable<string>,
): Promise<void> {
  const ids = [...new Set(attendeePageIds)]
  if (sameIds(ids, event.attendeePageIds)) return
  await updatePage(env, event.id, { Attendees: relation(ids.slice(0, MAX_RELATION_ITEMS)) })
  for (const memberPageId of ids.slice(MAX_RELATION_ITEMS)) await addEventToMember(env, memberPageId, event.id)
  event.attendeePageIds = ids
}

// Each event lists the members who signed the non-Cornell participant waiver that night.
export async function syncEventWaivers(env: Env, event: AttendanceEvent, memberPageIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(memberPageIds)]
  if (sameIds(ids, event.waiverPageIds)) return
  if (ids.length > MAX_RELATION_ITEMS) throw new RowProblem(`More than ${MAX_RELATION_ITEMS} waivers on one night`)
  await updatePage(env, event.id, { "Waivers Signed": relation(ids) })
  event.waiverPageIds = ids
}

export async function setGeneralRiskWaiver(env: Env, member: MemberRecord, academicYear: string): Promise<void> {
  if (member.generalRiskWaiver === academicYear) return
  await updatePage(env, member.pageId, { "General Risk Waiver": { select: { name: academicYear } } })
  member.generalRiskWaiver = academicYear
}
