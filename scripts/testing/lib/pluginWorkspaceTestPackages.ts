import { discoverTestFiles } from './discoverTestFiles.ts';
import {
  discoverWorkspaceManifests,
  resolveOwningWorkspaceDirectory,
  type WorkspaceManifest,
} from './workspaceManifests.ts';

const PLUGIN_WORKSPACE_ROOT = 'packages/plugins';

export interface PluginWorkspaceTestPackage {
  packageName: string;
  workspaceDirectory: string;
}

export interface PluginWorkspaceTestPackageReport {
  packages: readonly PluginWorkspaceTestPackage[];
  issues: readonly string[];
}

export type PluginWorkspaceScriptName = 'test' | 'typecheck';

export interface PluginWorkspaceTestInvocation {
  packageName: string;
  args: readonly string[];
}

function describeInvalidManifest(manifest: WorkspaceManifest): string | null {
  if (manifest.invalidReason === 'unparsable') {
    return `Plugin workspace ${manifest.workspaceDirectory} has invalid package.json metadata.`;
  }
  if (manifest.invalidReason === 'not-an-object') {
    return `Plugin workspace ${manifest.workspaceDirectory} package.json must be an object.`;
  }
  return null;
}

export function collectPluginWorkspaceTestPackageReport(params: Readonly<{
  workspaces: readonly WorkspaceManifest[];
  testFilePaths: readonly string[];
  scriptName?: PluginWorkspaceScriptName;
}>): PluginWorkspaceTestPackageReport {
  const issues: string[] = [];
  const packages: PluginWorkspaceTestPackage[] = [];
  const packageNames = new Set<string>();
  const manifests = params.workspaces.filter((manifest) => manifest.workspaceDirectory.startsWith(`${PLUGIN_WORKSPACE_ROOT}/`));
  const directories = manifests.map((manifest) => manifest.workspaceDirectory);
  const testOwners = new Set(params.testFilePaths.map((filePath) => resolveOwningWorkspaceDirectory(filePath, directories)));

  for (const manifest of manifests) {
    const invalidMessage = describeInvalidManifest(manifest);
    if (invalidMessage !== null) {
      issues.push(invalidMessage);
      continue;
    }
    if (manifest.packageName === null) {
      issues.push(`Plugin workspace ${manifest.workspaceDirectory} must declare a non-empty package name.`);
      continue;
    }
    if (packageNames.has(manifest.packageName)) {
      issues.push(`Plugin workspace package name ${manifest.packageName} is declared more than once.`);
      continue;
    }
    packageNames.add(manifest.packageName);

    const ownsTests = testOwners.has(manifest.workspaceDirectory);
    if (ownsTests && manifest.scripts.test === undefined) {
      issues.push(`Plugin workspace ${manifest.workspaceDirectory} must define a non-empty test script.`);
      continue;
    }
    if (ownsTests && manifest.scripts.typecheck === undefined) {
      issues.push(`Plugin workspace ${manifest.workspaceDirectory} must define a non-empty typecheck script.`);
      continue;
    }
    if (params.scriptName === 'typecheck' ? manifest.scripts.typecheck === undefined : !ownsTests) continue;

    packages.push({
      packageName: manifest.packageName,
      workspaceDirectory: manifest.workspaceDirectory,
    });
  }

  if (manifests.length === 0) {
    issues.push('No plugin workspace packages were found from root workspace metadata.');
  } else if (packages.length === 0 && issues.length === 0) {
    issues.push(`No executable plugin workspace packages were selected for ${params.scriptName ?? 'test'}.`);
  }

  return {
    packages: packages.sort((left, right) => left.workspaceDirectory.localeCompare(right.workspaceDirectory)),
    issues,
  };
}

export async function discoverPluginWorkspaceTestPackageReport(
  rootDir: string = process.cwd(),
  scriptName: PluginWorkspaceScriptName = 'test',
  workspaces?: readonly WorkspaceManifest[],
): Promise<PluginWorkspaceTestPackageReport> {
  return collectPluginWorkspaceTestPackageReport({
    workspaces: workspaces ?? await discoverWorkspaceManifests(rootDir),
    testFilePaths: discoverTestFiles({ rootDir, searchRoots: [PLUGIN_WORKSPACE_ROOT] }),
    scriptName,
  });
}

export function buildPluginWorkspaceTestInvocations(
  packages: readonly PluginWorkspaceTestPackage[],
  scriptName: PluginWorkspaceScriptName = 'test',
): readonly PluginWorkspaceTestInvocation[] {
  return packages.map((pluginPackage) => ({
    packageName: pluginPackage.packageName,
    args: ['--filter', pluginPackage.packageName, '--silent', 'run', scriptName],
  }));
}

export function isPluginWorkspaceTestPath(
  relativePath: string,
  packages: readonly PluginWorkspaceTestPackage[],
): boolean {
  return packages.some((pluginPackage) => (
    relativePath.startsWith(`${pluginPackage.workspaceDirectory}/`)
  ));
}
