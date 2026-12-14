/*
 * phone-bridge-mac: expose a USB-connected iPhone's private NCM Ethernet link
 * to macOS as a normal interface, so Xcode can see, pair, build and debug it.
 *
 * A userspace relay on the Linux host captures raw Ethernet frames from the
 * iPhone's Aux NCM interface and connects here over the tailnet.  This daemon
 * creates a pair of feth (fake Ethernet) interfaces, exposes the primary as a
 * real NIC to macOS, and pumps frames between its peer (NDRV/BPF) and the
 * relay.  Root is required for feth, BPF and NDRV.
 *
 * Usage: phone-bridge-mac <listen-ip> <port> <session-token-hash> [status-file]
 */

#include <arpa/inet.h>
#include <CommonCrypto/CommonDigest.h>
#include <ctype.h>
#include <errno.h>
#include <grp.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/bpf.h>
#include <net/if.h>
#include <net/ndrv.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdarg.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifndef SIOCIFCREATE
#define SIOCIFCREATE _IOWR('i', 120, struct ifreq)
#endif
#ifndef SIOCIFDESTROY
#define SIOCIFDESTROY _IOW('i', 121, struct ifreq)
#endif
#ifndef SIOCSDRVSPEC
#define SIOCSDRVSPEC _IOW('i', 123, struct ifdrv)
#endif
#ifndef SIOCSIFLLADDR
#define SIOCSIFLLADDR _IOW('i', 60, struct ifreq)
#endif
#ifndef AF_NDRV
#define AF_NDRV 27
#endif

#define IF_FAKE_S_CMD_SET_PEER 1

struct if_fake_request {
    uint64_t iffr_reserved[4];
    union {
        char iffru_buf[128];
        char iffru_peer_name[IFNAMSIZ];
    } iffr_u;
};

#define MAX_FRAME 2048
#define DEFAULT_STATUS_FILE "/tmp/ios-ci-phone-bridge.json"

static volatile sig_atomic_t stop_requested = 0;
static int g_mgmt = -1;
static char g_feth[IFNAMSIZ] = "";
static char g_peer[IFNAMSIZ] = "";
static char g_ipv6[256] = "";
static int g_feth_ready = 0;
static int g_listen = -1;
static int g_tcp = -1;
static int g_bpf = -1;
static int g_ndrv = -1;
static const char *g_status_path = DEFAULT_STATUS_FILE;
static char g_udid[128] = "";
static char g_name[256] = "iPhone";
static char g_model[128] = "iPhone";
static char g_client[128] = "";
static unsigned long long g_rx_frames = 0;
static unsigned long long g_tx_frames = 0;
static int g_connected = 0;
static const char *g_listen_ip = "";
static int g_listen_port = 0;
static const char *g_expected_hash = "";
static const char *g_hook_path = "";
static int g_mdns_fd = -1;
static int g_mdns_ifindex = 0;
static struct sockaddr_in6 g_mdns_dest;
static unsigned char g_device_v6[16];
static int g_device_v6_set = 0;
static double g_last_mdns_advert = 0.0;

static void on_signal(int sig) {
    (void)sig;
    stop_requested = 1;
}

static void log_msg(const char *fmt, ...) {
    char ts[32];
    time_t now = time(NULL);
    struct tm tmv;
    localtime_r(&now, &tmv);
    strftime(ts, sizeof(ts), "%Y-%m-%dT%H:%M:%S", &tmv);
    fprintf(stderr, "[%s] [phone-bridge-mac] ", ts);
    va_list ap;
    va_start(ap, fmt);
    vfprintf(stderr, fmt, ap);
    va_end(ap);
    fputc('\n', stderr);
    fflush(stderr);
}

static void collect_ipv6(const char *ifname, char *out, size_t outsz) {
    if (!out || outsz == 0) return;
    out[0] = '\0';
    struct ifaddrs *ifas = NULL;
    if (getifaddrs(&ifas) != 0) return;
    for (struct ifaddrs *ifa = ifas; ifa; ifa = ifa->ifa_next) {
        if (!ifa->ifa_addr || !ifa->ifa_name) continue;
        if (strcmp(ifa->ifa_name, ifname) != 0) continue;
        if (ifa->ifa_addr->sa_family != AF_INET6) continue;
        struct sockaddr_in6 *sin6 = (struct sockaddr_in6 *)ifa->ifa_addr;
        char buf[INET6_ADDRSTRLEN];
        if (!inet_ntop(AF_INET6, &sin6->sin6_addr, buf, sizeof(buf))) continue;
        if (out[0]) strncat(out, ",", outsz - strlen(out) - 1);
        strncat(out, buf, outsz - strlen(out) - 1);
    }
    freeifaddrs(ifas);
}

static void write_status(void) {
    if (!g_status_path || !*g_status_path) return;
    char tmp[512];
    snprintf(tmp, sizeof(tmp), "%s.tmp", g_status_path);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    if (g_feth[0]) collect_ipv6(g_feth, g_ipv6, sizeof(g_ipv6));
    fprintf(f,
            "{\"listening\":true,\"port\":%d,\"connected\":%s,"
            "\"interface\":\"%s\",\"ipv6\":\"%s\",\"udid\":\"%s\","
            "\"name\":\"%s\",\"model\":\"%s\",\"client\":\"%s\","
            "\"rx_frames\":%llu,\"tx_frames\":%llu,\"updated\":%ld}\n",
            g_listen_port, g_connected ? "true" : "false", g_feth, g_ipv6,
            g_udid, g_name, g_model, g_client, g_rx_frames, g_tx_frames,
            (long)time(NULL));
    fclose(f);
    chmod(tmp, 0644);
    rename(tmp, g_status_path);
}

static void set_feth_legacy_mode(void) {
    int val = 0;
    if (sysctlbyname("net.link.fake.txstart", NULL, NULL, &val, sizeof(val)) != 0) {
        log_msg("warning: could not set net.link.fake.txstart=0: %s", strerror(errno));
    }
}

static int create_feth(int mgmt, char name[IFNAMSIZ]) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    if (ioctl(mgmt, SIOCIFCREATE, &ifr) < 0) return -1;
    strncpy(name, ifr.ifr_name, IFNAMSIZ - 1);
    name[IFNAMSIZ - 1] = '\0';
    return 0;
}

static int destroy_feth(int mgmt, const char *name) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    return ioctl(mgmt, SIOCIFDESTROY, &ifr);
}

static int peer_feth(int mgmt, const char *name, const char *peer_name) {
    struct if_fake_request fake_req;
    memset(&fake_req, 0, sizeof(fake_req));
    strncpy(fake_req.iffr_u.iffru_peer_name, peer_name, IFNAMSIZ - 1);
    struct ifdrv drv;
    memset(&drv, 0, sizeof(drv));
    strncpy(drv.ifd_name, name, IFNAMSIZ - 1);
    drv.ifd_cmd = IF_FAKE_S_CMD_SET_PEER;
    drv.ifd_len = sizeof(fake_req);
    drv.ifd_data = &fake_req;
    return ioctl(mgmt, SIOCSDRVSPEC, &drv);
}

static int set_if_flags(int mgmt, const char *name, int up) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    if (ioctl(mgmt, SIOCGIFFLAGS, &ifr) < 0) return -1;
    if (up) ifr.ifr_flags |= IFF_UP;
    else ifr.ifr_flags &= ~IFF_UP;
    return ioctl(mgmt, SIOCSIFFLAGS, &ifr);
}

static int set_if_mtu(int mgmt, const char *name, int mtu) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    ifr.ifr_mtu = mtu;
    return ioctl(mgmt, SIOCSIFMTU, &ifr);
}

static int set_if_mac(int mgmt, const char *name, const unsigned char mac[6]) {
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, name, IFNAMSIZ - 1);
    ifr.ifr_addr.sa_len = 6;
    ifr.ifr_addr.sa_family = AF_LINK;
    memcpy(ifr.ifr_addr.sa_data, mac, 6);
    return ioctl(mgmt, SIOCSIFLLADDR, &ifr);
}

static int set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int configure_bpf(int fd, const char *ifname) {
    unsigned int buflen = 131072;
    int one = 1, zero = 0;
    struct ifreq ifr;
    if (ioctl(fd, BIOCSBLEN, &buflen) < 0) return -1;
    if (ioctl(fd, BIOCIMMEDIATE, &one) < 0) return -1;
    if (ioctl(fd, BIOCSSEESENT, &zero) < 0) return -1;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, ifname, IFNAMSIZ - 1);
    if (ioctl(fd, BIOCSETIF, &ifr) < 0) return -1;
    if (ioctl(fd, BIOCSHDRCMPLT, &one) < 0) return -1;
    if (ioctl(fd, BIOCPROMISC, &one) < 0) return -1;
    struct timeval tv;
    tv.tv_sec = 0;
    tv.tv_usec = 100000;
    if (ioctl(fd, BIOCSRTIMEOUT, &tv) < 0) return -1;
    return 0;
}

static int open_bpf(void) {
    int fd = open("/dev/bpf", O_RDWR | O_CLOEXEC);
    if (fd >= 0) return fd;
    char path[32];
    for (int i = 1; i < 256; i++) {
        snprintf(path, sizeof(path), "/dev/bpf%d", i);
        fd = open(path, O_RDWR | O_CLOEXEC);
        if (fd >= 0) return fd;
        if (errno != EBUSY) return -1;
    }
    errno = ENOENT;
    return -1;
}

static int bind_ndrv(int fd, const char *ifname) {
    struct sockaddr_ndrv addr;
    memset(&addr, 0, sizeof(addr));
    addr.snd_len = sizeof(addr);
    addr.snd_family = AF_NDRV;
    strncpy((char *)addr.snd_name, ifname, IFNAMSIZ - 1);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) return -1;
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) return -1;
    return 0;
}

static int run_ifconfig_inet6(const char *iface, const char *addr) {
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
        execl("/sbin/ifconfig", "ifconfig", iface, "inet6", addr, (char *)NULL);
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    if (WIFEXITED(status) && WEXITSTATUS(status) == 0) return 0;
    return -1;
}

static double now_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (double)tv.tv_sec * 1000.0 + (double)tv.tv_usec / 1000.0;
}

#ifdef SO_REUSEPORT
#define PHONE_BRIDGE_REUSEPORT SO_REUSEPORT
#else
#define PHONE_BRIDGE_REUSEPORT 0x0200
#endif

static size_t dns_put16(unsigned char *out, size_t off, size_t cap, uint16_t v) {
    if (off + 2 > cap) return 0;
    out[off] = (unsigned char)(v >> 8);
    out[off + 1] = (unsigned char)(v & 0xff);
    return off + 2;
}

static size_t dns_put32(unsigned char *out, size_t off, size_t cap, uint32_t v) {
    if (off + 4 > cap) return 0;
    out[off] = (unsigned char)(v >> 24);
    out[off + 1] = (unsigned char)(v >> 16);
    out[off + 2] = (unsigned char)(v >> 8);
    out[off + 3] = (unsigned char)(v & 0xff);
    return off + 4;
}

static size_t dns_put_name(unsigned char *out, size_t off, size_t cap, const char *name) {
    const char *p = name;
    while (*p) {
        const char *dot = strchr(p, '.');
        size_t len = dot ? (size_t)(dot - p) : strlen(p);
        if (len == 0) {
            if (dot && dot[1] == '\0') break;
            return 0;
        }
        if (len > 63 || off + 1 + len >= cap) return 0;
        out[off++] = (unsigned char)len;
        memcpy(out + off, p, len);
        off += len;
        p += len;
        if (*p == '.') p++;
    }
    if (off >= cap) return 0;
    out[off++] = 0;
    return off;
}

static size_t dns_put_rr(unsigned char *buf, size_t off, size_t cap,
                         const char *name, uint16_t type, uint16_t cls,
                         uint32_t ttl, const unsigned char *rdata, size_t rdlen) {
    off = dns_put_name(buf, off, cap, name);
    if (!off) return 0;
    off = dns_put16(buf, off, cap, type);
    if (!off) return 0;
    off = dns_put16(buf, off, cap, cls);
    if (!off) return 0;
    off = dns_put32(buf, off, cap, ttl);
    if (!off) return 0;
    if (rdlen > 0xffff) return 0;
    off = dns_put16(buf, off, cap, (uint16_t)rdlen);
    if (!off || off + rdlen > cap) return 0;
    memcpy(buf + off, rdata, rdlen);
    return off + rdlen;
}

static void configure_remoted(const char *iface) {
    if (!g_hook_path || !*g_hook_path) {
        log_msg("no remoted hook supplied; device discovery stays limited");
        return;
    }
    static const char *domains[] = {
        "com.apple.RemoteServiceDiscovery",
        "com.apple.remoted",
    };
    char cmd[1024];
    for (size_t i = 0; i < sizeof(domains) / sizeof(domains[0]); i++) {
        snprintf(cmd, sizeof(cmd),
                 "/usr/bin/defaults write /Library/Preferences/%s bonjour-interface-name -string '%s' >/dev/null 2>&1",
                 domains[i], iface);
        if (system(cmd) != 0) log_msg("warning: defaults write /Library/Preferences/%s failed", domains[i]);
        snprintf(cmd, sizeof(cmd),
                 "/usr/bin/defaults write %s bonjour-interface-name -string '%s' >/dev/null 2>&1",
                 domains[i], iface);
        if (system(cmd) != 0) log_msg("warning: defaults write %s failed", domains[i]);
        snprintf(cmd, sizeof(cmd),
                 "/usr/bin/defaults -currentHost write %s bonjour-interface-name -string '%s' >/dev/null 2>&1",
                 domains[i], iface);
        if (system(cmd) != 0) log_msg("warning: defaults currentHost write %s failed", domains[i]);
    }
    snprintf(cmd, sizeof(cmd),
             "/bin/launchctl debug system/com.apple.remoted --program /usr/libexec/remoted --environment DYLD_INSERT_LIBRARIES='%s' >/dev/null 2>&1",
             g_hook_path);
    if (system(cmd) != 0) {
        log_msg("warning: launchctl debug for remoted failed");
        return;
    }
    snprintf(cmd, sizeof(cmd), "/bin/launchctl kickstart -k system/com.apple.remoted >/dev/null 2>&1");
    if (system(cmd) != 0) {
        log_msg("warning: launchctl kickstart for remoted failed");
        return;
    }
    log_msg("configured remoted Bonjour peer on %s with hook %s", iface, g_hook_path);
}

static int start_mdns(void) {
    if (g_mdns_fd >= 0) return 0;
    int ifindex = (int)if_nametoindex(g_feth);
    if (ifindex <= 0) {
        log_msg("mdns: if_nametoindex(%s) failed: %s", g_feth, strerror(errno));
        return -1;
    }
    int s = socket(AF_INET6, SOCK_DGRAM, 0);
    if (s < 0) {
        log_msg("mdns: socket failed: %s", strerror(errno));
        return -1;
    }
    int one = 1;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    setsockopt(s, SOL_SOCKET, PHONE_BRIDGE_REUSEPORT, &one, sizeof(one));
    struct sockaddr_in6 bind6;
    memset(&bind6, 0, sizeof(bind6));
    bind6.sin6_family = AF_INET6;
    bind6.sin6_addr = in6addr_any;
    bind6.sin6_port = htons(5353);
    if (bind(s, (struct sockaddr *)&bind6, sizeof(bind6)) != 0) {
        log_msg("mdns: bind 5353 failed (%s); using ephemeral source port", strerror(errno));
        bind6.sin6_port = 0;
        if (bind(s, (struct sockaddr *)&bind6, sizeof(bind6)) != 0) {
            log_msg("mdns: bind ephemeral failed: %s", strerror(errno));
            close(s);
            return -1;
        }
    }
    setsockopt(s, IPPROTO_IPV6, IPV6_MULTICAST_IF, &ifindex, sizeof(ifindex));
    int hops = 255;
    setsockopt(s, IPPROTO_IPV6, IPV6_MULTICAST_HOPS, &hops, sizeof(hops));
    int loop = 1;
    setsockopt(s, IPPROTO_IPV6, IPV6_MULTICAST_LOOP, &loop, sizeof(loop));
    memset(&g_mdns_dest, 0, sizeof(g_mdns_dest));
    g_mdns_dest.sin6_family = AF_INET6;
    g_mdns_dest.sin6_port = htons(5353);
    inet_pton(AF_INET6, "ff02::fb", &g_mdns_dest.sin6_addr);
    g_mdns_dest.sin6_scope_id = (uint32_t)ifindex;
    g_mdns_fd = s;
    g_mdns_ifindex = ifindex;
    log_msg("mDNS advertisement socket ready on %s (ifindex %d)", g_feth, ifindex);
    return 0;
}

static size_t build_mdns_packet(unsigned char *buf, size_t cap) {
    static const char *service = "_remoted_bp._tcp.local.";
    static const char *target = "iphonepeer.local.";
    /* remoted's Bonjour peer policy lets the larger UUID initiate the
     * connection.  Use the smallest non-zero UUID so the Mac always dials the
     * phone's RSD endpoint instead of waiting for the phone to dial it. */
    static const char *uuid = "00000000-0000-0000-0000-000000000001";
    char instance[128];
    snprintf(instance, sizeof(instance), "%s.%s", uuid, service);
    if (cap < 12) return 0;
    memset(buf, 0, 12);
    buf[2] = 0x84;
    buf[3] = 0x00;
    buf[7] = 4;
    size_t off = 12;
    unsigned char rdata[256];

    size_t rlen = dns_put_name(rdata, 0, sizeof(rdata), instance);
    if (!rlen) return 0;
    off = dns_put_rr(buf, off, cap, service, 12, 0x0001, 120, rdata, rlen);
    if (!off) return 0;

    memset(rdata, 0, 6);
    rdata[4] = (unsigned char)(58783 >> 8);
    rdata[5] = (unsigned char)(58783 & 0xff);
    rlen = dns_put_name(rdata, 6, sizeof(rdata), target);
    if (!rlen) return 0;
    off = dns_put_rr(buf, off, cap, instance, 33, 0x8001, 120, rdata, rlen);
    if (!off) return 0;

    unsigned char txt[1] = {0};
    off = dns_put_rr(buf, off, cap, instance, 16, 0x8001, 120, txt, sizeof(txt));
    if (!off) return 0;

    off = dns_put_rr(buf, off, cap, target, 28, 0x8001, 120, g_device_v6, sizeof(g_device_v6));
    return off;
}

static void send_mdns_advert(void) {
    if (g_mdns_fd < 0 || !g_device_v6_set) return;
    unsigned char pkt[512];
    size_t n = build_mdns_packet(pkt, sizeof(pkt));
    if (!n) return;
    static int logged_error = 0;
    if (sendto(g_mdns_fd, pkt, n, 0, (struct sockaddr *)&g_mdns_dest, sizeof(g_mdns_dest)) < 0) {
        if (!logged_error) {
            logged_error = 1;
            log_msg("mdns: sendto failed: %s", strerror(errno));
        }
    }
}

static int create_bridge(const char *mac_str) {
    if (g_feth_ready) return 0;
    unsigned char mac[6];
    unsigned int m[6];
    if (sscanf(mac_str, "%x:%x:%x:%x:%x:%x", &m[0], &m[1], &m[2], &m[3], &m[4], &m[5]) != 6) {
        log_msg("invalid host MAC from client: %s", mac_str);
        return -1;
    }
    for (int i = 0; i < 6; i++) {
        if (m[i] > 0xff) return -1;
        mac[i] = (unsigned char)m[i];
    }
    set_feth_legacy_mode();
    g_mgmt = socket(AF_INET, SOCK_DGRAM, 0);
    if (g_mgmt < 0) return -1;
    char peer[IFNAMSIZ] = "feth";
    char primary[IFNAMSIZ] = "feth";
    if (create_feth(g_mgmt, peer) < 0) {
        log_msg("SIOCIFCREATE peer failed: %s", strerror(errno));
        return -1;
    }
    usleep(100);
    if (create_feth(g_mgmt, primary) < 0) {
        log_msg("SIOCIFCREATE primary failed: %s", strerror(errno));
        destroy_feth(g_mgmt, peer);
        return -1;
    }
    usleep(100);
    if (peer_feth(g_mgmt, peer, primary) < 0) {
        log_msg("peering feth interfaces failed: %s", strerror(errno));
        destroy_feth(g_mgmt, primary);
        destroy_feth(g_mgmt, peer);
        return -1;
    }
    usleep(100);

    if (set_if_mac(g_mgmt, primary, mac) < 0) {
        log_msg("warning: could not set feth MAC: %s", strerror(errno));
    }
    set_if_mtu(g_mgmt, primary, 1500);
    set_if_mtu(g_mgmt, peer, 1500);
    if (set_if_flags(g_mgmt, primary, 1) < 0) {
        log_msg("failed to bring %s up: %s", primary, strerror(errno));
    }
    if (set_if_flags(g_mgmt, peer, 1) < 0) {
        log_msg("failed to bring %s up: %s", peer, strerror(errno));
    }
    strncpy(g_peer, peer, IFNAMSIZ - 1);
    strncpy(g_feth, primary, IFNAMSIZ - 1);

    /* feth has no DHCP/ND server on the peer side, so give it the EUI-64
     * link-local address derived from the iPhone's NCM host MAC.  macOS then
     * runs DAD, sends MLD/ND and lets mDNSResponder discover _remoted._tcp. */
    unsigned char v6[16] = {0xfe, 0x80, 0, 0, 0, 0, 0, 0};
    v6[8] = mac[0] ^ 0x02;
    v6[9] = mac[1];
    v6[10] = mac[2];
    v6[11] = 0xff;
    v6[12] = 0xfe;
    v6[13] = mac[3];
    v6[14] = mac[4];
    v6[15] = mac[5];
    char ll[INET6_ADDRSTRLEN];
    if (inet_ntop(AF_INET6, v6, ll, sizeof(ll))) {
        char spec[INET6_ADDRSTRLEN + 8];
        snprintf(spec, sizeof(spec), "%s/64", ll);
        if (run_ifconfig_inet6(primary, spec) != 0) {
            log_msg("warning: could not assign %s to %s", spec, primary);
        } else {
            log_msg("assigned %s to %s", spec, primary);
        }
        usleep(20000);
    }

    int ndrv = socket(AF_NDRV, SOCK_RAW, 0);
    if (ndrv < 0 || bind_ndrv(ndrv, peer) < 0) {
        log_msg("NDRV socket setup failed: %s", strerror(errno));
        if (ndrv >= 0) close(ndrv);
        destroy_feth(g_mgmt, primary);
        destroy_feth(g_mgmt, peer);
        return -1;
    }
    int bpf = open_bpf();
    if (bpf < 0 || configure_bpf(bpf, peer) < 0) {
        log_msg("BPF setup failed: %s", strerror(errno));
        if (bpf >= 0) close(bpf);
        close(ndrv);
        destroy_feth(g_mgmt, primary);
        destroy_feth(g_mgmt, peer);
        return -1;
    }
    set_nonblocking(bpf);

    g_ndrv = ndrv;
    g_bpf = bpf;
    g_feth_ready = 1;
    log_msg("created %s (peer %s) with MAC %s; bpf=%d attached to %s",
            g_feth, g_peer, mac_str, bpf, peer);
    write_status();
    configure_remoted(g_feth);
    start_mdns();
    return 0;
}

static void destroy_bridge(void) {
    if (g_mdns_fd >= 0) { close(g_mdns_fd); g_mdns_fd = -1; }
    g_device_v6_set = 0;
    if (g_tcp >= 0) { close(g_tcp); g_tcp = -1; }
    if (g_ndrv >= 0) { close(g_ndrv); g_ndrv = -1; }
    if (g_bpf >= 0) { close(g_bpf); g_bpf = -1; }
    if (g_feth_ready) {
        if (g_peer[0]) destroy_feth(g_mgmt, g_peer);
        if (g_feth[0]) destroy_feth(g_mgmt, g_feth);
        g_feth_ready = 0;
        g_feth[0] = g_peer[0] = '\0';
    }
    if (g_mgmt >= 0) { close(g_mgmt); g_mgmt = -1; }
}

static int send_all(int fd, const void *buf, size_t len) {
    const unsigned char *p = buf;
    while (len > 0) {
        ssize_t n = send(fd, p, len, 0);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

static int send_frame(int fd, const unsigned char *frame, size_t len) {
    unsigned char hdr[4];
    hdr[0] = (unsigned char)((len >> 24) & 0xff);
    hdr[1] = (unsigned char)((len >> 16) & 0xff);
    hdr[2] = (unsigned char)((len >> 8) & 0xff);
    hdr[3] = (unsigned char)(len & 0xff);
    if (send_all(fd, hdr, 4) < 0) return -1;
    return send_all(fd, frame, len);
}

static int read_line(int fd, char *out, size_t outsz, int timeout_ms) {
    size_t used = 0;
    while (used + 1 < outsz) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, timeout_ms);
        if (pr <= 0) {
            if (pr < 0 && errno == EINTR) continue;
            return -1;
        }
        char c;
        ssize_t n = recv(fd, &c, 1, 0);
        if (n <= 0) return -1;
        if (c == '\n') {
            out[used] = '\0';
            return (int)used;
        }
        if (c != '\r') out[used++] = c;
    }
    return -1;
}

static int verify_token(const char *token, const char *expected_hex) {
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(token, (CC_LONG)strlen(token), digest);
    char hex[CC_SHA256_DIGEST_LENGTH * 2 + 1];
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
        snprintf(hex + i * 2, 3, "%02x", digest[i]);
    }
    if (strlen(expected_hex) != CC_SHA256_DIGEST_LENGTH * 2) return 0;
    unsigned char diff = 0;
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH * 2; i++) {
        char a = hex[i];
        char b = expected_hex[i];
        if (a >= 'A' && a <= 'F') a = (char)(a - 'A' + 'a');
        if (b >= 'A' && b <= 'F') b = (char)(b - 'A' + 'a');
        diff |= (unsigned char)(a ^ b);
    }
    return diff == 0;
}

static void sanitize_field(char *dst, size_t dstsz, const char *src) {
    size_t j = 0;
    for (size_t i = 0; src[i] && j + 1 < dstsz; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c < 0x20 || c == '"' || c == '\\') continue;
        dst[j++] = (char)c;
    }
    dst[j] = '\0';
}

static int base64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static unsigned char *decode_base64(const char *in, size_t *outlen) {
    size_t inlen = strlen(in);
    unsigned char *out = malloc(inlen / 4 * 3 + 4);
    if (!out) return NULL;
    size_t o = 0;
    uint32_t val = 0;
    int valb = -8;
    for (size_t i = 0; i < inlen; i++) {
        unsigned char c = (unsigned char)in[i];
        if (c == '=') break;
        int d = base64_val(c);
        if (d < 0) continue;
        val = (val << 6) | d;
        valb += 6;
        if (valb >= 0) {
            out[o++] = (unsigned char)((val >> valb) & 0xff);
            valb -= 8;
        }
    }
    *outlen = o;
    return out;
}

static void write_pair_record(const char *udid, const unsigned char *data, size_t len) {
    if (!udid || !*udid || !data || len < 128 || len > 65536) return;
    for (const char *p = udid; *p; p++) {
        if (!isalnum((unsigned char)*p) && *p != '-' && *p != '_') return;
    }
    char path[512];
    char tmp[544];
    snprintf(path, sizeof(path), "/private/var/db/lockdown/%s.plist", udid);
    snprintf(tmp, sizeof(tmp), "%s.tmp.%d", path, (int)getpid());
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) {
        log_msg("warning: cannot write %s: %s", tmp, strerror(errno));
        return;
    }
    const unsigned char *p = data;
    size_t left = len;
    while (left > 0) {
        ssize_t n = write(fd, p, left);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            close(fd);
            unlink(tmp);
            log_msg("warning: writing %s failed: %s", tmp, strerror(errno));
            return;
        }
        p += n;
        left -= (size_t)n;
    }
    close(fd);
    chmod(tmp, 0644);
    struct passwd *pw = getpwnam("_usbmuxd");
    struct group *gr = getgrnam("_usbmuxd");
    if (pw && gr) chown(tmp, pw->pw_uid, gr->gr_gid);
    if (rename(tmp, path) != 0) {
        log_msg("warning: cannot replace %s: %s", path, strerror(errno));
        unlink(tmp);
        return;
    }
    log_msg("installed lockdown pairing record for %s (%zu bytes)", udid, len);
}

static int handle_client(int fd) {
    char line[1024];
    char tok[256] = "";
    int ver = 0;
    if (read_line(fd, line, sizeof(line), 5000) < 0) return -1;
    if (sscanf(line, "IOSCI-PHONE %d %255s", &ver, tok) != 2 || ver != 1) {
        log_msg("rejecting malformed auth line");
        return -1;
    }
    if (!verify_token(tok, g_expected_hash)) {
        log_msg("rejecting client with bad session token");
        return -1;
    }
    if (send_all(fd, "OK\n", 3) < 0) return -1;

    if (read_line(fd, line, sizeof(line), 5000) < 0) return -1;
    char mac[64] = "", udid[128] = "", name[256] = "", model[128] = "", v6str[INET6_ADDRSTRLEN] = "";
    char *save = NULL;
    char *p0 = strtok_r(line, "\t", &save);
    char *p1 = strtok_r(NULL, "\t", &save);
    char *p2 = strtok_r(NULL, "\t", &save);
    char *p3 = strtok_r(NULL, "\t", &save);
    char *p4 = strtok_r(NULL, "\t", &save);
    char *p5 = strtok_r(NULL, "\t", &save);
    if (!p0 || !p1 || !p2 || !p3 || strcmp(p0, "hello") != 0) {
        log_msg("rejecting malformed hello line");
        return -1;
    }
    strncpy(mac, p1, sizeof(mac) - 1);
    strncpy(udid, p2, sizeof(udid) - 1);
    strncpy(name, p3, sizeof(name) - 1);
    strncpy(model, p4 ? p4 : "iPhone", sizeof(model) - 1);
    if (p5) strncpy(v6str, p5, sizeof(v6str) - 1);
    sanitize_field(g_udid, sizeof(g_udid), udid);
    sanitize_field(g_name, sizeof(g_name), name);
    sanitize_field(g_model, sizeof(g_model), model);
    char *pairline = malloc(131072);
    if (!pairline) return -1;
    if (read_line(fd, pairline, 131072, 5000) < 0) {
        free(pairline);
        return -1;
    }
    if (strncmp(pairline, "pair\t", 5) == 0 && pairline[5]) {
        size_t rawlen = 0;
        unsigned char *raw = decode_base64(pairline + 5, &rawlen);
        if (raw) {
            write_pair_record(g_udid, raw, rawlen);
            free(raw);
        }
    }
    free(pairline);
    unsigned char announced_v6[16];
    int announced_v6_ok = 0;
    if (v6str[0] && inet_pton(AF_INET6, v6str, announced_v6) == 1 &&
        announced_v6[0] == 0xfe && (announced_v6[1] & 0xc0) == 0x80 &&
        (announced_v6[2] || announced_v6[3] || announced_v6[4] || announced_v6[5] ||
         announced_v6[6] || announced_v6[7] || announced_v6[8] || announced_v6[9] ||
         announced_v6[10] || announced_v6[11] || announced_v6[12] || announced_v6[13] ||
         announced_v6[14] || announced_v6[15])) {
        announced_v6_ok = 1;
    }
    if (create_bridge(mac) < 0) return -1;
    if (announced_v6_ok) {
        memcpy(g_device_v6, announced_v6, sizeof(g_device_v6));
        g_device_v6_set = 1;
        log_msg("using device link-local IPv6 %s", v6str);
    }
    struct sockaddr_in peer;
    socklen_t peerlen = sizeof(peer);
    if (getpeername(fd, (struct sockaddr *)&peer, &peerlen) == 0) {
        inet_ntop(AF_INET, &peer.sin_addr, g_client, sizeof(g_client));
    }
    if (send_all(fd, "READY\n", 6) < 0) return -1;
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    set_nonblocking(fd);
    g_tcp = fd;
    g_connected = 1;
    log_msg("relay connected from %s for %s (%s)", g_client, g_name, g_udid);
    write_status();
    return 0;
}

static void relay_loop(void) {
    unsigned char bbuf[131072];
    unsigned char *inbuf = malloc(65536);
    if (!inbuf) return;
    size_t inlen = 0;
    time_t last_status = 0;
    int bpf_ok_logged = 0;
    int bpf_err_logged = 0;
    log_msg("relay loop started bpf=%d tcp=%d", g_bpf, g_tcp);

    while (!stop_requested && g_tcp >= 0) {
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(g_bpf, &rfds);
        FD_SET(g_tcp, &rfds);
        int maxfd = g_bpf > g_tcp ? g_bpf : g_tcp;
        struct timeval wait_tv;
        wait_tv.tv_sec = 0;
        wait_tv.tv_usec = 200000;
        int pr = select(maxfd + 1, &rfds, NULL, NULL, &wait_tv);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }

        if (FD_ISSET(g_bpf, &rfds)) {
            for (;;) {
                errno = 0;
                ssize_t n = read(g_bpf, bbuf, sizeof(bbuf));
                if (n < 0) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    if (!bpf_err_logged) {
                        bpf_err_logged = 1;
                        log_msg("BPF read failed: %s (errno=%d)", strerror(errno), errno);
                    }
                    break;
                }
                if (n == 0) break;
                if (!bpf_ok_logged) {
                    bpf_ok_logged = 1;
                    log_msg("BPF read returned %zd bytes", n);
                }
                size_t off = 0;
                while (off + 18 <= (size_t)n) {
                    struct bpf_hdr *bh = (struct bpf_hdr *)(bbuf + off);
                    size_t hdrlen = bh->bh_hdrlen;
                    size_t caplen = bh->bh_caplen;
                    /* sizeof(struct bpf_hdr) is 20 on LP64, but the kernel
                     * fills an 18-byte header (timeval32 + two u32 + u16). */
                    if (hdrlen < 18 || off + hdrlen + caplen > (size_t)n) break;
                    const unsigned char *frame = bbuf + off + hdrlen;
                    if (caplen >= 14 && caplen <= MAX_FRAME) {
                        if (send_frame(g_tcp, frame, caplen) < 0) {
                            log_msg("relay send failed; disconnecting");
                            goto disconnected;
                        }
                        g_tx_frames++;
                    }
                    size_t step = BPF_WORDALIGN(hdrlen + caplen);
                    if (step == 0) break;
                    off += step;
                }
                if ((size_t)n < sizeof(bbuf)) break;
            }
        }

        if (FD_ISSET(g_tcp, &rfds)) {
            for (;;) {
                ssize_t n = recv(g_tcp, inbuf + inlen, 65536 - inlen, 0);
                if (n < 0) {
                    if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                    log_msg("relay recv failed: %s", strerror(errno));
                    goto disconnected;
                }
                if (n == 0) {
                    log_msg("relay closed");
                    goto disconnected;
                }
                inlen += (size_t)n;
                while (inlen >= 4) {
                    uint32_t flen = ((uint32_t)inbuf[0] << 24) |
                                    ((uint32_t)inbuf[1] << 16) |
                                    ((uint32_t)inbuf[2] << 8) |
                                    (uint32_t)inbuf[3];
                    if (flen < 14 || flen > MAX_FRAME) {
                        log_msg("invalid frame length %u", flen);
                        goto disconnected;
                    }
                    if (inlen < 4 + flen) break;
                    const unsigned char *frame = inbuf + 4;
                    if (flen >= 54 && frame[12] == 0x86 && frame[13] == 0xdd &&
                        (frame[14] >> 4) == 6) {
                        const unsigned char *src = frame + 14 + 8;
                        int nonzero = 0;
                        for (int i = 2; i < 16; i++) nonzero |= src[i];
                        if (src[0] == 0xfe && (src[1] & 0xc0) == 0x80 && nonzero &&
                            (!g_device_v6_set ||
                             memcmp(g_device_v6, src, sizeof(g_device_v6)) != 0)) {
                            memcpy(g_device_v6, src, sizeof(g_device_v6));
                            g_device_v6_set = 1;
                            char v6s[INET6_ADDRSTRLEN];
                            if (inet_ntop(AF_INET6, g_device_v6, v6s, sizeof(v6s))) {
                                log_msg("learned device link-local IPv6 %s", v6s);
                            }
                            send_mdns_advert();
                        }
                    }
                    ssize_t wr = write(g_ndrv, frame, flen);
                    if (wr < 0) {
                        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                        log_msg("NDRV write failed: %s", strerror(errno));
                        goto disconnected;
                    }
                    if ((size_t)wr != flen) {
                        log_msg("short NDRV write %zd/%u", wr, flen);
                        goto disconnected;
                    }
                    g_rx_frames++;
                    size_t consumed = 4 + flen;
                    memmove(inbuf, inbuf + consumed, inlen - consumed);
                    inlen -= consumed;
                }
                if (inlen >= 65536) {
                    log_msg("relay input buffer overflow");
                    goto disconnected;
                }
            }
        }
        double nowm = now_ms();
        if (g_device_v6_set && g_mdns_fd >= 0 && nowm - g_last_mdns_advert >= 500.0) {
            g_last_mdns_advert = nowm;
            send_mdns_advert();
        }
        time_t now = time(NULL);
        if (now != last_status) {
            last_status = now;
            write_status();
        }
    }

disconnected:
    free(inbuf);
    if (g_tcp >= 0) {
        close(g_tcp);
        g_tcp = -1;
    }
    g_connected = 0;
    g_device_v6_set = 0;
    write_status();
    log_msg("relay disconnected");
}

static int open_listener(const char *host, int port) {
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    hints.ai_flags = AI_PASSIVE;
    char portstr[16];
    snprintf(portstr, sizeof(portstr), "%d", port);
    int rc = getaddrinfo(host, portstr, &hints, &res);
    if (rc != 0) {
        log_msg("cannot resolve %s: %s", host, gai_strerror(rc));
        return -1;
    }
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) {
        freeaddrinfo(res);
        return -1;
    }
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    if (bind(fd, res->ai_addr, res->ai_addrlen) < 0) {
        log_msg("bind %s:%d failed: %s", host, port, strerror(errno));
        close(fd);
        freeaddrinfo(res);
        return -1;
    }
    freeaddrinfo(res);
    if (listen(fd, 4) < 0) {
        log_msg("listen failed: %s", strerror(errno));
        close(fd);
        return -1;
    }
    return fd;
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "usage: %s <listen-ip> <port> <token-sha256> [status-file] [remoted-hook]\n", argv[0]);
        return 2;
    }
    g_listen_ip = argv[1];
    g_listen_port = atoi(argv[2]);
    g_expected_hash = argv[3];
    if (argc >= 5) g_status_path = argv[4];
    if (argc >= 6 && argv[5] && argv[5][0]) g_hook_path = argv[5];

    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);

    g_listen = open_listener(g_listen_ip, g_listen_port);
    if (g_listen < 0) return 1;
    set_nonblocking(g_listen);
    log_msg("listening on %s:%d", g_listen_ip, g_listen_port);
    write_status();

    while (!stop_requested) {
        struct pollfd pfd = { .fd = g_listen, .events = POLLIN };
        int pr = poll(&pfd, 1, 500);
        if (pr <= 0) continue;
        int cfd = accept(g_listen, NULL, NULL);
        if (cfd < 0) {
            if (errno != EINTR && errno != EAGAIN) log_msg("accept failed: %s", strerror(errno));
            continue;
        }
        if (handle_client(cfd) < 0) {
            close(cfd);
            continue;
        }
        relay_loop();
    }

    if (g_listen >= 0) close(g_listen);
    destroy_bridge();
    g_connected = 0;
    write_status();
    log_msg("stopped");
    return 0;
}
