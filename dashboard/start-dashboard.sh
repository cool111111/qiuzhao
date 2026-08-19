#!/bin/sh
# 启动 qiuzhao 看板（macOS / Linux）。
#
# 数据从「工作目录」读，不是从 skill 源码目录读。工作目录的确定顺序：
#   1. 第一个参数：   ./start-dashboard.sh ~/求职
#   2. 环境变量：     QIUZHAO_HOME=~/求职 ./start-dashboard.sh
#   3. 当前所在目录（默认）
# 也就是说，在你的求职目录里直接跑 ~/.claude/skills/qiuzhao/dashboard/start-dashboard.sh
# 就会用那个目录，不需要传任何参数。
#
# 端口被占用时：PORT=8421 ./start-dashboard.sh
APP_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ -n "$1" ]; then
  QIUZHAO_HOME="$1"
elif [ -z "$QIUZHAO_HOME" ]; then
  QIUZHAO_HOME="$(pwd)"
fi
QIUZHAO_HOME="$(cd "$QIUZHAO_HOME" 2>/dev/null && pwd)" || {
  echo "工作目录不存在: $1" >&2
  exit 1
}
export QIUZHAO_HOME

# 拦住「把用户数据写回 skill 源码目录」这件事——那正是这次拆分要消灭的问题。
if [ "$QIUZHAO_HOME" = "$(dirname "$APP_DIR")" ]; then
  echo "拒绝启动：工作目录就是 skill 源码目录: $QIUZHAO_HOME" >&2
  echo "请 cd 到你自己的求职目录再跑，或者传一个目录参数。" >&2
  exit 1
fi

PORT="${PORT:-8420}"
export PORT
URL="http://localhost:$PORT/dashboard.html"
( sleep 1 && (open "$URL" 2>/dev/null || xdg-open "$URL" 2>/dev/null) ) &
node "$APP_DIR/server.js"
