#!/usr/bin/env bash
set -euo pipefail

die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }

cleanup_paths=()
cleanup() {
    local path
    for path in "${cleanup_paths[@]+"${cleanup_paths[@]}"}"; do
        rm -rf -- "$path"
    done
}
trap cleanup EXIT

if [ "$#" -ne 0 ]; then
    if [ "$#" -eq 1 ] && [ "$1" = --help ]; then
        printf 'usage: %s\n' "${0##*/}"
        printf 'Host: install shared skills to ~/.local/state/sandboxes/sandboxes/agent-skills.\n'
        printf 'Container: install OpenCode configuration, rules, plugins, optional zvec-grep (Linux x86_64 AVX2), and Git settings.\n'
        printf 'Container skills are installed unless their filesystem is mounted read-only.\n'
        exit 0
    fi
    die 'no profiles are supported; usage: install.sh'
fi

script_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
: "${HOME:?HOME must be set}"
container=false
if [ -n "${SANDBOX_ID:-}" ] || [ -f /.dockerenv ] || [ -f /run/.containerenv ] \
    || grep -Eq '(^|/)(docker|kubepods|containerd|libpod|lxc)([-/.:]|$)' /proc/1/cgroup; then
    container=true
fi

manage_skills=true
if "$container"; then
    if ! command -v opencode >/dev/null; then
        command -v curl >/dev/null || die 'curl command not found'
        curl -fsSL https://opencode.ai/v2/install | bash
        PATH="$HOME/.opencode/bin:$PATH"
        export PATH
        command -v opencode >/dev/null || die 'opencode installation failed'
    fi
    command -v git >/dev/null || die 'git command not found'
    command -v findmnt >/dev/null || die 'findmnt command not found'
    target="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
    skills_target="$target/skills"
    # Check mount flags, not permissions: an unwritable local directory is an error.
    mount_path="$skills_target"
    while [ ! -e "$mount_path" ]; do
        mount_path="$(dirname -- "$mount_path")"
    done
    mount_options="$(findmnt -n -o VFS-OPTIONS -T "$mount_path")" \
        || die "could not inspect mount for $skills_target"
    case ",$mount_options," in
        *,ro,*) manage_skills=false ;;
    esac

    for source in templates/opencode.json AGENTS.global.md; do
        [ -f "$script_dir/$source" ] || die "missing $source"
    done
    [ -d "$script_dir/models-md" ] || die 'missing models-md'
    [ -f "$script_dir/models-md/config.yaml" ] || die 'missing models-md/config.yaml'
    for plugin_file in plugins/adopt-catalog.ts plugins/cap-context.ts \
        plugins/credentials.ts plugins/models-md.ts \
        plugins/compaction-prompt/package.json plugins/compaction-prompt/server.ts \
        plugins/compaction-prompt/first.md plugins/compaction-prompt/update.md \
        plugins/compaction-prompt/shared.md \
        plugins/orchestrator/package.json plugins/orchestrator/prompt.ts \
        plugins/orchestrator/rpc.ts plugins/orchestrator/server.ts plugins/orchestrator/tui.ts \
        plugins/deepseek-fallback/package.json plugins/deepseek-fallback/rpc.ts \
        plugins/deepseek-fallback/server.ts plugins/deepseek-fallback/tui.ts \
        plugins/user-sanity/package.json plugins/user-sanity/rpc.ts \
        plugins/user-sanity/server.ts plugins/user-sanity/tui.tsx \
        plugins/user-sanity/profile.md; do
        [ -f "$script_dir/$plugin_file" ] || die "missing $plugin_file"
    done
else
    skills_target="$HOME/.local/state/sandboxes/sandboxes/agent-skills"
fi

if "$manage_skills"; then
    shopt -s nullglob
    skills=("$script_dir"/skills/*)
    shopt -u nullglob
    [ "${#skills[@]}" -gt 0 ] || die 'no skills found'
    for skill in "${skills[@]}"; do
        [ -f "$skill/SKILL.md" ] || die "missing SKILL.md in $skill"
    done
fi

install_skills() {
    mkdir -p "$skills_target"
    for skill in "${skills[@]}"; do
        mkdir -p "$skills_target/${skill##*/}"
        cp -a "$skill/." "$skills_target/${skill##*/}/"
    done
    # The merged skill replaces record-incident/score-incident; the three model
    # instructions now live outside the skills directory.
    for obsolete in record-incident score-incident \
        avoid-overengineering calibrate-fable constrain-opus; do
        dir="$skills_target/$obsolete"
        rm -f -- "$dir/SKILL.md"
        if [ -f "$dir/references/verification.md" ]; then
            rm -f -- "$dir/references/verification.md"
            rmdir --ignore-fail-on-non-empty -- "$dir/references" 2>/dev/null || true
        fi
        if [ -d "$dir" ]; then
            rmdir --ignore-fail-on-non-empty -- "$dir" 2>/dev/null || true
        fi
    done
    printf 'Installed skills to %s\n' "$skills_target"
}

if ! "$container"; then
    install_skills
    exit 0
fi

has_x86_64_avx2() {
    [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || return 1
    [ -r /proc/cpuinfo ] \
        && grep -Eq '^flags[[:space:]]*:[[:space:]]*(.*[[:space:]])?avx2([[:space:]]|$)' /proc/cpuinfo
}

is_semver() {
    printf '%s\n' "$1" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$'
}

zg_dist_root="$HOME/.zvec-grep/dist"
zg_current="$zg_dist_root/current"
zg_launcher="$HOME/.local/bin/zg"
zvec_grep_ready=false

ensure_zg_launcher() {
    mkdir -p -- "$HOME/.local/bin"
    ln -sfn -- "$zg_current/bin/zg" "$HOME/.local/bin/.zg.tmp.$$"
    mv -Tf -- "$HOME/.local/bin/.zg.tmp.$$" "$zg_launcher"
}

cleanup_old_zg_versions() {
    local keep="$1" entry name
    shopt -s nullglob
    for entry in "$zg_dist_root"/*; do
        [ -d "$entry" ] && [ ! -L "$entry" ] || continue
        name="${entry##*/}"
        [ "$name" = "$keep" ] && continue
        is_semver "$name" || continue
        rm -rf -- "$entry"
    done
    shopt -u nullglob
}

install_zvec_grep() {
    local tool libc
    for tool in curl jq tar sha1sum sha256sum stat mktemp awk find cut sort cmp getconf tr; do
        command -v "$tool" >/dev/null || die "$tool command not found (required for zvec-grep)"
    done
    libc="$(getconf GNU_LIBC_VERSION 2>/dev/null || true)"
    case "$libc" in
        'glibc '*)
            printf '%s\n' "$libc" | awk '{split($2,v,"."); exit !(v[1]>2 || (v[1]==2 && v[2]>=28))}' \
                || die "zvec-grep requires glibc 2.28 or newer (found $libc)"
            ;;
        *)
            die 'zvec-grep requires Linux glibc 2.28 or newer'
            ;;
    esac

    if [ -e "$zg_launcher" ] || [ -L "$zg_launcher" ]; then
        [ -L "$zg_launcher" ] || die "refusing to overwrite unmanaged file: $zg_launcher"
        local launcher_target
        launcher_target="$(readlink -- "$zg_launcher")"
        case "$launcher_target" in
            "$zg_current/bin/zg"|"$zg_dist_root"/*/bin/zg) ;;
            *) die "refusing to overwrite unmanaged symlink: $zg_launcher -> $launcher_target" ;;
        esac
    fi

    local existing_version='' existing_out=''
    if [ -x "$zg_current/bin/zg" ]; then
        if command -v timeout >/dev/null; then
            existing_out="$(timeout 10 "$zg_current/bin/zg" --version 2>/dev/null || true)"
        else
            existing_out="$("$zg_current/bin/zg" --version 2>/dev/null || true)"
        fi
        if is_semver "$existing_out"; then
            existing_version="$existing_out"
        fi
    fi

    local zg_registry zg_meta_url meta_file
    zg_registry="${ZVEC_GREP_NPM_REGISTRY:-https://registry.npmjs.org}"
    zg_registry="${zg_registry%/}"
    zg_meta_url="$zg_registry/@zvec/zvec-grep-linux-x64-gnu/latest"
    meta_file="$(mktemp "$target/.zg-meta.XXXXXX")"
    cleanup_paths+=("$meta_file")

    local latest_version='' tarball_url='' tarball_shasum='' tarball_integrity=''
    if ! curl -fsSL --connect-timeout 15 --max-time 60 --output "$meta_file" "$zg_meta_url"; then
        rm -f -- "$meta_file"
        if [ -n "$existing_version" ]; then
            printf 'install.sh: warning: failed to check latest zvec-grep release (%s); keeping installed version %s\n' \
                "$zg_meta_url" "$existing_version" >&2
            ensure_zg_launcher
            zvec_grep_ready=true
            return 0
        fi
        die "failed to fetch latest zvec-grep metadata from $zg_meta_url"
    fi
    if ! latest_version="$(jq -er '.version | strings' "$meta_file" 2>/dev/null)"; then
        rm -f -- "$meta_file"
        if [ -n "$existing_version" ]; then
            printf 'install.sh: warning: invalid zvec-grep registry response (%s); keeping installed version %s\n' \
                "$zg_meta_url" "$existing_version" >&2
            ensure_zg_launcher
            zvec_grep_ready=true
            return 0
        fi
        die "invalid zvec-grep metadata from $zg_meta_url"
    fi
    tarball_url="$(jq -r '.dist.tarball // empty' "$meta_file")"
    tarball_shasum="$(jq -r '.dist.shasum // empty' "$meta_file")"
    tarball_integrity="$(jq -r '.dist.integrity // empty' "$meta_file")"
    rm -f -- "$meta_file"

    is_semver "$latest_version" || die "invalid zvec-grep version from registry: $latest_version"
    case "$tarball_url" in
        https://*) ;;
        http://127.0.0.1:*|http://localhost:*)
            case "$zg_registry" in
                http://127.0.0.1:*|http://localhost:*) ;;
                *) die "refusing non-HTTPS zvec-grep tarball URL from HTTPS registry: $tarball_url" ;;
            esac
            ;;
        *) die "invalid zvec-grep tarball URL: $tarball_url" ;;
    esac
    printf '%s\n' "$tarball_shasum" | LC_ALL=C grep -Eq '^[a-f0-9]{40}$' \
        || die 'invalid zvec-grep tarball shasum from registry'
    if [ -n "$tarball_integrity" ]; then
        printf '%s\n' "$tarball_integrity" | LC_ALL=C grep -Eq '^sha512-[A-Za-z0-9+/=]+$' \
            || die 'invalid zvec-grep tarball integrity from registry'
    fi

    if [ -n "$existing_version" ] && [ "$existing_version" = "$latest_version" ]; then
        ensure_zg_launcher
        cleanup_old_zg_versions "$latest_version"
        printf 'zvec-grep %s is already up to date.\n' "$latest_version"
        zvec_grep_ready=true
        return 0
    fi

    # Stage large archives on the target filesystem instead of /tmp (which may be tmpfs)
    # so extraction and final activation stay on one filesystem.
    mkdir -p -- "$zg_dist_root"
    local zg_staging
    zg_staging="$(mktemp -d "$zg_dist_root/.staging.XXXXXX")"
    cleanup_paths+=("$zg_staging")
    if ! curl -fsSL --connect-timeout 20 --max-time 600 --retry 2 \
        --output "$zg_staging/archive.tgz" "$tarball_url"; then
        rm -rf -- "$zg_staging"
        if [ -n "$existing_version" ]; then
            printf 'install.sh: warning: failed to download zvec-grep %s; keeping installed version %s\n' \
                "$latest_version" "$existing_version" >&2
            ensure_zg_launcher
            zvec_grep_ready=true
            return 0
        fi
        die "failed to download zvec-grep $latest_version from $tarball_url"
    fi

    local actual_shasum actual_integrity
    actual_shasum="$(sha1sum -- "$zg_staging/archive.tgz" | awk '{print $1}')"
    [ "$actual_shasum" = "$tarball_shasum" ] \
        || die "zvec-grep $latest_version archive shasum mismatch"
    if [ -n "$tarball_integrity" ] && command -v openssl >/dev/null && command -v base64 >/dev/null; then
        actual_integrity="sha512-$(openssl dgst -sha512 -binary "$zg_staging/archive.tgz" | base64 | tr -d '\n')"
        [ "$actual_integrity" = "$tarball_integrity" ] \
            || die "zvec-grep $latest_version archive integrity mismatch"
    fi

    tar -tzf "$zg_staging/archive.tgz" > "$zg_staging/paths"
    [ -s "$zg_staging/paths" ] || die 'empty zvec-grep archive'
    local entry_path
    while IFS= read -r entry_path; do
        case "$entry_path" in
            package|package/|package/*) ;;
            *) die "unsafe zvec-grep archive path: $entry_path" ;;
        esac
        case "/$entry_path/" in
            */../*|*/./*|*\\*) die "unsafe zvec-grep archive path: $entry_path" ;;
        esac
    done < "$zg_staging/paths"
    tar -tvzf "$zg_staging/archive.tgz" > "$zg_staging/types"
    LC_ALL=C awk 'substr($0,1,1)!="-" && substr($0,1,1)!="d" {exit 1}' "$zg_staging/types" \
        || die 'zvec-grep archive contains unsupported links or special files'

    tar -xzf "$zg_staging/archive.tgz" -C "$zg_staging"
    local pkg_dir="$zg_staging/package"
    [ -f "$pkg_dir/package.json" ] || die 'zvec-grep archive missing package.json'
    local pkg_name pkg_version
    pkg_name="$(jq -r '.name // empty' "$pkg_dir/package.json")"
    pkg_version="$(jq -r '.version // empty' "$pkg_dir/package.json")"
    [ "$pkg_name" = '@zvec/zvec-grep-linux-x64-gnu' ] && [ "$pkg_version" = "$latest_version" ] \
        || die "zvec-grep package identity mismatch: got ${pkg_name}@${pkg_version}, expected @zvec/zvec-grep-linux-x64-gnu@${latest_version}"

    [ -f "$pkg_dir/checksums.json" ] || die 'zvec-grep archive missing checksums.json'
    jq -e '
        (.schemaVersion == 1 or .schemaVersion == 3)
        and .target == "linux-x64-gnu"
        and (.files | type == "object")
        and (.files["bin/zg"] | type == "object")
    ' "$pkg_dir/checksums.json" >/dev/null \
        || die 'invalid zvec-grep checksums.json metadata'

    jq -r '.files | to_entries[] | [.key, (.value.bytes | tostring), (.value.sha256 // "")] | @tsv' \
        "$pkg_dir/checksums.json" > "$zg_staging/expected-files.tsv"
    cut -f 1 "$zg_staging/expected-files.tsv" | LC_ALL=C sort > "$zg_staging/declared-paths"
    (
        cd "$pkg_dir"
        for payload_dir in bin lib parts; do
            if [ -d "$payload_dir" ]; then
                find "$payload_dir" -type f -print
            fi
        done
    ) | LC_ALL=C sort > "$zg_staging/actual-paths"
    cmp -s "$zg_staging/declared-paths" "$zg_staging/actual-paths" \
        || die 'zvec-grep payload file list does not match checksums.json'

    local rel_path expected_bytes expected_sha256 file_path actual_bytes actual_sha256
    while IFS=$'\t' read -r rel_path expected_bytes expected_sha256; do
        case "$rel_path" in
            bin/*|lib/*|parts/*) ;;
            *) die "invalid zvec-grep payload path: $rel_path" ;;
        esac
        case "/$rel_path/" in
            */../*|*/./*|*\\*) die "invalid zvec-grep payload path: $rel_path" ;;
        esac
        printf '%s\n' "$expected_bytes" | LC_ALL=C grep -Eq '^[0-9]+$' \
            || die "invalid byte size in checksums.json for $rel_path"
        printf '%s\n' "$expected_sha256" | LC_ALL=C grep -Eq '^[a-f0-9]{64}$' \
            || die "invalid sha256 in checksums.json for $rel_path"
        file_path="$pkg_dir/$rel_path"
        [ -f "$file_path" ] && [ ! -L "$file_path" ] \
            || die "zvec-grep payload is not a regular file: $rel_path"
        actual_bytes="$(stat -c %s -- "$file_path")"
        [ "$actual_bytes" = "$expected_bytes" ] \
            || die "zvec-grep payload size mismatch for $rel_path"
        actual_sha256="$(sha256sum -- "$file_path" | awk '{print $1}')"
        [ "$actual_sha256" = "$expected_sha256" ] \
            || die "zvec-grep payload sha256 mismatch for $rel_path"
    done < "$zg_staging/expected-files.tsv"

    chmod 0755 -- "$pkg_dir/bin/zg"
    local staged_version
    if command -v timeout >/dev/null; then
        staged_version="$(timeout 10 "$pkg_dir/bin/zg" --version)" \
            || die 'staged zvec-grep executable failed version check'
    else
        staged_version="$("$pkg_dir/bin/zg" --version)" \
            || die 'staged zvec-grep executable failed version check'
    fi
    [ "$staged_version" = "$latest_version" ] \
        || die "staged zvec-grep version mismatch: got $staged_version, expected $latest_version"

    local zg_version_dir="$zg_dist_root/$latest_version"
    rm -rf -- "$zg_version_dir"
    mv -- "$pkg_dir" "$zg_version_dir"

    if [ -n "$existing_version" ] && [ -x "$zg_current/bin/zg" ]; then
        if command -v timeout >/dev/null; then
            timeout 15 "$zg_current/bin/zg" --server off >/dev/null 2>&1 \
                || printf 'install.sh: warning: failed to stop previous zvec-grep daemon before switching to %s\n' \
                    "$latest_version" >&2
        else
            "$zg_current/bin/zg" --server off >/dev/null 2>&1 \
                || printf 'install.sh: warning: failed to stop previous zvec-grep daemon before switching to %s\n' \
                    "$latest_version" >&2
        fi
    fi

    ln -sfn -- "$latest_version" "$zg_dist_root/.current.tmp.$$"
    mv -Tf -- "$zg_dist_root/.current.tmp.$$" "$zg_current"
    ensure_zg_launcher
    rm -rf -- "$zg_staging"
    cleanup_old_zg_versions "$latest_version"

    if [ -n "$existing_version" ]; then
        printf 'Upgraded zvec-grep from %s to %s (%s). Reconnect MCP (/mcps or /reload) if OpenCode is running.\n' \
            "$existing_version" "$latest_version" "$zg_launcher"
    else
        printf 'Installed zvec-grep %s to %s\n' "$latest_version" "$zg_launcher"
    fi
    case ":${PATH:-}:" in
        *":$HOME/.local/bin:"*|*":$HOME/.local/bin/:"*) ;;
        *) printf 'Note: %s is not on PATH; add it to run zg directly in your shell.\n' "$HOME/.local/bin" ;;
    esac
    zvec_grep_ready=true
}

mkdir -p "$target"
config="$target/opencode.json"
if [ -e "$config" ]; then
    [ -f "$config" ] || die "not a regular file: $config"
fi
if has_x86_64_avx2; then
    install_zvec_grep
else
    printf 'Skipping zvec-grep installation (requires Linux x86_64 with AVX2).\n'
fi
if "$zvec_grep_ready"; then
    config_tmp="$(mktemp "$target/.opencode.json.XXXXXX")"
    cleanup_paths+=("$config_tmp")
    jq --arg zg_bin "$zg_launcher" \
        '.mcp.servers.zvec_grep = {type: "local", command: [$zg_bin, "--server", "--stdio"], codemode: true}' \
        "$script_dir/templates/opencode.json" > "$config_tmp"
    install -m 0600 "$config_tmp" "$config"
    rm -f -- "$config_tmp"
else
    install -m 0600 "$script_dir/templates/opencode.json" "$config"
fi
install -m 0644 "$script_dir/AGENTS.global.md" "$target/AGENTS.md"
# Model instructions and their explicit mapping mirror the models-md layout in
# the config directory; the local plugin reads them on each request and never
# registers them as skills.
mkdir -p "$target/models-md"
# Remove artifacts from earlier layouts: copied model bodies and a separate
# reference file that now lives inside gpt-6.md.
if [ -d "$target/model-skills" ]; then
    rm -rf -- "$target/model-skills"
fi
rm -f -- "$target/models-md/references/verification.md" "$target/models-md/gpt.md"
rmdir --ignore-fail-on-non-empty -- "$target/models-md/references" 2>/dev/null || true
cp -a "$script_dir/models-md/." "$target/models-md/"
if "$manage_skills"; then
    install_skills
else
    # A read-only mount may predate the move to models-md; only the host can
    # remove those copies, and until then they would also be exposed as skills.
    stale=
    for skill in avoid-overengineering calibrate-fable constrain-opus; do
        if [ -e "$skills_target/$skill" ]; then
            stale="$stale $skill"
        fi
    done
    if [ -n "$stale" ]; then
        printf 'install.sh: shared skills still contain old model skills:%s\n' "$stale" >&2
        printf 'install.sh: run install.sh on the host to remove them.\n' >&2
    fi
    printf 'Shared skills at %s are mounted read-only; left unchanged.\n' "$skills_target"
fi
mkdir -p "$target/plugins"
install -m 0644 "$script_dir/plugins/adopt-catalog.ts" "$target/plugins/adopt-catalog.ts"
install -m 0644 "$script_dir/plugins/cap-context.ts" "$target/plugins/cap-context.ts"
install -m 0644 "$script_dir/plugins/credentials.ts" "$target/plugins/credentials.ts"
install -m 0644 "$script_dir/plugins/models-md.ts" "$target/plugins/models-md.ts"
rm -rf -- "$target/plugins/commander"
rm -rf -- "$target/plugins/orchestrator"
mkdir -p "$target/plugins/orchestrator"
for orchestrator_file in package.json prompt.ts rpc.ts server.ts tui.ts; do
    install -m 0644 "$script_dir/plugins/orchestrator/$orchestrator_file" "$target/plugins/orchestrator/$orchestrator_file"
done
rm -rf -- "$target/plugins/deepseek-fallback"
mkdir -p "$target/plugins/deepseek-fallback"
for fallback_file in package.json rpc.ts server.ts tui.ts; do
    install -m 0644 "$script_dir/plugins/deepseek-fallback/$fallback_file" "$target/plugins/deepseek-fallback/$fallback_file"
done
rm -rf -- "$target/plugins/compaction-prompt"
mkdir -p "$target/plugins/compaction-prompt"
for compaction_file in package.json server.ts first.md update.md shared.md; do
    install -m 0644 "$script_dir/plugins/compaction-prompt/$compaction_file" "$target/plugins/compaction-prompt/$compaction_file"
done
rm -rf -- "$target/plugins/user-sanity"
mkdir -p "$target/plugins/user-sanity"
for user_sanity_file in package.json rpc.ts server.ts tui.tsx; do
    install -m 0644 "$script_dir/plugins/user-sanity/$user_sanity_file" "$target/plugins/user-sanity/$user_sanity_file"
done
mkdir -p "$target/user-sanity"
rm -f -- "$target/user-sanity/profile.example.md"
install -m 0644 "$script_dir/plugins/user-sanity/profile.md" "$target/user-sanity/profile.md"
rm -f -- "$target/plugins/inject-model-skills.ts"
git config --global user.email '40174982+HeXis-YS@users.noreply.github.com'
git config --global user.name 'HeXis-YS'
# Keep both host ignore files aligned; do not infer the target from
# core.excludesFile.
for git_ignore_path in "$HOME/.gitignore_global" "$HOME/.gitignore_template"; do
    for entry in .opencode .codex .zvec-grep; do
        if [ -f "$git_ignore_path" ] && grep -qxF -- "$entry" "$git_ignore_path"; then
            continue
        fi
        # Avoid joining the new entry to a final line without a newline.
        if [ -s "$git_ignore_path" ] && [ -n "$(tail -c 1 -- "$git_ignore_path")" ]; then
            printf '\n' >> "$git_ignore_path"
        fi
        printf '%s\n' "$entry" >> "$git_ignore_path"
    done
done
printf 'Installed OpenCode configuration, rules, and plugins to %s\n' "$target"
