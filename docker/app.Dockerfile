# Builds the Jitteron Multiviewer desktop app (Tauri 2) entirely in Docker: no Rust,
# Node or C++ toolchain needed on the host. The installers are exported to the
# host with BuildKit's --output; nothing runs from this image.
#
#   npm run app:build:windows   →  release/windows/  jitteron-multiviewer.exe + "Jitteron Multiviewer_<v>_x64-setup.exe"
#   npm run app:build:linux     →  release/linux/    jitteron-multiviewer + .deb
#
# (or: docker build -f docker/app.Dockerfile --target windows --output type=local,dest=release/windows .)
#
# Windows is cross-compiled with cargo-xwin, which downloads Microsoft's C runtime
# and Windows SDK files (Microsoft's license applies). macOS builds need a Mac;
# use the GitHub workflow for those.

# ---- toolchain -------------------------------------------------------------------
# Debian 13: its NSIS (3.11) has the RestartManager include Tauri's installer needs (Debian 12's 3.08 doesn't)
FROM rust:1-trixie AS toolchain
RUN apt-get update && apt-get install -y --no-install-recommends \
      # Linux app: WebKitGTK and friends
      libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev libssl-dev libxdo-dev file \
      # Windows cross build: NSIS installer, LLVM linker
      nsis lld llvm clang \
      # front-end build (Vite 7 needs Node 20.19+)
      nodejs npm \
      curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN rustup target add x86_64-pc-windows-msvc && cargo install --locked cargo-xwin

# ---- sources ---------------------------------------------------------------------
FROM toolchain AS source
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .

# ---- Windows (x64) ---------------------------------------------------------------
FROM source AS build-windows
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/root/.cache/cargo-xwin \
    --mount=type=cache,id=jitteron-multiviewer-target,target=/app/src-tauri/target \
    npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc \
 && mkdir -p /out \
 && cp src-tauri/target/x86_64-pc-windows-msvc/release/jitteron-multiviewer.exe /out/ \
 && cp src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/*.exe /out/

FROM scratch AS windows
COPY --from=build-windows /out/ /

# ---- Linux (x64) -----------------------------------------------------------------
FROM source AS build-linux
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,id=jitteron-multiviewer-target,target=/app/src-tauri/target \
    npx tauri build --bundles deb \
 && mkdir -p /out \
 && cp src-tauri/target/release/jitteron-multiviewer /out/ \
 && cp src-tauri/target/release/bundle/deb/*.deb /out/

FROM scratch AS linux
COPY --from=build-linux /out/ /
