import { build } from 'esbuild'

await build({
  entryPoints: { index: 'src/index.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  // DSH supplies its own packages at runtime.
  external: ['@deepseek-ai/*'],
  logLevel: 'info',
})
