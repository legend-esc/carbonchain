# =============================================================================
# CarbonChain API — multi-stage Docker build
# Issue #1362: builder → runner separation; production-only deps; non-root user
# Issue #1597: repo-root context for shared/, dist/api/src/main.js, HEALTHCHECK
# =============================================================================

# ── Stage 1: builder ──────────────────────────────────────────────────────────
# Install all dependencies (including devDependencies) and compile TypeScript.
FROM node:25-alpine AS builder

WORKDIR /app

# Copy shared package first (referenced by api/src/** via ../../../shared and rootDir "..").
COPY shared ./shared

# Install deps first so the layer is cached when only source changes.
COPY api/package*.json ./api/
RUN cd api && npm ci --legacy-peer-deps

COPY api ./api
RUN cd api && npm run build

# ── Stage 2: runner ───────────────────────────────────────────────────────────
# Minimal image: production deps only, no source, no build toolchain.
FROM node:25-alpine AS runner

# Create a dedicated unprivileged user. Alpine's built-in `node` UID is 1000;
# we create `nodejs` at UID 1001 to avoid colliding with any host mapping.
RUN addgroup --system --gid 1001 nodejs \
 && adduser  --system --uid 1001 --ingroup nodejs --no-create-home nodejs

WORKDIR /app

# Install production dependencies before dropping privileges so npm can
# write to /app. We copy only the lock files — no source needed.
COPY api/package*.json ./
RUN npm ci --omit=dev --legacy-peer-deps && npm cache clean --force

# Copy compiled output from builder stage (includes dist/api/src/main.js and dist/shared/).
COPY --from=builder /app/api/dist ./dist

# Lock down ownership so the nodejs user can read but not modify.
RUN chown -R nodejs:nodejs /app

EXPOSE 3000

# Switch to the unprivileged runtime user.
USER nodejs

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

# `nest build` with tsconfig rootDir ".." emits to dist/api/src/main.js.
CMD ["node", "dist/api/src/main.js"]
