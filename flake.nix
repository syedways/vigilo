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
      mkJobPlan = import ./nix/job-plan.nix nixpkgs.lib;
      mkVmTest =
        requireKvm:
        pkgs.testers.runNixOSTest (
          import ./nix/test.nix {
            inherit module requireKvm mkJobPlan;
          }
        );
    in
    {
      packages.${system} = {
        default = vigilo;
        inherit vigilo;
      };

      formatter.${system} = pkgs.nixfmt;

      lib = { inherit mkJobPlan; };

      nixosModules.default = module;

      checks.${system} = {
        nixos = mkVmTest true;
        job-plan = import ./nix/job-plan-test.nix { inherit pkgs vigilo mkJobPlan; };
      };

      legacyPackages.${system}.nixos-emulated = mkVmTest false;
    };
}
