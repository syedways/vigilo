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
      mkGuestPlan = import ./nix/guest-plan.nix nixpkgs.lib;
      mkCollectionPlan = import ./nix/collection-plan.nix {
        inherit (nixpkgs) lib;
        inherit mkJobPlan mkGuestPlan;
      };
      mkPlan = import ./nix/plan.nix {
        inherit (nixpkgs) lib;
        inherit mkCollectionPlan;
      };
      mkIsolationTest =
        requireKvm: pkgs.testers.runNixOSTest (import ./nix/isolation { inherit vigilo requireKvm; });
      mkScheduledTest =
        requireKvm:
        pkgs.testers.runNixOSTest (
          import ./nix/scheduled-test.nix {
            inherit
              module
              vigilo
              requireKvm
              mkPlan
              ;
          }
        );
      mkVmTest =
        requireKvm:
        pkgs.testers.runNixOSTest (
          import ./nix/test.nix {
            inherit module requireKvm mkPlan;
          }
        );
    in
    {
      packages.${system} = {
        default = vigilo;
        inherit vigilo;
      };

      formatter.${system} = pkgs.nixfmt;

      lib = { inherit mkPlan; };

      nixosModules.default = module;

      checks.${system} = {
        plan = import ./nix/plan-test.nix { inherit pkgs vigilo mkPlan; };
        nixos = mkVmTest true;
        isolation = mkIsolationTest true;
        scheduled = mkScheduledTest true;
        collection-plan = import ./nix/collection-plan-test.nix { inherit pkgs vigilo mkCollectionPlan; };
        guest-plan = import ./nix/guest-plan-test.nix { inherit pkgs mkGuestPlan; };
        job-plan = import ./nix/job-plan-test.nix { inherit pkgs vigilo mkJobPlan; };
      };

      legacyPackages.${system} = {
        nixos-emulated = mkVmTest false;
        isolation-emulated = mkIsolationTest false;
        scheduled-emulated = mkScheduledTest false;
      };
    };
}
