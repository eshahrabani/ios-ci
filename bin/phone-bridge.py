#!/usr/bin/env python3
"""Bridge a USB-connected iPhone to the remote macOS VM.

The iPhone's developer (RemoteXPC/RemotePairing) traffic rides a private
CDC-NCM interface that macOS exposes as an Ethernet NIC.  This daemon puts the
iPhone into the mode that provides that interface, claims both NCM interfaces
through libusb in userspace (no root required), and relays raw Ethernet frames
to the macOS-side feth server over the tailnet.

Protocol: auth line, hello line, then length-prefixed Ethernet frames.
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import fcntl
import json
import os
import select
import signal
import socket
import struct
import sys
import threading
import time

VID_APPLE = 0x05AC
IPHONE_PIDS = {0x12A8, 0x12AB}
PROTOCOL_VERSION = "1"

# USB mode / configuration on iOS 17+:
#   mode 0 (initial) has four configurations; mode 3 adds config 5 with
#   PTP + Apple USB Multiplexor + two NCM functions (tethering and the private
#   RemoteXPC Aux pair on interfaces 4/5).  The stock Debian/Ubuntu usbmuxd
#   always selects configuration 4, so we briefly race it for configuration 5
#   and pin it by claiming interface 0 before usbmuxd can change it back.
TARGET_CONFIG = 5
AUX_CONTROL_IF = 4
AUX_DATA_IF = 5
AUX_EP_IN = 0x88
AUX_EP_OUT = 0x06
USB_MAX_PACKET = 512

LIBUSB_SUCCESS = 0
LIBUSB_ERROR_TIMEOUT = -7

USBDEVFS_RESET = 0x5514


class UsbDescriptor(ctypes.Structure):
    _fields_ = [
        ("bLength", ctypes.c_uint8),
        ("bDescriptorType", ctypes.c_uint8),
        ("bcdUSB", ctypes.c_uint16),
        ("bDeviceClass", ctypes.c_uint8),
        ("bDeviceSubClass", ctypes.c_uint8),
        ("bDeviceProtocol", ctypes.c_uint8),
        ("bMaxPacketSize0", ctypes.c_uint8),
        ("idVendor", ctypes.c_uint16),
        ("idProduct", ctypes.c_uint16),
        ("bcdDevice", ctypes.c_uint16),
        ("iManufacturer", ctypes.c_uint8),
        ("iProduct", ctypes.c_uint8),
        ("iSerialNumber", ctypes.c_uint8),
        ("bNumConfigurations", ctypes.c_uint8),
    ]


class LibUsb:
    def __init__(self) -> None:
        self.lib = ctypes.CDLL("libusb-1.0.so.0")
        l = self.lib
        l.libusb_init.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
        l.libusb_init.restype = ctypes.c_int
        l.libusb_exit.argtypes = [ctypes.c_void_p]
        l.libusb_get_device_list.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))
        ]
        l.libusb_get_device_list.restype = ctypes.c_int
        l.libusb_free_device_list.argtypes = [ctypes.POINTER(ctypes.c_void_p), ctypes.c_int]
        l.libusb_get_device_descriptor.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        l.libusb_get_device_descriptor.restype = ctypes.c_int
        l.libusb_open.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
        l.libusb_open.restype = ctypes.c_int
        l.libusb_close.argtypes = [ctypes.c_void_p]
        l.libusb_get_configuration.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int)]
        l.libusb_get_configuration.restype = ctypes.c_int
        l.libusb_set_configuration.argtypes = [ctypes.c_void_p, ctypes.c_int]
        l.libusb_set_configuration.restype = ctypes.c_int
        l.libusb_claim_interface.argtypes = [ctypes.c_void_p, ctypes.c_int]
        l.libusb_claim_interface.restype = ctypes.c_int
        l.libusb_release_interface.argtypes = [ctypes.c_void_p, ctypes.c_int]
        l.libusb_release_interface.restype = ctypes.c_int
        l.libusb_detach_kernel_driver.argtypes = [ctypes.c_void_p, ctypes.c_int]
        l.libusb_detach_kernel_driver.restype = ctypes.c_int
        l.libusb_set_interface_alt_setting.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int]
        l.libusb_set_interface_alt_setting.restype = ctypes.c_int
        l.libusb_control_transfer.argtypes = [
            ctypes.c_void_p, ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint16,
            ctypes.c_uint16, ctypes.POINTER(ctypes.c_ubyte), ctypes.c_uint16, ctypes.c_uint,
        ]
        l.libusb_control_transfer.restype = ctypes.c_int
        l.libusb_bulk_transfer.argtypes = [
            ctypes.c_void_p, ctypes.c_ubyte, ctypes.POINTER(ctypes.c_ubyte),
            ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.c_uint,
        ]
        l.libusb_bulk_transfer.restype = ctypes.c_int
        l.libusb_get_bus_number.argtypes = [ctypes.c_void_p]
        l.libusb_get_bus_number.restype = ctypes.c_uint8
        l.libusb_get_device_address.argtypes = [ctypes.c_void_p]
        l.libusb_get_device_address.restype = ctypes.c_uint8

        self.ctx = ctypes.c_void_p()
        rc = l.libusb_init(ctypes.byref(self.ctx))
        if rc != 0:
            raise RuntimeError(f"libusb_init failed ({rc})")

    def close(self) -> None:
        if self.ctx:
            self.lib.libusb_exit(self.ctx)
            self.ctx = None

    def _matching(self, configs: int | None = None):
        ptrs = ctypes.POINTER(ctypes.c_void_p)()
        count = self.lib.libusb_get_device_list(self.ctx, ctypes.byref(ptrs))
        if count < 0:
            return []
        found = []
        try:
            for i in range(count):
                dev = ptrs[i]
                desc = UsbDescriptor()
                if self.lib.libusb_get_device_descriptor(dev, ctypes.byref(desc)) != 0:
                    continue
                if desc.idVendor != VID_APPLE or desc.idProduct not in IPHONE_PIDS:
                    continue
                if configs is not None and desc.bNumConfigurations != configs:
                    continue
                bus = int(self.lib.libusb_get_bus_number(dev))
                addr = int(self.lib.libusb_get_device_address(dev))
                found.append((dev, desc, bus, addr))
        finally:
            self.lib.libusb_free_device_list(ptrs, 1)
        # The device pointers above are not valid after the list is freed; only
        # copy its plain values out of this helper.
        return [(desc, bus, addr) for _dev, desc, bus, addr in found]

    def find_bus_addr(self):
        ptrs = ctypes.POINTER(ctypes.c_void_p)()
        count = self.lib.libusb_get_device_list(self.ctx, ctypes.byref(ptrs))
        if count < 0:
            return None
        result = None
        try:
            for i in range(count):
                dev = ptrs[i]
                desc = UsbDescriptor()
                if self.lib.libusb_get_device_descriptor(dev, ctypes.byref(desc)) != 0:
                    continue
                if desc.idVendor == VID_APPLE and desc.idProduct in IPHONE_PIDS:
                    result = (
                        int(self.lib.libusb_get_bus_number(dev)),
                        int(self.lib.libusb_get_device_address(dev)),
                    )
                    break
        finally:
            self.lib.libusb_free_device_list(ptrs, 1)
        return result

    def open_matching(self, configs: int | None = None):
        """Open the first matching iPhone while the device list is still alive."""
        ptrs = ctypes.POINTER(ctypes.c_void_p)()
        count = self.lib.libusb_get_device_list(self.ctx, ctypes.byref(ptrs))
        if count < 0:
            return None
        try:
            for i in range(count):
                dev = ptrs[i]
                desc = UsbDescriptor()
                if self.lib.libusb_get_device_descriptor(dev, ctypes.byref(desc)) != 0:
                    continue
                if desc.idVendor != VID_APPLE or desc.idProduct not in IPHONE_PIDS:
                    continue
                if configs is not None and desc.bNumConfigurations != configs:
                    continue
                handle = ctypes.c_void_p()
                if self.lib.libusb_open(dev, ctypes.byref(handle)) != 0:
                    continue
                bus = int(self.lib.libusb_get_bus_number(dev))
                addr = int(self.lib.libusb_get_device_address(dev))
                return handle, desc, bus, addr
        finally:
            self.lib.libusb_free_device_list(ptrs, 1)
        return None

    def descriptor(self, handle):
        desc = UsbDescriptor()
        rc = self.lib.libusb_get_device_descriptor(handle, ctypes.byref(desc))
        return desc, rc

    def get_configuration(self, handle) -> int:
        value = ctypes.c_int()
        rc = self.lib.libusb_get_configuration(handle, ctypes.byref(value))
        return value.value if rc == 0 else rc

    def set_configuration(self, handle, value: int) -> int:
        return self.lib.libusb_set_configuration(handle, value)

    def claim(self, handle, interface: int) -> int:
        return self.lib.libusb_claim_interface(handle, interface)

    def release(self, handle, interface: int) -> int:
        return self.lib.libusb_release_interface(handle, interface)

    def detach_kernel(self, handle, interface: int) -> int:
        return self.lib.libusb_detach_kernel_driver(handle, interface)

    def set_alt(self, handle, interface: int, setting: int) -> int:
        return self.lib.libusb_set_interface_alt_setting(handle, interface, setting)

    def close_handle(self, handle) -> None:
        if handle:
            self.lib.libusb_close(handle)

    def control(self, handle, req_type: int, request: int, value: int,
                index: int, length: int, timeout: int = 1000) -> bytes | None:
        buf = (ctypes.c_ubyte * max(length, 1))()
        rc = self.lib.libusb_control_transfer(
            handle, req_type, request, value, index, buf, length, timeout
        )
        if rc < 0:
            return None
        return bytes(buf[:rc])

    def bulk(self, handle, endpoint: int, data: bytes | None, length: int,
             timeout: int) -> tuple[int, int, bytes]:
        got = ctypes.c_int(0)
        if data is not None:
            if length:
                buf = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
            else:
                buf = (ctypes.c_ubyte * 1)()
        else:
            buf = (ctypes.c_ubyte * max(length, 1))()
        rc = self.lib.libusb_bulk_transfer(
            handle, endpoint, buf, length, ctypes.byref(got), timeout
        )
        return rc, got.value, bytes(buf[:got.value]) if got.value else b""

    def get_usb_mode(self, handle) -> bytes | None:
        return self.control(handle, 0xC0, 0x45, 0, 0, 4, 1000)

    def set_usb_mode(self, handle, mode: int) -> bool:
        res = self.control(handle, 0xC0, 0x52, 0, mode, 1, 1000)
        return res is not None and len(res) == 1 and res[0] == 0

    def string_descriptor(self, handle, index: int) -> str:
        if index == 0:
            return ""
        raw = self.control(handle, 0x80, 6, (3 << 8) | index, 0x0409, 255, 1000)
        if not raw or len(raw) < 2:
            return ""
        return raw[2:].decode("utf-16-le", "replace").rstrip("\x00")

    def config_descriptor(self, handle, index: int) -> bytes:
        head = self.control(handle, 0x80, 6, (2 << 8) | index, 0, 9, 1000)
        if not head or len(head) < 9:
            return b""
        total = struct.unpack_from("<H", head, 2)[0]
        if total < 9 or total > 4096:
            return b""
        raw = self.control(handle, 0x80, 6, (2 << 8) | index, 0, total, 1000)
        return raw or b""

    def host_mac(self, handle) -> str | None:
        """Find the CDC Ethernet iMacAddress for the Aux NCM control interface."""
        raw = self.config_descriptor(handle, 4)  # config value 5 in mode 3
        if not raw:
            return None
        off = 0
        interface = None
        while off + 2 <= len(raw):
            length = raw[off]
            dtype = raw[off + 1]
            if length < 2 or off + length > len(raw):
                break
            if dtype == 4 and length >= 9:
                interface = raw[off + 2]
            elif dtype == 0x24 and length >= 4 and interface == AUX_CONTROL_IF:
                if raw[off + 2] == 0x0F:
                    mac = self.string_descriptor(handle, raw[off + 3]).upper()
                    mac = "".join(c for c in mac if c in "0123456789ABCDEF")
                    if len(mac) == 12:
                        return ":".join(mac[i:i + 2] for i in range(0, 12, 2)).lower()
            off += length
        return None


class NcmDecoder:
    def __init__(self) -> None:
        self.buf = bytearray()

    def feed(self, data: bytes):
        self.buf.extend(data)
        while len(self.buf) >= 12:
            sig, hlen, _seq, blen, ndp = struct.unpack_from("<IHHHH", self.buf, 0)
            if sig != 0x484D434E or hlen < 12 or blen < hlen or blen > 65535:
                del self.buf[0]
                continue
            if len(self.buf) < blen:
                return
            block = bytes(self.buf[:blen])
            del self.buf[:blen]
            yield from self._frames_from_block(block, ndp)

    @staticmethod
    def _frames_from_block(block: bytes, ndp: int):
        seen = set()
        offset = ndp
        while offset and offset not in seen:
            seen.add(offset)
            if offset + 8 > len(block):
                return
            sig, length, nxt = struct.unpack_from("<IHH", block, offset)
            if sig != 0x304D434E or length < 8:
                return
            end = min(len(block), offset + length)
            ptr = offset + 8
            while ptr + 4 <= end:
                index, dlen = struct.unpack_from("<HH", block, ptr)
                ptr += 4
                if dlen == 0:
                    break
                if dlen > 2048 or index + dlen > len(block):
                    continue
                frame = block[index:index + dlen]
                if 14 <= len(frame) <= 2048:
                    yield frame
            offset = nxt


def encode_frame(seq: int, frame: bytes) -> bytes:
    total = len(frame) + 30
    return (
        struct.pack("<IHHHH", 0x484D434E, 12, seq & 0xFFFF, total, 12)
        + struct.pack("<IHH", 0x304D434E, 16, 0)
        + struct.pack("<HHHH", 30, len(frame), 0, 0)
        + b"\x00\x00"
        + frame
    )


def write_status(path: str | None, **fields) -> None:
    if not path:
        return
    fields["updated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    tmp = f"{path}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(fields, f, sort_keys=True)
            f.write("\n")
        os.replace(tmp, path)
    except OSError:
        pass


def reset_usb(bus: int, addr: int) -> None:
    """USB reset returns the iPhone to its initial mode 0 configuration."""
    path = f"/dev/bus/usb/{bus:03d}/{addr:03d}"
    try:
        fd = os.open(path, os.O_RDWR)
    except OSError:
        return
    try:
        fcntl.ioctl(fd, USBDEVFS_RESET, 0)
    except OSError:
        # The device disconnects as part of the reset; ENODEV is expected.
        pass
    finally:
        os.close(fd)


class AcquiredDevice:
    def __init__(self, usb: LibUsb, handle, bus: int, addr: int,
                 serial: str, product: str, host_mac: str) -> None:
        self.usb = usb
        self.handle = handle
        self.bus = bus
        self.addr = addr
        self.serial = serial
        self.udid = serial
        if len(serial) == 24 and "-" not in serial:
            self.udid = serial[:8] + "-" + serial[8:]
        self.product = product or "iPhone"
        self.name = self.product
        self.host_mac = host_mac
        self.v6 = ""
        self._closed = False

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        for iface in (AUX_DATA_IF, AUX_CONTROL_IF, 0):
            self.usb.release(self.handle, iface)
        self.usb.close_handle(self.handle)
        self.handle = None


class PhoneBridge:
    def __init__(self, args) -> None:
        self.args = args
        self.stop = threading.Event()
        self.usb_dead = threading.Event()
        self.usb = LibUsb()
        self.status_file = args.status_file
        self.token = os.environ.get(args.token_env, "")
        self.sock_lock = threading.Lock()
        self.status_lock = threading.Lock()
        self.tx_seq = 0
        self.rx_frames = 0
        self.tx_frames = 0
        self.last_status = 0.0
        self.device = None

    def log(self, message: str) -> None:
        print(f"[phone-bridge] {message}", file=sys.stderr, flush=True)

    def set_status(self, state: str, message: str = "", force: bool = True) -> None:
        with self.status_lock:
            now = time.monotonic()
            if not force and now - self.last_status < 0.25:
                return
            self.last_status = now
            device = self.device
            write_status(
                self.status_file,
                state=state,
                message=message,
                connected=state == "connected",
                udid=device.udid if device else "",
                serial=device.serial if device else "",
                name=device.name if device else "",
                host_mac=device.host_mac if device else "",
                rx_frames=self.rx_frames,
                tx_frames=self.tx_frames,
                pid=os.getpid(),
            )

    def reset_current_usb(self) -> None:
        found = self.usb.find_bus_addr()
        if found:
            reset_usb(*found)

    def wait_for_device(self):
        announced = False
        while not self.stop.is_set():
            got = self.usb.open_matching()
            if got:
                return got
            if not announced:
                self.log("waiting for a USB-connected iPhone")
                self.set_status("waiting", "No iPhone connected")
                announced = True
            self.stop.wait(1.0)
        return None

    def try_lock_config5(self, handle, desc, bus: int, addr: int):
        """Consumes handle. Returns (device_or_None, active_config_after)."""
        usb = self.usb
        claimed = []
        try:
            active = usb.get_configuration(handle)
            if isinstance(active, int) and active < 0:
                usb.close_handle(handle)
                return None, active
            if active != TARGET_CONFIG:
                if usb.set_configuration(handle, TARGET_CONFIG) != 0:
                    after = usb.get_configuration(handle)
                    usb.close_handle(handle)
                    return None, after
            # Pin the configuration: usbmuxd tries config 4 and fails EBUSY
            # while we hold any interface.
            if usb.claim(handle, 0) != 0:
                after = usb.get_configuration(handle)
                usb.close_handle(handle)
                return None, after
            claimed.append(0)
            after = usb.get_configuration(handle)
            if after != TARGET_CONFIG:
                for iface in reversed(claimed):
                    usb.release(handle, iface)
                usb.close_handle(handle)
                return None, after

            # The kernel cdc_ncm driver may have claimed the NCM pair during
            # set_configuration; detach it and bind the Aux pair ourselves.
            usb.detach_kernel(handle, AUX_CONTROL_IF)
            if usb.claim(handle, AUX_CONTROL_IF) != 0:
                for iface in reversed(claimed):
                    usb.release(handle, iface)
                usb.close_handle(handle)
                return None, TARGET_CONFIG
            claimed.append(AUX_CONTROL_IF)
            if usb.claim(handle, AUX_DATA_IF) != 0:
                for iface in reversed(claimed):
                    usb.release(handle, iface)
                usb.close_handle(handle)
                return None, TARGET_CONFIG
            claimed.append(AUX_DATA_IF)
            if usb.set_alt(handle, AUX_DATA_IF, 1) != 0:
                for iface in reversed(claimed):
                    usb.release(handle, iface)
                usb.close_handle(handle)
                return None, TARGET_CONFIG

            serial = usb.string_descriptor(handle, desc.iSerialNumber)
            product = usb.string_descriptor(handle, desc.iProduct) or "iPhone"
            mac = usb.host_mac(handle)
            if not mac:
                self.log("warning: could not read NCM host MAC from USB descriptor")
                mac = "02:00:00:00:00:01"
            return AcquiredDevice(usb, handle, bus, addr, serial, product, mac), TARGET_CONFIG
        except Exception:
            for iface in reversed(claimed):
                try:
                    usb.release(handle, iface)
                except Exception:
                    pass
            usb.close_handle(handle)
            return None, -999

    def race_config5(self):
        deadline = time.monotonic() + 4.0
        while not self.stop.is_set() and time.monotonic() < deadline:
            got = self.usb.open_matching(configs=5)
            if not got:
                time.sleep(0.001)
                continue
            handle, desc, bus, addr = got
            acquired, after = self.try_lock_config5(handle, desc, bus, addr)
            if acquired:
                self.log(f"claimed NCM Aux interface on {acquired.host_mac}")
                return acquired
            if after == 4:
                return None
            time.sleep(0.001)
        return None

    def acquire(self):
        while not self.stop.is_set():
            got = self.wait_for_device()
            if not got:
                return None
            handle, desc, bus, addr = got
            mode = self.usb.get_usb_mode(handle)
            configs = desc.bNumConfigurations
            active = self.usb.get_configuration(handle)
            self.log(
                "iPhone USB state: configs=%s active=%s mode=%s"
                % (configs, active, mode.hex() if mode else "?")
            )

            if configs == 4:
                ok = self.usb.set_usb_mode(handle, 3)
                self.usb.close_handle(handle)
                if not ok:
                    self.log("mode switch to 3 was rejected; retrying")
                    self.stop.wait(1.0)
                    continue
                self.log("requested USB mode 3; waiting for NCM configuration")
                acquired = self.race_config5()
                if acquired:
                    return acquired
                self.log("lost the configuration race; resetting USB")
                self.reset_current_usb()
                self.stop.wait(0.8)
                continue

            if configs == 5 and active == TARGET_CONFIG:
                acquired, after = self.try_lock_config5(handle, desc, bus, addr)
                if acquired:
                    self.log(f"claimed NCM Aux interface on {acquired.host_mac}")
                    return acquired
                self.log(f"could not claim NCM interfaces in config 5 (active={after})")
                if after != 4:
                    self.stop.wait(0.5)
                continue

            self.usb.close_handle(handle)
            if configs == 5 and active == 4:
                self.log("usbmuxd selected configuration 4; resetting USB to retry")
            else:
                self.log("resetting USB to return to initial mode")
            self.reset_current_usb()
            self.stop.wait(0.8)
        return None

    # -- relay -----------------------------------------------------------------
    def read_line(self, sock, timeout: float = 5.0) -> str:
        sock.settimeout(timeout)
        data = bytearray()
        while len(data) < 4096:
            chunk = sock.recv(1)
            if not chunk:
                raise ConnectionError("relay closed during handshake")
            if chunk == b"\n":
                return data.decode("utf-8", "replace")
            data.extend(chunk)
        raise ConnectionError("handshake line too long")

    def pair_record_line(self, device) -> str:
        candidates = [
            f"/var/lib/lockdown/{device.udid}.plist",
            f"/var/lib/lockdown/{device.serial}.plist",
            f"/var/lib/lockdown/{device.udid.replace('-', '')}.plist",
        ]
        for path in candidates:
            try:
                with open(path, "rb") as handle:
                    raw = handle.read(65536 + 1)
            except OSError:
                continue
            if 0 < len(raw) <= 65536:
                return "pair\t" + base64.b64encode(raw).decode("ascii")
        return "pair\t"

    def connect_relay(self):
        while not self.stop.is_set() and not self.usb_dead.is_set():
            try:
                sock = socket.create_connection(
                    (self.args.host, self.args.port), timeout=5.0
                )
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                sock.settimeout(5.0)
                sock.sendall(f"IOSCI-PHONE {PROTOCOL_VERSION} {self.token}\n".encode())
                reply = self.read_line(sock)
                if reply.strip() != "OK":
                    raise ConnectionError(f"relay rejected authentication: {reply.strip()}")
                device = self.device
                hello = "\t".join([
                    "hello", device.host_mac, device.udid, device.name, device.product,
                    device.v6,
                ])
                sock.sendall((hello + "\n").encode("utf-8"))
                sock.sendall((self.pair_record_line(device) + "\n").encode("ascii"))
                ready = self.read_line(sock)
                if ready.strip() != "READY":
                    raise ConnectionError(f"relay did not become ready: {ready.strip()}")
                sock.settimeout(0.5)
                return sock
            except OSError as exc:
                if self.stop.is_set() or self.usb_dead.is_set():
                    return None
                self.set_status("waiting", f"Waiting for macOS bridge: {exc}")
                self.log(f"relay connect failed ({exc}); retrying")
                self.stop.wait(2.0)
        return None

    def send_frame(self, sock, frame: bytes) -> bool:
        if sock is None:
            return False
        packet = struct.pack(">I", len(frame)) + frame
        with self.sock_lock:
            try:
                sock.sendall(packet)
                return True
            except OSError:
                return False

    def recv_exact(self, sock, count: int) -> bytes:
        data = bytearray()
        while len(data) < count:
            ready, _, _ = select.select([sock], [], [], 0.5)
            if not ready:
                if self.stop.is_set() or self.usb_dead.is_set():
                    raise ConnectionError("stopping")
                continue
            chunk = sock.recv(count - len(data))
            if not chunk:
                raise ConnectionError("relay closed")
            data.extend(chunk)
        return bytes(data)

    def usb_reader(self, device: AcquiredDevice, sock_box: list) -> None:
        decoder = NcmDecoder()
        while not self.stop.is_set() and not self.usb_dead.is_set():
            rc, got, data = self.usb.bulk(device.handle, AUX_EP_IN, None, 16384, 200)
            if rc == LIBUSB_ERROR_TIMEOUT:
                continue
            if rc != LIBUSB_SUCCESS:
                if not self.stop.is_set():
                    self.log(f"USB read failed ({rc}); device disconnected")
                self.usb_dead.set()
                return
            if got == 0:
                continue
            for frame in decoder.feed(data):
                if len(frame) >= 54 and frame[12:14] == b"\x86\xdd" and (frame[14] >> 4) == 6:
                    src = frame[22:38]
                    if src[0] == 0xFE and (src[1] & 0xC0) == 0x80 and any(src[2:]):
                        v6 = socket.inet_ntop(socket.AF_INET6, src)
                        if v6 != device.v6:
                            device.v6 = v6
                            self.log(f"learned iPhone IPv6 {v6}")
                sock = sock_box[0]
                if sock is not None and self.send_frame(sock, frame):
                    self.rx_frames += 1
                    self.set_status("connected", force=False)
                else:
                    sock_box[0] = None

    def write_usb_frame(self, device: AcquiredDevice, frame: bytes) -> bool:
        if not (14 <= len(frame) <= 2048):
            return False
        seq = self.tx_seq
        self.tx_seq = (self.tx_seq + 1) & 0xFFFF
        block = encode_frame(seq, frame)
        rc, got, _ = self.usb.bulk(device.handle, AUX_EP_OUT, block, len(block), 1000)
        if rc != LIBUSB_SUCCESS or got != len(block):
            self.log(f"USB write failed ({rc}, {got}/{len(block)})")
            self.usb_dead.set()
            return False
        if len(block) % USB_MAX_PACKET == 0:
            self.usb.bulk(device.handle, AUX_EP_OUT, b"", 0, 1000)
        self.tx_frames += 1
        return True

    def relay(self, device: AcquiredDevice) -> None:
        self.usb_dead.clear()
        sock_box = [None]
        reader = threading.Thread(
            target=self.usb_reader, args=(device, sock_box), daemon=True
        )
        reader.start()
        try:
            while not self.stop.is_set() and not self.usb_dead.is_set():
                sock = self.connect_relay()
                if sock is None:
                    continue
                sock_box[0] = sock
                self.log(f"bridge connected to {self.args.host}:{self.args.port}")
                self.set_status("connected", f"Bridging to {self.args.host}")
                try:
                    while not self.stop.is_set() and not self.usb_dead.is_set():
                        if sock_box[0] is None:
                            raise ConnectionError("relay send failed")
                        header = self.recv_exact(sock, 4)
                        length = struct.unpack(">I", header)[0]
                        if length < 14 or length > 2048:
                            raise ConnectionError(f"invalid frame length {length}")
                        frame = self.recv_exact(sock, length)
                        if not self.write_usb_frame(device, frame):
                            break
                        self.set_status("connected", force=False)
                except (OSError, ConnectionError) as exc:
                    if not self.stop.is_set() and not self.usb_dead.is_set():
                        self.log(f"relay disconnected: {exc}")
                finally:
                    with self.sock_lock:
                        if sock_box[0] is sock:
                            sock_box[0] = None
                    try:
                        sock.close()
                    except OSError:
                        pass
                    if not self.stop.is_set() and not self.usb_dead.is_set():
                        self.set_status("waiting", "Waiting for macOS bridge")
        finally:
            reader.join(timeout=1.0)

    def run(self) -> int:
        if not self.token:
            self.log("no session token supplied")
            return 2
        signal.signal(signal.SIGTERM, lambda *_: self.stop.set())
        signal.signal(signal.SIGINT, lambda *_: self.stop.set())
        self.set_status("waiting", "Looking for iPhone")
        try:
            while not self.stop.is_set():
                device = self.acquire()
                if not device:
                    break
                self.device = device
                try:
                    self.log(
                        f"bridging {device.name} ({device.udid}) "
                        f"host-mac={device.host_mac}"
                    )
                    self.relay(device)
                finally:
                    self.device = None
                    device.close()
                    if self.stop.is_set():
                        self.reset_current_usb()
                    self.set_status("waiting", "Looking for iPhone")
            self.set_status("stopped", "Bridge stopped")
            return 0
        finally:
            self.usb.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True, help="macOS bridge host (tailnet IP/DNS)")
    parser.add_argument("--port", type=int, default=6081, help="macOS bridge port")
    parser.add_argument("--token-env", default="IOS_CI_PHONE_TOKEN",
                        help="environment variable holding the session token")
    parser.add_argument("--status-file", default="",
                        help="optional JSON status file")
    args = parser.parse_args()
    bridge = PhoneBridge(args)
    try:
        return bridge.run()
    except Exception as exc:
        bridge.log(f"fatal: {exc}")
        write_status(args.status_file, state="failed", message=str(exc),
                     connected=False, pid=os.getpid())
        return 1


if __name__ == "__main__":
    sys.exit(main())
