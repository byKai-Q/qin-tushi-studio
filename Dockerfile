FROM node:22-alpine

# Tela 和 ComfyUI 隐私实例的密钥模式需要调用 ssh 客户端。
RUN apk add --no-cache openssh-client

WORKDIR /app

# 先装依赖再拷贝源码，源码改动时可复用依赖层缓存
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY . .

# 容器内必须监听 0.0.0.0 才能被映射端口访问，因此服务会强制要求多账号保护。
# 全新部署请通过 STUDIO_ADMIN_PASSWORD 在首次启动时设置管理员密码（至少 8 位）。
ENV HOST=0.0.0.0 \
    PORT=3888 \
    STUDIO_TELA_PORT=0 \
    NODE_ENV=production

# 账号、素材、会话、API Key 全部在 data/，务必挂载为持久卷
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]

USER node
EXPOSE 3888

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3888)+'/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
