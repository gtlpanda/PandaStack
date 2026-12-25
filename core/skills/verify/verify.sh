#!/usr/bin/env bash
# verify.sh — detect the stack in the current directory, run tests + lint +
# typecheck, and print an explicit final block that an evaluator can read:
#
#   VERIFY: PASS            (or VERIFY: FAIL)
#     [0] pnpm run lint
#     [1] pnpm run test
#
# Rules: never PASS when nothing ran; every command and its exit code is listed;
# the verdict is the LAST line of output. Exit code mirrors the verdict.
set -uo pipefail

# Local cooperative lock. The capture runner inherits descriptor 9, so a
# native host deadline killing just Bash cannot free a still-running step.
verify_lock_op() {
  /usr/bin/perl -MFcntl=:flock -MErrno=ESRCH,EWOULDBLOCK,EEXIST -e '
    use strict;
    my ($op, $path, $owner) = @ARGV;
    if ($op eq "validate") {
      my @parts = split m{/}, $path, -1;
      exit 1 if shift(@parts) ne "" || @parts < 2 || grep { /^(?:\.{0,2})\z/ } @parts;
      pop @parts;
      my $dir = "";
      for my $part (@parts) {
        $dir .= "/$part";
        my @s = lstat $dir;
        exit 1 unless @s && -d _ && ($s[4] == 0 || $s[4] == $>);
        # A sticky temp root protects the next trusted, owned component.
        exit 1 if ($s[2] & 0022) && !($s[2] & 01000);
      }
      my @s = stat $dir;
      exit (($s[4] == $> && !($s[2] & 0077) && -w _ && -x _) ? 0 : 1);
    }
    if ($op eq "prepare") {
      if (mkdir $path, 0700) {
        mkdir "$path/$owner", 0700 or die;
      } elsif ($! != EEXIST) {
        exit 1;
      }
      my @s = lstat $path;
      exit 2 unless @s;
      exit ((-d _ && $s[4] == $> && -r _ && -x _ && -w _) ? 0 : 1);
    }
    open my $fd, "<&=9" or die;
    if ($op eq "claim") {
      flock($fd, LOCK_EX | LOCK_NB) or exit ($! == EWOULDBLOCK ? 2 : 1);
    }
    # A prior holder may have retired this inode before flock succeeded.
    my @held = stat $fd;
    my @current = lstat $path;
    exit 2 unless @current && $held[0] == $current[0] && $held[1] == $current[1];
    if ($op eq "release") {
      # Detach before cleanup. Failed rename preserves the recoverable marker.
      (my $retired = $path) =~ s{[^/]+\z}{.verify-$owner};
      die unless -d "$path/$owner" && !-e $retired && rename($path, $retired);
      rmdir "$retired/$owner" and rmdir $retired or die;
    } else {
      opendir my $dir, $path or die;
      my @entries = grep { $_ ne "." && $_ ne ".." } readdir $dir;
      exit 2 unless @entries == 1 && $entries[0] =~ /^owner\.([1-9][0-9]{0,8})\.\d+\.\d+\z/;
      my $pid = $1;
      exit 0 if $entries[0] eq $owner;
      my $old = "$path/$entries[0]";
      exit 2 unless -d $old && !-l $old && !kill(0, $pid) && $! == ESRCH;
      rename $old, "$path/$owner" or die;
    }
  ' "$1" "$verify_lock" "$verify_owner"
}

take_verify_lock() {
  local rc delay=1 start=$SECONDS
  verify_owner="owner.$$.$RANDOM.$RANDOM"
  verify_lock_op validate || return 1
  while (( SECONDS - start < 600 )); do
    verify_lock_op prepare; rc=$?
    if (( rc == 0 )); then
      if ! exec 9<"$verify_lock"; then continue; fi
      verify_lock_op claim; rc=$?
    fi
    if (( rc == 0 )); then
      trap 'verify_lock_op release || echo "Verification lock cleanup failed" >&2' EXIT
      return 0
    fi
    exec 9<&-
    (( rc == 2 )) || return 1
    if (( delay == 1 )); then echo "Waiting for verification lock"; fi
    sleep "$delay" || return 1
    if (( delay < 4 )); then delay=$((delay * 2)); fi
  done
  return 1
}

if [[ -n ${PANDASTACK_VERIFY_LOCK:-} ]]; then
  verify_lock=$PANDASTACK_VERIFY_LOCK
  unset PANDASTACK_VERIFY_LOCK
  take_verify_lock || { echo "Cannot acquire verification lock"; echo "VERIFY: FAIL"; exit 1; }
fi

VERIFY_SCRIPT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/verify.sh"
ROOT="${1:-.}"
cd "$ROOT" || { echo "VERIFY: FAIL"; echo "  cannot cd to $ROOT"; exit 1; }

RETENTION="$(dirname "$VERIFY_SCRIPT")/retention.mjs"
if command -v node >/dev/null 2>&1; then CAPTURE_RUNNER=(node "$RETENTION"); else CAPTURE_RUNNER=(bash "$(dirname "$VERIFY_SCRIPT")/retention.sh"); fi
CAPTURE="$("${CAPTURE_RUNNER[@]}" init "${VERIFY_EVIDENCE_DIR:-}" "${VERIFY_CAPTURE_SESSION:-}")" || { echo "VERIFY: FAIL"; exit 1; }

export VERIFY_EVIDENCE_DIR="${VERIFY_EVIDENCE_DIR:-$(dirname "$CAPTURE")}"
export VERIFY_CAPTURE_SESSION="${VERIFY_CAPTURE_SESSION:-$CAPTURE}"

STEPS=()      # "exit|label"
FAILED=0
RAN=0
TESTED=0      # set when a test-class step ran (tests, validate, full repo check)
TAIL_OK="${VERIFY_TAIL_OK:-5}"
TAIL_FAIL="${VERIFY_TAIL_FAIL:-60}"

run_step() {  # run_step <label> <cmd...>   (DISPLAY=<text> overrides the summary line)
  local label="$1"; shift
  local shown="${DISPLAY_CMD:-$*}"
  local out rc
  echo "----- $label"
  echo "\$ $shown"
  if declare -F "$1" >/dev/null; then
    # shellcheck disable=SC2163 # Export the trusted function name, not its value.
    export -f "$1"
    out="$("${CAPTURE_RUNNER[@]}" step "$CAPTURE" "$label" -- bash -c '"$@"' bash "$@")"; rc=$?
  else
    out="$("${CAPTURE_RUNNER[@]}" step "$CAPTURE" "$label" -- "$@")"; rc=$?
  fi
  if [ -n "$out" ] && [ -f "$out" ]; then
    if [ "$rc" -eq 0 ]; then tail -n "$TAIL_OK" "$out"; else tail -n "$TAIL_FAIL" "$out"; fi
  fi
  if [ "$rc" -ne 0 ]; then FAILED=1; fi
  echo "exit: $rc"
  STEPS+=("$rc|$shown")
  RAN=$((RAN + 1))
  case "$label" in *:test|*:pytest|repo:*|tf:validate) TESTED=1 ;; esac
}

fail_step() {  # record a failure that is not a command (missing tool, unreadable manifest)
  echo "----- $1"; FAILED=1; STEPS+=("$2|$1"); RAN=$((RAN + 1))
}

gofmt_check() {  # gofmt -l prints unformatted files but exits 0; turn a non-empty list (or a gofmt error) into a failure
  local unformatted
  unformatted="$(gofmt -l . 2>&1)" || { echo "$unformatted"; return 1; }
  if [ -n "$unformatted" ]; then echo "unformatted:"; echo "$unformatted"; return 1; fi
}

skip() { echo "----- skipped: $*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# ---------- Node (npm / pnpm / yarn / bun) ----------
if [ -f package.json ]; then
  PM=npm
  if   [ -f pnpm-lock.yaml ]; then PM=pnpm
  elif [ -f yarn.lock ];      then PM=yarn
  elif [ -f bun.lockb ] || [ -f bun.lock ]; then PM=bun
  fi
  if ! have "$PM"; then
    fail_step "$PM (not installed)" 127
  elif ! have node; then
    fail_step "node (not installed; needed to read package.json)" 127
  elif ! node -e 'JSON.parse(require("fs").readFileSync("package.json","utf8"))' 2>/dev/null; then
    fail_step "package.json is not valid JSON" 1
  else
    has_script() { node -e 'const s=require("./package.json").scripts||{};process.exit(s[process.argv[1]]?0:1)' "$1"; }
    for s in lint typecheck test; do
      if ! has_script "$s"; then
        skip "no \"$s\" script in package.json"
      elif [ "$s" = test ] && [ "${2:-}" = "--leaf" ] && node -e 'process.exit(/^vitest run$/.test(require("./package.json").scripts.test.trim()) ? 0 : 1)'; then
        # Preserve the existing config loader. Only request serial file runs
        # when this installed Vitest advertises that option; keep every test.
        if [ -x node_modules/.bin/vitest ] && node_modules/.bin/vitest --help 2>/dev/null | grep -- '--fileParallelism' >/dev/null; then
          run_step "node:$s" "$PM" run "$s" -- --no-file-parallelism
        else
          run_step "node:$s" "$PM" run "$s"
        fi
      else
        run_step "node:$s" "$PM" run "$s"
      fi
    done
    if ! has_script typecheck && [ -f tsconfig.json ]; then
      if [ -x node_modules/.bin/tsc ]; then run_step "node:tsc" node_modules/.bin/tsc --noEmit -p tsconfig.json
      else skip "tsconfig.json present but node_modules/.bin/tsc missing (run install)"; fi
    fi
  fi
fi

# ---------- Python ----------
if [ -f pyproject.toml ] || [ -f setup.py ] || [ -f pytest.ini ] || [ -f setup.cfg ] || [ -f requirements.txt ]; then
  PY=python3; have python3 || PY=python
  if have uv && [ -f uv.lock ]; then RUNNER=(uv run); else RUNNER=("$PY" -m); fi
  if have ruff;  then run_step "py:ruff" ruff check .; else skip "ruff not installed"; fi
  if "${RUNNER[@]}" mypy --version >/dev/null 2>&1 && grep -qs '\[tool.mypy\]' pyproject.toml; then
    run_step "py:mypy" "${RUNNER[@]}" mypy .
  else skip "mypy not configured in pyproject.toml"; fi
  if "${RUNNER[@]}" pytest --version >/dev/null 2>&1; then run_step "py:pytest" "${RUNNER[@]}" pytest -q
  else fail_step "pytest (not installed)" 127; fi
fi

# ---------- Go ----------
if [ -f go.mod ]; then
  if have go; then
    DISPLAY_CMD="gofmt -l . (fails if any file is listed)" run_step "go:fmt" gofmt_check
    run_step "go:vet"  go vet ./...
    run_step "go:test" go test ./...
  else fail_step "go (not installed)" 127; fi
fi

# ---------- Terraform ----------
has_terraform_files() {
  local file
  for file in ./*.tf; do [[ -f $file ]] && return 0; done
  return 1
}
if has_terraform_files; then
  if have terraform; then
    run_step "tf:fmt" terraform fmt -check -recursive
    if [ -d .terraform ]; then run_step "tf:validate" terraform validate
    else skip "terraform validate (no .terraform dir; run 'terraform init -backend=false' first)"; fi
    if have tflint; then run_step "tf:tflint" tflint --recursive; else skip "tflint not installed"; fi
  else fail_step "terraform (not installed)" 127; fi
fi

# ---------- Shell-only repos (no language manifest) ----------
if [ "$RAN" -eq 0 ]; then
  if   [ -x scripts/test.sh ];     then run_step "repo:test"     scripts/test.sh
  elif [ -x scripts/validate.sh ]; then run_step "repo:validate" scripts/validate.sh
  fi
fi

# A root package may only orchestrate development (no test script). Discover all
# immediate Node subprojects, not arbitrary nested fixtures or dependencies.
# Each child remains a normal verify run; a failed child can never become PASS.
if [ "$TESTED" -eq 0 ] && [ "${2:-}" != "--leaf" ] && have node; then
  packages="$(mktemp)"
  if node "$(dirname "$VERIFY_SCRIPT")/packages.mjs" "$PWD" >"$packages"; then
    while IFS= read -r -d '' package; do
      TAIL_OK=20 DISPLAY_CMD="verify subproject $package" run_step "repo:test" env -u DISPLAY_CMD VERIFY_TAIL_OK=12 bash "$VERIFY_SCRIPT" "$package" --leaf
    done <"$packages"
  else
    fail_step "subproject discovery failed" 1
  fi
  rm -f "$packages"
fi

# ---------- Verdict ----------
"${CAPTURE_RUNNER[@]}" finalize "$CAPTURE" "$VERIFY_CAPTURE_SESSION" || FAILED=1
echo "VERIFY_EVIDENCE: $CAPTURE/manifest.json"
echo
if [ "$RAN" -eq 0 ]; then
  echo "  no stack detected in $(pwd) (looked for package.json, pyproject.toml, go.mod, *.tf, scripts/test.sh, scripts/validate.sh)"
  echo "VERIFY: FAIL"
  exit 1
fi
for s in ${STEPS[@]+"${STEPS[@]}"}; do printf '  [%s] %s\n' "${s%%|*}" "${s#*|}"; done
if [ "$TESTED" -eq 0 ] && [ "${VERIFY_ALLOW_NO_TESTS:-0}" != "1" ]; then
  echo "  no test step ran (lint/format only). Add a test script, or set VERIFY_ALLOW_NO_TESTS=1 to accept lint-only."
  FAILED=1
fi
# Off Linux, retention.mjs runs steps without process-group ownership and marks them in the manifest.
if grep -q '"capture":"direct"' "$CAPTURE/manifest.json" 2>/dev/null; then
  echo "  capture: direct (no /proc on this platform: steps ran without process-group ownership)"
fi
if [ "$FAILED" -eq 0 ]; then echo "VERIFY: PASS"; exit 0; else echo "VERIFY: FAIL"; exit 1; fi
