{
  config,
  lib,
  ...
}: let
  inherit (lib) types mkOption;
  infra = config.flake.infra;

  # Every reasoning effort a model can list, shared with pi.
  allEfforts = ["none" "low" "medium" "high" "xhigh" "max"];
  # What a model accepts unless it says otherwise; `max` is opt-in.
  defaultEfforts = lib.remove "max" allEfforts;

  # USD per million tokens.
  rates = {
    input = mkOption {type = types.number;};
    output = mkOption {type = types.number;};
    cacheRead = mkOption {
      type = types.nullOr types.number;
      default = null;
      description = "Cache-read rate; `null` bills cached tokens at the input rate.";
    };
    cacheWrite = mkOption {
      type = types.nullOr types.number;
      default = null;
      description = "Cache-write rate; `null` bills cache writes at the input rate.";
    };
  };

  costType = types.submodule {
    options =
      rates
      // {
        tiers = mkOption {
          type = types.listOf (types.submodule {
            options =
              rates
              // {
                inputTokensAbove = mkOption {
                  type = types.ints.positive;
                  description = "Prompt size at which these rates replace the base rates.";
                };
              };
          });
          default = [];
          description = "Prompt-size price breaks, each taking over above `inputTokensAbove`.";
        };
      };
  };

  modelType = types.submodule {
    options = {
      id = mkOption {
        type = types.str;
        description = "Model id the gateway serves, provider prefix included.";
      };
      name = mkOption {type = types.str;};
      contextWindow = mkOption {type = types.ints.positive;};
      maxTokens = mkOption {type = types.ints.positive;};
      efforts = mkOption {
        type = types.listOf (types.enum allEfforts);
        default = defaultEfforts;
        description = "Reasoning efforts the model accepts; empty for a model that does not reason.";
      };
      image = mkOption {
        type = types.bool;
        default = true;
        description = "Whether the model reads images.";
      };
      fast = mkOption {
        type = types.bool;
        default = false;
        description = "Whether `/v1/models` lists the `priority` service tier for the model.";
      };
      fastCostMultiplier = mkOption {
        type = types.number;
        default = 2;
        description = "How much more a `priority` request costs.";
      };
      cost = mkOption {
        type = types.nullOr costType;
        default = null;
      };
      audience = mkOption {
        type = types.listOf (types.enum ["pi" "agents"]);
        default = ["pi" "agents"];
        description = ''
          Who the model is offered to: `pi` lists it in pi through
          `ai.''${infra.domain}`, `agents` serves it through the NetBird Agent
          Network endpoint. Both by default.
        '';
      };
    };
  };
in {
  options.flake.agentGateway = {
    url = mkOption {
      type = types.str;
      default = "https://ai.${infra.domain}";
      defaultText = lib.literalExpression ''"https://ai.''${infra.domain}"'';
      description = "The agent gateway on mars, serving the models under `/v1` and each account's limits under `/_/usage`.";
    };
    efforts = mkOption {
      type = types.listOf types.str;
      readOnly = true;
      default = allEfforts;
      description = "Every reasoning effort a model in `models` can accept.";
    };
    models = mkOption {
      type = types.listOf modelType;
      default = [];
      description = "Models the agent gateway serves, in the order clients list them.";
    };
  };

  config.flake.agentGateway.models = [
    {
      id = "claude-code/claude-fable-5-2";
      name = "Claude Fable 5.2";
      contextWindow = 1000000;
      maxTokens = 128000;
      efforts = lib.remove "none" allEfforts;
      fast = true;
      cost = {
        input = 8;
        output = 40;
        cacheRead = 0.2;
        cacheWrite = 10;
      };
    }
    {
      id = "claude-code/claude-opus-5-6";
      name = "Claude Opus 5.6";
      contextWindow = 1000000;
      maxTokens = 128000;
      efforts = lib.remove "none" allEfforts;
      cost = {
        input = 4;
        output = 20;
        cacheRead = 0.2;
        cacheWrite = 5;
      };
    }
    {
      id = "claude-code/claude-sonnet-5-6";
      name = "Claude Sonnet 5.6";
      contextWindow = 1000000;
      maxTokens = 128000;
      efforts = lib.remove "none" allEfforts;
      cost = {
        input = 2;
        output = 10;
        cacheRead = 0.1;
        cacheWrite = 2.5;
      };
    }
    {
      id = "claude-code/claude-haiku-5-5";
      name = "Claude Haiku 5.5";
      contextWindow = 1000000;
      maxTokens = 128000;
      cost = {
        input = 0.1;
        output = 0.5;
        cacheRead = 0.01;
        cacheWrite = 0.125;
        tiers = [
          {
            inputTokensAbove = 100000;
            input = 0.5;
            output = 2.5;
            cacheRead = 0.05;
            cacheWrite = 0.625;
          }
        ];
      };
    }
    {
      id = "opencode/kimi-k3.1-pro";
      name = "Kimi K3.1 Pro";
      contextWindow = 1048576;
      maxTokens = 131072;
      efforts = ["low" "high" "max"];
      cost = {
        input = 2;
        output = 10;
        cacheRead = 0.2;
        cacheWrite = 2;
      };
    }
    {
      id = "opencode/qwen4-max";
      name = "Qwen4 Max";
      contextWindow = 1000000;
      maxTokens = 262144;
      efforts = ["low" "high" "xhigh"];
      cost = {
        input = 1.5;
        output = 4.5;
        cacheRead = 0.075;
        cacheWrite = 1.875;
      };
    }
    {
      id = "opencode/glm-5.4";
      name = "GLM-5.4";
      contextWindow = 1000000;
      maxTokens = 131072;
      efforts = ["low" "high" "max"];
      cost = {
        input = 1.4;
        output = 4.4;
        cacheRead = 0.26;
      };
    }
    {
      id = "opencode/minimax-m4";
      name = "MiniMax M4";
      contextWindow = 1000000;
      maxTokens = 262144;
      efforts = ["low" "medium" "high" "xhigh" "max"];
      cost = {
        input = 0.8;
        output = 3.1;
        cacheRead = 0.05;
      };
    }
    {
      id = "opencode/mimo-v2.6-pro";
      name = "MiMo-V2.6-Pro";
      contextWindow = 1048576;
      maxTokens = 131072;
      efforts = ["none" "low" "medium" "high"];
      cost = {
        input = 0.435;
        output = 0.87;
        cacheRead = 0.003625;
      };
    }
    {
      id = "opencode/mimo-v2.6-flash";
      name = "MiMo-V2.6-Flash";
      contextWindow = 1048576;
      maxTokens = 131072;
      efforts = ["none" "low" "medium" "high"];
      cost = {
        input = 0.14;
        output = 0.28;
        cacheRead = 0.0028;
      };
    }
    {
      id = "opencode/gpt-6-luna";
      name = "GPT-6 Luna";
      contextWindow = 1050000;
      maxTokens = 128000;
      efforts = allEfforts;
      cost = {
        input = 0.1;
        output = 0.5;
        cacheRead = 0.01;
        cacheWrite = 0.125;
        tiers = [
          {
            inputTokensAbove = 272000;
            input = 0.2;
            output = 0.75;
            cacheRead = 0.02;
            cacheWrite = 0.25;
          }
        ];
      };
    }
    {
      id = "opencode/deepseek-v4.1-flash";
      name = "DeepSeek V4.1 Flash";
      contextWindow = 1000000;
      maxTokens = 384000;
      efforts = ["low" "high" "max"];
      cost = {
        input = 0.15;
        output = 0.6;
        cacheRead = 0.003;
      };
    }
    {
      id = "opencode/deepseek-v4.1-flash-fast";
      name = "DeepSeek V4.1 Flash 1214 Fast";
      contextWindow = 1000000;
      maxTokens = 384000;
      efforts = ["low" "high" "max"];
      cost = {
        input = 0.3;
        output = 1.2;
        cacheRead = 0.006;
      };
    }
    {
      id = "opencode/hy4";
      name = "Hy4";
      contextWindow = 1048576;
      maxTokens = 65536;
      efforts = ["none" "high"];
      cost = {
        input = 0.834;
        output = 2.501;
        cacheRead = 0.042;
      };
    }
    {
      id = "opencode/hy4-flash";
      name = "Hy4 flash";
      contextWindow = 1048576;
      maxTokens = 65536;
      efforts = ["none" "high"];
      cost = {
        input = 0.07;
        output = 0.281;
        cacheRead = 0.003;
      };
    }
    {
      id = "opencode/grok-4.7";
      name = "Grok 4.7";
      contextWindow = 500000;
      maxTokens = 500000;
      efforts = ["low" "medium" "high" "xhigh"];
      cost = {
        input = 2;
        output = 6;
        cacheRead = 0.5;
        tiers = [
          {
            inputTokensAbove = 200000;
            input = 4;
            output = 12;
            cacheRead = 1;
          }
        ];
      };
    }
    {
      id = "opencode/step-5";
      name = "Step 5";
      contextWindow = 1000000;
      maxTokens = 65536;
      efforts = ["low" "medium" "high" "xhigh" "max"];
      cost = {
        input = 1;
        output = 2.7;
        cacheRead = 0.1;
      };
    }
    {
      id = "opencode/longcat-2.5";
      name = "LongCat-2.5";
      contextWindow = 1000000;
      maxTokens = 262144;
      # Thinking is an on/off toggle rather than an effort scale.
      efforts = ["none" "high"];
      cost = {
        input = 0.3;
        output = 1.2;
        cacheRead = 0.006;
        cacheWrite = 0;
      };
    }
    {
      id = "opencode/muse-ember-1.1";
      name = "Muse Ember 1.1";
      contextWindow = 1048576;
      maxTokens = 270000;
      efforts = ["low" "medium" "high" "xhigh" "max"];
      cost = {
        input = 0.07;
        output = 0.35;
        cacheRead = 0.002;
      };
    }
    {
      id = "opencode/beam-contributor";
      name = "Beam Contributor";
      contextWindow = 1048576;
      maxTokens = 131072;
      efforts = ["low" "medium" "high" "xhigh" "max"];
      image = false;
      cost = {
        input = 0;
        output = 0;
      };
    }
    {
      id = "opencode/iceman-contributor-free";
      name = "Iceman Contributor Free";
      contextWindow = 1048576;
      maxTokens = 131072;
      image = false;
      cost = {
        input = 0;
        output = 0;
      };
    }
    {
      id = "opencode/subq-savant-1.4-free";
      name = "SubQ Savant 1.4 Free";
      contextWindow = 4194304;
      maxTokens = 4194304;
      efforts = ["low" "high" "max"];
      cost = {
        input = 0;
        output = 0;
      };
    }
  ];
}
