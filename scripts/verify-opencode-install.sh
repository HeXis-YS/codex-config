#!/usr/bin/env bash
set -euo pipefail

root="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
for tool in bwrap sudo setpriv opencode jq python3 curl tar sha1sum sha256sum; do
    command -v "$tool" >/dev/null || { printf 'missing test dependency: %s\n' "$tool" >&2; exit 1; }
done
uid="$(id -u)"
gid="$(id -g)"
[ "$uid" -ne 0 ] || { printf 'run as an unprivileged user with sudo access\n' >&2; exit 1; }
sudo -n true
tmp="$(mktemp -d /tmp/opencode/verify-install.XXXXXX)"
registry_pid=''
cleanup() {
    if [ -n "$registry_pid" ]; then
        kill "$registry_pid" 2>/dev/null || true
        wait "$registry_pid" 2>/dev/null || true
    fi
    rm -rf -- "$tmp"
}
trap cleanup EXIT
printf 'processor\t: 0\nflags\t\t: fpu sse4_1 sse4_2 avx f16c\n' > "$tmp/cpuinfo-no-avx2"
printf 'processor\t: 0\nflags\t\t: fpu sse4_1 sse4_2 avx avx2 f16c\n' > "$tmp/cpuinfo-avx2"

sandbox=(bwrap --die-with-parent --unshare-pid --proc /proc --dev /dev)
for dir in /usr /bin /lib /lib64 /etc /home /tmp /opt; do
    [ ! -e "$dir" ] || sandbox+=(--ro-bind "$dir" "$dir")
done
sandbox+=(--ro-bind "$root" "$root" --bind "$tmp" "$tmp")
opencode="$(readlink -f -- "$(command -v opencode)")"
sandbox+=(--ro-bind "$opencode" "$opencode")

run_install() {
    local home="$1" config_home="$2" kind="$3"
    shift 3
    local cpuinfo="$tmp/cpuinfo-no-avx2"
    local options=()
    case "$kind" in
        legacy) ;;
        avx2)
            cpuinfo="$tmp/cpuinfo-avx2"
            ;;
        *) printf 'unknown fixture: %s\n' "$kind" >&2; return 1 ;;
    esac
    if [ -n "${TEST_ZG_REGISTRY:-}" ]; then
        options+=(--setenv ZVEC_GREP_NPM_REGISTRY "$TEST_ZG_REGISTRY")
    fi
    options+=(--setenv SANDBOX_ID "${TEST_SANDBOX_ID:-}")
    options+=(--setenv OPENCODE_INSTALL_ENV "${TEST_OPENCODE_INSTALL_ENV:-}")
    sudo -n "${sandbox[@]}" --ro-bind "$cpuinfo" /proc/cpuinfo \
        --setenv HOME "$home" --setenv XDG_CONFIG_HOME "$config_home" \
        --setenv LC_ALL C --setenv PATH "$PATH" "${options[@]}" \
        -- /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups \
        /bin/bash "$root/install.sh" "$@"
}

assert_agents_md() {
    local env_kind="$1" actual="$2"
    local expected="$tmp/expected-agents-$env_kind.md"
    {
        cat "$root/AGENTS.global.md"
        printf '\n'
        cat "$root/AGENTS.$env_kind.md"
    } > "$expected"
    cmp "$expected" "$actual"
}

auto_expected_env='host'
if sudo -n "${sandbox[@]}" -- /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups \
    /bin/sh -c 'test -r /proc/1/cgroup && grep -Eq "(^|/)(docker|kubepods|containerd|libpod|lxc)([-/.:]|$)" /proc/1/cgroup'; then
    auto_expected_env='container'
fi

home="$tmp/home"
mkdir -p "$home/.codex" "$home/.config/opencode/skills/personal"
printf 'keep\n' > "$home/.codex/config.toml"
printf 'keep\n' > "$home/.config/opencode/skills/personal/SKILL.md"
for obsolete in record-incident score-incident avoid-overengineering calibrate-fable constrain-opus; do
    mkdir -p "$home/.config/opencode/skills/$obsolete"
    printf 'old entrypoint\n' > "$home/.config/opencode/skills/$obsolete/SKILL.md"
done
mkdir -p "$home/.config/opencode/skills/avoid-overengineering/references"
printf 'old reference\n' > "$home/.config/opencode/skills/avoid-overengineering/references/verification.md"
printf 'keep\n' > "$home/.config/opencode/skills/record-incident/personal-note.md"
mkdir -p "$home/.config/opencode/model-skills/avoid-overengineering" \
    "$home/.config/opencode/models-md/references"
printf 'old copy\n' > "$home/.config/opencode/model-skills/avoid-overengineering/SKILL.md"
printf 'old reference\n' > "$home/.config/opencode/models-md/references/verification.md"
printf 'old name\n' > "$home/.config/opencode/models-md/gpt.md"
mkdir -p "$home/.config/opencode/plugins/commander" "$home/.config/opencode/plugins/orchestrator" "$home/.config/opencode/plugins/deepseek-fallback" "$home/.config/opencode/plugins/compaction-prompt" "$home/.config/opencode/plugins/user-sanity" "$home/.config/opencode/user-sanity"
printf 'obsolete\n' > "$home/.config/opencode/plugins/commander/obsolete.ts"
printf 'obsolete\n' > "$home/.config/opencode/plugins/orchestrator/obsolete.ts"
printf 'obsolete\n' > "$home/.config/opencode/plugins/deepseek-fallback/obsolete.ts"
printf 'obsolete\n' > "$home/.config/opencode/plugins/compaction-prompt/obsolete.ts"
printf 'obsolete\n' > "$home/.config/opencode/plugins/user-sanity/obsolete.ts"
printf 'obsolete-example\n' > "$home/.config/opencode/user-sanity/profile.example.md"
printf '{"personal":true}\n' > "$home/.config/opencode/opencode.json"
custom_ignore="$tmp/custom-ignore"
HOME="$home" XDG_CONFIG_HOME="$home/.config" git config --global core.excludesFile "$custom_ignore"
printf 'keep-global' > "$home/.gitignore_global"
printf 'keep-template\n' > "$home/.gitignore_template"

run_install "$home" "$home/.config" legacy > "$tmp/legacy-output.log"
grep -Fq 'Skipping zvec-grep installation (requires Linux x86_64 with AVX2).' "$tmp/legacy-output.log"
[ ! -e "$home/.local/bin/zg" ]
[ ! -e "$home/.zvec-grep" ]
target="$home/.config/opencode"
assert_agents_md "$auto_expected_env" "$target/AGENTS.md"
[ ! -e "$target/docs" ]
[ ! -e "$target/AGENTS.container.md" ]
[ ! -e "$target/AGENTS.host.md" ]
for skill in "$root"/skills/*; do
    diff -r "$skill" "$target/skills/${skill##*/}"
done
[ ! -e "$target/skills/record-incident/SKILL.md" ]
[ ! -e "$target/skills/score-incident" ]
grep -qx keep "$target/skills/record-incident/personal-note.md"
# Model instructions moved out of the skills directory and mirror models-md.
for skill in avoid-overengineering calibrate-fable constrain-opus; do
    [ ! -e "$target/skills/$skill" ]
done
for model in gpt-6 claude-fable-5-2 claude-opus-5-5; do
    cmp "$root/models-md/$model.md" "$target/models-md/$model.md"
done
cmp "$root/models-md/config.yaml" "$target/models-md/config.yaml"
# Earlier layouts are removed, and the merged reference stays available.
[ ! -e "$target/model-skills" ]
[ ! -e "$target/models-md/references" ]
[ ! -e "$target/models-md/gpt.md" ]
grep -q '^#### 新增测试的依据$' "$target/models-md/gpt-6.md"
[ ! -e "$target/plugins/adopt-catalog.ts" ]
cmp "$root/plugins/cap-context.ts" "$target/plugins/cap-context.ts"
cmp "$root/plugins/models-md.ts" "$target/plugins/models-md.ts"
[ ! -e "$target/plugins/commander" ]
diff -r "$root/plugins/orchestrator" "$target/plugins/orchestrator"
diff -r "$root/plugins/deepseek-fallback" "$target/plugins/deepseek-fallback"
diff -r "$root/plugins/compaction-prompt" "$target/plugins/compaction-prompt"
[ ! -e "$target/plugins/user-sanity/obsolete.ts" ]
for user_sanity_file in package.json rpc.ts server.ts tui.tsx; do
    cmp "$root/plugins/user-sanity/$user_sanity_file" "$target/plugins/user-sanity/$user_sanity_file"
done
cmp "$root/plugins/user-sanity/profile.md" "$target/user-sanity/profile.md"
[ ! -e "$target/user-sanity/profile.example.md" ]
cmp "$root/templates/opencode.json" "$target/opencode.json"
[ "$(stat -c %a "$target/opencode.json")" = 600 ]
grep -qx keep "$home/.codex/config.toml"
grep -qx keep "$target/skills/personal/SKILL.md"
[ "$(HOME="$home" XDG_CONFIG_HOME="$home/.config" git config --global user.name)" = 'HeXis-YS' ]
[ "$(HOME="$home" XDG_CONFIG_HOME="$home/.config" git config --global user.email)" = '40174982+HeXis-YS@users.noreply.github.com' ]
[ ! -e "$custom_ignore" ]
[ ! -e "$home/.config/git/ignore" ]
grep -Fqx 'keep-global' "$home/.gitignore_global"
grep -Fqx 'keep-template' "$home/.gitignore_template"
for ignore_file in "$home/.gitignore_global" "$home/.gitignore_template"; do
    grep -Fqx '.opencode' "$ignore_file"
    grep -Fqx '.codex' "$ignore_file"
    grep -Fqx '.zvec-grep' "$ignore_file"
done
before="$tmp/installed-config.json"
cp "$target/opencode.json" "$before"
run_install "$home" "$home/.config" legacy
cmp "$before" "$target/opencode.json"
for ignore_file in "$home/.gitignore_global" "$home/.gitignore_template"; do
    [ "$(grep -Fxc '.opencode' "$ignore_file")" -eq 1 ]
    [ "$(grep -Fxc '.codex' "$ignore_file")" -eq 1 ]
    [ "$(grep -Fxc '.zvec-grep' "$ignore_file")" -eq 1 ]
done

# First installation must also work without an existing configuration or skills directory.
fresh_home="$tmp/fresh-home"
mkdir -p "$tmp/fresh-config" "$fresh_home"
run_install "$fresh_home" "$tmp/fresh-config" legacy
cmp "$root/templates/opencode.json" "$tmp/fresh-config/opencode/opencode.json"
assert_agents_md "$auto_expected_env" "$tmp/fresh-config/opencode/AGENTS.md"
# Explicit environment overrides and SANDBOX_ID container detection.
run_install "$fresh_home" "$tmp/fresh-config" legacy --env host >/dev/null
assert_agents_md host "$tmp/fresh-config/opencode/AGENTS.md"
grep -Fq '## 12. 运行环境与权限边界（宿主机）' "$tmp/fresh-config/opencode/AGENTS.md"
run_install "$fresh_home" "$tmp/fresh-config" legacy --env=container >/dev/null
assert_agents_md container "$tmp/fresh-config/opencode/AGENTS.md"
grep -Fq '## 12. 运行环境与权限边界（容器 / 隔离沙箱）' "$tmp/fresh-config/opencode/AGENTS.md"
TEST_OPENCODE_INSTALL_ENV=host run_install "$fresh_home" "$tmp/fresh-config" legacy >/dev/null
assert_agents_md host "$tmp/fresh-config/opencode/AGENTS.md"
TEST_OPENCODE_INSTALL_ENV=container run_install "$fresh_home" "$tmp/fresh-config" legacy --env host >/dev/null
assert_agents_md host "$tmp/fresh-config/opencode/AGENTS.md"
TEST_SANDBOX_ID=sbx-verify run_install "$fresh_home" "$tmp/fresh-config" legacy >/dev/null
assert_agents_md container "$tmp/fresh-config/opencode/AGENTS.md"
if run_install "$fresh_home" "$tmp/fresh-config" legacy --env invalid > /dev/null 2>&1; then
    printf 'invalid --env option unexpectedly accepted\n' >&2
    exit 1
fi
if TEST_OPENCODE_INSTALL_ENV=invalid run_install "$fresh_home" "$tmp/fresh-config" legacy > /dev/null 2>&1; then
    printf 'invalid OPENCODE_INSTALL_ENV unexpectedly accepted\n' >&2
    exit 1
fi
[ ! -e "$tmp/fresh-config/opencode/plugins/adopt-catalog.ts" ]
cmp "$root/plugins/credentials.ts" "$tmp/fresh-config/opencode/plugins/credentials.ts"
cmp "$root/plugins/models-md.ts" "$tmp/fresh-config/opencode/plugins/models-md.ts"
cmp "$root/models-md/config.yaml" "$tmp/fresh-config/opencode/models-md/config.yaml"
diff -r "$root/plugins/orchestrator" "$tmp/fresh-config/opencode/plugins/orchestrator"
diff -r "$root/plugins/deepseek-fallback" "$tmp/fresh-config/opencode/plugins/deepseek-fallback"
diff -r "$root/plugins/compaction-prompt" "$tmp/fresh-config/opencode/plugins/compaction-prompt"
for user_sanity_file in package.json rpc.ts server.ts tui.tsx; do
    cmp "$root/plugins/user-sanity/$user_sanity_file" "$tmp/fresh-config/opencode/plugins/user-sanity/$user_sanity_file"
done
cmp "$root/plugins/user-sanity/profile.md" "$tmp/fresh-config/opencode/user-sanity/profile.md"
[ ! -e "$tmp/fresh-config/opencode/user-sanity/profile.example.md" ]
[ ! -e "$fresh_home/.local/bin/zg" ]
[ ! -e "$fresh_home/.zvec-grep" ]
for ignore_file in "$fresh_home/.gitignore_global" "$fresh_home/.gitignore_template"; do
    grep -Fqx '.opencode' "$ignore_file"
    grep -Fqx '.codex' "$ignore_file"
    grep -Fqx '.zvec-grep' "$ignore_file"
done
if run_install "$home" "$home/.config" legacy --profile highgo > /dev/null 2>&1; then
    printf 'legacy --profile option unexpectedly accepted\n' >&2
    exit 1
fi
assert_agents_md "$auto_expected_env" "$target/AGENTS.md"
printf 'OpenCode non-AVX2 installation checks passed.\n'

denied_home="$tmp/denied-home"
mkdir -p "$denied_home/.config/opencode/skills"
chmod 0555 "$denied_home/.config/opencode/skills"
if run_install "$denied_home" "$denied_home/.config" legacy > "$tmp/denied-output.log" 2>&1; then
    printf 'unwritable local skills directory unexpectedly accepted\n' >&2
    exit 1
fi
chmod 0755 "$denied_home/.config/opencode/skills"
cat "$tmp/denied-output.log"
grep -Fq 'Permission denied' "$tmp/denied-output.log"
printf 'Unwritable skills directory fails cleanly: PASS\n'

# AVX2 x86_64 container scenarios: install, idempotent check, upgrade, offline
# warning fallback, checksum fail-close, and unmanaged launcher protection.
registry_dir="$tmp/mock-registry"
mkdir -p "$registry_dir"
cat > "$registry_dir/server.py" <<'PYEOF'
import base64
import hashlib
import io
import json
import os
import sys
import tarfile
from http.server import BaseHTTPRequestHandler, HTTPServer

work_dir = sys.argv[1]
state_path = os.path.join(work_dir, "state.txt")
req_log = os.path.join(work_dir, "requests.log")
port_file = os.path.join(work_dir, "port.txt")


def build_tarball(version: str) -> dict:
    zg_script = f"""#!/usr/bin/env bash
set -euo pipefail
case "${{1:-}}" in
    --version)
        printf '%s\\n' '{version}'
        ;;
    --server)
        if [ "${{2:-}}" = "off" ]; then
            printf '%s:server-off\\n' '{version}' >> "$HOME/.zg-test-events"
            exit 0
        fi
        exit 2
        ;;
    *)
        exit 2
        ;;
esac
""".encode("utf-8")
    stub_lib = f"stub-library-{version}\n".encode("utf-8")
    files_meta = {
        "bin/zg": {
            "bytes": len(zg_script),
            "sha256": hashlib.sha256(zg_script).hexdigest(),
        },
        "lib/libzvec_stub.so": {
            "bytes": len(stub_lib),
            "sha256": hashlib.sha256(stub_lib).hexdigest(),
        },
    }
    pkg_json = json.dumps(
        {"name": "@zvec/zvec-grep-linux-x64-gnu", "version": version},
        indent=2,
    ).encode("utf-8")
    checksums_json = json.dumps(
        {
            "schemaVersion": 3,
            "target": "linux-x64-gnu",
            "files": files_meta,
        },
        indent=2,
    ).encode("utf-8")

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for d in ("package", "package/bin", "package/lib"):
            info = tarfile.TarInfo(d)
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            tf.addfile(info)
        for rel, data, mode in (
            ("package/package.json", pkg_json, 0o644),
            ("package/checksums.json", checksums_json, 0o644),
            ("package/bin/zg", zg_script, 0o755),
            ("package/lib/libzvec_stub.so", stub_lib, 0o644),
        ):
            info = tarfile.TarInfo(rel)
            info.size = len(data)
            info.mode = mode
            tf.addfile(info, io.BytesIO(data))
    archive = buf.getvalue()
    return {
        "version": version,
        "archive": archive,
        "shasum": hashlib.sha1(archive).hexdigest(),
        "integrity": "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode("ascii"),
    }


packages = {v: build_tarball(v) for v in ("0.3.1", "0.3.2", "0.3.3")}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def do_GET(self):
        with open(req_log, "a", encoding="utf-8") as f:
            f.write(self.path + "\n")
        mode = open(state_path, encoding="utf-8").read().strip()
        base = f"http://127.0.0.1:{self.server.server_port}"

        if self.path == "/@zvec/zvec-grep-linux-x64-gnu/latest":
            if mode == "503":
                self.send_response(503)
                self.end_headers()
                return
            if mode == "bad-json":
                body = b"<html>gateway error</html>"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            ver = "0.3.3" if mode in ("0.3.3-bad-shasum", "0.3.3-download-503") else mode
            pkg = packages[ver]
            shasum = "0" * 40 if mode == "0.3.3-bad-shasum" else pkg["shasum"]
            tarball_path = f"/tarballs/{ver}.tgz"
            meta = {
                "name": "@zvec/zvec-grep-linux-x64-gnu",
                "version": ver,
                "dist": {
                    "tarball": base + tarball_path,
                    "shasum": shasum,
                    "integrity": pkg["integrity"],
                },
            }
            body = json.dumps(meta).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        if self.path.startswith("/tarballs/") and self.path.endswith(".tgz"):
            ver = self.path[len("/tarballs/") : -len(".tgz")]
            if mode == "0.3.3-download-503" and ver == "0.3.3":
                self.send_response(503)
                self.end_headers()
                return
            if ver in packages:
                body = packages[ver]["archive"]
                self.send_response(200)
                self.send_header("Content-Type", "application/gzip")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

        self.send_response(404)
        self.end_headers()


server = HTTPServer(("127.0.0.1", 0), Handler)
with open(port_file, "w", encoding="utf-8") as f:
    f.write(str(server.server_port))
server.serve_forever()
PYEOF

printf '0.3.1\n' > "$registry_dir/state.txt"
python3 "$registry_dir/server.py" "$registry_dir" &
registry_pid="$!"
for _ in $(seq 1 50); do
    [ -s "$registry_dir/port.txt" ] && break
    sleep 0.05
done
[ -s "$registry_dir/port.txt" ] || { printf 'mock npm registry failed to start\n' >&2; exit 1; }
TEST_ZG_REGISTRY="http://127.0.0.1:$(cat "$registry_dir/port.txt")"

avx2_home="$tmp/avx2-home"
mkdir -p "$avx2_home"
run_install "$avx2_home" "$avx2_home/.config" avx2 > "$tmp/avx2-install.log"
grep -Fq "Installed zvec-grep 0.3.1 to $avx2_home/.local/bin/zg" "$tmp/avx2-install.log"
[ "$(readlink -- "$avx2_home/.zvec-grep/dist/current")" = '0.3.1' ]
[ "$(readlink -- "$avx2_home/.local/bin/zg")" = "$avx2_home/.zvec-grep/dist/current/bin/zg" ]
[ "$("$avx2_home/.local/bin/zg" --version)" = '0.3.1' ]
[ -f "$avx2_home/.zvec-grep/dist/0.3.1/lib/libzvec_stub.so" ]
[ "$(stat -c %a "$avx2_home/.config/opencode/opencode.json")" = 600 ]
jq -e --arg zg_bin "$avx2_home/.local/bin/zg" '
    .mcp.servers.zvec_grep == {
        type: "local",
        command: [$zg_bin, "--server", "--stdio"],
        codemode: true
    }
' "$avx2_home/.config/opencode/opencode.json" >/dev/null
diff -u <(jq -S . "$root/templates/opencode.json") <(jq -S 'del(.mcp)' "$avx2_home/.config/opencode/opencode.json")
for ignore_file in "$avx2_home/.gitignore_global" "$avx2_home/.gitignore_template"; do
    grep -Fqx '.zvec-grep' "$ignore_file"
done
[ "$(grep -Fxc '/tarballs/0.3.1.tgz' "$registry_dir/requests.log")" -eq 1 ]

# Re-running at the same version must skip tarball download and daemon shutdown.
run_install "$avx2_home" "$avx2_home/.config" avx2 > "$tmp/avx2-idempotent.log"
grep -Fq 'zvec-grep 0.3.1 is already up to date.' "$tmp/avx2-idempotent.log"
[ "$(grep -Fxc '/tarballs/0.3.1.tgz' "$registry_dir/requests.log")" -eq 1 ]
[ ! -e "$avx2_home/.zg-test-events" ]

# Newer upstream version triggers daemon stop, atomic switch, and old version cleanup.
printf '0.3.2\n' > "$registry_dir/state.txt"
run_install "$avx2_home" "$avx2_home/.config" avx2 > "$tmp/avx2-upgrade.log"
grep -Fq 'Upgraded zvec-grep from 0.3.1 to 0.3.2' "$tmp/avx2-upgrade.log"
grep -Fq '/mcps or /reload' "$tmp/avx2-upgrade.log"
grep -Fqx '0.3.1:server-off' "$avx2_home/.zg-test-events"
[ "$(readlink -- "$avx2_home/.zvec-grep/dist/current")" = '0.3.2' ]
[ "$("$avx2_home/.local/bin/zg" --version)" = '0.3.2' ]
[ ! -e "$avx2_home/.zvec-grep/dist/0.3.1" ]

# Unreachable registry, bad gateway HTML, or failed download warns and keeps installed version.
for fail_mode in 503 bad-json 0.3.3-download-503; do
    printf '%s\n' "$fail_mode" > "$registry_dir/state.txt"
    run_install "$avx2_home" "$avx2_home/.config" avx2 > "$tmp/avx2-warn-$fail_mode.log" 2>&1
    grep -Fq 'keeping installed version 0.3.2' "$tmp/avx2-warn-$fail_mode.log"
    [ "$("$avx2_home/.local/bin/zg" --version)" = '0.3.2' ]
    jq -e '.mcp.servers.zvec_grep.codemode == true' "$avx2_home/.config/opencode/opencode.json" >/dev/null
done

# Tampered archive checksum must fail-close and keep existing version untouched.
printf '0.3.3-bad-shasum\n' > "$registry_dir/state.txt"
if run_install "$avx2_home" "$avx2_home/.config" avx2 > "$tmp/avx2-bad-shasum.log" 2>&1; then
    printf 'tampered zvec-grep archive unexpectedly accepted\n' >&2
    exit 1
fi
grep -Fq 'archive shasum mismatch' "$tmp/avx2-bad-shasum.log"
[ "$("$avx2_home/.local/bin/zg" --version)" = '0.3.2' ]
[ -z "$(find "$avx2_home/.zvec-grep/dist" -maxdepth 1 -name '.staging.*' -print)" ]

# Fresh AVX2 install with unreachable registry must fail-close without leaving zg installed.
printf '503\n' > "$registry_dir/state.txt"
avx2_offline_home="$tmp/avx2-offline-home"
mkdir -p "$avx2_offline_home"
if run_install "$avx2_offline_home" "$avx2_offline_home/.config" avx2 > "$tmp/avx2-offline-fresh.log" 2>&1; then
    printf 'fresh AVX2 install unexpectedly succeeded when registry returned 503\n' >&2
    exit 1
fi
[ ! -e "$avx2_offline_home/.local/bin/zg" ]
[ ! -e "$avx2_offline_home/.zvec-grep" ]

# An unmanaged launcher file at ~/.local/bin/zg must never be overwritten.
printf '0.3.2\n' > "$registry_dir/state.txt"
unmanaged_home="$tmp/avx2-unmanaged-home"
mkdir -p "$unmanaged_home/.local/bin"
printf 'user-owned\n' > "$unmanaged_home/.local/bin/zg"
if run_install "$unmanaged_home" "$unmanaged_home/.config" avx2 > "$tmp/avx2-unmanaged.log" 2>&1; then
    printf 'unmanaged ~/.local/bin/zg unexpectedly overwritten\n' >&2
    exit 1
fi
grep -Fq 'refusing to overwrite unmanaged file' "$tmp/avx2-unmanaged.log"
grep -Fqx 'user-owned' "$unmanaged_home/.local/bin/zg"

# Switching back to a non-AVX2 host omits zvec_grep from opencode.json without deleting ~/.zvec-grep.
unset TEST_ZG_REGISTRY
run_install "$avx2_home" "$avx2_home/.config" legacy > "$tmp/avx2-to-non-avx2.log"
grep -Fq 'Skipping zvec-grep installation (requires Linux x86_64 with AVX2).' "$tmp/avx2-to-non-avx2.log"
cmp "$root/templates/opencode.json" "$avx2_home/.config/opencode/opencode.json"
[ -x "$avx2_home/.zvec-grep/dist/0.3.2/bin/zg" ]
printf 'AVX2 zvec-grep installation, upgrade, and fallback checks: PASS\n'
printf 'OpenCode environment-aware installation checks passed.\n'
