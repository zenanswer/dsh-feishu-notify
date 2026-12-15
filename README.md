# dsh-feishu-notify

回合结束、出错、等待授权、等待回答时，往飞书推一张卡片。

## 凭据

按优先级取：

1. 插件行 `config` 里的 `appId` / `appSecret` / `mobile` / `openId`
2. 环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` / `FEISHU_NOTIFY_MOBILE`
3. `~/.dsh/feishu-notify.json`（建议 `chmod 600`）

```json
{ "appId": "cli_xxx", "appSecret": "xxx", "mobile": "+8613800000000" }
```

`mobile` 会用 `contact/v3/users/batch_get_id` 换成 open_id；已有 open_id 可直接配 `openId`。
国际版 Lark 用 `apiBase: https://open.larksuite.com`。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `triggers` | 全开 | `done` / `error` / `permission` / `question` |
| `notifyWhen` | `detached` | `detached` = 只在判定「用户看不到这一屏」时发；`always` = 每轮都发 |
| `presentIdleSec` | 300 | 键鼠空闲超过这么久算人离开电脑（原件默认值） |
| `throttleSeconds` | 3 | 每会话最短推送间隔 |
| `skipSubagents` | true | 子代理回合结束不推 |
| `selftest` | false | 激活时发一张测试卡，结果写 `~/.dsh/feishu-notify-selftest.json` |

## 验证

```sh
set -a; eval "$(grep -E '^export FEISHU_(APP_ID|APP_SECRET|NOTIFY_MOBILE)=' ~/.bashrc)"; set +a
node scripts/test-send.mjs
```

跳过 DSH，只验证 token → open_id → 发消息这条链。

## 判定信号（移植自 oc-feishu-notify 的 detect.ts）

| 信号 | 来源 | 语义 |
|---|---|---|
| `pane.focused` | `herdr pane current` 的 `focused`（tmux 用 `#{pane_active}`） | 相当于原件的 `unread`：用户已经切到别的 pane/tab/窗口 |
| `muxes[].attached` | `ss -x` 看 herdr-client.sock 的 ESTAB；tmux `window_active_clients` | 终端被关/断开，一定看不到 |
| `idleSec` | `xprintidle` → D-Bus ScreenSaver → `loginctl IdleHint` | 本机键鼠空闲，超过 `presentIdleSec` 算人离开 |

判定为「看得到」时不发；任一信号判定失败按「看不到」处理（fail-open，宁发勿漏）。
原件里的 `unread` 用 opencode 服务端的 viewed 时间戳，DSH 没有对应字段，
这里用 herdr/tmux 的 pane 聚焦状态替代。

## 已知限制

- 不在任何复用器里（裸终端）时没有 `pane.focused` 信号，会退回原件对远程会话的模型
  （只靠 mux + idle）——SSH 场景下通常恒等于「看得到」，也就不发。
- waterfall 事件（`approval/request`、`user-questions/request`）里的推送是 fire-and-forget，
  网络再慢也不会卡住授权流程。
- 飞书频控：单应用每分钟 5 次 `im/v1/messages`（自定义频控按应用而定），高频并发会话可能被限流。