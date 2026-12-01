{
  flake.modules.darwin.bazarr = {
    config,
    lib,
    pkgs,
    user,
    ...
  }: let
    inherit
      (lib)
      mkEnableOption
      mkOption
      types
      mkPackageOption
      mkIf
      ;
    cfg = config.services.bazarr;
    # Through the launcher and the mount wait when the library is on NFS.
    programArguments = args:
      if cfg.networkMounts == []
      then args
      else [config.tccLauncher.path config.nfsClient.waitForMounts] ++ cfg.networkMounts ++ ["--"] ++ args;
    # Bazarr reads `DYNACONF_<SECTION>__<KEY>` over its config.yaml, as the
    # NixOS module does; `@json` keeps the value's type.
    dynaconf = value: "@json ${builtins.toJSON value}";
  in {
    options = {
      services.bazarr = {
        enable =
          mkEnableOption "bazarr"
          // {
            description = ''
              Whether to enable Bazarr, a subtitle manager for Sonarr and Radarr.

              Bazarr can be controlled via the WebUI (http://127.0.0.1:6767/ by default).
            '';
          };
        package = mkPackageOption pkgs "bazarr" {};
        dataDir = mkOption {
          type = types.path;
          default = "/Users/${user.username}/Library/Application Support/Bazarr";
          defaultText = "/Users/\${user.username}/Library/Application Support/Bazarr";
          description = "The directory where Bazarr stores its configuration, database and logs.";
        };
        logDir = mkOption {
          type = types.path;
          default = "/Users/${user.username}/Library/Logs/Bazarr";
          defaultText = "/Users/\${user.username}/Library/Logs/Bazarr";
          description = "Directory for launchd's stdout/stderr logs (Bazarr's own log is under `dataDir`/log).";
        };
        settings = mkOption {
          description = "Settings for Bazarr configuration.";
          default = {};
          type = types.submodule {
            options = {
              bind-address = mkOption {
                type = types.str;
                default = "127.0.0.1";
                description = "The address to bind the web interface to (`*` for all).";
              };
              port = mkOption {
                type = types.port;
                default = 6767;
                description = "The port for the Bazarr web interface.";
              };
            };
          };
        };
        networkMounts = mkOption {
          type = types.listOf types.str;
          default = [];
          example = ["/System/Volumes/Data/nas/media"];
          description = ''
            NFS automounts (`nfsClient.automounts`) the library is on. When
            set, Bazarr starts through the privacy-grant launcher
            (`tccLauncher`), which holds the Network Volumes grant across
            updates, and only once every one of them is mounted.
          '';
        };
        extraFlags = mkOption {
          type = types.listOf types.str;
          default = [];
          example = ["--debug"];
          description = "Extra flags passed to the Bazarr command in the service definition.";
        };
      };
    };
    config = mkIf cfg.enable {
      assertions = [
        {
          assertion = cfg.networkMounts != [] -> config.tccLauncher.enable && config.nfsClient.enable;
          message = "services.bazarr.networkMounts needs tccLauncher.enable and nfsClient.enable.";
        }
      ];

      # Create necessary directories during system activation
      system.activationScripts.postActivation.text = ''
        echo "Creating Bazarr directories..."

        mkdir -p '${cfg.dataDir}' && chown -R '${user.username}' '${cfg.dataDir}'
        mkdir -p '${cfg.logDir}' && chown -R '${user.username}' '${cfg.logDir}'
      '';

      launchd.user.agents.bazarr = {
        serviceConfig = {
          Label = "media.bazarr.daemon";
          ProgramArguments = programArguments (
            [
              "${lib.getExe cfg.package}"
              "--config=${cfg.dataDir}"
              "--no-update"
            ]
            ++ cfg.extraFlags
          );
          WorkingDirectory = cfg.dataDir;
          RunAtLoad = true;
          KeepAlive = {
            SuccessfulExit = false;
            Crashed = true;
          };
          StandardOutPath = "${cfg.logDir}/launchd-stdout.log";
          StandardErrorPath = "${cfg.logDir}/launchd-stderr.log";
          ProcessType = "Background";
          ThrottleInterval = 15;
          EnvironmentVariables = {
            DYNACONF_GENERAL__IP = dynaconf cfg.settings.bind-address;
            DYNACONF_GENERAL__PORT = dynaconf cfg.settings.port;
            # Updated through Nix, not by itself.
            DYNACONF_GENERAL__AUTO_UPDATE = dynaconf false;
            DYNACONF_ANALYTICS__ENABLED = dynaconf false;
          };
        };
      };

      # Make Bazarr available in PATH
      environment.systemPackages = [cfg.package];
    };
  };
}
