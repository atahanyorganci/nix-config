{inputs, ...}: {
  # Autolith: a live, self-modifying Common Lisp agent. `autolith` bundles the
  # GUI, `autolith-headless` is the terminal agent alone.
  #
  # To update, bump the release tag in flake.nix, run `nix flake lock`, then
  # `just autolith-release` to have CI build it and push it to Cachix.
  #
  # The guard reads `prev`: an overlay whose attribute names depend on `final`
  # recurses infinitely.
  flake.overlays.autolith = _final: prev: let
    system = prev.stdenv.hostPlatform.system;
    # Upstream's derivations carry no `version`, which the release tooling needs.
    # Merging it into the attrset leaves the store paths identical to upstream's.
    version = prev.lib.trim (builtins.readFile "${inputs.autolith}/VERSION");
    withVersion = pkg: pkg // {inherit version;};
  in
    prev.lib.optionalAttrs (inputs.autolith.packages ? ${system}) {
      autolith = withVersion inputs.autolith.packages.${system}.autolith;
      autolith-headless = withVersion inputs.autolith.packages.${system}.autolith-headless;
    };

  perSystem = {
    pkgs,
    lib,
    system,
    ...
  }: {
    packages = lib.optionalAttrs (inputs.autolith.packages ? ${system}) {
      inherit (pkgs) autolith autolith-headless;
    };
  };
}
