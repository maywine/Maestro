import {test} from 'node:test';
import assert from 'node:assert/strict';
import {previewURL} from '../src/core/preview.ts';

test('页面预览限制协议和登录信息',()=>{
  assert.equal(previewURL('http://localhost:3000'),'http://localhost:3000/');
  for(const url of ['file:///etc/passwd','javascript:alert(1)','data:text/html,hello','https://user:pass@example.org'])
    assert.throws(()=>previewURL(url));
});
