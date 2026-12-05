FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS node
FROM node AS build
WORKDIR /src
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build:web && mkdir -p /stage /backend/bin && \
    node_modules/.bin/esbuild apps/desktop-windows/launcher.ts --bundle --platform=node --target=node22 --outfile=/stage/launcher.cjs && \
    npm prune --omit=dev --no-audit --no-fund && \
    cp -a apps adapters packages fixtures registries node_modules package*.json /backend/ && \
    cp /usr/local/bin/node /backend/bin/node && cp -a /usr/local/lib/node_modules/npm /backend/npm && \
    ln -s ../npm/bin/npm-cli.js /backend/bin/npm && ln -s ../npm/bin/npx-cli.js /backend/bin/npx && \
    cp /usr/local/LICENSE /backend/node-LICENSE && cp /usr/local/LICENSE /stage/node-LICENSE && \
    cp apps/desktop-windows/installer/Studio.ps1 /stage && \
    tar -czf /stage/backend.tar.gz -C /backend . && sha256sum /stage/backend.tar.gz | cut -d' ' -f1 >/stage/backend.sha256

FROM node AS packager
RUN mkdir /stage /out && apt-get update -qq && apt-get install --no-install-recommends -y -qq nsis curl ca-certificates >/dev/null && \
    curl -fsSL --retry 3 https://nodejs.org/dist/v22.23.5/win-x64/node.exe -o /stage/node.exe && \
    echo '247e9693d316da9857e44990e5e11709f596f18112251b8026ec6eed80bdf38a  /stage/node.exe' | sha256sum -c -
COPY --from=build /stage/ /stage/
COPY apps/desktop-windows/installer/windows.nsi /windows.nsi
RUN makensis -DBUILD_ID="$(cat /stage/backend.sha256)" -V2 /windows.nsi

FROM scratch
COPY --from=packager /out/ /
