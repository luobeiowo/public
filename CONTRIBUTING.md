# Contributing to Human-AI Studio / 贡献指南

Thank you for your interest in contributing to **Human-AI Studio**!
感谢你对 **人机工作室（Human-AI Studio）** 的关注与贡献！

---

## 1. Local Development & Startup / 本地开发与启动

Requires **Node.js `>= 22.5.0`** (uses built-in `node:sqlite` WAL and `node:test`). Zero external backend runtime dependencies.

```bash
# 1) Initialize local template configs (idempotent; never overwrites existing files)
npm run init
# Optional: seed neutral demo roster (planner / coder / reviewer)
node scripts/init-config.mjs --with-demo-roster

# 2) Build primary frontend (web-next/)
npm run build:web

# 3) Start the unified HTTP/SSE server on http://127.0.0.1:18960
npm start
# Or on Linux / macOS:
bash start.sh
# Or try zero-API-key offline Demo mode (locked to L0):
WARROOM_DEMO_MODE=1 npm start

# Frontend development server (hot reload)
npm run dev:web
```

- Keep real API keys strictly inside `data/secrets.local.json` (gitignored, `0o600` on POSIX).
- Never commit `data/`, `memory/`, `logs/`, `output/`, or `*.lnk`.

---

## 2. Mandatory Pre-PR Quality Gates / 提交 PR 前必过三道门禁

Before opening a Pull Request, all three commands below must succeed locally with exit code `0`:

```bash
# Gate 1: Backend & security unit/integration/stress tests (0 fail)
npm test

# Gate 2: Frontend ESLint + TypeScript + Vite production build (0 errors)
npm run lint:web && npm run build:web

# Gate 3: Open-source secret & hardcoded-path scanner (0 secret alerts, 0 runtime personal paths)
npm run preflight
```

---

## 3. Adding a Custom Adapter Plugin / 新增自定义 Adapter 插件规范

1. Extend `BaseAgentAdapter` from `server/adapters/base-adapter.mjs` and implement `invoke()`, `abort()`, and `healthCheck()`.
2. Register the new driver factory in `server/adapters/adapter-registry.mjs`.
3. Add the driver identifier to `ROSTER_DRIVERS` in `server/services/roster-service.mjs`, `server/routes/agents.mjs`, and `RosterDriver` in `web-next/src/types/warroom.ts`.
4. **Security defaults**:
   - Start strictly locked to **L0** (proposal-only text) unless explicitly granted by a human operator.
   - Read API keys strictly inside the adapter via `data/secrets.local.json` or `apiKeyResolver`; never persist secrets in `data/roster.json` or `data/escape-hatch.json`.
   - Wrap subprocess spawning with `sanitizeSubprocessEnv()` and `killProcessTree()`.
   - Return outputs validated by `parseRoomOutput()` (`<room_meta>` JSON protocol, Fail-Closed).
5. Add offline unit tests under `tests/` using isolated `os.tmpdir()` directories and injected stubs.

---

## 4. Adding a Portable `SKILL.md` Bundle / 新增便携技能包

Portable cross-tool workflow skills live under `docs/portable-skills/<skill-name>/SKILL.md`:

- Include concise YAML frontmatter (`name` and `description`).
- Keep instructions tool-agnostic and free of personal absolute paths, private usernames, or API keys.
- Register the new skill entry in `docs/portable-skills/README.md`.

---

## 5. Code & Documentation Style / 代码与文档规范

- Keep changes minimal, focused, and easy to verify.
- Use `os.homedir()`, `process.execPath`, `PROJECT_ROOT`, or environment variables instead of hardcoded drive letters or user paths.
- Use LF (`\n`) line endings for shell scripts (`*.sh`).
- Update `docs/OSS_ROADMAP.md` or READMEs when introducing user-facing architecture changes.

---

## 6. Versioning & Release Process (SemVer) / 版本号与发版流程

Releases follow **Semantic Versioning** (`vMAJOR.MINOR.PATCH`):

1. Bump `version` in root `package.json`.
2. Ensure all three local gates pass (`npm run preflight`, `npm test`, `npm run lint:web && npm run build:web`).
3. Commit your changes and push a version tag:

```bash
git tag v0.1.0 && git push origin v0.1.0
```

Pushing any `v*.*.*` tag triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml), which re-runs all three gates, packages clean `.tar.gz` and `.zip` archives (including built `web-next/dist/` and `docs/portable-skills/`, excluding all runtime data/secrets/local logs), generates `SHA256SUMS.txt`, and publishes a GitHub Release with auto-generated notes.
