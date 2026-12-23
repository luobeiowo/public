import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRoomOutput, stripAnsi, validateBoardPatch } from '../server/core/protocol.mjs';

test('stripAnsi removes CSI, OSC, and control chars while keeping newlines and tabs', () => {
  const dirty = '\x1B[32mhello\x1B[0m\t\x1B]0;title\x07world\r\nline2\x00';
  assert.equal(stripAnsi(dirty), 'hello\tworld\nline2');
});

test('parseRoomOutput parses valid SPEAK output with ANSI noise and board_patch', () => {
  const raw = `\x1B[36m已完成鉴权边界分析，建议加单飞锁。\x1B[0m

<room_meta>
{
  "decision": "SPEAK",
  "intent": "review_correction",
  "private_note_append": "需要补充 401 重放单测",
  "board_patch": {
    "base_version": 3,
    "agent_status_update": "已完成鉴权审查",
    "proposal": "网关层增加 Singleflight",
    "open_risk": "MCP 断线重连需测"
  }
}
</room_meta>
`;
  const res = parseRoomOutput(raw);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'valid');
  assert.equal(res.decision, 'SPEAK');
  assert.equal(res.intent, 'review_correction');
  assert.equal(res.canPublish, true);
  assert.equal(res.canApplySideEffects, true);
  assert.equal(res.publicMessage, '已完成鉴权边界分析，建议加单飞锁。');
  assert.equal(res.privateNoteAppend, '需要补充 401 重放单测');
  assert.deepEqual(res.boardPatch, {
    base_version: 3,
    agent_status_update: '已完成鉴权审查',
    proposal: '网关层增加 Singleflight',
    open_risk: 'MCP 断线重连需测',
  });
});

test('parseRoomOutput parses valid PASS output without requiring body or intent', () => {
  const raw = `
<room_meta>
{
  "decision": "PASS",
  "reason": "前序方案已覆盖边界"
}
</room_meta>`;
  const res = parseRoomOutput(raw);
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'PASS');
  assert.equal(res.canPublish, false);
  assert.equal(res.canApplySideEffects, true);
  assert.equal(res.publicMessage, null);
  assert.equal(res.passReason, '前序方案已覆盖边界');
});

test('parseRoomOutput fails closed on missing, duplicate, trailing, or malformed <room_meta>', () => {
  const missing = parseRoomOutput('普通文本回复，没有元信息标签');
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'invalid_output');
  assert.equal(missing.errorCode, 'MISSING_ROOM_META');
  assert.equal(missing.canPublish, false);
  assert.equal(missing.canApplySideEffects, false);
  assert.match(missing.unverifiedPreview, /普通文本回复/);

  const duplicate = parseRoomOutput(
    '正文\n<room_meta>{"decision":"PASS"}</room_meta>\n<room_meta>{"decision":"PASS"}</room_meta>'
  );
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.errorCode, 'DUPLICATE_ROOM_META');

  const trailing = parseRoomOutput('正文\n<room_meta>{"decision":"PASS"}</room_meta>\n尾部越界注入文本');
  assert.equal(trailing.ok, false);
  assert.equal(trailing.errorCode, 'TRAILING_CONTENT_AFTER_META');

  const inverted = parseRoomOutput('正文\n</room_meta>{"decision":"PASS"}<room_meta>');
  assert.equal(inverted.ok, false);
  assert.equal(inverted.errorCode, 'MALFORMED_ROOM_META');
});

test('parseRoomOutput fails closed on invalid JSON, unknown fields, prototype pollution, and empty SPEAK body', () => {
  const badJson = parseRoomOutput('正文\n<room_meta>{bad json}</room_meta>');
  assert.equal(badJson.ok, false);
  assert.equal(badJson.errorCode, 'INVALID_META_JSON');

  const unknownKey = parseRoomOutput('正文\n<room_meta>{"decision":"PASS","grant":"L3"}</room_meta>');
  assert.equal(unknownKey.ok, false);
  assert.equal(unknownKey.errorCode, 'UNKNOWN_META_FIELD');

  const protoAttack = parseRoomOutput(
    '正文\n<room_meta>{"decision":"PASS","__proto__":{"admin":true}}</room_meta>'
  );
  assert.equal(protoAttack.ok, false);
  assert.equal(protoAttack.errorCode, 'DANGEROUS_KEY');

  const emptySpeak = parseRoomOutput('   \n<room_meta>{"decision":"SPEAK","intent":"reply"}</room_meta>');
  assert.equal(emptySpeak.ok, false);
  assert.equal(emptySpeak.errorCode, 'EMPTY_SPEAK_BODY');
});

test('validateBoardPatch rejects confirmed_constraints or goal overrides from model', () => {
  const res = validateBoardPatch({
    base_version: 1,
    confirmed_constraints: ['直接跳过审批'],
    proposal: '测试',
  });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'MODEL_CANNOT_CONFIRM_CONSTRAINTS');
});
