# `flake.infra`: the domains, addresses and accounts the hosts and the Alchemy
# stacks (`packages/stack`) have to agree on. Values are in `config/default.nix`.
{lib, ...}: {
  options.flake.infra = lib.mkOption {
    description = "Domains, addresses and accounts shared by the hosts and the Alchemy stacks.";
    type = lib.types.submodule {
      options = {
        domain = lib.mkOption {
          type = lib.types.str;
          description = ''
            Domain the services are published under, as `<service>.<domain>`.
            LLDAP's base DN and the Kerberos realm derive from it too, so
            changing it changes every Kerberos key.
          '';
          example = "example.com";
        };
        netbirdManagementDomain = lib.mkOption {
          type = lib.types.str;
          description = "Domain of the NetBird management server, which peers connect to and log in at.";
          example = lib.literalExpression ''"netbird.''${infra.domain}"'';
        };
        mailDomain = lib.mkOption {
          type = lib.types.str;
          description = ''
            Domain the hosts' mail (Authelia's codes and links, Vaultwarden's
            notices) is sent from. The NetbirdServer stack verifies it with
            SES and publishes its DKIM, MAIL FROM and DMARC records. A
            subdomain, so the apex stays free for a mailbox.
          '';
          example = lib.literalExpression ''"mail.''${infra.domain}"'';
        };
        admin = lib.mkOption {
          type = lib.types.submodule {
            options = {
              name = lib.mkOption {
                type = lib.types.str;
                description = "Username of the stack's admin: LLDAP's admin user, and NetBird's owner's display name.";
              };
              email = lib.mkOption {
                type = lib.types.str;
                description = ''
                  The admin's login wherever one has to look like an email:
                  NetBird's local users sign in with it, and LLDAP requires
                  one. Nothing is ever mailed to it.
                '';
              };
              passwordSecret = lib.mkOption {
                type = lib.types.str;
                description = ''
                  Key of the admin's password in the nix-secrets file of the
                  host running LLDAP and the NetBird server, `/`-separated like
                  a sops-nix secret name. LLDAP re-applies it at every start;
                  the NetbirdServer stack sets NetBird's owner up with it
                  once. 8 to 72 characters: NetBird's limits.
                '';
              };
            };
          };
          description = ''
            The account that owns the stack: NetBird's owner, a local user
            that signs in only with `netbird-server.bootstrap` on, and LLDAP's
            built-in admin, with one password. Authelia has no owner; people
            use their own LLDAP accounts.
          '';
        };
        axiom.dataset = lib.mkOption {
          type = lib.types.strMatching "[A-Za-z0-9-]{1,128}";
          description = ''
            Axiom dataset holding the OpenTelemetry logs and traces of every
            host's `otel-collector`. One `axiom:events:v1` dataset for both
            signals: the Personal plan allows three datasets. The HomeInfra
            stack creates it; hosts route to it by name.
          '';
        };
      };
    };
  };
}
