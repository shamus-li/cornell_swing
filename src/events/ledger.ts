import { sheets } from '../../check-in/worker/google'
import { googleAccessToken } from '../../check-in/worker/google-token'
import { toSheetSerial } from '../lib/dates'
import { academicYearStart } from './model'

// Rows the site owns on the Balance Sheet's Transaction History tab. Hidden column H holds the event's ID, or
// payments-<date> for a day's payments outside an event. An ID and source together name one row, so writing
// them again updates that row wherever it now sits, even after the treasurer sorts the tab.
export type LedgerRow = {
  id: string
  date: string
  source: 'Square' | 'Cash'
  description: string
  amount: number
}

const TAB = "'Transaction History'"
const balanceSheet = async (env: Env) => sheets(env.FINANCE_SPREADSHEET_ID, await googleAccessToken(env))
const serial = (date: string) => toSheetSerial(Date.parse(`${date}T00:00:00Z`))

// The tab's Year column: "26-27" runs from August 2026 through July 2027.
export function fiscalYear(date: string): string {
  const start = Number(academicYearStart(date).slice(2, 4))
  return `${start}-${start + 1}`
}

// The sheet leaves a blank amount for a row someone set up ahead of an event.
const isBlank = (cell: unknown) => cell === undefined || cell === null || cell === ''

// Writes each row, then removes the site's rows that have reached zero, like a full refund. Only rows with an ID
// and a Square or Cash source are the site's; a total that reaches zero never adds a row.
export async function upsertLedgerRows(env: Env, rows: LedgerRow[]): Promise<void> {
  const sheet = await balanceSheet(env)
  const { valueRanges } = await sheet.batchGet(['B', 'C', 'D', 'H'].map(column => `${TAB}!${column}:${column}`), { valueRenderOption: 'UNFORMATTED_VALUE' })
  const [dates, amounts, sources, ids] = valueRanges.map(range => range.values ?? [])
  const key = (id: unknown, source: unknown) => `${String(id ?? '')}|${String(source ?? '')}`
  const rowOf = new Map(ids.map((row, index) => [key(row[0], sources[index]?.[0]), index + 1]))
  const totals = new Map(rows.map(row => [key(row.id, row.source), row.amount]))
  let next = Math.max(dates.length, ids.length) + 1
  // Column G stays with the treasurer for notes.
  const data = rows.filter(row => row.amount).flatMap(row => {
    const at = rowOf.get(key(row.id, row.source)) ?? next++
    return [
      { range: `${TAB}!A${at}:F${at}`, values: [[fiscalYear(row.date), serial(row.date), row.amount, row.source, 'Y', row.description]] },
      { range: `${TAB}!H${at}`, values: [[row.id]] },
    ]
  })
  if (data.length) await sheet.batchUpdateValues(data)
  const zeroed = ids.flatMap((row, index) => {
    const source = sources[index]?.[0]
    if (!row[0] || (source !== 'Square' && source !== 'Cash') || isBlank(amounts[index]?.[0])) return []
    return (totals.get(key(row[0], source)) ?? Number(amounts[index][0])) === 0 ? [index] : []
  })
  if (!zeroed.length) return
  const { sheets: tabs } = await sheet.metadata<{ sheets: { properties: { sheetId: number; title: string } }[] }>('sheets.properties(sheetId,title)')
  const sheetId = tabs.find(({ properties }) => `'${properties.title}'` === TAB)!.properties.sheetId
  // From the bottom up, so removing a row doesn't move the ones still to remove.
  await sheet.batchUpdate(zeroed.reverse().map(index => ({ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: index, endIndex: index + 1 } } })))
}

// Hidden column I links one of the treasurer's rows to an event, and an empty ID removes the link.
export async function linkLedgerRow(env: Env, row: number, eventId: string): Promise<void> {
  await (await balanceSheet(env)).batchUpdateValues([{ range: `${TAB}!I${row}`, values: [[eventId]] }])
}

// Rows from elsewhere that belong to the treasurer once added, so they get no ID. An unfinished one is marked Incomplete.
export async function appendLedgerRows(env: Env, rows: { date: string; amount: number; source: string; complete: boolean; description: string }[]): Promise<void> {
  if (!rows.length) return
  const sheet = await balanceSheet(env)
  const { valueRanges } = await sheet.batchGet(['B', 'H'].map(column => `${TAB}!${column}:${column}`))
  const first = Math.max(...valueRanges.map(range => range.values?.length ?? 0)) + 1
  await sheet.batchUpdateValues(rows.map((row, index) => ({ range: `${TAB}!A${first + index}:F${first + index}`, values: [[fiscalYear(row.date), serial(row.date), row.amount, row.source, row.complete ? 'Y' : 'Incomplete', row.description]] })))
}
