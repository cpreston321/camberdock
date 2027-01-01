export type AccessDomain = { name: string; accountId: string; account: string }
export type AccessConnected = { domains: AccessDomain[]; needsZeroTrust: { account: string; url: string }[] }
export type AccessStatus = { state: 'off' | 'trial' | 'on'; host: string | null; emails: string[]; ready: boolean; canMove: boolean }
