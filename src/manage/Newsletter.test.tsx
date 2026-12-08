import { renderToString } from "react-dom/server"
import { expect, it } from "vitest"
import { todayInNewYork, type EventRecord } from "../events/model"
import { Newsletter } from "./Newsletter"

it("offers a multi-day event that has already started", () => {
  const day = (offset: number) => new Date(Date.parse(todayInNewYork()) + offset * 86_400_000).toISOString().slice(0, 10)
  const weekend: EventRecord = { id: "a", kind: "special", title: "Workshop Weekend", date: day(-1), startTime: "19:15", endTime: "22:00", moreDays: [{ date: day(1), startTime: "10:30", endTime: "17:00" }], lastDate: day(1), location: "Flynn Hall", city: "Ithaca", styles: ["Swing"], description: "", published: true, updatedAt: "" }
  expect(renderToString(<Newsletter events={[weekend]} outside={[]} />)).toContain("Workshop Weekend")
})
