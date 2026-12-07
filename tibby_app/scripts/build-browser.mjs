import { copyFile, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['browser/companion.js'],
  outfile: 'dist/companion.js',
  bundle: true,
  define: { 'process.env.EXPO_PUBLIC_BACKEND_URL': JSON.stringify(process.env.EXPO_PUBLIC_BACKEND_URL || '') },
});
await copyFile('browser/index.html', 'dist/index.html');
