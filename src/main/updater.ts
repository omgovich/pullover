import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { UpdateState } from '@shared/types'
import { app, autoUpdater as squirrel } from 'electron'
// electron-updater is CommonJS while this process is ESM, so the named
// export cannot be bound: `import { autoUpdater }` type-checks and builds,
// then throws "Named export 'autoUpdater' not found" the moment the app
// starts. Reaching through the default export is the interop that works.
import electronUpdater from 'electron-updater'

const { autoUpdater } = electronUpdater

/**
 * How often to look for a new release. The app runs for weeks at a time, so
 * the interval is what actually delivers updates — the check at startup only
 * catches the rare relaunch.
 */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** A moment after launch, so the first check never competes with the first inbox fetch. */
const FIRST_CHECK_DELAY_MS = 30 * 1000

/** Past this the log starts over: it holds the last few weeks of checks, not a history. */
const LOG_LIMIT_BYTES = 1024 * 1024

export interface UpdaterDeps {
  /** Called whenever the state changes, so the tray and the window can follow it. */
  onStateChange: (state: UpdateState) => void
}

/**
 * Wraps electron-updater: downloads a new release quietly in the background
 * and then waits, because deciding when to restart belongs to the user.
 *
 * The app has no native notifications by design, so a ready update announces
 * itself only inside the app — a line in the tray menu and a marker in the
 * window header, both fed from `getState()`.
 */
export class Updater {
  private state: UpdateState = { status: 'idle', version: null }
  private downloadedVersion: string | null = null

  constructor(private readonly deps: UpdaterDeps) {}

  getState(): UpdateState {
    return this.state
  }

  /**
   * Begins checking. Does nothing unless the app is packaged: an unpackaged
   * build has no `app-update.yml`, so electron-updater would only ever throw,
   * and a dev run would report failures that say nothing about the release.
   */
  start(): void {
    if (!app.isPackaged) return

    // A packaged app's console goes nowhere, and an update that never arrives
    // leaves nothing else behind to say why.
    autoUpdater.logger = fileLogger()

    // The download is meant to go unnoticed; installing is not, so it waits
    // for `install()` or for the user to quit on their own.
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true

    autoUpdater.on('download-progress', () => {
      this.setState({ status: 'downloading', version: null })
    })

    // On macOS this only means electron-updater has the file. Squirrel still has
    // to take it over before `quitAndInstall` can do anything, so the update is
    // not offered yet.
    autoUpdater.on('update-downloaded', (info) => {
      this.downloadedVersion = info.version
      this.setState({ status: 'downloading', version: null })
    })

    squirrel.on('update-downloaded', () => {
      this.setState({ status: 'ready', version: this.downloadedVersion })
    })

    // A failed check is not worth surfacing: the user did not ask for one, and
    // the next check is hours away at worst. Reset so a failed download in
    // progress does not leave the interface claiming one is still running.
    // electron-updater has already logged it, stack included.
    autoUpdater.on('error', () => {
      if (this.state.status !== 'ready') this.setState({ status: 'idle', version: null })
    })

    // Neither timer is ever cleared: both live as long as the process, and
    // the app has no state in which it keeps running but stops updating.
    setInterval(() => this.check(), CHECK_INTERVAL_MS)
    setTimeout(() => this.check(), FIRST_CHECK_DELAY_MS)
  }

  /** Quits and relaunches into the downloaded version. */
  install(): void {
    if (this.state.status !== 'ready') return
    autoUpdater.quitAndInstall()
  }

  private check(): void {
    // Nothing to look for once a version is sitting there waiting.
    if (this.state.status === 'ready') return
    // Already logged and emitted as `error` by electron-updater before it rethrows.
    void autoUpdater.checkForUpdates().catch(() => {})
  }

  private setState(next: UpdateState): void {
    if (next.status === this.state.status && next.version === this.state.version) return
    this.state = next
    this.deps.onStateChange(next)
  }
}

function fileLogger(): NonNullable<typeof autoUpdater.logger> {
  let path: string | null = null
  try {
    path = join(app.getPath('logs'), 'updater.log')
    mkdirSync(dirname(path), { recursive: true })
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > LOG_LIMIT_BYTES) {
      writeFileSync(path, '')
    }
  } catch {
    // A log that cannot be written must not keep the app from updating.
  }

  const write =
    (level: string) =>
    (message?: unknown): void => {
      if (path === null) return
      try {
        appendFileSync(path, `${new Date().toISOString()} ${level} ${String(message)}\n`)
      } catch {
        // Losing a line is fine; losing the update over it is not.
      }
    }

  return { info: write('info'), warn: write('warn'), error: write('error'), debug: write('debug') }
}
