import { useLayoutEffect, useRef } from "react"

import { demoOptions, endDemo } from "@shared/demo"
import { Button } from "./button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select"

const kioskScenarios = [
  { value: "", label: "Free event" },
  { value: "priced", label: "Paid event" },
  { value: "priced,terminal", label: "Paid event with Terminal" },
  { value: "priced,terminal,declined", label: "Card not accepted" },
  { value: "priced,terminal,unreachable", label: "Terminal not answering" },
  { value: "events", label: "Several events today" },
  { value: "waiver-changed", label: "Waiver form changed" },
  { value: "waiver-down", label: "Waiver site down" },
  { value: "waiver-refuses", label: "Waiver not accepted" },
  { value: "offline", label: "No connection" },
]

// Stays on screen for the whole demo, so nobody takes it for the real page.
export function DemoBar() {
  const { pathname } = window.location
  const bar = useRef<HTMLDivElement>(null)
  // Lifts the event editor's Save row, which also sticks to the bottom.
  useLayoutEffect(() => document.documentElement.style.setProperty("--demo-bar-height", `${bar.current!.offsetHeight}px`), [])
  return (
    <div ref={bar} className="sticky bottom-0 z-40 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 border-t border-border bg-muted px-4 py-2 text-sm text-foreground">
      <span><strong className="font-semibold">Demo</strong> · Nothing is saved</span>
      {pathname === "/check-in/" && (
        // Radix reserves the empty value for "nothing chosen".
        <Select value={demoOptions().join() || "free"} onValueChange={(value) => window.location.assign(`${pathname}?demo=${value === "free" ? "" : value}`)}>
          <SelectTrigger aria-label="Scenario" className="bg-background"><SelectValue /></SelectTrigger>
          <SelectContent>
            {kioskScenarios.map(({ value, label }) => <SelectItem key={value} value={value || "free"}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
      <Button variant="outline" onClick={() => { endDemo(); window.location.assign(pathname) }}>Exit</Button>
    </div>
  )
}
