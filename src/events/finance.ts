import { academicYearStart } from './model'

// Shared by the worker and /manage.
// square is the connected Square account's business name. reader is where door card charges go first, and terminal
// is the Square Terminal: paired, a device code an officer is entering, or none.
export type CardReader = 'terminal' | 'phone'
export type SquareFeed = { square: string | null; reader: CardReader; terminal: 'paired' | { code: string; pairBy: string } | null }

// The Balance Sheet's numbers, in dollars. check is another record of the account, and how much more it shows.
export type FinanceAccount = { name: string; start: number; moneyIn: number; moneyOut: number; balance: number; check: { source: string; difference: number } | null }
// grant is the part of spent paid from GPSA.
export type FinanceEvent = { id: string; name: string; date: string; earned: number; spent: number; grant: number }
// How a GPSA or Outside Funding row compares with the latest CampusGroups export. only-campusgroups rows aren't on the Balance Sheet.
export type TransactionStatus = "in-campusgroups" | "not-in-campusgroups" | "after-export" | "only-campusgroups"
// One movement of money, in dollars: money in is positive, and fee is what Square kept.
export type Transaction = { id: string; date: string; description: string; account: string; eventId: string | null; eventName: string | null; amount: number; fee: number; status: TransactionStatus | null }
// A row the treasurer entered, which an officer links to an event. The site's rows already know theirs.
export const isTreasurerRow = (item: Transaction) => item.id.startsWith("sheet-")
export type EventOption = { id: string; title: string; date: string }
export type FinanceOverview = { accounts: FinanceAccount[]; events: FinanceEvent[]; transactions: Transaction[]; eventOptions: EventOption[]; campusGroupsUploadedAt: string | null }
export type CampusGroupsRow = { source: string; amount: string; paymentStatus: string; item: string; date: string }

// A ticket from the door. paid is in dollars, after any refund. A card sale is paid through Square and can't be edited here.
export type DoorTicketSold = { name: string; paid: number; method: "card" | "cash" | "free" | "waived" }

// One event's money and who came. attendance is a headcount for events from before check-ins named their event.
export type EventActivity = {
  attendance: number | null
  tickets: { name: string; count: number; amount: number }[]
  transactions: Transaction[]
  checkins: { name: string; email: string; memberId: string; time: string; ticket: DoorTicketSold | null }[]
}

// "2026–27": the club's year runs August through July.
export function clubYear(date: string): string {
  const start = Number(academicYearStart(date).slice(0, 4))
  return `${start}–${String(start + 1).slice(2)}`
}
