import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Rpc, unsupported } from '../core/rpc.ts';
import { localMac } from '../core/types.ts';

export function connectMacService(resources: string, data: string, electron: string) {
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const helper = join(resources, 'maestro');
  const child = spawn(helper, ['local-bridge'], {
    cwd: data, stdio: 'pipe',
    env: { ...process.env, MAESTRO_DATA: '.', MAESTRO_HOST: localMac, MAESTRO_HELPER: helper,
      MAESTRO_ELECTRON: electron, MAESTRO_WORKER: join(resources, 'worker.mjs') },
  });
  return new Rpc(child, () => {}, (...[method]) => { throw unsupported(method); });
}
