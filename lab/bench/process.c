#define _DARWIN_C_SOURCE
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif

int32_t bench_subreaper(void) {
#ifdef __linux__
    return prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
#else
    return -1;
#endif
}

int32_t bench_load(double *out, size_t n) {
    return getloadavg(out, (int)n);
}

int64_t bench_cpu(int32_t children) {
    if (children) {
        struct rusage r;
        if (getrusage(RUSAGE_CHILDREN, &r)) return -1;
        return (r.ru_utime.tv_sec + r.ru_stime.tv_sec) * 1000000000LL
            + (r.ru_utime.tv_usec + r.ru_stime.tv_usec) * 1000LL;
    }
    struct timespec ts;
    if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &ts)) return -1;
    return ts.tv_sec * 1000000000LL + ts.tv_nsec;
}

static volatile sig_atomic_t interrupted, group;
static struct sigaction previous;

static void terminate(int sig) {
    int saved = errno;
    interrupted = sig;
    if (group > 0) kill(-group, SIGKILL);
    errno = saved;
}

int32_t bench_term(void) {
    struct sigaction action = {0};
    action.sa_handler = terminate;
    sigemptyset(&action.sa_mask);
    interrupted = group = 0;
    return sigaction(SIGTERM, &action, &previous);
}

void bench_watch(int32_t pid) {
    group = pid;
    if (interrupted) terminate(SIGTERM);
}

int32_t bench_restore(void) {
    group = 0;
    if (sigaction(SIGTERM, &previous, NULL)) return -1;
    return interrupted;
}

int32_t bench_session(int32_t pid) {
    return getsid(pid) == pid && getpgid(pid) == pid;
}

int32_t bench_gone(int32_t pid) {
    return pid > 0 && kill(-pid, 0) == -1 && errno == ESRCH;
}

int32_t bench_wait(int32_t pid) {
    int status;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return -1;
    }
    return status;
}

int32_t bench_reap(int32_t pid) {
    if (pid <= 0 || (kill(pid, SIGKILL) && errno != ESRCH)) return -1;
    return bench_wait(pid);
}

static int fds[2];

int32_t bench_fork(void) {
    if (pipe(fds)) return -1;
    int pid = fork();
    if (pid < 0) return errno == EPERM || errno == EACCES ? -2 : -1;
    close(fds[pid ? 1 : 0]);
    return pid;
}

int32_t bench_ready(int32_t child) {
    char c;
    if (child) return write(fds[1], "1", 1) == 1;
    return read(fds[0], &c, 1) == 1 && c == '1';
}

int32_t bench_group(void) { return getpgrp(); }
int32_t bench_setsid(void) { return setsid(); }
int32_t bench_signal(int32_t parent) {
    return parent > 1 && getppid() == parent ? kill(parent, SIGTERM) : -1;
}
