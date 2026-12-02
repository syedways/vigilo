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
    in
    {
      packages.${system} = {
        default = vigilo;
        inherit vigilo;
      };

      formatter.${system} = pkgs.nixfmt;

      nixosModules.default = module;

      checks.${system}.nixos = mkVmTest true;

      legacyPackages.${system}.nixos-emulated = mkVmTest false;
    };
}
