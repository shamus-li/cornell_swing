import { env } from "cloudflare:workers"
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test"

import { handleApiRequest } from "../worker"

// Calls the kiosk API as the runtime does, then waits for the work it left running after the response.
export async function callApi(request: Request, testEnv: Env = env): Promise<Response> {
  const ctx = createExecutionContext()
  const response = await handleApiRequest(request, testEnv, ctx)
  await waitOnExecutionContext(ctx)
  return response
}
