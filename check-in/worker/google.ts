import ky, { isHTTPError, type Options, type RetryOptions } from "ky"
import { importPKCS8, SignJWT } from "jose"
import { dateKeyInTimeZone, fromSheetSerial, timeZoneParts, toSheetSerial } from "../../src/lib/dates"

export { dateKeyInTimeZone }

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets"
const ACCESS_TOKEN_CACHE_MS = 50 * 60 * 1000
// The tab that logs each non-Cornell participant waiver signed at the kiosk.
const WAIVER_SHEET_NAME = "Waivers"

type SheetValue = string | number | boolean | null

export type CheckinRow = {
  rowNumber: number
  timestamp: SheetValue
  name: string
  email: string
  affiliation: string
  memberId: string
  phone: string
  // Empty on rows from before check-ins named their event, and on rows officers add by hand.
  eventId: string
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function sheetValue(value: unknown): SheetValue {
  if (value === "") return null
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value
  }
  return null
}

export async function getGoogleAccessToken(env: Pick<Env, "GOOGLE_PRIVATE_KEY" | "GOOGLE_SERVICE_ACCOUNT_EMAIL">, signal?: AbortSignal): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const key = await importPKCS8(env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"), "RS256")
  const assertion = await new SignJWT({ scope: SHEETS_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(env.GOOGLE_SERVICE_ACCOUNT_EMAIL)
    .setAudience(GOOGLE_TOKEN_URL)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(key)

  const response = await ky.post(GOOGLE_TOKEN_URL, {
    signal,
    retry: 0,
    timeout: false,
    throwHttpErrors: false,
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  })
  const { access_token } = await response.json<{ access_token?: unknown }>()
  if (!response.ok || typeof access_token !== "string") throw new Error(`Google authentication failed with ${response.status}`)
  return access_token
}

// Reuses a token until shortly before it expires, or until the credentials change. Refreshes are not
// shared between callers: a stateless Worker must never await another request's pending I/O.
export function createCachedGoogleAccessTokenProvider(
  fetchAccessToken: typeof getGoogleAccessToken,
  now = () => Date.now(),
): typeof getGoogleAccessToken {
  let cached: { email: string; key: string; token: string; expiresAt: number } | null = null

  return async (env, signal) => {
    if (cached && cached.email === env.GOOGLE_SERVICE_ACCOUNT_EMAIL && cached.key === env.GOOGLE_PRIVATE_KEY && cached.expiresAt > now()) return cached.token
    const requestedAt = now()
    const token = await fetchAccessToken(env, signal)
    cached = { email: env.GOOGLE_SERVICE_ACCOUNT_EMAIL, key: env.GOOGLE_PRIVATE_KEY, token, expiresAt: requestedAt + ACCESS_TOKEN_CACHE_MS }
    return token
  }
}

function quoteSheetTitle(title: string): string {
  return `'${title.replaceAll("'", "''")}'`
}

function sheetRange(env: Env, a1Range: string): string {
  return `${quoteSheetTitle(env.GOOGLE_SHEET_NAME)}!${a1Range}`
}

type ValueRange = { values?: unknown[][] }

// One spreadsheet in the Sheets API. Requests go out once, with no time limit, unless the options say otherwise. A
// refusal names only the method and status, since some messages reach the manager.
export function sheets(spreadsheetId: string, token: string, options: Options = {}) {
  const id = encodeURIComponent(spreadsheetId)
  const api = ky.create({
    prefix: "https://sheets.googleapis.com/v4/spreadsheets",
    headers: { Authorization: `Bearer ${token}` },
    retry: 0,
    timeout: false,
    hooks: { beforeError: [({ error }) => isHTTPError(error) ? new Error(`Google Sheets ${error.request.method} failed with ${error.response.status}`, { cause: error }) : error] },
    ...options,
  })
  const values = (range: string) => `${id}/values/${encodeURIComponent(range)}`
  // RAW writes text such as "26-27" as typed, and never runs it as a formula.
  const raw = { valueInputOption: "RAW" }
  return {
    metadata: <T>(fields: string) => api.get(id, { searchParams: { fields } }).json<T>(),
    values: (range: string, searchParams?: Record<string, string>) => api.get(values(range), { searchParams }).json<ValueRange>(),
    batchGet: (ranges: string[], searchParams: Record<string, string> = {}) =>
      api.get(`${id}/values:batchGet`, { searchParams: [...ranges.map((range) => ["ranges", range]), ...Object.entries(searchParams)] }).json<{ valueRanges: ValueRange[] }>(),
    update: (range: string, rows: unknown[][]) => api.put(values(range), { searchParams: raw, json: { majorDimension: "ROWS", values: rows } }),
    append: (range: string, rows: unknown[][]) => api.post(`${values(range)}:append`, { searchParams: { ...raw, insertDataOption: "INSERT_ROWS" }, json: { majorDimension: "ROWS", values: rows } }),
    batchUpdateValues: (data: { range: string; values: unknown[][] }[]) => api.post(`${id}/values:batchUpdate`, { json: { ...raw, data } }),
    batchUpdate: (requests: unknown[]) => api.post(`${id}:batchUpdate`, { json: { requests } }),
  }
}

const RETRYABLE_STATUSES = [429, 500, 502, 503, 504]
// Sheets is now and then briefly unavailable or rate limited, so the check-in sheet tries a request up to four times,
// waiting as long as Google asks or 300 ms doubling with jitter, at most 10 s. A request that got no answer isn't
// sent again, since an append may have gone through.
const CHECKIN_RETRY: RetryOptions = {
  limit: 3,
  methods: ["get", "put", "post"],
  statusCodes: RETRYABLE_STATUSES,
  afterStatusCodes: RETRYABLE_STATUSES,
  maxRetryAfter: 10_000,
  backoffLimit: 10_000,
  delay: (attempt) => 300 * 2 ** (attempt - 1) + Math.random() * 300,
  shouldRetry: ({ error }) => isHTTPError(error) ? undefined : false,
}
const checkinSheet = (env: Env, accessToken: string) => sheets(env.GOOGLE_SPREADSHEET_ID, accessToken, { retry: CHECKIN_RETRY })
const SERIAL_VALUES = { valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER" }

export async function readCheckins(env: Env, accessToken: string): Promise<CheckinRow[]> {
  const { values = [] } = await checkinSheet(env, accessToken).values(sheetRange(env, "A2:G"), SERIAL_VALUES)
  return values.map((source, index) => ({
    rowNumber: index + 2,
    timestamp: sheetValue(source[0]),
    name: stringValue(source[1]).trim(),
    email: stringValue(source[2]).trim().toLowerCase(),
    phone: stringValue(source[3]).trim(),
    affiliation: stringValue(source[4]),
    memberId: stringValue(source[5]).trim(),
    eventId: stringValue(source[6]).trim(),
  }))
}

// Each row's timestamp and Member ID, which together identify a kiosk check-in.
export async function readCheckinIds(env: Env, accessToken: string): Promise<Set<string>> {
  const { valueRanges } = await checkinSheet(env, accessToken).batchGet([sheetRange(env, "A2:A"), sheetRange(env, "F2:F")], SERIAL_VALUES)
  const [timestamps, memberIds] = valueRanges.map(({ values = [] }) => values.map((row) => sheetValue(row[0])))
  return new Set(timestamps.map((timestamp, index) => checkinId(timestamp, stringValue(memberIds?.[index]).trim())))
}

export const checkinId = (timestamp: SheetValue, memberId: string) => JSON.stringify([timestamp, memberId])

type SheetProperties = { sheetId: number; title: string }

async function listSheets(env: Env, accessToken: string): Promise<SheetProperties[]> {
  const { sheets } = await checkinSheet(env, accessToken).metadata<{ sheets: { properties: SheetProperties }[] }>("sheets.properties(sheetId,title)")
  return sheets.map(({ properties }) => properties)
}

export async function sortCheckins(env: Env, accessToken: string): Promise<void> {
  const sheets = await listSheets(env, accessToken)
  const sheet = sheets.find((candidate) => candidate.title === env.GOOGLE_SHEET_NAME)
  if (!sheet) throw new Error(`Google Sheet ${env.GOOGLE_SHEET_NAME} was not found`)

  await checkinSheet(env, accessToken).batchUpdate([
    {
      sortRange: {
        range: {
          sheetId: sheet.sheetId,
          startRowIndex: 1,
          startColumnIndex: 0,
          endColumnIndex: 7,
        },
        sortSpecs: [{ dimensionIndex: 0, sortOrder: "DESCENDING" }],
      },
    },
  ])
}

export function timestampForSheet(timestamp: number, timeZone: string): number {
  const { year, month, day, hour, minute, second } = timeZoneParts(timestamp, timeZone)
  return toSheetSerial(Date.UTC(year, month - 1, day, hour, minute, second))
}

export function dateKeyForSheetTimestamp(timestamp: SheetValue): string | null {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return null
  return new Date(fromSheetSerial(timestamp)).toISOString().slice(0, 10)
}

// A kiosk check-in, with its timestamp already in Sheet form.
export type CheckinEntry = {
  timestamp: number
  memberId: string
  name: string
  email: string
  affiliation: string
  phone: string
  eventId: string
}

export async function appendCheckins(env: Env, accessToken: string, entries: CheckinEntry[]): Promise<void> {
  await checkinSheet(env, accessToken).append(sheetRange(env, "A1:G1"), entries.map((entry) => [
    entry.timestamp,
    entry.name,
    entry.email,
    entry.phone,
    entry.affiliation,
    entry.memberId,
    entry.eventId,
  ]))
}

// The Sheet can be sorted or edited while the sync runs, so confirm the row still holds the same
// check-in before writing to it by number.
export async function updateCheckinRow(
  env: Env,
  accessToken: string,
  row: CheckinRow,
  values: { name: string; email: string; affiliation: string; memberId: string; phone: string },
): Promise<void> {
  const sheet = checkinSheet(env, accessToken)
  const cells = (await sheet.values(sheetRange(env, `A${row.rowNumber}:F${row.rowNumber}`), SERIAL_VALUES)).values?.[0] ?? []
  if (sheetValue(cells[0]) !== row.timestamp || stringValue(cells[2]).trim().toLowerCase() !== row.email) {
    throw new Error(`Check-in row ${row.rowNumber} changed while syncing`)
  }
  await sheet.update(sheetRange(env, `B${row.rowNumber}:F${row.rowNumber}`), [
    [values.name, values.email, values.phone, values.affiliation, values.memberId],
  ])
}

// eventId is empty on waivers from before they named their event.
export type WaiverRow = { timestamp: SheetValue; name: string; email: string; eventId: string }

export async function readWaivers(env: Env, accessToken: string): Promise<WaiverRow[]> {
  const { values = [] } = await checkinSheet(env, accessToken).values(`${quoteSheetTitle(WAIVER_SHEET_NAME)}!A2:G`, SERIAL_VALUES)
  return values.map((source) => ({
    timestamp: sheetValue(source[0]),
    name: stringValue(source[1]).trim(),
    email: stringValue(source[2]).trim().toLowerCase(),
    eventId: stringValue(source[6]).trim(),
  }))
}

export async function appendWaiver(
  env: Env,
  accessToken: string,
  signer: { name: string; email: string; phone: string; eventName: string; responseId: string; eventId: string },
  timestamp: number,
): Promise<void> {
  const sheet = (await listSheets(env, accessToken)).find((candidate) => candidate.title === WAIVER_SHEET_NAME)
  if (!sheet) throw new Error(`Google Sheet ${WAIVER_SHEET_NAME} was not found`)
  const text = (value: string) => ({ userEnteredValue: { stringValue: value } })

  // The timestamp stays a date serial so reads can compare it, with the format Sheets uses for form responses.
  await checkinSheet(env, accessToken).batchUpdate([
    {
      appendCells: {
        sheetId: sheet.sheetId,
        fields: "userEnteredValue,userEnteredFormat.numberFormat",
        rows: [
          {
            values: [
              {
                userEnteredValue: { numberValue: timestampForSheet(timestamp, env.TIME_ZONE) },
                userEnteredFormat: { numberFormat: { type: "DATE_TIME", pattern: "yyyy-mm-dd h:mm:ss AM/PM" } },
              },
              text(signer.name),
              text(signer.email),
              text(signer.phone),
              text(signer.eventName),
              text(signer.responseId),
              text(signer.eventId),
            ],
          },
        ],
      },
    },
  ])
}
