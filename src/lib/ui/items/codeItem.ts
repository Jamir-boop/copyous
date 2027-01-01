import Clutter from 'gi://Clutter';

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import type CopyousExtension from '../../../extension.js';
import { registerClass } from '../../common/gjs.js';
import { Icon } from '../../common/icons.js';
import { CodeItemSettings } from '../../common/settings.js';
import { ClipboardEntry, CodeMetadata } from '../../database/database.js';
import { CodeLabel } from '../components/codeLabel.js';
import { CodeInfo } from '../components/contentInfo.js';
import { ClipboardItem } from './clipboardItem.js';

@registerClass()
export class CodeItem extends ClipboardItem {
	private readonly codeItemSettings: CodeItemSettings;

	private readonly _code: CodeLabel;
	private _codeInfo?: CodeInfo;

	constructor(ext: CopyousExtension, entry: ClipboardEntry) {
		super(ext, entry, Icon.Code, _('Code'));

		this.codeItemSettings = this.ext.settings.get_child('code-item');

		this.add_style_class_name('code-item');

		const metadata: CodeMetadata = { language: null, ...entry.metadata };

		this._code = new CodeLabel(
			ext,
			{
				style_class: 'code-item-content',
				language: metadata.language,
				y_align: Clutter.ActorAlign.FILL,
				y_expand: true,
			},
			metadata.language === null,
		);
		this._content.add_child(this._code);

		this.codeItemSettings.connectObject(
			'changed::syntax-highlighting',
			this.updateCode.bind(this),
			'changed::show-line-numbers',
			this.updateCode.bind(this),
			'changed::show-code-info',
			this.updateCodeInfo.bind(this),
			'changed::text-count-mode',
			this.updateCodeInfo.bind(this),
			this,
		);

		this.ext.settings.connectObject(
			'changed::tab-width',
			this.updateCode.bind(this),
			'changed::item-width',
			this.updateCode.bind(this),
			'changed::item-height',
			this.updateCode.bind(this),
			this._code,
		);

		// Update label
		this.updateCode();
		this.entry.connectObject(
			'notify::content',
			() => {
				this.updateCodeInfo();
				if (!this.cold) this.showCode();
			},
			'notify::metadata',
			() => {
				const m = { language: null, ...this.entry.metadata };
				this._code.language = m.language;
				if (this._codeInfo) this._codeInfo.language = m.language?.name ?? null;
			},
			this,
		);

		this.updateCodeInfo();

		// Save the language of an entry that was stored without one
		this._code.connect('notify::language', () => {
			const m = { language: null, ...this.entry.metadata };
			if (m.language === null) this.entry.metadata = { language: this._code.language };
		});
	}

	public override warm() {
		this.showCode();
		super.warm();
	}

	/** Highlights the current text. An empty string is not highlighted. */
	private showCode() {
		if (!this.entry.content) {
			if (this._code.code) this._code.code = '';
			return;
		}
		this._code.code = this.entry.content;
	}

	private updateCode() {
		this._code.syntaxHighlighting = this.codeItemSettings.get_boolean('syntax-highlighting');
		this._code.showLineNumbers = this.codeItemSettings.get_boolean('show-line-numbers');
		this._code.tabWidth = this.ext.settings.get_int('tab-width');
		this._code.setPreviewSize(this.ext.settings.get_int('item-width'), this.ext.settings.get_int('item-height'));
	}

	private updateCodeInfo() {
		const show = this.codeItemSettings.get_boolean('show-code-info');
		if (this._codeInfo) this._codeInfo.visible = show;
		if (!show) return;

		if (!this._codeInfo) {
			const m = { language: null, ...this.entry.metadata };
			this._codeInfo = new CodeInfo(m.language?.name ?? null);
			this._content.add_child(this._codeInfo);
		}
		this._codeInfo.updateCount(this.entry.content, this.codeItemSettings.get_enum('text-count-mode'));
	}

	override destroy() {
		this.codeItemSettings.disconnectObject(this);
		this.ext.settings.disconnectObject(this._code);
		this.entry.disconnectObject(this);

		super.destroy();
	}
}
