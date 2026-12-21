lib:
{
  source,
  vms,
  overrides ? { },
}:
let
  inherit (import ./job-types.nix lib) validSource;
  unknown = builtins.attrNames (removeAttrs overrides (builtins.attrNames vms));

  guest =
    name: vm:
    let
      unit = "microvm@${name}.service";
      autostart = vm.autostart or true;
      override = overrides.${name} or null;
    in
    if builtins.match "[a-zA-Z0-9_.:-]+" name == null || builtins.stringLength unit > 255 then
      throw "Invalid Vigilo guest runner unit ${unit}"
    else if !builtins.isAttrs vm || !builtins.isBool autostart then
      throw "Expected a guest declaration with boolean autostart at vms.${name}"
    else if
      overrides ? ${name}
      && !builtins.elem override [
        "include"
        "exclude"
        "maintenance"
      ]
    then
      throw "Expected include, exclude or maintenance at overrides.${name}"
    else if override == "exclude" then
      null
    else if name == "outPath" || name == "__toString" then
      throw "Nix reserves ${name} during JSON conversion. Rename or exclude this guest."
    else
      {
        inherit unit;
        expected =
          if override == "maintenance" then
            "maintenance"
          else if autostart || override == "include" then
            "expected-running"
          else
            "stopped-by-design";
      };
  guests = lib.filterAttrs (_: value: value != null) (lib.mapAttrs guest vms);
in
if !validSource source then
  throw "Invalid Vigilo guest source ID"
else if unknown != [ ] then
  throw "Overrides for undeclared Vigilo guests: ${lib.concatStringsSep ", " unknown}"
else
  builtins.seq guests { inherit source guests; }
