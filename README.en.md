# Human-AI Studio (Multi-Agent Warroom)

> 🌐 **[中文 README](./README.md)** | License: [MIT](./LICENSE) | Release Checklist: [docs/github-release-checklist.md](./docs/github-release-checklist.md)

A **local-first, zero-dependency** multi-agent collaboration warroom built with **Node.js (ESM + native `node:sqlite` WAL)** and **React 19 / TypeScript / Tailwind CSS v4 / Vite 8**. It lets multiple AI coding agents and LLMs (Antigravity/MCP Pull, Codex CLI Push, DeepSeek API Push, and OpenAI-compatible plugins) debate, cross-review, read/write workspace files under strict dynamic permissions, and survive provider outages via a hot-switchable failover escape hatch.

---

## Key Highlights

- **Local-First Multi-Agent Orchestration**:
  - Three collaboration modes: **Autonomous Relay** (with anti-repeat bigram folding & single-speaker early convergence), **Targeted `@mention`**, and **Cross-Review Pipeline** (draft → critique → capped rework).
  - **Lossless `/r` Review Export**: Pure Node.js, zero-LLM export of incremental channel messages + open SQLite tasks to `output/review_inbox.md` with transition context windows and automatic receipt filtering.
- **L0–L3 Dynamic Security Sandbox**:
  - Every agent starts strictly locked at **L0** (proposal-only text).
  - **L1** grants allowlisted read-only access via `FileProxy` (30-min default TTL for pipeline handoffs).
  - **L2** enables allowlisted writes with pre-write snapshots and rollback under `memory/snapshots/<task_id>/`.
  - **L3** requires SHA-256 parameter-bound human approval cards (`approval-gate`) before controlled execution.
  - Strict separation between human control plane and MCP/agent session tokens, redline path blocking, symlink/NTFS Junction rejection, and distinct `GRANT_EXPIRED` vs `GRANT_REVOKED` error codes.
- **Failover Escape-Hatch (`data/escape-hatch.json`)**:
  - Wraps the primary Pull/MCP orchestrator in `FailoverAdapter` with automatic degradation on disconnect, timeout, 401/403/429, or 5xx errors across fallback order (`codex → deepseek → openai-compat`).
  - Hot-switch anytime via `GET/POST /api/escape-hatch` or by editing `data/escape-hatch.json` (`auto` | `force-fallback` | `pinned:<provider>`). Secrets are strictly forbidden in `escape-hatch.json`.
- **Zero-Dependency Backend & Three-Tier Memory**:
  - Native `node:http` + SSE delta streams + `node:sqlite` WAL (`busy_timeout=10000` + retry helpers).
  - Shared atomic file I/O (`server/core/io-lock.mjs`) with Windows `EPERM/EBUSY/EACCES` retry and per-file write queues.
  - Layered memory: **Shared Blackboard** (optimistic locking), **Rolling Chat History**, and **Per-Agent Private Memory** (strict cross-agent denial).
- **Portable Cross-Tool `SKILL.md` Bundles**:
  - Ready-to-copy workflow skills in [docs/portable-skills/README.md](./docs/portable-skills/README.md) for Codex CLI, Cursor, Claude Code, Gemini, and Antigravity.

---

## Architecture Overview

```text
server/
  web-bridge.mjs              # Unified HTTP/SSE host & static asset server (:18960)
  db.mjs                      # SQLite WAL schema & busy-retry helpers
  adapters/                   # Antigravity (Pull), Codex (Push), DeepSeek (Push), FailoverAdapter, plugins/
  core/
    orchestrator.mjs          # Autonomous relay, anti-repeat convergence, cross-review, FileProxy hops
    io-lock.mjs               # Atomic writes + Windows rename retry + per-file mutex queue
    memory/                   # Blackboard, chat-history, private-memory
    security/                 # grant-manager, approval-gate, file-proxy, command-proxy
  routes/                     # Modular REST handlers (chat, auth, tasks, blackboard, settings, agents, uploads, escape-hatch)
  services/                   # review-export, escape-hatch, session-summary
web-next/                     # Primary frontend (React 19 + TS + Tailwind v4 + Vite 8)
web/                          # Legacy single-file fallback console (/legacy)
scripts/                      # Launchers, watcher, and oss-preflight.mjs security scanner
config/                       # Desensitized example templates (*.example.json)
docs/portable-skills/         # Portable SKILL.md bundles
tests/                        # Native node:test unit, E2E, and concurrency stress suites
```

---

## Quick Start

1. **Copy example configs** (keep real keys exclusively in `data/secrets.local.json`, which is gitignored):
   ```powershell
   New-Item -ItemType Directory -Force -Path data | Out-Null
   Copy-Item config\secrets.example.json data\secrets.local.json
   Copy-Item config\escape-hatch.example.json data\escape-hatch.json
   ```
   Fill in your API keys inside `data/secrets.local.json`. Never commit `data/`.

2. **Build the primary frontend** (`web-next/`):
   ```powershell
   cd web-next
   npm install
   npm run build
   ```

3. **Start the unified server**:
   ```powershell
   cd ..
   node server/web-bridge.mjs
   ```
   Open `http://127.0.0.1:18960` (legacy UI fallback at `/legacy`).

4. **Check or hot-switch the Escape-Hatch** (no restart required):
   ```powershell
   Invoke-RestMethod http://127.0.0.1:18960/api/escape-hatch
   Invoke-RestMethod -Method Post http://127.0.0.1:18960/api/escape-hatch `
     -ContentType "application/json" -Body '{"mode":"force-fallback"}'
   ```

---

## Testing & OSS Preflight

```powershell
# Full Node.js unit, E2E, and concurrency stress tests
node --test tests/*.test.mjs

# Read-only open-source secret & hardcoded-path scanner
node scripts/oss-preflight.mjs
node scripts/oss-preflight.mjs --report-only
```

---

## License

Released under the [MIT License](./LICENSE).
