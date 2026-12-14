/** The public registry API (spec §3-§5, §7): layout types and decoders, sources, configuration and resolution. */
export { decodePackageIndex, decodeRegistryInfo, packageIndexPath, REGISTRY_LIMITS } from './registry-layout.js';
export type { PackageIndex, RegistryDependency, RegistryInfo, RegistryRelease } from './registry-layout.js';
export { openRegistry, parseRegistryBase, registryBudget, registryLocation } from './registry-source.js';
export type { Registry, RegistryBase, RegistryBudget } from './registry-source.js';
export { DEFAULT_REGISTRIES, registryChooser, registryFor, userConfigDir } from './registry-config.js';
export type { RegistryChoice, RegistryLevel, RegistryOptions } from './registry-config.js';
export { createDestinationPolicy, DestinationRefusedError } from './destination-policy.js';
export type { Address, DestinationOptions, DestinationPolicy, Pinned, Resolver } from './destination-policy.js';
export {
  CollectionConflictError,
  registryWithdrawals,
  resolveFromRegistries,
  restoreWithdrawals,
  unpublishedPins,
} from './registry-resolve.js';
export type {
  Acquirer,
  CandidateRelease,
  RegistryResolution,
  RegistryResolveRequest,
  RestoreWithdrawals,
} from './registry-resolve.js';
export {
  collectionIndexPath,
  decodeCollectionIndex,
  selectCollection,
  workspaceFiles,
  workspaceRevision,
} from './registry-collections.js';
export type {
  CollectionIndex,
  KitRelease,
  RegistryKind,
  WorkspaceFile,
  WorkspaceRelease,
} from './registry-collections.js';
export { adoptionId, applyAdoption, OPEN_ATTRIBUTES, planAdoption } from './adoption.js';
export type { AdoptionPlan } from './adoption.js';
