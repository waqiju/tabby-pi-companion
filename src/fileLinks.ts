import { fileURLToPath } from 'node:url'
import type { PlatformService } from 'tabby-core'

const patched = new WeakSet<PlatformService>()

// Windows ShellExecute can misread UTF-8 escapes in file URLs. Only convert
// plain drive paths, including mapped drives. Leave other URLs to Tabby.
function drivePath(uri: string): string | undefined {
    if (!/^file:/i.test(uri)) return
    try {
        const url = new URL(uri)
        if (url.host || url.search || url.hash || !/^\/[a-z]:\//i.test(url.pathname)) return
        const path = fileURLToPath(url, { windows: true })
        if (/^[a-z]:\\/i.test(path) && !/[\x00-\x1f\x7f]/.test(path)) return path
    } catch {
        // Invalid escapes and encoded separators cannot be converted safely.
    }
}

export function patchWindowsFileLinks(
    platform: PlatformService,
    enabled: () => boolean,
    os = process.platform,
): () => void {
    if (os !== 'win32' || patched.has(platform)) return () => {}
    const original = platform.openExternal
    const wrapped = async (uri: string) => {
        const path = enabled() ? drivePath(uri) : undefined
        if (!path) return original.call(platform, uri)
        const result = await platform.showMessageBox({
            type: 'warning',
            message: 'Open this file with the default application?',
            detail: path,
            buttons: ['Open', 'Cancel'],
            defaultId: 0,
            cancelId: 1,
        })
        if (result.response === 0) platform.openPath(path)
    }
    platform.openExternal = wrapped
    patched.add(platform)
    return () => {
        if (platform.openExternal === wrapped) {
            platform.openExternal = original
            patched.delete(platform)
        }
    }
}
