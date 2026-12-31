import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import CopyousExtension from '../../extension.js';
import { DefaultColors, getDataPath } from '../common/constants.js';
import { enumParamSpec, registerClass } from '../common/gjs.js';
import { ColorScheme, CustomColorScheme, Theme, ThemeSettings } from '../common/settings.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_async');

type ThemeColors = Record<keyof typeof DefaultColors, string>;

@registerClass({
	Properties: {
		'color-scheme': enumParamSpec(
			'color-scheme',
			GObject.ParamFlags.READABLE,
			CustomColorScheme,
			CustomColorScheme.Dark,
		),
	},
})
export class ThemeManager extends GObject.Object {
	private readonly _resource: Gio.Resource;
	private readonly _themeSettings: ThemeSettings;
	private readonly _settings: St.Settings;
	private readonly _context: St.ThemeContext;

	private _stylesheet: Gio.File | null = null;
	private _cancellable = new Gio.Cancellable();
	private _currentTheme: string = '';
	private _colorScheme: CustomColorScheme = CustomColorScheme.Dark;

	constructor(private ext: CopyousExtension) {
		super();

		this._resource = Gio.resource_load(`${this.ext.path}/theme.gresource`);
		Gio.resources_register(this._resource);

		const updateTheme = this.updateTheme.bind(this);

		this._themeSettings = this.ext.settings.get_child('theme');
		this._themeSettings.connectObject('changed', updateTheme, this);

		this._settings = St.Settings.get();
		this._settings.connectObject('notify::high-contrast', updateTheme, 'notify::color-scheme', updateTheme, this);

		this._context = St.ThemeContext.get_for_stage(global.stage);
		this._context.connectObject('changed', updateTheme, this);

		this.updateTheme().catch(() => {});
	}

	get colorScheme(): CustomColorScheme {
		return this._colorScheme;
	}

	private set colorScheme(scheme: CustomColorScheme) {
		if (scheme === this._colorScheme) return;

		this._colorScheme = scheme;
		this.notify('color-scheme');
	}

	destroy() {
		this._cancellable.cancel();
		this._themeSettings.disconnectObject(this);
		this._settings.disconnectObject(this);
		this._context.disconnectObject(this);
		if (this._stylesheet) this._context.get_theme().unload_stylesheet(this._stylesheet);
		this._stylesheet = null;
		Gio.resources_unregister(this._resource);
	}

	private async updateTheme() {
		const theme = this._themeSettings.get_enum('theme');
		this.colorScheme = this.getColorScheme(theme);

		// There is no template for high contrast
		let colors: ThemeColors | null = null;
		if (this.colorScheme !== CustomColorScheme.HighContrast) {
			if (theme === Theme.Custom) colors = this.getCustomColors();
			if (theme === Theme.Auto) colors = this.detectThemeColors();
		}

		// Loading a stylesheet emits the changed signal of the theme context, which ends up here again
		const currentTheme = JSON.stringify([theme, this.colorScheme, colors]);
		if (currentTheme === this._currentTheme) return;
		this._currentTheme = currentTheme;

		// Only the last update may load a stylesheet
		this._cancellable.cancel();
		this._cancellable = new Gio.Cancellable();
		const cancellable = this._cancellable;

		// Custom or automatic theme
		if (colors) {
			const stylesheet = await this.saveCustomTheme(colors, cancellable);
			if (cancellable.is_cancelled() || (stylesheet && this.loadStylesheet(stylesheet))) return;
		}

		// GNOME Theme
		this.loadStylesheet(this.getResource(theme === Theme.Yaru ? 'stylesheet-yaru' : 'stylesheet-default'));
	}

	private getColorScheme(theme: Theme): CustomColorScheme {
		if (theme === Theme.Custom) return this._themeSettings.get_enum('custom-color-scheme');

		const colorScheme = this._themeSettings.get_enum('color-scheme');
		if (colorScheme !== ColorScheme.System) return (colorScheme - 1) as CustomColorScheme;

		if (this._settings.high_contrast) return CustomColorScheme.HighContrast;
		return Main.getStyleVariant() === 'light' ? CustomColorScheme.Light : CustomColorScheme.Dark;
	}

	private getResource(name: string): Gio.File {
		const colorScheme = (['dark', 'light', 'high-contrast'] as const)[this.colorScheme];
		return Gio.File.new_for_uri(`resource:///org/gnome/shell/extensions/copyous/css/${name}-${colorScheme}.css`);
	}

	private loadStylesheet(stylesheet: Gio.File): boolean {
		const theme = this._context.get_theme();
		if (this._stylesheet) theme.unload_stylesheet(this._stylesheet);
		this._stylesheet = null;

		try {
			theme.load_stylesheet(stylesheet);
			this._stylesheet = stylesheet;
			return true;
		} catch (err) {
			this.ext.logger.error(err);
			return false;
		}
	}

	private async saveCustomTheme(colors: ThemeColors, cancellable: Gio.Cancellable): Promise<Gio.File | null> {
		try {
			// Load template
			const [template] = await this.getResource('template').load_contents_async(cancellable);

			// Fill template
			const css = Object.entries(colors).reduce((s, [key, color]) => {
				// custom-var-foo-bar -> var_foo_bar
				const variable = key.substring('custom-'.length).replace(/-/g, '_');
				return s.replaceAll(`$${variable}`, color);
			}, new TextDecoder().decode(template));

			// Save theme, which is usually the same as the last time
			const stylesheet = getDataPath(this.ext).get_child('custom-theme.css');
			const saved = await stylesheet.load_contents_async(cancellable).catch(() => null);
			if (!saved || new TextDecoder().decode(saved[0]) !== css) {
				const bytes = new TextEncoder().encode(css);
				await stylesheet.replace_contents_async(
					bytes,
					null,
					false,
					Gio.FileCreateFlags.REPLACE_DESTINATION,
					cancellable,
				);
			}

			return stylesheet;
		} catch (err) {
			if (!cancellable.is_cancelled()) this.ext.logger.error(err);
			return null;
		}
	}

	private getCustomColors(): ThemeColors {
		const i = this.colorScheme === CustomColorScheme.Light ? 1 : 0;
		return Object.fromEntries(
			Object.entries(DefaultColors).map(([key, colors]) => [
				key,
				this._themeSettings.get_string(key as keyof ThemeColors) || colors[i],
			]),
		) as ThemeColors;
	}

	private detectThemeColors(): ThemeColors {
		const getBg = (node: St.ThemeNode) => node.get_background_color();
		const getFg = (node: St.ThemeNode) => node.get_foreground_color();

		const bgColor = this.detectColor(['popup-menu', 'popup-menu-content'], getBg);
		const fgColor = this.detectColor(['popup-menu', 'popup-menu-content'], getFg);
		const cardBgColor = this.detectColor(['message-list', 'message'], getBg);

		return {
			'custom-bg-color': bgColor,
			'custom-fg-color': fgColor,
			'custom-card-bg-color': cardBgColor,
			'custom-search-bg-color': cardBgColor,
		};
	}

	private detectColor(classes: string[], fn: (node: St.ThemeNode) => Cogl.Color): string {
		let node = this._context.get_root_node();
		for (const clazz of classes) {
			node = St.ThemeNode.new(this._context, node, null, Clutter.Actor.$gtype, null, clazz, null, '');
		}

		const color = fn(node);
		return `rgba(${color.red},${color.green},${color.blue},${color.alpha / 255})`;
	}
}
