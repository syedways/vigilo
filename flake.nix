{
  description = "Vigilo monitoring";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      vigilo = pkgs.callPackage ./nix/package.nix { };
      module = import ./nix/module.nix { defaultPackage = vigilo; };
      mkVmTest =
        requireKvm:
        pkgs.testers.runNixOSTest (
          import ./nix/test.nix {
            inherit module requireKvm;
          }
        );
      nixos = mkVmTest true;
    in
    {
      packages.${system} = {
        default = vigilo;
        inherit vigilo;
      };

      formatter.${system} = pkgs.nixfmt;

      nixosModules.default = module;

      checks.${system} = {
        generated-config = pkgs.runCommand "vigilo-generated-config" { } ''
          test -r ${builtins.head nixos.nodes.machine.systemd.services.vigilo-server.restartTriggers}
          test -r ${builtins.head nixos.nodes.machine.systemd.services.vigilo-agent.restartTriggers}
          touch "$out"
        '';
        inherit nixos;
      };

      legacyPackages.${system}.nixos-emulated = mkVmTest false;
    };
}
