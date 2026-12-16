import assert from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { patchWindowsFileLinks } from '../src/fileLinks.ts'

function fixture(response = 0) {
    const calls = []
    const platform = {
        async openExternal(uri) { assert.equal(this, platform); calls.push(['external', uri]) },
        async showMessageBox(options) {
            assert.equal(options.cancelId, 1)
            calls.push(['confirm', options.detail])
            return { response }
        },
        openPath(path) { calls.push(['open', path]) },
    }
    return { platform, calls }
}

test('confirm and open the same Windows path, decoding exactly once', async () => {
    const { platform, calls } = fixture()
    patchWindowsFileLinks(platform, () => true, 'win32')
    for (const name of ['fix', '补救', '补救++', '中文目录\\空 格#%2B😀']) {
        const path = `Q:\\garden\\${name}.l3.md`
        await platform.openExternal(pathToFileURL(path, { windows: true }).href)
        assert.deepEqual(calls.splice(0), [['confirm', path], ['open', path]])
    }
})

test('cancel, disable, duplicate registration and cleanup', async () => {
    const { platform, calls } = fixture(1)
    const original = platform.openExternal
    let active = true
    const restore = patchWindowsFileLinks(platform, () => active, 'win32')
    patchWindowsFileLinks(platform, () => true, 'win32')()
    const uri = 'file:///D:/a.md'
    await platform.openExternal(uri)
    active = false
    await platform.openExternal(uri)
    assert.deepEqual(calls, [['confirm', 'D:\\a.md'], ['external', uri]])
    restore()
    assert.equal(platform.openExternal, original)
})

test('leave other protocols, UNC and invalid paths to Tabby; no patch on other OSes', async () => {
    const { platform, calls } = fixture()
    const original = platform.openExternal
    for (const os of ['linux', 'darwin']) {
        patchWindowsFileLinks(platform, () => true, os)
        assert.equal(platform.openExternal, original)
    }
    patchWindowsFileLinks(platform, () => true, 'win32')
    for (const uri of ['http://example.org', 'https://example.org', 'file://server/share/a',
        'file:////server/share', 'file:///D:/%00', 'file:///D:/%2F', 'file:///D:/%ZZ', 'file:///D:/x#abc']) {
        await platform.openExternal(uri)
        assert.deepEqual(calls.splice(0), [['external', uri]])
    }
})
