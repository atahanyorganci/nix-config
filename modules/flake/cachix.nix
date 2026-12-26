{
  lib,
  config,
  ...
}: {
  options.flake.cache = lib.mkOption {
    type = lib.types.submodule {
      options = {
        name = lib.mkOption {type = lib.types.str;};
        url = lib.mkOption {type = lib.types.str;};
        publicKey = lib.mkOption {type = lib.types.str;};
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
