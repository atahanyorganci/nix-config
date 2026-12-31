{
  # Sail has no published Zed extension. `TinyuengKwan/sail-zed` is the
  # community extension, but its manifest pins a tree-sitter-sail revision that
  # no longer exists and its grammar path is wrong, so Zed cannot build it.
  #
  # Package the syntax layer here instead: the extension's language config and
  # queries, plus a grammar wasm compiled from the current tree-sitter-sail
  # parser. Zed treats a symlink in `extensions/installed` as a dev extension;
  # see `modules/home/zed`.
  flake.overlays.sail-zed = final: _prev: {
    sail-zed = let
      extensionSrc = final.fetchFromGitHub {
        owner = "TinyuengKwan";
        repo = "sail-zed";
        rev = "cf1387225ca4b46d91bb63b47c1063b369a3bced";
        hash = "sha256-PwRZ5cx3lPyOYCJ/p0dVPRT0E8UkT/Tl4nG07ud/Lw4=";
      };

      grammarSrc = final.fetchFromGitHub {
        owner = "TinyuengKwan";
        repo = "tree-sitter-sail";
        rev = "117c812b8f92579b3e8b19671c7491aab45e5709";
        hash = "sha256-jSHdjUoorgAlG9HGi3538fqmJATiYL29Ix45IhFvQcc=";
      };

      # Cross clang from nixpkgs' wasm32-wasip1 package set. The parser has no
      # libc dependencies, so link it without the wasi startup files and leave
      # only the imports tree-sitter's wasm loader provides.
      cc = final.pkgsCross.wasm32-wasip1.stdenv.cc;
    in
      final.stdenv.mkDerivation {
        pname = "sail-zed";
        version = "0.1.0";

        dontUnpack = true;
        dontConfigure = true;

        nativeBuildInputs = [cc];

        buildPhase = ''
          ${cc}/bin/wasm32-unknown-wasip1-cc \
            -fPIC -shared -Os -nostdlib \
            -Wl,--no-entry \
            -Wl,--export=tree_sitter_sail \
            -Wl,--max-memory=4294967296 \
            -o sail.wasm \
            -I ${grammarSrc}/src \
            ${grammarSrc}/src/parser.c
        '';

        installPhase = ''
          mkdir -p $out/languages $out/grammars
          cp -r ${extensionSrc}/languages/sail $out/languages/sail
          cp sail.wasm $out/grammars/sail.wasm
          cp ${extensionSrc}/LICENSE $out/LICENSE

          # Syntax only: the upstream manifest's language server section needs
          # a compiled Rust extension, and its release download points at a
          # sail-lsp release without assets.
          cat > $out/extension.toml <<'EOF'
          id = "sail"
          name = "Sail"
          description = "Sail language support."
          version = "0.1.0"
          schema_version = 1
          authors = ["Tinyueng Kwan <kwantinyueng@gmail.com>"]
          repository = "https://github.com/TinyuengKwan/sail-zed"

          [grammars.sail]
          repository = "https://github.com/TinyuengKwan/tree-sitter-sail"
          rev = "117c812b8f92579b3e8b19671c7491aab45e5709"
          EOF
        '';

        meta = {
          description = "Sail language support for Zed";
          homepage = "https://github.com/TinyuengKwan/sail-zed";
          license = final.lib.licenses.mit;
        };
      };
  };

  perSystem = {pkgs, ...}: {
    packages.sail-zed = pkgs.sail-zed;
  };
}
