import { execFile, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Rpc, unsupported } from '../core/rpc.ts';
import { localMac } from '../core/types.ts';
import type { ServiceUpdate } from '../core/maintenance.ts';

const execute = promisify(execFile);

export function macService(resources: string, data: string, electron: string) {
  const helper = join(resources, 'maestro');
  function options() {
    mkdirSync(data, {recursive: true, mode: 0o700});
    return {cwd: data, env: { ...process.env, MAESTRO_DATA: '.', MAESTRO_HOST: localMac, MAESTRO_HELPER: helper,
      MAESTRO_ELECTRON: electron, MAESTRO_WORKER: join(resources, 'worker.mjs') }};
  }
  return {
    connect() {
      const child = spawn(helper, ['local-bridge'], options());
      return new Rpc(child, () => {}, (...[method]) => { throw unsupported(method); });
    },
    async status(): Promise<ServiceUpdate> {
      const {stdout} = await execute(helper, ['local-upgrade', 'status'], options());
      return JSON.parse(stdout);
    },
    async schedule() {
      await execute(helper, ['local-upgrade', 'schedule'], options());
    },
  };
}
