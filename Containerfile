FROM docker.io/rust:1-slim-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY backend/Cargo.toml ./backend/Cargo.toml
ENV CARGO_HOME=/usr/local/cargo
RUN mkdir -p "$CARGO_HOME" && printf '%s\n' \
    "[source.crates-io]" \
    "replace-with = 'ustc'" \
    "[source.ustc]" \
    'registry = "sparse+https://mirrors.ustc.edu.cn/crates.io-index/"' \
    > "$CARGO_HOME"/config.toml
ENV CARGO_HTTP_MULTIPLEXING=false
# cargo fetch 需 bin 目标路径存在：先补 backend/src/main.rs 占位再解析下载依赖
RUN mkdir -p backend/src && touch backend/src/main.rs && cargo fetch
COPY backend/ ./backend/
# 后端 logging 模块经 include_str! 内嵌仓库级日志配置资产（相对源文件跨目录定位）
COPY assets/ ./assets/
RUN cargo build --release --bin jiance

FROM docker.io/node:22-slim
# 一体化承载（统一 vite）：vite preview 托管 frontend/dist 构建产物并代理 /api 到纯 API 后端。
# 后端保持纯 API、不托管静态资源；前端与后端一起启动由本容器入口承担。
ENV npm_config_registry=https://mirrors.cloud.tencent.com/npm/
RUN npm install -g vite@^5.4.0 @vitejs/plugin-react@^4.3.1
COPY --from=builder /app/target/release/jiance /usr/local/bin/jiance
COPY frontend/dist /frontend/dist
COPY frontend/vite.config.ts /frontend/vite.config.ts
# 薄壳引用的 vite 方案配置实体（保持相对路径 ../launcher/vite/config 可解析）
COPY launcher/vite/config.ts /launcher/vite/config.ts
ENV JIANCE_PORT=8080
ENV JIANCE_BACKEND_PORT=8081
EXPOSE 8080
CMD ["bash", "-c", "set -m; NODE_PATH=/usr/local/lib/node_modules vite preview /frontend --config /frontend/vite.config.ts --host --port ${JIANCE_PORT:-8080} --strictPort & jiance --host 0.0.0.0 --port ${JIANCE_BACKEND_PORT:-8081} & wait"]