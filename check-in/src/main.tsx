import { StrictMode } from "react"
import { createRoot } from "react-dom/client"

import { startDemo } from "@shared/demo"
import App from "./App"
import "./index.css"

await startDemo()

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
)
