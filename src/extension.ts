import type Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import { ConsoleLike, Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import type { HLJSApi } from 'highlight.js';
import type { LanguageFn } from 'highlight.js';

import { getDataPath, getHljsPath } from './lib/common/constants.js';
import { DbusService } from './lib/common/dbus.js';
import { ClipboardHistory, CopyousSettings, migrateSettings } from './lib/common/settings.js';
import { SoundManager, tryCreateSoundManager } from './lib/common/sound.js';
import { ClipboardEntry } from './lib/database/database.js';
import { ClipboardEntryTracker } from './lib/database/entryTracker.js';
import { ClipboardManager } from './lib/misc/clipboard.js';
import { MediaProbe } from './lib/misc/mediaProbe.js';
import { NotificationManager } from './lib/misc/notifications.js';
import { ShortcutManager } from './lib/misc/shortcuts.js';
import { ThemeManager } from './lib/misc/theme.js';
import { ClipboardDialog } from './lib/ui/clipboardDialog.js';
import { ClipboardIndicator } from './lib/ui/indicator.js';

Gio._promisify(Gio.File.prototype, 'enumerate_children_async');

const LanguageExtension = '.min.js';

export default class CopyousExtension extends Extension {
	public settings!: CopyousSettings;
	public logger!: ConsoleLike;

	public mediaProbe!: MediaProbe;

	public hljs: HLJSApi | null | undefined;
	private hljsMonitor: Gio.FileMonitor | undefined;
	private hljsLanguages: Set<string> | undefined;
	private hljsCallbacks: Set<() => void> | undefined;
	private hljsSourceId: number = 0;

	public themeManager: ThemeManager | undefined;

	public clipboardDialog: ClipboardDialog | undefined;
	private indicator: ClipboardIndicator | undefined;

	private dbus: DbusService | undefined;

	public notificationManager: NotificationManager | undefined;
	private soundManager: SoundManager | undefined;

	public shortcutsManager: ShortcutManager | undefined;

	private entryTracker: ClipboardEntryTracker | undefined;
	private historyLoadCount: number = 0;
	private historyTimeoutId: number = -1;
	private updateHistory: boolean = false;

	public clipboardManager: ClipboardManager | undefined;

	override enable() {
		this.settings = this.getSettings();
		migrateSettings(this.settings);

		this.logger = this.getLogger();
		const error = this.logger.error.bind(this.logger);

		// Workers
		this.mediaProbe = new MediaProbe(this);

		// Highlight.js
		this.initHljs().catch(error);

		// Theme
		this.themeManager = new ThemeManager(this);

		// UI
		this.clipboardDialog = new ClipboardDialog(this);
		this.clipboardDialog.connectObject(
			'notify::opened',
			async () => {
				// Update the history when the dialog is closed and an update was scheduled while the dialog was open
				if (!this.clipboardDialog?.opened && this.updateHistory) {
					await this.entryTracker?.deleteOldest();
				}
			},
			'copy',
			async (_: unknown, entry: ClipboardEntry) => {
				await this.clipboardManager?.copyEntry(entry);
				this.indicator?.showEntry(entry);
			},
			'paste',
			async (_: unknown, entry: ClipboardEntry) => {
				await this.clipboardManager?.pasteEntry(entry);
				this.indicator?.showEntry(entry);
			},
			'clear-history',
			(_: unknown, history: ClipboardHistory) => this.entryTracker?.clear(history),
			this,
		);

		this.indicator = new ClipboardIndicator(this);
		this.indicator.connectObject(
			'open-dialog',
			() => this.clipboardDialog?.open(),
			'clear-history',
			(_: unknown, history: ClipboardHistory) => this.entryTracker?.clear(history),
			this,
		);

		// DBus
		this.dbus = new DbusService();
		this.dbus.connectObject(
			'toggle',
			() => this.clipboardDialog?.toggle(),
			'show',
			() => this.clipboardDialog?.open(),
			'hide',
			() => this.clipboardDialog?.close(),
			'clear-history',
			(_: unknown, history: ClipboardHistory | -1) => this.entryTracker?.clear(history === -1 ? null : history),
			this,
		);

		// Feedback
		this.notificationManager = new NotificationManager(this);
		tryCreateSoundManager(this)
			.then((soundManager) => {
				if (soundManager) this.soundManager = soundManager;
			})
			.catch(error);

		// Shortcuts
		this.shortcutsManager = new ShortcutManager(this, this.clipboardDialog);
		this.shortcutsManager.connectObject(
			'open-clipboard-dialog',
			() => this.clipboardDialog?.dialogShortcut(),
			'toggle-incognito-mode',
			() => this.indicator?.toggleIncognito(),
			this,
		);

		// Database
		this.entryTracker = new ClipboardEntryTracker(this);
		this.initEntryTracker().catch(error);
		this.initHistoryTimeout();

		this.settings.connectObject(
			'changed::database-location',
			this.initEntryTracker.bind(this),
			'changed::database-backend',
			this.initEntryTracker.bind(this),
			'changed::history-time',
			this.initHistoryTimeout.bind(this),
			this,
		);

		// Clipboard Manager
		this.clipboardManager = new ClipboardManager(this, this.entryTracker);
		this.clipboardManager.connectObject(
			'clipboard',
			(_: unknown, entry: ClipboardEntry) => {
				this.clipboardDialog?.addEntry(entry);
				this.indicator?.showEntry(entry);
				this.indicator?.animate();
				this.notificationManager?.notification(entry).catch(error);
				this.soundManager?.playSound();
			},
			'text',
			(_: unknown, text: string) => {
				this.indicator?.showText(text);
				this.indicator?.animate();
				this.notificationManager?.textNotification(text);
				this.soundManager?.playSound();
			},
			'image',
			(_: unknown, image: Uint8Array, width: number, height: number) => {
				this.indicator?.showImageBytes(image);
				this.indicator?.animate();
				this.notificationManager?.imageNotification(image, width, height).catch(error);
				this.soundManager?.playSound();
			},
			this,
		);
	}

	private async initHljs() {
		if (this.hljs) return;

		const { settings } = this;
		const hljsPath = getHljsPath(this);
		try {
			const hljs = (await import(hljsPath.get_uri())) as { default: HLJSApi };

			// The extension can be disabled while waiting
			if (this.settings !== settings) return;
			this.hljs = hljs.default;

			// Disable file monitor
			this.hljsMonitor?.cancel();
			this.hljsMonitor = undefined;

			// Initialize extra languages
			await this.loadHljsLanguages();
			if (this.settings !== settings) return;

			// Notify one dependent per idle step, since all code cards together would block the shell
			const callbacks = this.hljsCallbacks;
			if (!callbacks) return;
			this.hljsSourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
				const [fn] = callbacks;
				if (fn) {
					callbacks.delete(fn);
					fn();
					return GLib.SOURCE_CONTINUE;
				}

				this.hljsCallbacks = undefined;
				this.hljsSourceId = 0;
				return GLib.SOURCE_REMOVE;
			});
		} catch {
			if (this.settings !== settings) return;
			this.hljs = null;

			// Automatically load highlight.js
			if (!this.hljsMonitor) {
				this.hljsMonitor = hljsPath.monitor(Gio.FileMonitorFlags.NONE, null);
				this.hljsMonitor.connectObject(
					'changed',
					async (_monitor: unknown, _file: unknown, _otherFile: unknown, eventType: Gio.FileMonitorEvent) => {
						if (eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT) {
							await this.initHljs();
						}
					},
					this,
				);
			}
		}
	}

	private async loadHljsLanguages() {
		this.hljsLanguages ??= new Set();

		if (!this.hljsMonitor) {
			const path = getDataPath(this).get_child('languages');
			this.hljsMonitor = path.monitor_directory(Gio.FileMonitorFlags.NONE, null);
			this.hljsMonitor.connectObject(
				'changed',
				async (_monitor: unknown, _file: unknown, _otherFile: unknown, eventType: Gio.FileMonitorEvent) => {
					if (
						eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
						eventType === Gio.FileMonitorEvent.DELETED
					) {
						await this.loadHljsLanguages();
					}
				},
				this,
			);
		}

		// Prefer the languages of a system install
		const files = new Map([
			...(await this.listLanguageFiles(getDataPath(this).get_child('languages'))),
			...(await this.listLanguageFiles(this.dir.get_child('languages'))),
		]);

		for (const name of this.hljsLanguages ?? []) {
			if (files.has(name)) continue;

			this.hljs?.unregisterLanguage(name);
			this.hljsLanguages?.delete(name);
		}

		await Promise.all(
			[...files].map(async ([name, file]) => {
				if (this.hljsLanguages?.has(name)) return;

				try {
					const language = (await import(file.get_uri())) as { default: LanguageFn };
					this.hljs?.registerLanguage(name, language.default);
					this.hljsLanguages?.add(name);
				} catch {
					this.logger.error(`Failed to register language "${name}"`);
				}
			}),
		);
	}

	/** Lists the highlight.js languages in a folder by name */
	private async listLanguageFiles(folder: Gio.File): Promise<[string, Gio.File][]> {
		const files: [string, Gio.File][] = [];
		try {
			const enumerator = await folder.enumerate_children_async(
				Gio.FILE_ATTRIBUTE_STANDARD_NAME,
				Gio.FileQueryInfoFlags.NONE,
				GLib.PRIORITY_DEFAULT,
				null,
			);
			for await (const info of enumerator) {
				const name = info.get_name();
				if (name.endsWith(LanguageExtension)) {
					files.push([name.slice(0, -LanguageExtension.length), enumerator.get_child(info)]);
				}
			}
		} catch (err) {
			// The folder does not exist until a language is installed
			if (!(err instanceof GLib.Error && err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))) {
				this.logger.error('Failed to list the highlight.js languages', err);
			}
		}

		return files;
	}

	public connectHljsInit(fn: () => void, actor: Clutter.Actor) {
		if (this.hljs != null) return;

		this.hljsCallbacks ??= new Set();
		this.hljsCallbacks.add(fn);
		actor.connect('destroy', () => this.hljsCallbacks?.delete(fn));
	}

	private async initEntryTracker() {
		if (!this.entryTracker || !this.entryTracker.shouldInit) return;

		const load = ++this.historyLoadCount;
		this.clipboardDialog?.clearEntries();
		const entries = await this.entryTracker.init();

		// Another load can start while waiting for the database
		if (load === this.historyLoadCount) this.clipboardDialog?.addEntries(entries);
	}

	private initHistoryTimeout() {
		if (this.historyTimeoutId >= 0) GLib.source_remove(this.historyTimeoutId);
		this.historyTimeoutId = -1;

		const historyTime = this.settings?.get_int('history-time');
		if (historyTime === undefined || historyTime === 0) return;

		// Does not delete entries immediately, since the settings window writes every step between the old and the new time
		this.historyTimeoutId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 60, () => {
			// Do not update the history if the dialog is open
			this.updateHistory = this.clipboardDialog?.opened ?? false;
			if (this.updateHistory) return GLib.SOURCE_CONTINUE;

			if (this.entryTracker?.checkOldest()) {
				this.entryTracker?.deleteOldest().catch(this.logger.error.bind(this.logger));
			}

			return GLib.SOURCE_CONTINUE;
		});
	}

	override disable() {
		// UI
		this.clipboardDialog?.disconnectObject(this);
		this.clipboardDialog?.destroy();
		this.indicator?.disconnectObject(this);
		this.indicator?.destroy();
		this.clipboardDialog = undefined;
		this.indicator = undefined;

		// Highlight.js
		this.hljs = undefined;
		this.hljsMonitor?.disconnectObject(this);
		this.hljsMonitor?.cancel();
		this.hljsMonitor = undefined;
		this.hljsLanguages = undefined;
		this.hljsCallbacks = undefined;
		if (this.hljsSourceId) GLib.source_remove(this.hljsSourceId);
		this.hljsSourceId = 0;

		// Theme
		this.themeManager?.destroy();
		this.themeManager = undefined;

		// DBus
		this.dbus?.disconnectObject(this);
		this.dbus?.destroy();
		this.dbus = undefined;

		// Feedback
		this.notificationManager?.destroy();
		this.notificationManager = undefined;
		this.soundManager = undefined;

		// Shortcuts
		this.shortcutsManager?.disconnectObject(this);
		this.shortcutsManager?.destroy();
		this.shortcutsManager = undefined;

		// Database
		const error = this.logger.error.bind(this.logger);
		this.entryTracker?.destroy().catch(error);
		this.entryTracker = undefined;

		if (this.historyTimeoutId >= 0) GLib.source_remove(this.historyTimeoutId);
		this.historyTimeoutId = -1;

		// Clipboard Manager
		this.clipboardManager?.disconnectObject(this);
		this.clipboardManager?.destroy();
		this.clipboardManager = undefined;

		// Workers
		this.mediaProbe.destroy();
		this.mediaProbe = undefined!;

		// Globals
		this.settings?.disconnectObject(this);
		this.settings = undefined!;
		this.logger = undefined!;
	}

	/* DEBUG-ONLY */
	override getSettings(schema?: string): Gio.Settings & CopyousSettings {
		try {
			const environment = GLib.get_environ();
			const settings = GLib.environ_getenv(environment, 'DEBUG_COPYOUS_SCHEMA');
			if (settings) {
				this.getLogger().log('Using debug schema');
				schema ??= this.metadata['settings-schema'] + '.debug';
			}

			return super.getSettings(schema) as Gio.Settings & CopyousSettings;
		} catch {
			// Fallback for when debug schema does not exist
			return super.getSettings() as Gio.Settings & CopyousSettings;
		}
	}
}
