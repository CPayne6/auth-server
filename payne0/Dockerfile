FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PAYNE0_HOST=0.0.0.0 PAYNE0_PORT=3213
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY container-runtime.mjs ./
COPY migrations/ ./migrations/
COPY dashboard/ ./dashboard/
USER node
EXPOSE 3213
HEALTHCHECK --interval=5s --timeout=3s --retries=5 CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.PAYNE0_PORT||'3213')+'/health',{signal:AbortSignal.timeout(2000),redirect:'error'}).then(r=>{process.exitCode=r.ok?0:1}).catch(()=>{process.exitCode=1})"]
CMD ["node", "container-runtime.mjs"]
