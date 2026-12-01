#!/bin/sh
set -eu
image=$1
version=$2
docker run --rm -i --network none --user 65534:65534 -e MAESTRO_DATA=/tmp/maestro --entrypoint node "$image" --experimental-strip-types --input-type=module - "$version" <<'JS'
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import { connect } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
await import('/app/src/service/history.ts');
execFileSync('ssh',['-V'],{stdio:'ignore'});
const service = spawn('maestro',['serve'],{stdio:'inherit'});
const closed = once(service,'exit');
try {
  const path = '/tmp/maestro/service.sock';
  for (let n=0;n<100;n++) {
    if (await access(path).then(()=>true,()=>false)) break;
    await delay(50);
  }
  const socket = connect(path);
  await once(socket,'connect');
  socket.setTimeout(5000,()=>socket.destroy(new Error('version request timed out')));
  socket.write(JSON.stringify({id:1,method:'version',params:{}})+'\n');
  let response='';
  for await (const chunk of socket) {
    response+=chunk;
    if (response.includes('\n')) break;
  }
  assert.equal(JSON.parse(response).result,process.argv[2]);
} finally {
  service.kill();
  await closed;
}
JS
