import type { ServiceUpdate } from '../core/maintenance.ts';
import { newerRelease } from '../core/releaseVersion.ts';

interface HostVersions {
  desktop: string;
  service?: { version: string };
  update?: ServiceUpdate;
  login: string;
}

type HostUpdateView =
  | { state: 'active'; title: string; step?: 1 | 2 | 3; action?: never }
  | { state: 'current' | 'ahead'; title: string; action?: never }
  | { state: 'failed'; title: string; action?: string }
  | { state: 'manual' | 'unavailable'; action?: string };

export function hostUpdateView({ desktop, service, update, login }: HostVersions, local: boolean): HostUpdateView {
  switch (update?.phase) {
    case 'checking': return { state: 'active', title: '正在检查服务版本' };
    case 'building': return { state: 'active', title: '正在构建服务', step: 1 };
    case 'preparing': return { state: 'active', title: local ? '正在准备本机服务' : '正在准备服务镜像', step: 1 };
    case 'waiting': return { state: 'active', title: '正在等待会话和队列空闲', step: 2 };
    case 'installing': return { state: 'active', title: '正在切换服务', step: 3 };
  }
  if (service && (service.version === desktop || service.version.startsWith(desktop + '+')))
    return { state: 'current', title: '已是最新版本' };
  if (service && newerRelease(desktop, service.version) === false) return { state: 'ahead', title: '服务端版本高于桌面端' };
  if (update?.phase === 'failed' && (!update.version || update.version === desktop)) {
    return {
      state: 'failed', title: service ? '服务升级失败' : '服务安装失败',
      action: login ? (service ? '重试升级' : '重试安装') : undefined,
    };
  }
  if (!service) return { state: 'unavailable', action: login ? (local ? '启动本机服务' : '安装服务') : undefined };
  return { state: 'manual', action: login ? '手动升级' : undefined };
}
