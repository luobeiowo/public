## Summary / 变更摘要
Describe what this PR changes and why.

## Related Issue / 关联 Issue
Closes #

## Change Type / 变更类型
- [ ] Bug fix
- [ ] Feature
- [ ] Refactor / cleanup
- [ ] Security hardening
- [ ] Docs / templates / CI

## Mandatory Self-Check Checklist / 合并前自检清单
- [ ] `npm test` passes (Node.js unit/integration/stress tests, `0 fail`)
- [ ] `npm run lint:web && npm run build:web` passes (`0 errors`) — if `web-next/` changed
- [ ] `npm run preflight` exits `0` with `0` high-severity secret alerts and `0` runtime hardcoded personal paths
- [ ] No real API keys, tokens, cookies, `data/`, `output/`, `*.lnk`, or personal absolute paths are included in the diff
- [ ] Any new adapter or permission change preserves L0-by-default least-privilege boundaries
