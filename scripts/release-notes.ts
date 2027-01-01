// Prints the label that carries a release's notes, so a panel can show them before it downloads anything.
import { readNotes, sectionOf } from '../shared/panel-update'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const { version } = await Bun.file(join(root, 'package.json')).json()
const changelog = await Bun.file(join(root, 'CHANGELOG.md')).text()
const { notes, before } = readNotes(changelog, version)
if (!notes.length && !before.length) {
  console.error(`CHANGELOG.md has no notes under "## ${version}"`)
  process.exit(1)
}
console.log(Buffer.from(sectionOf(changelog, version).join('\n').slice(0, 24_000)).toString('base64'))
