lib:
let
  id = lib.types.strMatching "[a-z0-9_-]{1,128}";
  # drop-ins for backup- and backup@ would also match other services.
  concreteUnit = lib.types.either (lib.types.strMatching "[a-zA-Z0-9_.:-]*[a-zA-Z0-9_.:]") (
    lib.types.strMatching "[a-zA-Z0-9_.:-]+@[a-zA-Z0-9_.@:-]+"
  );
  dropInDir = unit: "${unit}.service.d";
  jobUnit = lib.types.addCheck concreteUnit (
    unit: !lib.hasSuffix ".service" unit && builtins.stringLength (dropInDir unit) <= 255
  );
in
{
  inherit jobUnit dropInDir;
  validId = id.check;
  validSource = source: id.check source && source != "server";
}
