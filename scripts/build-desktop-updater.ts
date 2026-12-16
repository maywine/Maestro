import { execFileSync } from 'node:child_process';

const targets = {
  win: { GOOS: 'windows', GOARCH: 'amd64', output: 'desktop-updater.exe' },
  mac: { GOOS: 'darwin', GOARCH: 'arm64', output: 'desktop-updater' },
} as const;
const target = targets[process.argv[2] as keyof typeof targets];
if (!target) throw new Error('请选择 win 或 mac 桌面包。');
const flags = target.GOOS === 'windows' ? ['-ldflags', '-H=windowsgui'] : [];
execFileSync('go', ['build', '-trimpath', ...flags, '-o', 'dist/' + target.output, './cmd/desktop-updater'], {
  env: { ...process.env, GOOS: target.GOOS, GOARCH: target.GOARCH, CGO_ENABLED: '0' }, stdio: 'inherit',
});
