# Official Playwright image with the matching `playwright` npm package added.
#
# The official image ships the browsers and OS dependencies but not the npm
# package, and compose's internal network has no egress, so the brief's
# `npx -y playwright@<version>` cannot download it at runtime. Installing the
# exact version at build time keeps the service offline and pinned; the tests
# use playwright-core at the same version (package.json).
FROM mcr.microsoft.com/playwright:v1.66.0-noble

ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm install -g playwright@1.66.0 --no-audit --no-fund \
 && playwright --version
