import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

// The login proxy supplies a signed ID token, never an unsigned identity header.
export function oidcVerifier(issuer: string, audience: string, jwks: string, subjects: string[]) {
  if (!issuer.startsWith('https://') || !jwks.startsWith('https://') || !audience || !subjects.length)
    throw new Error('OIDC requires HTTPS issuer and JWKS URL, audience and allowed subjects')
  return verifyIdentity(issuer, audience, subjects, createRemoteJWKSet(new URL(jwks)))
}

export function verifyIdentity(issuer: string, audience: string, subjects: string[], keys: JWTVerifyGetKey) {
  return async (req: Request) => {
    const token = req.headers.get('x-camberdock-id-token')
    if (!token) return null
    try {
      const { payload } = await jwtVerify(token, keys, { issuer, audience, algorithms: ['RS256', 'ES256'], requiredClaims: ['exp', 'sub', 'iat'] })
      if (Array.isArray(payload.aud) && payload.aud.length > 1 && !payload.azp) return null
      if (payload.azp !== undefined && payload.azp !== audience) return null
      return payload.sub && subjects.includes(payload.sub) ? payload.sub : null
    } catch { return null }
  }
}
