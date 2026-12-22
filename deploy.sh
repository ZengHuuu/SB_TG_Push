#!/usr/bin/env bash
# ============================================================
# 烧饼论坛（sb.sb）新帖 → Telegram 推送  一键部署脚本（Linux）
#
# 用法（任选其一）：
#   1) 在项目目录里直接执行：      sudo bash deploy.sh
#   2) 从 GitHub 一键执行：        curl -fsSL https://raw.githubusercontent.com/ZengHuuu/SB_TG_Push/main/deploy.sh | sudo SB_TG_REPO=ZengHuuu/SB_TG_Push bash
#   3) 带参数一键部署：            sudo bash deploy.sh --token '123456:AAF...' --chat-id '123456789' --interval 60
#   4) 卸载：                      sudo bash deploy.sh --uninstall [--yes]
#
# 特性：可重复执行（升级时覆盖程序文件，保留 config.json 和 data/ 里的推送状态）；
#       安装 systemd 服务开机自启（无 systemd 时退回 nohup 后台运行）；
#       自动安装 Node.js ≥ 18；自动生成管理命令 sb-tg-push；
#       部署前自动检查 sb.sb 订阅源和 Telegram 连通性，出问题给出明确原因。
# ============================================================
set -euo pipefail

SERVICE_NAME="sb-tg-push"
SERVICE_USER="sbtg"
NODE_ROOT="/opt/nodejs"
NODE_VERSION="${SB_TG_NODE_VERSION:-v22.12.0}"
INSTALL_DIR="${SB_TG_DIR:-/opt/sb-tg-push}"
REPO="${SB_TG_REPO:-}"
BRANCH="${SB_TG_BRANCH:-main}"
ACTION="install"
ASSUME_YES="${SB_TG_YES:-0}"
SKIP_TEST="${SB_TG_SKIP_TEST:-0}"
ARG_TOKEN="${TG_BOT_TOKEN:-}"
ARG_CHATS="${TG_CHAT_IDS:-}"
ARG_INTERVAL="${SB_TG_INTERVAL:-}"
DOWNLOADER=""
NODE_BIN=""
SOURCE_DIR=""
USE_SYSTEMD=0
TMP_DIR=""
CAN_PROMPT=0

# ---------- 输出 ----------
if [ -t 1 ]; then
  C_R="\033[31m"; C_G="\033[32m"; C_Y="\033[33m"; C_B="\033[36m"; C_0="\033[0m"
else
  C_R=""; C_G=""; C_Y=""; C_B=""; C_0=""
fi
info() { printf "${C_B}[信息]${C_0} %s\n" "$*"; }
ok()   { printf "${C_G}[成功]${C_0} %s\n" "$*"; }
warn() { printf "${C_Y}[注意]${C_0} %s\n" "$*" >&2; }
die()  { printf "${C_R}[失败]${C_0} %s\n" "$*" >&2; exit 1; }

cleanup() { if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi; }
trap cleanup EXIT

usage() {
  cat <<EOF
烧饼论坛（sb.sb）新帖 → Telegram 推送 一键部署脚本

用法：sudo bash deploy.sh [选项]

选项：
  --dir <目录>           安装目录（默认 /opt/sb-tg-push，也可用环境变量 SB_TG_DIR）
  --repo <owner/repo>    GitHub 仓库（通过 curl | bash 远程安装时必填，也可用 SB_TG_REPO）
  --branch <分支>        GitHub 分支（默认 main）
  --token <Bot Token>    Telegram Bot Token（@BotFather 获取；也可用环境变量 TG_BOT_TOKEN）
  --chat-id <chat_id>    推送目标 chat_id，多个用英文逗号分隔（也可用环境变量 TG_CHAT_IDS）
  --interval <秒>        轮询间隔秒数，最小 15，默认 60（也可用环境变量 SB_TG_INTERVAL）
  --node-version <vX.Y.Z> 需要自动安装时的 Node.js 版本（默认 v22.12.0）
  --skip-test            跳过部署前的订阅源 / Telegram 连通性检查
  --uninstall            卸载服务、程序与数据
  --yes                  卸载或提示时直接确认（非交互模式使用）
  -h, --help             显示本帮助
EOF
}

# ---------- 参数解析 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --dir)          [ $# -ge 2 ] || die "--dir 需要一个目录"; INSTALL_DIR="$2"; shift 2 ;;
    --repo)         [ $# -ge 2 ] || die "--repo 需要 owner/repo"; REPO="$2"; shift 2 ;;
    --branch)       [ $# -ge 2 ] || die "--branch 需要分支名"; BRANCH="$2"; shift 2 ;;
    --token)        [ $# -ge 2 ] || die "--token 需要 Bot Token"; ARG_TOKEN="$2"; shift 2 ;;
    --chat-id)      [ $# -ge 2 ] || die "--chat-id 需要 chat_id"; ARG_CHATS="${ARG_CHATS:+${ARG_CHATS},}$2"; shift 2 ;;
    --interval)     [ $# -ge 2 ] || die "--interval 需要秒数"; ARG_INTERVAL="$2"; shift 2 ;;
    --node-version) [ $# -ge 2 ] || die "--node-version 需要版本号"; NODE_VERSION="$2"; shift 2 ;;
    --skip-test)    SKIP_TEST=1; shift ;;
    --uninstall)    ACTION="uninstall"; shift ;;
    --yes|-y)       ASSUME_YES=1; shift ;;
    -h|--help)      usage; exit 0 ;;
    *)              usage; die "未知参数：$1" ;;
  esac
done

INSTALL_DIR="${INSTALL_DIR%/}"
[ -n "$INSTALL_DIR" ] || die "安装目录不能为空"
case "$INSTALL_DIR" in
  /*) ;;
  *) die "安装目录必须是绝对路径（以 / 开头）：$INSTALL_DIR" ;;
esac

if [ -n "$ARG_INTERVAL" ]; then
  case "$ARG_INTERVAL" in
    ''|*[!0-9]*) die "--interval 必须是整数秒：$ARG_INTERVAL" ;;
  esac
  if [ "$ARG_INTERVAL" -lt 15 ]; then die "--interval 不能小于 15 秒（避免请求 sb.sb 太频繁）：$ARG_INTERVAL"; fi
fi

# ---------- 交互读取（兼容 curl | sudo bash：从 /dev/tty 读） ----------
if [ -t 0 ]; then
  CAN_PROMPT=1
elif (: < /dev/tty) 2>/dev/null; then
  CAN_PROMPT=1
fi
ask() {
  local __ans=""
  if [ -t 0 ]; then
    read -r -p "$1" __ans || true
  else
    read -r -p "$1" __ans < /dev/tty || true
  fi
  printf '%s' "$__ans"
}

validate_chats() {
  local IFS=',' part
  for part in $1; do
    [ -n "$part" ] || continue
    if ! printf '%s' "$part" | grep -Eq '^(-?[0-9]{5,}|@[A-Za-z0-9_]{4,})$'; then
      return 1
    fi
  done
  return 0
}
if [ -n "$ARG_CHATS" ] && ! validate_chats "$ARG_CHATS"; then
  die "--chat-id 格式不对：$ARG_CHATS（应为纯数字，群/频道一般是 -100 开头；多个用英文逗号分隔）"
fi
if [ -n "$ARG_TOKEN" ]; then
  ARG_TOKEN="$(printf '%s' "$ARG_TOKEN" | tr -d '[:space:]')"
  if ! printf '%s' "$ARG_TOKEN" | grep -Eq '^[0-9]{5,}:[A-Za-z0-9_-]{20,}$'; then
    die "--token 格式不对：应为 123456789:AAF... 这种“数字:一长串字符”的格式（请从 @BotFather 重新复制）"
  fi
fi

# ---------- 基础环境检查 ----------
[ "$(uname -s)" = "Linux" ] || die "本脚本仅支持 Linux（当前系统：$(uname -s)）"
[ "$(id -u)" -eq 0 ] || die "请使用 root 权限运行：sudo bash deploy.sh"

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  USE_SYSTEMD=1
fi

# 脚本所在目录（通过管道执行时为空）
SCRIPT_PATH="${BASH_SOURCE[0]:-}"
if [ -n "$SCRIPT_PATH" ] && [ -f "$SCRIPT_PATH" ]; then
  SOURCE_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
fi

# ---------- 停止已有进程（无 systemd 时的 nohup 兜底） ----------
stop_nohup() {
  local pidfile="$INSTALL_DIR/data/service.pid" pid i
  if [ ! -f "$pidfile" ]; then return 0; fi
  pid="$(cat "$pidfile" 2>/dev/null || true)"
  if [ -n "$pid" ] && [ -d "/proc/$pid" ] && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "sb-tg-push.js"; then
    kill "$pid" 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10; do
      [ -d "/proc/$pid" ] || break
      sleep 1
    done
    if [ -d "/proc/$pid" ]; then kill -9 "$pid" 2>/dev/null || true; fi
  fi
  rm -f "$pidfile"
  return 0
}

start_nohup() {
  stop_nohup
  local pidfile="$INSTALL_DIR/data/service.pid" log="$INSTALL_DIR/data/service.log"
  mkdir -p "$INSTALL_DIR/data"
  nohup "$NODE_BIN" "$INSTALL_DIR/sb-tg-push.js" --config "$INSTALL_DIR/config.json" >> "$log" 2>&1 &
  echo $! > "$pidfile"
  sleep 2
  if kill -0 "$(cat "$pidfile")" 2>/dev/null; then
    ok "服务已在后台运行（nohup，PID $(cat "$pidfile")），日志：$log"
  else
    rm -f "$pidfile"
    tail -n 30 "$log" 2>/dev/null >&2 || true
    die "后台启动失败（详见上方日志）。"
  fi
}

# ---------- 卸载 ----------
do_uninstall() {
  if [ "$ASSUME_YES" != "1" ]; then
    if [ "$CAN_PROMPT" = "1" ]; then
      local ans
      ans="$(ask "将停止并删除服务 ${SERVICE_NAME}、管理命令 /usr/local/bin/sb-tg-push 和目录 ${INSTALL_DIR}（含 config.json 与推送状态）。确认卸载？[y/N] ")"
      case "$ans" in y|Y|yes|YES) ;; *) info "已取消卸载"; exit 0 ;; esac
    else
      die "卸载需要确认：非交互模式请追加 --yes"
    fi
  fi
  if [ "$USE_SYSTEMD" = "1" ]; then
    systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    systemctl disable "$SERVICE_NAME" 2>/dev/null || true
    rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
    systemctl daemon-reload 2>/dev/null || true
  fi
  stop_nohup
  rm -f /usr/local/bin/sb-tg-push
  rm -rf "$INSTALL_DIR"
  ok "已卸载：服务、/usr/local/bin/sb-tg-push 和 ${INSTALL_DIR} 均已删除"
  exit 0
}

if [ "$ACTION" = "uninstall" ]; then
  do_uninstall
fi

# ---------- 下载工具 ----------
ensure_downloader() {
  if [ -n "$DOWNLOADER" ]; then return 0; fi
  if command -v curl >/dev/null 2>&1; then DOWNLOADER="curl"; return 0; fi
  if command -v wget >/dev/null 2>&1; then DOWNLOADER="wget"; return 0; fi
  info "未找到 curl / wget，尝试自动安装 curl…"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq >/dev/null 2>&1 || true
    apt-get install -y -qq curl ca-certificates >/dev/null 2>&1 || true
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q curl ca-certificates >/dev/null 2>&1 || true
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q curl ca-certificates >/dev/null 2>&1 || true
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache curl ca-certificates >/dev/null 2>&1 || true
  fi
  if command -v curl >/dev/null 2>&1; then DOWNLOADER="curl"; return 0; fi
  if command -v wget >/dev/null 2>&1; then DOWNLOADER="wget"; return 0; fi
  die "系统里既没有 curl 也没有 wget，请先安装其中一个（如 apt install -y curl）后重试"
}

# fetch_file <url> <输出文件> [超时秒]
fetch_file() {
  local url="$1" out="$2" tmo="${3:-300}"
  if [ "$DOWNLOADER" = "curl" ]; then
    curl -fSL --connect-timeout 15 --max-time "$tmo" -o "$out" "$url"
  else
    wget -q -T 15 -t 2 -O "$out" "$url"
  fi
}

# ---------- 获取源代码 ----------
resolve_source() {
  if [ -n "$SOURCE_DIR" ] && [ -f "$SOURCE_DIR/sb-tg-push.js" ] && [ -f "$SOURCE_DIR/deploy.sh" ]; then
    ok "使用本地项目目录：$SOURCE_DIR"
    return 0
  fi
  if [ -z "$REPO" ]; then
    die "没有在脚本旁边找到项目文件（sb-tg-push.js）。通过 curl | bash 远程安装时请指定仓库：sudo SB_TG_REPO=ZengHuuu/SB_TG_Push bash deploy.sh，或直接加 --repo ZengHuuu/SB_TG_Push；也可以先 git clone 仓库后进入目录执行 sudo bash deploy.sh"
  fi
  ensure_downloader
  TMP_DIR="$(mktemp -d)"
  local url="https://github.com/${REPO}/archive/refs/heads/${BRANCH}.tar.gz"
  info "从 GitHub 下载源码：$url"
  fetch_file "$url" "$TMP_DIR/src.tar.gz" 300 || die "下载失败：$url（请确认仓库已推送到 GitHub、仓库为公开、分支名正确）"
  tar -xzf "$TMP_DIR/src.tar.gz" -C "$TMP_DIR" || die "源码压缩包解压失败"
  local top
  top="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [ -n "$top" ] || top="$TMP_DIR"
  [ -f "$top/sb-tg-push.js" ] || die "下载的仓库里没有 sb-tg-push.js：${REPO}@${BRANCH}"
  SOURCE_DIR="$top"
  ok "已获取源码：${REPO}@${BRANCH}"
}

# ---------- Node.js ----------
node_major() {
  local v
  v="$("$1" -v 2>/dev/null || true)"
  v="${v#v}"
  v="${v%%.*}"
  case "$v" in ''|*[!0-9]*) echo "" ;; *) echo "$v" ;; esac
}

ensure_node() {
  local existing major
  existing="$(command -v node 2>/dev/null || true)"
  if [ -n "$existing" ]; then
    major="$(node_major "$existing")"
    if [ -n "$major" ] && [ "$major" -ge 18 ]; then
      NODE_BIN="$existing"
      ok "使用系统已有的 Node.js $("$existing" -v)（$existing）"
      return 0
    fi
    warn "系统已有 Node.js $("$existing" -v 2>/dev/null || echo 版本未知) 低于 18，将在 $NODE_ROOT 单独安装 Node.js $NODE_VERSION（不影响系统原有版本）"
  fi

  if [ -z "$NODE_BIN" ] && [ -x "$NODE_ROOT/node-${NODE_VERSION}-linux-x64/bin/node" ] && [ "$(uname -m)" = "x86_64" ]; then
    NODE_BIN="$NODE_ROOT/node-${NODE_VERSION}-linux-x64/bin/node"
  fi
  if [ -z "$NODE_BIN" ] && [ -x "$NODE_ROOT/node-${NODE_VERSION}-linux-arm64/bin/node" ] && [ "$(uname -m)" = "aarch64" ]; then
    NODE_BIN="$NODE_ROOT/node-${NODE_VERSION}-linux-arm64/bin/node"
  fi
  if [ -n "$NODE_BIN" ]; then
    ln -sf "$NODE_BIN" /usr/local/bin/node
    if [ -x "$(dirname "$NODE_BIN")/npm" ]; then ln -sf "$(dirname "$NODE_BIN")/npm" /usr/local/bin/npm; fi
    ok "使用已下载的 Node.js $("$NODE_BIN" -v)（$NODE_BIN）"
    return 0
  fi

  ensure_downloader
  local arch file dir tar got base
  case "$(uname -m)" in
    x86_64|amd64)  arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    *) die "不支持的 CPU 架构：$(uname -m)（脚本只提供 x86_64 / arm64 的 Node.js 包，请手动安装 Node.js ≥ 18 后重试）" ;;
  esac
  file="node-${NODE_VERSION}-linux-${arch}.tar.gz"
  dir="$NODE_ROOT/node-${NODE_VERSION}-linux-${arch}"
  tar="$NODE_ROOT/node-download.tar.gz"
  mkdir -p "$NODE_ROOT"
  got=0
  for base in "https://nodejs.org/dist" "https://npmmirror.com/mirrors/node"; do
    info "下载 Node.js $NODE_VERSION（${base}）…"
    if fetch_file "${base}/${NODE_VERSION}/${file}" "$tar" 600 && [ -s "$tar" ]; then got=1; break; fi
    warn "从 ${base} 下载失败，尝试下一个镜像…"
  done
  if [ "$got" != "1" ]; then
    die "Node.js 下载失败：请检查 VPS 能否访问外网（nodejs.org / npmmirror.com），或手动安装 Node.js ≥ 18（如 apt install -y nodejs 或使用 nvm）后重新运行本脚本"
  fi
  tar -xzf "$tar" -C "$NODE_ROOT" || die "Node.js 压缩包解压失败"
  rm -f "$tar"
  [ -x "$dir/bin/node" ] || die "Node.js 安装异常：$dir/bin/node 不存在"
  NODE_BIN="$dir/bin/node"
  ln -sf "$NODE_BIN" /usr/local/bin/node
  if [ -x "$dir/bin/npm" ]; then ln -sf "$dir/bin/npm" /usr/local/bin/npm; fi
  if [ -x "$dir/bin/npx" ]; then ln -sf "$dir/bin/npx" /usr/local/bin/npx; fi
  ok "已安装 Node.js $("$NODE_BIN" -v) 到 $dir"
}

# ---------- 系统用户 ----------
ensure_user() {
  if ! getent group "$SERVICE_USER" >/dev/null 2>&1; then
    groupadd --system "$SERVICE_USER" >/dev/null 2>&1 || die "创建用户组 $SERVICE_USER 失败"
  fi
  if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
    local nologin
    nologin="$(command -v nologin 2>/dev/null || echo /sbin/nologin)"
    useradd --system --gid "$SERVICE_USER" --no-create-home --home-dir "$INSTALL_DIR" --shell "$nologin" "$SERVICE_USER" >/dev/null 2>&1 \
      || die "创建系统用户 $SERVICE_USER 失败"
    ok "已创建系统用户 $SERVICE_USER（无登录权限，仅用于运行推送服务）"
  fi
}

# ---------- 复制程序文件（保留 config.json 和 data/） ----------
install_files() {
  local f
  [ -f "$SOURCE_DIR/sb-tg-push.js" ] || die "缺少必要文件：sb-tg-push.js"
  [ -f "$SOURCE_DIR/config.example.json" ] || die "缺少必要文件：config.example.json"
  install -d -m 755 "$INSTALL_DIR"
  install -d -m 750 "$INSTALL_DIR/data"
  for f in sb-tg-push.js package.json config.example.json README.md LICENSE deploy.sh sb-tg-push-ctl.sh; do
    if [ -f "$SOURCE_DIR/$f" ]; then
      install -m 644 "$SOURCE_DIR/$f" "$INSTALL_DIR/$f"
    fi
  done
  chmod 755 "$INSTALL_DIR/deploy.sh" "$INSTALL_DIR/sb-tg-push.js"
  chown -R "$SERVICE_USER":"$SERVICE_USER" "$INSTALL_DIR/data"
  chmod 750 "$INSTALL_DIR/data"
  ok "程序文件已安装到 $INSTALL_DIR（config.json 和 data/ 保持不变）"
}

# ---------- 配置文件读写（用 Node 处理 JSON，避免引号转义问题） ----------
CONFIG=""

cfg_get() {
  CFG_FILE="$CONFIG" CFG_KEY="$1" "$NODE_BIN" - <<'NODE'
const fs = require('fs');
let v = JSON.parse(fs.readFileSync(process.env.CFG_FILE, 'utf8'));
for (const k of String(process.env.CFG_KEY || '').split('.')) v = (v == null ? v : v[k]);
if (Array.isArray(v)) v = v.join(',');
process.stdout.write(v == null ? '' : String(v));
NODE
}

# merge_config <token> <chatIds> <interval>：空字符串表示该项不改
merge_config() {
  CFG_FILE="$CONFIG" IN_TOKEN="$1" IN_CHATS="$2" IN_INTERVAL="$3" "$NODE_BIN" - <<'NODE'
const fs = require('fs');
const f = process.env.CFG_FILE;
const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
cfg.telegram = cfg.telegram || {};
cfg.feed = cfg.feed || {};
if (process.env.IN_TOKEN) cfg.telegram.botToken = process.env.IN_TOKEN.trim();
if (process.env.IN_CHATS) {
  cfg.telegram.chatIds = process.env.IN_CHATS.split(/[,\s，;；]+/).map((s) => s.trim()).filter(Boolean);
}
if (process.env.IN_INTERVAL) cfg.feed.intervalSec = Number(process.env.IN_INTERVAL);
fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
NODE
}

configure() {
  local token chats
  CONFIG="$INSTALL_DIR/config.json"
  if [ ! -f "$CONFIG" ]; then
    install -m 600 "$INSTALL_DIR/config.example.json" "$CONFIG"
  fi
  merge_config "$ARG_TOKEN" "$ARG_CHATS" "$ARG_INTERVAL"

  token="$(cfg_get telegram.botToken)"
  if [ -z "$token" ]; then
    if [ "$CAN_PROMPT" = "1" ]; then
      echo
      info "首次配置 (1/2)：Telegram Bot Token"
      echo "  获取方式：在 Telegram 搜索 @BotFather → 发送 /newbot → 按提示创建机器人 →"
      echo "  复制它返回的 Token（形如 123456789:AAFxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx）"
      while :; do
        token="$(ask '  请粘贴 Bot Token：')"
        token="$(printf '%s' "$token" | tr -d '[:space:]')"
        if [ -z "$token" ]; then warn "Token 不能为空，请重新输入"; continue; fi
        if ! printf '%s' "$token" | grep -Eq '^[0-9]{5,}:[A-Za-z0-9_-]{20,}$'; then
          warn "Token 格式不像 @BotFather 发的（应为 数字:一长串字符），请检查后重新输入"
          continue
        fi
        break
      done
      merge_config "$token" "" ""
    else
      die "还没有配置 Bot Token。交互式运行本脚本会提示输入；非交互部署请用 --token '123456789:AAF...' 或环境变量 TG_BOT_TOKEN 传入。"
    fi
  fi

  chats="$(cfg_get telegram.chatIds)"
  if [ -z "$chats" ]; then
    if [ "$CAN_PROMPT" = "1" ]; then
      echo
      info "首次配置 (2/2)：推送到哪个 Telegram 会话（chat_id）"
      echo "  1) 打开 Telegram，搜索你刚创建的机器人，点 Start 发一条消息（如 /start）；"
      echo "  2) 想推到群或频道：先把机器人拉进群（或设为频道管理员），再在群里发一条消息；"
      ask "  完成上述步骤后按回车，程序会自动探测 chat_id…" >/dev/null
      echo "  —— 自动探测结果 ——"
      "$NODE_BIN" "$INSTALL_DIR/sb-tg-push.js" --chat-id --config "$CONFIG" || true
      echo "  ————————————"
      while :; do
        chats="$(ask '  请粘贴要推送的 chat_id（多个用英文逗号分隔）：')"
        chats="$(printf '%s' "$chats" | tr -d '[:space:]')"
        if [ -z "$chats" ]; then
          warn "chat_id 不能为空。若上面列表为空，请先在 Telegram 给机器人发一条消息，再重新运行本脚本"
          continue
        fi
        if ! validate_chats "$chats"; then
          warn "chat_id 格式不对（应为纯数字，群/频道一般是 -100 开头），请检查后重新输入"
          continue
        fi
        break
      done
      merge_config "" "$chats" ""
    else
      die "还没有配置 chat_id。非交互部署请用 --chat-id '123456789'（多个用逗号分隔）或环境变量 TG_CHAT_IDS 传入；也可以先带 --token 运行本脚本保存 Token，再手动执行：node ${INSTALL_DIR}/sb-tg-push.js --chat-id --config ${INSTALL_DIR}/config.json 查看 chat_id。"
    fi
  fi

  chown root:"$SERVICE_USER" "$CONFIG" 2>/dev/null || true
  chmod 640 "$CONFIG"
  ok "配置已保存：$CONFIG（权限 640，仅 root 和运行用户可读）"
}

# ---------- 安装前预检 ----------
preflight() {
  if [ "$SKIP_TEST" = "1" ]; then
    warn "已跳过部署前预检（--skip-test），服务将直接启动。"
    return 0
  fi
  echo
  info "预检 1/2：检查能否访问 sb.sb 订阅源…"
  if ! "$NODE_BIN" "$INSTALL_DIR/sb-tg-push.js" --check --config "$CONFIG"; then
    die "订阅源检查失败（详见上方输出）。常见原因：① 这台 VPS 的 IP 被 sb.sb 地区限制（返回 HTTP 403/404）→ 需要换一台海外 VPS 部署；② VPS 无法解析/连接外网 → 检查 DNS 与网络；③ 证书/SSL 报错 → 执行 apt update && apt install -y ca-certificates 并校准系统时间。修好后重新运行本脚本即可（已填的配置会保留）。"
  fi
  echo
  info "预检 2/2：校验 Bot Token 并发送 Telegram 测试消息…"
  if ! "$NODE_BIN" "$INSTALL_DIR/sb-tg-push.js" --test --config "$CONFIG"; then
    die "Telegram 测试失败（详见上方输出）。请检查：① Bot Token 是否正确；② 是否已经在 Telegram 里给机器人发过 /start 并填对 chat_id；③ VPS 能否访问 api.telegram.org。修好后重新运行本脚本即可（已填的配置会保留）。"
  fi
}

# ---------- systemd / 管理命令 ----------
write_systemd_unit() {
  local unit="/etc/systemd/system/${SERVICE_NAME}.service"
  local protect_home="ProtectHome=true"
  case "$INSTALL_DIR" in
    /root/*|/root|/home/*) protect_home="" ;;
  esac
  cat > "$unit" <<EOF
[Unit]
Description=Shuabing Forum (sb.sb) New Post to Telegram Push
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${INSTALL_DIR}
Environment=NODE_ENV=production
ExecStart=${NODE_BIN} ${INSTALL_DIR}/sb-tg-push.js --config ${CONFIG}
Restart=always
RestartSec=10
KillMode=mixed
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
${protect_home}

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "$unit"
}

install_ctl() {
  local src=""
  if [ -f "$SOURCE_DIR/sb-tg-push-ctl.sh" ]; then src="$SOURCE_DIR/sb-tg-push-ctl.sh"; fi
  if [ -z "$src" ] && [ -f "$INSTALL_DIR/sb-tg-push-ctl.sh" ]; then src="$INSTALL_DIR/sb-tg-push-ctl.sh"; fi
  [ -n "$src" ] || { warn "缺少 sb-tg-push-ctl.sh，跳过安装管理命令 sb-tg-push（不影响推送服务）"; return 0; }
  sed -e "s|__APP_DIR__|${INSTALL_DIR}|g" \
      -e "s|__NODE_BIN__|${NODE_BIN}|g" \
      -e "s|__SERVICE_NAME__|${SERVICE_NAME}|g" \
      -e "s|__USE_SYSTEMD__|${USE_SYSTEMD}|g" \
      "$src" > /usr/local/bin/sb-tg-push
  chmod 755 /usr/local/bin/sb-tg-push
  ok "已安装管理命令：sb-tg-push（执行 sb-tg-push help 查看用法）"
}

# ============================================================
# 主流程
# ============================================================
info "开始安装：烧饼论坛新帖 → Telegram 推送"

resolve_source
ensure_node
ensure_user

# 升级时先停掉旧进程，避免新旧版本同时轮询
if [ "$USE_SYSTEMD" = "1" ] && [ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]; then
  systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
fi
stop_nohup

install_files
configure
preflight
install_ctl

if [ "$USE_SYSTEMD" = "1" ]; then
  write_systemd_unit
  systemctl daemon-reload
  systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
  systemctl restart "$SERVICE_NAME"
  sleep 2
  if ! systemctl is-active --quiet "$SERVICE_NAME"; then
    warn "服务没有正常启动，最近日志："
    journalctl -u "$SERVICE_NAME" -n 40 --no-pager || true
    die "服务启动失败（详见上方日志）。排查后可执行 sudo bash ${INSTALL_DIR}/deploy.sh 重新部署。"
  fi
  ok "systemd 服务 ${SERVICE_NAME} 已启动并设为开机自启"
else
  start_nohup
  warn "当前系统没有 systemd（容器环境？），已用 nohup 在后台运行；服务器重启后需要手动执行 sb-tg-push start。"
fi

echo
ok "部署完成！"
echo
echo "  安装目录：$INSTALL_DIR"
echo "  配置文件：$CONFIG"
if [ "$USE_SYSTEMD" = "1" ]; then
  echo "  运行状态：systemd 服务 ${SERVICE_NAME}（运行中，开机自启）"
else
  echo "  运行状态：nohup 后台进程（PID $(cat "$INSTALL_DIR/data/service.pid" 2>/dev/null || echo '-')）"
fi
echo
echo "常用命令："
echo "  sb-tg-push logs      查看实时日志（Ctrl+C 退出）"
echo "  sb-tg-push status    查看服务状态与推送统计"
echo "  sb-tg-push restart   修改 config.json 后重启生效"
echo "  sb-tg-push test      发一条 Telegram 测试消息"
echo "  sb-tg-push preview   预览推送消息样式"
echo "  sb-tg-push chat-id   重新探测 chat_id"
echo "  sb-tg-push stop      停止推送"
echo
echo "首次运行只记录基线：从现在起出现的新帖才会推送，历史帖不会刷屏。"
echo "彻底卸载：sudo bash ${INSTALL_DIR}/deploy.sh --uninstall --dir ${INSTALL_DIR}"