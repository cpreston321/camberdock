import { serveDemo } from '../server/setup/boot'
// Isolated preview of a simulated fleet. No production config, external services or credentials.
const port = Number(process.env.DEMO_PORT || 43989)
serveDemo({ port, hostname: '127.0.0.1' })
console.log(`Camberdock demo at http://127.0.0.1:${port}. Simulated instances only.`)
