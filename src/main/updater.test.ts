import type { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// `vi.mock` factories are hoisted above every import in this file, so their
// fakes have to be built in `vi.hoisted` to exist by then.
const { squirrel, updater } = vi.hoisted(() => {
  const { EventEmitter } = require('node:events') as typeof import('node:events')
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    checkForUpdates: vi.fn(async () => null),
    quitAndInstall: vi.fn(),
  })
  return { squirrel: new EventEmitter(), updater }
})

vi.mock('electron', () => ({ app: { isPackaged: true }, autoUpdater: squirrel }))
vi.mock('electron-updater', () => ({ default: { autoUpdater: updater } }))

const { Updater } = await import('./updater')

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

describe('Updater', () => {
  let subject: InstanceType<typeof Updater>

  beforeEach(() => {
    vi.useFakeTimers()
    for (const emitter of [updater, squirrel] as EventEmitter[]) emitter.removeAllListeners()
    updater.checkForUpdates.mockClear()
    updater.quitAndInstall.mockClear()
    subject = new Updater({ onStateChange: () => {} })
    subject.start()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // electron-updater reports the file downloaded before Squirrel has taken it over,
  // and a click on the offer in between did nothing at all.
  it('offers the update only once Squirrel has it', () => {
    updater.emit('update-downloaded', { version: '0.21.2' })
    expect(subject.getState().status).toBe('idle')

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

  // If Squirrel never takes the file, nothing is offered, and the next check hands it over again.
  it('keeps checking until Squirrel has the update', async () => {
    updater.emit('update-downloaded', { version: '0.21.2' })
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS)
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)

    squirrel.emit('update-downloaded')
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS)
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)
  })
})
