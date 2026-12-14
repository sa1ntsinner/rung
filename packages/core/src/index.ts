// SPDX-License-Identifier: BUSL-1.1
export const RUNG_FORMAT_VERSION = 1 as const;
export type { LivePlcConfig, LiveWebApiConfig } from "./config.js";

export { AddressError, escapeSegment, unescapeSegment, leafSegment, splitLeaf } from "./escape.js";
export {
  type Address,
  type ObjectKind,
  type TextForm,
  KIND_DIR,
  FORMS_BY_KIND,
  formatAddress,
  parseAddress,
  addressToPath,
  addressToStem,
  pathToAddress,
  ignoredSourceReason,
  findCaseCollisions,
  shellPath,
} from "./address.js";
export { WorkspaceError, type WorkspaceErrorCode } from "./errors.js";
export { plcReadOnly, assertPlcWritable } from "./plcReadOnly.js";
export { loopbackUrl } from "./agentModes.js";
export { AGENT_MODES, AGENT_ACTIONS, DEFAULT_AGENT_ACTIONS, agentModesPath, workspaceModeKey, readAgentModes, formatAgentModes, activeAgentEntry, effectiveAgentMode, workspaceAgentModes, type AgentMode, type AgentAction, type AgentModeEntry, type AgentModeStore, type EffectiveAgentMode } from "./agentModes.js";
export { sha256, normalizeText, sourceWithBom, writeFileAtomic, replaceGuarded, type GuardOptions, type GuardResult } from "./atomic.js";
export { decodeSclSource, readSourceText } from "./sclEncoding.js";
export { StateStore, type ObjectState, type ObjectStatus, type StateFile, type Binding, type PendingLoss } from "./state.js";
export { BlobStore, Journal, publishBundle, recoverJournal, bundleHash, pathKey, writeRecoveryNote, type PublishIntent, type PublishTarget, type RecoveryReport } from "./bundle.js";
export { type RungConfig, type EngineeringVersion, ENGINEERING_VERSIONS, CONFIG_FILE, defaultConfig, parseConfig, formatConfig, loadConfig, saveConfig } from "./config.js";
export { WRITES_FILE, OTHER_WRITES_PATH, writeAccess, readWrites, writesGranted, grantWrites, revokeWrites, type WritesGrant } from "./writes.js";
export { preflight, isContained, sweepTempFiles, MAX_ABSOLUTE_PATH, type PlannedPath, type PreflightResult } from "./layout.js";
export { toYaml } from "./yaml.js";
export * from "./check.js";
export { blockNumberKind, declaredBlockNumber, type BlockNumberKind, type DeclaredNumber } from "./blockNumber.js";
export { splitNetworks, networkKey, blankIds, renumberIds, type NetworkForm, type NetworkSplit } from "./networks.js";
