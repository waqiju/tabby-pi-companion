import { Injectable } from '@angular/core'
import { Subscription } from 'rxjs'
import {
    BaseTabComponent,
    ConfigService,
    GetRecoveryTokenOptions,
    LogService,
    Logger,
    RecoveryToken,
    TabRecoveryService,
} from 'tabby-core'
import { BaseTerminalTabComponent, TerminalDecorator } from 'tabby-terminal'

export const OSC_TITLE_PREFIX = '__PI_RESUME__:'
export const SSH_OSC_TITLE_PREFIX = '__TABBY_SSH__:'
const PATCHED_FLAG = Symbol('piCompanionRecoveryPatched')
const OUTPUT_SETTLE_MS = 600
const FALLBACK_DELAY_MS = 3500

export interface PiResumeState {
    v: 1
    cwd: string
    sessionFile?: string
    sessionId?: string
}

export interface SshHopState {
    localCwd: string
    args: string[]
    remoteCwd?: string
}

export interface SshResumeState {
    v: 1
    hops: SshHopState[]
}

export interface PiLaunchRequest {
    cwd?: string
    ssh?: SshResumeState
    launchPi?: boolean
}

export type ParsedOscPayload =
    | { action: 'start'; state: PiResumeState }
    | { action: 'clear' }
    | { action: 'ssh_push'; hop: SshHopState }
    | { action: 'ssh_pop' }
    | { action: 'ssh_clear' }
    | { action: 'ssh_cwd'; cwd: string }
    | null

function decodeBase64Json(b64: string): Record<string, any> | null {
    if (!b64) {
        return null
    }
    try {
        const jsonStr = Buffer.from(b64, 'base64').toString('utf8')
        const parsed = JSON.parse(jsonStr)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return null
        }
        return parsed as Record<string, any>
    } catch {
        return null
    }
}

function decodeBase64State(b64: string): ParsedOscPayload {
    const parsed = decodeBase64Json(b64)
    if (!parsed) {
        return null
    }
    const cwd = typeof parsed.c === 'string' ? parsed.c : parsed.cwd
    const sessionFile = typeof parsed.f === 'string' ? parsed.f : parsed.sessionFile
    const sessionId = typeof parsed.i === 'string' ? parsed.i : parsed.sessionId

    if (typeof cwd !== 'string' || cwd.length === 0) {
        return null
    }
    const hasFile = typeof sessionFile === 'string' && sessionFile.length > 0
    const hasId = typeof sessionId === 'string' && sessionId.length > 0
    if (!hasFile && !hasId) {
        return null
    }
    return {
        action: 'start',
        state: {
            v: 1,
            cwd,
            ...(hasFile ? { sessionFile } : {}),
            ...(hasId ? { sessionId } : {}),
        },
    }
}

function decodeBase64SshPush(b64: string): ParsedOscPayload {
    const parsed = decodeBase64Json(b64)
    if (!parsed) {
        return null
    }
    const localCwd = typeof parsed.c === 'string' ? parsed.c : parsed.localCwd
    const rawArgs = Array.isArray(parsed.a) ? parsed.a : parsed.args
    if (
        typeof localCwd !== 'string' ||
        localCwd.length === 0 ||
        !Array.isArray(rawArgs) ||
        rawArgs.length === 0 ||
        !rawArgs.every((item) => typeof item === 'string' && item.length > 0)
    ) {
        return null
    }
    const remoteCwd = typeof parsed.r === 'string'
        ? parsed.r
        : typeof parsed.remoteCwd === 'string'
            ? parsed.remoteCwd
            : undefined
    return {
        action: 'ssh_push',
        hop: {
            localCwd,
            args: [...rawArgs],
            ...(remoteCwd ? { remoteCwd } : {}),
        },
    }
}

function decodeBase64SshCwd(b64: string): ParsedOscPayload {
    const parsed = decodeBase64Json(b64)
    if (!parsed) {
        return null
    }
    const cwd = typeof parsed.c === 'string' ? parsed.c : parsed.cwd
    if (typeof cwd !== 'string' || cwd.length === 0) {
        return null
    }
    return { action: 'ssh_cwd', cwd }
}

/**
 * Parses an OSC payload emitted by the pi tabby-resume extension or SSH shell integration.
 * Supports OSC 0/2 (__PI_RESUME__:..., __TABBY_SSH__:...) and legacy OSC 7770 (pi-resume;...).
 */
export function parseOscPayload(data: string): ParsedOscPayload {
    if (!data || typeof data !== 'string') {
        return null
    }
    if (data === `${OSC_TITLE_PREFIX}clear` || data === 'pi-resume;clear') {
        return { action: 'clear' }
    }
    const titleStartPrefix = `${OSC_TITLE_PREFIX}start:`
    if (data.startsWith(titleStartPrefix)) {
        return decodeBase64State(data.slice(titleStartPrefix.length))
    }
    const legacyStartPrefix = 'pi-resume;start;'
    if (data.startsWith(legacyStartPrefix)) {
        return decodeBase64State(data.slice(legacyStartPrefix.length))
    }

    if (data.startsWith(SSH_OSC_TITLE_PREFIX)) {
        const rest = data.slice(SSH_OSC_TITLE_PREFIX.length)
        if (rest === 'pop') {
            return { action: 'ssh_pop' }
        }
        if (rest === 'clear') {
            return { action: 'ssh_clear' }
        }
        if (rest.startsWith('push:')) {
            return decodeBase64SshPush(rest.slice('push:'.length))
        }
        if (rest.startsWith('cwd:')) {
            return decodeBase64SshCwd(rest.slice('cwd:'.length))
        }
    }

    return null
}

function escapePosixSingleQuoted(value: string): string {
    return value.replace(/'/g, "'\\''")
}

function escapeWindowsDoubleQuoted(value: string): string {
    return value.replace(/"/g, '\\"')
}

export function cloneSshState(ssh: SshResumeState | undefined): SshResumeState | undefined {
    if (!ssh || !Array.isArray(ssh.hops) || ssh.hops.length === 0) {
        return undefined
    }
    return {
        v: 1,
        hops: ssh.hops.map((hop) => ({
            localCwd: hop.localCwd,
            args: [...hop.args],
            ...(hop.remoteCwd ? { remoteCwd: hop.remoteCwd } : {}),
        })),
    }
}

/**
 * Wraps an innermost remote command in 1 or more nested POSIX `ssh` hops,
 * returning the command to send into the local Tabby shell.
 */
function wrapSshHopsCommand(hops: SshHopState[], innermostCmd: string): string {
    let inner = innermostCmd
    for (let i = hops.length - 1; i >= 0; i--) {
        const hop = hops[i]
        const escapedArgs = hop.args.map((arg) => `'${escapePosixSingleQuoted(arg)}'`).join(' ')
        const sshCmd = inner
            ? `LC_TABBY_PI_COMPANION=1 command ssh -t -o SendEnv=LC_TABBY_PI_COMPANION ${escapedArgs} '${escapePosixSingleQuoted(inner)}'`
            : `LC_TABBY_PI_COMPANION=1 command ssh -o SendEnv=LC_TABBY_PI_COMPANION ${escapedArgs}`
        const cdPrefix = hop.localCwd
            ? `cd '${escapePosixSingleQuoted(hop.localCwd)}' 2>/dev/null; `
            : ''
        if (i > 0) {
            inner = `${cdPrefix}{ ${sshCmd}; printf '\\033]0;__TABBY_SSH__:pop\\007'; }; exec "\${SHELL:-/bin/bash}" -l`
        } else {
            return ` ${cdPrefix}{ ${sshCmd}; printf '\\033]0;__TABBY_SSH__:clear\\007'; }\r`
        }
    }
    return ''
}

/**
 * Builds the shell command used to restore a pi and/or SSH session in its original directory.
 */
export function buildResumeCommand(state?: PiResumeState, ssh?: SshResumeState): string {
    if (ssh && Array.isArray(ssh.hops) && ssh.hops.length > 0) {
        const lastHop = ssh.hops[ssh.hops.length - 1]
        let inner = ''
        if (state) {
            const target = state.sessionFile || state.sessionId
            const piCmd = target
                ? `pi --session '${escapePosixSingleQuoted(target)}'`
                : 'pi -c'
            const remoteDir = state.cwd || lastHop.remoteCwd
            const innerScript = remoteDir
                ? `cd '${escapePosixSingleQuoted(remoteDir)}' 2>/dev/null; ${piCmd}; exec "\${SHELL:-/bin/bash}" -l`
                : `${piCmd}; exec "\${SHELL:-/bin/bash}" -l`
            inner = `exec "\${SHELL:-/bin/bash}" -lic '${escapePosixSingleQuoted(innerScript)}'`
        } else if (lastHop.remoteCwd) {
            inner = `cd '${escapePosixSingleQuoted(lastHop.remoteCwd)}' 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l`
        }
        return wrapSshHopsCommand(ssh.hops, inner)
    }

    if (!state) {
        return ''
    }

    const target = state.sessionFile || state.sessionId
    const isPosix = state.cwd.startsWith('/') || !!state.sessionFile?.startsWith('/')
    if (isPosix) {
        // Leading space keeps bash history clean when ignorespace/ignoreboth is enabled.
        const cwd = escapePosixSingleQuoted(state.cwd)
        if (!target) {
            return ` cd '${cwd}' && pi -c\r`
        }
        const session = escapePosixSingleQuoted(target)
        return ` cd '${cwd}' && pi --session '${session}'\r`
    }
    const cwd = escapeWindowsDoubleQuoted(state.cwd)
    if (!target) {
        return `cd /d "${cwd}" && pi -c\r`
    }
    const session = escapeWindowsDoubleQuoted(target)
    return `cd /d "${cwd}" && pi --session "${session}"\r`
}

/**
 * Builds the shell command used to launch a fresh pi and/or SSH session in a duplicated tab.
 */
export function buildLaunchCommand(req: PiLaunchRequest): string {
    if (req.ssh && Array.isArray(req.ssh.hops) && req.ssh.hops.length > 0) {
        const lastHop = req.ssh.hops[req.ssh.hops.length - 1]
        let inner = ''
        if (req.launchPi !== false) {
            const remoteDir = req.cwd?.trim() || lastHop.remoteCwd
            const innerScript = remoteDir
                ? `cd '${escapePosixSingleQuoted(remoteDir)}' 2>/dev/null; pi; exec "\${SHELL:-/bin/bash}" -l`
                : `pi; exec "\${SHELL:-/bin/bash}" -l`
            inner = `exec "\${SHELL:-/bin/bash}" -lic '${escapePosixSingleQuoted(innerScript)}'`
        } else if (lastHop.remoteCwd) {
            inner = `cd '${escapePosixSingleQuoted(lastHop.remoteCwd)}' 2>/dev/null; exec "\${SHELL:-/bin/bash}" -l`
        }
        return wrapSshHopsCommand(req.ssh.hops, inner)
    }

    const cwd = req.cwd?.trim()
    if (!cwd) {
        return 'pi\r'
    }
    if (cwd.startsWith('/')) {
        return ` cd '${escapePosixSingleQuoted(cwd)}' && pi\r`
    }
    return `cd /d "${escapeWindowsDoubleQuoted(cwd)}" && pi\r`
}

function isTerminalControlReply(data: Buffer | string): boolean {
    if (typeof data === 'string') {
        return data.length > 0 && data.charCodeAt(0) === 0x1b
    }
    return Buffer.isBuffer(data) && data.length > 0 && data[0] === 0x1b
}

/**
 * Tracks active pi session state per terminal tab and hooks Tabby's recovery serialization.
 */
@Injectable()
export class PiResumeStore {
    private states = new WeakMap<BaseTabComponent, PiResumeState>()
    private sshStates = new WeakMap<BaseTabComponent, SshResumeState>()
    private pendingDuplicateLaunches = new WeakMap<BaseTabComponent, PiLaunchRequest>()
    private logger: Logger

    constructor(log: LogService) {
        this.logger = log.create('piCompanion')
    }

    get(tab: BaseTabComponent): PiResumeState | undefined {
        return this.states.get(tab)
    }

    set(tab: BaseTabComponent, state: PiResumeState): void {
        this.states.set(tab, state)
    }

    clear(tab: BaseTabComponent): void {
        this.states.delete(tab)
    }

    getSsh(tab: BaseTabComponent): SshResumeState | undefined {
        return this.sshStates.get(tab)
    }

    setSsh(tab: BaseTabComponent, state: SshResumeState): void {
        const cloned = cloneSshState(state)
        if (cloned) {
            this.sshStates.set(tab, cloned)
        } else {
            this.sshStates.delete(tab)
        }
    }

    pushSshHop(tab: BaseTabComponent, hop: SshHopState): void {
        const current = this.sshStates.get(tab)
        const hops = current ? [...current.hops] : []
        hops.push({
            localCwd: hop.localCwd,
            args: [...hop.args],
            ...(hop.remoteCwd ? { remoteCwd: hop.remoteCwd } : {}),
        })
        this.sshStates.set(tab, { v: 1, hops })
    }

    popSshHop(tab: BaseTabComponent): void {
        const current = this.sshStates.get(tab)
        if (!current || current.hops.length <= 1) {
            this.sshStates.delete(tab)
            return
        }
        this.sshStates.set(tab, {
            v: 1,
            hops: current.hops.slice(0, -1),
        })
    }

    clearSsh(tab: BaseTabComponent): void {
        this.sshStates.delete(tab)
    }

    updateSshRemoteCwd(tab: BaseTabComponent, cwd: string): void {
        const current = this.sshStates.get(tab)
        if (!current || current.hops.length === 0) {
            return
        }
        const hops = current.hops.map((hop, idx) =>
            idx === current.hops.length - 1 ? { ...hop, remoteCwd: cwd } : hop,
        )
        this.sshStates.set(tab, { v: 1, hops })
    }

    markForDuplicateLaunch(tab: BaseTabComponent, req: PiLaunchRequest): void {
        this.pendingDuplicateLaunches.set(tab, req)
    }

    clearDuplicateLaunch(tab: BaseTabComponent): void {
        this.pendingDuplicateLaunches.delete(tab)
    }

    patchTabRecovery(tabRecovery: TabRecoveryService): void {
        const target = tabRecovery as any
        if (!target || target[PATCHED_FLAG]) {
            return
        }
        target[PATCHED_FLAG] = true

        const origGetFull = tabRecovery.getFullRecoveryToken.bind(tabRecovery)
        tabRecovery.getFullRecoveryToken = async (
            tab: BaseTabComponent,
            options?: GetRecoveryTokenOptions,
        ): Promise<RecoveryToken | null> => {
            const token = await origGetFull(tab, options)
            if (token && options?.includeState) {
                const state = this.states.get(tab)
                if (state) {
                    (token as any).piResume = state
                    this.logger.debug('Saved piResume into recovery token', state)
                }
                const sshState = this.sshStates.get(tab)
                if (sshState && sshState.hops.length > 0) {
                    (token as any).sshResume = cloneSshState(sshState)
                    this.logger.debug('Saved sshResume into recovery token', sshState)
                }
            } else if (token && !options?.includeState) {
                const launch = this.pendingDuplicateLaunches.get(tab)
                if (launch) {
                    (token as any).piLaunch = launch
                    this.logger.info('Attached piLaunch into duplicate token', launch)
                }
            }
            return token
        }

        const origRecoverTab = tabRecovery.recoverTab.bind(tabRecovery)
        tabRecovery.recoverTab = async (token: RecoveryToken) => {
            const tabParams = await origRecoverTab(token)
            const piResume = (token as any)?.piResume
            const sshResume = (token as any)?.sshResume
            const piLaunch = (token as any)?.piLaunch
            if (tabParams && piResume && typeof piResume === 'object') {
                this.logger.info('Restoring piResume from recovery token', piResume)
                tabParams.inputs = {
                    ...(tabParams.inputs ?? {}),
                    __piResume: piResume,
                }
            }
            if (tabParams && sshResume && typeof sshResume === 'object') {
                this.logger.info('Restoring sshResume from recovery token', sshResume)
                tabParams.inputs = {
                    ...(tabParams.inputs ?? {}),
                    __sshResume: sshResume,
                }
            }
            if (tabParams && piLaunch && typeof piLaunch === 'object') {
                this.logger.info('Restoring piLaunch from duplicate token', piLaunch)
                tabParams.inputs = {
                    ...(tabParams.inputs ?? {}),
                    __piLaunch: piLaunch,
                }
            }
            return tabParams
        }
    }
}

interface AttachmentCleanup {
    subscriptions: Subscription[]
    oscDisposables: Array<{ dispose(): void }>
    timers: ReturnType<typeof setTimeout>[]
    cancelled: boolean
    oscRegistered: boolean
}

/**
 * Listens for pi session OSC signals and triggers auto-resume on recovered tabs.
 */
@Injectable()
export class PiResumeTerminalDecorator extends TerminalDecorator {
    private cleanups = new WeakMap<BaseTerminalTabComponent<any>, AttachmentCleanup>()
    private logger: Logger

    constructor(
        private store: PiResumeStore,
        private config: ConfigService,
        log: LogService,
    ) {
        super()
        this.logger = log.create('piCompanion')
    }

    attach(terminal: BaseTerminalTabComponent<any>): void {
        super.attach(terminal)

        const cleanup: AttachmentCleanup = {
            subscriptions: [],
            oscDisposables: [],
            timers: [],
            cancelled: false,
            oscRegistered: false,
        }
        this.cleanups.set(terminal, cleanup)

        // Part A: Listen for pi resume signals via OSC 0/2 (ConPTY-safe) and OSC 7770.
        const registerOsc = () => {
            if (cleanup.cancelled || cleanup.oscRegistered) {
                return
            }
            const xterm = (terminal.frontend as any)?.xterm
            const registerOscHandler = xterm?.parser?.registerOscHandler
            if (typeof registerOscHandler !== 'function') {
                return
            }
            cleanup.oscRegistered = true

            const handleOsc = (data: string, isTitleOsc: boolean): boolean => {
                const isCompanionTitleOsc =
                    data.startsWith(OSC_TITLE_PREFIX) || data.startsWith(SSH_OSC_TITLE_PREFIX)
                if (isTitleOsc && !isCompanionTitleOsc) {
                    return false
                }
                const parsed = parseOscPayload(data)
                if (!parsed) {
                    return isTitleOsc && isCompanionTitleOsc
                }
                switch (parsed.action) {
                    case 'start':
                        this.store.set(terminal, parsed.state)
                        this.logger.info('Captured pi session state via OSC', parsed.state)
                        break
                    case 'clear':
                        this.store.clear(terminal)
                        this.logger.info('Cleared pi session state via OSC')
                        break
                    case 'ssh_push':
                        this.store.clear(terminal)
                        this.store.pushSshHop(terminal, parsed.hop)
                        this.logger.info('Captured SSH hop via OSC', parsed.hop)
                        break
                    case 'ssh_pop':
                        this.store.clear(terminal)
                        this.store.popSshHop(terminal)
                        this.logger.info('Popped SSH hop via OSC')
                        break
                    case 'ssh_clear':
                        this.store.clear(terminal)
                        this.store.clearSsh(terminal)
                        this.logger.info('Cleared SSH state via OSC')
                        break
                    case 'ssh_cwd':
                        this.store.updateSshRemoteCwd(terminal, parsed.cwd)
                        this.logger.debug('Updated SSH remote cwd via OSC', parsed.cwd)
                        break
                }
                ;(terminal as any).recoveryStateChangedHint?.next()
                return true
            }

            for (const [code, isTitleOsc] of [
                [0, true],
                [2, true],
                [7770, false],
            ] as const) {
                const disposable = registerOscHandler.call(xterm.parser, code, (data: string) =>
                    handleOsc(data, isTitleOsc),
                )
                if (disposable && typeof disposable.dispose === 'function') {
                    cleanup.oscDisposables.push(disposable)
                }
            }
        }

        if (terminal.frontendIsReady) {
            registerOsc()
        }
        cleanup.subscriptions.push(
            terminal.frontendReady$.subscribe(() => registerOsc()),
        )

        // Part B: Auto-resume on recovered tab, or auto-launch pi/ssh on duplicated tab.
        const pendingResume: PiResumeState | undefined = (terminal as any).__piResume
        delete (terminal as any).__piResume
        const pendingSsh: SshResumeState | undefined = (terminal as any).__sshResume
        delete (terminal as any).__sshResume
        const pendingLaunch: PiLaunchRequest | undefined = (terminal as any).__piLaunch
        delete (terminal as any).__piLaunch

        const hasValidSsh = !!(pendingSsh && Array.isArray(pendingSsh.hops) && pendingSsh.hops.length > 0)

        if ((pendingResume || hasValidSsh) && this.config.store?.piCompanion?.autoResume !== false) {
            // Preserve state immediately in case Tabby is terminated again before OSC arrives.
            if (pendingResume) {
                this.store.set(terminal, pendingResume)
            }
            if (hasValidSsh && pendingSsh) {
                this.store.setSsh(terminal, pendingSsh)
            }
            const cmd = buildResumeCommand(pendingResume, hasValidSsh ? pendingSsh : undefined)
            if (cmd) {
                this.logger.info('Scheduled auto-resume for recovered tab', { pendingResume, pendingSsh })
                this.scheduleCommand(terminal, cmd, cleanup, 'auto-resume')
            }
        } else if (pendingLaunch) {
            if (pendingLaunch.ssh && Array.isArray(pendingLaunch.ssh.hops) && pendingLaunch.ssh.hops.length > 0) {
                this.store.setSsh(terminal, pendingLaunch.ssh)
            }
            this.logger.info('Scheduled launch for duplicated tab', pendingLaunch)
            this.scheduleCommand(terminal, buildLaunchCommand(pendingLaunch), cleanup, 'duplicate-with-pi')
        }
    }

    private scheduleCommand(
        terminal: BaseTerminalTabComponent<any>,
        command: string,
        cleanup: AttachmentCleanup,
        reasonLabel: string,
    ): void {
        let fired = false
        let sessionSub: Subscription | null = null
        let outputSub: Subscription | null = null
        let inputSub: Subscription | null = null

        const clearCommandTimersAndSubs = () => {
            cleanup.timers.forEach(t => clearTimeout(t))
            cleanup.timers = []
            sessionSub?.unsubscribe()
            sessionSub = null
            outputSub?.unsubscribe()
            outputSub = null
            inputSub?.unsubscribe()
            inputSub = null
        }

        const fireCommand = () => {
            if (fired || cleanup.cancelled) {
                return
            }
            fired = true
            clearCommandTimersAndSubs()
            this.logger.info(`Sending pi ${reasonLabel} command`, command.trim())
            if (typeof terminal.sendInput === 'function') {
                terminal.sendInput(command)
            }
        }

        const cancelCommand = () => {
            if (fired) {
                return
            }
            fired = true
            clearCommandTimersAndSubs()
            this.logger.info(`Cancelled pi ${reasonLabel} due to user input`)
        }

        // Cancel pending command injection on actual user typing, ignoring ESC-prefixed terminal query replies.
        inputSub = terminal.input$.subscribe((data) => {
            if (!isTerminalControlReply(data)) {
                cancelCommand()
            }
        })
        cleanup.subscriptions.push(inputSub)

        const attachToSession = (session: NonNullable<BaseTerminalTabComponent<any>['session']>) => {
            if (fired || cleanup.cancelled) {
                return
            }

            // Fallback timer in case shell prompt emits nothing within 3.5s.
            const fallbackTimer = setTimeout(fireCommand, FALLBACK_DELAY_MS)
            cleanup.timers.push(fallbackTimer)

            let outputTriggered = false
            outputSub = session.output$.subscribe((chunk: string) => {
                if (outputTriggered || fired || cleanup.cancelled) {
                    return
                }
                if (chunk && chunk.length > 0) {
                    outputTriggered = true
                    const settleTimer = setTimeout(fireCommand, OUTPUT_SETTLE_MS)
                    cleanup.timers.push(settleTimer)
                }
            })
            cleanup.subscriptions.push(outputSub)
        }

        if (terminal.session) {
            attachToSession(terminal.session)
        } else {
            sessionSub = terminal.sessionChanged$.subscribe((session) => {
                if (session) {
                    sessionSub?.unsubscribe()
                    sessionSub = null
                    attachToSession(session)
                }
            })
            cleanup.subscriptions.push(sessionSub)
        }
    }

    detach(terminal: BaseTerminalTabComponent<any>): void {
        const cleanup = this.cleanups.get(terminal)
        if (cleanup) {
            cleanup.cancelled = true
            cleanup.timers.forEach(t => clearTimeout(t))
            cleanup.timers = []
            cleanup.subscriptions.forEach(s => s.unsubscribe())
            cleanup.subscriptions = []
            cleanup.oscDisposables.forEach(d => d.dispose())
            cleanup.oscDisposables = []
            this.cleanups.delete(terminal)
        }
        super.detach(terminal)
    }
}
