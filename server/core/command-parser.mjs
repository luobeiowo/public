const LEVEL_SET = new Set(['L0', 'L1', 'L2', 'L3']);

function parseDurationMs(token) {
  if (!token) return 600000; // default 10m
  const m = /^(\d+)(s|m|h)$/i.exec(String(token).trim());
  if (!m) return null;
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(val) || val <= 0) return null;
  if (unit === 's') return val * 1000;
  if (unit === 'm') return val * 60 * 1000;
  return val * 3600 * 1000;
}

/**
 * Parse human commander slash commands (/grant, /revoke, /approve, /reject, /review, /r, /stop).
 * Strictly rejects any non-human or unauthenticated source.
 */
export function parseCommanderCommand(
  rawText,
  { actorType = 'agent', actorId = null, authenticated = false } = {}
) {
  const text = String(rawText || '').trim();
  if (!text.startsWith('/')) {
    return { isCommand: false };
  }

  if (actorType !== 'human' || authenticated !== true) {
    return {
      isCommand: true,
      ok: false,
      errorCode: 'UNAUTHORIZED_COMMAND_SOURCE',
      error: '安全拦截：仅经认证的人类指挥官上下文可执行控制指令，模型文本或未认证来源一律拒绝',
    };
  }

  const tokens = text.split(/\s+/).filter(Boolean);
  const cmd = tokens[0].toLowerCase();

  switch (cmd) {
    case '/stop':
      return {
        isCommand: true,
        ok: true,
        command: 'stop',
        actorId,
        args: {},
      };

    case '/grant': {
      const agentId = (tokens[1] || '').toLowerCase();
      const level = (tokens[2] || '').toUpperCase();
      const ttlMs = parseDurationMs(tokens[3]);
      if (!agentId || !LEVEL_SET.has(level) || ttlMs === null) {
        return {
          isCommand: true,
          ok: false,
          errorCode: 'INVALID_COMMAND_SYNTAX',
          error: '用法: /grant <agent_id> <L0|L1|L2|L3> [10m|30s|1h]',
        };
      }
      return {
        isCommand: true,
        ok: true,
        command: 'grant',
        actorId,
        args: { agentId, level, ttlMs },
      };
    }

    case '/revoke': {
      const target = (tokens[1] || '').toLowerCase();
      if (!target) {
        return {
          isCommand: true,
          ok: false,
          errorCode: 'INVALID_COMMAND_SYNTAX',
          error: '用法: /revoke <agent_id | all>',
        };
      }
      return {
        isCommand: true,
        ok: true,
        command: 'revoke',
        actorId,
        args: { target },
      };
    }

    case '/approve': {
      const approvalId = tokens[1] || '';
      const modeToken = (tokens[2] || 'once').toLowerCase();
      const mode = modeToken === 'timed' ? 'timed' : 'once';
      const leaseMs = mode === 'timed' ? parseDurationMs(tokens[3] || '1m') : null;
      if (!approvalId || (mode === 'timed' && leaseMs === null)) {
        return {
          isCommand: true,
          ok: true === false,
          errorCode: 'INVALID_COMMAND_SYNTAX',
          error: '用法: /approve <approval_id> [once | timed 5m]',
        };
      }
      return {
        isCommand: true,
        ok: true,
        command: 'approve',
        actorId,
        args: { approvalId, mode, ...(leaseMs ? { leaseMs } : {}) },
      };
    }

    case '/reject': {
      const approvalId = tokens[1] || '';
      const reason = tokens.slice(2).join(' ').trim() || 'rejected_by_human';
      if (!approvalId) {
        return {
          isCommand: true,
          ok: false,
          errorCode: 'INVALID_COMMAND_SYNTAX',
          error: '用法: /reject <approval_id> [原因]',
        };
      }
      return {
        isCommand: true,
        ok: true,
        command: 'reject',
        actorId,
        args: { approvalId, reason },
      };
    }

    case '/review': {
      const rest = text.slice('/review'.length).trim();
      const arrowIdx = rest.indexOf('->');
      if (arrowIdx === -1) {
        return {
          isCommand: true,
          ok: false,
          errorCode: 'INVALID_COMMAND_SYNTAX',
          error: '用法: /review <主笔节点> -> <审查节点> [说明]',
        };
      }
      const authorAgent = rest.slice(0, arrowIdx).trim().toLowerCase();
      const rightParts = rest.slice(arrowIdx + 2).trim().split(/\s+/);
      const reviewerAgent = (rightParts[0] || '').toLowerCase();
      const note = rightParts.slice(1).join(' ').trim();
      if (!authorAgent || !reviewerAgent) {
        return {
          isCommand: true,
          ok: false,
          errorCode: 'INVALID_COMMAND_SYNTAX',
          error: '用法: /review <主笔节点> -> <审查节点> [说明]',
        };
      }
      return {
        isCommand: true,
        ok: true,
        command: 'review',
        actorId,
        args: { authorAgent, reviewerAgent, note },
      };
    }

    case '/r': {
      const rest = text.slice(tokens[0].length).trim();
      let args = { mode: 'incremental', count: null, hint: '' };
      if (rest) {
        const first = tokens[1];
        const afterFirst = rest.slice(first.length).trim();
        if (first.toLowerCase() === 'new') {
          args = { mode: 'new', count: null, hint: afterFirst };
        } else if (/^[1-9]\d*$/.test(first)) {
          const n = Math.min(200, Math.max(1, Number.parseInt(first, 10)));
          args = { mode: 'count', count: n, hint: afterFirst };
        } else {
          args = { mode: 'incremental', count: null, hint: rest };
        }
      }
      return {
        isCommand: true,
        ok: true,
        command: 'r',
        actorId,
        args,
      };
    }

    default:
      return {
        isCommand: true,
        ok: false,
        errorCode: 'UNKNOWN_COMMAND',
        error: `未知指令: ${cmd}`,
      };
  }
}
