import { Injector } from '@angular/core'
import {
    AppService,
    BaseTabComponent,
    MenuItemOptions,
    SplitTabComponent,
    TabContextMenuItemProvider,
} from 'tabby-core'
import { BaseTerminalTabComponent } from 'tabby-terminal'
import { cloneSshState, PiLaunchRequest, PiResumeStore } from './resume'

export const DUPLICATE_SMART_HOTKEY_ID = 'duplicate-tab-smart'
const PATCHED_MENU_FLAG = Symbol('piCompanionDuplicateMenuPatched')

function isSplitTab(tab: BaseTabComponent): tab is SplitTabComponent {
    return typeof (tab as SplitTabComponent).getFocusedTab === 'function'
}

function isTerminalTab(tab: BaseTabComponent | null | undefined): tab is BaseTerminalTabComponent<any> {
    return !!tab && typeof (tab as any).sendInput === 'function'
}

function getFocusedTerminalTab(tab: BaseTabComponent | null | undefined): BaseTerminalTabComponent<any> | null {
    if (!tab) {
        return null
    }
    if (isSplitTab(tab)) {
        const focused = tab.getFocusedTab()
        if (isTerminalTab(focused)) {
            return focused
        }
        return tab.getAllTabs().find(t => isTerminalTab(t)) ?? null
    }
    return isTerminalTab(tab) ? tab : null
}

async function duplicateWithLaunchRequest(
    app: AppService,
    store: PiResumeStore,
    tab: BaseTabComponent,
    sourceTerminal: BaseTerminalTabComponent<any>,
    req: PiLaunchRequest,
): Promise<BaseTabComponent | null> {
    store.markForDuplicateLaunch(sourceTerminal, req)
    try {
        return await app.duplicateTab(tab)
    } finally {
        store.clearDuplicateLaunch(sourceTerminal)
    }
}

/**
 * Duplicates the given tab and launches a fresh `pi` session in the new terminal,
 * preserving any active SSH hops and changing into the recorded `pi` working directory.
 */
export async function duplicateTabWithPi(
    app: AppService,
    store: PiResumeStore,
    tab: BaseTabComponent,
): Promise<BaseTabComponent | null> {
    const sourceTerminal = getFocusedTerminalTab(tab)
    if (!sourceTerminal) {
        return null
    }
    const cwd = store.get(sourceTerminal)?.cwd
    const ssh = cloneSshState(store.getSsh(sourceTerminal))
    return duplicateWithLaunchRequest(app, store, tab, sourceTerminal, {
        ...(cwd ? { cwd } : {}),
        ...(ssh ? { ssh } : {}),
        launchPi: true,
    })
}

/**
 * Duplicates the given tab and reconnects its active SSH hop stack to the recorded remote cwd.
 */
export async function duplicateTabWithSsh(
    app: AppService,
    store: PiResumeStore,
    tab: BaseTabComponent,
): Promise<BaseTabComponent | null> {
    const sourceTerminal = getFocusedTerminalTab(tab)
    if (!sourceTerminal) {
        return null
    }
    const ssh = cloneSshState(store.getSsh(sourceTerminal))
    if (!ssh) {
        return app.duplicateTab(tab)
    }
    return duplicateWithLaunchRequest(app, store, tab, sourceTerminal, {
        ssh,
        launchPi: false,
    })
}

/**
 * Duplicates the active tab with a fresh `pi` session (or active SSH connection)
 * if its focused terminal is running `pi` or `ssh`, or performs a regular duplicate otherwise.
 */
export async function duplicateTabSmart(
    app: AppService,
    store: PiResumeStore,
): Promise<BaseTabComponent | null> {
    const activeTab = app.activeTab
    if (!activeTab) {
        return null
    }
    const focusedTerminal = getFocusedTerminalTab(activeTab)
    if (focusedTerminal && store.get(focusedTerminal)) {
        return duplicateTabWithPi(app, store, activeTab)
    }
    if (focusedTerminal && store.getSsh(focusedTerminal)?.hops.length) {
        return duplicateTabWithSsh(app, store, activeTab)
    }
    return app.duplicateTab(activeTab)
}

/**
 * Patches Tabby's `CommonOptionsContextMenu` to insert "Duplicate with pi" right below
 * "Duplicate" when the tab's focused terminal currently runs `pi`.
 */
export function patchDuplicateContextMenu(
    injector: Injector,
    app: AppService,
    store: PiResumeStore,
): void {
    const rawProviders = injector.get<any>(TabContextMenuItemProvider as any, [])
    const providers: any[] = Array.isArray(rawProviders) ? rawProviders : rawProviders ? [rawProviders] : []
    const commonMenu = providers.find((p) => p?.constructor?.name === 'CommonOptionsContextMenu')
    if (!commonMenu || commonMenu[PATCHED_MENU_FLAG] || typeof commonMenu.getItems !== 'function') {
        return
    }
    commonMenu[PATCHED_MENU_FLAG] = true

    const origGetItems = commonMenu.getItems.bind(commonMenu)
    commonMenu.getItems = async (tab: BaseTabComponent, tabHeader?: boolean): Promise<MenuItemOptions[]> => {
        const items: MenuItemOptions[] = await origGetItems(tab, tabHeader)
        if (!tabHeader || !Array.isArray(items)) {
            return items
        }

        const focusedTerminal = getFocusedTerminalTab(tab)
        const hasPi = !!(focusedTerminal && store.get(focusedTerminal))
        const hasSsh = !!(focusedTerminal && store.getSsh(focusedTerminal)?.hops.length)
        if (!hasPi && !hasSsh) {
            return items
        }

        const smartItem: MenuItemOptions = hasPi
            ? {
                  label: 'Duplicate with pi',
                  commandLabel: 'Duplicate tab with pi',
                  click: () => {
                      void duplicateTabWithPi(app, store, tab)
                  },
              }
            : {
                  label: 'Duplicate SSH',
                  commandLabel: 'Duplicate SSH tab',
                  click: () => {
                      void duplicateTabWithSsh(app, store, tab)
                  },
              }

        const translate = (commonMenu as any).translate
        const dupLabel = typeof translate?.instant === 'function' ? translate.instant('Duplicate') : undefined
        const dupCmdLabel = typeof translate?.instant === 'function' ? translate.instant('Duplicate tab') : undefined

        const dupIdx = items.findIndex((item) =>
            item.commandLabel === 'Duplicate tab' ||
            item.label === 'Duplicate' ||
            (dupLabel && item.label === dupLabel) ||
            (dupCmdLabel && item.commandLabel === dupCmdLabel),
        )
        const insertIdx = dupIdx >= 0 ? dupIdx + 1 : Math.min(2, items.length)
        const result = items.slice()
        result.splice(insertIdx, 0, smartItem)
        return result
    }
}
