# Trusted dependency installation only. Contributor code is never present here.
#
# Stage 1 builds the con-leche and con-ron kernels from pinned upstream commits
# (with the leanprover/con-leche#16 whnfCore fuel fix) and runs leanVM's pinned
# guest-export tool to materialize formal/Statement/Data/*.lean (pure Lean source
# data scanned by formal/tools/escape-scan.py). Only the two checker binaries and
# those pure .lean data files cross into the runtime image.
FROM ubuntu@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289 AS checkers
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git zstd xz-utils gcc libc6-dev python3 \
    && rm -rf /var/lib/apt/lists/*
RUN curl --fail --location --retry 3 -o /tmp/lean.tar.zst https://github.com/leanprover/lean4/releases/download/v4.36.0/lean-4.36.0-linux.tar.zst \
    && echo '2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb  /tmp/lean.tar.zst' | sha256sum --check \
    && mkdir -p /opt/lean && tar --zstd -xf /tmp/lean.tar.zst --strip-components=1 -C /opt/lean \
    && rm /tmp/lean.tar.zst
# Official standalone Rust 1.100.1 (required by leanVM guest-export cfg_select); sha256 from static.rust-lang.org.
RUN curl --fail --location --retry 3 -o /tmp/rust.tar.xz https://static.rust-lang.org/dist/rust-1.100.1-x86_64-unknown-linux-gnu.tar.xz \
    && echo 'cf0d1dc00dbccc0bc63ec0bdb3da8bafe3e969cb3fbfa36dc5e6205467a50fea  /tmp/rust.tar.xz' | sha256sum --check \
    && mkdir -p /tmp/rust && tar -xJf /tmp/rust.tar.xz --exclude='*/rust-docs/*' --strip-components=1 -C /tmp/rust \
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
    && git fetch --depth=1 origin ae8153db6b1d4e1baa47e4921bbf64352d99e7f0 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = ae8153db6b1d4e1baa47e4921bbf64352d99e7f0 \
    && test "$(cat formal/Statement/lean-toolchain)" = leanprover/lean4:v4.36.0 \
    && cargo build --locked --release --manifest-path formal/lean_vm/scripts/guest-export/Cargo.toml \
    && ./formal/lean_vm/scripts/target/release/guest-export formal/lean_vm \
    && python3 -I formal/tools/escape-scan.py formal/Statement \
    && mkdir -p /out/statement-data \
    && install -m 0644 formal/Statement/Data/*.lean /out/statement-data/ \
    && test -f /out/statement-data/Bytecode00.lean
RUN /out/con-leche --help >/dev/null && /out/con-ron --help >/dev/null

# Stage 2: runtime verifier image (Lean 4.36.0 + Python 3 + Git only; no native compilers).
FROM ubuntu@sha256:9c7f200c07e3d4a03e7249d2c16bf66a51120fb876aa2242cf31451412543289
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git zstd python3 \
    && rm -rf /var/lib/apt/lists/*
RUN curl --fail --location --retry 3 -o /tmp/lean.tar.zst https://github.com/leanprover/lean4/releases/download/v4.36.0/lean-4.36.0-linux.tar.zst \
    && echo '2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb  /tmp/lean.tar.zst' | sha256sum --check \
    && mkdir -p /opt/lean && tar --zstd -xf /tmp/lean.tar.zst --strip-components=1 -C /opt/lean \
    && rm /tmp/lean.tar.zst
ENV PATH="/opt/lean/bin:${PATH}"
RUN mkdir -p /opt/leanvm && cd /opt/leanvm && git init \
    && git remote add origin https://github.com/leanEthereum/leanVM.git \
    && git fetch --depth=1 origin ae8153db6b1d4e1baa47e4921bbf64352d99e7f0 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = ae8153db6b1d4e1baa47e4921bbf64352d99e7f0 \
    && for sub in Statement common lean_xmss lean_sphincs lean_da; do \
         test "$(cat formal/$sub/lean-toolchain)" = leanprover/lean4:v4.36.0; \
       done
COPY --from=checkers --chmod=0644 /out/statement-data/ /opt/leanvm/formal/Statement/Data/
RUN python3 -I /opt/leanvm/formal/tools/escape-scan.py \
      /opt/leanvm/formal/Statement \
      /opt/leanvm/formal/common \
      /opt/leanvm/formal/lean_xmss \
      /opt/leanvm/formal/lean_sphincs \
      /opt/leanvm/formal/lean_da
# EthLib@pq (102cfcdc) shares the exact same mathlib/VCVio/PolyFun/QuantumFoundations/CompPoly
# revisions as leanVM@ae8153db. Pre-linking .lake/packages/{statement,lean-xmss-security} to
# /opt/leanvm and symlinking /opt/full-lean/.lake/packages into each leanVM formal subproject
# builds one shared .olean tree with zero duplicated mathlib or dependency objects.
RUN mkdir -p /opt/full-lean && cd /opt/full-lean && git init \
    && git remote add origin https://github.com/ethereum/EthLib.git \
    && git fetch --depth=1 origin 102cfcdca98a8fd0979a0ca5d354147007f1ec96 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 102cfcdca98a8fd0979a0ca5d354147007f1ec96 \
    && test "$(cat lean-toolchain)" = leanprover/lean4:v4.36.0 \
    && mkdir -p .lake/packages \
    && ln -sfn /opt/leanvm .lake/packages/statement \
    && ln -sfn /opt/leanvm .lake/packages/lean-xmss-security \
    && lake exe cache get \
    && test "$(git -C .lake/packages/mathlib rev-parse HEAD)" = fc4f59e577feb1a4956671bc04ac18aaaf8cd842 \
    && test "$(git -C .lake/packages/VCVio rev-parse HEAD)" = de1c84d6a948a3f7f6b379d94dd4358904188b34 \
    && test "$(git -C .lake/packages/QuantumFoundations rev-parse HEAD)" = 5ecbeec205ce3e9e4a5b7cb900c181884856ba19 \
    && test "$(git -C .lake/packages/PolyFun rev-parse HEAD)" = 7f64d8b21a0e52d5f84b1a9477e9e65e44edf429 \
    && test "$(git -C .lake/packages/CompPoly rev-parse HEAD)" = afb9b1363984a70f10e24bd597f6ff40ebc8afbb \
    && test "$(git -C .lake/packages/statement rev-parse HEAD)" = ae8153db6b1d4e1baa47e4921bbf64352d99e7f0 \
    && test "$(git -C .lake/packages/lean-xmss-security rev-parse HEAD)" = ae8153db6b1d4e1baa47e4921bbf64352d99e7f0 \
    && test "$(git -C .lake/packages/leansphincs rev-parse HEAD)" = e03316dff00781c6e11a9ddaba15d3f6b63a87d5 \
    && test "$(git -C .lake/packages/plausible rev-parse HEAD)" = 054b228ce0ac61d767c6e71ba73a24728f191b72 \
    && test "$(git -C .lake/packages/LeanSearchClient rev-parse HEAD)" = 4fb58e749ef3fc0395fe274f6cab70c2ea85f1c9 \
    && test "$(git -C .lake/packages/importGraph rev-parse HEAD)" = 8370c640afcd1cc3fb1cb9bf1560cc66eafee5e0 \
    && test "$(git -C .lake/packages/proofwidgets rev-parse HEAD)" = 2f0f3520daeac2d9310ff25b7a877a0e5cdaa203 \
    && test "$(git -C .lake/packages/aesop rev-parse HEAD)" = 66ff77cf0c4c898799e4b94d14db55f7a02d0c5a \
    && test "$(git -C .lake/packages/Qq rev-parse HEAD)" = ff055a2fcc835935e0ae607339b455a5f5896b4b \
    && test "$(git -C .lake/packages/batteries rev-parse HEAD)" = b4b25a3886a16daacaf6615c2eea7170a6e8f458 \
    && test "$(git -C .lake/packages/cslib rev-parse HEAD)" = 22b39634cb3dc80d829683ad1f65c5680b722309 \
    && test "$(git -C .lake/packages/Cli rev-parse HEAD)" = 50810f72af7618bee62fe9800dc26e806c188703 \
    && for sub in Statement common lean_xmss lean_sphincs lean_da; do \
         mkdir -p "/opt/leanvm/formal/$sub/.lake/packages"; \
         for pkg in CompPoly VCVio PolyFun QuantumFoundations cslib mathlib batteries aesop Qq plausible proofwidgets importGraph LeanSearchClient Cli; do \
           ln -sfn "/opt/full-lean/.lake/packages/$pkg" "/opt/leanvm/formal/$sub/.lake/packages/$pkg"; \
         done; \
       done \
    && (cd /opt/leanvm/formal/Statement && lake build Statement) \
    && (cd /opt/leanvm/formal/common && lake build Common) \
    && (cd /opt/leanvm/formal/lean_xmss && lake build LeanXmss XmssSecurity) \
    && (cd /opt/leanvm/formal/lean_sphincs && lake build Sphincs LeanSphincs) \
    && (cd /opt/leanvm/formal/lean_da && lake build LeanDa PqDas) \
    && lake build \
         EthLib \
         Proofs \
         VCVio \
         QuantumFoundations \
         PolyFun \
         CompPoly \
    && for m in Execution/Proofs/Evm/Call/Parent Execution/Proofs/FrameTransactions \
                Execution/Proofs/Evm/Instructions/SetSelfDelegate Consensus/Proofs/Transition/UpgradePq \
                Consensus/Proofs/XmssLeaves Cryptography/Proofs/HashSignatures \
                Cryptography/Proofs/Xmss/LeanVM; do \
         test -f ".lake/build/lib/lean/EthLib/$m.olean" || { echo "missing EthLib/$m.olean" >&2; exit 1; }; \
       done \
    && rm -rf /root/.cache/mathlib \
    && chmod -R a+rX /opt/full-lean /opt/leanvm
# Build riscv-zkvm (RV64IM specification) and OptimalOTS (ots.golf-dev) + non-Guest LeanVM
# specification lemmas into /opt/extra-lean/lib, then verify zero conflicting duplicate .olean paths.
RUN mkdir -p /opt/riscv-zkvm && cd /opt/riscv-zkvm && git init \
    && git remote add origin https://github.com/Verified-zkEVM/riscv-zkvm.git \
    && git fetch --depth=1 origin b878729f3e58629819283635240d021b5f6c21ac \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = b878729f3e58629819283635240d021b5f6c21ac \
    && printf 'leanprover/lean4:v4.36.0\n' > lean-toolchain \
    && lake build RiscvZkvm.Rv64 RiscvZkvm.Rv64.Logic RiscvZkvm.Interpreter \
    && mkdir -p /opt/ots-golf && cd /opt/ots-golf && git init \
    && git remote add origin https://github.com/leanEthereum/ots.golf-dev.git \
    && git fetch --depth=1 origin 8b140a99afa5b3e0bc785ab202c7b0a9c1f7fe7c \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 8b140a99afa5b3e0bc785ab202c7b0a9c1f7fe7c \
    && cp -a /opt/ots-golf/formal /tmp/ots-formal \
    && sed -i 's#import VCVio.EvalDist.BitVec#import VCVio.EvalDist.ProbabilityNotation#' /tmp/ots-formal/OptimalOTS/Model.lean \
    && sed -i 's#Pr\[= true | \(.*\)\]#Pr{let b ← \1}[b = true]#' /tmp/ots-formal/OptimalOTS/Model.lean \
    && sed -i 's/(given : G.Assignment)/(«given» : G.Assignment)/g; s/(given v)/(«given» v)/g' /tmp/ots-formal/OptimalOTS/Dag.lean \
    && mkdir -p /opt/extra-lean/lib/OptimalOTS /opt/extra-lean/lib/LeanVM/Facts \
                /opt/extra-lean/lib/LeanVM/Parameters /opt/extra-lean/lib/LeanVM/Protocol \
                /opt/extra-lean/lib/LeanVM/Semantics \
    && for item in /opt/leanvm/formal/lean_sphincs/.lake/build/lib/lean/Sphincs* \
                   /opt/leanvm/formal/lean_sphincs/.lake/build/lib/lean/LeanSphincs* \
                   /opt/leanvm/formal/lean_da/.lake/build/lib/lean/LeanDa* \
                   /opt/leanvm/formal/lean_da/.lake/build/lib/lean/PqDas* \
                   /opt/riscv-zkvm/.lake/build/lib/lean/RiscvZkvm*; do \
         [ -e "$item" ] && ln -sfn "$item" "/opt/extra-lean/lib/$(basename "$item")"; \
       done \
    && cd /opt/full-lean && lake env sh -eu -c ' \
         export LEAN_PATH="$LEAN_PATH:/opt/extra-lean/lib"; \
         for mod in OptimalOTS/Model OptimalOTS/Dag OptimalOTS OptimalOTS/WholeWords \
                    OptimalOTS/OracleAlgorithm OptimalOTS/RiscvMachine OptimalOTS/Riscv OptimalOTS/RiscvHint; do \
           lean -R /tmp/ots-formal "/tmp/ots-formal/$mod.lean" \
             -o "/opt/extra-lean/lib/$mod.olean" -i "/opt/extra-lean/lib/$mod.ilean"; \
         done; \
         for mod in LeanVM/GetElemDecide LeanVM/KernelRfl \
                    LeanVM/Parameters/Field LeanVM/Parameters/MulNBits LeanVM/Parameters/MulNPoly \
                    LeanVM/Parameters/MulN LeanVM/Parameters/PowN \
                    LeanVM/Parameters/PohligHellman LeanVM/Parameters/Generator \
                    LeanVM/Parameters/Isa LeanVM/Parameters/Whir \
                    LeanVM/Semantics/Lemmas LeanVM/Protocol/KeccakHash \
                    LeanVM/Semantics/KeccakBytes LeanVM/Semantics/KeccakCells; do \
           lean -R /opt/leanvm/formal/lean_vm "/opt/leanvm/formal/lean_vm/$mod.lean" \
             -o "/opt/extra-lean/lib/$mod.olean" -i "/opt/extra-lean/lib/$mod.ilean"; \
         done; \
         python3 -c "import os, pathlib; seen = {}; \
[seen.setdefault(rel, p) == p or (_ for _ in ()).throw( RuntimeError(f\"duplicate olean: {rel}\") ) \
 for r in filter(None, os.environ[\"LEAN_PATH\"].split(\":\")) if pathlib.Path(r).is_dir() \
 for dp, _, fns in os.walk(r, followlinks=True) for fn in fns if fn.endswith(\".olean\") \
 for rel, p in [(str(pathlib.Path(dp, fn).relative_to(r)), str(pathlib.Path(dp, fn).resolve()))]]; \
req = [\"CompPoly/Fields/Binary/BF64.olean\", \"Statement/Theorems.olean\", \
       \"Common/Indiff/Main.olean\", \"LeanXmss/Codec.olean\", \"XmssSecurity/Rpm.olean\", \
       \"Sphincs/Security.olean\", \"LeanSphincs/Model/SignatureScheme.olean\", \"LeanDa/End.olean\", \
       \"PqDas/Defs.olean\", \"LeanVM/Parameters/Field.olean\", \"OptimalOTS/WholeWords.olean\", \
       \"OptimalOTS/OracleAlgorithm.olean\", \"OptimalOTS/Riscv.olean\", \"RiscvZkvm/Rv64.olean\"]; \
missing = [m for m in req if m not in seen]; \
assert not missing, f\"missing sentinels: {missing}\"" \
       ' \
    && rm -rf /tmp/ots-formal \
    && chmod -R a+rX /opt/riscv-zkvm /opt/ots-golf /opt/extra-lean
# Replace only the two bundled kernels; lean, leanexport, leanchecker,
# leanchecker-paranoid, lean4lean and nanoda_bin stay as shipped in 4.36.0.
COPY --from=checkers --chmod=0755 /out/con-leche /out/con-ron /opt/lean/bin/
RUN test -x /opt/lean/bin/con-leche && /opt/lean/bin/con-leche --help >/dev/null \
    && test -x /opt/lean/bin/con-ron && /opt/lean/bin/con-ron --help >/dev/null
WORKDIR /opt/full-lean
USER 65534:65534
