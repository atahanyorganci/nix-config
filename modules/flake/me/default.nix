# `flake.me`: who the flake belongs to. Host and Home Manager modules receive it
# as `user`.
#
# Set by hand, in `config/default.nix`: `name`, `email`, `username`, `shell`,
# `authorizedKeys` and `gpg.publicKey`. The rest (`key`, `ssh` and the other
# `gpg` options) is what GnuPG reads from that public key, through
# `packages.gpg-key-info`:
#
#   info.json    everything read from the key, more than `me` exposes
#   public.asc   the public key itself
#   ssh.pub      its authentication subkey, as an SSH public key
#
# To change keys, export the new one over the file `gpg.publicKey` names:
#   gpg --armor --export <fingerprint> > modules/flake/config/yubi.asc
{
  lib,
  config,
  withSystem,
  ...
}: let
  inherit (lib) mkOption types;

  # `info.json` is read during evaluation, so the package has to be built for
  # the machine that evaluates, whatever host it evaluates. Pure evaluation
  # cannot tell which that is: it assumes the Mac deploys run from, and Linux
  # needs `--impure`. The description is the same from every system, and so are
  # the hosts.
  evaluator = builtins.currentSystem or "aarch64-darwin";
  package = withSystem evaluator ({config, ...}: config.packages.gpg-key-info);
  info = lib.importJSON "${package}/info.json";

  fingerprint = types.strMatching "[0-9A-F]{40}";
  keyId = types.strMatching "[0-9A-F]{16}";

  fromKey = description: type:
    mkOption {
      inherit type;
      readOnly = true;
      description = "${description} Read from `gpg.publicKey`.";
    };

  subkey = types.submodule {
    options = {
      fingerprint = mkOption {
        type = fingerprint;
        description = "Full fingerprint of the subkey.";
      };
      keyId = mkOption {
        type = keyId;
        description = "Long key ID: the last 16 digits of the fingerprint.";
      };
      keygrip = mkOption {
        type = types.strMatching "[0-9A-F]{40}";
        description = "What gpg-agent knows the key by, e.g. in `services.gpg-agent.sshKeys`.";
      };
      algorithm = mkOption {
        type = types.str;
        description = "Algorithm or curve, as GnuPG names it.";
        example = "ed25519";
      };
      created = mkOption {
        type = types.str;
        description = "When the key was created, in UTC.";
        example = "2025-01-31T12:00:00Z";
      };
      expires = mkOption {
        type = types.nullOr types.str;
        description = "When the key expires, in UTC; null if it never does. Nothing checks it.";
        example = "2027-01-31T12:00:00Z";
      };
    };
  };

  gpg = types.submodule {
    options = {
      publicKey = mkOption {
        type = types.path;
        # A store path of its own. The file's path inside the flake's source
        # would change with every edit to the flake.
        apply = path:
          builtins.path {
            inherit path;
            name = baseNameOf path;
          };
        example = lib.literalExpression "./key.asc";
        description = ''
          The public key file, as `gpg --armor --export` writes it. The YubiKey
          holds only the secret keys, so export it from a keyring that has it.
        '';
      };
      fingerprint = fromKey "Full fingerprint of the primary key, which identifies the whole key." fingerprint;
      subkeys =
        fromKey ''
          The subkeys that are not revoked, by role: `sign`, `encrypt` and
          `authenticate`. A role with two subkeys is an error, and so is a key
          without an `authenticate` one.
        ''
        (types.attrsOf subkey);
    };
  };
in {
  options.flake.me = mkOption {
    description = "Who the flake belongs to: the user on every host. Host and Home Manager modules receive it as `user`.";
    type = types.submodule {
      options = {
        name = mkOption {
          type = types.str;
          description = "Full name: the account's description, and the author of Git commits.";
          example = "Jane Doe";
        };
        email = mkOption {
          type = types.str;
          description = ''
            Email address: the author of Git commits, the contact for
            certificates, and the login in services that go by email.
          '';
          example = "jane@example.com";
        };
        username = mkOption {
          type = types.str;
          description = "Login name on every host, and the only one SSH accepts.";
          example = "jane";
        };
        shell = mkOption {
          type = types.str;
          description = "Login shell, as both its nixpkgs package and its `programs.<shell>` module are named.";
          example = "fish";
        };
        authorizedKeys = mkOption {
          type = types.listOf types.str;
          description = "SSH public keys that may log in as `username`, without comments.";
          example = lib.literalExpression "[config.flake.me.ssh.publicKey]";
        };
        key = fromKey "Long ID of the primary GPG key, which Git commits are signed with." keyId;
        ssh.publicKey = fromKey "The `authenticate` subkey as an SSH public key: the key itself, not a file, without a comment." types.str;
        gpg = mkOption {
          type = gpg;
          description = "The personal GPG key: its public key file, and what GnuPG reads from it.";
        };
      };
    };
  };

  config = {
    flake.me = {
      key = info.primary.keyId;
      ssh.publicKey = info.sshPublicKey;
      gpg = {
        inherit (info.primary) fingerprint;
        inherit (info) subkeys;
      };
    };

    perSystem = {pkgs, ...}: {
      packages.gpg-key-info =
        pkgs.runCommand "gpg-key-info" {
          nativeBuildInputs = [pkgs.gnupg pkgs.python3];
          inherit (config.flake.me.gpg) publicKey;
          meta.description = "What GnuPG reads from the personal public key";
        } ''
          python3 ${./gpg_key_info.py} "$publicKey" "$out"
        '';
    };
  };
}
