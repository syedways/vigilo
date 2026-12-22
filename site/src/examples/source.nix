{ vigilo }:
vigilo.lib.mkPlan {
  sources.nas = {
    serverUrl = "https://monitor.example.org";
    tokenFile = "/run/secrets/vigilo-nas";
    jobs.backup = {
      unit = "backup.service";
      interval = "6h";
      reportWithin = "8h";
    };
    checks = {
      nginx.service = "nginx.service";
      storage.mount = "/srv/data";
      snapshot = {
        file = "/srv/data/last-snapshot";
        maxAge = "12h";
        failureThreshold = 2;
      };
    };
  };
}
