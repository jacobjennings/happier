import { copyFile, cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { createDbMaintenanceClient, db, initDbMysql, initDbPostgres, shutdownDbClient } from '@/storage/db';
import { inTx } from '@/storage/inTx';
import { runPostgresMigrationDeploy } from '../../../../scripts/migrate.full.deploy';
import { runMysqlMigrationDeployMain } from '../../../../scripts/migrate.mysql.deploy';
import { runPrismaCli } from '../../../../scripts/prismaCli';

import { readProjectSourceInTx, updateProjectSourceInTx } from './projectSourceService';

const serverRoot = join(import.meta.dirname, '../../../..');
const ownerMigration = '20261231170000_add_project_source_owner';
const creatorId = 'source-upgrade-creator';
const sourceId = 'source-before-owner-column';
const revision = 7;
const repository = {
    provider: { id: 'github', kind: 'github', displayName: 'GitHub', baseUrl: 'https://github.com' },
    repository: { nameWithOwner: 'acme/app', cloneUrl: 'https://github.com/acme/app.git', visibility: 'private' },
    protocol: 'https',
};

async function stagePrismaBeforeOwner(root: string, prismaRoot: string) {
    const migrations = join(prismaRoot, 'migrations');
    const stagedMigrations = join(root, 'migrations');
    const entries = await readdir(migrations, { withFileTypes: true });
    expect(entries.some(entry => entry.isDirectory() && entry.name === ownerMigration)).toBe(true);
    await mkdir(stagedMigrations);
    await copyFile(join(migrations, 'migration_lock.toml'), join(stagedMigrations, 'migration_lock.toml'));
    for (const entry of entries) {
        if (entry.isDirectory() && entry.name < ownerMigration) {
            await cp(join(migrations, entry.name), join(stagedMigrations, entry.name), { recursive: true });
        }
    }
    const schema = join(root, 'schema.prisma');
    await copyFile(join(prismaRoot, 'schema.prisma'), schema);
    return schema;
}

it.skipIf(process.env.HAPPIER_TEST_DB_UPGRADE_CONTRACT !== '1')(
    'backfills a pre-owner Project Source and reads the same Source after a Team move',
    async () => {
        const provider = process.env.HAPPIER_DB_PROVIDER;
        if (provider !== 'postgres' && provider !== 'mysql') throw new Error('Select a scheduled upgrade provider');
        const mysql = provider === 'mysql';
        const databaseUrl = process.env.DATABASE_URL;
        const disposableUrl = mysql ? process.env.HAPPIER_TEST_MYSQL_DATABASE_URL : process.env.HAPPIER_TEST_POSTGRES_DATABASE_URL;
        if (!databaseUrl || databaseUrl !== disposableUrl) {
            throw new Error('The Project Source upgrade requires the disposable Docker runner database');
        }

        const env = { ...process.env, DATABASE_URL: databaseUrl, DIRECT_URL: '' };
        const prismaRoot = join(serverRoot, 'prisma', mysql ? 'mysql' : '');
        const root = await mkdtemp(join(tmpdir(), 'project-source-owner-upgrade-'));
        try {
            const maintenance = await createDbMaintenanceClient(provider, databaseUrl);
            try {
                const currentSchema = mysql ? 'DATABASE()' : 'current_schema()';
                const tables = await maintenance.$queryRawUnsafe<Array<{ count: bigint | number }>>(
                    `SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = ${currentSchema}`,
                );
                expect(Number(tables[0]?.count), 'The pre-owner migration needs an empty database').toBe(0);
                await runPrismaCli({
                    serverRoot, args: ['migrate', 'deploy', '--schema', await stagePrismaBeforeOwner(root, prismaRoot)], env,
                });
                const ownerColumn = `SELECT data_type AS type, is_nullable AS nullable FROM information_schema.columns
                    WHERE table_schema = ${currentSchema} AND table_name = 'ProjectSource' AND column_name = 'owner'`;
                await expect(maintenance.$queryRawUnsafe(ownerColumn)).resolves.toEqual([]);
                // Seed the pre-owner shape without using the current Prisma model for inserts.
                const quote = (identifier: string) => mysql ? `\`${identifier}\`` : `"${identifier}"`;
                const columns = (names: string[]) => names.map(quote).join(', ');
                const placeholder = (index: number) => mysql ? '?' : `$${index}`;
                await maintenance.$executeRawUnsafe(
                    `INSERT INTO ${quote('Account')} (${columns(['id', 'encryptionMode', 'updatedAt'])})
                     VALUES (${placeholder(1)}, 'plain', CURRENT_TIMESTAMP)`,
                    creatorId,
                );
                await maintenance.$executeRawUnsafe(
                    `INSERT INTO ${quote('ProjectSource')}
                        (${columns(['id', 'createdByAccountId', 'revision', 'name', 'repository', 'audience', 'attachments', 'updatedAt'])})
                     VALUES (${placeholder(1)}, ${placeholder(2)}, ${placeholder(3)}, 'App', ${placeholder(4)}${mysql ? '' : '::jsonb'}, '[]', '[]', CURRENT_TIMESTAMP)`,
                    sourceId, creatorId, revision, JSON.stringify(repository),
                );

                // Use the public commands' deploy implementations with Vitest's workspace source resolver.
                if (mysql) await runMysqlMigrationDeployMain();
                else await runPostgresMigrationDeploy(env);
                await expect(maintenance.$queryRawUnsafe(ownerColumn)).resolves.toEqual([
                    { type: mysql ? 'json' : 'jsonb', nullable: 'YES' },
                ]);
                // A service read alone can return a creator fallback when the SQL backfill is missing.
                await expect(maintenance.projectSource.findUniqueOrThrow({ where: { id: sourceId } })).resolves.toMatchObject({
                    owner: { kind: 'account', accountId: creatorId }, createdByAccountId: creatorId, revision,
                });
            } finally {
                await maintenance.$disconnect();
            }

            if (mysql) await initDbMysql();
            else initDbPostgres();
            try {
                const team = await db.team.create({ data: { name: 'Builders' } });
                const member = await db.account.create({ data: { encryptionMode: 'plain' } });
                await db.teamMembership.createMany({ data: [
                    { teamId: team.id, accountId: creatorId, role: 'owner' },
                    { teamId: team.id, accountId: member.id, role: 'member' },
                ] });
                const input = { sourceId, serverId: 'source-upgrade-home' };
                const destination = { kind: 'team', teamId: team.id };
                await expect(inTx(tx => updateProjectSourceInTx(tx, creatorId, {
                    ...input, expectedRevision: revision, patch: { owner: destination },
                }))).resolves.toMatchObject({ ok: true, source: { owner: destination, revision: revision + 1 } });
                await expect(inTx(tx => readProjectSourceInTx(tx, member.id, input))).resolves.toMatchObject({
                    ok: true, canManage: false,
                    source: { id: sourceId, owner: destination, createdByAccountId: creatorId, revision: revision + 1 },
                });
            } finally {
                await shutdownDbClient();
            }
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
    10 * 60 * 1000,
);
