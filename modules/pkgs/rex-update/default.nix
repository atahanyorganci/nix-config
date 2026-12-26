{
  # Bump Rex to the newest release on a track (`preview` or `stable`), and
  # regenerate the Home Manager options that describe it:
  #
  #   nix run .#rex-update -- preview \
  #     modules/pkgs/rex/sources.json modules/home/rex/generated/server-options.nix
  #   nix run .#rex-app-update -- preview \
  #     modules/pkgs/rex-app/sources.json modules/home/rex/generated/settings-options.nix
  #
  # To regenerate the options from the pinned releases instead, e.g. after
  # changing a generator (`-- --check` only reports whether they are current):
  #
  #   nix run .#rex-generate-options
  #   nix run .#rex-app-generate-options
  perSystem = {
    pkgs,
    lib,
    ...
  }: let
    inherit (pkgs.stdenv) hostPlatform;
    runtimeInputs = with pkgs; [alejandra ipsw python3 undmg];
    runtimeEnv =
      {SSL_CERT_FILE = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";}
      // lib.optionalAttrs hostPlatform.isLinux {
        REX_LOADER = "${pkgs.stdenv.cc.bintools.dynamicLinker} --library-path ${lib.makeLibraryPath [pkgs.glibc]}";
      };
  in {
    packages =
      {
        rex-update = pkgs.writeShellApplication {
          name = "rex-update";
          inherit runtimeInputs runtimeEnv;
          text = ''exec python3 ${./.}/rex_update.py rex-update "$@"'';
          meta.description = "Bump rex on a track and regenerate its options";
        };

        rex-app-update = pkgs.writeShellApplication {
          name = "rex-app-update";
          inherit runtimeInputs runtimeEnv;
          text = ''exec python3 ${./.}/rex_update.py rex-app-update "$@"'';
          meta.description = "Bump rex-app on a track and regenerate its options";
        };

        rex-generate-options = pkgs.writeShellApplication {
          name = "rex-generate-options";
          runtimeInputs = runtimeInputs ++ [pkgs.git];
          text = ''
            root="$(git rev-parse --show-toplevel)"
            exec python3 ${./.}/server_options.py \
              --rex ${lib.getExe pkgs.rex} \
              --version ${pkgs.rex.version} \
              --out "$root/modules/home/rex/generated/server-options.nix" \
              "$@"
          '';
          meta.description = "Regenerate rex.server.settings from the pinned Rex CLI";
        };
      }
      // lib.optionalAttrs (pkgs ? rex-app) {
        rex-app-generate-options = pkgs.writeShellApplication {
          name = "rex-app-generate-options";
          runtimeInputs = runtimeInputs ++ [pkgs.git];
          text = ''
            root="$(git rev-parse --show-toplevel)"
            exec python3 ${./.}/app_options.py \
              --app ${pkgs.rex-app}/Applications/Rex.app \
              --out "$root/modules/home/rex/generated/settings-options.nix" \
              "$@"
          '';
          meta.description = "Regenerate rex.settings from the pinned Rex.app";
        };
      };
  };
}
