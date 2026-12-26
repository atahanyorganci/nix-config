{
  # Rex.app: the macOS client for Rex. It is not on Homebrew (so not in
  # nix-casks); it ships via Sparkle, whose appcast lists versioned DMGs that
  # stay published. Sparkle's own updates are disabled in `modules/home/rex` so
  # the app stays at this pin.
  #
  # Bump with `nix run .#rex-app-update`; see modules/pkgs/rex-update.
  #
  # Kept apart from `pkgs.rex` (the CLI): the app is released on its own cadence
  # and embeds its own server binary
  # (`Contents/Helpers/Rex Server.rex`), which it installs under
  # `~/Library/Application Support/com.superlogical.rex` at runtime.
  flake.overlays.rex-app = final: prev: let
    # Not from `final`: the guard below decides the overlay's attribute names, so
    # reading `final` there recurses infinitely.
    inherit (prev) lib;
    sources = lib.importJSON ./sources.json;
    source = sources.systems.${final.stdenv.hostPlatform.system};
  in
    lib.optionalAttrs (sources.systems ? ${prev.stdenv.hostPlatform.system}) {
      rex-app = final.stdenvNoCC.mkDerivation {
        pname = "rex-app";
        inherit (sources) version;

        src = final.fetchurl {inherit (source) url sha256;};

        # The DMG is HFS+, so undmg handles it (no hdiutil needed).
        nativeBuildInputs = [final.undmg];
        sourceRoot = "Rex.app";

        dontConfigure = true;
        dontBuild = true;
        # Keep the signed bundle byte-for-byte; any change breaks the signature.
        dontFixup = true;

        installPhase = ''
          runHook preInstall
          mkdir -p $out/Applications/Rex.app
          cp -R . $out/Applications/Rex.app
          runHook postInstall
        '';

        meta = {
          description = "Rex, the multiplexer for all work (macOS app)";
          homepage = "https://superlogical.com";
          license = lib.licenses.unfree;
          platforms = lib.attrNames sources.systems;
          sourceProvenance = [lib.sourceTypes.binaryNativeCode];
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
      inherit (pkgs) rex-app;
    };
  };
}
