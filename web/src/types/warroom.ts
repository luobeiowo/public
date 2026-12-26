export interface RealAgent {
  id: string
  display_name: string
  emoji: string
  avatar_url?: string | null
  role: string
  last_seen_at: string
}

export type MemberAvailabilityStatus = 'online' | 'unverified' | 'offline'

export interface AdapterRosterItem {
  agentId: string
  displayName: string
  mode: string
  adapterType?: string
  isCustom?: boolean
  autoJoinAutonomous?: boolean
  autoReadInWorkMode?: boolean
  modelId: string
  registered?: boolean
  configured?: boolean
  availabilityStatus?: MemberAvailabilityStatus
  online: boolean
  unavailableReason?: string | null
  statusHint?: string | null
  level: string
  locked?: boolean
  osIsolationLocked?: boolean
  supportsFileProxy: boolean
  capabilities?: {
    nativeExec: boolean
    fileProxy: boolean
    maxGrantLevel: string
    defaultExecutionMode: 'native' | 'file_proxy'
  }
}

export interface RealMessage {
  id: number
  seq_id: number
  topic: string
  sender: string
  content: string
  mentions: string[]
  reply_to: number | null
  model_id: string | null
  created_at: string
}

export interface TaskArtifact {
  name: string
  relativePath: string
  size: number
  updatedAt: string
}

export interface TaskItem {
  id: number
  pipeline_template?: string
  title: string
  description: string
  status: string
  priority?: string
  assignee: string | null
  reviewer?: string | null
  result_summary: string | null
  review_comment?: string | null
  artifacts?: TaskArtifact[]
}

export interface UploadItem {
  id: string
  original_name: string
  relative_path: string
  mime_type: string
  size_bytes: number
  task_id: number | null
  uploaded_by: string
  created_at: string
  revoked_at: string | null
  content_kind?: string
  extract_note?: string
}

export interface GrantItem {
  grant_id: string
  agent_id: string
  task_id: string
  task_bound?: boolean
  level: string
  execution_mode?: 'native' | 'file_proxy'
  allowed_paths: string[]
  expires_at: string
}

export interface ApprovalCard {
  approval_id?: string
  id?: string
  agent_id?: string
  action?: string
  action_type?: string
  command?: string
  args?: string[]
  target_path?: string
  action_digest?: string
  reason?: string
  status?: string
  created_at?: string
}

export interface UnverifiedOutputItem {
  id: string
  agent_id: string
  error_code: string
  errors: string[]
  raw_preview: string
  created_at: string
}

export interface ChannelFaultItem {
  id: string
  task_id?: string
  agent_id: string
  error_code: string
  error: string
  state?: string
  mode?: string
  topic?: string
  retry_prompt?: string
  created_at: string
}

export interface BlackboardSnapshot {
  version: number
  updated_at?: string
  goal: string
  confirmed_constraints: Array<string | { id?: string; text: string }>
  pending_proposals: Array<{ id: string; agent_id?: string; text?: string; summary?: string }>
  open_risks: Array<string | { id?: string; text: string; status?: string }>
  conflict_queue: Array<{ id: string; agent_id?: string; summary?: string; reason?: string }>
  pinned_cards: Array<{ id: string; text: string; source_message_id?: number | null; created_at?: string }>
}

export interface WarroomState {
  ok: boolean
  agents: RealAgent[]
  agentDirectory?: RealAgent[]
  messages: RealMessage[]
  tasks: TaskItem[]
  uploads?: UploadItem[]
  inflight: Array<{
    id: string
    target: string
    status: string
    startedAt: number
  }>
  settings?: PublicSettings
  roster?: RosterMember[]
  escapeHatch?: EscapeHatchState
  onboarding?: OnboardingState
  runtime?: {
    service: string
    version: string
    mode: 'desktop' | 'web'
    port: number
    bootId: string
    contextId?: string
    contextMode?: 'real' | 'demo'
    forcedDemo?: boolean
    degradedReadOnly?: boolean
  }
  kernel?: {
    blackboard?: BlackboardSnapshot
    chatHistory?: {
      unverified_outputs?: UnverifiedOutputItem[]
      channel_faults?: ChannelFaultItem[]
    }
    circuitBreaker?: {
      emergencyStopped: boolean
      emergencyReason: string
      budgetId?: string
      limits?: { maxCallsPerTask: number; maxTotalTokens: number; maxBudgetUsd: number }
      task?: {
        calls: number
        totalTokens: number
        costUsd: number
        unpricedCalls?: number
      }
    }
    grants?: GrantItem[]
    approvals?: ApprovalCard[]
    adapterRoster?: AdapterRosterItem[]
    workspaceRoot?: string
    warroomRoot?: string
    workspaceDirs?: string[]
    convergenceNotice?: {
      topic?: string
      reason: string
      message: string
    } | null
    lastEmergencyStop?: {
      at: string
      reason?: string
    } | null
  }
}

export interface AgentProfileItem {
  displayName: string
  emoji: string
  avatarUrl?: string
  role: string
  persona: string
}

export interface RoomProfileItem {
  displayName: string
  emoji: string
  avatarUrl?: string
}

export interface CustomAgentConfig {
  id: string
  type: 'openai-compat' | 'generic-cli'
  displayName: string
  emoji: string
  avatarUrl?: string
  role: string
  persona: string
  aliases: string[]
  enabled: boolean
  autoJoinAutonomous: boolean
  maxGrantLevel?: 'L0' | 'L1' | 'L2' | 'L3'
  autoReadInWorkMode?: boolean
  baseUrl?: string
  model?: string
  requireApiKey?: boolean
  hasApiKey?: boolean
  command?: string
  argsTemplate?: string[]
  timeoutMs?: number
}

export interface PublicSettings {
  dafeiyu?: { fastEnabled: boolean; model: string }
  gemini?: { fastEnabled: boolean; model: string; searchGrounding: boolean }
  codex?: { fastEnabled: boolean; model: string; baseUrl: string; cliModel: string }
  hakimi?: { fastEnabled: boolean; model: string }
  proxyUrl?: string
  agentProfiles?: Record<string, AgentProfileItem>
  defaultAgentProfiles?: Record<string, AgentProfileItem>
  roomProfiles?: Record<string, RoomProfileItem>
  defaultRoomProfiles?: Record<string, RoomProfileItem>
  customAgents?: CustomAgentConfig[]
  workspaceRoot?: string
  warroomRoot?: string
}

export type RosterDriver =
  | 'antigravity'
  | 'codex'
  | 'deepseek'
  | 'demo'
  | 'openai-compat'
  | 'generic-cli'
  | 'failover'

export type GrantLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface RosterFailoverConfig {
  primary: string
  fallbackOrder: string[]
}

export interface RosterMember {
  id: string
  displayName: string
  emoji: string
  role: string
  persona: string
  aliases: string[]
  driver: RosterDriver
  model: string
  baseUrl?: string
  command?: string
  args?: string[]
  maxGrantLevel: GrantLevel
  enabled: boolean
  autoJoinAutonomous: boolean
  autoReadInWorkMode?: boolean
  avatarUrl?: string
  failover?: RosterFailoverConfig
  hasApiKey?: boolean
}

export type EscapeHatchMode = 'auto' | 'force-fallback' | 'pinned'

export interface EscapeHatchConfig {
  mode: EscapeHatchMode
  pinnedProvider: string
  fallbackOrder: string[]
  cooldownMs: number
  updatedAt: string | null
}

export interface EscapeHatchProviderHealth {
  type: string
  ok: boolean
  agentId?: string
  mode?: string
  model?: string
  binaryPath?: string
  onlineSessions?: number
  error?: string
  errorCode?: string
}

export interface EscapeHatchState {
  mode: EscapeHatchMode
  pinnedProvider: string | null
  fallbackOrder: string[]
  cooldownMs: number
  activeProvider: string | null
  fallbackActive: boolean
  inCooldown: boolean
  cooldownRemainingMs: number
  lastPrimaryError: string | null
  availableProviders: string[]
  updatedAt: string | null
}

export interface EscapeHatchHealth {
  ok: boolean
  agentId: string
  mode: string
  routingMode: EscapeHatchMode
  pinnedProvider: string | null
  activeProvider: string | null
  fallbackActive: boolean
  inCooldown: boolean
  cooldownRemainingMs: number
  lastPrimaryError: string | null
  onlineSessions: number
  primary: EscapeHatchProviderHealth
  fallbacks: EscapeHatchProviderHealth[]
}

export interface EscapeHatchApiResponse {
  ok: boolean
  config: EscapeHatchConfig
  status: EscapeHatchState
  health: EscapeHatchHealth | null
}

export interface OnboardingMissingMember {
  id: string
  displayName: string
  driver: string
  reason: string
  hint: string
}

export interface OnboardingState {
  needsSetup: boolean
  hasSecretsFile: boolean
  hasAnyApiKey: boolean
  hasRoster: boolean
  demoMode: boolean
  forcedDemo?: boolean
  statusMode?: 'ready' | 'needs_setup' | 'config_issue'
  hasUsableMember?: boolean
  usableMemberIds?: string[]
  configIssue?: boolean
  missingConfigMembers?: OnboardingMissingMember[]
}
