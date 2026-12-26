Start in your existing x86-64 NixOS flake on the host. In `flake.nix`,
add the `vigilo` input and `outputs` argument. Add the Vigilo module
and pass `vigilo` to your host modules through `specialArgs`. Merge these
lines into your configuration, keeping your other inputs, arguments
and modules. Replace `my-host` with your configuration name throughout.

```nix title="flake.nix"
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    vigilo.url = "github:syedways/vigilo";
  };

  outputs = { nixpkgs, vigilo, ... }: {
    nixosConfigurations.my-host = nixpkgs.lib.nixosSystem {
      specialArgs = { inherit vigilo; };
      modules = [
        ./configuration.nix
        vigilo.nixosModules.default
        ./monitoring.nix
      ];
    };
  };
}
```
