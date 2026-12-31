import { afterAll, beforeAll, it } from 'vitest';

import { createLightSqliteHarness, type LightSqliteHarness } from '@/testkit/lightSqliteHarness';

import { expectProjectSourceErasureContract } from './projectSourceErasure.testkit';

let harness: LightSqliteHarness;
beforeAll(async () => {
    harness = await createLightSqliteHarness({
        tempDirPrefix: 'source-erasure-',
        initEncrypt: true,
        env: { HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional' },
    });
}, 180_000);
afterAll(async () => { if (harness) await harness.close(); });

it('erases a former creator and preserves Team-owned Sources, defaults, and deployment inventory', expectProjectSourceErasureContract);
