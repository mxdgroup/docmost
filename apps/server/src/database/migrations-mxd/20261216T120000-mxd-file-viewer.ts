import { Kysely, sql } from 'kysely';

// Additive, retry-safe fork migration for the MxD multi-format file viewer.
// Lives in migrations-mxd (mxd_migration ledger) so upstream's kysely_migration
// ledger is untouched and pure upstream v0.95.0 remains bootable.
export async function up(db: Kysely<any>): Promise<void> {
  await db.schema
    .createTable('mxd_attachment_revisions')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) => col.primaryKey())
    .addColumn('attachment_id', 'uuid', (col) =>
      col.notNull().references('attachments.id').onDelete('cascade'),
    )
    .addColumn('workspace_id', 'uuid', (col) =>
      col.notNull().references('workspaces.id').onDelete('cascade'),
    )
    .addColumn('revision_number', 'integer', (col) => col.notNull())
    .addColumn('file_path', 'varchar', (col) => col.notNull())
    .addColumn('file_name', 'varchar', (col) => col.notNull())
    .addColumn('file_size', 'int8', (col) => col.notNull())
    .addColumn('file_ext', 'varchar', (col) => col.notNull())
    .addColumn('mime_type', 'varchar', (col) => col.notNull())
    .addColumn('sha256', 'char(64)', (col) => col.notNull())
    .addColumn('viewer_kind', 'varchar', (col) => col.notNull())
    .addColumn('manifest_json', 'jsonb')
    .addColumn('validation_error', 'text')
    .addColumn('creator_id', 'uuid', (col) =>
      col.references('users.id').onDelete('set null'),
    )
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex('idx_mxd_attachment_revisions_att_rev')
    .ifNotExists()
    .on('mxd_attachment_revisions')
    .columns(['attachment_id', 'revision_number'])
    .unique()
    .execute();

  await db.schema
    .createIndex('idx_mxd_attachment_revisions_att_created')
    .ifNotExists()
    .on('mxd_attachment_revisions')
    .columns(['attachment_id', 'created_at'])
    .execute();

  await db.schema
    .createTable('mxd_viewer_grants')
    .ifNotExists()
    .addColumn('id', 'uuid', (col) => col.primaryKey())
    .addColumn('ticket_hash', 'char(64)')
    .addColumn('session_hash', 'char(64)')
    .addColumn('user_id', 'uuid', (col) =>
      col.notNull().references('users.id').onDelete('cascade'),
    )
    .addColumn('user_session_id', 'uuid')
    .addColumn('workspace_id', 'uuid', (col) =>
      col.notNull().references('workspaces.id').onDelete('cascade'),
    )
    .addColumn('page_id', 'uuid', (col) => col.notNull())
    .addColumn('attachment_id', 'uuid', (col) =>
      col.notNull().references('attachments.id').onDelete('cascade'),
    )
    .addColumn('revision_id', 'uuid', (col) =>
      col.notNull().references('mxd_attachment_revisions.id').onDelete('cascade'),
    )
    .addColumn('slot_host', 'varchar', (col) => col.notNull())
    .addColumn('launch_mode', 'varchar', (col) => col.notNull())
    .addColumn('ticket_expires_at', 'timestamptz', (col) => col.notNull())
    .addColumn('session_expires_at', 'timestamptz', (col) => col.notNull())
    .addColumn('redeemed_at', 'timestamptz')
    .addColumn('revoked_at', 'timestamptz')
    .addColumn('created_at', 'timestamptz', (col) =>
      col.notNull().defaultTo(sql`now()`),
    )
    .execute();

  await db.schema
    .createIndex('idx_mxd_viewer_grants_ticket_hash')
    .ifNotExists()
    .on('mxd_viewer_grants')
    .column('ticket_hash')
    .unique()
    .execute();

  await db.schema
    .createIndex('idx_mxd_viewer_grants_session_hash')
    .ifNotExists()
    .on('mxd_viewer_grants')
    .column('session_hash')
    .unique()
    .execute();

  await db.schema
    .createIndex('idx_mxd_viewer_grants_att_rev')
    .ifNotExists()
    .on('mxd_viewer_grants')
    .columns(['attachment_id', 'revision_id'])
    .execute();

  await db.schema
    .createIndex('idx_mxd_viewer_grants_slot_host')
    .ifNotExists()
    .on('mxd_viewer_grants')
    .column('slot_host')
    .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
  await db.schema.dropTable('mxd_viewer_grants').ifExists().execute();
  await db.schema.dropTable('mxd_attachment_revisions').ifExists().execute();
}
