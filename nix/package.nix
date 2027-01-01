{
  lib,
  stdenvNoCC,
  stdenv,
  fetchurl,
  go_1_27,
  bun,
  tailwindcss_4,
  zstd,
}:
let
  manifest = builtins.fromTOML (builtins.readFile ../lisette.toml);
  tools = (builtins.fromTOML (builtins.readFile ../.mise/config.toml)).tools;
  compilerVersion = tools.lisette.version;
  # the asset budgets depend on the bundler used by the dashboard tests.
  bunRelease =
    lib.findFirst (entry: entry.version == tools.bun)
      (throw "missing Bun ${tools.bun} in .mise/mise.lock")
      (builtins.fromTOML (builtins.readFile ../.mise/mise.lock)).tools.bun;
  bunArchive = bunRelease."platforms.linux-x64-baseline";
  dashboardBun = bun.overrideAttrs {
    inherit (bunRelease) version;
    src = fetchurl {
      inherit (bunArchive) url;
      hash = bunArchive.checksum;
    };
  };
  webSource = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      (lib.fileset.difference ../web (lib.fileset.maybeMissing ../web/node_modules))
      ../tools/build-web.ts
      ../src/server/ui.lis
      ../assets/lookout
    ];
  };
  webAssets = stdenvNoCC.mkDerivation {
    pname = "vigilo-web-assets";
    version = manifest.project.version;
    src = webSource;
    strictDeps = true;
    dontConfigure = true;
    nativeBuildInputs = [
      dashboardBun
      tailwindcss_4
    ];
    buildPhase = ''
      runHook preBuild
      test "$(bun --version)" = "${tools.bun}"
      test "${tailwindcss_4.version}" = "${tools.tailwindcss}"
      bun run tools/build-web.ts
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -r assets/dist assets/lookout "$out/"
      runHook postInstall
    '';
  };
  source =
    src:
    lib.fileset.toSource {
      root = ../.;
      fileset = lib.fileset.unions [
        ../lisette.toml
        ../go.mod
        ../manifest.go
        src
        ../assets/go.mod
        ../assets/assets.go
      ];
    };
  productionSource = source (
    lib.fileset.fileFilter (file: !lib.hasSuffix ".test.lis" file.name) ../src
  );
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
      hash = "sha256-sNq1ZXat3efw0YObchVeo7EakR1uxubIadILjnyEPgU=";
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
  remoteDependencies = lib.filterAttrs (
    _: dependency: builtins.isString dependency || dependency ? version
  ) manifest.dependencies.go;
  requirements = lib.mapAttrsToList (
    name: dependency:
    "${name} ${if builtins.isString dependency then dependency else dependency.version}"
  ) remoteDependencies;
  goMod = builtins.toFile "vigilo-dependencies.mod" ''
    module vigilo

    go 1.27

    require (
      github.com/ivov/lisette/prelude v${compilerVersion}
      ${lib.concatStringsSep "\n  " requirements}
    )
  '';
  goImports = builtins.toFile "vigilo-dependency-imports.go" ''
    package dependencies

    import (
      _ "embed"
      _ "html/template"
      _ "net/http"
      _ "testing"

      _ "github.com/godbus/dbus/v5"
      _ "github.com/ivov/lisette/prelude"
      _ "github.com/ivov/lisette/prelude/testkit"
      _ "github.com/pelletier/go-toml/v2"
      _ "modernc.org/sqlite"
    )
  '';
  bindgenMod = builtins.toFile "vigilo-bindgen.mod" ''
    module vigilo-bindgen-dependencies

    go 1.27

    require github.com/ivov/lisette/bindgen v${compilerVersion}
  '';
  goModules = stdenvNoCC.mkDerivation {
    name = "vigilo-go-modules";
    strictDeps = true;
    nativeBuildInputs = [ go_1_27 ];
    CGO_ENABLED = "0";
    GOTOOLCHAIN = "local";
    dontUnpack = true;
    dontConfigure = true;
    dontFixup = true;
    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    outputHash = "sha256-9hP6tsf0fascY60rfmACVEOH31tzJX9u7nT+1i4PLdw=";
    buildPhase = ''
      ${goEnv}
      export GOPROXY=https://proxy.golang.org
      export GOSUMDB=sum.golang.org
      mkdir -p "$TMPDIR/dependencies" "$TMPDIR/bindgen"
      cd "$TMPDIR/dependencies"
      install -m644 ${goMod} go.mod
      go mod download all
      # go run bindgen@version resolves its own module graph.
      cd "$TMPDIR/bindgen"
      cp ${bindgenMod} go.mod
      go mod download all
      cd "$TMPDIR/dependencies"
      cp ${goImports} imports.go
      # tidy also fetches dependencies of tests in imported packages.
      go mod tidy
    '';
    installPhase = ''
      cp -r "$GOPATH/pkg/mod/cache/download" "$out"
      chmod -R u+w "$out"
      rm -rf "$out/sumdb"
      find "$out" -type f -name '*.lock' -delete
      find "$out" -type f -name list -exec sort -o {} {} \;
    '';
  };
  goBuildCache = stdenvNoCC.mkDerivation {
    name = "vigilo-go-build-cache";
    strictDeps = true;
    nativeBuildInputs = [ go_1_27 ];
    CGO_ENABLED = "0";
    GOTOOLCHAIN = "local";
    GOPROXY = "file://${goModules}";
    GOSUMDB = "off";
    dontUnpack = true;
    dontConfigure = true;
    dontFixup = true;
    allowedReferences = [ ];
    buildPhase = ''
      ${goEnv}
      mkdir -p "$TMPDIR/dependencies"
      cd "$TMPDIR/dependencies"
      install -m644 ${goMod} go.mod
      cp ${goImports} imports.go
      go mod tidy
      # warm both compilation and vet for the package checks.
      go test -trimpath ./...
      go run github.com/ivov/lisette/bindgen@v${compilerVersion} pkg \
        -target linux/amd64 github.com/pelletier/go-toml/v2 >/dev/null
    '';
    installPhase = ''
      # go v1 action records end in a fixed-width nanosecond timestamp.
      stamp=$(printf '%20d' 0)
      sed -Ei "s/ [ 0-9]{20}$/ $stamp/" "$GOCACHE"/*/*-a
      rm -f "$GOCACHE/trim.txt"
      tar -C "$GOCACHE" --sort=name --mtime=@1 --owner=0 --group=0 --numeric-owner -cf - . |
        ${lib.getExe zstd} -q -o "$out"
    '';
  };
  offline = {
    strictDeps = true;
    dontConfigure = true;
    nativeBuildInputs = [
      lisette
      # bindgen type-checks native packages with cgo enabled. the application remains static.
      stdenv.cc
      go_1_27
    ];
    CGO_ENABLED = "0";
    GOTOOLCHAIN = "local";
    # emission also resolves modules, and Lisette clears GOFLAGS.
    GOPROXY = "file://${goModules}";
    GOSUMDB = "off";
    preBuild = goEnv + ''
      mkdir -p "$GOCACHE"
      # refresh timestamps so go keeps entries from older seed archives.
      ${lib.getExe zstd} -dc ${goBuildCache} | tar -xmf - -C "$GOCACHE"
    '';
  };
  mkOffline = attrs: stdenvNoCC.mkDerivation (final: offline // attrs final);
  # Warm the Go bindings independently of the application and dashboard.
  # Lisette still resolves new imports and checks the local packages' stamps.
  typedefs = mkOffline (_: {
    name = "vigilo-go-typedefs";
    src = source (lib.fileset.unions [ ]);
    dontFixup = true;
    allowedReferences = [ ];
    buildPhase = ''
      runHook preBuild
      mkdir src
      cat > src/main.lis <<'LIS'
      import "go:github.com/godbus/dbus/v5"
      import "go:github.com/pelletier/go-toml/v2"
      import "go:golang.org/x/sys/unix"
      import "go:vigilo.local/assets"
      import "go:vigilo.local/manifest"

      fn main() {}
      LIS
      lis check --errors-only
      runHook postBuild
    '';
    installPhase = "cp -r target/.lisette/typedefs $out";
  });
in
mkOffline (finalAttrs: {
  pname = "vigilo";
  version = manifest.project.version;
  src = productionSource;
  assetsDir = webAssets;
  preBuild = offline.preBuild + ''
    cp -r --no-preserve=mode "$assetsDir"/{dist,lookout} assets/
    mkdir -p target/.lisette
    cp -r --no-preserve=mode ${typedefs} target/.lisette/typedefs
  '';
  buildPhase = ''
    runHook preBuild
    started=$SECONDS
    lis emit
    echo "Lisette emission took $((SECONDS - started))s"
    started=$SECONDS
    (cd target && go build -trimpath -buildvcs=false -ldflags=-s -o vigilo .)
    echo "Go build took $((SECONDS - started))s"
    runHook postBuild
  '';
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    go version -m target/vigilo | grep -q 'CGO_ENABLED=0'
    runHook postCheck
  '';
  postCheck = ''
    test "$(target/vigilo --version)" = "vigilo v${finalAttrs.version}"
  '';
  installPhase = ''
    runHook preInstall
    install -Dm755 target/vigilo "$out/bin/vigilo"
    runHook postInstall
  '';
  passthru = {
    inherit
      lisette
      goModules
      goBuildCache
      typedefs
      webAssets
      ;
    tests.unit = finalAttrs.finalPackage.overrideAttrs {
      pname = "${finalAttrs.pname}-unit";
      # Only the default source needs its test files restored.
      src = if finalAttrs.src == productionSource then source ../src else finalAttrs.src;
      buildPhase = ''
        runHook preBuild
        lis test --go-flags "-trimpath"
        runHook postBuild
      '';
      doCheck = false;
      installPhase = "touch $out";
    };
  };
  meta = {
    description = "lightweight self-hosted monitoring daemon";
    homepage = "https://github.com/syedways/vigilo";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "vigilo";
  };
})
