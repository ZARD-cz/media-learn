#!/data/data/com.termux/files/usr/bin/bash
# 在 Termux 里启动 media-learn 视频服务（手机独立运行）
# 用法:  bash termux-start.sh   （可在 Termux 里执行，也可绑定 Termux:Widget 快捷方式）
cd "$(dirname "$0")" || exit 1
pkill -f media_server.py 2>/dev/null
termux-wake-lock 2>/dev/null   # 防止息屏被系统杀掉（需要 Termux:API，没有就忽略）
COOKIE_ARG=""
if [ -f cookies.txt ]; then COOKIE_ARG="--cookies cookies.txt"; fi
nohup python media_server.py --host 127.0.0.1 --port 8799 $COOKIE_ARG >> media_server.log 2>&1 &
sleep 2
if command -v curl >/dev/null 2>&1; then
  curl -s http://127.0.0.1:8799/health && echo ""
else
  echo "已启动，用 Obsidian 插件连接 http://127.0.0.1:8799"
fi
