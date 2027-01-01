import Adw from 'gi://Adw';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { gettext as _ } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
	Action,
	ActionConfig,
	ActionSubmenu,
	instanceofAction,
	instanceofActionSubmenu,
} from '../../common/actions.js';
import { ItemType } from '../../common/constants.js';
import { registerClass } from '../../common/gjs.js';
import { getItemTypes } from './actionDialog.js';

function validType(type: ItemType, types: ItemType[] | undefined | null): boolean {
	if (types == null || types.length === 0) return true;
	return types.includes(type);
}

@registerClass({
	Properties: {
		id: GObject.ParamSpec.string('id', null, null, GObject.ParamFlags.READABLE, ''),
		path: GObject.ParamSpec.string('path', null, null, GObject.ParamFlags.READABLE, ''),
	},
})
class ActionListItem extends GObject.Object {
	constructor(
		readonly id: string | null,
		readonly name: string,
		readonly submenu: string | null = null,
	) {
		super();
	}

	get path() {
		return this.submenu ? `${this.submenu} › ${this.name}` : this.name;
	}
}

@registerClass({
	Properties: {
		'default-value': GObject.ParamSpec.string('default-value', null, null, GObject.ParamFlags.READABLE, ''),
	},
})
class ActionDefault extends Adw.ComboRow {
	constructor(
		readonly type: ItemType,
		title: string,
		actions: (Action | ActionSubmenu)[],
		defaultValue: string | null = null,
	) {
		super({ title });

		this.expression = Gtk.PropertyExpression.new(ActionListItem.$gtype, null, 'path');
		this.update(actions, defaultValue);

		this.connect('notify::selected-item', () => this.notify('default-value'));
	}

	get defaultValue() {
		return (this.selected_item as ActionListItem | null)?.id ?? null;
	}

	update(actions: (Action | ActionSubmenu)[], id: string | null = null) {
		let selected = 0;

		const list = new Gio.ListStore({ item_type: ActionListItem.$gtype });
		list.append(new ActionListItem(null, _('None')));

		for (const action of actions) {
			if (instanceofAction(action)) {
				if (validType(this.type, action.types)) {
					if (action.id === id) selected = list.n_items;
					list.append(new ActionListItem(action.id, action.name));
				}
			} else if (instanceofActionSubmenu(action)) {
				for (const subAction of action.actions) {
					if (validType(this.type, subAction.types)) {
						if (subAction.id === id) selected = list.n_items;
						list.append(new ActionListItem(subAction.id, subAction.name, action.name));
					}
				}
			}
		}
		this.model = list;
		this.selected = selected;
	}
}

@registerClass({
	Properties: {
		defaults: GObject.ParamSpec.jsobject('defaults', null, null, GObject.ParamFlags.READABLE),
	},
})
export class ActionDefaultsPage extends Adw.NavigationPage {
	_defaults: Partial<Record<ItemType, string>>;

	private readonly _rows: ActionDefault[];

	constructor(config: ActionConfig) {
		super({
			title: _('Default Actions'),
		});

		config.defaults ??= {};
		this._defaults = config.defaults;

		const toolbarView = new Adw.ToolbarView();
		toolbarView.add_top_bar(new Adw.HeaderBar());
		this.child = toolbarView;

		const page = new Adw.PreferencesPage();
		toolbarView.content = page;

		// Defaults
		const defaults = new Adw.PreferencesGroup({
			title: _('Default Actions'),
		});
		page.add(defaults);

		this._rows = getItemTypes().map(({ type, name }) => {
			const row = new ActionDefault(type, name, config.actions, this._defaults[type]);
			row.connect('notify::default-value', () => {
				if (row.defaultValue) this._defaults[type] = row.defaultValue;
				else delete this._defaults[type];

				this.notify('defaults');
			});
			defaults.add(row);
			return row;
		});
	}

	get defaults() {
		return this._defaults;
	}

	update(config: ActionConfig) {
		config.defaults ??= {};
		this._defaults = config.defaults;

		this._rows.forEach((row) => row.update(config.actions, this._defaults[row.type]));
	}
}
