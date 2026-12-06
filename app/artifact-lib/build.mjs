// Build the artifact panel's libraries into app/ui/artifact/lib (not committed).
// Run: npm ci && npm run build   (CI does this before building the app)
//
// Versions are pinned in package-lock.json (with integrity hashes). Nothing here
// is fetched at run time: the app serves these files to the sandboxed artifact
// frame from inside its own binary.
import { build } from 'esbuild'
import { copyFileSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, '..', 'ui', 'artifact', 'lib')
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

await build({
  entryPoints: [join(here, 'react-runtime.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome110'],
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'none',
  outfile: join(out, 'react-runtime.js'),
  logLevel: 'warning',
})

const copies = {
  'tailwind.js': 'node_modules/@tailwindcss/browser/dist/index.global.js',
  'marked.js': 'node_modules/marked/lib/marked.umd.js',
  'highlight.js': 'node_modules/@highlightjs/cdn-assets/highlight.min.js',
  'highlight.css': 'node_modules/@highlightjs/cdn-assets/styles/github-dark.min.css',
  'mermaid.js': 'node_modules/mermaid/dist/mermaid.min.js',
}
for (const [name, from] of Object.entries(copies)) copyFileSync(join(here, from), join(out, name))

for (const name of ['react-runtime.js', ...Object.keys(copies)]) {
  console.log(`${name.padEnd(18)} ${(statSync(join(out, name)).size / 1024).toFixed(0).padStart(6)} KB`)
}
