import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import { gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import Preferences from '../../../prefs.js';
import { registerClass } from '../../common/gjs.js';

/** The settings of the compact profile. The default profile uses the default values of the same settings. */
const CompactProfile = [
	[null, 'show-at-pointer', 'b', true],
	[null, 'clipboard-orientation', 's', 'vertical'],
	[null, 'clipboard-position-vertical', 's', 'fill'],
	[null, 'clipboard-position-horizontal', 's', 'top'], // same value as left
	[null, 'clipboard-size', 'i', 500],
	[null, 'auto-hide-search', 'b', true],
	[null, 'item-width', 'i', 300],
	[null, 'item-height', 'i', 100],
	[null, 'dynamic-item-height', 'b', true],
	[null, 'show-header', 'b', false],
	[null, 'header-controls-visibility', 's', 'visible-on-hover'],
	['file-item', 'file-preview-visibility', 's', 'file-info'],
	['link-item', 'link-preview-orientation', 's', 'horizontal'],
] as const;

@registerClass()
export class Profiles extends Adw.PreferencesGroup {
	constructor(prefs: Preferences) {
		super({
			title: _('Profiles'),
			description: _('Choose between pre-defined profiles'),
		});

		const toggles = new Adw.ToggleGroup();
		this.add(toggles);

		const defaultToggle = new Adw.Toggle({
			name: 'default',
			label: _('Default'),
		});
		toggles.add(defaultToggle);

		const compactToggle = new Adw.Toggle({
			name: 'compact',
			label: _('Compact'),
		});
		toggles.add(compactToggle);

		const customToggle = new Adw.Toggle({
			name: 'custom',
			label: _('Custom'),
		});
		toggles.add(customToggle);

		const settings = prefs.getSettings() as Gio.Settings;
		const items = CompactProfile.map(([child, key, type, value]) => {
			const itemSettings = child ? settings.get_child(child) : settings;
			return {
				settings: itemSettings,
				key,
				values: {
					default: itemSettings.get_default_value(key)!,
					compact: new GLib.Variant(type, value) as GLib.Variant,
				},
			};
		});

		const isActive = (profile: 'default' | 'compact') =>
			items.every((item) => item.settings.get_value(item.key).equal(item.values[profile]));

		let activating = false;

		function updateActive() {
			if (activating) return;
			toggles.active_name = isActive('default') ? 'default' : isActive('compact') ? 'compact' : 'custom';
		}

		updateActive();
		for (const item of items) item.settings.connect(`changed::${item.key}`, updateActive);

		toggles.connect('notify::active-name', () => {
			const profile = toggles.active_name;
			if ((profile !== 'default' && profile !== 'compact') || isActive(profile)) return;

			activating = true;
			for (const item of items) {
				if (profile === 'default') item.settings.reset(item.key);
				else item.settings.set_value(item.key, item.values.compact);
			}
			activating = false;
			updateActive();
		});
	}
}
