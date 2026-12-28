import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseProjectConfig} from '../src/core/projectConfig.ts';
import {Workspace} from '../src/core/workspace.ts';
import {Store} from '../src/core/store.ts';

test('项目配置只导入已预览的命令，冲突时整组回滚',async t=>{
  const store=new Store(':memory:'),workspace=new Workspace(store);
  t.after(async()=>{await workspace.shutdown();store.close();});
  const id=workspace.addProject({target:'dev',name:'Demo',cwd:'/repo'});
  const config={version:1,agent:'codex',isolated:true,commands:[{name:'test',command:'go test ./...'}]};
  const preview=parseProjectConfig(JSON.stringify(config));
  assert.equal(workspace.importCommands(id,preview).length,1);
  assert.equal(workspace.importCommands(id,preview).length,1);
  assert.throws(()=>workspace.importCommands(id,{...preview,commands:[{name:'build',command:'make'},{name:'test',command:'make check'}]}));
  assert.equal(workspace.projectActions(id).length,1);
  assert.throws(()=>parseProjectConfig(JSON.stringify({...config,agent:'invalid'})));
});
