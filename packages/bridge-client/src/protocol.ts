// SPDX-License-Identifier: MIT
// Wire contract with rung-bridge. Mirror: bridge/src/Rung.Bridge.Core/{Model,Protocol}.

export const PROTOCOL_VERSION = 1;

export const ErrorCodes = {
  TLS_UNSUPPORTED: "TLS_UNSUPPORTED",
  AUTHENTICATION_REQUIRED: "AUTHENTICATION_REQUIRED",
  AUTHENTICATION_FAILED: "AUTHENTICATION_FAILED",
  CERTIFICATE_UNTRUSTED: "CERTIFICATE_UNTRUSTED",
  SYMBOL_NOT_FOUND: "SYMBOL_NOT_FOUND",
  SYMBOL_AMBIGUOUS: "SYMBOL_AMBIGUOUS",
  RESOURCE_LIMIT: "RESOURCE_LIMIT",
  WRITES_DISABLED: "WRITES_DISABLED",
  STALE_PREPARATION: "STALE_PREPARATION",
  TARGET_REFUSED: "TARGET_REFUSED",
  TIA_NOT_RUNNING: "TIA_NOT_RUNNING",
  AMBIGUOUS_PORTAL: "AMBIGUOUS_PORTAL",
  NO_PROJECT: "NO_PROJECT",
  MULTIUSER_UNSUPPORTED: "MULTIUSER_UNSUPPORTED",
  ACCESS_DENIED: "ACCESS_DENIED",
  NOT_FOUND: "NOT_FOUND",
  READ_ONLY: "READ_ONLY",
  PLC_READ_ONLY: "PLC_READ_ONLY",
  DOWNLOAD_DISABLED: "DOWNLOAD_DISABLED",
  INCONSISTENT: "INCONSISTENT",
  BUSY: "BUSY",
  EXPORT_FAILED: "EXPORT_FAILED",
  IMPORT_FAILED: "IMPORT_FAILED",
  PORTAL_DISPOSED: "PORTAL_DISPOSED",
  BAD_REQUEST: "BAD_REQUEST",
  INTERNAL: "INTERNAL",
  STALE_REVISION: "STALE_REVISION",
  STALE_SNAPSHOT: "STALE_SNAPSHOT",
  DIALOG_REQUIRED: "DIALOG_REQUIRED",
  UNSUPPORTED_CAPABILITY: "UNSUPPORTED_CAPABILITY",
  UNSUPPORTED_OBJECT: "UNSUPPORTED_OBJECT",
  OUTCOME_UNKNOWN: "OUTCOME_UNKNOWN",
  NAME_TAKEN: "NAME_TAKEN",
  ONLINE_FAILED: "ONLINE_FAILED",
  NO_TARGET: "NO_TARGET",
  PROJECT_UNSAVED: "PROJECT_UNSAVED",
  PROJECT_BUSY: "PROJECT_BUSY",
  PROJECT_IN_USE: "PROJECT_IN_USE",
  PASSWORD_REQUIRED: "PASSWORD_REQUIRED",
  TLS_UNTRUSTED: "TLS_UNTRUSTED",
  PATH_TOO_LONG: "PATH_TOO_LONG",
  // client-side only
  BRIDGE_EXITED: "BRIDGE_EXITED",
  TIMEOUT: "TIMEOUT",
  PROTOCOL_MISMATCH: "PROTOCOL_MISMATCH",
} as const;

export type LiveTransport = "s7commplus" | "webapi";
export interface LiveScope { device: string; address: string; transport: LiveTransport; epoch: number }
export interface OnlineConnectRequest { device: string; address: string; certificateSha256: string; user?: string; password?: string }
export interface OnlineWriterConfiguration { workspace: string; configRevision: string; device: string; address: string; certificateSha256: string; allowWrites: boolean }
export interface OnlinePreparedWrite { operationId: string; preview: string; expiresAt: number }
export interface OnlineWriteResult { outcome: "acknowledged" | "rejected" | "unknown"; errorCode?: string | null; observation?: OnlineReadResult | OnlineStateResult }
export interface OnlineIdentity { cpu: string; firmware: string; serial: string; plcName: string }
export interface OnlineConnectResult { sessionId: string; scope: LiveScope; identity: OnlineIdentity; capabilities: string[] }
export interface OnlineSymbol { name: string; datatype: number; readable: boolean; arrayElementCount: number; absoluteAddress?: string | null; writable?: boolean }
export interface OnlineReadItem {
  name: string; value?: unknown; type?: string; display?: string; observedAt?: number;
  error?: string; errorCode?: string;
}
export interface OnlineReadResult { at: number; scope: LiveScope; items: OnlineReadItem[]; connectionState?: "connected" | "stale" | "reconnecting" | "disconnected"; errorCode?: string }
export interface OnlineNativeCapture {
  scope: LiveScope; coherence: "subscription-sample";
  capture: {
    bodies: { compilationUnit: string; text: string }[];
    scalars: { name: string; bitOffset: number; bits: number; type: string }[];
    /** Local constants the code uses, with the value the PLC compiled (absent from older hosts). */
    constants?: { name: string; type: string; value: string }[];
    /** User FCs the code calls, directly or through other FCs, as the PLC holds them (absent from older hosts). */
    functions?: { name: string; bodies: { compilationUnit: string; text: string }[]; constants: { name: string; type: string; value: string }[] }[];
    route: { instance: string; database: number; functionBlock: number; sac: number; compilationUnit: string; element: string };
    codeSignature: string;
    samples: { observedAt: number; sequence: number; state: { before: Record<string, number | boolean>; after: Record<string, number | boolean> } }[];
  };
}
export interface OnlineStateResult { at: number; scope: LiveScope; identity: OnlineIdentity; state: { mode: string; cycleMs?: number | null; memory?: { name: string; totalBytes: number; usedBytes: number }[] | null; unavailable?: string[] | null } }
export interface OnlineAlarm { id: string; sourceRelationId: number; sourceAlarmId: number; domain: number; messageType: number; rawStates: number;
  sequence: number; active: boolean; cpuTimestamp?: string | null; receivedAt: number; requestedLcid: number; textLcid?: number | null; text: string }
export interface OnlineAlarmResult { at: number; scope: LiveScope; lcid: number; alarms: OnlineAlarm[];
  connectionState?: "connected" | "reconnecting" | "disconnected"; errorCode?: string | null }
export interface WatchTableRow { key: string; name?: string | null; address?: string | null; displayFormat?: string | null; modifyValue?: string | null; comments: Record<string, string> }
export interface WatchTableDefinition { name: string; engineeringVersion?: string | null; rows: WatchTableRow[] }
export interface LiveFrame {
  at: number; values: Record<string, unknown>; errors: Record<string, string>; scope: LiveScope;
  observedAt: Record<string, number>; state: "connecting" | "live" | "stale" | "disconnected";
  types?: Record<string, string>; display?: Record<string, string>;
}
/** Reserved contracts; only capability-advertised methods can be invoked. */
export interface OnlineMethods {
  "online.capture": { params: { sessionId: string; block: string; instance: string; scope: LiveScope }; result: OnlineNativeCapture };
  "online.watchTable": { params: { xml: string }; result: WatchTableDefinition };
  "online.connect": { params: OnlineConnectRequest; result: OnlineConnectResult };
  "online.browse": { params: { sessionId: string; filter?: string; offset?: number; limit?: number }; result: { scope: LiveScope; symbols: OnlineSymbol[]; total: number } };
  "online.read": { params: { sessionId: string; names: string[] }; result: OnlineReadResult };
  "online.subscribe": { params: { sessionId: string; names: string[]; cycleMs: number }; result: { subscriptionId: string; snapshot: OnlineReadResult } };
  "online.unsubscribe": { params: { subscriptionId: string }; result: { unsubscribed: boolean } };
  "online.state": { params: { sessionId: string }; result: OnlineStateResult };
  "online.alarms": { params: { sessionId: string; lcid: number; subscribe?: boolean }; result: OnlineAlarmResult | { subscriptionId: string; snapshot: OnlineAlarmResult } };
  "online.prepare": { params: { sessionId: string; action: "modify" | "run" | "stop"; name?: string; literal?: string }; result: OnlinePreparedWrite };
  "online.commit": { params: { sessionId: string; operationId: string; preview: string; confirmed: boolean }; result: OnlineWriteResult };
  "online.disconnect": { params: { sessionId: string }; result: { disconnected: boolean } };
}
export type OnlineEvent =
  | { event: "online.values"; params: OnlineReadResult & { sessionId: string; subscriptionId: string } }
  | { event: "online.state"; params: OnlineStateResult & { sessionId: string } }
  | { event: "online.alarms"; params: OnlineAlarmResult & { sessionId: string; subscriptionId: string } };

export const WarningCodes = {
  UNSUPPORTED_UNIT: "UNSUPPORTED_UNIT",
  INCONSISTENT: "INCONSISTENT",
  SD_FALLBACK: "SD_FALLBACK",
  START_VALUES_XML_FALLBACK: "START_VALUES_XML_FALLBACK",
  START_VALUES_UNCHECKED: "START_VALUES_UNCHECKED",
  /** a tag table stays .tags.xml: the text form would lose something it holds */
  TAGS_XML_FALLBACK: "TAGS_XML_FALLBACK",
  /** TIA asked for a know-how password during an import (project has protected blocks); rung cancelled it. */
  PASSWORD_PROMPT_CANCELLED: "PASSWORD_PROMPT_CANCELLED",
  /** the import is in TIA, but saving the project failed */
  SAVE_FAILED: "SAVE_FAILED",
  /** the import is in TIA, not saved: the person's TIA Portal had unsaved changes of its own */
  SAVE_HELD: "SAVE_HELD",
} as const;

export class BridgeError extends Error {
  override name = "BridgeError";
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface ScratchInput {
  address: string;
  form: string;
  primary: string;
  files: { name: string; content: string }[];
}

export interface ScratchCompileResult {
  messages: CompileMessage[];
  startValues: { address: string; member: string; before?: string; after?: string; typeChanged?: boolean }[];
  unchecked: CompileMessage[];
}

export interface HelloResult {
  protocol: number;
  tiaVersion: string;
  bridgeVersion: string;
  capabilities: string[];
}

export interface ProjectInfo {
  name: string;
  path: string;
  tiaVersion: string;
  devices: string[];
  isLocalSession: boolean;
  units?: string[];
}

export interface ObjectEntry {
  address: string;
  kind: string;
  language?: string;
  blockType?: string;
  number?: number;
  namespace?: string;
  unit?: string;
  knowHowProtected: boolean;
  isFailsafe: boolean;
  isSystem: boolean;
  isConsistent?: boolean;
  /** "LGF_FloatingAverage 3.0.2" for an instance of a library type: read-only, TIA Portal's library owns it */
  libraryType?: string;
  /** "fp:..." strong revision, "dt:..." weak, "none" = always verify by hash. */
  fingerprint: string;
  /** The modification dates and consistency the fingerprint belongs to, and when the bridge read it. */
  revisionKey?: string;
  revisionAt?: string;
  warnings?: string[];
}

/** An object's revision from an earlier listing: objects.list reads only those whose dates changed since. */
export interface KnownRevision {
  key: string;
  fingerprint: string;
  at: string;
  libraryType?: string;
}

export interface ExportFile {
  path: string;
  role: string;
  sha256: string;
  /** The text, when files cross the connection (a bridge on another machine); `path` is then the file name. */
  content?: string;
}

export interface ExportResult {
  address: string;
  form: string;
  files: ExportFile[];
  warnings: string[];
  fingerprint: string;
  bundleHash: string;
  /** An import's answer: what TIA Portal's compile of the imported object said (absent from bridges that do not tell). */
  compile?: CompileMessage[];
  /** What a warning means for this object, in words (why it is kept as SimaticML XML). */
  notes?: string[];
  /** Import warnings that apply even if the workspace skips its follow-up compile. */
  startValueWarnings?: string[];
  startValueChanges?: string[];
  /** An import's answer: what TIA Portal reset on a source import that the bridge could not check or put back. */
  sourceWarnings?: string[];
}

export interface XRefEntry {
  source: string;
  sourceName: string;
  target?: string;
  targetName: string;
  targetType: string;
  targetAddress?: string;
  access: string;
  referenceType: string;
  location?: string;
}

export interface DescribeNode {
  type: string;
  name?: string;
  attributes: Record<string, string>;
  attributeInfo?: Record<string, { access: string; type?: string }>;
  children: Record<string, DescribeNode[]>;
  truncated?: boolean;
}

export interface CompileMessage {
  address?: string;
  severity: "error" | "warning" | "info";
  path?: string;
  description: string;
  line?: number;
  column?: number;
  /** line counted from the line after BEGIN, as TIA reports it */
  bodyLine?: number;
  /** "body" or "interface" */
  section?: string;
}

/** Where to connect; names as TIA shows them in "Extended download" (docs/downloads.md). */
export interface ConnectionTarget {
  address?: string;
  mode: string;
  pcInterface: string;
  pcInterfaceNumber?: number;
  targetInterface?: string;
}

/** The one PG/PC interface to search for reachable devices: TIA Portal's search sends to the network on it. */
export interface ConnectionScan {
  name: string;
  number?: number;
}

export interface OnlineStatus {
  device: string;
  state: "Offline" | "Connecting" | "Online" | "Incompatible" | "NotReachable" | "Protected" | "Disconnecting" | string;
}

/** The project against the PLC, like TIA's online/offline comparison. */
export interface CompareOutcome {
  device: string;
  /** Openness state of the root, e.g. FolderContentsIdentical */
  state: string;
  /** objects that are the same in the project and on the PLC */
  identical: number;
  items: CompareItem[];
}

export interface CompareItem {
  /** TIA's tree path, e.g. "Program blocks/Drives/FB_Pump" */
  path: string;
  name: string;
  state: "Different" | "OnlyInProject" | "OnlyOnPlc" | string;
  detail?: string | null;
  /** workspace address when rung mirrors the object */
  address?: string | null;
}

export interface AccessibleDevice {
  name: string;
  address: string;
  deviceSeries: string;
  macAddress: string;
}

/** For a PLC that asks before going online: its access protection password, or a user of its user management. */
export interface OnlineCredentials {
  user?: string;
  password?: string;
  /** Trust the certificate TIA Portal shows for this connection, for this request only. */
  trustCertificate?: boolean;
}

export interface ConnectionOptions {
  device: string;
  configured: boolean;
  /** addresses the project gives the CPU's interfaces, e.g. { interface: "PROFINET interface_1", address: "192.168.0.1" } */
  plcAddresses: { interface: string; address: string; subnet?: string }[];
  modes: { name: string; pcInterfaces: { name: string; number: number; targetInterfaces: string[]; subnets: string[]; accessible?: AccessibleDevice[]; /** why the scan of this interface failed (cable, driver) */ scanError?: string }[] }[];
}

export interface DownloadRequest {
  device: string;
  hardware?: boolean;
  software?: boolean;
  onlyChanges?: boolean;
  allow?: string[];
  startAfter?: boolean;
  target: ConnectionTarget;
  password?: string;
}

export interface DownloadDecision {
  phase: "pre" | "post";
  kind: string;
  name: string;
  message?: string;
  choice: string;
  allowed: boolean;
  blocks: boolean;
}

export interface DownloadOutcome {
  device: string;
  state: "Success" | "Information" | "Warning" | "Error" | "Cancelled" | string;
  errors: number;
  warnings: number;
  messages: string[];
  decisions: DownloadDecision[];
  needsAllow: string[];
}

/** TIA Portal's "Upload device as new station". */
export interface UploadRequest {
  /** The PLC's IP address. */
  address: string;
  mode?: string;
  /** Default: the only PG/PC interface of the mode. */
  pcInterface?: string;
  pcInterfaceNumber?: number;
  /** Trust the certificate the PLC shows for this upload (--trust-certificate). */
  trustCertificate?: boolean;
  password?: string;
}

/** A project archive TIA Portal wrote (Project → Retrieve opens it). */
export interface ArchiveOutcome {
  path: string;
  bytes: number;
  /** The project had changes and was saved first (TIA Portal archives only a saved project). */
  savedFirst: boolean;
  removed: string[];
}

export interface UploadOutcome {
  state: "Success" | "Information" | "Warning" | "Error" | string;
  station?: string;
  /** PLCs of the new station (plc/<name>/ after a pull). */
  plcs: string[];
  messages: string[];
  /** The station was uploaded but the project could not be saved. */
  saveError?: string;
  /** With saveError: the station was taken out of the project again, which is as it was before. */
  stationRemoved?: boolean;
}

export interface BridgeEvent {
  event: string;
  params: unknown;
}
/** Ownership of the existing TIA Portal; inspection never opens one. */
export type SessionState = { projectPath: string; open: false; keeperPid?: number } | OpenSessionState;

export interface OpenSessionState {
  open?: true;
  projectPath: string;
  tiaPid: number;
  mode: "headless" | "ui";
  heldBy: "keeper" | "self" | "other";
  keeperPid?: number;
  attachedSessions: number;
}
