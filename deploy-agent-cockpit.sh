#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
ssh_key="${SSH_KEY:-$HOME/.ssh/pushca-backend.key}"
remote_host="${DEPLOY_HOST:-root@148.251.49.213}"
remote_dir="/data/nginx-pusher/data"
assets=(
    css/file-transfer-embedded-theme.css css/chat-room.css css/agent-cockpit.css css/agent-scenario.css
    images/provider-claude.svg images/provider-openai.svg images/provider-comagents.svg
    js/pushca.min.js js/pushca-channel.js js/cockpit-connection.js js/chat-room.js
    js/agent-metadata.js js/agent-scenario.js js/agent-flow.js css/agent-flow.css js/agent-cockpit.js
)
pages=(chat-room.html agent-cockpit.html)

[[ -f "$ssh_key" ]] || { echo "SSH key not found: $ssh_key" >&2; exit 1; }
for file in "${assets[@]}" "${pages[@]}"; do
    [[ -f "$file" ]] || { echo "File not found: $file" >&2; exit 1; }
done

# OpenSSH adds a temporary suffix when it creates the control socket.
control_dir="$(mktemp -d /tmp/acp.XXXXXX)"
control_socket="$control_dir/s"
cleanup() {
    if [[ -S "$control_socket" ]]; then
        ssh -i "$ssh_key" -S "$control_socket" -O exit "$remote_host" >/dev/null 2>&1 || true
    fi
    rm -f "$control_socket"
    rm -rf "$control_dir/pages"
    rmdir "$control_dir"
}
trap cleanup EXIT

# Publish copies of the pages with content hashes for their scripts and styles.
stage="$control_dir/pages"
mkdir "$stage"
for page in "${pages[@]}"; do
    cp "$page" "$stage/$page"
    for asset in "${assets[@]}"; do
        version="$(shasum -a 256 "$asset" | cut -c1-12)"
        sed -E -i.orig "s#\"${asset//./\\.}(\\?v=[^\"]*)?\"#\"${asset}?v=${version}\"#g" "$stage/$page"
    done
done

ssh -i "$ssh_key" -M -N -f -S "$control_socket" "$remote_host"
ssh_options=(-i "$ssh_key" -o BatchMode=yes -o ControlMaster=auto -o "ControlPath=$control_socket")
ssh "${ssh_options[@]}" "$remote_host" "mkdir -p '$remote_dir/css' '$remote_dir/images' '$remote_dir/js'"

for asset in "${assets[@]}"; do
    scp "${ssh_options[@]}" "$asset" "$remote_host:$remote_dir/$asset"
done
for page in "${pages[@]}"; do
    scp "${ssh_options[@]}" "$stage/$page" "$remote_host:$remote_dir/$page"
done

echo "Agent cockpit deployed to $remote_host:$remote_dir/agent-cockpit.html"
