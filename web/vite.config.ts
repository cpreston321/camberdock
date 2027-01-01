import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const UNUSED = 'duotone|light|thin'
const unusedWeight = new RegExp(`\\[\\s*"(?:${UNUSED})",[\\s\\S]*?\\n  \\],?`, 'g')

// Phosphor ships six drawings of every icon and the panel uses three. An icon asked for in a removed
// weight would draw nothing, so asking for one fails the build.
const iconWeights = (): Plugin => ({
  name: 'icon-weights',
  enforce: 'pre',
  transform(code, id) {
    if (/@phosphor-icons\/react\/dist\/defs\//.test(id)) {
      const kept = code.replace(unusedWeight, '')
      if (new RegExp(`"(?:${UNUSED})"`).test(kept) || !/"regular"/.test(kept)) this.error(`Cannot trim the icon in ${id}. Phosphor's file format changed.`)
      return { code: kept, map: null }
    }
    if (/\.tsx?$/.test(id) && !id.includes('node_modules') && new RegExp(`weight[^\\n]*['"](?:${UNUSED})['"]`).test(code)) this.error(`${id} uses an icon weight that the build removes. See web/vite.config.ts.`)
  },
})

const brotliCopies = (): Plugin => ({
  name: 'brotli-copies',
  apply: 'build',
  async writeBundle({ dir }) {
    const assets = join(dir!, 'assets')
    for (const name of await readdir(assets)) if (/\.(js|css|svg)$/.test(name)) await writeFile(join(assets, `${name}.br`), brotliCompressSync(await readFile(join(assets, name))))
  },
})

export default defineConfig({
  plugins: [iconWeights(), react(), tailwindcss(), brotliCopies()],
  build: {
    outDir: '../public',
    emptyOutDir: true,
    // Libraries change far less often than the app, so a deploy leaves them cached in the browser.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'icons', test: /@phosphor-icons/ },
            // Colors for code blocks, loaded with the first one.
            { name: 'highlight', test: /node_modules[\\/](shiki|@shikijs|oniguruma-\w+|regex|regex-\w+|hast-[\w-]+|@types[\\/]hast)[\\/]/ },
            // Only the command palette needs these, and it loads when first opened.
            { name: 'ui', test: /node_modules(?!.*[\\/](command-palette|createItems|[Cc]ombobox\w*|[Aa]utocomplete\w*)-)/ },
          ],
        },
      },
    },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:3999' } },
})
