import { build } from 'esbuild'

await build({
  // Two bundle rows: the relay itself and Lookout (see cordis.patch.yml).
  entryPoints: { index: 'src/index.ts', lookout: 'src/lookout.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  // DSH supplies its own packages at runtime; `ws`, Readability and linkedom are bundled in.
  external: ['@deepseek-ai/*'],
  banner: { js: "import { createRequire as __jarvisCreateRequire } from 'node:module'; const require = __jarvisCreateRequire(import.meta.url);" },
  logLevel: 'info',
})
