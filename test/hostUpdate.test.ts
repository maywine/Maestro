import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostUpdateView } from '../src/ui/hostUpdate.ts';

const host = { login: 'dev', desktop: '1.10.0', service: { version: '1.9.0' } };

test('检查和升级各阶段只显示进度，切换时服务暂时断开也不显示安装或重试', () => {
  for (const [phase, step] of [['checking', undefined], ['building', 1], ['preparing', 1], ['waiting', 2], ['installing', 3]] as const) {
    for (const local of [true, false]) {
      for (const service of [undefined, host.service, { version: host.desktop }]) {
        const view = hostUpdateView({ ...host, service, update: { phase } }, local);
        assert.equal(view.state, 'active');
        assert.equal(view.action, undefined);
        assert.equal(view.step, step);
        if (phase === 'preparing') assert.equal(view.title?.includes('镜像'), !local);
      }
    }
  }
});

test('使用实际版本判断是否需要升级，忽略已过期的维护结果，不提供降级操作', () => {
  for (const local of [true, false]) {
    for (const version of [host.desktop, host.desktop + '+build', '1.11.0']) {
      for (const phase of ['failed', 'done', undefined]) {
        const view = hostUpdateView({ ...host, service: { version }, update: { phase } }, local);
        assert.equal(view.state, version === '1.11.0' ? 'ahead' : 'current');
        assert.equal(view.action, undefined);
      }
    }
    for (const version of ['1.9.0', '旧版服务', '版本未提供', '版本读取失败', '1.10.0-rc.1']) {
      const view = hostUpdateView({ ...host, service: { version }, update: { phase: 'done', version: '1.9.0' } }, local);
      assert.equal(view.action, '手动升级');
    }
    assert.equal(hostUpdateView({ ...host, update: { phase: 'failed', version: '1.9.0' } }, local).action, '手动升级');
    assert.equal(hostUpdateView({ ...host, update: { phase: 'failed', version: host.desktop } }, local).action, '重试升级');
  }
});

test('服务不可用时按平台提供启动或安装，未登录不提供操作', () => {
  const missing = { ...host, service: undefined };
  assert.equal(hostUpdateView(missing, true).action, '启动本机服务');
  assert.equal(hostUpdateView(missing, false).action, '安装服务');
  assert.equal(hostUpdateView({ ...missing, update: { phase: 'failed' } }, false).action, '重试安装');
  for (const service of [undefined, host.service]) {
    for (const phase of ['failed', undefined]) {
      assert.equal(hostUpdateView({ ...host, service, login: '', update: { phase } }, false).action, undefined);
    }
  }
});
