#!/usr/bin/env sh
# Qin图视工作室 Linux / macOS 启动脚本。用法：./start.sh
# 可用环境变量：PORT（默认 3888）、HOST（默认 127.0.0.1）、STUDIO_ADMIN_PASSWORD 等，见 .env.example
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
    echo "未找到 Node.js，请先安装 Node.js 20.3.0 或更高版本。" >&2
    exit 1
fi
if ! node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit(major > 20 || (major === 20 && minor >= 3) ? 0 : 1)"; then
    echo "Node.js 版本过低（当前 $(node -v)），需要 20.3.0 或更高版本。" >&2
    exit 1
fi

# 首次运行安装依赖（仅用于 Tela 的 SSH 密码登录；本机与 SSH 密钥模式不依赖它）
if [ ! -f node_modules/ssh2/package.json ]; then
    echo "正在安装依赖……"
    if [ -f package-lock.json ]; then
        npm ci --omit=dev --no-audit --no-fund || echo "依赖安装失败：仍可使用本机或 SSH 密钥模式。"
    else
        npm install --omit=dev --no-save --no-audit --no-fund || echo "依赖安装失败：仍可使用本机或 SSH 密钥模式。"
    fi
fi

exec node server.mjs
