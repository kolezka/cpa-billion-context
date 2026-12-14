// Loads the packaged library and prints its plugin.register response.
#ifdef _WIN32
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct {
	void *ptr;
	size_t len;
} cliproxy_buffer;

typedef int (*cliproxy_host_call_fn)(void *, const char *, const uint8_t *, size_t, cliproxy_buffer *);
typedef void (*cliproxy_host_free_fn)(void *, size_t);

typedef struct {
	uint32_t abi_version;
	void *host_ctx;
	cliproxy_host_call_fn call;
	cliproxy_host_free_fn free_buffer;
} cliproxy_host_api;

typedef int (*cliproxy_plugin_call_fn)(char *, uint8_t *, size_t, cliproxy_buffer *);
typedef void (*cliproxy_plugin_free_fn)(void *, size_t);
typedef void (*cliproxy_plugin_shutdown_fn)(void);

typedef struct {
	uint32_t abi_version;
	cliproxy_plugin_call_fn call;
	cliproxy_plugin_free_fn free_buffer;
	cliproxy_plugin_shutdown_fn shutdown;
} cliproxy_plugin_api;

typedef int (*cliproxy_plugin_init_fn)(const cliproxy_host_api *, cliproxy_plugin_api *);

int main(int argc, char **argv) {
	if (argc != 2) {
		fprintf(stderr, "usage: %s <library>\n", argv[0]);
		return 2;
	}
#ifdef _WIN32
	HMODULE lib = LoadLibraryA(argv[1]);
	if (lib == NULL) {
		fprintf(stderr, "LoadLibrary failed: %lu\n", GetLastError());
		return 1;
	}
	cliproxy_plugin_init_fn init = (cliproxy_plugin_init_fn)GetProcAddress(lib, "cliproxy_plugin_init");
	if (init == NULL) {
		fprintf(stderr, "GetProcAddress cliproxy_plugin_init failed: %lu\n", GetLastError());
		return 1;
	}
#else
	void *lib = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
	if (lib == NULL) {
		fprintf(stderr, "dlopen failed: %s\n", dlerror());
		return 1;
	}
	cliproxy_plugin_init_fn init = (cliproxy_plugin_init_fn)dlsym(lib, "cliproxy_plugin_init");
	if (init == NULL) {
		fprintf(stderr, "dlsym cliproxy_plugin_init failed: %s\n", dlerror());
		return 1;
	}
#endif
	// No host callbacks: registration must not need the host.
	cliproxy_host_api host = {1, NULL, NULL, NULL};
	cliproxy_plugin_api plugin;
	memset(&plugin, 0, sizeof(plugin));
	int rc = init(&host, &plugin);
	if (rc != 0 || plugin.abi_version != 1 || plugin.call == NULL || plugin.free_buffer == NULL || plugin.shutdown == NULL) {
		fprintf(stderr, "init failed: rc=%d abi_version=%u\n", rc, plugin.abi_version);
		return 1;
	}
	char method[] = "plugin.register";
	uint8_t request[] = "{}";
	cliproxy_buffer response = {NULL, 0};
	rc = plugin.call(method, request, sizeof(request) - 1, &response);
	if (response.ptr != NULL && response.len > 0) {
		fwrite(response.ptr, 1, response.len, stdout);
		fputc('\n', stdout);
	}
	if (response.ptr != NULL) {
		plugin.free_buffer(response.ptr, response.len);
	}
	if (rc != 0 || response.len == 0) {
		fprintf(stderr, "plugin.register failed: rc=%d len=%zu\n", rc, response.len);
		return 1;
	}
	plugin.shutdown();
	return 0;
}
