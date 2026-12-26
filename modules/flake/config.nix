{...}: {
  config.flake = rec {
    cache = {
      name = "atahanyorganci";
      publicKey = "atahanyorganci.cachix.org-1:r9ZNvFHFKPxydR+do9PhRGHk2x/MuxG5U8ilm7t9mWs=";
      url = "https://${cache.name}.cachix.org";
    };
    me = {
      name = "Atahan Yorgancı";
      email = "atahanyorganci@hotmail.com";
      username = "atahan";
      shell = "fish";
      key = "277004B9D6B7DCE3";
      deployKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOjQEQWwP1aWkv4t/nzin3rRn7ueC7HWR+g9Tec1nwuS";
      authorizedKeys = [me.deployKey];
    };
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
