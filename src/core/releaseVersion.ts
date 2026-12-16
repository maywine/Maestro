export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export function newerRelease(version: string, installed: string) {
  const latest = stableVersion.exec(version);
  const current = /^(\d+\.\d+\.\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/u.exec(installed);
  const local = current && stableVersion.exec(current[1]);
  if (!latest || !local) return undefined;
  const different = [1, 2, 3].find(i => latest[i] !== local[i]);
  return different ? BigInt(latest[different]) > BigInt(local[different]) : !!current[2];
}
