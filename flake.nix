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
      # only the test binary recognizes the fault-injection entry points.
      launcher = vigilo.overrideAttrs {
        pname = "vigilo-isolation-test";
        postPatch = "cp ${./nix/isolation/main.lis} src/main.lis";
      };
      vmTests =
        requireKvm:
        let
          run =
            test:
            pkgs.testers.runNixOSTest {
              imports = [ test ];
              requiredFeatures.kvm = requireKvm;
              # all endpoints live inside the guest. avoid waiting for a DHCP lease at boot.
              defaults.networking.useDHCP = false;
            };
          isolation = suite: run (import ./nix/isolation { inherit vigilo launcher suite; });
        in
        {
          nixos = run (import ./nix/test.nix { inherit module mkPlan requireKvm; });
          scheduled = run (
            import ./nix/scheduled-test.nix {
              inherit
                module
                vigilo
                mkPlan
                requireKvm
                ;
            }
          );
          isolation = pkgs.linkFarmFromDrvs "vigilo-isolation" (
            map isolation [
              "admission"
              "execution"
              "recovery"
            ]
          );
          capacity = run (import ./nix/capacity.nix { inherit vigilo; });
          observer = run (import ./nix/observer.nix { inherit module vigilo; });
        };
    in
    {
      packages.${system} = {
        default = vigilo;
        inherit vigilo;
      };

      formatter.${system} = pkgs.nixfmt;

      lib = { inherit mkPlan; };

      nixosModules.default = module;

      checks.${system} = vmTests true // {
        unit = vigilo.tests.unit;
        launcher-unit = launcher.tests.unit;
        plan = import ./nix/plan-test.nix { inherit pkgs vigilo mkPlan; };
        collection-plan = import ./nix/collection-plan-test.nix { inherit pkgs vigilo mkCollectionPlan; };
        guest-plan = import ./nix/guest-plan-test.nix { inherit pkgs mkGuestPlan; };
        job-plan = import ./nix/job-plan-test.nix { inherit pkgs vigilo mkJobPlan; };
      };

      legacyPackages.${system} = nixpkgs.lib.mapAttrs' (
        name: test: nixpkgs.lib.nameValuePair "${name}-emulated" test
      ) (vmTests false);
    };
}
