import { cloudflareAccess } from './cloudflare'
import { readAccess, writeAccess } from './sign-in'

// Run by `camberdock uninstall` inside the panel's container, with the Cloudflare token on standard input.
const dataDir = process.env.DATA_DIR || '/data'
const saved = readAccess(dataDir)
if (saved) {
  try {
    const api = process.env.CLOUDFLARE_API_URL || 'https://api.cloudflare.com/client/v4'
    const gone = await cloudflareAccess((await Bun.stdin.text()).trim(), { api }).remove(saved.host)
    // Without its application nobody could sign in, so a panel installed again starts with its password.
    writeAccess(dataDir, null)
    console.log(gone.length ? gone.join('\n') : 'Nothing was left there')
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}
