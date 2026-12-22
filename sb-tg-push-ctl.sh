#!/usr/bin/env bash
# ============================================================
# 烧饼论坛新帖 → Telegram 推送 · 管理命令
# 由 deploy.sh 安装为 /usr/local/bin/sb-tg-push（会替换下面的占位符）
#
# 用法：sb-tg-push <logs|status|start|stop|restart|check|preview|test|chat-id|edit|help>
# ============================================================
set -u

APP_DIR="${SB_TG_HOME:-__APP_DIR__}"
NODE_BIN="${SB_TG_NODE:-__NODE_BIN__}"
CONFIG="$APP_DIR/config.json"
SCRIPT="$APP_DIR/sb-tg-push.js"
SERVICE="__SERVICE_NAME__"
USE_SYSTEMD="__USE_SYSTEMD__"
PIDFILE="$APP_DIR/data/service.pid"
LOGFILE="$APP_DIR/data/service.log"

if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "[失败] 找不到 Node.js，可用环境变量 SB_TG_NODE 指定 node 路径" >&2
  exit 1
fi

need_config() {
  if [ ! -f "$CONFIG" ]; then
    echo "[失败] 找不到配置文件：$CONFIG" >&2
    exit 1
  fi
}

running_nohup() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null
}

start_nohup() {
  if running_nohup; then
    echo "服务已在运行（PID $(cat "$PIDFILE")）"
    return 0
  fi
  mkdir -p "$APP_DIR/data"
  nohup "$NODE_BIN" "$SCRIPT" --config "$CONFIG" >> "$LOGFILE" 2>&1 &
  echo $! > "$PIDFILE"
  sleep 2
  if running_nohup; then
    echo "已启动（PID $(cat "$PIDFILE")），日志：$LOGFILE"
  else
    rm -f "$PIDFILE"
    echo "[失败] 启动失败，最近日志：" >&2
    tail -n 30 "$LOGFILE" 2>/dev/null >&2 || true
    exit 1
  fi
}

stop_nohup() {
  if running_nohup; then
    local pid i
    pid="$(cat "$PIDFILE")"
    kill "$pid" 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then kill -9 "$pid" 2>/dev/null || true; fi
    echo "已停止（PID $pid）"
  else
    echo "服务未在运行"
  fi
  rm -f "$PIDFILE"
}

cmd="${1:-help}"

# 非 root 用户执行时自动用 sudo 提权（config.json / data/ 仅 root 与运行用户可读）
if [ "$(id -u)" -ne 0 ] && [ "$cmd" != "help" ] && [ "$cmd" != "-h" ] && [ "$cmd" != "--help" ]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo -- "$0" "$@"
  fi
fi

case "$cmd" in
  logs|log)
    if [ "$USE_SYSTEMD" = "1" ]; then
      journalctl -u "$SERVICE" -f -n 100 --no-pager
    else
      tail -n 100 -f "$LOGFILE"
    fi
    ;;
  status)
    if [ "$USE_SYSTEMD" = "1" ]; then
      systemctl status "$SERVICE" --no-pager -l || true
    else
      if running_nohup; then echo "进程：运行中（PID $(cat "$PIDFILE")）"; else echo "进程：未运行"; fi
    fi
    echo
    if [ -f "$CONFIG" ]; then
      "$NODE_BIN" "$SCRIPT" --status --config "$CONFIG"
    else
      echo "（尚未创建配置文件：$CONFIG）"
    fi
    ;;
  start)
    need_config
    if [ "$USE_SYSTEMD" = "1" ]; then
      systemctl start "$SERVICE" && echo "已启动 $SERVICE"
    else
      start_nohup
    fi
    ;;
  stop)
    if [ "$USE_SYSTEMD" = "1" ]; then
      systemctl stop "$SERVICE" && echo "已停止 $SERVICE"
    else
      stop_nohup
    fi
    ;;
  restart)
    need_config
    if [ "$USE_SYSTEMD" = "1" ]; then
      systemctl restart "$SERVICE" && echo "已重启 $SERVICE"
      sleep 1
      if systemctl is-active --quiet "$SERVICE"; then
        echo "状态：运行中"
      else
        echo "[失败] 服务没有起来，请查看日志：sb-tg-push logs" >&2
        exit 1
      fi
    else
      stop_nohup
      start_nohup
    fi
    ;;
  check)
    need_config
    "$NODE_BIN" "$SCRIPT" --check --config "$CONFIG"
    ;;
  preview)
    need_config
    if [ -n "${2:-}" ]; then
      "$NODE_BIN" "$SCRIPT" --preview "$2" --config "$CONFIG"
    else
      "$NODE_BIN" "$SCRIPT" --preview --config "$CONFIG"
    fi
    ;;
  test)
    need_config
    "$NODE_BIN" "$SCRIPT" --test --config "$CONFIG"
    ;;
  chat-id|chatid)
    need_config
    "$NODE_BIN" "$SCRIPT" --chat-id --config "$CONFIG"
    ;;
  edit)
    need_config
    "${EDITOR:-nano}" "$CONFIG"
    echo "已保存。执行 sb-tg-push restart 让新配置生效。"
    ;;
  help|-h|--help)
    cat <<USAGE
烧饼论坛新帖 → Telegram 推送 · 管理命令

  sb-tg-push logs      查看实时日志（Ctrl+C 退出）
  sb-tg-push status    查看服务运行状态 + 推送统计
  sb-tg-push start     启动服务
  sb-tg-push stop      停止服务（停止推送）
  sb-tg-push restart   重启服务（改完 config.json 后执行）
  sb-tg-push check     检查订阅源（sb.sb/atom.xml）是否可访问
  sb-tg-push preview   预览推送消息样式（不发送）
  sb-tg-push test      发送一条 Telegram 测试消息
  sb-tg-push chat-id   重新探测 chat_id
  sb-tg-push edit      编辑配置文件 config.json

配置文件：$CONFIG
USAGE
    ;;
  *)
    echo "[失败] 未知命令：$cmd" >&2
    echo "可用命令：logs | status | start | stop | restart | check | preview | test | chat-id | edit | help" >&2
    exit 1
    ;;
esac