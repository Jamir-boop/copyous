import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import type Gda from 'gi://Gda';
import type Gda5 from 'gi://Gda?version=5.0';
import type Gda6 from 'gi://Gda?version=6.0';
import Gio from 'gi://Gio';

import CopyousExtension from '../../extension.js';
import { ItemType, getDataPath } from '../common/constants.js';
import { ClipboardEntry, Database, Metadata } from './database.js';

const DATABASE_VERSION = 2;

/** How often a libgda 5 statement is polled, and the same total wait as the old 100 ms poll */
const STATEMENT_POLL_INTERVAL = 5;
const STATEMENT_POLL_TIMEOUT = 1000;

interface SqlBuilder<T> extends Omit<Gda5.SqlBuilder, 'add_field_value_as_gvalue'> {
	add_id<K extends Extract<keyof T, string>>(str: K): Gda5.SqlBuilderId;

	select_add_field<K extends Extract<keyof T, string>>(
		field_name: K,
		table_name: string | null,
		alias: string | null,
	): Gda5.SqlBuilderId;

	add_field_value_as_gvalue<K extends Extract<keyof T, string>>(key: K, value: T[K] | string): void;
}

interface DataModel<T> extends Omit<Gda5.DataModel, 'create_iter'> {
	create_iter(): DataModelIter<T>;
}

interface DataModelIter<T> extends Omit<Gda5.DataModelIter, 'get_value_for_field'> {
	get_value_for_field<K extends Extract<keyof T, string>>(field_name: K): T[K];
}

function new_connection(Gda: typeof Gda5, cncString: string): Gda5.Connection {
	if (Gda.__version__ === '6.0') {
		// Gda 6
		return new Gda.Connection({
			provider: Gda.Config.get_provider('SQLite'),
			cncString,
		});
	} else {
		// Gda 5
		const conn = Gda.Connection.new_from_string('SQLite', cncString, null, Gda.ConnectionOptions.THREAD_ISOLATED);
		if (conn.cnc_string === cncString) return conn;

		// Workaround for database not being stored only in home location
		// Two <user>:<password>@ pairs are required since the first is stripped at creation and the second is stripped
		// while opening the connection.
		cncString = `:@:@${cncString}`;
		return Gda.Connection.new_from_string('SQLite', cncString, null, Gda.ConnectionOptions.THREAD_ISOLATED);
	}
}

function open_async(connection: Gda5.Connection | Gda6.Connection): Promise<boolean> {
	return new Promise((resolve, reject: (reason: Error) => void) => {
		if ('open_async' in connection) {
			// Gda 6
			GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
				try {
					connection.set_main_context(null, GLib.MainContext.ref_thread_default());
					connection.open_async((_cnc, _jobId, result) => resolve(result));
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}

				return GLib.SOURCE_REMOVE;
			});
		} else {
			// Gda 5
			resolve(connection.open());
		}
	});
}

function add_expr_value(builder: Gda5.SqlBuilder | Gda6.SqlBuilder | SqlBuilder<unknown>, value: unknown) {
	if (builder.add_expr_value.length === 1) {
		return (builder as Gda6.SqlBuilder).add_expr_value(value as GObject.Value);
	} else {
		return (builder as Gda5.SqlBuilder).add_expr_value(null, value);
	}
}

function convert_datetime(datetime: GLib.DateTime): string {
	return datetime.to_utc()!.format('%Y-%m-%d %H:%M:%S')!;
}

function pollStatement<T>(cancellable: Gio.Cancellable, read: () => T | null): Promise<T> {
	return new Promise((resolve, reject) => {
		const deadline = GLib.get_monotonic_time() + STATEMENT_POLL_TIMEOUT * 1000;
		// No cancellable handler: disconnecting it from inside the handler deadlocks
		GLib.timeout_add(GLib.PRIORITY_HIGH, STATEMENT_POLL_INTERVAL, () => {
			try {
				if (cancellable.is_cancelled()) {
					reject(new Error('Cancelled'));
					return GLib.SOURCE_REMOVE;
				}

				const result = read();
				if (result === null) {
					if (GLib.get_monotonic_time() < deadline) return GLib.SOURCE_CONTINUE;
					reject(new Error('Timeout'));
					return GLib.SOURCE_REMOVE;
				}

				resolve(result);
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}

			return GLib.SOURCE_REMOVE;
		});
	});
}

function async_statement_execute_select<T>(
	Gda: typeof Gda5 | typeof Gda6,
	connection: Gda5.Connection | Gda6.Connection,
	statement: Gda5.Statement | Gda6.Statement,
	cancellable: Gio.Cancellable,
): Promise<DataModel<T>> {
	if (!('async_statement_execute' in connection)) {
		return new Promise((resolve, reject) => {
			GLib.idle_add(GLib.PRIORITY_HIGH, () => {
				try {
					resolve(
						connection.statement_execute_select(
							statement as Gda6.Statement,
							null,
						) as unknown as DataModel<T>,
					);
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
				return GLib.SOURCE_REMOVE;
			});
		});
	}

	const id = connection.async_statement_execute(
		statement as Gda5.Statement,
		null,
		Gda.StatementModelUsage.RANDOM_ACCESS as Gda5.StatementModelUsage,
		null,
		false,
	);
	return pollStatement(cancellable, () => {
		const [result] = connection.async_fetch_result(id);
		if (!result) return null;
		if (!(result instanceof Gda.DataModel)) throw new Error('Statement is not a selection statement');
		return result as DataModel<T>;
	});
}

function async_statement_execute_non_select(
	Gda: typeof Gda5 | typeof Gda6,
	connection: Gda5.Connection | Gda6.Connection,
	statement: Gda5.Statement | Gda6.Statement,
	cancellable: Gio.Cancellable,
): Promise<[number, Gda5.Set | Gda6.Set | null]> {
	if (!('async_statement_execute' in connection)) {
		return new Promise((resolve, reject) => {
			GLib.idle_add(GLib.PRIORITY_HIGH, () => {
				try {
					resolve(connection.statement_execute_non_select(statement as Gda6.Statement, null));
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
				return GLib.SOURCE_REMOVE;
			});
		});
	}

	const id = connection.async_statement_execute(
		statement as Gda5.Statement,
		null,
		Gda.StatementModelUsage.RANDOM_ACCESS as Gda5.StatementModelUsage,
		null,
		true,
	);
	return pollStatement(cancellable, () => {
		const [result, lastRow] = connection.async_fetch_result(id);
		if (!result) return null;
		if (!(result instanceof Gda.Set)) throw new Error('Statement is a selection statement');
		const rows = result.get_holder_value('IMPACTED_ROWS') as number | null;
		return [rows ?? -2, lastRow];
	});
}

// Remove double backslashes since libgda's sqlite escaping is broken
function unescapeContent(content: string): string {
	return content.replace(/\\\\/g, '\\');
}

/**
 * Database with Gda backend
 */
export class GdaDatabase implements Database {
	private readonly _Gda: typeof Gda;
	private readonly _connection: Gda.Connection;
	private readonly _cancellable: Gio.Cancellable = new Gio.Cancellable();

	constructor(
		private ext: CopyousExtension,
		gda: typeof Gda,
		file: Gio.File,
	) {
		this._Gda = gda;

		const dir = file.get_parent() ?? getDataPath(ext);
		if (!dir.query_exists(null)) dir.make_directory_with_parents(null);

		const fileName = file.get_basename()?.replace(/\.db$/, '') ?? 'clipboard';
		const cncString = `DB_DIR=${dir.get_path()};DB_NAME=${fileName}`;

		// Establish connection
		this._connection = new_connection(this._Gda, cncString);
	}

	public async init(): Promise<void> {
		await open_async(this._connection);
		this.ext.logger?.info('Opened database connection');

		// Version table
		const [versionTableStmt] = this._connection.parse_sql_string(`
			CREATE TABLE IF NOT EXISTS 'clipboard_version' (
				'id'      integer PRIMARY KEY CHECK (id = 1),
				'version' integer
			)`);
		await async_statement_execute_non_select(this._Gda, this._connection, versionTableStmt, this._cancellable);

		// Get current schema version
		// SELECT (version) FROM 'clipboard_version'
		const builder1 = new this._Gda.SqlBuilder({ stmt_type: this._Gda.SqlStatementType.SELECT });
		builder1.select_add_target('clipboard_version', null);
		builder1.select_add_field('version', null, null);
		const versionStmt = builder1.get_statement();

		const versionResult = await async_statement_execute_select<{ version: number }>(
			this._Gda,
			this._connection,
			versionStmt,
			this._cancellable,
		);

		let version = 0;
		if (versionResult.get_n_rows() > 0) {
			// Get version
			const versionIter = versionResult.create_iter();
			versionIter.move_next();
			version = versionIter.get_value_for_field('version');
		} else {
			// Insert default version
			const [addVersionStmt] = this._connection.parse_sql_string(
				`INSERT OR IGNORE INTO clipboard_version (id, version) VALUES (1, 0)`,
			);
			await async_statement_execute_non_select(this._Gda, this._connection, addVersionStmt, this._cancellable);
		}

		// Run migrations based on version
		switch (version) {
			case 0: {
				// Create table
				const [stmt] = this._connection.parse_sql_string(`
					CREATE TABLE IF NOT EXISTS 'clipboard' (
						'id'       integer   NOT NULL UNIQUE PRIMARY KEY AUTOINCREMENT,
						'type'     text      NOT NULL,
						'content'  text      NOT NULL,
						'pinned'   boolean   NOT NULL,
						'tag'      text,
						'datetime' timestamp NOT NULL,
						'metadata' text,
						UNIQUE ('type', 'content')
					);
				`);
				await async_statement_execute_non_select(this._Gda, this._connection, stmt, this._cancellable);
			}
			/* falls through */
			case 1: {
				try {
					// Add title column
					const [addColumnStmt] = this._connection.parse_sql_string(
						`ALTER TABLE 'clipboard' ADD COLUMN 'title' text;`,
					);
					await async_statement_execute_non_select(
						this._Gda,
						this._connection,
						addColumnStmt,
						this._cancellable,
					);
				} catch {
					// Ignore
				}
			}
		}

		// Update to current version
		if (version !== DATABASE_VERSION) {
			// UPDATE 'version' SET version=DATABASE_VERSION
			const builder2 = new this._Gda.SqlBuilder({ stmt_type: this._Gda.SqlStatementType.UPDATE });
			builder2.set_table('clipboard_version');
			builder2.add_field_value_id(builder2.add_id('version'), add_expr_value(builder2, DATABASE_VERSION));
			const setVersionStmt = builder2.get_statement();
			await async_statement_execute_non_select(this._Gda, this._connection, setVersionStmt, this._cancellable);

			this.ext.logger?.log(`Migrated database version from ${version} to ${DATABASE_VERSION}.`);
		}
	}

	public close(): Promise<void> {
		this._connection.close();
		this._cancellable.cancel();
		return Promise.resolve();
	}

	public async entries(): Promise<ClipboardEntry[]> {
		try {
			// SELECT * FROM clipboard
			const builder = new this._Gda.SqlBuilder({ stmt_type: this._Gda.SqlStatementType.SELECT });
			builder.select_add_target('clipboard', null);
			builder.select_add_field('id', null, null);
			builder.select_add_field('type', null, null);
			builder.select_add_field('content', null, null);
			builder.select_add_field('pinned', null, null);
			builder.select_add_field('tag', null, null);
			const datetimeId = builder.select_add_field('datetime', null, null);
			builder.select_add_field('metadata', null, null);
			builder.select_add_field('title', null, null);
			builder.select_order_by(datetimeId, false, null);

			const stmt = builder.get_statement();
			const dataModel = await async_statement_execute_select<ClipboardEntry>(
				this._Gda,
				this._connection,
				stmt,
				this._cancellable,
			);

			const entries: ClipboardEntry[] = [];
			const iter = dataModel.create_iter();
			while (iter.move_next()) {
				const id = iter.get_value_for_field('id');
				const type = iter.get_value_for_field('type');
				const content = unescapeContent(iter.get_value_for_field('content'));
				const pinned = iter.get_value_for_field('pinned');
				const tag = iter.get_value_for_field('tag');
				let datetime = iter.get_value_for_field('datetime');
				const metadata = iter.get_value_for_field('metadata') as string | null;
				const title = (iter.get_value_for_field('title') as string | null) ?? '';

				if ('Timestamp' in this._Gda && datetime instanceof this._Gda.Timestamp) {
					const timezone = GLib.TimeZone.new_offset(datetime.timezone);
					datetime = GLib.DateTime.new(
						timezone,
						datetime.year,
						datetime.month,
						datetime.day,
						datetime.hour,
						datetime.minute,
						datetime.second,
					);
				}

				let metadataObj: Metadata | null = null;
				if (metadata) {
					try {
						const json = JSON.parse(metadata) as object | null;
						if (json) {
							metadataObj = json as Metadata;
						}
					} catch {
						this.ext.logger?.error('Failed to parse metadata');
					}
				}

				entries.push(new ClipboardEntry(id, type, content, pinned, tag, datetime, metadataObj, title));
			}

			return entries;
		} catch (e) {
			this.ext.logger?.error('Failed to get clipboard entries', e);
		}

		return [];
	}

	public async insert(
		type: ItemType,
		content: string,
		metadata: Metadata | null = null,
	): Promise<ClipboardEntry | null> {
		try {
			const builder = new this._Gda.SqlBuilder({
				stmt_type: this._Gda.SqlStatementType.INSERT,
			}) as SqlBuilder<ClipboardEntry>;
			builder.set_table('clipboard');
			builder.add_field_value_as_gvalue('type', type);
			// NOTE: content will be inserted incorrectly, libgda escapes sqlite strings twice
			builder.add_field_value_as_gvalue('content', content);
			builder.add_field_value_as_gvalue('pinned', false);
			const datetime = GLib.DateTime.new_now_utc();
			builder.add_field_value_as_gvalue('datetime', convert_datetime(datetime));
			if (metadata) builder.add_field_value_as_gvalue('metadata', JSON.stringify(metadata));

			const stmt = builder.get_statement();
			const [, row] = await async_statement_execute_non_select(
				this._Gda,
				this._connection,
				stmt,
				this._cancellable,
			);
			const id = row?.get_nth_holder(0).get_value() as number;
			if (id == null) return null;

			return new ClipboardEntry(id, type, content, false, null, datetime, metadata);
		} catch (e) {
			if (!this._cancellable.is_cancelled()) this.ext.logger?.error('Failed to insert entry', e);
		}

		return null;
	}

	public async updateProperty<K extends Exclude<keyof ClipboardEntry, keyof GObject.Object | 'id'>>(
		entry: ClipboardEntry,
		property: K,
	): Promise<void> {
		try {
			// libgda 5 cannot bind NULL, and only a tag is ever cleared
			if (property === 'tag' && !entry.tag) {
				const [stmt] = this._connection.parse_sql_string(
					`UPDATE clipboard SET tag = NULL WHERE id = ${entry.id}`,
				);
				await async_statement_execute_non_select(this._Gda, this._connection, stmt, this._cancellable);
				return;
			}

			let value: unknown = entry[property];
			if (property === 'metadata') value = JSON.stringify(entry.metadata);
			else if (property === 'datetime') value = convert_datetime(entry.datetime);

			const builder = new this._Gda.SqlBuilder({
				stmt_type: this._Gda.SqlStatementType.UPDATE,
			}) as SqlBuilder<ClipboardEntry>;
			builder.set_table('clipboard');
			builder.add_field_value_as_gvalue(property, value as ClipboardEntry[K]);
			builder.set_where(
				builder.add_cond(
					this._Gda.SqlOperatorType.EQ,
					builder.add_id('id'),
					add_expr_value(builder, entry.id),
					0,
				),
			);

			await async_statement_execute_non_select(
				this._Gda,
				this._connection,
				builder.get_statement(),
				this._cancellable,
			);
		} catch (e) {
			if (!this._cancellable.is_cancelled()) {
				this.ext.logger?.error(`Failed to update property "${property}" for entry ${entry.id}`, e);
			}
		}
	}

	public async delete(ids: number[]): Promise<void> {
		if (ids.length === 0) return;

		try {
			const [stmt] = this._connection.parse_sql_string(`DELETE FROM clipboard WHERE id IN (${ids.join(',')})`);
			await async_statement_execute_non_select(this._Gda, this._connection, stmt, this._cancellable);
		} catch (e) {
			if (!this._cancellable.is_cancelled()) this.ext.logger?.error('Failed to delete entries', e);
		}
	}
}
