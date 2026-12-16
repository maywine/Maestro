#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
GOFMT="$(go env GOROOT)/bin/gofmt"
test -z "$("$GOFMT" -l service cmd/desktop-updater)"
go vet ./...
go test ./...
npm run typecheck
npm run build
npm test
python3 - <<'PY'
import pathlib
import re

for file in [pathlib.Path("README.md"), *pathlib.Path("docs").rglob("*.md")]:
    for target in re.findall(r'\]\(([^ )]+)\)', file.read_text()):
        if "://" not in target and not (file.parent / target.split("#")[0]).exists():
            raise SystemExit(f"{file}: {target}")
PY
git diff --check
printf '%s\n' '== local CI check passed =='
