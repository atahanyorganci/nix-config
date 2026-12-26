{
  lib,
  config,
  ...
}: {
  options.flake.cache = lib.mkOption {
    description = "The Cachix cache CI pushes packages to and every host substitutes from.";
    type = lib.types.submodule {
      options = {
        name = lib.mkOption {
          type = lib.types.str;
          description = "Name of the cache on Cachix, as `cachix push` takes it.";
          example = "example";
        };
        url = lib.mkOption {
          type = lib.types.str;
          description = "URL Nix substitutes from.";
          example = lib.literalExpression ''"https://''${cache.name}.cachix.org"'';
        };
        publicKey = lib.mkOption {
          type = lib.types.str;
          description = "Key the cache's store paths are signed with, as `trusted-public-keys` takes it.";
          example = "example.cachix.org-1:AAAA...";
        };
      };
    };
  };

  config = {
    flake.modules.nixos.cachix = {
      nix.settings = {
        substituters = [config.flake.cache.url];
        trusted-public-keys = [config.flake.cache.publicKey];
      };
    };

    # Determinate Nix runs the daemon on Darwin, so `nix.settings` would be
    # ignored; the daemon reads these from `/etc/nix/nix.custom.conf`.
    flake.modules.darwin.cachix = {
      determinateNix.customSettings = {
        extra-substituters = [config.flake.cache.url];
        extra-trusted-public-keys = [config.flake.cache.publicKey];
      };
    };
  };
}
