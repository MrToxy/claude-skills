#!/usr/bin/env bash
set -euo pipefail
cfg=/host/vm.json
home=$(jq -r .home $cfg)
for name in CLAUDE_CODE_OAUTH_TOKEN CODEX_CHATGPT_TOKEN NPM_TOKEN; do
  [[ -z "${!name:-}" || "${!name}" == '$MSB_'* ]] || { echo "$name is a real token in the VM: refusing to start" >&2; exit 1; }
done
chmod 1777 /tmp
[[ "$(getent passwd node | cut -d: -f6)" == "$home" ]] || usermod -d "$home" node
chown node:node "$home"
as_node() { runuser -u node -- env HOME="$home" USER=node LOGNAME=node SHELL=/bin/bash "$@"; }
if [[ -f /.msb/tls/ca.pem ]]; then
  certs=/run/orca-vm/certs
  mkdir -p $certs
  cp /etc/ssl/certs/ca-certificates.crt $certs/ca.pem
  echo 'Acquire::https::CAInfo "/dev/orca-vm-certs/ca.pem";' >$certs/apt.conf
  openssl pkcs12 -export -nokeys -jdktrust anyExtendedKeyUsage -in $certs/ca.pem -out $certs/ca.p12 -passout pass:changeit
  chmod 644 $certs/*
fi
if ! pgrep -x dockerd >/dev/null; then
  rm -rf /run/docker /run/docker.pid /run/containerd
  setsid dockerd >/var/log/dockerd.log 2>&1 </dev/null &
fi

add_repo() {
  local slug=$1 path=$2 name=$3 email=$4
  if [[ -d "$path/.git" ]]; then return; fi
  as_node mkdir -p "$(dirname "$path")"
  as_node git clone -q "https://github.com/$slug.git" "$path"
  as_node git -C "$path" config user.name "$name"
  as_node git -C "$path" config user.email "$email"
  if [[ -d "/host/carry/$slug" ]]; then
    as_node rsync -a "/host/carry/$slug/" "$path/"
    (cd "/host/carry/$slug" && ls -A) | sed 's#^#/#' | as_node tee -a "$path/.git/info/exclude" >/dev/null
  fi
}

if [[ ! -f "$home/.orca-vm/ready" ]]; then
  as_node rsync -a /host/home/ "$home/"
  [[ -z "${NPM_TOKEN:-}" ]] || echo "//registry.npmjs.org/:_authToken=$NPM_TOKEN" | as_node tee "$home/.npmrc" >/dev/null
  if [[ -f /.msb/tls/ca.pem ]]; then
    as_node mkdir -p "$home/.pki/nssdb"
    as_node certutil -d "sql:$home/.pki/nssdb" -N --empty-password
    as_node certutil -d "sql:$home/.pki/nssdb" -A -t C,, -n microsandbox -i /.msb/tls/ca.pem
  fi
  jobs=()
  while IFS=$'\t' read -r slug path name email; do
    add_repo "$slug" "$path" "$name" "$email" </dev/null &
    jobs+=($!)
  done < <(jq -r '.repos[] | [.slug, .path, .name, .email] | @tsv' $cfg)
  if [[ -f "$home/.conventions/package-lock.json" ]]; then
    (cd "$home/.conventions" && as_node npm ci --silent >&2) &
    jobs+=($!)
  fi
  for job in "${jobs[@]}"; do wait "$job"; done
  as_node mkdir -p "$home/.orca-vm"
  as_node touch "$home/.orca-vm/ready"
fi

run=/run/orca-vm
mkdir -p $run && rm -f $run/recipe.json
root=$(jq -r '.repos[0].path' $cfg)
cd "$root"
as_node ORCA_INSTANCE_ID="$(jq -r .name $cfg)" setsid nohup orca-ide serve --port 6768 --bind 0.0.0.0 --project-root "$root" \
  --pairing-address "ws://127.0.0.1:$(jq -r .orcaPort $cfg)" --recipe-json >$run/recipe.json 2>$run/serve.log </dev/null &
for _ in $(seq 60); do
  if jq -e .pairingCode $run/recipe.json >/dev/null 2>&1; then
    jq -r '.repos[].path' $cfg | while read -r path; do
      as_node orca-ide repo add --path "$path" >/dev/null 2>&1 </dev/null || echo "orca could not add $path" >&2
    done
    cat $run/recipe.json
    exit 0
  fi
  sleep 0.5
done
echo "orca serve did not start:" >&2
tail -30 $run/serve.log >&2
exit 1
