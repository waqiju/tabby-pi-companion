import { Injectable, Injector, NgModule, OnDestroy } from '@angular/core'
import { Subject, takeUntil } from 'rxjs'
import {
    AppService,
    ConfigProvider,
    ConfigService,
    HostAppService,
    HotkeyDescription,
    HotkeyProvider,
    HotkeysService,
    LogService,
    PlatformService,
    TabRecoveryService,
} from 'tabby-core'
import { TerminalDecorator } from 'tabby-terminal'
import { CTRL_ENTER_HOTKEY_ID, sendCtrlEnter } from './ctrlEnter'
import {
    DUPLICATE_SMART_HOTKEY_ID,
    duplicateTabSmart,
    patchDuplicateContextMenu,
} from './duplicatePi'
import { patchWindowsFileLinks } from './fileLinks'
import { patchWindowsPasteNewlines } from './pasteNewlines'
import { patchLocalPtySpawn } from './ptyEnv'
import { PiResumeStore, PiResumeTerminalDecorator } from './resume'

@Injectable()
export class PiCompanionConfigProvider extends ConfigProvider {
    defaults = {
        hotkeys: {
            [CTRL_ENTER_HOTKEY_ID]: ['Ctrl-Enter'],
            [DUPLICATE_SMART_HOTKEY_ID]: ['Ctrl-Shift-D'],
            'split-bottom': [],
        },
        piCompanion: {
            autoResume: true,
            normalizePasteNewlines: true,
            fixWindowsFileLinks: true,
        },
    }
}

@Injectable()
export class PiCompanionHotkeyProvider extends HotkeyProvider {
    async provide(): Promise<HotkeyDescription[]> {
        return [
            {
                id: CTRL_ENTER_HOTKEY_ID,
                name: 'Send Ctrl+Enter (CSI 13;5u)',
            },
            {
                id: DUPLICATE_SMART_HOTKEY_ID,
                name: 'Duplicate tab (smart: launch pi if active)',
            },
        ]
    }
}

@Injectable()
export class PiCompanionService implements OnDestroy {
    private destroyed$ = new Subject<void>()
    private restoreFileLinks: () => void

    constructor(
        private app: AppService,
        hotkeys: HotkeysService,
        tabRecovery: TabRecoveryService,
        store: PiResumeStore,
        hostApp: HostAppService,
        platform: PlatformService,
        config: ConfigService,
        injector: Injector,
        log: LogService,
    ) {
        this.restoreFileLinks = patchWindowsFileLinks(platform, () => config.store.piCompanion?.fixWindowsFileLinks !== false)
        patchWindowsPasteNewlines(hostApp, config)
        patchLocalPtySpawn(injector, hostApp, config, log)
        store.patchTabRecovery(tabRecovery)
        patchDuplicateContextMenu(injector, this.app, store)
        hotkeys.hotkey$
            .pipe(takeUntil(this.destroyed$))
            .subscribe((id) => {
                if (id === CTRL_ENTER_HOTKEY_ID) {
                    sendCtrlEnter(this.app)
                } else if (id === DUPLICATE_SMART_HOTKEY_ID) {
                    void duplicateTabSmart(this.app, store)
                }
            })
    }

    ngOnDestroy(): void {
        this.restoreFileLinks()
        this.destroyed$.next()
        this.destroyed$.complete()
    }
}

@NgModule({
    providers: [
        { provide: ConfigProvider, useClass: PiCompanionConfigProvider, multi: true },
        { provide: HotkeyProvider, useClass: PiCompanionHotkeyProvider, multi: true },
        { provide: TerminalDecorator, useClass: PiResumeTerminalDecorator, multi: true },
        PiResumeStore,
        PiCompanionService,
    ],
})
export default class PiCompanionModule {
    constructor(_service: PiCompanionService) {}
}
