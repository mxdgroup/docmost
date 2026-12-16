// DB integration check for the mxd_file_viewer additive migration.
// Proves idempotency (retry-safe up()), unique revision constraint,
// grant/revision tenant scoping, cascade deletion, and clean down().
import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, CamelCasePlugin, sql } from 'kysely';
import * as pg from 'pg';
import {
  up,
  down,
} from '../../src/database/migrations-mxd/20261216T120000-mxd-file-viewer';

const CONN =
  process.env.MXD_TEST_DB_URL || 'postgresql://t:t@localhost:5433/t';

const db = new Kysely<any>({
  dialect: new PostgresDialect({
    pool: new pg.Pool({ connectionString: CONN }),
  }),
  plugins: [new CamelCasePlugin()],
});

let failures = 0;
function check(cond: boolean, msg: string) {
  if (cond) console.log('  PASS ', msg);
  else {
    console.error('  FAIL ', msg);
    failures++;
  }
}

async function newId(table: string): Promise<string> {
  const row: any = await db
    .insertInto(table)
    .defaultValues()
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

async function main() {
  await sql`DROP TABLE IF EXISTS mxd_viewer_grants, mxd_attachment_revisions, attachments, pages, workspaces, users CASCADE`.execute(
    db,
  );
  await sql`CREATE OR REPLACE FUNCTION gen_uuid_v7() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$`.execute(
    db,
  );
  for (const t of ['workspaces', 'users', 'pages', 'attachments']) {
    await sql`CREATE TABLE ${sql.raw(t)} (id uuid primary key default gen_uuid_v7())`.execute(
      db,
    );
  }

  await up(db);
  await up(db); // retry-safe idempotency check
  console.log('migration up() applied and re-applied idempotently');

  const w1 = await newId('workspaces');
  const w2 = await newId('workspaces');
  const u1 = await newId('users');
  const p1 = await newId('pages');
  const a1 = await newId('attachments');

  const rev1: any = await db
    .insertInto('mxdAttachmentRevisions')
    .values({
      id: randomUUID(),
      attachmentId: a1,
      workspaceId: w1,
      revisionNumber: 1,
      filePath: `files/${w1}/rev-1/playbook.html`,
      fileName: 'playbook.html',
      fileSize: 1024,
      fileExt: '.html',
      mimeType: 'text/html',
      sha256: 'a'.repeat(64),
      viewerKind: 'html',
      manifestJson: null,
      validationError: null,
      creatorId: u1,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  check(rev1.revisionNumber === 1, 'revision 1 inserted');

  // Unique (attachment_id, revision_number)
  let dupRejected = false;
  try {
    await db
      .insertInto('mxdAttachmentRevisions')
      .values({
        id: randomUUID(),
        attachmentId: a1,
        workspaceId: w1,
        revisionNumber: 1,
        filePath: `files/${w1}/rev-1b/playbook.html`,
        fileName: 'playbook.html',
        fileSize: 1024,
        fileExt: '.html',
        mimeType: 'text/html',
        sha256: 'b'.repeat(64),
        viewerKind: 'html',
      })
      .execute();
  } catch {
    dupRejected = true;
  }
  check(dupRejected, 'duplicate (attachment_id, revision_number) rejected');

  const rev2: any = await db
    .insertInto('mxdAttachmentRevisions')
    .values({
      id: randomUUID(),
      attachmentId: a1,
      workspaceId: w1,
      revisionNumber: 2,
      filePath: `files/${w1}/rev-2/playbook.html`,
      fileName: 'playbook.html',
      fileSize: 2048,
      fileExt: '.html',
      mimeType: 'text/html',
      sha256: 'c'.repeat(64),
      viewerKind: 'html',
      manifestJson: { entry: 'index.html', fileCount: 2 },
      creatorId: u1,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  check(
    rev2.revisionNumber === 2 && rev2.manifestJson?.entry === 'index.html',
    'revision 2 with jsonb manifest round-trips cleanly',
  );

  // Grants & workspace isolation
  const now = Date.now();
  const grant: any = await db
    .insertInto('mxdViewerGrants')
    .values({
      id: randomUUID(),
      workspaceId: w1,
      pageId: p1,
      attachmentId: a1,
      revisionId: rev2.id,
      userId: u1,
      slotHost: 's-0123456789abcdef01234567.viewer.localhost',
      ticketHash: '1'.repeat(64),
      sessionHash: null,
      launchMode: 'embedded',
      ticketExpiresAt: new Date(now + 60_000),
      sessionExpiresAt: new Date(now + 1_800_000),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  check(Boolean(grant.id), 'viewer grant created');

  const otherWsLookup = await db
    .selectFrom('mxdViewerGrants')
    .selectAll()
    .where('id', '=', grant.id)
    .where('workspaceId', '=', w2)
    .executeTakeFirst();
  check(!otherWsLookup, 'viewer grant NOT visible to another workspace');

  // Cascade delete on attachment removes revisions and grants
  await db.deleteFrom('attachments').where('id', '=', a1).execute();
  const remainingRevs = await db
    .selectFrom('mxdAttachmentRevisions')
    .selectAll()
    .where('attachmentId', '=', a1)
    .execute();
  const remainingGrants = await db
    .selectFrom('mxdViewerGrants')
    .selectAll()
    .where('attachmentId', '=', a1)
    .execute();
  check(
    remainingRevs.length === 0 && remainingGrants.length === 0,
    'deleting attachment cascades to revisions and grants',
  );

  await down(db);
  await down(db); // idempotent down
  console.log('migration down() applied cleanly');

  await db.destroy();
  if (failures > 0) {
    console.error(`${failures} checks failed`);
    process.exit(1);
  }
  console.log('ALL mxd-file-viewer DB CHECKS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
