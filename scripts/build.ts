import { packServiceInstaller } from './service-installer.ts';
import { serviceArchitectures, serviceImage } from '../src/core/serviceImage.ts';
import { build } from 'esbuild';
import { access, copyFile, cp, mkdir, readFile } from 'node:fs/promises';
if (process.argv.includes('--release')) {
  const {version} = JSON.parse(await readFile('package.json','utf8'));
  for (const arch of serviceArchitectures) {
    const file = 'release/service-images/' + version + '/' + serviceImage(version,'linux/'+arch).filename;
    await Promise.all([access(file),access(file+'.json')]).catch(() => {throw new Error('缺少发布镜像，请先运行 npm run dist:service -- '+arch);});
  }
}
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
