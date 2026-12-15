#!/bin/bash
# Run in a clean source checkout. Keep all evidence on this runner.
set -euo pipefail
umask 077

platform=$(uname -s)
if [[ $platform != Darwin ]]; then
  if [[ $platform != Linux || ${1:-} != --rehearse ]]; then
    echo "Native validation requires macOS. Use --rehearse on Linux to test the runner only." >&2
    exit 2
  fi
  shift
fi
if [[ $# != 0 && ( $# != 2 || ${2:-} != --trust ) ]]; then
  echo "Usage: bash scripts/mac-check.sh [BRAIN_KIT_CHECKOUT --trust]" >&2
  exit 2
fi
brain_kit=
if [[ $# == 2 ]]; then
  brain_kit=$(cd "$1" && pwd -P)
fi

cd "$(dirname "$0")/.."
unset DESIGN_HOME DESIGN_ROOT DESIGN_BIN DESIGN_PI_MANAGED DESIGN_STORYBOOK_ADAPTER DESIGN_STORYBOOK_TESTS
unset CARGO_TARGET_DIR CARGO_BUILD_TARGET
export CI=1
# The service resolves symlinks. Use the same spelling for the test fixtures
# and the browser on macOS, where /var normally resolves to /private/var.
TMPDIR=$(cd "${TMPDIR:-/tmp}" && pwd -P)
export TMPDIR
mkdir -p target
out=$(mktemp -d "$PWD/target/mac-check.XXXXXXXX")
echo "Local results in $out"
exec > >(tee "$out/check.log") 2>&1
phase=environment
trap 'status=$?; if [[ $status != 0 ]]; then echo "FAILED $phase (exit $status)" >> "$out/report.txt"; fi' EXIT
run_phase() {
  phase=$1
  shift
  echo "Running $phase"
  "$@"
  echo "PASS $phase" >> "$out/report.txt"
}

{
  date -u
  uname -srm
  if [[ $platform == Darwin ]]; then
    sw_vers
  else
    echo "Linux rehearsal only. Native macOS validation pending."
  fi
  node --version
  npm --version
  rustc -vV
  git --version
  python3 --version
} | tee "$out/report.txt"
if [[ $platform == Darwin ]]; then
  # Avoid packaging an x86 binary under an arm64 archive name or reporting
  # a translated build as a native Apple Silicon run.
  arch=$(uname -m)
  if [[ $(sysctl -in sysctl.proc_translated) == 1 ]]; then
    echo "Use a native terminal and toolchain."
    exit 1
  fi
  case "$arch" in
    arm64) node_arch=arm64; rust_arch=aarch64 ;;
    x86_64) node_arch=x64; rust_arch=x86_64 ;;
    *) echo "Unsupported macOS architecture $arch"; exit 1 ;;
  esac
  [[ $(node -p process.arch) == "$node_arch" ]]
  rustc -vV | grep -Fx "host: $rust_arch-apple-darwin"
fi

run_phase dependencies npm ci --no-audit --no-fund
run_phase browser node node_modules/playwright/cli.js install chromium
run_phase rust-tests cargo test --locked
run_phase web npm run build
run_phase cli cargo build --locked
run_phase recovery node --test --test-concurrency=2 \
  tests/service.test.ts tests/recovery.test.ts tests/hosts-attach.test.ts \
  tests/adapter-recovery.test.ts tests/delivery.test.ts
if [[ ${DESIGN_CONTAINER_TESTS:-} == 1 ]]; then
  run_phase docker node --test tests/container.test.ts tests/delivery-container.test.ts
else
  echo "PENDING Docker jobs" >> "$out/report.txt"
fi
run_phase clean-install env DESIGN_PACKAGE_BROWSER=1 node scripts/package.ts "$out"
run_phase npm-install env DESIGN_PACKAGE_BROWSER=1 node scripts/npm-smoke.ts "$out"
phase=checksum
(cd "$out" && shasum -a 256 ./*.tar.gz ./*.tgz > SHA256SUMS && shasum -a 256 -c SHA256SUMS)

# The pilot and the test harness both resolve target/debug/design from
# their working directory. Install the release there in a private directory.
root=$PWD
phase=install
mkdir -p .local-tools
work=$(mktemp -d "$root/.local-tools/mac-install.XXXXXXXX")
cd "$work"
tar -xzf "$out"/*.tar.gz
node ./agentic-design-*/install.mjs "$work/target/debug"
ln -s "$work/target/debug/runtime/adapters" adapters
run_phase installed-startup env DESIGN_HOME="$work/profile" node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {existsSync, readFileSync, statSync} from 'node:fs'
import {promisify} from 'node:util'
const run = async (...args) => (await promisify(execFile)('target/debug/design',args)).stdout.trim()
const endpoint = 'profile/service.json'
try {
  const [canvas, status] = await Promise.all([run('studio'),run('call','service.status','{}')])
  assert.equal(Number(new URL(canvas).port),JSON.parse(readFileSync(endpoint,'utf8')).port)
  assert.equal(JSON.parse(status).pid,JSON.parse(await run('call','service.status','{}')).pid)
  for (const path of ['profile',endpoint]) assert.equal(statSync(path).mode & 0o077,0)
} finally {
  await run('stop')
  assert.ok(!existsSync(endpoint))
}
JS
run_phase installed-reconnect node --test "$root/tests/transport.test.ts"
if [[ -n $brain_kit ]]; then
  run_phase brain-kit node "$root/scripts/brain-kit-v1.ts" "$brain_kit" --trust
else
  echo "PENDING Brain Kit" >> "$out/report.txt"
  cd "$root"
  rm -rf "$work"
fi
cat "$out/report.txt"
