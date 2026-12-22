# 烧饼论坛新帖 → Telegram 实时推送（sb-tg-push）

把烧饼论坛（<https://sb.sb/>）的新帖实时推送到你的 Telegram（私聊 / 群组 / 频道）。
零第三方依赖（只用 Node.js 内置模块），一条命令在 Linux VPS 上部署成 systemd 常驻服务。

**特点**

- 📡 数据源用论坛自带的 Atom 订阅源 `https://sb.sb/atom.xml`（含标题、链接、作者、版块、摘要、时间），不需要 Cookie、不用登录
- ⏱ 默认每 60 秒轮询一次，新帖发布后一般 1 分钟内推到 Telegram（间隔可调，最小 15 秒）
- 🧠 去重 + 持久化：首次运行只记录基线不刷历史帖；之后只推新帖；重启不重复推
- 🔁 失败自动重试：Telegram 暂不可用时保留待推送队列，恢复后自动补发；429 限流自动退避
- 🎯 过滤：可按版块（只看某几个 / 排除某些）、关键词（必须包含 / 排除）筛选
- 📬 支持推送到多个 chat_id（私聊、群组、频道都行）
- 🛠 一键部署脚本：自动装 Node.js、装 systemd 服务、装管理命令 `sb-tg-push`；可重复执行（升级保留配置与状态）

---

## 目录结构

```
论坛TG推送/
├── sb-tg-push.js         主程序（零第三方依赖，Node.js ≥ 16，推荐 ≥ 18）
├── sb-tg-push-ctl.sh     管理命令模板（部署时安装为 /usr/local/bin/sb-tg-push）
├── deploy.sh             Linux 一键部署 / 升级 / 卸载脚本
├── config.example.json   配置模板
├── package.json
├── README.md
└── LICENSE
```

部署后 VPS 上的目录（默认 `/opt/sb-tg-push`）：

```
/opt/sb-tg-push/
├── sb-tg-push.js
├── config.json        ← 你的配置（含 Bot Token，权限 640，仅 root 和运行用户可读）
├── config.example.json
├── data/
│   └── state.json     ← 已见帖子、待推送队列、统计（升级/重启不丢）
├── deploy.sh
└── ...
/usr/local/bin/sb-tg-push   ← 管理命令
/etc/systemd/system/sb-tg-push.service
```

---

## 工作原理

```
sb.sb/atom.xml ──轮询(默认60s)──▶ 解析最新50条 ──按 id 去重──▶ 版块/关键词过滤
                                                                  │
            Telegram 私聊 / 群 / 频道  ◀── Bot API sendMessage ◀── 待推送队列(data/state.json)
```

1. 每轮拉取 `https://sb.sb/atom.xml`，解析出帖子列表（新的在前）。
2. 帖子 `<id>`（即帖子链接，如 `https://sb.sb/t/30060/`）在状态文件里没见过 → 视为新帖。
3. 第一次运行只把现有帖子记成「基线」（不推送历史帖），之后新出现的才会推。
4. 新帖先经过过滤规则，再进入待推送队列，依次调用 Telegram Bot API 发送；发送成功才出队。
5. 发送失败会留在队列里下轮重试（连续失败 `maxAttempts` 次才放弃并记日志）；Telegram 返回 429 会按 `retry_after` 等待；sb.sb 拉取失败会指数退避（最长 15 分钟）。

---

## 部署前准备

### 1. 创建 Telegram Bot，拿 Bot Token

1. 在 Telegram 搜索 **@BotFather**，发送 `/newbot`
2. 按提示设置机器人显示名、用户名（用户名必须以 `bot` 结尾，例如 `my_sb_push_bot`）
3. 完成后 BotFather 会给你一串 Token：`123456789:AAFxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`

### 2. 准备 chat_id（推送到哪里）

部署脚本会引导你自动探测，不需要手动找。你只需要提前做一件事：

- **推给自己**：在 Telegram 搜索你刚建的机器人，点 **Start**，随便发一条消息（如 `/start`）
- **推到群组**：把机器人拉进群，然后在群里发一条消息
- **推到频道**：把机器人设为频道管理员（需要有发消息权限），然后在频道里发一条消息

> 手动查 chat_id 也可以用别的办法：把机器人拉进群后看群信息，群/超级群/频道的 chat_id 一般是 `-100` 开头的数字。

### 3. VPS 要求

| 项目 | 要求 |
| --- | --- |
| 系统 | Linux（x86_64 或 arm64），root / sudo 权限 |
| 内存 | 128 MB 就够（Node 进程常驻约 30–50 MB） |
| 网络 | **能访问 `https://sb.sb` 和 `https://api.telegram.org`** |
| 权限 | 建议 80/443 都不用开放，本服务只主动往外发请求 |

> ⚠️ 如果 VPS 在中国大陆，可能有两个坑：
> 1. `sb.sb` 对部分地区 IP 返回 **HTTP 403**（部署脚本的预检会直接提示）→ 换一台海外 VPS；
> 2. 连不上 `api.telegram.org` → 换 VPS，或在 `config.json` 里把 `telegram.apiBase` 改成可用的 Telegram Bot API 反代地址。

---

## 一键部署

### 方式 A：把项目目录传到 VPS 后本地部署（推荐）

```bash
# 在本机把目录传到 VPS（Windows 可用 scp / WinSCP / FinalShell 等）
scp -r 论坛TG推送 root@你的VPS_IP:/root/

# 登录 VPS
ssh root@你的VPS_IP
cd /root/论坛TG推送
sudo bash deploy.sh
```

脚本会依次执行：

1. 检查系统环境（Linux、root、Node.js —— 没有会自动下载安装 Node.js v22）
2. 拷贝程序到 `/opt/sb-tg-push`（**保留已有 `config.json` 和 `data/`**）
3. 交互式引导填写 **Bot Token** → 自动探测 / 粘贴 **chat_id** → 可选轮询间隔
4. **预检**：检查 `sb.sb/atom.xml` 能否访问 → 调 Telegram `getMe` 校验 Token → 发一条测试消息到你填的 chat_id
5. 写入 systemd 服务 `sb-tg-push` 并启动、设为开机自启（没有 systemd 的容器环境会自动退回 `nohup` 后台运行）
6. 安装管理命令 `/usr/local/bin/sb-tg-push`

> 预检任何一步失败，脚本都会停下来并说明原因，不会带着坏配置启动服务。修好后**重新执行 `sudo bash deploy.sh`** 即可，已填的配置会保留。

### 方式 B：托管到 GitHub 后一行命令安装

先把本目录推到一个 GitHub 仓库（建议**公开仓库**，私有仓库 curl 拉不了），然后：

```bash
curl -fsSL https://raw.githubusercontent.com/ZengHuuu/SB_TG_Push/main/deploy.sh \
  | sudo SB_TG_REPO=ZengHuuu/SB_TG_Push bash
```

### 方式 C：完全非交互部署（参数 / 环境变量）

```bash
sudo bash deploy.sh --token '123456789:AAFxxxxxxxx' --chat-id '123456789' --interval 60

# 或者用环境变量
sudo TG_BOT_TOKEN='123456789:AAFxxxxxxxx' TG_CHAT_IDS='123456789,-1001234567890' bash deploy.sh

# 可选参数
#   --dir /opt/sb-tg-push     安装目录
#   --chat-id 可重复传，或用逗号分隔多个 chat_id
#   --skip-test               跳过部署前的连通性预检
#   --node-version v22.12.0   自动安装 Node.js 时的版本
```

### 卸载 / 升级

```bash
# 升级：更新项目文件后重新执行 deploy.sh（保留 config.json 与 data/state.json）
sudo bash deploy.sh

# 彻底卸载（默认安装目录 /opt/sb-tg-push）
sudo bash /opt/sb-tg-push/deploy.sh --uninstall

# 如果安装时用了 --dir 自定义目录，卸载时带上同一个 --dir（例如 --dir /srv/sb-tg-push）
sudo bash /srv/sb-tg-push/deploy.sh --uninstall --dir /srv/sb-tg-push
```

---

## 部署后的日常管理

部署完成后，任意位置执行 `sb-tg-push` 命令：

| 命令 | 作用 |
| --- | --- |
| `sb-tg-push logs` | 实时查看日志（`Ctrl+C` 退出） |
| `sb-tg-push status` | 查看服务运行状态 + 推送统计（已记录帖数 / 待推送 / 累计推送） |
| `sb-tg-push stop` | 停止推送 |
| `sb-tg-push start` | 启动推送 |
| `sb-tg-push restart` | 重启（**改完 `config.json` 后必须执行**） |
| `sb-tg-push test` | 发一条 Telegram 测试消息，验证 Token 和 chat_id |
| `sb-tg-push preview` | 预览当前最新几条帖子的推送样式（不发送） |
| `sb-tg-push check` | 检查 `sb.sb/atom.xml` 能否访问、能解析出多少条 |
| `sb-tg-push chat-id` | 重新探测机器人的 chat_id |
| `sb-tg-push edit` | 编辑 `/opt/sb-tg-push/config.json` |

对应的 systemd 命令：`systemctl status sb-tg-push`、`systemctl restart sb-tg-push`、`journalctl -u sb-tg-push -f`。

> 用非 root 账号登录 VPS 时，直接执行 `sb-tg-push ...` 会自动通过 `sudo` 提权（因为 `config.json` 和 `data/` 只允许 root 和运行用户读取）。

---

## 配置文件说明（`/opt/sb-tg-push/config.json`）

```json
{
  "telegram": {
    "botToken": "123456789:AAFxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "chatIds": ["123456789"],
    "apiBase": "https://api.telegram.org",
    "disablePreview": false
  },
  "feed": {
    "url": "https://sb.sb/atom.xml",
    "intervalSec": 60,
    "timeoutSec": 20,
    "userAgent": "Mozilla/5.0 ..."
  },
  "filter": {
    "includeForums": [],
    "excludeForums": [],
    "includeKeywords": [],
    "excludeKeywords": []
  },
  "behavior": {
    "pushExistingOnFirstRun": false,
    "firstRunPushCount": 0,
    "summaryMaxLength": 180,
    "maxAttempts": 8,
    "stateFile": "data/state.json",
    "logFile": ""
  },
  "app": { "timeZone": "Asia/Shanghai" }
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `telegram.botToken` | — | 必填。@BotFather 给的 Bot Token |
| `telegram.chatIds` | `[]` | 必填。推送目标 chat_id，数组或逗号分隔字符串都行；多个会话都会收到 |
| `telegram.apiBase` | `https://api.telegram.org` | Telegram Bot API 地址；VPS 连不上官方地址时可改成反代 |
| `telegram.disablePreview` | `false` | `true` = 不显示链接预览卡片 |
| `feed.url` | `https://sb.sb/atom.xml` | 订阅源地址。也可用 `https://sb.sb/rss.xml`，或只订阅单个版块：`https://sb.sb/go/ai/atom.xml`（把 `ai` 换成版块 slug） |
| `feed.intervalSec` | `60` | 轮询间隔秒数，最小 15；不建议低于 30（可能触发 429） |
| `feed.timeoutSec` | `20` | 拉取订阅源的超时时间 |
| `feed.userAgent` | Chrome UA | 请求订阅源用的 User-Agent（保持默认即可） |
| `filter.includeForums` | `[]` | 只推这些版块，留空 = 全部。版块名见下方 |
| `filter.excludeForums` | `[]` | 排除这些版块（例如 `["水区"]`） |
| `filter.includeKeywords` | `[]` | 标题或摘要包含任一关键词才推（不区分大小写） |
| `filter.excludeKeywords` | `[]` | 标题或摘要包含任一关键词就不推 |
| `behavior.pushExistingOnFirstRun` | `false` | 首次运行时是否把最近的帖子也推一遍（默认不推历史帖） |
| `behavior.firstRunPushCount` | `0` | 首次运行推几条；`0` = 订阅源里全部（最多 50 条） |
| `behavior.summaryMaxLength` | `180` | 推送里摘要最多保留多少字，超出加 `…` |
| `behavior.maxAttempts` | `8` | 同一条帖子连续推送失败多少次后放弃（记错误日志） |
| `behavior.stateFile` | `data/state.json` | 状态文件（相对 `config.json` 所在目录） |
| `behavior.logFile` | `""` | 额外写一份日志文件；留空则只输出到 stdout（systemd 会收进 journal） |
| `app.timeZone` | `Asia/Shanghai` | 消息里的时间与日志使用的时区 |

**论坛版块名**（`includeForums` / `excludeForums` 里按这个名字精确填）：综合、AI、主机、域名、邮箱、推广、优惠、交易、拼车、分享、技术、硬件、游戏、水区、工作、投资、公告。

> 改完 `config.json` 后记得执行 `sudo sb-tg-push restart` 生效。
> 也可以不直接编辑文件，直接运行 `sudo sb-tg-push edit` 或 `sudo node /opt/sb-tg-push/sb-tg-push.js` 相关命令。

### 只推某几个版块示例

```json
"filter": {
  "includeForums": ["主机", "优惠", "域名"],
  "excludeForums": ["水区"],
  "includeKeywords": [],
  "excludeKeywords": ["抽奖"]
}
```

---

## 推送消息样式

实际推送中标题是可点击的加粗链接：

```
🆕 烧饼论坛新帖 · AI
极致隐蔽
👤 Yorlg  ·  2026-12-22 09:58

鼻子：很近。眼睛：很近是多近？ 🖼️

#烧饼论坛 #AI
```

- 第 1 行：版块名
- 第 2 行：帖子标题（`<a>` 链接到帖子）
- 第 3 行：作者 · 发布时间（按 `app.timeZone` 转成北京时间）
- 正文：帖子摘要（最多 `summaryMaxLength` 字；论坛里图片占位文件名会显示成 🖼️）
- 末尾：`#烧饼论坛 #版块` 话题标签，方便在 Telegram 里搜索

部署后可以用 `sb-tg-push preview` 看真实效果，`sb-tg-push test` 给手机发一条测试消息。

---

## 常见问题

**1. 部署预检报 `HTTP 403` / `HTTP 404`（订阅源检查不通过）**
这台 VPS 的 IP 被 `sb.sb` 的地区限制拦了（部分地区会返回 403 或 404，之前在本机测试时就会被拦）。换一台海外 VPS 再部署即可；用浏览器能正常打开 `https://sb.sb/atom.xml` 的网络一般都没问题。如果是 404 也顺便确认 `feed.url` 没写错。

**1.1 报证书 / SSL 错误（`self-signed certificate` 等）**
VPS 的 HTTPS 被拦截、系统时间不对或 CA 证书过旧。先执行 `apt update && apt install -y ca-certificates` 并校准系统时间（`date` 看一下）再重试；如果是机房网络强行做 HTTPS 劫持，需要换网络环境。

**2. 预检报 `401 Unauthorized` / `getMe` 失败**
Bot Token 不对或已失效。在 @BotFather 里重新复制（发 `/mybots` → 选机器人 → API Token），改 `config.json` 的 `telegram.botToken`，再 `sudo bash deploy.sh` 或 `sb-tg-push restart`。

**3. 报 `400 Bad Request: chat not found`**
chat_id 不对，或你还没在 Telegram 里给机器人发过 `/start`。先给机器人发一条消息，再执行 `sudo sb-tg-push chat-id` 看机器人能看到的会话，把对应的 `chat_id` 填进 `telegram.chatIds`，然后 `sudo sb-tg-push restart`。

**4. 报 `403 Forbidden: bot was blocked by the user` / `not enough rights`**
你在 Telegram 里把机器人屏蔽了，或机器人在频道/群里没有发消息权限。解除屏蔽；频道的话去频道成员里把机器人设为管理员（给发消息权限）。

**5. 报 `ENOTFOUND` / `ETIMEDOUT` / `请求超时`（连不上 api.telegram.org）**
VPS 到 Telegram 的网络不通。换 VPS，或把 `telegram.apiBase` 改成你能用到的 Telegram Bot API 反代地址（形如 `https://你的反代域名`，后面不要带 `/bot`）。

**6. 部署成功了，但一直没收到推送？**
- 首次运行只记录基线，**不推历史帖**；请等论坛出现新帖，或先执行 `sb-tg-push test` 验证通道正常。
- 想立刻看效果：`sb-tg-push preview`（只预览不发），或把 `behavior.pushExistingOnFirstRun` 改为 `true`、`firstRunPushCount` 改成 3，然后删掉 `/opt/sb-tg-push/data/state.json` 再 `sudo sb-tg-push restart`，会把最近 3 条推给你（之后恢复正常只推新帖）。
- 看日志：`sb-tg-push logs`；看状态：`sb-tg-push status`。

**7. 多久能收到？**
默认 60 秒轮询一次：新帖发出后一般 1 分钟内推送（订阅源本身也是分钟级更新）。`feed.intervalSec` 可以改小，最小 15 秒，但不建议低于 30 秒，避免被 sb.sb 限流（429）。

**8. 会不会漏推或重复推？**
- 已见帖子记录在 `data/state.json`（保留最近 2000 条），重启、重新部署都不会重复推。
- 推送失败的帖子留在队列里下轮重试，恢复后自动补发（连续失败 `maxAttempts` 次才会放弃）。
- 唯一会漏的情况：服务停了很久，期间论坛新帖超过 50 条（订阅源只保留最新 50 条），较早的那部分就进不了队列。

**9. 部署完成后，过一会才收到第一条新帖推送，正常吗？**
正常。新帖是「出现时」推送的，不是部署时把旧帖刷给你。用 `sb-tg-push test` 和 `sb-tg-push preview` 可以立刻验证配置是否正常。

**10. 改配置后不生效？**
`config.json` 只在启动时读一次，修改后执行 `sudo sb-tg-push restart`。

**11. 没有 systemd 的容器里怎么运行？**
部署脚本会自动用 `nohup` 后台运行并写 PID 文件，日志在 `/opt/sb-tg-push/data/service.log`；但容器重启后需要手动执行 `sb-tg-push start`。

**12. 我想只推某个版块 / 排除水区？**
见上文「只推某几个版块示例」，也可以把 `feed.url` 直接改成版块订阅源，例如 `https://sb.sb/go/ai/atom.xml`。

**13. 这个推送会不会在论坛发帖或回复？**
不会。它只读取公开的 Atom 订阅源，然后往你自己的 Telegram 发消息，不携带任何 Cookie、不登录论坛账号。

---

## 手动运行（不装 systemd / 本机调试）

```bash
cp config.example.json config.json      # 填 botToken 和 chatIds
node sb-tg-push.js --check             # 检查订阅源
node sb-tg-push.js --preview 3         # 预览 3 条消息样式
node sb-tg-push.js --test              # 发 Telegram 测试消息
node sb-tg-push.js --chat-id           # 探测 chat_id
node sb-tg-push.js --once --dry-run    # 只跑一轮、不真发（调试）
node sb-tg-push.js                     # 常驻运行（Ctrl+C 退出）
```

配合 cron 也可以不用常驻进程（不推荐，仅备选）：`* * * * * cd /opt/sb-tg-push && node sb-tg-push.js --once >> data/cron.log 2>&1`

---

## 许可

MIT License，详见 [LICENSE](./LICENSE)。