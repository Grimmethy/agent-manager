# agent-manager: scripts/p40-vm-memory/

<!-- wiki-index:start -->
Back to the [[doc/index/agent-manager|repo map]].

## files

- `scripts/p40-vm-memory/controller.js` -- Runs a control loop that polls a guest VM's memory stats and virtio-mem device sizes via virsh, then adjusts the requested memory size.
- `scripts/p40-vm-memory/convert-xml.js` -- Builds virtio-mem and rollback XML files for the P40 VM's memory config without defining or restarting the domain, leaving applying it to the operator.
- `scripts/p40-vm-memory/measure.js` -- Logs JSON-line samples of QEMU RSS, virtio-mem requested and plugged sizes, guest usable memory, and host MemAvailable to verify memory is returned to the host.
- `scripts/p40-vm-memory/offline-apply-udev.sh` -- Sets up a P40 VM's udev rule by attaching its disk offline via qemu-nbd, with safeguards against stale attachments and mounts.
- `scripts/p40-vm-memory/policy.js` -- Pure decision policy that picks the next virtio-mem requested size for the P40 VM from guest memory stats, with no I/O, so its rules can be unit-tested.
- `scripts/p40-vm-memory/precheck.js` -- Read-only go/no-go precheck script that verifies QEMU, libvirt, vfio, and guest kernel readiness before converting the P40 VM to virtio-mem memory.
<!-- wiki-index:end -->
