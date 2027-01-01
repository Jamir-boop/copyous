import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import { gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { Action, ActionOutput } from '../../common/actions.js';
import { ColorSpace, ColorSpaces } from '../../common/color.js';
import { ItemType } from '../../common/constants.js';
import { registerClass } from '../../common/gjs.js';
import { Icon } from '../../common/icons.js';
import { ShortcutRow } from '../shortcuts/shortcutRow.js';

/** The kinds of actions, in the order of the kind selector */
const ActionKinds = ['command', 'color', 'qrcode'] as const;
type ActionKind = (typeof ActionKinds)[number];

export const getItemTypes = () => [
	{ type: ItemType.Text, name: _('Text'), icon: Icon.Text, example: 'Lorem ipsum dolor sit amet' },
	{ type: ItemType.Code, name: _('Code'), icon: Icon.Code, example: "console.log('Hello, World!')" },
	{ type: ItemType.Image, name: _('Image'), icon: Icon.Image, example: 'file:///path/to/temp/image.png' },
	{ type: ItemType.File, name: _('File'), icon: Icon.File, example: 'file:///path/to/file.txt' },
	{ type: ItemType.Files, name: _('Files'), icon: Icon.Folder, example: 'file:///file1.txt\\nfile:///file2.txt' },
	{ type: ItemType.Link, name: _('Link'), icon: Icon.Link, example: 'https://example.org' },
	{ type: ItemType.Character, name: _('Character'), icon: Icon.Character, example: '🙂' },
	{ type: ItemType.Color, name: _('Color'), icon: Icon.Color, example: '#FF0000' },
];

@registerClass({
	Properties: {
		types: GObject.ParamSpec.boxed('types', null, null, GObject.ParamFlags.WRITABLE, GLib.strv_get_type()),
	},
})
export class TypesBox extends Gtk.Box {
	private readonly _all: Gtk.Label;
	private readonly _typesBox: Gtk.FlowBox;

	constructor() {
		super({
			margin_end: 3,
		});

		this._all = new Gtk.Label({ label: _('All'), css_classes: ['dim-label'] });
		this.append(this._all);

		this._typesBox = new Gtk.FlowBox({
			selection_mode: Gtk.SelectionMode.NONE,
			min_children_per_line: 3,
			max_children_per_line: 3,
			sensitive: false,
			valign: Gtk.Align.CENTER,
			orientation: Gtk.Orientation.HORIZONTAL,
		});
		this.append(this._typesBox);
	}

	set types(types: ItemType[]) {
		const count = new Set(types).size;
		if (count === 0 || count === 8) {
			this._all.visible = true;
			this._typesBox.visible = false;
			return;
		}

		const childrenPerLine = count > 6 ? 4 : 3;
		this._typesBox.min_children_per_line = childrenPerLine;
		this._typesBox.max_children_per_line = childrenPerLine;

		this._all.visible = false;
		this._typesBox.visible = true;
		this._typesBox.remove_all();
		for (const { type, icon } of getItemTypes()) {
			if (types.includes(type))
				this._typesBox.append(new Gtk.Image({ icon_name: icon, css_classes: ['dim-label'] }));
		}
	}
}

@registerClass()
class TypeRow extends Gtk.ListBoxRow {
	private readonly _check: Gtk.Image;

	constructor(
		public type: ItemType,
		text: string,
	) {
		super();

		const box = new Gtk.Box();
		this.child = box;

		box.append(new Gtk.Label({ label: text, valign: Gtk.Align.CENTER }));

		this._check = new Gtk.Image({ icon_name: Icon.Check, visible: false });
		box.append(this._check);
	}

	get selected() {
		return this._check.get_visible();
	}

	set selected(selected: boolean) {
		this._check.visible = selected;
	}

	toggle(): boolean {
		return (this._check.visible = !this._check.get_visible());
	}
}

@registerClass({
	Properties: {
		types: GObject.ParamSpec.boxed('types', null, null, GObject.ParamFlags.READWRITE, GLib.strv_get_type()),
	},
})
class SelectTypesRow extends Adw.ActionRow {
	private _types: ItemType[] = [];

	private readonly _popover: Gtk.Popover;
	private readonly _typeRows: TypeRow[];

	constructor() {
		super({
			title: _('Types'),
			subtitle: _('Select which types are allowed'),
			activatable: true,
		});

		const typesBox = new TypesBox();
		this.bind_property('types', typesBox, 'types', GObject.BindingFlags.SYNC_CREATE);
		this.add_suffix(typesBox);

		const arrowBox = new Gtk.Box({
			valign: Gtk.Align.CENTER,
		});
		this.add_suffix(arrowBox);

		const arrow = new Gtk.Image({ icon_name: Icon.Down, css_classes: ['dropdown-arrow'] });
		arrowBox.append(arrow);

		// Popover
		this._popover = new Gtk.Popover({
			css_classes: ['menu'],
		});
		arrowBox.append(this._popover);

		const scrolledWindow = new Gtk.ScrolledWindow({
			hscrollbar_policy: Gtk.PolicyType.NEVER,
			max_content_height: 400,
			propagate_natural_height: true,
			propagate_natural_width: true,
		});
		this._popover.child = scrolledWindow;

		const list = new Gtk.ListBox();
		scrolledWindow.child = list;
		list.connect('row-activated', (_list, row: TypeRow) => {
			const types = new Set(this._types);
			if (row.toggle()) types.add(row.type);
			else types.delete(row.type);
			this._types = [...types];
			this.notify('types');
		});

		// Items
		this._typeRows = getItemTypes().map(({ type, name }) => new TypeRow(type, name));
		this._typeRows.forEach((row) => list.append(row));
	}

	get types() {
		return this._types;
	}

	set types(types: ItemType[]) {
		this._types = [...types];

		for (const row of this._typeRows) {
			row.selected = this._types.includes(row.type);
		}

		this.notify('types');
	}

	override vfunc_activate(): void {
		this._popover.popup();
	}

	override vfunc_size_allocate(width: number, height: number, baseline: number): void {
		super.vfunc_size_allocate(width, height, baseline);
		this._popover.present();
	}
}

@registerClass({
	Properties: {
		action: GObject.ParamSpec.jsobject('action', null, null, GObject.ParamFlags.READABLE),
	},
})
export class ActionDialog extends Adw.AlertDialog {
	private _action: Action | null;
	private readonly _suggestedId: string;

	private _activeForm: ActionForm;

	constructor(action: Action | null, heading: string, suggestedId: string, suggestedLabel: string) {
		super({ heading });

		this._action = action;
		this._suggestedId = suggestedId;

		this.add_response('cancel', _('Cancel'));
		this.set_close_response('cancel');
		this.add_response(suggestedId, suggestedLabel);
		this.set_response_appearance(suggestedId, Adw.ResponseAppearance.SUGGESTED);
		this.set_response_enabled(suggestedId, false);

		// Content
		const box = new Gtk.Box({
			orientation: Gtk.Orientation.VERTICAL,
			spacing: 20,
		});
		this.extra_child = box;

		// Kind Selector
		if (action === null) {
			const kindBox = new Gtk.ListBox({
				css_classes: ['boxed-list'],
				selection_mode: Gtk.SelectionMode.NONE,
			});
			box.append(kindBox);

			const kindSelector = new Adw.ComboRow({
				title: _('Kind'),
				model: Gtk.StringList.new([_('Command'), _('Color'), _('QR Code')]),
			});
			kindBox.append(kindSelector);

			// Form
			const stack = new Gtk.Stack({
				transition_type: Gtk.StackTransitionType.NONE,
				vhomogeneous: false,
			});
			box.append(stack);

			const forms = ActionKinds.map((kind) => new ActionForm(kind, null));
			for (const form of forms) {
				form.connect('notify::valid', this.updateResponse.bind(this));
				stack.add_child(form);
			}

			this._activeForm = forms[0]!;

			kindSelector.connect('notify::selected', () => {
				const form = forms[kindSelector.selected];
				if (!form) return;

				stack.set_visible_child(form);
				this._activeForm = form;
				this.updateResponse();
			});
		} else {
			const kind = ActionKinds.find((k) => k === action.kind);
			if (!kind) throw new Error('Unknown Action');

			const form = new ActionForm(kind, action);
			form.connect('notify::valid', this.updateResponse.bind(this));
			box.append(form);

			this._activeForm = form;
			this.updateResponse();
		}
	}

	get action() {
		return this._action;
	}

	on_response(response: string) {
		if (response === this._suggestedId) {
			this._action = this._activeForm.action;
			this.notify('action');
		}
	}

	private updateResponse() {
		this.set_response_enabled(this._suggestedId, this._activeForm.valid);
	}
}

@registerClass()
class InfoRow extends Adw.EntryRow {
	constructor(props: Partial<Adw.EntryRow.ConstructorProps>, popover: Gtk.Popover) {
		super(props);

		this.add_suffix(
			new Gtk.MenuButton({
				icon_name: Icon.Help,
				can_focus: false,
				valign: Gtk.Align.CENTER,
				popover,
				css_classes: ['flat'],
			}),
		);
	}
}

@registerClass()
class RegexPopover extends Gtk.Popover {
	constructor() {
		super({ has_arrow: true });

		const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12, margin_start: 6, margin_end: 6 });
		this.child = box;

		box.append(
			new Gtk.Label({
				label: _(
					'The regular expression does not use any flags for matching. Leaving this empty will match everything.',
				),
				xalign: 0,
				max_width_chars: 30,
				wrap: true,
			}),
		);

		const grid = new Gtk.Grid({
			column_spacing: 16,
			row_spacing: 6,
		});
		box.append(grid);

		grid.attach(new Gtk.Label({ label: _('Type'), xalign: 0, css_classes: ['heading'] }), 0, 0, 1, 1);
		grid.attach(new Gtk.Label({ label: _('Example'), xalign: 0, css_classes: ['heading'] }), 1, 0, 1, 1);

		getItemTypes().forEach(({ name, example }, i) => {
			grid.attach(new Gtk.Label({ label: name, xalign: 0 }), 0, i + 1, 1, 1);
			grid.attach(new Gtk.Label({ label: example, xalign: 0 }), 1, i + 1, 1, 1);
		});
	}
}

@registerClass()
class PatternRow extends InfoRow {
	constructor(props: Partial<Adw.EntryRow.ConstructorProps>) {
		super({ title: _('Regular Expression'), ...props }, new RegexPopover());
	}
}

@registerClass()
class CommandRow extends InfoRow {
	constructor(props: Partial<Adw.EntryRow.ConstructorProps>) {
		super(
			{ title: _('Command'), ...props },
			new Gtk.Popover({
				has_arrow: true,
				child: new Gtk.Label({
					label: _(
						'Clipboard content will be provided via stdin. Capture groups of the regular expression will be passed as positional parameters $1, $2, $3, ...',
					),
					margin_start: 6,
					margin_end: 6,
					max_width_chars: 30,
					wrap: true,
				}),
			}),
		);
	}
}

@registerClass({
	Properties: {
		valid: GObject.ParamSpec.boolean('valid', null, null, GObject.ParamFlags.READABLE, false),
	},
})
class ActionForm extends Gtk.ListBox {
	private readonly _nameRow: Adw.EntryRow;
	private readonly _patternRow: PatternRow;
	private readonly _typesRow: SelectTypesRow | null = null;
	private readonly _commandRow: CommandRow | null = null;
	private readonly _spaceRow: Adw.ComboRow | null = null;
	private readonly _outputRow: Adw.ComboRow | null = null;
	private readonly _outputs: ActionOutput[];
	private readonly _shortcutRow: ShortcutRow;

	constructor(
		private readonly kind: ActionKind,
		private readonly _action: (Action & { command?: string; space?: ColorSpace }) | null,
	) {
		super({
			css_classes: ['boxed-list'],
			selection_mode: Gtk.SelectionMode.NONE,
		});

		this._nameRow = new Adw.EntryRow({ title: _('Name'), text: _action?.name ?? '' });
		this._nameRow.connect('notify::text', () => this.notify('valid'));
		this.append(this._nameRow);

		this._patternRow = new PatternRow({ text: _action?.pattern ?? '' });
		this.append(this._patternRow);

		if (kind !== 'color') {
			this._typesRow = new SelectTypesRow();
			this._typesRow.types = _action?.types ?? [];
			this.append(this._typesRow);
		}

		if (kind === 'command') {
			this._commandRow = new CommandRow({ text: _action?.command ?? '' });
			this._commandRow.connect('notify::text', () => this.notify('valid'));
			this.append(this._commandRow);
		}

		if (kind === 'color') {
			this._spaceRow = new Adw.ComboRow({
				title: _('Color Space'),
				subtitle: _('Select which color space to convert to'),
				model: Gtk.StringList.new([
					_('Rgb'),
					_('Hex'),
					_('Hsl'),
					_('Hwb'),
					_('Linear Rgb'),
					_('Xyz'),
					_('Lab'),
					_('Lch'),
					_('Oklab'),
					_('Oklch'),
				]),
				selected: _action?.space ? ColorSpaces.indexOf(_action.space) : 0,
			});
			this.append(this._spaceRow);
		}

		// The result of a color action cannot be ignored, and a QR code has no output
		const first = kind === 'color' ? 1 : 0;
		this._outputs = [ActionOutput.Ignore, ActionOutput.Copy, ActionOutput.Paste].slice(first);
		if (kind !== 'qrcode') {
			this._outputRow = new Adw.ComboRow({
				title: _('Output'),
				subtitle: _('Select how to handle the output'),
				model: Gtk.StringList.new([_('Ignore'), _('Copy'), _('Paste')].slice(first)),
				selected: _action ? this._outputs.indexOf(_action.output) : 0,
			});
			this.append(this._outputRow);
		}

		this._shortcutRow = new ShortcutRow(_('Shortcut'), _action?.shortcut?.join(' '), true);
		this.append(this._shortcutRow);
	}

	get action(): Action {
		const types = this._typesRow ? this._typesRow.types : (this._action?.types ?? [ItemType.Color]);

		// The row in the list keeps the action that is edited, so this must change the same object
		return Object.assign(this._action ?? {}, {
			kind: this.kind,
			id: this._action?.id ?? GLib.uuid_string_random(),
			name: this._nameRow.text,
			pattern: this._patternRow.text || null,
			types: types.length ? types : null,
			...(this._commandRow && { command: this._commandRow.text }),
			...(this._spaceRow && { space: ColorSpaces[this._spaceRow.selected] ?? ColorSpace.Rgb }),
			output: this._outputs[this._outputRow?.selected ?? 0]!,
			shortcut: this._shortcutRow.shortcuts,
		});
	}

	get valid() {
		return this._nameRow.text.trim().length !== 0 && this._commandRow?.text !== '';
	}
}

@registerClass()
export class AddActionDialog extends ActionDialog {
	constructor(action: Action | null) {
		super(action, _('Add Action'), 'add', _('Add'));
	}
}

@registerClass()
export class EditActionDialog extends ActionDialog {
	constructor(action: Action | null) {
		super(action, _('Edit Action'), 'save', _('Save'));
	}
}
