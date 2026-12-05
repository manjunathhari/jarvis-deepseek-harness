# Dan's web browser: Microsoft's Playwright MCP server (pinned) driving a headless
# Chromium. Reached only by the relay over the compose network; its own firewall
# (entrypoint.sh) refuses every private, local and tailnet address.
FROM node:24.22.3-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers \
    NODE_ENV=production
WORKDIR /opt/browser
COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini iptables ca-certificates \
    && npm ci --omit=dev --ignore-scripts \
    && node node_modules/playwright/cli.js install --with-deps chromium \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/* /root/.cache \
    && useradd --create-home --uid 10002 browser
COPY entrypoint.sh /usr/local/bin/browser-entrypoint
RUN chmod +x /usr/local/bin/browser-entrypoint
EXPOSE 8931
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD node -e "fetch('http://127.0.0.1:8931/mcp',{method:'GET'}).then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
# Starts as root only to set the firewall, then drops to the browser user with no capabilities.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/browser-entrypoint"]
