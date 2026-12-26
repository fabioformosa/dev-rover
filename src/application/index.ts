export {
  ADAPTER_FIELDS,
  CONFIG_GROUPS,
  PRESENTATION,
  adapterOptionFields,
  adapterOptionMetadata,
  catalogEntry,
  isRepositorySchemaPath,
  repositorySchemaPaths,
  schemaNode,
  schemaRequiredAt,
  staticCatalogPaths,
  staticSchemaPaths,
  type AdapterFieldMetadata,
  type CatalogProperty,
  type ConfigConstraints,
  type ConfigGroup,
  type PresentationMetadata,
} from "./config-catalog.ts"
export {
  layerDescriptors,
  readConfigProvenance,
  resolveEffectiveConfig,
  type ConfigLayerDescriptor,
  type ConfigReadInput,
  type ConfigReadInvalid,
  type ConfigReadResolution,
  type ConfigReadSuccess,
} from "./config-provenance.ts"
export {
  CONFIG_TABS,
  ConfigReadService,
  buildConfigProperties,
  unconfiguredGuidance,
  type ConfigReadOutcome,
  type ConfigReadServiceOptions,
} from "./config-service.ts"
export {
  areaLabel,
  doctor,
  doctorFailure,
  projectFailure,
  type DoctorFailureOptions,
  type DoctorFinding,
  type DoctorInput,
  type DoctorProject,
  type DoctorRenderableReport,
  type DoctorRenderedFinding,
  type DoctorReport,
} from "./doctor.ts"
export {
  buildDiscoverySnapshot,
  DiscoveryService,
  PREREQUISITE_CAPABILITIES,
  type BuildSnapshotOptions,
  type DiscoveryOutcome,
} from "./discovery.ts"
export {
  DiagnosticsService,
  doctorDiscoveryInputs,
  type DiagnosticsOutcome,
  type DiagnosticsServiceOptions,
} from "./diagnostics.ts"
export {
  ConfigEditService,
  type ConfigCandidateOutcome,
  type ConfigEditServiceOptions,
  type ConfigPreviewOutcome,
  type ConfigSaveOutcome,
  type ConfigScopeError,
  type TemplateActionOutcome,
  type TemplateInventoryOutcome,
  type TemplatePreviewOutcome,
  type WorkItemsLifecycleOutcome,
} from "./config-edit-service.ts"
export { buildWorkItemsLifecycle, type LifecycleBuildInput } from "./work-items-lifecycle.ts"
export {
  buildTemplateInventory,
  candidateTemplateIssues,
  canonicalTemplateRef,
  canonicalTemplateName,
  isCanonicalTemplateRef,
  isSafeTemplateRef,
  previewTemplateContent,
  templateReferences,
} from "./work-items-templates.ts"
export {
  BUNDLED_PRESET_METADATA,
  BUILT_IN_METADATA,
  IntegrationService,
  PORT_PRESENTATION,
  adapterRequirements,
  buildIntegrationCatalog,
  configuredAdapterPackages,
  integrationConditionVisible,
  safeTrackerTest,
  validateIntegrationConfiguration,
  type AdapterRequirements,
  type ConnectionTestOutcome,
  type GhAuthProbe,
  type GhAuthStatus,
  type IntegrationCatalogOutcome,
  type IntegrationServiceOptions,
  type SafeTrackerTest,
} from "./integrations/index.ts"
export {
  runConfigDoctor,
  type ConfigDoctorContext,
  type ConfigDoctorInput,
} from "./config-doctor.ts"
export {
  contentHash,
  revisionOfFile,
  revisionOfText,
  revisionsFor,
  writableFilePaths,
  type WritableFilePaths,
} from "./config-files.ts"
export { openPrerequisiteProject, type PrerequisiteLoadOptions } from "./environment-project.ts"
export {
  adaptersOf,
  errorText,
  evaluatePrerequisites,
  PREREQUISITE_PORTS,
  projectRepos,
  requiredSkillCatalog,
  type PrerequisiteCapabilityProbe,
  type PrerequisiteCapabilityStatus,
  type PrerequisiteItem,
  type PrerequisiteOptions,
  type PrerequisitePort,
  type PrerequisiteProject,
  type PrerequisiteStatus,
  type ServerProbe,
  type ToolProbeResult,
} from "./prerequisites.ts"
export {
  PHASE_SKILLS,
  ROLE_SKILLS,
  requiredSkillReasons,
  requiredSkills,
} from "./skill-requirements.ts"
export {
  RepositoriesService,
  type RepositoriesOutcome,
  type RepositoriesPreviewOutcome,
  type RepositoriesScopeError,
  type RepositoriesServiceOptions,
} from "./repositories-service.ts"
export {
  SAFE_REPOSITORY_NAME,
  closestRepos,
  discoverRepositories,
  findProjectDir,
  indexRepositories,
  resolveRepositorySelector,
  safeRepositorySelector,
  type RepositoryIndex,
  type RepositorySelectorError,
  type ResolvedRepository,
} from "./project-context.ts"
export {
  repositoryTargets,
  resolveRepositoryTarget,
  type RepositoryTarget,
} from "./repository-targets.ts"
export { detectLocalMainBranch, type DetectedBranch, type DetectedBranchFrom } from "../config/branch.ts"
