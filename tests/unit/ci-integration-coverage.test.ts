import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CI_WORKFLOW_PATH = resolve(REPO_ROOT, '.github/workflows/ci.yml');
const PACKAGE_JSON_PATH = resolve(REPO_ROOT, 'package.json');
const INTEGRATION_DIR = resolve(REPO_ROOT, 'tests/integration');
const VERIFIER_SCRIPT_PATH = resolve(REPO_ROOT, 'scripts/verify-ci-integration-coverage.mjs');

const EXPECTED_NINE_CI_JOB_NAMES = [
  'typecheck',
  'console',
  'unit',
  'migrations',
  'docker-sandbox',
  'pg-integration (core-governance-and-batch5)',
  'pg-integration (m1-to-m7-suites)',
  'e2e',
  'ui-e2e',
] as const;

interface PgIntegrationMatrixEntry {
  readonly shard: string;
  readonly files: readonly string[];
}

interface CiIntegrationCoverageResult {
  readonly ok: boolean;
  readonly totalIntegrationFiles: number;
  readonly coveredFiles: readonly string[];
  readonly uncoveredFiles: readonly string[];
  readonly unmatchedPatterns: readonly string[];
  readonly pgIntegrationEntries: readonly PgIntegrationMatrixEntry[];
  readonly dockerSandboxIntegrationFiles: readonly string[];
  readonly jobCheckNames: readonly string[];
  readonly errors: readonly string[];
}

interface VerifyCiIntegrationCoverageModule {
  readonly verifyCiIntegrationCoverage: (input: {
    readonly ciYamlText: string;
    readonly packageJsonText: string;
    readonly integrationFiles: readonly string[];
  }) => CiIntegrationCoverageResult;
  readonly collectOnDiskIntegrationFiles: (integrationDir?: string) => readonly string[];
  readonly extractCiJobCheckNames: (ciYamlText: string) => readonly string[];
}

async function loadVerifierModule(): Promise<VerifyCiIntegrationCoverageModule> {
  return (await import(
    pathToFileURL(VERIFIER_SCRIPT_PATH).href
  )) as VerifyCiIntegrationCoverageModule;
}

describe('CI integration test coverage orphan guard (A3:F-001)', () => {
  it('verifies all 61/61 real repo integration test files are scheduled by CI runners and preserves all 9 exact CI job names', async () => {
    const { verifyCiIntegrationCoverage, collectOnDiskIntegrationFiles } = await loadVerifierModule();
    const ciYamlText = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const packageJsonText = readFileSync(PACKAGE_JSON_PATH, 'utf8');
    const integrationFiles = collectOnDiskIntegrationFiles(INTEGRATION_DIR);

    const result = verifyCiIntegrationCoverage({
      ciYamlText,
      packageJsonText,
      integrationFiles,
    });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.uncoveredFiles).toEqual([]);
    expect(result.unmatchedPatterns).toEqual([]);
    expect(result.totalIntegrationFiles).toBe(61);
    expect(result.coveredFiles).toHaveLength(61);
    expect(result.pgIntegrationEntries.map((entry) => entry.shard)).toEqual([
      'core-governance-and-batch5',
      'm1-to-m7-suites',
    ]);
    expect(result.dockerSandboxIntegrationFiles).toEqual([
      'tests/integration/sandbox-security.test.ts',
    ]);
    expect(result.jobCheckNames).toEqual([...EXPECTED_NINE_CI_JOB_NAMES]);

    // CLI entrypoint must also exit 0 against the live repository
    const cliRun = spawnSync(process.execPath, [VERIFIER_SCRIPT_PATH], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(cliRun.error).toBeUndefined();
    expect(cliRun.status).toBe(0);
    expect(cliRun.stdout).toContain('61/61');
  });

  it('fails closed when an orphan integration test is merely mentioned in workflow step names, env vars, comments, or shell existence arrays', async () => {
    const { verifyCiIntegrationCoverage, collectOnDiskIntegrationFiles } = await loadVerifierModule();
    const realCiYaml = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const realPackageJson = readFileSync(PACKAGE_JSON_PATH, 'utf8');
    const realIntegrationFiles = collectOnDiskIntegrationFiles(INTEGRATION_DIR);
    const orphanRelPath = 'tests/integration/orphan-mentioned-only.test.ts';

    // Inject arbitrary non-runner mentions of the orphan test into ci.yml:
    //  - top-level unused env var
    //  - YAML comment
    //  - step name
    //  - shell existence-check array inside docker-sandbox
    const poisonedCiYaml = realCiYaml
      .replace(
        "  OPC_SANDBOX_IMAGE: python:3.11-alpine",
        [
          "  OPC_SANDBOX_IMAGE: python:3.11-alpine",
          `  UNUSED_ORPHAN_REF: ${orphanRelPath}`,
          `  # Comment mention: ${orphanRelPath}`,
        ].join('\n'),
      )
      .replace(
        '      - name: Run unit test suites (strict, zero passWithNoTests)',
        `      - name: Run unit test suites (not running ${orphanRelPath})`,
      )
      .replace(
        '            "tests/integration/sandbox-security.test.ts"\n          )',
        [
          '            "tests/integration/sandbox-security.test.ts"',
          `            "${orphanRelPath}"`,
          '          )',
        ].join('\n'),
      );

    const syntheticFiles = [...realIntegrationFiles, orphanRelPath].sort();
    const result = verifyCiIntegrationCoverage({
      ciYamlText: poisonedCiYaml,
      packageJsonText: realPackageJson,
      integrationFiles: syntheticFiles,
    });

    expect(result.ok).toBe(false);
    expect(result.uncoveredFiles).toEqual([orphanRelPath]);

    // Verify CLI entrypoint exits non-zero and explicitly names the orphan test file
    const tempRoot = await mkdtemp(join(tmpdir(), 'opc-ci-orphan-guard-mention-'));
    try {
      const tempCiPath = join(tempRoot, 'ci.yml');
      const tempPkgPath = join(tempRoot, 'package.json');
      const tempIntDir = join(tempRoot, 'integration');
      await mkdir(tempIntDir, { recursive: true });
      await writeFile(tempCiPath, poisonedCiYaml, 'utf8');
      await writeFile(tempPkgPath, realPackageJson, 'utf8');
      for (const file of syntheticFiles) {
        const fileName = file.replace(/^tests\/integration\//, '');
        await writeFile(join(tempIntDir, fileName), '// synthetic fixture\n', 'utf8');
      }

      const cliRun = spawnSync(
        process.execPath,
        [
          VERIFIER_SCRIPT_PATH,
          '--ci',
          tempCiPath,
          '--package-json',
          tempPkgPath,
          '--integration-dir',
          tempIntDir,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(cliRun.error).toBeUndefined();
      expect(cliRun.status).not.toBe(0);
      expect(cliRun.stderr).toContain(orphanRelPath);
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('fails closed when tests/integration/sandbox-security.test.ts is removed from package.json test:sandbox while still present in ci.yml existence array', async () => {
    const { verifyCiIntegrationCoverage, collectOnDiskIntegrationFiles } = await loadVerifierModule();
    const realCiYaml = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const realPackageJson = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts: Record<string, string>;
    };
    const realIntegrationFiles = collectOnDiskIntegrationFiles(INTEGRATION_DIR);

    // Confirm ci.yml still contains the shell existence-check array entry for sandbox-security.test.ts
    expect(realCiYaml).toContain('"tests/integration/sandbox-security.test.ts"');

    const mutatedPackageJson = JSON.stringify(
      {
        ...realPackageJson,
        scripts: {
          ...realPackageJson.scripts,
          'test:sandbox':
            'vitest run packages/gateway/test/sandbox-and-probes.test.ts packages/gateway/test/docker-sandbox.test.ts packages/gateway/test/sandboxed-coding-runtime.test.ts',
        },
      },
      null,
      2,
    );

    const result = verifyCiIntegrationCoverage({
      ciYamlText: realCiYaml,
      packageJsonText: mutatedPackageJson,
      integrationFiles: realIntegrationFiles,
    });

    expect(result.ok).toBe(false);
    expect(result.uncoveredFiles).toEqual(['tests/integration/sandbox-security.test.ts']);

    const tempRoot = await mkdtemp(join(tmpdir(), 'opc-ci-orphan-guard-sandbox-'));
    try {
      const tempPkgPath = join(tempRoot, 'package.json');
      await writeFile(tempPkgPath, mutatedPackageJson, 'utf8');
      const cliRun = spawnSync(
        process.execPath,
        [
          VERIFIER_SCRIPT_PATH,
          '--ci',
          CI_WORKFLOW_PATH,
          '--package-json',
          tempPkgPath,
          '--integration-dir',
          INTEGRATION_DIR,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(cliRun.error).toBeUndefined();
      expect(cliRun.status).not.toBe(0);
      expect(cliRun.stderr).toContain('tests/integration/sandbox-security.test.ts');
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('fails closed when pg-integration stops invoking vitest run with ${{ matrix.files }} or docker-sandbox stops invoking pnpm test:sandbox', async () => {
    const { verifyCiIntegrationCoverage, collectOnDiskIntegrationFiles } = await loadVerifierModule();
    const realCiYaml = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const realPackageJson = readFileSync(PACKAGE_JSON_PATH, 'utf8');
    const realIntegrationFiles = collectOnDiskIntegrationFiles(INTEGRATION_DIR);

    const ciWithoutVitestMatrixExec = realCiYaml.replace(
      '          pnpm exec vitest run --fileParallelism=false ${{ matrix.files }}',
      '          echo "Skipping vitest run ${{ matrix.files }}"',
    );
    const resNoPgRunner = verifyCiIntegrationCoverage({
      ciYamlText: ciWithoutVitestMatrixExec,
      packageJsonText: realPackageJson,
      integrationFiles: realIntegrationFiles,
    });
    expect(resNoPgRunner.ok).toBe(false);
    expect(resNoPgRunner.errors.join('\n')).toMatch(/vitest run.*matrix\.files/);

    const ciWithoutSandboxExec = realCiYaml.replace(
      '          pnpm test:sandbox',
      '          # pnpm test:sandbox',
    );
    const resNoSandboxRunner = verifyCiIntegrationCoverage({
      ciYamlText: ciWithoutSandboxExec,
      packageJsonText: realPackageJson,
      integrationFiles: realIntegrationFiles,
    });
    expect(resNoSandboxRunner.ok).toBe(false);
    expect(resNoSandboxRunner.errors.join('\n')).toMatch(/pnpm test:sandbox/);
    expect(resNoSandboxRunner.uncoveredFiles).toContain('tests/integration/sandbox-security.test.ts');
  });

  it('rejects short-circuited or conditionally gated runner invocations in workflow shell control flow (A3:F-001)', async () => {
    const { verifyCiIntegrationCoverage, collectOnDiskIntegrationFiles } = await loadVerifierModule();
    const realCiYaml = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const realPackageJson = readFileSync(PACKAGE_JSON_PATH, 'utf8');
    const realIntegrationFiles = collectOnDiskIntegrationFiles(INTEGRATION_DIR);

    // 1. Short-circuited `true || pnpm test:sandbox` must fail closed both programmatically and via CLI
    const shortCircuitedDockerCi = realCiYaml.replace(
      '          pnpm test:sandbox',
      '          true || pnpm test:sandbox',
    );
    expect(shortCircuitedDockerCi).not.toBe(realCiYaml);

    const shortCircuitRes = verifyCiIntegrationCoverage({
      ciYamlText: shortCircuitedDockerCi,
      packageJsonText: realPackageJson,
      integrationFiles: realIntegrationFiles,
    });
    expect(shortCircuitRes.ok).toBe(false);
    expect(shortCircuitRes.uncoveredFiles).toEqual(['tests/integration/sandbox-security.test.ts']);

    const tempRoot = await mkdtemp(join(tmpdir(), 'opc-ci-orphan-guard-control-flow-'));
    try {
      const tempCiPath = join(tempRoot, 'ci.yml');
      await writeFile(tempCiPath, shortCircuitedDockerCi, 'utf8');
      const cliRun = spawnSync(
        process.execPath,
        [
          VERIFIER_SCRIPT_PATH,
          '--ci',
          tempCiPath,
          '--package-json',
          PACKAGE_JSON_PATH,
          '--integration-dir',
          INTEGRATION_DIR,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(cliRun.error).toBeUndefined();
      expect(cliRun.status).not.toBe(0);
      expect(cliRun.stderr).toContain('tests/integration/sandbox-security.test.ts');
    } finally {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    // 2. Conditional `if false; then ... fi` and `false && ...` and short-circuited PG shard runner must fail closed
    const conditionalDockerCi = realCiYaml.replace(
      '          pnpm test:sandbox',
      '          if false; then\n            pnpm test:sandbox\n          fi',
    );
    const conditionalRes = verifyCiIntegrationCoverage({
      ciYamlText: conditionalDockerCi,
      packageJsonText: realPackageJson,
      integrationFiles: realIntegrationFiles,
    });
    expect(conditionalRes.ok).toBe(false);
    expect(conditionalRes.uncoveredFiles).toContain('tests/integration/sandbox-security.test.ts');

    const shortCircuitedPgCi = realCiYaml.replace(
      '          pnpm exec vitest run --fileParallelism=false ${{ matrix.files }}',
      '          true || pnpm exec vitest run --fileParallelism=false ${{ matrix.files }}',
    );
    const pgShortCircuitRes = verifyCiIntegrationCoverage({
      ciYamlText: shortCircuitedPgCi,
      packageJsonText: realPackageJson,
      integrationFiles: realIntegrationFiles,
    });
    expect(pgShortCircuitRes.ok).toBe(false);
    expect(pgShortCircuitRes.errors.join('\n')).toMatch(/vitest run.*matrix\.files/);
    expect(pgShortCircuitRes.uncoveredFiles.length).toBeGreaterThanOrEqual(50);

    // 3. Split-line short-circuit (`true ||\n  pnpm test:sandbox`) must fail closed via CLI and name sandbox-security.test.ts
    const splitLineShortCircuitDockerCi = realCiYaml.replace(
      '          pnpm test:sandbox',
      '          true ||\n            pnpm test:sandbox',
    );
    expect(splitLineShortCircuitDockerCi).not.toBe(realCiYaml);
    const splitLineRes = verifyCiIntegrationCoverage({
      ciYamlText: splitLineShortCircuitDockerCi,
      packageJsonText: realPackageJson,
      integrationFiles: realIntegrationFiles,
    });
    expect(splitLineRes.ok).toBe(false);
    expect(splitLineRes.uncoveredFiles).toEqual(['tests/integration/sandbox-security.test.ts']);

    const splitTempRoot = await mkdtemp(join(tmpdir(), 'opc-ci-orphan-guard-splitline-'));
    try {
      const splitCiPath = join(splitTempRoot, 'ci.yml');
      await writeFile(splitCiPath, splitLineShortCircuitDockerCi, 'utf8');
      const splitCliRun = spawnSync(
        process.execPath,
        [
          VERIFIER_SCRIPT_PATH,
          '--ci',
          splitCiPath,
          '--package-json',
          PACKAGE_JSON_PATH,
          '--integration-dir',
          INTEGRATION_DIR,
        ],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(splitCliRun.error).toBeUndefined();
      expect(splitCliRun.status).not.toBe(0);
      expect(splitCliRun.stderr).toContain('tests/integration/sandbox-security.test.ts');
    } finally {
      await rm(splitTempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
