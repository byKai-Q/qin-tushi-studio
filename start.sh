#!/usr/bin/env sh
# Qin图视工作室 Linux / macOS 启动脚本。用法：sh start.sh
# 可用环境变量：PORT（默认 3888）、HOST（默认 127.0.0.1）、STUDIO_ADMIN_PASSWORD 等，见 .env.example
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
    echo "未找到 Node.js，请先安装 Node.js 20.3 或更高版本。" >&2
    exit 1
fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 20 ]; then
    echo "Node.js 版本过低（当前 $(node -v)），需要 20.3 或更高版本。" >&2
    exit 1
fi

# 首次运行安装依赖（仅用于 Tela 的 SSH 密码登录；本机与 SSH 密钥模式不依赖它）
if [ ! -f node_modules/ssh2/package.json ]; then
    echo "正在安装依赖……"
    npm install --omit=dev --no-audit --no-fund || echo "依赖安装失败：仍可使用本机或 SSH 密钥模式。"
fi

exec node server.mjs
