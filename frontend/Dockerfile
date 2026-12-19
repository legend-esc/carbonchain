# Stage 1: Build
FROM node:20-alpine AS builder

WORKDIR /app

# Copy shared types first (referenced via ../shared path alias)
COPY shared /shared

COPY frontend/package*.json ./
RUN npm ci --legacy-peer-deps

COPY frontend/ ./
RUN npm run build

# Stage 2: Serve with non-root nginx
FROM nginxinc/nginx-unprivileged:1.27-alpine AS production

COPY --from=builder /app/dist/frontend/browser /usr/share/nginx/html

# Proxy /api requests to the NestJS API service
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null 2>&1 || exit 1

CMD ["nginx", "-g", "daemon off;"]
