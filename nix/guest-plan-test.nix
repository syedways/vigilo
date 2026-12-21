{ pkgs, mkGuestPlan }:
let
  source = "hypervisor";
  archive = {
    config = throw "guest configuration evaluated";
    autostart = true;
  };
  plan = vms: (mkGuestPlan { inherit source vms; }).guests;
  base = { inherit archive; };
  added = base // {
    spare.autostart = false;
  };
  running = {
    unit = "microvm@archive.service";
    expected = "expected-running";
  };
  defaults = {
    inherit source;
    vms = base;
  };
  rejects = args: !(builtins.tryEval (mkGuestPlan (defaults // args))).success;
  reserved = [
    "outPath"
    "__toString"
  ];
  retained = mkGuestPlan {
    inherit source;
    vms = added // pkgs.lib.genAttrs reserved (_: { });
    overrides = pkgs.lib.genAttrs reserved (_: "exclude");
  };
  longest = pkgs.lib.strings.replicate 239 "a";
in
assert plan base == { archive = running; };
assert
  plan added == {
    archive = running;
    spare = {
      unit = "microvm@spare.service";
      expected = "stopped-by-design";
    };
  };
assert plan (removeAttrs added [ "archive" ]) == { inherit (plan added) spare; };
assert (plan { archive.autostart = false; }).archive.expected == "stopped-by-design";
assert
  (mkGuestPlan {
    inherit source;
    vms = added // {
      maintenance-vm = { };
    };
    overrides = {
      archive = "exclude";
      spare = "include";
      maintenance-vm = "maintenance";
    };
  }) == {
    inherit source;
    guests = {
      spare = {
        unit = "microvm@spare.service";
        expected = "expected-running";
      };
      maintenance-vm = {
        unit = "microvm@maintenance-vm.service";
        expected = "maintenance";
      };
    };
  };
assert builtins.all (
  name:
  let
    rejected =
      overrides:
      rejects {
        inherit overrides;
        vms = base // {
          ${name}.autostart = false;
        };
      };
  in
  rejected { } && rejected { ${name} = "include"; } && rejected { ${name} = "maintenance"; }
) reserved;
assert
  retained == {
    inherit source;
    guests = plan added;
  };
assert builtins.fromJSON (builtins.toJSON retained) == retained;
assert (plan { ${longest} = { }; }).${longest}.expected == "expected-running";
assert rejects { source = "server"; };
assert rejects { source = "bad.id"; };
assert rejects { overrides.spare = "exclude"; };
assert rejects { overrides.archive = "skip"; };
assert rejects { overrides.archive = null; };
assert rejects { vms.archive.autostart = "false"; };
assert builtins.all (name: rejects { vms.${name} = { }; }) [
  ""
  "a/b"
  "x@y"
  "a b"
  "%i"
  "${longest}x"
];
pkgs.runCommand "vigilo-guest-plan" { } "touch $out"
