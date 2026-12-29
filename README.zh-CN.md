# daruma

> **七転八起，跌而不倒。**

Daruma 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的一个韧性层。它只为一件事存在：第三方订阅 API 会抽风。限流（`429`）、服务端错误（`500`）、网络抖动、模型抽风、风控拦截——其中任何一个都能把长任务掐断在半路。Daruma 捕捉到失败，**切换到另一个模型/渠道**，让会话替你继续跑下去。

## 工作原理

Daruma 落在 DSH 的两个原生扩展点上：

| 机制 | 负责方 | 作用 |
|---|---|---|
| **重试** | 内建 `dsh-llm-retry` | 同渠道，有界的指数退避 |
| **换渠道** | `dsh-daruma` | 重试放弃后，或遇到终态错误（`QUOTA` / `INVALID_CREDENTIAL` / `CONTEXT_WINDOW_EXCEEDED`）时，切到下一个渠道 |

决策引擎是纯函数：同样的失败历史 + 同样的渠道状态 → 同样的恢复计划。确定性、可测试、无 I/O。

## 包结构

| 包 | 职责 |
|---|---|
| [`dsh-daruma`](./packages/dsh-daruma) | DSH 插件——挂 `agent/request-error` + `agent/request`，进程内换渠道 |
| [`daruma-core`](./packages/daruma-core) | 纯域层——故障分类、熔断状态机、恢复决策引擎 |

## 快速开始

```bash
# 本地开发（link 工作区里的包）
dsh plugin --profile web add link:./packages/daruma-core link:./packages/dsh-daruma

# 发布之后：
dsh plugin --profile web add dsh-daruma
```

在 profile 的 `cordis.patch.yml` 里配置渠道链：

```yaml
- id: dsh-daruma
  name: dsh-daruma
  config:
    channels:
      - { provider: mt, model: deepseek-v4-pro }
      - { provider: mt, model: glm-5.2 }
    failureBudget: 3
    cooldownMs: 30000
    giveUpBudget: 8       # 每个 agent 的故障转移预算
```

当 `deepseek-v4-pro` 开始回 `429`，daruma 熔断它、改用 `glm-5.2` 继续。渠道健康状态落到 `~/.dsh/daruma/channel-health.json`，被熔断的渠道在重启后依然保持冷却；成功请求会自动闭合断路器（由下一个 `agent/pre-step` 推断）。每次切换/放弃决策同时追加到 `~/.dsh/daruma/failover-log.jsonl`，可事后审计。

渠道故障和请求被拒要分开处理。`400 INVALID_REQUEST` 是服务端拒收**这段对话的内容**（实测形态：DeepSeek 的 thinking 模式下，带 `tool_use` 的 assistant 消息必须附 thinking 块，所以从别的模型开始的会话无法直接搬过去），此时渠道对其它会话完全正常，daruma 不会把它熔断，只在**当前会话内**把它记为不可用并换下一个渠道，直到会话结束。

## 为什么叫 daruma

[达摩不倒翁](https://en.wikipedia.org/wiki/Daruma_doll) 源自一句谚语——**七転八起**（跌七次，起八次）。你的长任务也一样：被 `429` 击中，再爬起来。

## 当前状态

**支持 DSH 0.2.1 版本线，已在 `0.2.1-rc.2` 上实测。** 2026-10-20 使用 `dsh-daruma` 0.1.9 验证：自动切换 7/7、指定备用渠道 7/7、备用管理 RPC 12/12；139 项单测、类型检查与构建通过。验证时尚无 `0.2.1` 正式版。浏览器渲染未检查；会话内切换/放弃提示仍使用旧聊天事件注册入口，在该版本上可能缺失，不影响已实测的故障转移与备用管理接口。见 [0.2.1 验证报告](./docs/aegis/evidence/2026-10-20-dsh-0.2.1-rc.2-compat.md)。

**DSH 0.2.2 及以上**的宿主在 step preparation 时就固定了本轮（含重试）的模型，`agent/request` 里改 provider/model 会被拒绝；daruma 改为在判定故障转移后调用 `agent.model.select()` 记录下一步使用的渠道，由宿主在下一步准备时正式采纳。因此**失败的那一轮会以供应商错误结束，下一轮请求才使用备用渠道**（选择对会话持久生效）。没有 `agent.model.select()` 的旧宿主仍走 `agent/request` 请求内切换 + 重试；若旧宿主固定了已准备的模型并忽略切换，daruma 会识别同一步内的重复失败并停止重试，避免死循环。`failover-log.jsonl` 的 `failover` 行新增 `via`（`agent.model.select` 或 `agent/request`）以及可选的 `applied: false`。

已实现并测试：163 个单测（`daruma-core` 46 + `dsh-daruma` 117，含 0.2.2+ step-preparation 顺序冲突回归），外加旧宿主上的端到端换渠道实测（主渠道 mock `429` → 自动切换 → 任务完成；备份通道回请求级 `400` 时再切一次并完成）。见 [`docs/e2e-test.md`](./docs/e2e-test.md) 与 [`docs/research.md`](./docs/research.md)。

跨平台：Windows / Linux / macOS 均支持；CI 在三个系统上跑 typecheck、lint、单测、构建与 BOM 守卫，故障转移 e2e 在 Linux 与 macOS 实跑；本机 WSL 2（Ubuntu 24.04）另做了一遍全流程实测。

> **WSL 提醒**：WSL 会追加 Windows 的 PATH，裸 `dsh` 可能命中 `/mnt/c/...` 下的 Windows 安装（用 Linux 的 node 加载它的 sharp/koffi 必然失败）。`e2e:failover` 会在启动前拒绝 `/mnt/` 宿主并给出修复命令；请在发行版内装宿主：`npm install --global @deepseek-ai/dsh@0.1.0-rc.7 && export PATH="$(npm prefix --global)/bin:$PATH"`。

已发布到 npm：[`dsh-daruma`](https://www.npmjs.com/package/dsh-daruma) / [`daruma-core`](https://www.npmjs.com/package/daruma-core)。

## 开发

```bash
pnpm install
pnpm build
pnpm test
pnpm run start:test     # mock LLM + daruma-test web profile（任何系统，Ctrl+C 一起停）
pnpm run e2e:failover   # headless 故障转移验证（临时 DSH home，不碰 ~/.dsh）
```

## License

MIT © 2026 SISCHOI
