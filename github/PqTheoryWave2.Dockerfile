# Dedicated Wave 2 pq-theory verifier image (Lean 4.36.0 + Mathlib + VCVio@27feb655+#1547@60ceac56
# with 7 sorry target declarations stripped + ArkLib@08dd9464aa25 + CompPoly + PolyFun
# + QuantumFoundations + 6 independent kernels).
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

# 1. Materialize VCVio@main (27feb655b193) + VCVio#1547 (60ceac56e0d3) at /opt/vcvio
#    and cleanly strip the 7 open sorry target declarations.
RUN mkdir -p /opt/vcvio && cd /opt/vcvio && git init \
    && git remote add origin https://github.com/Verified-zkEVM/VCVio.git \
    && git fetch --depth=50 origin 27feb655b193341c6405d05ec4b0028284b44779 \
    && git checkout -b wave2-vcvio FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 27feb655b193341c6405d05ec4b0028284b44779 \
    && git fetch --depth=50 origin 60ceac56e0d3e113d52c9f7182ab42102f337bf6 \
    && git -c user.name="Build" -c user.email="build@local" -c commit.gpgsign=false merge --no-edit FETCH_HEAD \
    && test "$(cat lean-toolchain)" = leanprover/lean4:v4.36.0 \
    && python3 - <<'PY'
import pathlib, re

strips = {
    "VCVio/Quantum/Oracle/Permutation/Commutator.lean": [
        (69, 100, "theorem perm_commutator_bound_target"),
    ],
    "VCVio/Quantum/Oracle/Permutation/DuplexSplitConcentration.lean": [
        (403, 483, "theorem lemmaC_concentration"),
    ],
    "VCVio/Quantum/Oracle/Permutation/DuplexStateRestoration.lean": [
        (468, 516, "theorem q2_duplex_state_restoration_qrom_target"),
    ],
    "VCVio/Quantum/VC/Merkle/PermMultiExtractable.lean": [
        (1333, 1398, "theorem perm_sponge_extract_binding_target"),
        (871, 914, "theorem perm_merkle_multiExtractable_target"),
    ],
    "VCVio/Quantum/VC/Merkle/SharedMultiExtractable.lean": [
        (408, 445, "theorem shared_isMultiExtractableWith"),
    ],
}

for rel, ranges in strips.items():
    p = pathlib.Path(rel)
    lines = p.read_text().splitlines(keepends=True)
    for s, e, needle in ranges:
        chunk = "".join(lines[s - 1 : e])
        assert needle in chunk and "sorry" in chunk, f"mismatch in {rel} {s}-{e}"
        del lines[s - 1 : e]
    p.write_text("".join(lines))

bad = []
for p in sorted(pathlib.Path("VCVio").rglob("*.lean")):
    clean = re.sub(r"(?s)/-.*?-/", "", p.read_text())
    clean = re.sub(r"--.*", "", clean)
    if re.search(r"\bsorry\b", clean):
        bad.append(str(p))
assert not bad, f"remaining sorry in VCVio/: {bad}"
print("Stripped 7 sorry targets and verified 0 remaining sorry in VCVio/")
PY

# 2. Materialize ArkLib@main (08dd9464aa25) at /opt/full-lean, overriding VCVio -> /opt/vcvio
RUN mkdir -p /opt/full-lean && cd /opt/full-lean && git init \
    && git remote add origin https://github.com/Verified-zkEVM/ArkLib.git \
    && git fetch --depth=1 origin 08dd9464aa25b80202f3877103676d59f24aa013 \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 08dd9464aa25b80202f3877103676d59f24aa013 \
    && test "$(cat lean-toolchain)" = leanprover/lean4:v4.36.0 \
    && python3 - <<'PY'
import json, pathlib

p = pathlib.Path("lakefile.toml")
s = p.read_text()
old = '[[require]]\nname = "VCVio"\ngit = "https://github.com/Verified-zkEVM/VCVio"\nrev = "a67dc14a18c8fb0327b8d23d7207652d5f318c29"'
new = '[[require]]\nname = "VCVio"\npath = "/opt/vcvio"'
assert old in s, "VCVio require block not found in lakefile.toml"
p.write_text(s.replace(old, new, 1))

mp = pathlib.Path("lake-manifest.json")
m = json.loads(mp.read_text())
for pkg in m["packages"]:
    if pkg["name"] == "VCVio":
        pkg.clear()
        pkg.update({
            "type": "path",
            "scope": "",
            "name": "VCVio",
            "manifestFile": "lake-manifest.json",
            "inherited": False,
            "dir": "/opt/vcvio",
            "configFile": "lakefile.lean",
        })
mp.write_text(json.dumps(m, indent=2) + "\n")
PY
RUN cd /opt/full-lean \
    && lake exe cache get \
    && test "$(git -C .lake/packages/mathlib rev-parse HEAD)" = fc4f59e577feb1a4956671bc04ac18aaaf8cd842 \
    && test "$(git -C .lake/packages/QuantumFoundations rev-parse HEAD)" = 5ecbeec205ce3e9e4a5b7cb900c181884856ba19 \
    && test "$(git -C .lake/packages/PolyFun rev-parse HEAD)" = ecbda703308f84f08f5c3532abe8d136f025a652 \
    && test "$(git -C .lake/packages/CompPoly rev-parse HEAD)" = ab99722d732540d50314d07589c202266ed0b845 \
    && bash -o pipefail -c "lake build VCVio 2>&1 | tee /tmp/vcvio-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/vcvio-build.log \
    && bash -o pipefail -c "lake build ArkLib 2>&1 | tee /tmp/arklib-build.log" \
    && ! grep -q "declaration uses 'sorry'" /tmp/arklib-build.log \
    && rm -f /tmp/vcvio-build.log /tmp/arklib-build.log \
    && rm -rf /root/.cache/mathlib \
    && chmod -R a+rX /opt/full-lean /opt/vcvio

COPY --from=checkers --chmod=0755 /out/con-leche /out/con-ron /opt/lean/bin/
RUN test -x /opt/lean/bin/con-leche && /opt/lean/bin/con-leche --help >/dev/null \
    && test -x /opt/lean/bin/con-ron && /opt/lean/bin/con-ron --help >/dev/null \
    && git config --system --add safe.directory '*'
WORKDIR /opt/full-lean
USER 65534:65534
