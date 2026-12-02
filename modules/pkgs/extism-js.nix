# extism-js on macOS build machines, with Hydra's WebAssembly core.
#
# Immich builds its plugins with extism-js, which embeds `js_pdk_core.wasm`
# (`pkgsCross.wasm32-wasip1.extism-js-core`). nixpkgs builds that core on the
# build machine through the wasm32-wasip1 cross package set, whose build-side
# tools (nodejs for npm, binaryen for wasm-opt, the Rust toolchain) come from
# a Darwin stdenv bootstrapped differently from the native one: different
# store paths, in no binary cache. Every nixpkgs bump that moved one of them
# had venus compile Node.js (and binaryen, and possibly rustc) from source.
#
# The core is a .wasm file, the same whichever machine built it, so take the
# one Hydra built on x86_64-linux at the same nixpkgs pin. Darwin only
# substitutes it from cache.nixos.org; it cannot build it. If the pin moves
# before Hydra has built it (or Hydra's build fails), the deploy stops with a
# "required system or feature not available" error for x86_64-linux: wait for
# Hydra, or pin nixpkgs back.
#
# The CLI itself is built natively, with sources from the native package set
# so no fetcher comes from the cross set either. Linux keeps the stock package
# (and its binary cache).
{inputs, ...}: {
  flake.overlays.extism-js = _final: prev: {
    extism-js =
      if !prev.stdenv.buildPlatform.isDarwin
      then prev.extism-js
      else let
        wasmCore = inputs.nixpkgs.legacyPackages.x86_64-linux.pkgsCross.wasm32-wasip1.extism-js-core;
        # Only its sources are used; the package itself is never built here.
        sources = prev.extism-js-core;
      in
        assert prev.lib.assertMsg (wasmCore.version == prev.extism-js.version && sources.version == prev.extism-js.version)
        "extism-js overlay: extism-js ${prev.extism-js.version}, but the wasm core is ${wasmCore.version}";
          prev.extism-js.overrideAttrs (old: {
            inherit (sources) src cargoDeps;
            env = old.env // {EXTISM_ENGINE_PATH = "${wasmCore}/bin/js_pdk_core.wasm";};
          });
  };
}
