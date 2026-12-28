#define _POSIX_C_SOURCE 200809L
#define _DARWIN_C_SOURCE
#include <stdint.h>
#include <time.h>
#include <unistd.h>

int lab_ready(int fd, int other, int ms);

static unsigned char seconds = 10;

int32_t lab_poll_seconds(void) { return seconds; }

// Blood sends the new time once TCP connects, before accepting TLS.
// Only the transport reads this clock; libcurl and OpenSSL keep real time.
static int poll_clock(clockid_t id, struct timespec *ts) {
    (void)id;
    if (lab_ready(STDIN_FILENO, -1, 0) && read(STDIN_FILENO, &seconds, 1) != 1) return -1;
    *ts = (struct timespec){.tv_sec = seconds};
    return 0;
}

#define clock_gettime poll_clock
#include "../../native/poll.c"
#undef clock_gettime
