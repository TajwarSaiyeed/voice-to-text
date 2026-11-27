import { build } from 'esbuild';
import { cp, rm } from 'node:fs/promises';

const outdir = 'dist';

await rm(outdir, { recursive: true, force: true });
await cp('public', outdir, { recursive: true });

const shared = { bundle: true, target: 'chrome120', outdir, logLevel: 'info' };

await Promise.all([
  build({ ...shared, entryPoints: ['src/background.ts', 'src/options.ts', 'src/popup.ts'], format: 'esm' }),
  build({ ...shared, entryPoints: ['src/content.ts', 'src/inject.ts'], format: 'iife' }),
]);
