{config, ...}: let
  # The agent gateway on mars, which serves the models under `/v1` and each
  # account's limits under `/_/usage`.
  gateway = config.flake.agentGateway.url;
in {
  flake.modules.homeManager.agents = {
    lib,
    config,
    pkgs,
    ...
  }: let
    autolith =
      if pkgs.stdenv.hostPlatform.isDarwin
      then pkgs.autolith
      else pkgs.autolith-headless;
  in {
    options.agents.enable = lib.mkEnableOption "Agent harnesses";
    config = lib.mkIf config.agents.enable {
      # The usage widget otherwise asks `localhost:3000`, where the gateway
      # used to run.
      home.sessionVariables.PI_USAGE_ENDPOINT = "${gateway}/_/usage";

      home.packages = with pkgs; [
        browse
        autolith
      ];

      programs.pi = {
        enable = true;
        settings = {
          defaultProvider = "llm-gateway";
          defaultModel = "claude-code/claude-opus-5-6";
          defaultThinkingLevel = "high";
          quietStartup = true;
          tuiMode = "regular";
          compaction.enabled = true;
          hideThinkingBlock = false;
          # Pi ships "dark" and "light" only; it has no Stylix target, so
          # follow the shared polarity rather than hardcoding a theme.
          theme =
            if config.stylix.polarity == "light"
            then "light"
            else "dark";
        };

        # Ctrl+T toggles thinking blocks and persists the result to
        # settings.json, which then counts as a local edit and blocks later
        # activations from updating the file. Keep them always visible.
        keybindings."app.thinking.toggle" = [];

        # fetch-content shells out to ImageMagick (validate and downscale
        # images), poppler (PDF figures), gh (GitHub API) and ffmpeg (HLS and
        # video streams from cobalt). Dictation records with ffmpeg, too.
        # web-search shells out to curl-impersonate's Firefox profile for
        # DuckDuckGo. Putting them on pi's PATH rather than depending on the
        # user's profile keeps the extension working regardless of what is
        # installed globally.
        extraPackages = [
          pkgs.imagemagick
          pkgs.poppler-utils
          pkgs.gh
          pkgs.ffmpeg
          pkgs.curl-impersonate
        ];

        extensions = [
          # One self-contained bundle registers every feature; its root directory
          # contains index.js.
          {
            name = "yorganci";
            src = "${pkgs.yorganci-pi-extension}";
          }
        ];
      };
    };
  };
}
