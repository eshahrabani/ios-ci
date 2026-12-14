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
 * Build with: xcrun clang -arch arm64e -dynamiclib -o phone-remoted-hook.dylib \
 *               phone-bridge-remoted-hook.c && codesign -s - -f phone-remoted-hook.dylib
 * (replace arm64e with x86_64 on an Intel runner).
 */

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
