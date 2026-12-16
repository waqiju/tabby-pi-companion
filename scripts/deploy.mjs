import fs from 'node:fs'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(__dirname, '..')

function defaultPluginsRoot() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'tabby', 'plugins')
  }
  if (process.platform === 'linux' && /microsoft/i.test(os.release())) {
    const appData = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $env:APPDATA'], { encoding: 'utf8' }).trim()
    if (path.win32.isAbsolute(appData)) {
      const root = execFileSync('wslpath', ['-u', appData], { encoding: 'utf8' }).trim()
      if (path.isAbsolute(root)) return path.join(root, 'tabby', 'plugins')
    }
  }
  throw new Error('Cannot locate Tabby plugins. Set TABBY_PLUGINS_DIR explicitly.')
}

const pluginsRoot = process.env.TABBY_PLUGINS_DIR || defaultPluginsRoot()

const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'))
const targetDir = path.join(pluginsRoot, 'node_modules', pkg.name)

fs.mkdirSync(targetDir, { recursive: true })

// Write a clean package.json without devDependencies and without node_modules
const deployPkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  author: pkg.author || 'local',
  keywords: pkg.keywords,
  main: pkg.main,
  types: pkg.types,
  license: pkg.license,
  peerDependencies: pkg.peerDependencies,
}
fs.writeFileSync(
  path.join(targetDir, 'package.json'),
  JSON.stringify(deployPkg, null, 2) + '\n',
  'utf8',
)

// Copy dist/ cleanly
const srcDist = path.join(projectRoot, 'dist')
const dstDist = path.join(targetDir, 'dist')
fs.rmSync(dstDist, { recursive: true, force: true })
fs.cpSync(srcDist, dstDist, { recursive: true })

// Ensure %APPDATA%\tabby\plugins\package.json exists and tracks the plugin
const rootPkgPath = path.join(pluginsRoot, 'package.json')
let rootPkg = { dependencies: {} }
if (fs.existsSync(rootPkgPath)) {
  try {
    rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
  } catch {
    rootPkg = { dependencies: {} }
  }
}
if (!rootPkg.dependencies || typeof rootPkg.dependencies !== 'object') {
  rootPkg.dependencies = {}
}
rootPkg.dependencies[pkg.name] = pkg.version
fs.writeFileSync(rootPkgPath, JSON.stringify(rootPkg, null, 2) + '\n', 'utf8')

console.log(`Deployed ${pkg.name}@${pkg.version} -> ${targetDir}`)

// Deploy bundled pi extension to ~/.pi/agent/extensions/tabby-resume.ts
const piExtensionsDir =
  process.env.PI_EXTENSIONS_DIR ||
  path.join(os.homedir(), '.pi', 'agent', 'extensions')
const srcExtension = path.join(projectRoot, 'pi-extension', 'tabby-resume.ts')
const dstExtension = path.join(piExtensionsDir, 'tabby-resume.ts')

fs.mkdirSync(piExtensionsDir, { recursive: true })
fs.copyFileSync(srcExtension, dstExtension)
console.log(`Deployed pi extension -> ${dstExtension}`)

// Deploy SSH shell integration to ~/.pi/agent/tabby-ssh-integration.sh
const piAgentDir = path.dirname(piExtensionsDir)
const srcShellIntegration = path.join(projectRoot, 'shell', 'tabby-ssh-integration.sh')
const dstShellIntegration = path.join(piAgentDir, 'tabby-ssh-integration.sh')

fs.mkdirSync(piAgentDir, { recursive: true })
fs.copyFileSync(srcShellIntegration, dstShellIntegration)
console.log(`Deployed SSH shell integration -> ${dstShellIntegration}`)
