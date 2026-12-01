#!/usr/bin/env bash
set -euo pipefail
dir=$1
tag=$GITHUB_REF_NAME
version=$(node -p 'require("./package.json").version')
test "$tag" = "v$version"
registry="ghcr.io/${GITHUB_REPOSITORY,,}"
printf '%s' "$GH_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin
trap 'docker logout ghcr.io >/dev/null' EXIT
verify_index() {
  docker buildx imagetools inspect --raw "$1" |
    jq -e '[.manifests[].platform | select(.os=="linux") | .architecture] | sort == ["amd64","arm64"]' >/dev/null
}
release=$(gh api --paginate "repos/$GITHUB_REPOSITORY/releases" --jq ".[] | select(.tag_name == \"$tag\") | .draft")
desktop=("Maestro-$version-win-x64.zip" "Maestro-$version-mac-arm64.zip")
for archive in "${desktop[@]}"; do
  test -s "$dir/$archive"
done
if [ "$release" = false ]; then
  verify_index "$registry:$version"
  assets=$(gh release view "$tag" --json assets --jq '.assets[].name')
  for archive in "${desktop[@]}" "Maestro-service-$version-linux-amd64.tar.gz" "Maestro-service-$version-linux-arm64.tar.gz"; do
    grep -Fxq "$archive" <<< "$assets"
  done
  exit 0
fi
if [ -z "$release" ]; then
  gh release create "$tag" --draft --verify-tag --title "Maestro $version" --generate-notes
fi
for arch in amd64 arm64; do
  archive="Maestro-service-$version-linux-$arch.tar.gz"
  local_tag="maestro-service:$version-$arch"
  checksum=$(jq -er '.sha256' "$dir/$archive.json")
  (cd "$dir"; printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -)
  docker load -i "$dir/$archive"
  id=$(docker image inspect --format '{{.Id}}' "$local_tag")
  jq -e --arg id "$id" --arg tag "$local_tag" --arg platform "linux/$arch" \
    '.id==$id and .tag==$tag and .platform==$platform' "$dir/$archive.json" >/dev/null
  docker tag "$local_tag" "$registry:$version-$arch"
  docker push "$registry:$version-$arch"
done
docker buildx imagetools create -t "$registry:$version" "$registry:$version-amd64" "$registry:$version-arm64"
verify_index "$registry:$version"
(cd "$dir"; sha256sum *.tar.gz *.json "${desktop[@]}" > SHA256SUMS)
gh release upload "$tag" "$dir"/* --clobber
if [[ "$version" == *-* ]]; then
  gh release edit "$tag" --prerelease --draft=false --latest=false
else
  newest=$(git ls-remote --refs --tags origin 'v*' | sed -nE 's@^.*refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+)$@\1@p' | sort -V | tail -1)
  if [ "$newest" = "$tag" ]; then
    docker buildx imagetools create -t "$registry:latest" "$registry:$version"
    verify_index "$registry:latest"
    gh release edit "$tag" --draft=false --latest
  else
    gh release edit "$tag" --draft=false --latest=false
  fi
fi
