#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
umask 077
if [ "${1:-}" = "--build" ]; then
  export MAESTRO_SERVICE_IMAGE=maestro-service:local
  docker build --build-arg HTTP_PROXY --build-arg HTTPS_PROXY --build-arg NO_PROXY \
    --build-arg http_proxy --build-arg https_proxy --build-arg no_proxy -t "$MAESTRO_SERVICE_IMAGE" .
elif [ -z "${MAESTRO_SERVICE_IMAGE:-}" ]; then
  version=$(awk -F'"' '/"version":/{print $4;exit}' package.json)
  arch=$(docker version --format '{{.Server.Arch}}')
  export MAESTRO_SERVICE_IMAGE="maestro-service:$version-$arch"
  if ! docker image inspect "$MAESTRO_SERVICE_IMAGE" >/dev/null 2>&1; then
    export MAESTRO_SERVICE_IMAGE="ghcr.io/maywine/maestro:$version"
    if ! docker image inspect "$MAESTRO_SERVICE_IMAGE" >/dev/null 2>&1 && ! docker pull --platform "linux/$arch" "$MAESTRO_SERVICE_IMAGE"; then
      echo "也可以运行 docker load -i Maestro-service-$version-linux-$arch.tar.gz 后重试。" >&2
      exit 1
    fi
  fi
  if [ "$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.version"}}' "$MAESTRO_SERVICE_IMAGE")" != "linux/$arch $version" ]; then
    echo "服务镜像的平台或版本与本次安装不符。" >&2
    exit 1
  fi
fi
export MAESTRO_UID="$(id -u)" MAESTRO_GID="$(id -g)"
export MAESTRO_STATE="$HOME/.local/state/maestro" MAESTRO_CONFIG="$HOME/.config/maestro"
install -d -m 700 "$MAESTRO_CONFIG" "$MAESTRO_STATE"
proxy_file="$MAESTRO_CONFIG/agent-proxy.env"
if [ ! -e "$proxy_file" ]; then
  proxy_tmp=$(mktemp "$MAESTRO_CONFIG/.agent-proxy.XXXXXXXX")
  trap 'rm -f "$proxy_tmp"' EXIT
  awk 'BEGIN {
    for (key in ENVIRON) {
      if (key !~ /^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)$/ || ENVIRON[key] == "") continue
      if (ENVIRON[key] ~ /[[:cntrl:]]/) {
        print "代理变量包含控制字符，请检查 " key > "/dev/stderr"
        exit 1
      }
      print key "=" ENVIRON[key]
    }
  }' > "$proxy_tmp"
  if [ -s "$proxy_tmp" ]; then
    ln "$proxy_tmp" "$proxy_file" || test -f "$proxy_file"
  fi
  rm -f "$proxy_tmp"
  trap - EXIT
fi
mkdir -p "$HOME/.local/bin" "$HOME/.ssh"
if [ ! -f "$MAESTRO_CONFIG/id_ed25519" ]; then
  ssh-keygen -q -t ed25519 -N '' -C maestro-service -f "$MAESTRO_CONFIG/id_ed25519"
fi
authorized="restrict,from=\"127.0.0.1\" $(cat "$MAESTRO_CONFIG/id_ed25519.pub")"
touch "$HOME/.ssh/authorized_keys"
if ! grep -qxF "$authorized" "$HOME/.ssh/authorized_keys"; then
  printf '\n%s\n' "$authorized" >> "$HOME/.ssh/authorized_keys"
fi
if [ ! -f "$MAESTRO_CONFIG/ssh_config" ]; then
  cat > "$MAESTRO_CONFIG/ssh_config" <<CONFIG
Host maestro-host
  HostName 127.0.0.1
  Port ${MAESTRO_HOST_PORT:-22}
  HostKeyAlias maestro-host
  User $(id -un)
  IdentityFile /config/id_ed25519
  IdentitiesOnly yes
  UserKnownHostsFile /config/known_hosts
CONFIG
  for file in /etc/ssh/ssh_host_*_key.pub; do
    awk '{print "maestro-host", $1, $2}' "$file"
  done > "$MAESTRO_CONFIG/known_hosts"
fi
getent passwd "$MAESTRO_UID" > "$MAESTRO_CONFIG/passwd"
project="maestro-$MAESTRO_UID"
docker compose -p "$project" up --no-build --pull never -d
tmp=$(mktemp "$HOME/.local/bin/.maestro.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
docker compose -p "$project" cp sessions:/usr/local/bin/maestro "$tmp"
chmod 755 "$tmp"
mv "$tmp" "$HOME/.local/bin/maestro"
printf '%s\n' 'Maestro 服务已安装。请在桌面端检测项目连接。'
