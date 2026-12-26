{
  inputs,
  config,
  lib,
  ...
}: {
  options.flake.darwinConfigurations = lib.mkOption {
    type = lib.types.lazyAttrsOf lib.types.raw;
    default = {};
  };

  config.perSystem = {system, ...}: {
    _module.args.pkgs = import inputs.nixpkgs {
      inherit system;
      config = {
        allowUnfree = true;
        allowBroken = true;
      };
      overlays = lib.attrValues config.flake.overlays;
    };
    packages.nixos-anywhere = inputs.nixos-anywhere.packages.${system}.default;
  };
}
