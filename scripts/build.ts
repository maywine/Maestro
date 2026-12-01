import { packServiceInstaller } from './service-installer.ts';
import { build } from 'esbuild';
import { copyFile, cp, mkdir } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/ui/main.tsx'], outfile: 'dist/app.js', bundle: true,
  jsx: 'automatic', minify: true, legalComments: 'eof', target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
});
await copyFile('src/ui/index.html', 'dist/index.html');
await cp('assets', 'dist/assets', { recursive: true });
await build({
  entryPoints: ['src/desktop/main.ts'], outfile: 'dist/desktop/main.mjs', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', external: ['electron'],
});
await build({
  entryPoints: ['src/desktop/preload.cts'], outfile: 'dist/desktop/preload.cjs', bundle: true,
  platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
});

await copyFile('scripts/maintenance.py', 'dist/maintenance.py');
packServiceInstaller('dist/maestro-service.tar.gz');
await copyFile('src/core/project-action.py', 'dist/desktop/project-action.py');
