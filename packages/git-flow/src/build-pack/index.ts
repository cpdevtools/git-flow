/**
 * Phase 2: Build & Pack
 *
 * Orchestrates building and packaging projects from a GitHub PR description.
 * Creates draft releases with artifacts for projects marked for release.
 *
 * @module build-pack
 */

// Main orchestration entry point
import '../platform-shell.js';
export { runBuildPack } from './orchestrate.js';

// Types
export type {
  BuildPackContext,
  ProjectConfig,
  ExecutionResult,
  PRMetadata,
  PRProjectMetadata,
  BuildPackResult,
  BuildPackRelease,
} from './types.js';

// Execution functions (for advanced usage/testing)
export { applyVersion, executePack, executeUpload } from './execute.js';

// Project discovery (shared utility)
export {
  discoverProjects,
  buildDependencyGraph,
  type Project,
  type DependencyGraph,
} from '../lib/project.js';

// GitHub API operations (for advanced usage/testing)
export {
  getReleaseTag,
  getGroupTag,
  parseReleaseTag,
  findDraftReleaseByTag,
  getReleaseById,
  resolveRelease,
  extractArtifactMetadataYaml,
  recordReleaseIds,
  createDraftRelease,
  updateDraftReleaseBody,
  findOrCreateDraftRelease,
  isArtifactUploaded,
  findReleaseAssetId,
  uploadArtifact,
  getDraftReleaseMetadata,
  deleteDraftRelease,
  detectDraftReleases,
  cleanupEmptyDraftReleases,
  postPRReleaseComment,
  buildReleaseComment,
} from './github.js';

// Options parsing
export {
  extractPRMetadata,
  setReleaseIdsInPRBody,
  securityCheckSection,
  VULNERABLE_PACKAGES_OVERRIDE_LABEL,
} from './options.js';

// Release security check (vulnerable NuGet packages in full releases)
export {
  findDotnetProjectFiles,
  scanVulnerablePackages,
  VulnerablePackagesError,
  type VulnerablePackage,
  type VulnerablePackageScan,
  type SecurityCheckProblem,
} from './vulnerable-packages.js';

// Artifact generation
export {
  generateArtifactDescriptor,
  loadArtifactConfig,
  ARTIFACT_OUTPUT_DIR,
  type ArtifactConfig,
} from './generate-artifact.js';

// Workspace dependency rewriting (for Phase 2)
export {
  rewriteWorkspaceDependencies,
  restoreProjectFiles,
  rewriteNpmWorkspaceDependencies,
  restorePackageJson,
  rewriteNugetProjectReferences,
  restoreCsprojFiles,
} from './workspace-deps/index.js';
