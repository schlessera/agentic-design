import { DesignClient } from '../sdk/client'

// Only top-level Studio pages marked by a server or client gateway use this key.
// Ordinary task links and embedded workspaces keep their tab-scoped credentials.
export const serverKey = 'design.server.session'

export function forgetBrowser(gateway: boolean) {
  sessionStorage.removeItem(serverKey)
  if (!gateway) localStorage.removeItem(serverKey)
}

export async function serverClient(code: string | null, gateway: boolean, expired: () => void) {
  let storage = gateway || sessionStorage.getItem(serverKey) ? sessionStorage : localStorage
  if (code) {
    const pairing = await new DesignClient(location.origin, '').call<{token:string; temporary?:boolean}>('workspace.pair', {code})
    if (!pairing.token) throw new Error('The server did not return a browser session.')
    storage = gateway || pairing.temporary ? sessionStorage : localStorage
    storage.setItem(serverKey, pairing.token)
    if (storage !== sessionStorage) sessionStorage.removeItem(serverKey)
  }
  const token = storage.getItem(serverKey)
  if (!token) return
  return new DesignClient(location.origin, token, () => {
    // A previous request may finish after a new invitation was accepted.
    if (storage.getItem(serverKey) !== token) return
    storage.removeItem(serverKey)
    expired()
  })
}
