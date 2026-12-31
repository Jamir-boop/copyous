import GObject from 'gi://GObject';
import Gio from 'gi://Gio';

import { registerClass } from './gjs.js';
import type { SignalMethods } from './gjs.js';
import { ClipboardHistory } from './settings.js';

const DBusInterfaceXml = `
<node>
	<interface name="org.gnome.Shell.Extensions.Copyous">
		<method name="Toggle"/>
		<method name="Show"/>
		<method name="Hide"/>
		<method name="ClearHistory">
			<arg type="b" direction="in" name="all"/>
		</method>
	</interface>
</node>
`.trim();

export interface DBusInterface {
	Toggle(): void;
	Show(): void;
	Hide(): void;
	ClearHistory(all: boolean): void;
}

const DbusServiceSignals = {
	'toggle': {},
	'show': {},
	'hide': {},
	'clear-history': {
		param_types: [GObject.TYPE_INT],
	},
} as const;

@registerClass({
	Signals: DbusServiceSignals,
})
export class DbusService extends GObject.Object implements DBusInterface {
	declare emit: SignalMethods<this, typeof DbusServiceSignals>['emit'];

	private dbus: Gio.DBusExportedObject | undefined;
	private ownerId: number;
	private signalIds: [bus: Gio.DBusConnection, id: number][] = [];

	constructor() {
		super();

		this.ownerId = Gio.DBus.own_name(
			Gio.BusType.SESSION,
			'org.gnome.Shell.Extensions.Copyous',
			Gio.BusNameOwnerFlags.NONE,
			this.busAcquired.bind(this),
			null,
			null,
		);

		this.registerSignals();
	}

	public Toggle() {
		this.emit('toggle');
	}

	public Show() {
		this.emit('show');
	}

	public Hide() {
		this.emit('hide');
	}

	public ClearHistory(all: boolean) {
		const history = all ? ClipboardHistory.Clear : ClipboardHistory.KeepPinnedAndTagged;
		this.emit('clear-history', history);
	}

	public destroy() {
		this.dbus?.unexport();
		this.dbus = undefined;

		this.unregisterSignals();
	}

	private busAcquired(connection: Gio.DBusConnection, _name: string) {
		this.dbus = Gio.DBusExportedObject.wrapJSObject(DBusInterfaceXml, this);
		this.dbus.export(connection, '/org/gnome/Shell/Extensions/Copyous');
	}

	private registerSignals() {
		const clearHistory = () => this.emit('clear-history', -1);
		const signals: [bus: Gio.DBusConnection, name: string, path: string, member: string][] = [
			[
				Gio.DBus.session,
				'org.gnome.SessionManager.EndSessionDialog',
				'/org/gnome/SessionManager/EndSessionDialog',
				'ConfirmedLogout',
			],
			[
				Gio.DBus.session,
				'org.gnome.SessionManager.EndSessionDialog',
				'/org/gnome/SessionManager/EndSessionDialog',
				'ConfirmedReboot',
			],
			[
				Gio.DBus.session,
				'org.gnome.SessionManager.EndSessionDialog',
				'/org/gnome/SessionManager/EndSessionDialog',
				'ConfirmedShutdown',
			],
			[Gio.DBus.system, 'org.freedesktop.login1.Manager', '/org/freedesktop/login1', 'PrepareForShutdown'],
		];

		this.signalIds = signals.map(([bus, name, path, member]) => [
			bus,
			bus.signal_subscribe(null, name, member, path, null, Gio.DBusSignalFlags.NONE, clearHistory),
		]);
	}

	private unregisterSignals() {
		if (this.ownerId >= 0) Gio.DBus.unown_name(this.ownerId);
		this.ownerId = -1;

		for (const [bus, id] of this.signalIds) bus.signal_unsubscribe(id);
		this.signalIds = [];
	}
}
