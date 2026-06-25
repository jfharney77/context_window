// Per-panel API context. Each Viewer provides its own session-scoped `api`
// (from makeApi), so child components fetch against that panel's backend session
// instead of a single global one. Components call `useApi()` to get it; rendered
// outside a provider (e.g. global tabs) they transparently fall back to the
// default-session client, matching the pre-multi-viewer behaviour.
import { createContext, useContext } from 'react'
import { makeApi } from './session.js'

const ApiContext = createContext(null)

export function ApiProvider({ api, children }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
}

export function useApi() {
  return useContext(ApiContext) || makeApi()
}
