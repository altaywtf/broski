#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/times.h>
#include <sys/wait.h>
#include <unistd.h>

int32_t pair_pidfd(int32_t pid) { return syscall(SYS_pidfd_open, pid, 0); }

int32_t pair_pending(int32_t fd) {
    int bytes;
    return ioctl(fd, FIONREAD, &bytes) == 0 ? bytes : -1;
}

int32_t pair_output(int32_t pid) {
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/fd/1", pid);
    return open(path, O_WRONLY | O_NONBLOCK | O_CLOEXEC);
}

int32_t pair_stopped(int32_t pid) {
    int status;
    return waitpid(pid, &status, WUNTRACED) == pid && WIFSTOPPED(status);
}

int32_t pair_pipe(const char *name, size_t n, int32_t size) {
    if (!n || name[n-1]) return -1;
    int fd = open(name, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    int result = fcntl(fd, F_SETPIPE_SZ, size);
    close(fd);
    return result;
}

int64_t pair_cpu(void) {
    struct rusage u;
    if (getrusage(RUSAGE_CHILDREN, &u)) return -1;
    return (u.ru_utime.tv_sec + u.ru_stime.tv_sec)*1000000 + u.ru_utime.tv_usec + u.ru_stime.tv_usec;
}

int64_t pair_ticks(void) {
    struct tms t;
    if (times(&t) == -1) return -1;
    return t.tms_cutime + t.tms_cstime;
}

int64_t pair_hz(void) { return sysconf(_SC_CLK_TCK); }

int64_t pair_rss(int32_t *pids, size_t cap, int64_t *sizes, size_t max) {
    DIR *dir = opendir("/proc");
    if (!dir) return -1;
    size_t i = 0;
    for (;;) {
        errno = 0;
        struct dirent *e = readdir(dir);
        if (!e) {
            if (errno) { closedir(dir); return -1; }
            break;
        }
        char *end;
        long pid = strtol(e->d_name, &end, 10);
        if (*end || pid <= 0) continue;
        char path[64];
        snprintf(path, sizeof(path), "/proc/%ld/statm", pid);
        FILE *f = fopen(path, "re");
        if (!f && (errno == ENOENT || errno == ESRCH)) continue;
        if (!f || i == cap || i == max) { closedir(dir); return -1; }
        long pages;
        int ok = fscanf(f, "%*d %ld", &pages);
        int saved = errno;
        fclose(f);
        if (ok != 1 && (saved == ENOENT || saved == ESRCH)) continue;
        if (ok != 1) { closedir(dir); return -1; }
        pids[i] = pid;
        sizes[i++] = pages * sysconf(_SC_PAGESIZE);
    }
    closedir(dir);
    return i;
}

extern int64_t pair_sample(void);
static _Atomic uint64_t fixtures;
uint64_t pair_fixtures(void) { return atomic_load(&fixtures); }
void pair_set_fixtures(uint64_t value) { atomic_store(&fixtures, value); }

static pthread_t thread;
static atomic_int stop;
static int64_t peak;

static void *monitor(void *unused) {
    (void)unused;
    while (!atomic_load(&stop)) {
        int64_t rss = pair_sample();
        if (rss < 0) { peak = -1; break; }
        if (rss > peak) peak = rss;
        usleep(10000);
    }
    return NULL;
}

int32_t pair_start(void) {
    atomic_store(&stop, 0);
    return pthread_create(&thread, NULL, monitor, NULL);
}

int64_t pair_finish(void) {
    atomic_store(&stop, 1);
    return pthread_join(thread, NULL) ? -1 : peak;
}

int64_t pair_stat(const char *path, size_t n, int32_t field) {
    struct stat st;
    if (!n || path[n-1] || stat(path, &st)) return -1;
    if (field == 0) return st.st_ino;
    if (field == 1) return st.st_mode;
    if (field == 2) return st.st_size;
    return st.st_dev;
}

int32_t pair_link(const char *path, size_t n, char *out, size_t cap) {
    if (!n || path[n-1]) return -1;
    int size = readlink(path, out, cap);
    return size < 0 && errno == ENOENT ? -2 : size;
}
