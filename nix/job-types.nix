lib:
let
  id = lib.types.strMatching "[a-z0-9_-]{1,128}";
  # drop-ins for backup- and backup@ would also match other services.
  concreteUnit = lib.types.either (lib.types.strMatching "[a-zA-Z0-9_.:-]*[a-zA-Z0-9_.:]") (
    lib.types.strMatching "[a-zA-Z0-9_.:-]+@[a-zA-Z0-9_.@:-]+"
  );
  dropInDir = unit: "${unit}.service.d";
  jobUnit = lib.types.addCheck concreteUnit (unit: builtins.stringLength (dropInDir unit) <= 255);
in
{
  inherit jobUnit dropInDir;
  reporterNames =
    source:
    let
      prefix = builtins.substring 0 16 (builtins.hashString "sha256" source);
      state = "vigilo-reports-${source}";
      directory = "/var/lib/${state}";
    in
    {
      inherit state directory;
      queue = "${directory}/queue.db";
      account = "vigilo-r-${prefix}";
      delivery = "vigilo-deliver-${source}";
      collect = "vigilo-collect-${source}";
      record = check: "vigilo-record-${prefix}-${check}";
    };
  validId = id.check;
  validScriptId = (lib.types.strMatching "[a-z0-9][a-z0-9_-]{0,63}").check;
  validSource = source: id.check source && source != "server";
}
