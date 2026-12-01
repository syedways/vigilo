{
  lib,
  stdenvNoCC,
  fetchurl,
  go_1_27,
}:
let
  manifest = builtins.fromTOML (builtins.readFile ../lisette.toml);
  compilerVersion = (builtins.fromTOML (builtins.readFile ../mise.toml)).tools.lisette.version;
  source = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../lisette.toml
      ../src
    ];
  };
  goEnv = ''
    export HOME="$TMPDIR/home"
    export GOPATH="$TMPDIR/go"
    export GOCACHE="$TMPDIR/go-cache"
    mkdir -p "$HOME"
  '';
  lisette = stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "lisette";
    version = compilerVersion;
    strictDeps = true;
    dontConfigure = true;
    src = fetchurl {
      url = "https://github.com/ivov/lisette/releases/download/lisette-v${finalAttrs.version}/lisette-x86_64-unknown-linux-musl.tar.xz";
      hash = "sha256-LLwKQSKTEw6LBdWunsSS3LqJiFnzsCdGWS9D9++51o4=";
    };
    sourceRoot = ".";
    installPhase = ''
      runHook preInstall
      install -Dm755 lisette-x86_64-unknown-linux-musl/lis "$out/bin/lis"
      runHook postInstall
    '';
    meta = {
      description = "Lisette compiler";
      homepage = "https://lisette.run";
      license = lib.licenses.mit;
      platforms = [ "x86_64-linux" ];
      mainProgram = "lis";
    };
  });
  requirements = lib.mapAttrsToList (
    name: dependency:
    "${name} ${if builtins.isString dependency then dependency else dependency.version}"
  ) manifest.dependencies.go;
  goMod = builtins.toFile "vigilo-dependencies.mod" ''
    module vigilo

    go 1.27

    require (
      github.com/ivov/lisette/prelude v${compilerVersion}
      ${lib.concatStringsSep "\n  " requirements}
    )
  '';
  bindgenMod = builtins.toFile "vigilo-bindgen.mod" ''
    module vigilo-bindgen-dependencies

    go 1.27

    require github.com/ivov/lisette/bindgen v${compilerVersion}
  '';
  goModules = stdenvNoCC.mkDerivation {
    name = "vigilo-go-modules";
    src = source;
    strictDeps = true;
    nativeBuildInputs = [
      lisette
      go_1_27
    ];
    CGO_ENABLED = "0";
    GOTOOLCHAIN = "local";
    dontConfigure = true;
    dontFixup = true;
    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = "sha256-pzhie1StzqxokhBzEyUyUuKkUuSTockFiQf/v/hCaWA=";
    buildPhase = ''
      ${goEnv}
      export GOPROXY=https://proxy.golang.org
      export GOSUMDB=sum.golang.org
      project_dir="$PWD"
      mkdir -p "$TMPDIR/dependencies" "$TMPDIR/bindgen"
      cd "$TMPDIR/dependencies"
      cp ${goMod} go.mod
      go mod download all
      # go run bindgen@version resolves its own module graph.
      cd "$TMPDIR/bindgen"
      cp ${bindgenMod} go.mod
      go mod download all
      cd "$project_dir"
      # cached version lists keep tool deprecation checks on pinned versions.
      export GOPROXY="file://$GOPATH/pkg/mod/cache/download,https://proxy.golang.org"
      lis emit
      # emit test imports without running tests in the fetch derivation.
      lis test --filter vigilo_prefetch_no_matching_test
    '';
    installPhase = ''
      cp -r "$GOPATH/pkg/mod/cache/download" "$out"
      chmod -R u+w "$out"
      rm -rf "$out/sumdb"
      find "$out" -type f -name '*.lock' -delete
      find "$out" -type f -name list -exec sort -o {} {} \;
    '';
  };
in
stdenvNoCC.mkDerivation (_finalAttrs: {
  pname = "vigilo";
  version = manifest.project.version;
  src = source;
  strictDeps = true;
  dontConfigure = true;
  nativeBuildInputs = [
    lisette
    go_1_27
  ];
  CGO_ENABLED = "0";
  GOTOOLCHAIN = "local";
  # emission also resolves modules, and Lisette clears GOFLAGS.
  GOPROXY = "file://${goModules}";
  GOSUMDB = "off";
  preBuild = goEnv;
  buildPhase = ''
    runHook preBuild
    lis emit
    (cd target && go build -trimpath -buildvcs=false -ldflags=-s -o vigilo .)
    runHook postBuild
  '';
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    lis test
    go version -m target/vigilo | grep -q 'CGO_ENABLED=0'
    runHook postCheck
  '';
  installPhase = ''
    runHook preInstall
    install -Dm755 target/vigilo "$out/bin/vigilo"
    runHook postInstall
  '';
  passthru = { inherit lisette goModules; };
  meta = {
    description = "lightweight self-hosted monitoring daemon";
    homepage = "https://github.com/syedways/vigilo";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "vigilo";
  };
})
