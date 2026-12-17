# Dedicated Wave 2 verified-ethereum verifier image (Lean 4.36.0 + leanVM@1dc254984ed1
# Spec + Security + Bridge + Proofs/{fast,common,elf} + Kraken@6930e39c + Mathlib
# + VCVio + QuantumFoundations + PolyFun + CompPoly + 6 independent kernels).
# Trusted dependency installation only. Contributor code is never present here.
FROM ubuntu@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289 AS checkers
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git zstd xz-utils gcc libc6-dev python3 \
    && rm -rf /var/lib/apt/lists/*
RUN curl --fail --location --retry 3 -o /tmp/lean.tar.zst https://github.com/leanprover/lean4/releases/download/v4.36.0/lean-4.36.0-linux.tar.zst \
    && echo "2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb  /tmp/lean.tar.zst" | sha256sum --check \
    && mkdir -p /opt/lean && tar --zstd -xf /tmp/lean.tar.zst --strip-components=1 -C /opt/lean \
    && rm /tmp/lean.tar.zst
RUN curl --fail --location --retry 3 -o /tmp/rust.tar.xz https://static.rust-lang.org/dist/rust-1.100.1-x86_64-unknown-linux-gnu.tar.xz \
    && echo "cf0d1dc00dbccc0bc63ec0bdb3da8bafe3e969cb3fbfa36dc5e6205467a50fea  /tmp/rust.tar.xz" | sha256sum --check \
    && mkdir -p /tmp/rust && tar -xJf /tmp/rust.tar.xz --exclude="*/rust-docs/*" --strip-components=1 -C /tmp/rust \
    && /tmp/rust/install.sh --prefix=/opt/rust --components=rustc,cargo,rust-std-x86_64-unknown-linux-gnu \
    && rm -rf /tmp/rust /tmp/rust.tar.xz
ENV PATH="/opt/rust/bin:/opt/lean/bin:${PATH}" CARGO_HOME=/opt/cargo-home
RUN mkdir -p /src/con-leche && cd /src/con-leche && git init \
    && git remote add origin https://github.com/leanprover/con-leche.git \
    && git fetch --depth=1 origin e93680820f518c341ef632aa456bd66fe421c8fc \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = e93680820f518c341ef632aa456bd66fe421c8fc \
    && test "$(cat lean-toolchain)" = leanprover/lean4:v4.36.0 \
    && lake build con-leche \
    && install -D -m 0755 .lake/build/bin/con-leche /out/con-leche
RUN mkdir -p /src/con-ron && cd /src/con-ron && git init \
    && git remote add origin https://github.com/leanprover/con-ron.git \
    && git fetch --depth=1 origin a2c1972733ddc4cd44365a83c7c2b2995e9c4a69 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = a2c1972733ddc4cd44365a83c7c2b2995e9c4a69 \
    && cargo build --locked --release -p con-ron --bin con-ron \
    && install -D -m 0755 target/release/con-ron /out/con-ron
RUN mkdir -p /src/leanvm && cd /src/leanvm && git init \
    && git remote add origin https://github.com/leanEthereum/leanVM.git \
    && git fetch --depth=1 origin 1dc254984ed1ec6e8256bced8fe210871df777e2 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 1dc254984ed1ec6e8256bced8fe210871df777e2 \
    && test "$(cat formal/Spec/lean-toolchain)" = leanprover/lean4:v4.36.0 \
    && cargo build --locked --release --manifest-path formal/Proofs/lean_vm/scripts/guest-export/Cargo.toml \
    && ./formal/Proofs/lean_vm/scripts/target/release/guest-export formal/Proofs/lean_vm \
    && python3 -I formal/tools/escape-scan.py formal/Spec \
    && mkdir -p /out/spec-data \
    && install -m 0644 formal/Spec/Data/*.lean /out/spec-data/ \
    && test -f /out/spec-data/Bytecode00.lean
RUN /out/con-leche --help >/dev/null && /out/con-ron --help >/dev/null

# Stage 2: runtime verifier image (Lean 4.36.0 + Python 3 + Git only; no native compilers).
FROM ubuntu@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git zstd python3 \
    && rm -rf /var/lib/apt/lists/*
RUN curl --fail --location --retry 3 -o /tmp/lean.tar.zst https://github.com/leanprover/lean4/releases/download/v4.36.0/lean-4.36.0-linux.tar.zst \
    && echo "2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb  /tmp/lean.tar.zst" | sha256sum --check \
    && mkdir -p /opt/lean && tar --zstd -xf /tmp/lean.tar.zst --strip-components=1 -C /opt/lean \
    && rm /tmp/lean.tar.zst
ENV PATH="/opt/lean/bin:${PATH}"

# 1. Materialize leanVM@1dc254984ed1ec6e8256bced8fe210871df777e2 at /opt/leanvm,
#    install the generated Spec/Data/*.lean files, and scan all included formal packages.
RUN mkdir -p /opt/leanvm && cd /opt/leanvm && git init \
    && git remote add origin https://github.com/leanEthereum/leanVM.git \
    && git fetch --depth=1 origin 1dc254984ed1ec6e8256bced8fe210871df777e2 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 1dc254984ed1ec6e8256bced8fe210871df777e2 \
    && for sub in Spec Security Bridge Proofs/fast Proofs/common Proofs/elf; do \
         test "$(cat formal/$sub/lean-toolchain)" = leanprover/lean4:v4.36.0; \
       done
COPY --from=checkers --chmod=0644 /out/spec-data/ /opt/leanvm/formal/Spec/Data/
RUN python3 -I /opt/leanvm/formal/tools/escape-scan.py \
      /opt/leanvm/formal/Spec \
      /opt/leanvm/formal/Security \
      /opt/leanvm/formal/Bridge \
      /opt/leanvm/formal/Proofs/fast \
      /opt/leanvm/formal/Proofs/common \
      /opt/leanvm/formal/Proofs/elf \
    && ln -sfn /opt/leanvm/formal/Proofs/common /opt/full-lean

# 2. Build Spec, Security, Proofs/fast, and Proofs/common (with Mathlib cache + VCVio/PolyFun/CompPoly/QuantumFoundations).
RUN cd /opt/full-lean \
    && lake exe cache get \
    && test "$(git -C .lake/packages/mathlib rev-parse HEAD)" = fc4f59e577feb1a4956671bc04ac18aaaf8cd842 \
    && test "$(git -C .lake/packages/VCVio rev-parse HEAD)" = de1c84d6a948a3f7f6b379d94dd4358904188b34 \
    && test "$(git -C .lake/packages/QuantumFoundations rev-parse HEAD)" = 5ecbeec205ce3e9e4a5b7cb900c181884856ba19 \
    && test "$(git -C .lake/packages/PolyFun rev-parse HEAD)" = 7f64d8b21a0e52d5f84b1a9477e9e65e44edf429 \
    && test "$(git -C .lake/packages/CompPoly rev-parse HEAD)" = afb9b1363984a70f10e24bd597f6ff40ebc8afbb \
    && bash -o pipefail -c "(cd /opt/leanvm/formal/Spec && lake build Spec) 2>&1 | tee /tmp/spec-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/spec-build.log \
    && bash -o pipefail -c "(cd /opt/leanvm/formal/Security && lake build Security) 2>&1 | tee /tmp/security-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/security-build.log \
    && bash -o pipefail -c "(cd /opt/leanvm/formal/Proofs/fast && lake build Fast) 2>&1 | tee /tmp/fast-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/fast-build.log \
    && bash -o pipefail -c "lake build Common VCVio QuantumFoundations PolyFun CompPoly 2>&1 | tee /tmp/common-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/common-build.log \
    && rm -f /tmp/spec-build.log /tmp/security-build.log /tmp/fast-build.log /tmp/common-build.log \
    && rm -rf /root/.cache/mathlib \
    && chmod -R a+rX /opt/leanvm

# 3. Build Bridge (with Kraken@6930e39c) and Proofs/elf, expose their .olean trees via /opt/extra-lean/lib,
#    and verify zero duplicate .olean paths and all required sentinel .olean files.
RUN cd /opt/leanvm/formal/Bridge \
    && bash -o pipefail -c "lake build 2>&1 | tee /tmp/bridge-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/bridge-build.log \
    && test "$(git -C .lake/packages/Kraken rev-parse HEAD)" = 6930e39c710ac5e5307612e985f97520858023ab \
    && mkdir -p /opt/leanvm/formal/Proofs/elf/.lake/packages \
    && ln -sfn /opt/leanvm/formal/Bridge/.lake/packages/Kraken /opt/leanvm/formal/Proofs/elf/.lake/packages/Kraken \
    && cd /opt/leanvm/formal/Proofs/elf \
    && bash -o pipefail -c "lake build 2>&1 | tee /tmp/elf-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/elf-build.log \
    && rm -f /tmp/bridge-build.log /tmp/elf-build.log \
    && mkdir -p /opt/extra-lean/lib \
    && for item in /opt/leanvm/formal/Bridge/.lake/build/lib/lean/Bridge* \
                   /opt/leanvm/formal/Bridge/.lake/packages/Kraken/.lake/build/lib/lean/Kraken* \
                   /opt/leanvm/formal/Proofs/elf/.lake/build/lib/lean/Elf* \
                   /opt/leanvm/formal/Proofs/elf/.lake/build/lib/lean/RustcIngest*; do \
         [ -e "$item" ] && ln -sfn "$item" "/opt/extra-lean/lib/$(basename "$item")"; \
       done \
    && cd /opt/full-lean && lake env sh -eu -c ' \
         export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; \
         python3 -c "import os, pathlib; seen = {}; \
[seen.setdefault(rel, p) == p or (_ for _ in ()).throw(RuntimeError(f\"duplicate olean: {rel}\")) \
 for r in filter(None, os.environ[\"LEAN_PATH\"].split(\":\")) if pathlib.Path(r).is_dir() \
 for dp, _, fns in os.walk(r, followlinks=True) for fn in fns if fn.endswith(\".olean\") \
 for rel, p in [(str(pathlib.Path(dp, fn).relative_to(r)), str(pathlib.Path(dp, fn).resolve()))]]; \
req = [\"Spec/LeanVm.olean\", \"Spec/Aggregate.olean\", \"Spec/Data/Bytecode00.olean\", \
       \"Spec/Schemes/LeanXmss.olean\", \"Spec/Schemes/LeanSphincs.olean\", \"Spec/Schemes/LeanDa.olean\", \
       \"Security/Theorems.olean\", \"Security/Corollaries.olean\", \"Security/LeanVmSoundness.olean\", \
       \"Bridge/SphincsAsm/Statement/X64.olean\", \"Bridge/XmssAsm/Statement/X64.olean\", \
       \"Bridge/Elf/ElfWitness.olean\", \"Fast/Keccak.olean\", \
       \"Common/Indiff.olean\", \"Common/FieldBridge.olean\", \
       \"Elf/X64.olean\", \"Elf/Arm.olean\", \"RustcIngest/Generate.olean\", \
       \"CompPoly/Fields/Binary/BF64.olean\", \"Mathlib/Data/Nat/Basic.olean\"]; \
missing = [m for m in req if m not in seen]; \
assert not missing, f\"missing sentinels: {missing}\"; \
print(f\"Verified {len(seen)} unique .olean modules and {len(req)} sentinels.\")" \
       ' \
    && chmod -R a+rX /opt/leanvm/formal/Bridge /opt/leanvm/formal/Proofs/elf /opt/extra-lean

COPY --from=checkers --chmod=0755 /out/con-leche /out/con-ron /opt/lean/bin/
RUN test -x /opt/lean/bin/con-leche && /opt/lean/bin/con-leche --help >/dev/null \
    && test -x /opt/lean/bin/con-ron && /opt/lean/bin/con-ron --help >/dev/null \
    && git config --system --add safe.directory '*'
WORKDIR /opt/full-lean
USER 65534:65534
