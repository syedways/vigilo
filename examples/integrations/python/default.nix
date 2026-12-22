{ python3, writeTextFile }:
let
  python = python3.withPackages (packages: [ packages.six ]);
  manifest = builtins.fromJSON (builtins.readFile ./manifest.json);
  collector = writeTextFile {
    name = "size-collector";
    destination = "/bin/collector";
    executable = true;
    text = ''
      #!${python}/bin/python3 -I
      ${builtins.readFile ./check.py}
    '';
  };
in
collector
// {
  check = {
    command = [ "/bin/collector" ];
    runtimeInputs = [ collector ];
    settings.message = "sample";
    outputs = builtins.mapAttrs (_: output: output.measurements) manifest.outputs;
  };
}
