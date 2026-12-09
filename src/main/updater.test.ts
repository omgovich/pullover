import type { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UpdateState } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// `vi.mock` factories are hoisted above every import in this file, so their
// fakes have to be built in `vi.hoisted` to exist by then.
const { logs, squirrel, updater } = vi.hoisted(() => {
  const { EventEmitter } = require('node:events') as typeof import('node:events')
  const updater = Object.assign(new EventEmitter(), {
    logger: null as { error: (message?: unknown) => void } | null,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates: vi.fn(async () => null),
    quitAndInstall: vi.fn(),
  })
  return { logs: { dir: '' }, squirrel: new EventEmitter(), updater }
})

vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => logs.dir },
  autoUpdater: squirrel,
}))
vi.mock('electron-updater', () => ({ default: { autoUpdater: updater } }))

const { Updater } = await import('./updater')

describe('Updater', () => {
  let states: UpdateState[]
  let subject: InstanceType<typeof Updater>

  beforeEach(() => {
    vi.useFakeTimers()
    logs.dir = mkdtempSync(join(tmpdir(), 'pullover-updater-'))
    for (const emitter of [updater, squirrel] as EventEmitter[]) emitter.removeAllListeners()
    updater.checkForUpdates.mockClear()
    updater.quitAndInstall.mockClear()
    states = []
    subject = new Updater({ onStateChange: (state) => states.push(state) })
    subject.start()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(logs.dir, { recursive: true, force: true })
  })

  // electron-updater reports the file downloaded before Squirrel has taken it over,
  // and a click on the offer in between did nothing at all.
  it('offers the update only once Squirrel has it', () => {
    updater.emit('update-downloaded', { version: '0.21.2' })
    expect(subject.getState().status).toBe('downloading')

    squirrel.emit('update-downloaded')
    expect(subject.getState()).toEqual({ status: 'ready', version: '0.21.2' })
  })

  it('installs only an update Squirrel has', () => {
    updater.emit('update-downloaded', { version: '0.21.2' })
    subject.install()
    expect(updater.quitAndInstall).not.toHaveBeenCalled()

    squirrel.emit('update-downloaded')
    subject.install()
    expect(updater.quitAndInstall).toHaveBeenCalledOnce()
  })

  it('drops an update Squirrel failed to take, so the next check starts over', () => {
    updater.emit('update-downloaded', { version: '0.21.2' })
    updater.emit('error', new Error('Squirrel could not stage the update'))
    expect(subject.getState().status).toBe('idle')
  })

  it('keeps an update Squirrel has through a later error', () => {
    updater.emit('update-downloaded', { version: '0.21.2' })
    squirrel.emit('update-downloaded')
    updater.emit('error', new Error('next check failed'))
    expect(subject.getState().status).toBe('ready')
  })

  it('gives electron-updater a log file, since a packaged app has no console', () => {
    updater.logger?.error(new Error('Squirrel could not stage the update'))
    expect(readFileSync(join(logs.dir, 'updater.log'), 'utf8')).toContain(
      'error Error: Squirrel could not stage the update',
    )
  })
})
