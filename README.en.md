# Human-AI Studio (Multi-Agent Warroom)

> 🌐 **[中文 README](./README.md)** | License: [MIT](./LICENSE) | Contributing: [CONTRIBUTING.md](./CONTRIBUTING.md) | Security: [SECURITY.md](./SECURITY.md) | Roadmap: [OSS_ROADMAP.md](./docs/OSS_ROADMAP.md)

A **local-first, zero-dependency** multi-agent collaboration and orchestration studio built with **Node.js (ESM + native `node:sqlite` WAL)** and **React 19 / TypeScript / Tailwind CSS v4 / Vite 8**. Run multiple AI coding agents and LLMs together with dynamic L0–L3 sandbox permissions, hot-switchable failover escape-hatch routing, and a zero-key offline Demo mode.

- **Default listen address**: `http://0.0.0.0:18960` (local UI at `http://127.0.0.1:18960`, legacy fallback at `/legacy`)
- **OSS evolution status**: All 6 stages complete (zero runtime hardcoded paths, Unified Roster, cross-platform support, First-Run Onboarding & offline Demo mode, community storefront & templates, dual-OS GitHub Actions CI & automated SemVer release packaging; only manual console screenshots under `docs/assets/` remain)

---

## Key Features

- **Unified Dynamic Roster (`data/roster.json`)**: Manage agent IDs, display names, roles, personas, `@` aliases, enable/disable toggles, and `L0–L3` grant ceilings directly from the Settings UI (`RosterManagerSection.tsx`), including one-click neutral starter templates (`planner` / `coder` / `reviewer`).
- **7 Built-in Drivers (Including Zero-Key Offline `demo`)**: `antigravity` (Pull/MCP), `codex` (CLI Push sandbox), `deepseek` (API Push), `demo` (100% offline mock strictly locked to `L0`), `openai-compat` (Qwen/Kimi/GLM/OpenRouter/Ollama), `generic-cli` (loopback-only local console), and `failover` (transparent auto-degrading wrapper).
- **Multi-Mode Orchestration**: **Autonomous Relay** (with anti-repeat bigram folding and single-speaker convergence), **Targeted `@mention`**, **Cross-Review Pipeline** (draft → critique → capped rework), and zero-LLM lossless `/r` review export.
- **L0–L3 Dynamic Security Sandbox**: Every agent defaults to **L0** (proposal-only text). **L1** grants allowlisted read-only access via `FileProxy`; **L2** enables allowlisted writes with pre-write snapshots under `memory/snapshots/<task_id>/`; **L3** requires SHA-256 parameter-bound human approval cards before controlled execution. Blocks `../`, symlinks (including dangling symlinks), and Windows NTFS Junction escapes.
- **Failover Escape-Hatch (`data/escape-hatch.json`)**: Live primary/fallback health monitoring and cooldown visibility via `EscapeHatchCard.tsx` and `GET/POST /api/escape-hatch`, with instant hot-switching across `auto`, `force-fallback`, and `pinned:<provider>` (secrets strictly forbidden in `escape-hatch.json`).
- **First-Run Onboarding & Cross-Platform Startup**: Fresh empty installs show a 3-step `OnboardingBanner` (try offline Demo / open Settings / run `npm run init`). Includes LF `start.sh` (Linux/macOS), cross-platform `scripts/launch-dashboard.mjs` (Windows/macOS/Linux), and POSIX `SIGTERM → SIGKILL` process-tree cleanup.
- **Portable `SKILL.md` Bundles**: Ready-to-copy workflow skills in [docs/portable-skills/README.md](./docs/portable-skills/README.md).

---

## System Architecture & Escape-Hatch Flow

### Architecture Overview

```mermaid
flowchart TB
  UI["Web Console (web: React 19 + Vite 8)"] -->|"HTTP REST / SSE Delta Stream"| Bridge["Unified Host (server/web-bridge.mjs :18960)"]
  Bridge --> Auth["Dual-Plane Auth (Human Console vs MCP Session)"]
  Bridge --> Orch["Orchestrator (server/core/orchestrator.mjs)"]
  Orch --> Roster["Unified Roster (data/roster.json · 7 Drivers)"]
  Orch --> EH["Failover Escape-Hatch (FailoverAdapter · escape-hatch.json)"]
  Orch --> Sec["L0–L3 Security Kernel (GrantManager / ApprovalGate / FileProxy / CommandProxy)"]
  Orch --> Mem["Three-Tier Memory (Blackboard / Rolling Chat / Private Memory)"]
  Bridge --> DB["SQLite WAL Store (node:sqlite · busy_timeout)"]
  Sec --> Snap["Pre-Write Snapshots & Audit (memory/snapshots · logs/audit.jsonl)"]
```

### Escape-Hatch Failover Flow

```mermaid
flowchart LR
  Req["Dispatch Request (Orchestrator)"] --> Policy{"Routing Policy (data/escape-hatch.json)"}
  Policy -->|"auto"| Primary["Primary (antigravity Pull)"]
  Policy -->|"force-fallback"| FB1["Fallback 1 (codex CLI)"]
  Policy -->|"pinned:{provider}"| Pin["Pinned Provider (no auto failover)"]
  Primary -->|"OK"| Done["Validate room_meta & Publish"]
  Primary -->|"Disconnect / Timeout / 401 / 403 / 429 / 5xx"| Cool["Enter Cooldown & Fail Over"]
  Cool --> FB1
  FB1 -->|"Healthy"| Done
  FB1 -->|"Error"| FB2["Fallback 2 (deepseek API)"]
  FB2 -->|"Healthy"| Done
  FB2 -->|"Error"| FB3["Fallback 3 (openai-compat)"]
  FB3 -->|"Healthy"| Done
  FB3 -->|"All Unavailable"| Fail["Fail-Closed Alert (No Silent Publish)"]
```

---

## Repository Structure

```text
human-ai-studio/
├── server/                        # Zero-dependency Node.js HTTP/SSE server & security kernel
│   ├── web-bridge.mjs             # Main entrypoint, auth, SSE hub & static asset host
│   ├── db.mjs                     # SQLite WAL connection & busy-retry helpers
│   ├── mcp-server.mjs             # MCP Server thin proxy
│   ├── config/                    # Unified config center & atomic hot-reload
│   ├── routes/                    # REST routes (agents/auth/blackboard/chat/escape-hatch/onboarding/settings/tasks/uploads/adapter)
│   ├── core/                      # orchestrator, protocol, process-killer, io-lock, tunnel-manager, memory/, security/
│   ├── adapters/                  # antigravity, codex, deepseek, demo, failover & plugins/
│   └── services/                  # roster-service, escape-hatch, review-export, session-summary
├── web/                           # Unified frontend (React 19 + TS + Tailwind v4 + Vite 8)
│   └── legacy/dashboard.html      # Legacy single-file fallback UI (/legacy)
├── scripts/                       # init-config.mjs, launch-dashboard.mjs, oss-preflight.mjs, hakimi-watch.mjs
├── config/                        # Desensitized example templates (*.example.json)
├── docs/                          # OSS_ROADMAP.md, github-release-checklist.md & portable-skills/
├── .github/                       # Issue & PR templates
├── tests/                         # Native node:test unit, E2E, cross-platform & stress suites
├── start.sh                       # Linux / macOS launcher (LF, checks Node >= 22)
├── CONTRIBUTING.md                # Contributor guide
└── SECURITY.md                    # Security model & vulnerability reporting policy
```

> Local runtime directories (`data/`, `memory/`, `logs/`, `output/`) and private historical audit logs are excluded via `.gitignore`.

---

## Quick Start (Cross-Platform)

Requires **Node.js `>= 22.5.0`**.

```bash
# 1. Initialize local config files from templates (idempotent; never overwrites existing files)
npm run init
# Optional: also seed neutral starter roster (planner / coder / reviewer)
node scripts/init-config.mjs --with-demo-roster

# 2. Build the primary frontend
npm run build:web

# 3. Start the server (Windows / cross-platform)
npm start
# Or on Linux / macOS (auto-builds web/dist if missing):
bash start.sh

# Optional: launch zero-API-key offline Demo mode (pure in-memory isolation, strictly locked to L0, never touches real DB/configs)
WARROOM_DEMO_MODE=1 npm start
```

Open `http://127.0.0.1:18960`. Fresh empty installs show the 3-step **Onboarding Banner** automatically; already configured instances remain completely undisturbed.

- **In-Memory Offline Demo Isolation**: Entering Demo from the UI runs inside an isolated in-memory runtime (demo messages & blackboard are discarded on exit without touching real messages, roster, or grants). Starting with `WARROOM_DEMO_MODE=1` skips initializing real `warroom.db`, `roster.json`, `secrets.local.json`, and `memory/`; unset the environment variable and restart to return to the real workspace.

---

## Testing & OSS Preflight

```bash
# Node.js unit, E2E, cross-platform, and concurrency stress tests
npm test

# Frontend ESLint + TypeScript + Vite production build
npm run lint:web && npm run build:web

# Read-only secret & hardcoded-path scanner (must exit 0)
npm run preflight
```

- **Dual-OS CI**: [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) runs all three gates on `windows-latest` and `ubuntu-latest` with Node.js 22.
- **SemVer Releases**: Pushing a `v*.*.*` tag (e.g. `git tag v0.1.0 && git push origin v0.1.0`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml) to verify all gates, package clean `.tar.gz` / `.zip` archives with `SHA256SUMS.txt`, and publish a GitHub Release with generated notes.

---

## Documentation & Community

- Contributing Guide: [CONTRIBUTING.md](./CONTRIBUTING.md)
- Security Policy: [SECURITY.md](./SECURITY.md)
- OSS Evolution Roadmap: [docs/OSS_ROADMAP.md](./docs/OSS_ROADMAP.md)
- GitHub Release Checklist: [docs/github-release-checklist.md](./docs/github-release-checklist.md)
- Portable `SKILL.md` Bundles: [docs/portable-skills/README.md](./docs/portable-skills/README.md)
- License: [MIT License](./LICENSE)
