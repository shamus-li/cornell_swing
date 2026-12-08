import { createCachedGoogleAccessTokenProvider, getGoogleAccessToken } from "./google"

// The one Google token every request in an isolate shares.
export const googleAccessToken = createCachedGoogleAccessTokenProvider(getGoogleAccessToken)
