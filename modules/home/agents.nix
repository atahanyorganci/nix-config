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
  }: {
    options.agents.enable = lib.mkEnableOption "Agent harnesses";
    config = lib.mkIf config.agents.enable {
      # The usage widget otherwise asks `localhost:3000`, where the gateway
      # used to run.
      home.sessionVariables.PI_USAGE_ENDPOINT = "${gateway}/_/usage";

      # Lets agents drive the real browser over MCP (`browse mcp`); pair the
      # Chromium extension with `browse install` or `browse pair`.
      home.packages = [pkgs.browse];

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

        # fetch-content shells out to all four: ImageMagick to validate and
        # downscale images, poppler to pull figures out of PDFs, gh to read
        # GitHub through the API instead of its rendered pages, and ffmpeg to
        # turn the HLS manifests and split video/audio streams that cobalt
        # resolves into single playable files. Putting them on pi's PATH rather
        # than depending on the user's profile keeps the extension working
        # regardless of what is installed globally.
        extraPackages = [
          pkgs.imagemagick
          pkgs.poppler-utils
          pkgs.gh
          pkgs.ffmpeg
        ];

        extensions = [
          # Each bundle is a directory holding a single self-contained
          # index.js, so they are pointed at individually rather than through
          # the package's `pi` manifest.
          {
            name = "web-search";
            src = "${pkgs.yorganci-pi-extension}/web-search";
          }
          {
            name = "fetch-content";
            src = "${pkgs.yorganci-pi-extension}/fetch-content";
          }
          {
            name = "context7";
            src = "${pkgs.yorganci-pi-extension}/context7";
          }
          {
            name = "usage";
            src = "${pkgs.yorganci-pi-extension}/usage";
          }
          {
            name = "llm-gateway";
            src = "${pkgs.yorganci-pi-extension}/llm-gateway";
          }
        ];
      };
    };
  };
}
