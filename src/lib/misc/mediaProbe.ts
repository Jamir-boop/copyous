import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

import type { ProbeResult } from '../../scripts/mediaProbeWorker.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

interface PendingProbe {
	uri: string;
	resolve: (result: ProbeResult | null) => void;
}

/** Reads the duration of media files in a worker. One worker at a time reads all files that are waiting. */
export class MediaProbe {
	private readonly _workerPath: string;
	private readonly _pending: PendingProbe[] = [];
	private _sourceId = 0;
	private _process: Gio.Subprocess | null = null;

	constructor(ext: Extension) {
		this._workerPath = GLib.build_filenamev([ext.path, 'scripts', 'mediaProbeWorker.js']);
	}

	public probe(uri: string, cancellable?: Gio.Cancellable): Promise<ProbeResult | null> {
		return new Promise((resolve) => {
			if (cancellable?.is_cancelled()) {
				resolve(null);
				return;
			}

			const request: PendingProbe = { uri, resolve };
			cancellable?.connect(() => {
				const index = this._pending.indexOf(request);
				if (index !== -1) this._pending.splice(index, 1);
				resolve(null);
			});
			this._pending.push(request);
			this.schedule();
		});
	}

	private schedule() {
		if (this._sourceId || this._process || this._pending.length === 0) return;

		this._sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
			this._sourceId = 0;
			this.run().catch(() => {});
			return GLib.SOURCE_REMOVE;
		});
	}

	public destroy() {
		if (this._sourceId) GLib.source_remove(this._sourceId);
		this._sourceId = 0;
		for (const request of this._pending.splice(0)) request.resolve(null);
		this._process?.force_exit();
		this._process = null;
	}

	private async run() {
		const requests = this._pending.splice(0);
		if (requests.length === 0) return;

		try {
			const process = Gio.Subprocess.new(
				['gjs', '-m', this._workerPath, ...requests.map(({ uri }) => uri)],
				Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
			);
			this._process = process;
			const [stdout] = await process.communicate_utf8_async(null, null);
			const results = JSON.parse(stdout) as ProbeResult[];
			requests.forEach((request, index) => request.resolve(results[index] ?? null));
		} catch {
			for (const request of requests) request.resolve(null);
		} finally {
			this._process = null;
			this.schedule();
		}
	}
}
