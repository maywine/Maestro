import { packServiceInstaller } from './service-installer.ts';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { copyFile, cp, mkdir, readFile } from 'node:fs/promises';
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['src/ui/main.tsx'], outfile: 'dist/app.js', bundle: true,
  jsx: 'automatic', minify: true, legalComments: 'eof', target: 'es2022',
  define: { 'process.env.NODE_ENV': '"production"' },
});
await build({entryPoints:['src/ui/Terminal.tsx'],outfile:'dist/terminal.js',bundle:true,jsx:'automatic',target:'es2022',minify:true});
await build({entryPoints:['src/desktop/terminal-preload.cts'],outfile:'dist/desktop/terminal-preload.cjs',bundle:true,platform:'node',external:['electron']});
await copyFile('src/ui/terminal.html','dist/terminal.html');
await copyFile('src/ui/index.html', 'dist/index.html');
await cp('assets', 'dist/assets', { recursive: true });
await build({
  entryPoints: ['src/desktop/main.ts'], outfile: 'dist/desktop/main.mjs', bundle: true,
  platform: 'node', format: 'esm', target: 'node22', external: ['electron', 'original-fs'],
});
await build({
  entryPoints: ['src/desktop/preload.cts'], outfile: 'dist/desktop/preload.cjs', bundle: true,
  platform: 'node', format: 'cjs', target: 'node22', external: ['electron'],
});

await copyFile('scripts/maintenance.py', 'dist/maintenance.py');
packServiceInstaller('dist/maestro-service.tar.gz');
for (const script of ['project-action.py', 'gitlab.py', 'jenkins.py'])
  await copyFile('src/core/' + script, 'dist/desktop/' + script);

if (process.platform === 'darwin') {
  const dir = 'dist/mac-service';
  const { version } = JSON.parse(await readFile('package.json', 'utf8'));
  await mkdir(dir, { recursive: true });
  execFileSync('go', ['build', '-trimpath', '-ldflags', '-X main.serviceVersion=' + version,
    '-o', dir + '/maestro', './service'], { stdio: 'inherit' });
  await build({
    entryPoints: ['src/service/worker.ts'], outfile: dir + '/worker.mjs', bundle: true,
    platform: 'node', format: 'esm', target: 'node22',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  for (const script of ['worktree.py', 'gitlab.py','jenkins.py']) await copyFile('src/core/' + script, dir + '/' + script);
}
