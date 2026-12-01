# co-bot 演进路线图

> 本文档定义 `co-bot`（Coordinator Bot）的边界原则：**仅作为 OpenMausBot / `opencode` 之上的 IM 接入治理与跨人协同网关**，不与底层引擎重复造轮子。日常用法与配置见 [使用指南](./usage.md)，完备性形式化推导与闭环验证见 [协调者完备性形式化推导与验证](./FORMAL_COMPLETENESS.md)。

---

## 一、核心定位与边界原则

`co-bot` 聚焦三件事：**真实的 IM 入口、代码层入站/出站安全边界、以及 2 态跨人连接协议**。凡是 OpenMausBot 或 `opencode` 原生已覆盖的能力，均交由底层引擎处理。

1. **不自建 DAG 多 Agent 编排引擎**：规划、拆解与改代码交给 OpenMausBot（Chief + 专长 Bot + 协作群）与 `opencode`，写安全由 `approvalMode` 与 `co-bot` 门禁共同兜底。
2. **不自建共享仓库全文索引与平台耦合接口**：不手写检索器或绑定 GitLab/GitHub 平台插件；通过共享目录路径由 `opencode` 直接查阅。
3. **控制聊天指令数量**：新能力优先由上下文或配置驱动，只保留高频必要指令（如 `@bot bind`）。
4. **保持 `/debug` 轻量可用**：零依赖页面专注状态可观测、事件审计、应急静音开关与诊断包导出，不扩展为重表单或规则编辑后台。

---

## 二、效果关注点

1. **端到端耗时**：问题从在 IM 提出到产出结论或完成改动的总时间。
2. **并发推进能力**：同一时段内通过协调者并行跟进的独立事务数。
3. **人工打扰次数**：全过程中需要本人介入转述、催促或拍板的次数。

---

## 三、架构概览

基于 [kernel.ts](../src/core/kernel.ts) 插件微内核与 [bridge.ts](../src/openmausbot/bridge.ts) 网关骨架：

```mermaid
flowchart TB
  IM["真实 IM 通道插件 (channel-contract / sim / 自定义 im-plugin / 未来机器人号)"] --> Inbound["入站门禁 & 2 档外部白名单 / passiveMentionAlert"]
  Inbound --> Router["统一 #N 收件箱 & 路由控制 (@bot bind / 2 态 C2C 协议)"]
  Router --> Context["上下文拼装: IM 会话窗口 (chat-context) + 共享 Git 目录路径指针"]
  Router --> Guard["出站安全门禁: 密钥 & 运维防漏 + 🤖 标识 + @防误触 + 能力降级"]
  Context --> OMB["OpenMausBot + opencode 运行时 (多 Bot 协同 / 审批卡 / 记忆)"]
  OMB --> Guard --> IM
  Guard -.-> Debug["本地 /debug 诊断台 (脱敏审计 / 应急静音 / 导出诊断包)"]
```

---

## 四、演进现状与下一步方向

### 已交付里程碑（`v0.5` ~ `v0.7.1+`，详见 [使用指南](./usage.md)）

| 版本 | 核心定位 | 关键能力 |
| --- | --- | --- |
| `v0.5` | 安全底线与工作区边界 | 出站正文与文本/`.md` 附件凭证脱敏、`🤖 ` 外部标识、`<im-context>` 防注入围栏、`draft_first`、`@bot bind` 目录隔离、`notify` 能力 |
| `v0.6` | 共享上下文与外部协作者 | `sharedContextDir` 非阻塞 `git pull --ff-only` 目录指针；2 档外部白名单只读护栏（`confirm_in_self` / `auto_readonly`） |
| `v0.7` | C2C 互通、动态上下文与插件扩展 | `[cobot:req]`/`[cobot:res]` 2 态委托；`plugins/` 扩展；统一转发摘要+`/api/context/history` 按需翻页、`@同事` 追问确认与一次性私密回流；[IM 接入协议规范](./IM_PROTOCOL.md) 与单文件千行约束 |
| `v0.7.1` | 协调者完备性闭环与安全加固 | `#N` 统一收件箱与裸回复碰撞保护、完整重启持久化（含 `pull-grants.json` 与卡片启动对账）、`@bot quiet`、外群截图精确可达与自聊跨群索引、`passiveMentionAlert`、`collaboratorBot` fail-closed、C2C `res` 来源校验、全链路 `recall` 擦除（详见 [FORMAL_COMPLETENESS.md](./FORMAL_COMPLETENESS.md)） |
| `v0.7.1+` | 生产级高可用状态机与富文本长报告 | 在途 SSE 突发状态/已投递媒体/排队与插队记录持久化（`activeBursts`、`deliveredMedia`、`queuedByThread`、`steeredReqIds`）、启动 `sseReady` 屏障、关停即时落盘与出站 FIFO 串行化；`selfChatId` 未学习 fail-closed 与跨群解绑隔离；`@同事` 追问来源与 `<external-followup-reply untrusted="true">` + `STRICT_READONLY` 沙箱；单阈值 `resultChars` 收口（移除软拆分）+ 零脚本 `.html` 报告 + `show_html`/单 HTML `.zip` 直发；OpenMausBot `tool.step`/`runtime` 去路径进度提示；按需激活的自聊在场感知状态机（`kind: 'presence'` 离场静默、在场延展续聊与通知去重）；零依赖多图保护（`image-guard.ts`）与极简上下文网关自动补全；内置 `verify-cobot` 与 `formal-verify-cobot` 技能 |

### 下一阶段方向（`v0.8+`，按真机与团队实测反馈推进）

- **真实 IM 真机闭环**：完成目标 IM 通道插件（`plugins/<name>.ts` 或根目录 `im-plugin.ts`）接入与移动端自发消息提醒（`notify`）、自聊在场监听（`presence`）验收，根据真实群聊噪音校准默认降噪策略。
- **团队试点微调**：先在 2 人范围试运行 `sharedContextDir`、`collaborators` 与 `@bot delegate`，按需补充内网专用脱敏规则或适配特定 IM 字数上限。
- **独立机器人号切换（可选）**：待目标 IM 开放独立 Bot 身份后，通过通道插件配置切换并置空 `externalBotPrefix`。

---

## 五、刻意不做的设计

| 原设想项 | 决策 | 原因 |
| --- | --- | --- |
| 自建 5 步 DAG 编排器 | ❌ 不做 | 与 OpenMausBot 原生 Turn/Queue/Card 状态机重叠，直接复用引擎原生机制。 |
| 共享仓库全文索引 + 强制目录规范 | ❌ 不做 | 与 `opencode` 代码检索能力重复，2 行路径指针更直接。 |
| 提前抽象 Issue / MR 平台插件接口 | ⏸ 延后 | 暂不需要；联动 GitLab 时直接由 `opencode` 调用 CLI 工具即可。 |
| 6 态 C2C 协议与重型多租户规则沙箱 | ❌ 简化 | 过多中间态会造成 IM 刷屏，2 态协议 + 2 档只读策略配合确定性测试更清晰可控。 |
| 重型 `/debug` SPA 规则管理后台 | ❌ 不做 | 零依赖页面保持诊断审计与应急静音开关，规则统一收口于 `config.json`。 |
