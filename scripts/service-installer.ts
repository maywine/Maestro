import { execFileSync } from 'node:child_process';

export function packServiceInstaller(file: string) {
  execFileSync('tar', [
    '-czf',
    file,
    'compose.yaml',
    'package.json',
    'scripts/install-service.sh',
    'scripts/maintenance.py',
  ]);
}
