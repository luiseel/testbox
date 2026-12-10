# Set up, update, or repair a worker on this host. Run by
# `testbox admin add-worker` and `testbox admin upgrade`. Safe to run again.
#
# Inputs:
#   TB_MODE          install (write the service config) or upgrade (code only)
#   TB_REPO_DIR TB_GIT_URL TB_GIT_REF TB_DATA_DIR
#   TB_REDIS_URL TB_API_URL TB_WORKER_TOKEN      (install)
#   TB_WORKER_ID TB_ADDRESS TB_CAPACITY TB_LABELS (install; id may be empty)

export MISE_YES=1

os=$(os_name)
repo=$(expand_home "$TB_REPO_DIR")
data_dir=$(expand_home "$TB_DATA_DIR")
bin_dir="$data_dir/bin"

ensure_tools() {
  have curl || pkg_install curl
  ensure_git
  if [ "$os" = macos ]; then
    have flock || pkg_install flock
    have mise || pkg_install mise
  else
    have flock || pkg_install util-linux
    if ! have mise; then
      log "install mise into ~/.local/bin"
      curl -fsSL https://mise.run | sh >&2
    fi
  fi
  have mise || fail "mise is not on PATH after install"
}

build() {
  cd "$repo"
  mise trust "$repo/mise.toml" >&2
  log "mise install (node and pnpm from mise.toml)"
  mise install >&2
  log "pnpm install"
  mise exec -- pnpm install --frozen-lockfile >&2
  log "build shared and worker"
  mise exec -- pnpm --filter @testbox/shared build >&2
  mise exec -- pnpm --filter @testbox/worker build >&2
}

# Stable paths for the service and for SSH commands from the CLI, which do
# not read shell profiles: $data_dir/bin/{node,flock,mise}.
link_bin() {
  mkdir -p "$bin_dir"
  node_path=$(cd "$repo" && mise exec -- node -p process.execPath)
  ln -sfn "$node_path" "$bin_dir/node"
  ln -sfn "$(command -v flock)" "$bin_dir/flock"
  ln -sfn "$(command -v mise)" "$bin_dir/mise"
  # The CLI runs ~/testbox/app/packages/worker/dist/snapshot-cli.js.
  if [ "$repo" != "$data_dir/app" ]; then
    if [ -e "$data_dir/app" ] && [ ! -L "$data_dir/app" ]; then
      fail "$data_dir/app exists and is not a link to $repo"
    fi
    ln -sfn "$repo" "$data_dir/app"
  fi
}

install_service() {
  local wid="$TB_WORKER_ID"
  [ -n "$wid" ] || wid="$(hostname -s | tr '[:upper:]' '[:lower:]')-1"
  worker_id="$wid"
  export TESTBOX_REPO="$repo" NODE_BIN="$bin_dir/node" TESTBOX_DATA_DIR="$data_dir"
  export REDIS_URL="$TB_REDIS_URL" TESTBOX_API_URL="$TB_API_URL" TESTBOX_WORKER_TOKEN="$TB_WORKER_TOKEN"
  export TESTBOX_WORKER_ID="$wid" TESTBOX_SSH_HOST="$(id -un)@$TB_ADDRESS" TESTBOX_CAPACITY="$TB_CAPACITY"
  export TESTBOX_LABELS="$TB_LABELS"
  if [ "$os" = macos ]; then
    sh "$repo/deploy/install-launchagent.sh" >&2
  else
    loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || warn "could not enable linger; the worker stops when $(id -un) logs out"
    sh "$repo/deploy/install-systemd.sh" >&2
  fi
}

restart_service() {
  if [ "$os" = macos ]; then
    launchctl kickstart -k "gui/$(id -u)/com.testbox.worker" >&2 ||
      fail "the worker LaunchAgent is not loaded. Run testbox admin add-worker for this host."
  else
    systemctl --user restart testbox-worker.service >&2 ||
      fail "the worker service is not installed. Run testbox admin add-worker for this host."
  fi
}

# macOS blocks a LaunchAgent from the LAN until someone allows Local Network
# for node. SSH sessions are not blocked, so only the worker log shows it.
local_network_blocked() {
  [ "$os" = macos ] || { printf false; return; }
  local log_file="$data_dir/logs/worker.stderr.log"
  sleep 8
  if [ -f "$log_file" ] && tail -n 20 "$log_file" | grep -q EHOSTUNREACH; then printf true; else printf false; fi
}

# simq queues iOS builds and leases simulators, so jobs on one Mac do not
# overload it. Clone it next to the app and put it on the job PATH.
install_simq() {
  [ "$os" = macos ] || return 0
  local dir="$data_dir/simq"
  if [ -d "$dir/.git" ]; then
    log "update simq"
    git -C "$dir" pull --quiet --ff-only >&2 || warn "could not update simq in $dir"
  else
    log "clone simq into $dir"
    git clone --quiet --depth 1 "$simq_git_url" "$dir" >&2 || {
      warn "could not clone $simq_git_url; jobs cannot use simq"
      return 0
    }
  fi
  mkdir -p "$bin_dir"
  ln -sfn "$dir/skills/simq/bin/simq" "$bin_dir/simq"
  # Make the pool one time. A second run keeps the pool the operator tuned.
  if [ "$xcode" = true ] && [ ! -f "$HOME/.simq/state.json" ]; then
    log "simq init"
    "$bin_dir/simq" init >&2 || warn "simq init failed. Run it on this Mac as $(id -un)."
  fi
}

simq_git_url="${TB_SIMQ_GIT_URL:-https://github.com/luiseel/simq.git}"
xcode=false
if [ "$os" = macos ] && xcodebuild -version >/dev/null 2>&1; then xcode=true; fi

ensure_tools
sync_repo "$repo"
build
link_bin
install_simq
worker_id="${TB_WORKER_ID:-}"
if [ "$TB_MODE" = install ]; then
  install_service
else
  restart_service
fi

simq=false
if [ -x "$bin_dir/simq" ]; then simq=true; fi
blocked=$(local_network_blocked)
result "{\"os\":\"$os\",\"workerId\":\"$(json_escape "$worker_id")\",\"xcode\":$xcode,\"simq\":$simq,\"localNetworkBlocked\":$blocked,\"node\":\"$(json_escape "$("$bin_dir/node" -v)")\"}"
