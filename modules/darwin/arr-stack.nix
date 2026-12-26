{...}: {
  flake.modules.darwin.arr-stack = {
    config,
    lib,
    user,
    ...
  }: let
    cfg = config.arr-stack;
    inherit
      (lib)
      mkEnableOption
      mkOption
      types
      mkIf
      ;
  in {
    options.arr-stack = {
      enable =
        mkEnableOption "Arr Stack"
        // {
          description = ''
            Enable Arr Stack services including:
            - Sonarr
            - Radarr
            - Prowlarr
            - Bazarr
            - Transmission
            - Jellyfin
          '';
        };
      domain = mkOption {
        type = types.str;
        description = "The domain name for the Arr Stack.";
        example = lib.literalExpression "infra.domain";
      };
      listenAddress = mkOption {
        type = types.str;
        default = "*";
        description = "Bind address for Sonarr/Radarr/Prowlarr/Bazarr (and Transmission RPC).";
      };
      networkMounts = mkOption {
        type = types.listOf types.str;
        default = [];
        example = ["/System/Volumes/Data/nas/media"];
        description = ''
          NFS automounts the library is on, for Sonarr, Radarr, Bazarr and Jellyfin
          (their `networkMounts`): they start through the privacy-grant
          launcher once these are mounted.
        '';
      };
    };
    config = mkIf cfg.enable (let
      privateHttpService = port: accessGroups: {
        inherit port;
        expose = {
          enable = true;
          private = true;
          inherit accessGroups;
        };
        auth = {type = "none";};
      };
      publicHttpService = port: {
        inherit port;
        expose = {
          enable = true;
          private = false;
          accessGroups = ["Admin" "User"];
        };
        auth = {type = "none";};
      };
    in {
      httpServices = {
        tv = privateHttpService config.services.sonarr.settings.port ["Admin"];
        film = privateHttpService config.services.radarr.settings.port ["Admin"];
        indexer = privateHttpService config.services.prowlarr.settings.port ["Admin"];
        subtitles = privateHttpService config.services.bazarr.settings.port ["Admin"];
        watch = publicHttpService 8096;
        download = privateHttpService config.services.transmission.settings."rpc-port" ["Admin"];
      };
      services = {
        sonarr = {
          enable = true;
          settings.bind-address = cfg.listenAddress;
          inherit (cfg) networkMounts;
        };
        radarr = {
          enable = true;
          settings.bind-address = cfg.listenAddress;
          inherit (cfg) networkMounts;
        };
        prowlarr = {
          enable = true;
          settings.bind-address = cfg.listenAddress;
        };
        # Writes subtitles next to the videos, so it needs the library too.
        bazarr = {
          enable = true;
          settings.bind-address = cfg.listenAddress;
          inherit (cfg) networkMounts;
        };
        transmission = {
          enable = true;
          settings = {
            rpc-bind-address =
              if cfg.listenAddress == "*"
              then "0.0.0.0"
              else cfg.listenAddress;
            rpc-whitelist-enabled = true;
            rpc-whitelist = "127.0.0.1,100.*.*.*";
            rpc-host-whitelist-enabled = true;
            rpc-host-whitelist = "download.${cfg.domain}";
          };
        };
        jellyfin = {
          enable = true;
          inherit (cfg) networkMounts;
          knownProxies = ["100.64.0.0/10"];
          oidc = {
            enable = true;
            publicUrl = "https://watch.${cfg.domain}";
            # Sign-in through Authelia only; the apps use Quick Connect.
            passwordLogin = false;
            usernameClaim = "email";
            # Keep admin when signing in with the LLDAP email.
            canonicalUsername = user.email;
            canonicalUserId = "5A8A2446-9984-479D-BBBC-8D86EDFBA8D0";
          };
        };
      };
    });
  };
}
