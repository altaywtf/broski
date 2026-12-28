#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <curl/curl.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/file.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#include <poll.h>
#include <signal.h>
#endif

int32_t poll_pid(void) { return getpid(); }

int32_t poll_parent(int32_t pid) {
#ifdef __linux__
    struct pollfd control = { .fd = STDIN_FILENO, .events = POLLIN };
    return pid > 0 && !prctl(PR_SET_PDEATHSIG, SIGKILL) && getppid() == pid &&
        poll(&control, 1, 0) == 0;
#else
    (void)pid;
    return 0;
#endif
}

#if LIBCURL_VERSION_NUM < 0x075000
#error libcurl 7.80 or newer required for the pre-request check
#endif

typedef struct {
    int64_t wall, elapsed, awake;
} Stamp;

static int64_t millis(clockid_t clock) {
    struct timespec ts;
    if (clock_gettime(clock, &ts)) return -1;
    return ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static Stamp sample(void) {
#ifdef __APPLE__
    return (Stamp){millis(CLOCK_REALTIME), millis(CLOCK_MONOTONIC_RAW), millis(CLOCK_UPTIME_RAW)};
#else
    return (Stamp){millis(CLOCK_REALTIME), millis(CLOCK_BOOTTIME), millis(CLOCK_MONOTONIC)};
#endif
}

static Stamp previous;

int64_t poll_elapsed(void) { return sample().elapsed; }

static int fresh(void *ctx, char *remote, char *local, int port, int source) {
    (void)ctx; (void)remote; (void)local; (void)port; (void)source;
    Stamp now = sample();
    int64_t wall = now.wall - previous.wall, elapsed = now.elapsed - previous.elapsed;
    int64_t awake = now.awake - previous.awake;
    if (previous.wall < 0 || previous.elapsed < 0 || previous.awake < 0 ||
        wall < 0 || elapsed < 0 || awake < 0 || elapsed > 30000 ||
        wall - elapsed > 10 || elapsed - wall > 10 || elapsed - awake > 10 || awake - elapsed > 10)
        return CURL_PREREQFUNC_ABORT;
    return CURL_PREREQFUNC_OK;
}

// Inspect the loaded library without taking the poller lock or making a request.
int32_t poll_transport_info(char *bytes, size_t cap) {
    if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) return -1;
    const curl_version_info_data *v = curl_version_info(CURLVERSION_FIRST);
    CURL *c = curl_easy_init();
    int n = -1;
    if (c && v && v->version && v->version_num >= 0x075000 && v->ssl_version && v->protocols &&
        curl_easy_setopt(c, CURLOPT_PREREQFUNCTION, fresh) == CURLE_OK) {
        for (const char *const *p = v->protocols; *p; ++p) {
            if (!strcmp(*p, "https")) {
                n = snprintf(bytes, cap, "libcurl %s, %s", v->version, v->ssl_version);
                break;
            }
        }
    }
    if (c) curl_easy_cleanup(c);
    curl_global_cleanup();
    return n > 0 && (size_t)n < cap ? n : -1;
}

int32_t poll_owner(void) {
    int fd = open("broski.poll", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0600);
    return fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) == 0 && curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK;
}

typedef struct {
    unsigned char *bytes;
    size_t used, cap;
    int overflow;
} Response;

static size_t append(char *data, size_t size, size_t count, void *ctx) {
    Response *r = ctx;
    if (!size || count > (r->cap - r->used) / size) {
        r->overflow = 1;
        return 0;
    }
    memcpy(r->bytes + r->used, data, size * count);
    r->used += size * count;
    return size * count;
}

int32_t poll_request(int32_t port, int64_t offset, int32_t limit, unsigned char *bytes, size_t cap) {
    if (port < 1024 || port > 65535) return -1;
    char url[128], form[96] = "";
    snprintf(url, sizeof url, "https://127.0.0.1:%d/botLAB_ONLY/%s", port, offset < 0 ? "getMe" : "getUpdates");
    if (offset > 0) snprintf(form, sizeof form, "offset=%lld&", (long long)offset);
    if (offset >= 0) strcat(form, limit == 1 ? "limit=1&timeout=5" : "limit=100&timeout=5");
    Stamp start = sample();
    if (offset > 0 && fresh(NULL, NULL, NULL, 0, 0)) return -1;
    CURL *c = curl_easy_init();
    if (!c) return -1;
    Response response = {bytes, 0, cap, 0};
    long status = 0;
    int32_t result = -1;
#define SET(name, value) if (curl_easy_setopt(c, CURLOPT_##name, value) != CURLE_OK) goto done
    SET(URL, url);
    SET(POSTFIELDS, form);
    SET(PROXY, "");
    SET(HTTP_VERSION, CURL_HTTP_VERSION_1_1);
    SET(FOLLOWLOCATION, 0L);
    SET(SSL_VERIFYPEER, 1L);
    SET(SSL_VERIFYHOST, 2L);
    SET(CAINFO, "poll-ca.pem");
    SET(CONNECTTIMEOUT_MS, 2000L);
    SET(TIMEOUT_MS, 8000L);
    SET(NOSIGNAL, 1L);
    SET(WRITEFUNCTION, append);
    SET(WRITEDATA, &response);
    if (offset > 0) { SET(PREREQFUNCTION, fresh); }
    if (curl_easy_perform(c) == CURLE_OK && curl_easy_getinfo(c, CURLINFO_RESPONSE_CODE, &status) == CURLE_OK && status == 200)
        result = (int32_t)response.used;
done:
    curl_easy_cleanup(c);
    previous = start;
    return response.overflow ? -2 : result;
}
