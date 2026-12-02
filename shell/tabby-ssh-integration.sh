# Tabby Pi Companion SSH & Remote CWD Shell Integration (bash / zsh)
# Active only inside Tabby terminals (TABBY_PI_COMPANION=1 or LC_TABBY_PI_COMPANION=1)
# and outside tmux/screen.

if [ -n "${_TABBY_SSH_INTEGRATION_LOADED:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

if { [ "${TABBY_PI_COMPANION:-}" != "1" ] && [ "${LC_TABBY_PI_COMPANION:-}" != "1" ]; } || [ -n "${TMUX:-}" ] || [ -n "${STY:-}" ]; then
    return 0 2>/dev/null || exit 0
fi

_TABBY_SSH_INTEGRATION_LOADED=1

_tabby_json_escape() {
    local s="$1"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\r'/\\r}"
    s="${s//$'\t'/\\t}"
    printf '%s' "$s"
}

_tabby_b64() {
    printf '%s' "$1" | base64 | tr -d '\r\n'
}

_tabby_ssh_emit() {
    printf '\033]0;__TABBY_SSH__:%s\007' "$1"
}

_tabby_ssh_is_interactive() {
    [ -t 0 ] && [ -t 1 ] || return 1

    local expect_val=0
    local end_of_opts=0
    local non_interactive=0
    local positional_count=0
    local arg

    for arg in "$@"; do
        if [ "$expect_val" -eq 1 ]; then
            expect_val=0
            continue
        fi
        if [ "$end_of_opts" -eq 1 ]; then
            positional_count=$((positional_count + 1))
            continue
        fi
        case "$arg" in
            --)
                end_of_opts=1
                ;;
            -O|-Q|-W)
                non_interactive=1
                expect_val=1
                ;;
            -O*|-Q*|-W*)
                non_interactive=1
                ;;
            -B|-b|-c|-D|-E|-e|-F|-I|-i|-J|-L|-l|-m|-o|-P|-p|-R|-S|-w)
                expect_val=1
                ;;
            -B*|-b*|-c*|-D*|-E*|-e*|-F*|-I*|-i*|-J*|-L*|-l*|-m*|-o*|-P*|-p*|-R*|-S*|-w*)
                ;;
            -*)
                case "$arg" in
                    *N*|*G*|*V*|*f*)
                        non_interactive=1
                        ;;
                esac
                ;;
            *)
                positional_count=$((positional_count + 1))
                ;;
        esac
    done

    [ "$non_interactive" -eq 0 ] && [ "$positional_count" -eq 1 ]
}

ssh() {
    if ! _tabby_ssh_is_interactive "$@"; then
        command ssh "$@"
        return $?
    fi

    local escaped_pwd
    escaped_pwd="$(_tabby_json_escape "$PWD")"
    local args_json=""
    local sep=""
    local arg
    for arg in "$@"; do
        args_json="${args_json}${sep}\"$(_tabby_json_escape "$arg")\""
        sep=","
    done

    local payload
    payload="{\"c\":\"${escaped_pwd}\",\"a\":[${args_json}]}"
    local b64
    b64="$(_tabby_b64 "$payload")"
    _tabby_ssh_emit "push:${b64}"

    LC_TABBY_PI_COMPANION=1 command ssh -o SendEnv=LC_TABBY_PI_COMPANION "$@"
    local rc=$?

    _tabby_ssh_emit "pop"
    return "$rc"
}

if [ -n "${SSH_CONNECTION:-}" ]; then
    _TABBY_SSH_LAST_CWD=""

    _tabby_ssh_report_cwd() {
        [ -t 1 ] || return 0
        if [ "${_TABBY_SSH_LAST_CWD:-}" = "$PWD" ]; then
            return 0
        fi
        _TABBY_SSH_LAST_CWD="$PWD"
        local escaped_pwd
        escaped_pwd="$(_tabby_json_escape "$PWD")"
        local b64
        b64="$(_tabby_b64 "{\"c\":\"${escaped_pwd}\"}")"
        _tabby_ssh_emit "cwd:${b64}"
    }

    if [ -n "${ZSH_VERSION:-}" ]; then
        autoload -Uz add-zsh-hook 2>/dev/null && add-zsh-hook precmd _tabby_ssh_report_cwd
    elif [ -n "${BASH_VERSION:-}" ]; then
        if declare -p PROMPT_COMMAND 2>/dev/null | grep -q 'declare -a'; then
            PROMPT_COMMAND=("_tabby_ssh_report_cwd" "${PROMPT_COMMAND[@]}")
        elif [ -n "${PROMPT_COMMAND:-}" ]; then
            PROMPT_COMMAND="_tabby_ssh_report_cwd; ${PROMPT_COMMAND}"
        else
            PROMPT_COMMAND="_tabby_ssh_report_cwd"
        fi
    fi

    _tabby_ssh_report_cwd
fi
