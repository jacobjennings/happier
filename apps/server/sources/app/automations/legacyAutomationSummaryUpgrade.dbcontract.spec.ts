import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { PGlite } from "@electric-sql/pglite";
import {
    AutomationV3RunDetailSchema,
    EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES,
    WorkflowRunAutomationSummariesResultV1Schema,
} from "@happier-dev/protocol";
import { expect, it, vi } from "vitest";

import { registerAutomationV3Routes } from "@/app/api/routes/automations/registerAutomationV3Routes";
import { registerWorkflowRunStorageRoutes } from "@/app/api/routes/automations/registerWorkflowRunStorageRoutes";
import { withAuthenticatedTestApp } from "@/app/api/testkit/sqliteFastify";
import {
    createDbMaintenanceClient,
    initDbMysql,
    initDbPglite,
    initDbPostgres,
    initDbSqlite,
    shutdownDbClient,
    shutdownDbPglite,
} from "@/storage/db";
import { applyPostgresMigrations, applySqliteMigrations } from "../../../scripts/prismaMigrations";
import { runPrismaCli } from "../../../scripts/prismaCli";
import { runCommand } from "../../../scripts/runCommand";
import predecessor from "../../../scripts/fixtures/legacy-automation-summary-migrations.json";

const serverRoot = join(import.meta.dirname, "../../..");
const accountId = "retained-automation-owner";
const machineId = "retained-automation-machine";
const cases = [
    {
        automationId: "retained-scheduled-automation",
        runId: "retained-scheduled-run",
        scheduleKind: "interval",
        dueAt: "2026-12-20 10:01:00",
        summary: "AP8AAgP+/aB0ZQ==",
    },
    {
        automationId: "retained-manual-automation",
        runId: "retained-manual-run",
        scheduleKind: "manual",
        dueAt: "2026-12-20 10:00:00",
        summary: '{"opaque":"quote: \\" / backslash: \\\\ / café"}',
    },
] as const;
type Provider = "postgres" | "mysql" | "sqlite" | "pglite";
type SeedExecute = (sql: string, ...values: string[]) => Promise<unknown>;

const deployScripts = {
    postgres: "migrate:full:deploy",
    mysql: "migrate:mysql:deploy",
    sqlite: "migrate:sqlite:deploy",
    pglite: "migrate:light:deploy",
} satisfies Record<Provider, string>;

async function stagePredecessorPrisma(root: string, provider: Provider): Promise<string> {
    const dialect = provider === "pglite" ? "postgres" : provider;
    const prisma = join(serverRoot, "prisma", dialect === "postgres" ? "" : dialect);
    const { migrationNames, migrationAggregateSha256, releaseOnlySql } = predecessor.providers[dialect];
    const releaseSql: Readonly<Record<string, string | undefined>> = releaseOnlySql;
    const stage = join(root, "predecessor-prisma");
    const digest = createHash("sha256");
    for (const name of migrationNames) {
        const output = join(stage, "migrations", name);
        const released = releaseSql[name];
        const sql = released === undefined
            ? await readFile(join(prisma, "migrations", name, "migration.sql"))
            : Buffer.from(released, "utf8");
        digest.update(name).update("\0").update(sql).update("\0");
        await mkdir(output, { recursive: true });
        await writeFile(join(output, "migration.sql"), sql);
    }
    expect(digest.digest("hex"), `Released migration bytes for ${predecessor.release} (${predecessor.commit})`)
        .toBe(migrationAggregateSha256);
    // Prisma deploy uses the schema for connection configuration and applies the staged SQL verbatim.
    await copyFile(join(prisma, "schema.prisma"), join(stage, "schema.prisma"));
    await copyFile(join(prisma, "migrations", "migration_lock.toml"), join(stage, "migrations", "migration_lock.toml"));
    return stage;
}

// Reuse the released schema and the terminal scheduled/manual row shapes used by the
// event-Automation migration fixtures. The released succeedAutomationRun stores a
// trimmed opaque string, clears errors, and records a succeeded event and lastRunAt.
async function seedReleasedAutomationRuns(provider: Provider, execute: SeedExecute) {
    const quote = provider === "mysql" ? "`" : '"';
    const column = (name: string) => `${quote}${name}${quote}`;
    const postgres = provider === "postgres" || provider === "pglite";
    const insert = async (table: string, values: Record<string, string>, sqlValues: Record<string, string>) => {
        const columns = [...Object.keys(values), ...Object.keys(sqlValues)].map(column);
        const placeholders = Object.keys(values).map((key, index) => {
            if (!postgres) return "?";
            return `$${index + 1}${key === "payload" ? "::jsonb" : ""}`;
        });
        await execute(
            `INSERT INTO ${column(table)} (${columns.join(", ")}) VALUES (${[...placeholders, ...Object.values(sqlValues)].join(", ")})`,
            ...Object.values(values),
        );
    };
    const scheduledAt = "'2026-12-20 10:00:00'";
    const startedAt = "'2026-12-20 10:02:00'";
    const finishedAt = "'2026-12-20 10:03:00'";
    await insert("Account", { id: accountId, encryptionMode: "plain" }, { createdAt: scheduledAt, updatedAt: scheduledAt });
    await insert("Machine", { id: machineId, accountId, metadata: "{}" }, { createdAt: scheduledAt, updatedAt: scheduledAt });
    for (const fixture of cases) {
        await insert("Automation", {
            id: fixture.automationId, accountId, name: fixture.automationId, templateCiphertext: "{}",
        }, {
            scheduleKind: `'${fixture.scheduleKind}'`, everyMs: fixture.scheduleKind === "interval" ? "60000" : "NULL",
            enabled: "FALSE", targetType: "'new_session'", lastRunAt: finishedAt, createdAt: scheduledAt, updatedAt: finishedAt,
        });
        await insert("AutomationRun", {
            id: fixture.runId, automationId: fixture.automationId, accountId, claimedByMachineId: machineId,
            summaryCiphertext: fixture.summary,
        }, {
            state: "'succeeded'", attempt: "1", scheduledAt, dueAt: `'${fixture.dueAt}'`,
            claimedAt: startedAt, startedAt, finishedAt, createdAt: scheduledAt, updatedAt: finishedAt,
        });
        const payload = JSON.stringify({ machineId, producedSessionId: null });
        await insert("AutomationRunEvent", {
            id: `${fixture.runId}-succeeded`, runId: fixture.runId, type: "run_succeeded", payload,
        }, { ts: finishedAt });
    }
}

async function seedContainerDatabase(provider: "postgres" | "mysql", prismaRoot: string, env: NodeJS.ProcessEnv) {
    const databaseUrl = env.DATABASE_URL;
    const disposableUrl = provider === "mysql" ? env.HAPPIER_TEST_MYSQL_DATABASE_URL : env.HAPPIER_TEST_POSTGRES_DATABASE_URL;
    if (!databaseUrl || databaseUrl !== disposableUrl) {
        throw new Error("The Automation upgrade fixture requires the disposable Docker runner database");
    }
    const database = await createDbMaintenanceClient(provider, databaseUrl);
    try {
        const schema = provider === "mysql" ? "DATABASE()" : "current_schema()";
        const tables = await database.$queryRawUnsafe<Array<{ count: bigint | number }>>(
            `SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = ${schema}`,
        );
        expect(Number(tables[0]?.count), "The released baseline requires an empty database").toBe(0);
        await runPrismaCli({
            serverRoot, args: ["migrate", "deploy", "--schema", join(prismaRoot, "schema.prisma")], env,
        });
        await seedReleasedAutomationRuns(provider, (sql, ...values) => database.$executeRawUnsafe(sql, ...values));
    } finally {
        await database.$disconnect();
    }
}

async function verifyHomeReads() {
    await withAuthenticatedTestApp(app => {
        registerAutomationV3Routes(app);
        registerWorkflowRunStorageRoutes(app);
    }, async app => {
        const headers = { "x-test-user-id": accountId };
        for (const fixture of cases) {
            const response = await app.inject({
                method: "GET", url: `/v3/automations/${fixture.automationId}/runs/${fixture.runId}`, headers,
            });
            expect(response.statusCode, response.body).toBe(200);
            const detail = AutomationV3RunDetailSchema.parse(response.json());
            expect(detail).toMatchObject({
                id: fixture.runId, state: "succeeded", legacySummaryCiphertext: fixture.summary, resultEnvelope: null,
            });
            expect(detail.workflowRun).toBeUndefined();
        }

        const response = await app.inject({
            method: "POST", url: "/v3/automations/runs/workflow-storage", headers,
            payload: {
                operation: "summaries",
                pageByteLimit: EXTERNAL_ACTION_RESPONSE_MAX_SERIALIZED_BYTES,
                request: { automationIds: cases.map(fixture => fixture.automationId) },
            },
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(WorkflowRunAutomationSummariesResultV1Schema.parse(response.json())).toEqual({
            automationSummaries: cases.map(({ automationId }) => ({ automationId, lastRun: null })),
            remainingAutomationIds: [],
        });
    });
}

it.skipIf(process.env.HAPPIER_TEST_AUTOMATION_SUMMARY_UPGRADE !== "1")(
    "preserves released Automation Run summaries across an in-place provider upgrade",
    async () => {
        const provider = process.env.HAPPIER_DB_PROVIDER;
        if (provider !== "postgres" && provider !== "mysql" && provider !== "sqlite" && provider !== "pglite") {
            throw new Error("Select a scheduled Automation summary upgrade provider");
        }
        const root = await mkdtemp(join(tmpdir(), "automation-summary-upgrade-"));
        const env: NodeJS.ProcessEnv = { ...process.env, DIRECT_URL: "", HAPPY_DB_PROVIDER: provider };
        const pglitePath = join(root, "pglite");
        const sqlitePath = join(root, "automation.sqlite");
        let shutdown: (() => Promise<void>) | undefined;
        try {
            const prismaRoot = await stagePredecessorPrisma(root, provider);
            const migrationsDir = join(prismaRoot, "migrations");
            if (provider === "sqlite") {
                env.DATABASE_URL = `file:${sqlitePath}`;
                env.HAPPIER_SERVER_LIGHT_DATA_DIR = root;
                env.HAPPIER_SQLITE_MIGRATIONS_DIR = join(serverRoot, "prisma", "sqlite", "migrations");
                await applySqliteMigrations({ databasePath: sqlitePath, migrationsDir });
                const database = new DatabaseSync(sqlitePath, { enableForeignKeyConstraints: true });
                try {
                    await seedReleasedAutomationRuns(provider, async (sql, ...values) => database.prepare(sql).run(...values));
                } finally {
                    database.close();
                }
            } else if (provider === "pglite") {
                env.HAPPIER_SERVER_LIGHT_DATA_DIR = root;
                env.HAPPIER_SERVER_LIGHT_DB_DIR = pglitePath;
                const database = new PGlite(pglitePath);
                try {
                    await applyPostgresMigrations({ db: database, migrationsDir });
                    await seedReleasedAutomationRuns(provider, (sql, ...values) => database.query(sql, values));
                } finally {
                    await database.close();
                }
            } else {
                await seedContainerDatabase(provider, prismaRoot, env);
            }

            await runCommand("pnpm", ["run", deployScripts[provider]], env, { cwd: serverRoot });
            vi.stubEnv("DATABASE_URL", env.DATABASE_URL);
            if (provider === "pglite") {
                vi.stubEnv("HAPPIER_SERVER_LIGHT_DB_DIR", pglitePath);
                await initDbPglite();
                shutdown = shutdownDbPglite;
            } else {
                shutdown = shutdownDbClient;
                if (provider === "mysql") await initDbMysql();
                else if (provider === "sqlite") await initDbSqlite();
                else initDbPostgres();
            }
            await verifyHomeReads();
        } finally {
            try {
                await shutdown?.();
            } finally {
                vi.unstubAllEnvs();
                await rm(root, { recursive: true, force: true });
            }
        }
    },
    10 * 60 * 1000,
);
