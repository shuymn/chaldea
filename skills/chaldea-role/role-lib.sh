# shellcheck shell=sh disable=SC2154
# Sourced by role-continue and role-send (docs/design/r4-cross-host.md D3 to D5).

lower=abcdefghijklmnopqrstuvwxyz
upper=ABCDEFGHIJKLMNOPQRSTUVWXYZ
digits=0123456789
hex='[0123456789abcdef]'
h4=$hex$hex$hex$hex
uuid_shape=$h4$h4-$h4-$h4-$h4-$h4$h4$h4
nl='
'
cr=$(printf '\r')
transport='-o BatchMode=yes -o StrictHostKeyChecking=yes -o ControlPath=none'
# shellcheck disable=SC2016
ps_guard='; if ($LASTEXITCODE -is [int]) { exit $LASTEXITCODE } else { exit 1 }'

fail() {
    printf '%s: %s\n' "$me" "$1" >&2
    exit 1
}

quote() {
    printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

is_uuid() {
    # shellcheck disable=SC2254
    case $1 in $uuid_shape) return 0 ;; esac
    return 1
}

hosts_lookup() {
    role=$1 dest='' shell=''
    base=${XDG_CONFIG_HOME:-}
    if [ -z "$base" ]; then
        [ -n "${HOME:-}" ] || return 0
        base=$HOME/.config
    fi
    for dir in "$base" "$base/chaldea-role"; do
        if [ -d "$dir" ] && [ ! -x "$dir" ]; then
            fail "$dir cannot be searched for the hosts file; nothing sent"
        fi
    done
    hosts=$base/chaldea-role/hosts
    [ -e "$hosts" ] || [ -L "$hosts" ] || return 0
    [ -f "$hosts" ] && [ -r "$hosts" ] || fail "$hosts is unreadable; nothing sent"
    # shellcheck disable=SC2094
    tr -d '\000' <"$hosts" | cmp -s - "$hosts" ||
        fail "$hosts is unreadable or holds a NUL byte; nothing sent"
    lines=$(cat -- "$hosts" && echo .) || fail "$hosts is unreadable; nothing sent"
    lines=${lines%.}
    seen=' ' n=0
    while IFS= read -r line; do
        n=$((n + 1))
        bad="$hosts:$n: malformed line (want: <name> <ssh-destination> <sh|powershell>); nothing sent"
        set -f
        # shellcheck disable=SC2086
        set -- $line
        set +f
        case ${1-} in '' | '#'*) continue ;; esac
        [ $# -eq 3 ] || fail "$bad"
        case $1 in
            [$lower$digits]*) ;;
            *) fail "$bad" ;;
        esac
        case $1 in *[!$lower${digits}_-]*) fail "$bad" ;; esac
        [ ${#1} -le 64 ] || fail "$bad"
        case $2 in
            *@*) user=${2%@*} host=${2#*@} ;;
            *) user=x host=$2 ;;
        esac
        case $user in '' | -* | *[!$lower$upper${digits}._-]*) fail "$bad" ;; esac
        case $host in '' | -* | .* | *[!$lower$upper${digits}._-]*) fail "$bad" ;; esac
        case $3 in sh | powershell) ;; *) fail "$bad" ;; esac
        case $seen in *" $1 "*) fail "$hosts:$n: a second line for $1; nothing sent" ;; esac
        seen="$seen$1 "
        if [ "$1" = "$role" ]; then
            dest=$2 shell=$3
        fi
    done <<EOF
$lines
EOF
}

remote_tmp() {
    base=${TMPDIR:-/tmp}
    case $base in /*) ;; *) base=$(pwd)/$base ;; esac
    tmp=$(mktemp -d "$base/chaldea-role.XXXXXX")
}

use_tmp() {
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    out=$tmp/out err=$tmp/err
}

one_object() {
    jq -e -s 'length == 1 and (.[0] | type) == "object"' "$out" >/dev/null 2>&1
}

field() {
    jq -r --arg k "$1" '.[$k] | strings' "$out"
}

need() {
    for tool in "$@"; do
        command -v "$tool" >/dev/null 2>&1 || fail "$tool is not on PATH"
    done
}

remote_cmd() {
    case $shell in
        powershell) cmd=$1$ps_guard ;;
        *) cmd=$1 ;;
    esac
}

ssh_line() {
    printf 'ssh -T %s %s %s\n' "$transport" "$dest" "$(quote "$cmd")"
}

# ssh's own diagnostics go to `-E`, so the remote stderr compares exactly.
ssh_step() {
    : >"$tmp/ssh.log"
    code=0
    # shellcheck disable=SC2086
    ssh -T $transport -E "$tmp/ssh.log" "$dest" "$cmd" </dev/null >"$out" 2>"$err" || code=$?
}

sftp_step() {
    printf '%s\n' "$1" >"$tmp/batch"
    code=0
    # shellcheck disable=SC2086
    (cd "$2" && sftp -b "$tmp/batch" $transport "$dest" </dev/null >"$out" 2>"$err") || code=$?
}

ssh_log() {
    [ ! -s "$tmp/ssh.log" ] || cat "$tmp/ssh.log" >&2
}

nothing_sent() {
    cat "$err" >&2
    ssh_log
    fail "$dest: nothing sent"
}

remote_read() {
    remote_cmd "chaldea inspect '@$role' --json"
    ssh_step
    if [ "$code" -eq 0 ] && ! one_object; then
        cat "$out" >&2
        fail "$dest: inspect printed no single JSON object; nothing sent"
    fi
}

remote_thread() {
    t=$(field thread_id)
    is_uuid "$t" || fail "$dest: inspect named no thread id for @$role; nothing sent"
}

remote_args() {
    case $1 in '' | *[!$lower${digits}_-]*) fail "unusable agent name: $1; nothing sent" ;; esac
    # shellcheck disable=SC1111,SC1112
    case $2 in
        '' | *\'* | *\"* | *\\ | *'‘'* | *'’'* | *'‚'* | *'‛'* | *'“'* | *'”'* | *'„'* | \
            *"$nl"* | *"$cr"*)
            fail "unusable path for a remote command (a quote, a line break, or a trailing backslash): $2; nothing sent"
            ;;
    esac
}

remote_stage() {
    uuid=$(uuidgen | tr "$upper" "$lower") || fail "uuidgen failed; nothing sent"
    is_uuid "$uuid" || fail "uuidgen printed no UUID: $uuid; nothing sent"
    staged=chaldea-prompt-$uuid.txt
    mkdir "$tmp/stage"
    (umask 077 && printf '%s' "$1" >"$tmp/stage/$staged")
    : >"$tmp/ssh.log"
    sftp_step "put $staged" "$tmp/stage"
    rm -rf "$tmp/stage"
    if [ "$code" -ne 0 ]; then
        sed "s/chaldea-prompt-$uuid\.txt/<the prompt file>/g" "$err" >"$err.shown"
        mv "$err.shown" "$err"
        nothing_sent
    fi
}

result() {
    jq -e -r -s --arg verb "$1" --argjson code "$code" '
        def uuid: type == "string"
            and test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
        select(length == 1 and (.[0] | type) == "object") | .[0]
        | if $verb == "spawn" then
            select((.thread_id | uuid) and (.launch_id | uuid)
                and (.input_id == null or (.input_id | uuid))
                and (($code == 0 and .outcome == "started")
                    or ($code == 1 and .outcome == "spawn_failed")))
            | "\(.thread_id) \(.input_id // "")"
          else
            select((.input_id | uuid)
                and (($code == 0 and .reject_reason == null
                        and (.state | IN("queued", "sending", "sent", "acked", "unconfirmed")))
                    or ($code == 1 and .state == "rejected"
                        and (.reject_reason | type) == "string" and .reject_reason != "")))
            | "- \(.input_id)"
          end' "$out" 2>/dev/null
}

# `$2`: the thread id the printed wait names, empty for a spawn.
remote_write() {
    remote_cmd "$1 --prompt-file $staged --command-id $uuid"
    write=$(ssh_line)
    ssh_step
    verb=${1#chaldea }
    verb=${verb%% *}
    if ! known=$(result "$verb"); then
        cat "$out" "$err" >&2
        ssh_log
        remote_cmd "chaldea wait ${2:-<thread_id>} --until task --input <input_id>"
        printf '%s: outcome unknown on %s; rerun exactly:\n%s\n' "$me" "$dest" "$write" >&2
        printf '%s: then wait with the ids the rerun prints:\n' "$me" >&2
        ssh_line >&2
        exit 4
    fi
    t=${2:-${known%% *}} i=${known#* }
    status=$code
    cat "$out"
    cat "$err" >&2
    : >"$tmp/ssh.log"
    sftp_step "rm $staged" "$tmp"
    [ "$code" -eq 0 ] || printf '%s: could not remove %s on %s\n' "$me" "$staged" "$dest" >&2
    if [ "$status" -eq 0 ] && is_uuid "$i"; then
        remote_cmd "chaldea wait $t --until task --input $i"
        ssh_line >&2
    fi
    exit "$status"
}
