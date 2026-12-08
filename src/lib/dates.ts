const DAY_MS = 86_400_000
const formats = new Map<string, Intl.DateTimeFormat>()

// The calendar date and clock time of an instant in a time zone, as numbers.
export function timeZoneParts(timestamp: number, timeZone: string): Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', number> {
  let format = formats.get(timeZone)
  if (!format) formats.set(timeZone, format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }))
  return Object.fromEntries(format.formatToParts(timestamp).filter(part => part.type !== 'literal').map(part => [part.type, Number.parseInt(part.value, 10)])) as ReturnType<typeof timeZoneParts>
}

const pad = (value: number, length = 2) => value.toString().padStart(length, '0')

// YYYY-MM-DD in the time zone.
export function dateKeyInTimeZone(timestamp: number, timeZone: string): string {
  const { year, month, day } = timeZoneParts(timestamp, timeZone)
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`
}

// Google Sheets writes dates as days since 1899-12-30.
export const toSheetSerial = (ms: number) => ms / DAY_MS + 25_569
export const fromSheetSerial = (serial: number) => Date.UTC(1899, 11, 30) + serial * DAY_MS
