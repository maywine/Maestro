import { build } from 'esbuild';
import { copyFile, cp, mkdir } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/ui/main.jsx'], outfile: 'dist/app.js', bundle: true,
  jsx: 'automatic', minify: true, legalComments: 'eof', target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
});
await copyFile('src/ui/index.html', 'dist/index.html');
await cp('assets', 'dist/assets', { recursive: true });
