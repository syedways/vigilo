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
  expected = {
    archive = {
      unit = "microvm@archive.service";
      expected = "expected-running";
    };
    spare = {
      unit = "microvm@spare.service";
      expected = "stopped-by-design";
    };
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
assert plan added == expected;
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
  builtins.all
    (
      overrides:
      rejects {
        inherit overrides;
        vms.${name}.autostart = false;
      }
    )
    [
      { }
      { ${name} = "include"; }
      { ${name} = "maintenance"; }
    ]
) reserved;
assert
  retained == {
    inherit source;
    guests = expected;
  };
assert builtins.fromJSON (builtins.toJSON retained) == retained;
assert (plan { ${longest} = { }; }).${longest}.expected == "expected-running";
assert builtins.all rejects [
  { source = "server"; }
  { source = "bad.id"; }
  { overrides.spare = "exclude"; }
  { overrides.archive = "skip"; }
  { overrides.archive = null; }
  { vms.archive.autostart = "false"; }
];
assert builtins.all (name: rejects { vms.${name} = { }; }) [
  ""
  "a/b"
  "x@y"
  "a b"
  "%i"
  "${longest}x"
];
pkgs.runCommand "vigilo-guest-plan" { } "touch $out"
