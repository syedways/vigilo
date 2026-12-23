{ vigilo }:
{ pkgs, ... }:
{
  name = "vigilo-capacity";
  nodes.machine = {
    virtualisation = {
      cores = 1;
      memorySize = 512;
      emptyDiskImages = [
        {
          size = 512;
          driveConfig.deviceExtraOpts.serial = "state";
        }
      ];
    };
    environment.systemPackages = [ vigilo ];
  };

  testScript = ''
    from datetime import timedelta

    machine.wait_for_unit("multi-user.target")
    disk = "/dev/disk/by-id/virtio-state"
    machine.wait_for_file(disk)
    machine.succeed(f"mkfs.ext4 -m 0 {disk} && mkdir /state && mount {disk} /state")
    machine.succeed("mkdir /state/test && chown nobody /state/test")
    report = machine.succeed(
        "cd /state/test && runuser -u nobody -- ${pkgs.python3}/bin/python3 -u ${./capacity.py}",
        timeout=timedelta(minutes=15),
    )
    print(report)
  '';
}
