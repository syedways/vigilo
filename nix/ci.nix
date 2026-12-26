# Applied by nix-fast-build before nix-eval-jobs traverses the check set.
job: checks:
let
  assigned = {
    "NixOS VM tests" = {
      inherit (checks) nixos scheduled;
    };
    "NixOS observer and capacity" = {
      inherit (checks) observer capacity;
    };
    "NixOS isolation" = { inherit (checks) isolation; };
    "Seed Nix build inputs" = { inherit (checks) unit; };
  };
  # New checks run with the package unless assigned above.
  groups = assigned // {
    "Nix package tests" = builtins.removeAttrs checks (
      builtins.concatMap builtins.attrNames (builtins.attrValues assigned)
    );
  };
  selected = groups.${job};
in
assert selected != { };
builtins.mapAttrs (
  name: check:
  assert check.type == "derivation";
  check
) selected
