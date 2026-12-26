{
  # Rex: the terminal multiplexer from Superlogical, repackaged from the release
  # binary. Trimmed from upstream's prebuilt flake
  # (https://pkgs.superlogical.com/rex/nix/preview.tar.gz), whose NixOS and Home
  # Manager modules we do not use; look there first if a new release breaks.
  #
  # Bump with `nix run .#rex-update`; see modules/pkgs/rex-update.
  #
  # This intentionally shadows nixpkgs' `rex`, the unrelated (R)?ex Perl
  # automation framework.
  flake.overlays.rex = final: prev: let
    # Not from `final`: the guard below decides the overlay's attribute names, so
    # reading `final` there recurses infinitely.
    inherit (prev) lib;
    inherit (final) stdenv;
    sources = lib.importJSON ./sources.json;
    source = sources.systems.${stdenv.hostPlatform.system};
  in
    lib.optionalAttrs (sources.systems ? ${prev.stdenv.hostPlatform.system}) {
      rex = final.stdenvNoCC.mkDerivation {
        pname = "rex";
        inherit (sources) version;

        src = final.fetchurl {inherit (source) url sha256;};
        # The archive has no enclosing directory.
        sourceRoot = ".";

        nativeBuildInputs =
          [final.ncurses]
          ++ lib.optional stdenv.hostPlatform.isLinux final.patchelf
          ++ lib.optional (lib.hasSuffix ".zip" source.url) final.unzip;

        # Any change to the macOS binary breaks its signature.
        dontStrip = true;
        # `patchelf --shrink-rpath` would drop PAM, which Rex only dlopens.
        dontPatchELF = true;

        # Rex looks for its `rex-net-*` helpers (absent before 1.0) next to
        # itself, and sets BROWSER=rex-open in its terminals.
        installPhase = ''
          runHook preInstall
          install -Dm755 -t $out/bin rex
          for helper in rex-net-*; do
            [ -f "$helper" ] || continue
            install -Dm755 -t $out/bin "$helper"
          done
          ln -s rex $out/bin/rex-open
          runHook postInstall
        '';

        # The rpath must be set before the interpreter, in a separate command:
        # patchelf 0.19 corrupts the binary otherwise (NixOS/patchelf#674),
        # which also rules out autoPatchelfHook. Static helpers have no
        # interpreter and need no patching.
        #
        # The terminfo entry is compiled from the source the binary embeds, so
        # it always matches the release.
        postInstall =
          lib.optionalString stdenv.hostPlatform.isLinux ''
            for bin in $out/bin/rex $out/bin/rex-net-*; do
              [ -f "$bin" ] || continue
              patchelf --print-interpreter "$bin" >/dev/null 2>&1 || continue
              patchelf --set-rpath ${lib.makeLibraryPath [final.glibc final.pam]} "$bin"
              patchelf --set-interpreter "$(cat ${stdenv.cc}/nix-support/dynamic-linker)" "$bin"
            done
          ''
          + ''
            $out/bin/rex terminfo show >xterm-rex.ti
            mkdir -p $out/share/terminfo
            tic -x -o $out/share/terminfo xterm-rex.ti
          '';

        # Proves the binary still starts, and that the entry resolves.
        doInstallCheck = true;
        installCheckPhase = ''
          runHook preInstallCheck
          $out/bin/rex --help >/dev/null
          TERMINFO=$out/share/terminfo infocmp xterm-rex >/dev/null
          runHook postInstallCheck
        '';

        meta = {
          description = "The multiplexer for all work";
          homepage = "https://superlogical.com";
          license = lib.licenses.unfree;
          sourceProvenance = [lib.sourceTypes.binaryNativeCode];
          platforms = lib.attrNames sources.systems;
          mainProgram = "rex";
        };
      };
    };

  perSystem = {
    pkgs,
    lib,
    system,
    ...
  }: {
    packages = lib.optionalAttrs ((lib.importJSON ./sources.json).systems ? ${system}) {
      inherit (pkgs) rex;
    };
  };
}
