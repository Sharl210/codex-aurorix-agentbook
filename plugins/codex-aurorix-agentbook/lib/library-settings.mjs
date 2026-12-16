import { constants } from 'node:fs'
import { access, lstat, mkdir, opendir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir, release } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PLANES } from './abook.js'

const marker = 'abook.memory.layout.v1'
const versionPattern = /^[a-f0-9-]{36}$/

function problem(code) {
  return Object.assign(new Error(code), { code })
}

function localPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f\u007f]/u.test(path)) throw problem('invalid_path')
  // In Windows, choose a fully qualified local drive. A single leading
  // backslash depends on the working drive. UNC paths contact other hosts.
  if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) throw problem('invalid_path')
  return resolve(path)
}

export async function readSettingsFile(paths) {
  let settings
  try { settings = JSON.parse(await readFile(paths.configFile, 'utf8')) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    settings = {}
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw problem('invalid_settings')
  return settings
}

export async function updateSettings(paths, update) {
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 })
  const lock = join(paths.dataDir, 'settings.lock')
  for (let attempt = 0; ; attempt++) {
    try { await mkdir(lock, { mode: 0o700 }); break }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (attempt >= 80) throw problem('settings_locked')
      await delay(25)
    }
  }
  const temp = paths.configFile + '.' + randomUUID() + '.tmp'
  try {
    const settings = await readSettingsFile(paths)
    const result = await update(settings)
    await writeFile(temp, JSON.stringify(settings, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temp, paths.configFile)
    return result
  } finally {
    try { await rm(temp, { force: true }) }
    finally { await rm(lock, { recursive: true, force: true }) }
  }
}

function platformName() {
  if (process.platform === 'linux' && (process.env.WSL_DISTRO_NAME || /microsoft/i.test(release()))) return 'wsl'
  return process.platform
}

export async function getLibrarySettings(paths) {
  const saved = await readSettingsFile(paths)
  return librarySettings(paths, saved)
}

function librarySettings(paths, saved) {
  const defaultPath = paths.defaultBookRoot ?? paths.bookRoot
  return {
    path: saved.bookRoot === undefined ? defaultPath : localPath(saved.bookRoot),
    defaultPath,
    platform: platformName(),
    libraryVersion: versionPattern.test(saved.libraryVersion ?? '') ? saved.libraryVersion : 'default',
  }
}

export async function invalidateLibraryViews(paths, expected) {
  return updateSettings(paths, saved => {
    const current = librarySettings(paths, saved)
    if (current.path !== expected.path || current.libraryVersion !== expected.libraryVersion) {
      throw problem('library_changed')
    }
    saved.libraryVersion = randomUUID()
    return { ...current, libraryVersion: saved.libraryVersion }
  })
}

async function getDirectory(path) {
  try {
    const canonical = localPath(await realpath(path))
    if (!(await lstat(canonical)).isDirectory()) throw problem('invalid_path')
    return canonical
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) throw problem('invalid_path')
    throw error
  }
}

async function prepareLibrary(path) {
  const requested = localPath(path)
  let target
  try { target = await getDirectory(requested) }
  catch (error) {
    if (error.code !== 'invalid_path') throw error
    // A typed path may create one new library folder beneath an existing one.
    const parent = await getDirectory(dirname(requested))
    const destination = join(parent, parse(requested).base)
    try { await mkdir(destination, { mode: 0o700 }) }
    catch (cause) {
      if (cause.code !== 'EEXIST') throw cause
    }
    target = await getDirectory(destination)
  }
  try { await access(target, constants.R_OK | constants.W_OK) }
  catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw problem('unwritable_path')
    throw error
  }
  const directory = await opendir(target)
  let first
  try { first = await directory.read() }
  finally { await directory.close() }
  if (!first) return { target, empty: true }
  try {
    const markerFile = join(target, marker)
    const layout = await lstat(markerFile)
    if (!layout.isFile() || layout.size > 128 || (await readFile(markerFile, 'utf8')).trim() !== marker) {
      throw problem('invalid_library')
    }
    for (const directory of [join(target, 'planes'), ...PLANES.flatMap(plane => {
      const path = join(target, 'planes', plane)
      return [path, join(path, 'records')]
    })]) {
      if (!(await lstat(directory)).isDirectory()) throw problem('invalid_library')
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) throw problem('invalid_library')
    throw error
  }
  return { target, empty: false }
}

export async function setLibraryRoot(paths, requested, expectedVersion, initialize) {
  return updateSettings(paths, async saved => {
    const currentVersion = versionPattern.test(saved.libraryVersion ?? '') ? saved.libraryVersion : 'default'
    if (expectedVersion !== undefined && currentVersion !== expectedVersion) throw problem('library_changed')
    if (requested === null) delete saved.bookRoot
    else {
      const { target, empty } = await prepareLibrary(requested)
      if (empty) await initialize(target)
      saved.bookRoot = target
    }
    saved.libraryVersion = randomUUID()
    return {
      path: saved.bookRoot ?? paths.defaultBookRoot ?? paths.bookRoot,
      defaultPath: paths.defaultBookRoot ?? paths.bookRoot,
      platform: platformName(),
      libraryVersion: saved.libraryVersion,
    }
  })
}

async function pickerRoots(paths, settings) {
  const roots = []
  const add = async (name, path) => {
    try {
      const actual = await getDirectory(path)
      if (!roots.some(root => root.path === actual)) roots.push({ name, path: actual })
    } catch {}
  }
  await add('home', homedir())
  await add('data', paths.dataDir)
  if (settings.platform === 'android') await add('shared', '/storage/emulated/0')
  else if (settings.platform === 'wsl') await add('mounted', '/mnt')
  else if (settings.platform === 'darwin') await add('mounted', '/Volumes')
  if (settings.platform === 'win32') {
    // The browser and Node do not expose a portable system folder picker.
    const drives = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(letter => letter + ':\\')
    for (const path of drives) await add(path, path)
  } else await add('root', '/')
  return roots
}

export async function listLibraryFolders(paths, input) {
  const settings = await getLibrarySettings(paths)
  let path
  if (input === undefined) {
    try { path = await getDirectory(settings.path) }
    catch { path = await getDirectory(paths.dataDir) }
  } else path = await getDirectory(localPath(input))
  const folders = []
  try {
    const listing = await opendir(path)
    for await (const child of listing) {
      if (child.isDirectory() || (process.platform === 'android' && path === '/storage' && child.name === 'self')) {
        folders.push({ name: child.name, path: join(path, child.name) })
      }
    }
  } catch (error) {
    if (['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) throw problem('invalid_path')
    throw error
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  const parent = dirname(path)
  return { path, parent: parent === path ? null : parent, folders, roots: await pickerRoots(paths, settings) }
}
