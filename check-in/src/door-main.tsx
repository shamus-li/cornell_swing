import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { startDemo } from "@shared/demo"
import Door from "./Door"
import "./index.css"

await startDemo()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Door />
  </StrictMode>
)
