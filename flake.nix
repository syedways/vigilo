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
      # only the test binary recognizes the fault-injection entry points,
      # and it does not embed dashboard assets so web edits do not rebuild it.
      stubAssets =
        let
          tasks = (builtins.fromTOML (builtins.readFile ./.mise/config.toml)).tasks;
          names = map baseNameOf tasks."web:build".outputs;
        in
        pkgs.runCommand "vigilo-stub-assets" { } ''
          mkdir -p "$out"/{dist,lookout}
          cd "$out/dist"
          touch -- ${nixpkgs.lib.escapeShellArgs names}
          cd "$out/lookout"
          touch -- ${nixpkgs.lib.escapeShellArgs (builtins.attrNames (builtins.readDir ./assets/lookout))}
        '';
      launcher = vigilo.overrideAttrs {
        pname = "vigilo-isolation-test";
        assetsDir = stubAssets;
        postCheck = ""; # the fixture replaces the CLI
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
              qemu.forceAccel = requireKvm;
              defaults = { lib, ... }: {
                # Guests run prebuilt programs and never build or install packages.
                nix.enable = false;

                # All endpoints live inside the test network.
                networking.useDHCP = false;
                virtualisation.qemu = {
                  virtioKeyboard = false;
                  options = [ "-vga none" ] ++ lib.optional requireKvm "-cpu host";
                };
                # Keep the journal intact without sending debug traffic over the serial port.
                services.journald.settings.Journal.MaxLevelConsole = lib.mkForce "warning";
                boot.consoleLogLevel = lib.mkForce 4;
                boot.kernelParams = [
                  "quiet"
                  "systemd.show_status=false"
                  "rd.systemd.show_status=false"
                ];
              };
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
          observer = run (import ./nix/observer.nix { inherit module; });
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
        inherit vigilo launcher;
        unit = vigilo.tests.unit;
        module-checks = import ./nix/checks-test.nix { inherit pkgs module mkPlan; };
        nix-format =
          let
            nixSources = nixpkgs.lib.fileset.toSource {
              root = ./.;
              fileset = nixpkgs.lib.fileset.fileFilter (file: file.hasExt "nix") ./.;
            };
          in
          pkgs.runCommand "vigilo-nix-format" { nativeBuildInputs = [ pkgs.nixfmt ]; } ''
            find ${nixSources} -name '*.nix' -exec nixfmt --check {} +
            touch "$out"
          '';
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
