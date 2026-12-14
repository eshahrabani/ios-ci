/*
 * phone-bridge-remoted-hook: arm64e/x86_64 interposer for macOS remoted.
 *
 * remoted only enables its Bonjour peer backend (the _remoted_bp._tcp endpoint
 * that can carry a RemoteXPC device discovered over our feth bridge) on
 * internal-content builds.  Reporting internal content here lets the stock
 * daemon run that backend; the bridge only advertises the phone's own RSD
 * endpoint on the private feth link, so no unauthenticated network exposure is
 * added.
 *
 * A Bonjour peer is normally reported as RSD device type 7, which CoreDevice's
 * MobileDevice bridge does not treat like an attached iPhone.  Report it as the
 * NCM host device type (8) instead: CoreDevice's pairing path then accepts it
 * for lockdown pairing validation and interaction-free bootstrap, while
 * CoreDevice also keeps type 8 in its default supported-type set.
 *
 * Build with: xcrun clang -arch arm64e -dynamiclib -lobjc \
 *               -o phone-remoted-hook.dylib phone-bridge-remoted-hook.c
 *             codesign -s - -f phone-remoted-hook.dylib
 * (replace arm64e with x86_64 on an Intel runner).
 */

#include <objc/runtime.h>

extern int os_variant_has_internal_content(const char *component);

static int phone_bridge_internal_content(const char *component) {
    (void)component;
    return 1;
}

__attribute__((used)) static struct {
    const void *replacement;
    const void *replacee;
} phone_bridge_interpose __attribute__((section("__DATA,__interpose"))) = {
    (const void *)&phone_bridge_internal_content,
    (const void *)&os_variant_has_internal_content,
};

static unsigned int phone_bridge_bonjour_peer_type(id self, SEL _cmd) {
    (void)self;
    (void)_cmd;
    return 8;
}

__attribute__((constructor)) static void phone_bridge_install_type_override(void) {
    Class cls = objc_getClass("RSDRemoteBonjourPeerDevice");
    if (!cls) return;
    Method method = class_getInstanceMethod(cls, sel_registerName("type"));
    if (method) method_setImplementation(method, (IMP)phone_bridge_bonjour_peer_type);
}
