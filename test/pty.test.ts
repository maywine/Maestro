import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openPty} from '../src/core/pty.ts';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

test('终端传递输入、工作目录和窗口尺寸',{timeout:8000},async t=>{
  const cwd=mkdtempSync(join(tmpdir(),"terminal-'"));
  const path=process.env.PATH;
  writeFileSync(join(cwd,'ssh'),'#!/bin/sh\nfor arg do command=$arg; done\nSHELL=/bin/sh exec sh -c "$command"\n',{mode:0o700});
  process.env.PATH=cwd+':'+path;
  const child=openPty({name:'PTY',cwd,target:'example'});
  process.env.PATH=path;
  t.after(()=>{child.kill();rmSync(cwd,{recursive:true,force:true});});
  let text='';
  child.stdout.on('data',chunk=>{text+=chunk;});
  child.stdin.write('[90,31]\n'+JSON.stringify('pwd; stty size; exit\r')+'\n');
  const [code]=await once(child,'close');
  assert.equal(code,0);
  assert.ok(text.includes(cwd)&&text.includes('31 90'),text);
});
