import GObject from 'gi://GObject';
import Gio from 'gi://Gio';

export type ValueTypes = 'boolean' | 'double' | 'enum' | 'flags' | 'int' | 'string' | 'strv';

interface SettingsTypes {
	'incognito': 'boolean';
	'disable-gda-warning': 'boolean';
	'disable-hljs-dialog': 'boolean';

	'in-memory-database': 'boolean'; // deprecated
	'database-backend': 'enum';
	'database-location': 'string';
	'clipboard-history': 'enum';
	'history-length': 'int';
	'history-time': 'int';

	'remember-search': 'boolean';
	'exclude-pinned': 'boolean';
	'exclude-tagged': 'boolean';
	'protect-pinned': 'boolean';
	'protect-tagged': 'boolean';
	'paste-on-copy': 'boolean';
	'sync-primary': 'boolean';
	'update-date-on-copy': 'boolean';

	'indicator-display': 'enum';
	'show-indicator': 'boolean'; // deprecated
	'show-content-indicator': 'boolean'; // deprecated
	'wiggle-indicator': 'boolean';
	'send-notification': 'boolean';
	'sound': 'string';
	'volume': 'double';

	'wmclass-exclusions': 'strv';

	'show-at-pointer': 'boolean';
	'show-at-cursor': 'boolean';
	'clipboard-orientation': 'enum';
	'clipboard-position-vertical': 'enum';
	'clipboard-position-horizontal': 'enum';
	'clipboard-size': 'int';

	'clipboard-margin-top': 'int';
	'clipboard-margin-right': 'int';
	'clipboard-margin-bottom': 'int';
	'clipboard-margin-left': 'int';

	'auto-hide-search': 'boolean';
	'show-scrollbar': 'boolean';

	'item-width': 'int';
	'item-height': 'int';
	'dynamic-item-height': 'boolean';
	'tab-width': 'int';

	'show-header': 'boolean';
	'header-controls-visibility': 'enum';
	'show-item-title': 'boolean';

	'open-clipboard-dialog-shortcut': 'strv';
	'toggle-incognito-mode-shortcut': 'strv';
	'open-clipboard-dialog-behavior': 'enum';

	'pin-item-shortcut': 'strv';
	'delete-item-shortcut': 'strv';
	'edit-item-shortcut': 'strv';
	'edit-title-shortcut': 'strv';
	'open-menu-shortcut': 'strv';
	'toggle-pinned-search-shortcut': 'strv';

	'middle-click-action': 'enum';
	'swap-copy-shortcut': 'boolean';
	'swap-scroll-shortcut': 'boolean';

	'text-item': {
		'show-text-info': 'boolean';
		'text-count-mode': 'enum';
	};

	'code-item': {
		'syntax-highlighting': 'boolean';
		'show-line-numbers': 'boolean';
		'show-code-info': 'boolean';
		'text-count-mode': 'enum';
	};

	'image-item': {
		'show-image-info': 'boolean';
		'background-size': 'enum';
	};

	'file-item': {
		'file-preview-visibility': 'enum';
		'file-preview-types': 'flags';
		'file-preview-exclusion-patterns': 'strv';
		'background-size': 'enum';
		'syntax-highlighting': 'boolean';
		'show-line-numbers': 'boolean';
	};

	'link-item': {
		'show-link-preview': 'boolean';
		'show-link-preview-image': 'boolean';
		'link-preview-image-background-size': 'enum';
		'link-preview-orientation': 'enum';
		'link-preview-exclusion-patterns': 'strv';
	};

	'character-item': {
		'max-characters': 'int';
		'show-unicode': 'boolean';
	};

	'theme': {
		'theme': 'enum';
		'color-scheme': 'enum';
		'custom-color-scheme': 'enum';
		'custom-bg-color': 'string';
		'custom-fg-color': 'string';
		'custom-card-bg-color': 'string';
		'custom-search-bg-color': 'string';
	};
}

export const DatabaseBackend = {
	Default: 0,
	Memory: 1,
	Sqlite: 2,
	Json: 3,
};

export type DatabaseBackend = (typeof DatabaseBackend)[keyof typeof DatabaseBackend];

export const ClipboardHistory = {
	Clear: 0,
	KeepPinnedAndTagged: 1,
	KeepAll: 2,
} as const;

export type ClipboardHistory = (typeof ClipboardHistory)[keyof typeof ClipboardHistory];

export const Orientation = {
	Horizontal: 0,
	Vertical: 1,
} as const;

export type Orientation = (typeof Orientation)[keyof typeof Orientation];

export const Position = {
	Top: 0,
	Left: 0,
	Center: 1,
	Bottom: 2,
	Right: 2,
	Fill: 3,
} as const;

export type Position = (typeof Position)[keyof typeof Position];

export const HeaderControlsVisibility = {
	Visible: 0,
	VisibleOnHover: 1,
	Hidden: 2,
} as const;

export type HeaderControlsVisibility = (typeof HeaderControlsVisibility)[keyof typeof HeaderControlsVisibility];

export const TextCountMode = {
	Characters: 0,
	Words: 1,
	Lines: 2,
} as const;

export type TextCountMode = (typeof TextCountMode)[keyof typeof TextCountMode];

export const BackgroundSize = {
	Cover: 0,
	Contain: 1,
} as const;

export type BackgroundSize = (typeof BackgroundSize)[keyof typeof BackgroundSize];

export const FilePreviewVisibility = {
	FilePreviewOnly: 0,
	FileInfoOnly: 1,
	FilePreviewOrFileInfo: 2,
	FilePreviewAndFileInfo: 3,
	Hidden: 4,
} as const;

export type FilePreviewVisibility = (typeof FilePreviewVisibility)[keyof typeof FilePreviewVisibility];

export const FilePreviewType = {
	None: 0,
	Text: 1,
	Image: 2,
	Thumbnail: 4,
	All: 7,
} as const;

export type FilePreviewType = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export const Theme = {
	Default: 0,
	Yaru: 1,
	Custom: 2,
	Auto: 3,
} as const;

export type Theme = (typeof Theme)[keyof typeof Theme];

export const ColorScheme = {
	System: 0,
	Dark: 1,
	Light: 2,
	HighContrast: 3,
} as const;

export type ColorScheme = (typeof ColorScheme)[keyof typeof ColorScheme];

export const CustomColorScheme = {
	Dark: 0,
	Light: 1,
	HighContrast: 2,
} as const;

export type CustomColorScheme = (typeof CustomColorScheme)[keyof typeof CustomColorScheme];

export const OpenClipboardDialogBehavior = {
	Toggle: 0,
	OpenOrSelectNext: 1,
} as const;

export type OpenClipboardDialogBehavior =
	(typeof OpenClipboardDialogBehavior)[keyof typeof OpenClipboardDialogBehavior];

export const MiddleClickAction = {
	None: 0,
	Pin: 1,
	Delete: 2,
} as const;

export type MiddleClickAction = (typeof MiddleClickAction)[keyof typeof MiddleClickAction];

export const IndicatorDisplay = {
	Hidden: 0,
	IconOnly: 1,
	ClipboardContentOnly: 2,
	IconAndClipboardContent: 3,
} as const;

export type IndicatorDisplay = (typeof IndicatorDisplay)[keyof typeof IndicatorDisplay];

type SettingsEnumTypes = {
	'database-backend': DatabaseBackend;
	'clipboard-history': ClipboardHistory;
	'indicator-display': IndicatorDisplay;
	'clipboard-orientation': Orientation;
	'clipboard-position-vertical': Position;
	'clipboard-position-horizontal': Position;
	'header-controls-visibility': HeaderControlsVisibility;
	'middle-click-action': MiddleClickAction;
	'open-clipboard-dialog-behavior': OpenClipboardDialogBehavior;

	'text-item': {
		'text-count-mode': TextCountMode;
	};

	'code-item': {
		'text-count-mode': TextCountMode;
	};

	'image-item': {
		'background-size': BackgroundSize;
	};

	'file-item': {
		'file-preview-visibility': FilePreviewVisibility;
		'file-preview-types': FilePreviewType;
		'background-size': BackgroundSize;
	};

	'link-item': {
		'link-preview-image-background-size': BackgroundSize;
		'link-preview-orientation': Orientation;
	};

	'character-item': object;

	'theme': {
		'theme': Theme;
		'color-scheme': ColorScheme;
		'custom-color-scheme': CustomColorScheme;
	};
};

export type KeysWithValue<T, V extends ValueTypes> = {
	[K in Extract<keyof T, string>]: T[K] extends V ? K : never;
}[Extract<keyof T, string>];

export type SettingsKeys<T> = {
	[V in ValueTypes]: { [K in KeysWithValue<T, V>]: K }[KeysWithValue<T, V>];
}[ValueTypes];

type ChangedKeys<T> =
	{ [V in ValueTypes]: { [K in KeysWithValue<T, V>]: `changed::${K}` }[KeysWithValue<T, V>] }[ValueTypes] | 'changed';

type SettingsFunctions =
	| 'get_boolean'
	| 'set_boolean'
	| 'get_double'
	| 'set_double'
	| 'get_enum'
	| 'set_enum'
	| 'get_flags'
	| 'set_flags'
	| 'get_int'
	| 'set_int'
	| 'get_string'
	| 'set_string'
	| 'get_strv'
	| 'set_strv'
	| 'get_child'
	| 'bind'
	| 'connect'
	| 'connectObject';

export interface TypedSettings<
	T,
	TEnum extends { [K in KeysWithValue<T, 'enum'> | KeysWithValue<T, 'flags'>]: unknown },
> extends Omit<Gio.Settings, SettingsFunctions> {
	get_boolean(key: KeysWithValue<T, 'boolean'>): boolean;
	set_boolean(key: KeysWithValue<T, 'boolean'>, value: boolean): boolean;
	get_double(key: KeysWithValue<T, 'double'>): number;
	set_double(key: KeysWithValue<T, 'double'>, value: number): boolean;
	get_enum<K extends KeysWithValue<T, 'enum'>>(key: K): TEnum[K];
	set_enum<K extends KeysWithValue<T, 'enum'>>(key: K, value: TEnum[K]): boolean;
	get_flags<K extends KeysWithValue<T, 'flags'>>(key: K): TEnum[K];
	set_flags<K extends KeysWithValue<T, 'flags'>>(key: K, flags: TEnum[K]): boolean;
	get_int(key: KeysWithValue<T, 'int'>): number;
	set_int(key: KeysWithValue<T, 'int'>, value: number): boolean;
	get_string(key: KeysWithValue<T, 'string'>): string;
	set_string(key: KeysWithValue<T, 'string'>, value: string): boolean;
	get_strv(key: KeysWithValue<T, 'strv'>): string[];
	set_strv(key: KeysWithValue<T, 'strv'>, value: string[]): void;
	bind(key: keyof T, object: GObject.Object, property: string, flags: Gio.SettingsBindFlags | null): void;
	connect(signal: ChangedKeys<T>, callback: (...args: unknown[]) => unknown): number;
	connectObject<const TArgs extends (ChangedKeys<T> | (() => void))[]>(...args: [...TArgs, unknown]): void;
}

export type TextItemSettings = TypedSettings<SettingsTypes['text-item'], SettingsEnumTypes['text-item']>;

export type CodeItemSettings = TypedSettings<SettingsTypes['code-item'], SettingsEnumTypes['code-item']>;

export type ImageItemSettings = TypedSettings<SettingsTypes['image-item'], SettingsEnumTypes['image-item']>;

export type FileItemSettings = TypedSettings<SettingsTypes['file-item'], SettingsEnumTypes['file-item']>;

export type LinkItemSettings = TypedSettings<SettingsTypes['link-item'], SettingsEnumTypes['link-item']>;

export type CharacterItemSettings = TypedSettings<SettingsTypes['character-item'], SettingsEnumTypes['character-item']>;

export type ThemeSettings = TypedSettings<SettingsTypes['theme'], SettingsEnumTypes['theme']>;

export interface CopyousSettings extends TypedSettings<SettingsTypes, SettingsEnumTypes> {
	get_child(name: 'text-item'): TextItemSettings;
	get_child(name: 'code-item'): CodeItemSettings;
	get_child(name: 'image-item'): ImageItemSettings;
	get_child(name: 'file-item'): FileItemSettings;
	get_child(name: 'link-item'): LinkItemSettings;
	get_child(name: 'character-item'): CharacterItemSettings;
	get_child(name: 'theme'): ThemeSettings;
}

export function bind_enum<T, TEnum extends { [K in KeysWithValue<T, 'enum'> | KeysWithValue<T, 'flags'>]: unknown }>(
	settings: TypedSettings<T, TEnum>,
	key: KeysWithValue<T, 'enum'>,
	object: GObject.Object,
	property: string,
): void {
	object.set_property(property, settings.get_enum(key));

	settings.connect(`changed::${key}`, () => object.set_property(property, settings.get_enum(key)));
	object.connect(`notify::${property}`, () => {
		const value = (object as unknown as Record<string, number>)[property];
		if (value != null) settings.set_enum(key, value as TEnum[typeof key]);
	});
}

export function bind_flags<T, TEnum extends { [K in KeysWithValue<T, 'enum'> | KeysWithValue<T, 'flags'>]: unknown }>(
	settings: TypedSettings<T, TEnum>,
	key: KeysWithValue<T, 'flags'>,
	object: GObject.Object,
	property: string,
): void {
	object.set_property(property, settings.get_flags(key));

	settings.connect(`changed::${key}`, () => object.set_property(property, settings.get_flags(key)));
	object.connect(`notify::${property}`, () => {
		const value = (object as unknown as Record<string, number>)[property];
		if (value != null) settings.set_flags(key, value as TEnum[typeof key]);
	});
}

function getIndicatorDisplay(showIcon: boolean, showContent: boolean): IndicatorDisplay {
	if (showIcon && showContent) return IndicatorDisplay.IconAndClipboardContent;
	if (showIcon) return IndicatorDisplay.IconOnly;
	if (showContent) return IndicatorDisplay.ClipboardContentOnly;
	return IndicatorDisplay.Hidden;
}

export function migrateSettings(settings: CopyousSettings): void {
	// show-indicator + show-content-indicator -> indicator-display
	const indicatorDisplay = settings.get_user_value('indicator-display');
	const showIndicator = settings.get_user_value<'b'>('show-indicator');
	const showContentIndicator = settings.get_user_value<'b'>('show-content-indicator');
	if (indicatorDisplay === null && (showIndicator !== null || showContentIndicator !== null)) {
		const showIcon = showIndicator?.get_boolean() ?? settings.get_boolean('show-indicator');
		const showContent = showContentIndicator?.get_boolean() ?? settings.get_boolean('show-content-indicator');
		settings.set_enum('indicator-display', getIndicatorDisplay(showIcon, showContent));
	}
	settings.reset('show-indicator');
	settings.reset('show-content-indicator');
}
