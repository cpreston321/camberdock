import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { removeTempDirs, root, tempDir } from './panel-harness'

afterAll(removeTempDirs)

// install.sh without its last line, with Docker, systemd and the terminal stood in for. The panel is stopped:
// `compose exec` fails, and only a new container can read the data volume, which is a folder here.
async function uninstall({ files = {} as Record<string, string>, readable = true, token = '' }) {
  const dir = await tempDir()
  const data = join(dir, 'volume')
  await mkdir(data)
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(data, name, '..'), { recursive: true })
    await writeFile(join(data, name), text)
  }
  await writeFile(join(dir, 'docker-compose.yaml'), 'services: {}\n')
  await writeFile(join(dir, '.env'), 'CAMBERDOCK_IMAGE=camberdock:test\n')
  const script = join(dir, 'install.sh')
  await writeFile(script, (await readFile(join(root, 'install.sh'), 'utf8')).replace(/^main "\$@"$/m, ''))
  const run = `
    . "${script}"
    ROUTES="$DIR" UNITS="$DIR"
    docker() {
      echo "$*" >> "$DIR/docker.log"
      case "$1 $2" in
        'compose exec') return 1 ;;
        'run --rm')
          ${readable ? '' : 'return 125'}
          local script="\${@: -1}"
          case "$script" in *remove.ts*) cat > "$DIR/token"; echo removed; return 0 ;; esac
          sh -c "\${script//\\/data/$DIR/volume}" ;;
      esac
    }
    systemctl() { :; }
    running() { return 1; }
    ask() { case "$1" in Remove*) echo y ;; *) echo "$1" >&2 ;; esac; }
    ask_secret() { printf '%s' "${token}"; }
    uninstall
  `
  const proc = Bun.spawn(['bash', '-c', run], { env: { PATH: process.env.PATH!, CAMBERDOCK_DIR: dir, CAMBERDOCK_COMMAND: join(dir, 'camberdock') }, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  expect({ code, err: code ? err : '' }).toEqual({ code: 0, err: '' })
  const log = await readFile(join(dir, 'docker.log'), 'utf8')
  return { out, asked: err, log, sent: await readFile(join(dir, 'token'), 'utf8').catch(() => '') }
}

const access = { 'access.json': '{"team":"t","aud":"a","host":"panel.example.com"}' }

describe('uninstall while the panel is stopped', () => {
  test('counts the backups in the volume and keeps them unless told otherwise', async () => {
    const { out, asked, log } = await uninstall({ files: { 'backups/a/1.zip': 'x', 'backups/b/2.zip': 'x' } })
    expect(out).toContain('The panel holds 2 backups of your instances')
    expect(asked).toContain('Delete those too?')
    expect(log).toContain('compose down --remove-orphans')
    expect(log).not.toContain('--volumes')
    expect(out).not.toContain('Cloudflare')
  })

  test('says so when there are none', async () => {
    expect((await uninstall({})).out).toContain('its settings, and no backups')
  })

  test('says it could not look, and keeps the data', async () => {
    const { out, log } = await uninstall({ readable: false })
    expect(out).toContain('It may hold backups')
    expect(out).not.toContain('no backups')
    expect(out).toContain('may still be in Cloudflare')
    expect(log).not.toContain('--volumes')
  })

  test('still knows about the Cloudflare sign-in', async () => {
    expect((await uninstall({ files: access })).out).toContain('Left in Cloudflare')
    const removed = await uninstall({ files: access, token: 'cf-token' })
    expect(removed.sent).toBe('cf-token')
    expect(removed.out).toContain('Removed from Cloudflare: removed')
  })
})

// smoke.sh against an image that is a folder, with the programs it runs inside stood in for.
test('the image check fails when an installer file is missing', async () => {
  const dir = await tempDir()
  const bin = join(dir, 'bin')
  await mkdir(bin)
  const stubs = {
    docker: `#!/bin/sh
[ "$1 $3 $4" = "exec sh -ec" ] || { [ "$1" != run ] || echo id; exit 0; }
PATH="${bin}:$PATH" sh -ec "$(printf '%s' "$5" | sed -e "s|/app/|$APP/|g" -e "s|/data|$APP|g")"
`,
    curl: `#!/bin/sh
case "$*" in *http_code*) printf 401 ;; *) echo '"storage":"local" Camberdock' ;; esac
`,
    convex: '#!/bin/sh\n',
    generate_key: '#!/bin/sh\n',
  }
  for (const [name, text] of Object.entries(stubs)) {
    await writeFile(join(bin, name), text)
    await chmod(join(bin, name), 0o755)
  }
  const smoke = async (names: string[]) => {
    const app = await tempDir()
    for (const name of names) await writeFile(join(app, name), 'x')
    return Bun.spawn(['sh', 'scripts/smoke.sh'], { cwd: root, env: { PATH: `${bin}:${process.env.PATH}`, APP: app }, stdout: 'ignore', stderr: 'ignore' }).exited
  }
  const all = ['docker-compose.yaml', 'compose.install.yaml', 'install.sh']
  expect(await smoke(all)).toBe(0)
  for (const missing of all) expect(await smoke(all.filter((name) => name !== missing))).not.toBe(0)
})
