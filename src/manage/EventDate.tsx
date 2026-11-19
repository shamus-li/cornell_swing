import { formatEventDate, formatEventDayRange, formatEventLocation, formatEventTime, type EventRecord } from "../events/model"

export const DraftBadge = () => <span className="status-badge">Draft</span>

// "Sat · 6:15–10:00 PM · Willard Straight Hall", leaving out parts that are not announced yet.
// An event running several days shows its dates without times.
export function eventSummary(event: EventRecord): string {
  if (event.moreDays?.length) return [formatEventDayRange(event), (event.location || event.room) && formatEventLocation(event)].filter(Boolean).join(" · ")
  const details = [event.startTime && formatEventTime(event), (event.location || event.room) && formatEventLocation(event)].filter(Boolean)
  if (!details.length) return "Time and place to be announced"
  return [event.date && formatEventDate(event.date, { weekday: "short" }), ...details].filter(Boolean).join(" · ")
}
