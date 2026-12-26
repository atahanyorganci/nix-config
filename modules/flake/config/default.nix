# The flake's hand-written values. Their options are declared and described in
# `cachix.nix` (`cache`), `me/default.nix` (`me`) and `infra.nix` (`infra`).
{config, ...}: let
  inherit (config.flake.me) ssh;
in {
  config.flake = rec {
    # The Cachix cache CI pushes to and every host substitutes from.
    cache = {
      name = "atahanyorganci";
      publicKey = "atahanyorganci.cachix.org-1:r9ZNvFHFKPxydR+do9PhRGHk2x/MuxG5U8ilm7t9mWs=";
      url = "https://${cache.name}.cachix.org";
    };
    # The user on every host.
    me = {
      name = "Atahan Yorgancı";
      email = "atahanyorganci@hotmail.com";
      username = "atahan";
      shell = "fish";
      authorizedKeys = [ssh.publicKey];
      # The YubiKey's; `key`, `ssh` and the rest of `gpg` are read from it.
      gpg.publicKey = ./yubi.asc;
    };
    # What the hosts and the Alchemy stacks (`packages/stack`) share.
    infra = rec {
      domain = "yorganci.dev";
      netbirdManagementDomain = "netbird.${domain}";
      mailDomain = "mail.${domain}";
      admin = {
        name = "admin";
        email = "admin@${domain}";
        passwordSecret = "admin/password";
      };
      axiom.dataset = "otel";
    };
  };
}
