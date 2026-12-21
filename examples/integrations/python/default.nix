{ python3, writeTextFile }:
let
  python = python3.withPackages (packages: [ packages.six ]);
in
writeTextFile {
  name = "size-collector";
  destination = "/bin/collector";
  executable = true;
  text = ''
    #!${python}/bin/python3 -I
    ${builtins.readFile ./check.py}
  '';
}
