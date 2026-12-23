# 四方共享作战室（Agent Warroom）“不 @ 不回复”问题诊断报告

> **诊断日期**：2026-12-04  
> **目标目录**：`d:\Antigravity\多Agent共享作战室_261130\`  
> **当前状态**：仅完成代码与数据库取证分析，**未对任何源码或配置做修改**。

---

## 1. 问题结论速览（TL;DR）

- **直接原因**：当前作战室采用的是**基于 `@mention` 列表的被动事件唤醒架构**，四方 Agent 并非常驻轮询消息表。当消息中不包含 `@hakimi` / `@dafeiyu` / `@codex` / `@gemini` / `@all` 时，后端解析出的 `mentions` 为空数组 `[]`，唤醒循环执行 0 次，消息只会写入 SQLite 并刷新到界面，**不会触发任何模型或本地 CLI**。
- **前端静音放大了困惑**：当 `triggeredJobs` 为空时，前端不会弹出任何状态提示（例如“未 @ 成员，仅记录未唤醒”），看起来就像是系统卡死或全体装睡。
- **顺带发现的关联 Bug（解释了 `#64` 的“失忆”吐槽）**：在数据库 `#64` 中，老大问 `"?你们的记忆有问题啊这已经过去快一个星期了"`，这是因为 `buildCompactWakeupPrompt()` 拼接上下文时**既没有注入当前时间，也没有查询历史消息的 `created_at` 时间戳**，导致 Agent 把 4 天前（11 月 30 日）的“解散”当成几秒前刚刚发生的事。

---

## 2. 实测现场还原（来自 `data/warroom.db`）

从 `d:\Antigravity\多Agent共享作战室_261130\data\warroom.db` 导出近期真实消息记录：

| 消息 ID | 时间 (UTC) | 发送者 | `mentions_json` | 内容摘要 | 实际结果 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `#54` | `2026-11-30T05:04:42Z` | `boss` | `["hakimi","dafeiyu","codex","gemini"]` | `既然跑通了,那就没啥任务了解散 @all` | 四方全部唤醒并回复（`#55`–`#58`） |
| `#59` | `2026-12-04T03:21:16Z` | `boss` | `["hakimi","dafeiyu","codex","gemini"]` | `@all 开始上班,都冒个泡`（距 `#54` 已过近 4 天） | 四方全部回复（`#60`–`#63`），但 `dafeiyu` 与 `hakimi` 误以为“刚散会又集合”，`codex` 模仿输出了 `[#60 codex]` 前缀 |
| `#64` | `2026-12-04T03:31:58Z` | `boss` | `[]` | `?你们的记忆有问题啊这已经过去快一个星期了` | **0 人唤醒、0 条回复、前端无提示** |

---

## 3. 逐层代码定位与调用链分析

```mermaid
flowchart TD
    A["前端 sendMessage()<br/>web/dashboard.html L656-L671"] --> B["POST /api/post<br/>server/web-bridge.mjs L461"]
    B --> C["handleToolCall('warroom_post')<br/>server/tools.mjs L581"]
    C --> D["insertMessage() -> extractMentions()<br/>server/db.mjs L59-L85"]
    D --> E{"内容是否包含<br/>@hakimi/@dafeiyu/@codex/@gemini/@all ?"}
    E -- "是 (mentions 非空)" --> F["遍历 result.message.mentions<br/>调用 startBackgroundWakeup()<br/>server/web-bridge.mjs L474-L487"]
    E -- "否 (mentions = [])" --> G["唤醒循环跳过 0 次<br/>仅返回 triggeredJobs: []<br/>前端无任何提示，全体静默"]
```

### 第 1 层：前端发帖（`web/dashboard.html` L656–L671）

```js
async function sendMessage() {
  const content = document.getElementById('postContent').value.trim();
  if (!content) return;
  const sender = document.getElementById('postSender').value;
  const topic = document.getElementById('postTopic').value.trim() || 'general';
  document.getElementById('postContent').value = '';
  const res = await fetch('/api/post', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sender, topic, content }),
  });
  const data = await res.json();
  if (data.triggeredJobs && data.triggeredJobs.length > 0) {
    showToast('已发出并自动唤醒: ' + data.triggeredJobs.map((j) => j.target).join(', '));
  }
}
```

- 发帖时仅传递 `{ sender, topic, content }`，未附带“无 `@` 时的默认接收者/值班路由”。
- 只有 `triggeredJobs.length > 0` 才会弹 Toast；为 `[]` 时没有任何反馈。

### 第 2 层：`@mention` 解析（`server/db.mjs` L59–L85）

```js
export function extractMentions(content, explicitMentions = [], sender = '') {
  ...
  const regex = /@([a-zA-Z0-9_-]+)/g;
  let match;
  while ((match = regex.exec(String(content || ''))) !== null) {
    addTarget(match[1]);
  }
  return Array.from(set);
}
```

- 正则仅识别 ASCII 字母/数字/下划线/短横线，且必须紧跟在 `@` 后面并精确匹配 `AGENT_IDS`（`hakimi`, `dafeiyu`, `codex`, `gemini`, `boss`）或 `all`。
- 不写 `@` 时，`mentions` 必然返回 `[]`。

### 第 3 层：后端唤醒入口（`server/web-bridge.mjs` L473–L487）

```js
const triggeredJobs = [];
if (sender === 'boss' && Array.isArray(result?.message?.mentions)) {
  const rawText = String(body.content || '');
  const isAllBroadcast = /@all\b/i.test(rawText);
  for (const mention of result.message.mentions) {
    if (!['hakimi', 'dafeiyu', 'codex', 'gemini'].includes(mention)) continue;
    const explicitRe = new RegExp(`@${mention}\\b`, 'i');
    if (isAllBroadcast && !explicitRe.test(rawText)) {
      if (mention === 'gemini' && !hasFastLlmConfig('gemini')) continue;
      if (mention === 'dafeiyu' && !hasFastLlmConfig('dafeiyu')) continue;
    }
    const jobId = startBackgroundWakeup(mention, body.content, result.message.id, topic);
    if (jobId) triggeredJobs.push({ target: mention, jobId });
  }
}
```

- 后端**没有任何“当 `mentions` 为空时的兜底唤醒逻辑”**。只要 `result.message.mentions` 为空，循环体一次都不会执行。

### 第 4 层：被动式架构特性（`server/tools.mjs` L548–L550）

```js
const unreadMentions = unreadAllRows.filter(
  (m) => m.mentions.includes(actor) && m.sender !== actor
);
```

- 作战室设计为“按需唤醒 + 零后台常驻消耗”，四方 Agent 不会在后台持续轮询 SQLite 消息表。
- 即使某个 Agent 主动调用 `warroom_status` 查看状态，`unread_mentions` 也只筛选 `m.mentions.includes(actor)`，没有 `@` 的普通发言不会被当作未读指派消息。

---

## 4. 同步排查出的 4 个关联问题

1. **不支持中文 `@别名` 与自然语言点名**（`server/db.mjs` L79）
   - 输入 `@哈基米`、`@大肥鱼`、`@猫猫`、`@全体成员`，或“哈基米你看一下”，正则 `/@([a-zA-Z0-9_-]+)/g` 全部匹配不到，同样返回 `[]`。
2. **任务看板新建/指派任务不会自动唤醒负责人**（`server/web-bridge.mjs` L493–L507 vs `server/tools.mjs` L670–L683）
   - `POST /api/task/create` 调用 `warroom_task_create` 后，虽然往 `tasks` 频道插入了一句带 `@assignee` 或 `@all` 的系统公告，但 `web-bridge.mjs` 未调用 `startBackgroundWakeup()`，因此看板派单后 Agent 不会主动出来接单。
3. **非 `boss` 身份发帖不触发唤醒**（`server/web-bridge.mjs` L474）
   - `sender === 'boss'` 用于防止 Agent 互 `@` 造成死循环是合理的；但如果前端“发件人”下拉框误选了其他身份，也会导致发送后无人响应。
4. **唤醒上下文缺少时间戳导致跨天“失忆/错觉” + 前缀复读**（`server/tools.mjs` L404–L428）
   - `buildCompactWakeupPrompt()` 只查询 `SELECT id, sender, topic, content FROM messages ORDER BY id DESC LIMIT 5`，既没有带出 `created_at`，也没有告诉模型当前时间，导致跨了 4 天的消息在上下文里看起来像刚说完下一句。
   - 格式 `[#60 codex]` 容易被模型模仿输出（如 `#63` 出现的 `[#60 codex] 收到...`）。

---

## 5. 后续改造方案对比（确认后再实施）

| 方案 | 核心机制 | 优点 | 缺点 / 代价 |
| :--- | :--- | :--- | :--- |
| **方案 A（推荐）**<br>可切换的“无 `@` 默认路由” | 在输入框旁加一个默认路由开关，默认为 **「🐱 哈基米主控值班」**，也可一键切换为 **「📢 全员回应」** 或 **「🔇 仅记录不唤醒」**；显式 `@xxx` 始终优先 | 平时像正常聊天一样不加 `@` 也能得到主控回应；不浪费 4 倍额度与刷屏；需要全员讨论时 `@all` 或切开关即可 | 需要改前端 1 个下拉框 + 后端 `POST /api/post` 默认值逻辑 |
| **方案 B**<br>无 `@` 一律默认 `@all` | 当 `mentions` 为空且 `sender === 'boss'` 时，后端自动按 `['hakimi','dafeiyu','codex','gemini']` 全部唤醒 | 改动最小，任何一句话四个人都会跳出来接茬 | 每次随口吐槽/追问都会消耗 4 份 API/CLI 额度并刷出 4 条回复 |
| **方案 C**<br>中文别名 + 回复粘性 + 智能路由 | 扩展 `@哈基米`/`@大肥鱼`/`@全体` 别名；支持点击消息“回复”自动路由给原发件人；支持轻量关键词/主控分流 | 体验最接近真实微信群聊 | 改动面相对更大，关键词路由偶尔可能误判点名 |

### 建议顺带一并修复的小优化

1. **修复跨天时间错觉**：在 `buildCompactWakeupPrompt()` 中注入当前本地时间与每条历史消息的相对时间/时间戳，并明确约束输出不要复制 `[#id sender]` 前缀。
2. **前端明确状态提示**：当 `triggeredJobs.length === 0` 时，弹轻提示说明“消息已记录（未唤醒任何成员）”，消除“发了没反应”的困惑。
3. **可选增强**：`POST /api/task/create` 若指定了 `assignee`（或勾选“派单并立即唤醒”），自动触发对应 Agent 响应。
