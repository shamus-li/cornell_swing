import { StrictMode } from "react"
import { hydrateRoot } from "react-dom/client"

import App from "./App"
import type { EventSnapshot } from "./components/Events"

const schedule: EventSnapshot = JSON.parse(document.getElementById("schedule-data")!.textContent!)

hydrateRoot(
  document.getElementById("root")!,
  <StrictMode>
    <App schedule={schedule} />
  </StrictMode>,
)
