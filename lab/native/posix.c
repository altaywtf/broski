
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <pty.h>
#include <sys/mount.h>
#else
#include <util.h>
#endif

#define OK(op) do { if ((op) < 0) { perror(#op); exit(1); } } while (0)
#define STR(name) const char *name, size_t name##_len
#define COPY(name) char name##_z[PATH_MAX]; copy(name##_z, name, name##_len)

static void copy(char *out, const char *s, size_t n) {
    if (n >= PATH_MAX || (n && memchr(s, 0, n))) abort();
    if (n) memcpy(out, s, n);
    out[n] = 0;
}

struct process { pid_t pid; int in, out, err, duplicate, master; };
static struct process children[64];
static void stop_children(void) {
    for (int i = 1; i < 64; i++)
        if (children[i].pid > 0) kill(children[i].pid, SIGKILL);
}
static void expired(int sig) {
    stop_children();
    _exit(128 + sig);
}

uint64_t lab_cpu_us(void) {
    struct rusage self, children;
    OK(getrusage(RUSAGE_SELF, &self));
    OK(getrusage(RUSAGE_CHILDREN, &children));
    return (self.ru_utime.tv_sec + self.ru_stime.tv_sec +
            children.ru_utime.tv_sec + children.ru_stime.tv_sec) * 1000000ULL +
           self.ru_utime.tv_usec + self.ru_stime.tv_usec +
           children.ru_utime.tv_usec + children.ru_stime.tv_usec;
}

void lab_timer(uint64_t ms) {
    struct itimerval it = {.it_value = {ms / 1000, (ms % 1000) * 1000}};
    signal(SIGALRM, expired);
    OK(setitimer(ITIMER_REAL, &it, NULL));
}

uint64_t lab_civil(uint64_t t, STR(zone)) {
    COPY(zone);
    char *prior = getenv("TZ") ? strdup(getenv("TZ")) : NULL;
    OK(setenv("TZ", zone_z, 1));
    tzset();
    time_t stamp = t;
    struct tm local;
    if (!localtime_r(&stamp, &local)) abort();
    if (prior) { OK(setenv("TZ", prior, 1)); free(prior); }
    else OK(unsetenv("TZ"));
    tzset();
    return stamp + local.tm_gmtoff;
}

void lab_chmod(STR(path), int mode) { COPY(path); OK(chmod(path_z, mode)); }
void lab_chown(STR(path), int uid) { COPY(path); OK(chown(path_z, uid, uid)); }
void lab_quit(int code) { _exit(code); }

enum { SOCKET_OUT=1, DUP_OUT=2, EMPTY_ENV=4, TTY=8, NOBODY=16, CAPTURE_ERR=32, FULL_OUT=64, FIXTURE_PATH=128 };
uint64_t lab_fill(int app, STR(data), int retain);

int lab_spawn(STR(root), STR(program), STR(a), STR(b), int flags) {
    static int initialized;
    if (!initialized) {
        atexit(stop_children);
        signal(SIGPIPE, SIG_IGN);
        initialized = 1;
    }
    int i = 1;
    while (i < 64 && children[i].pid) i++;
    if (i == 64) abort();
    COPY(root); COPY(program); COPY(a); COPY(b);
    char exe[PATH_MAX], home[PATH_MAX+5];
    if (!realpath(program_z, exe)) { perror(program_z); exit(1); }
    snprintf(home, sizeof home, "HOME=%s", root_z);
    char path[PATH_MAX+5];
    snprintf(path, sizeof path, "PATH=%s", root_z);
    char *env[] = {flags & FIXTURE_PATH ? path : (flags & EMPTY_ENV ? NULL : home),
                   (flags & FIXTURE_PATH && !(flags & EMPTY_ENV)) ? home : NULL, NULL};
    char *args[] = {exe, a_len ? a_z : NULL, b_len ? b_z : NULL, NULL};
    int in[2], out[2], err[2] = {-1,-1};
    if (flags & TTY) OK(openpty(&in[1], &in[0], NULL, NULL, NULL));
    else OK(pipe(in));
    if (flags & SOCKET_OUT) {
        int size = 4096;
        OK(socketpair(AF_UNIX, SOCK_STREAM, 0, out));
        OK(setsockopt(out[1], SOL_SOCKET, SO_SNDBUF, &size, sizeof size));
    } else OK(pipe(out));
    if (flags & CAPTURE_ERR) OK(pipe(err));
    if (flags & FULL_OUT) {
        children[i].duplicate = out[1];
        char block[4096];
        memset(block, 'x', sizeof block);
        lab_fill(i, block, sizeof block, 1);
    }
    pid_t pid = fork();
    OK(pid);
    if (!pid) {
        if (dup2(in[0], 0) < 0 || dup2(out[1], 1) < 0 ||
            (err[1] >= 0 && dup2(err[1], 2) < 0)) _exit(126);
#ifdef __linux__
        closefrom(3);
#else
        for (int fd = getdtablesize() - 1; fd > 2; fd--) close(fd);
#endif
        if ((flags & NOBODY) && (setgroups(0, NULL) || setgid(65534) || setuid(65534))) _exit(126);
        if (chdir(root_z)) _exit(126);
        signal(SIGPIPE, SIG_DFL);
        execve(exe, args, env);
        _exit(127);
    }
    close(in[0]);
    if (err[1] >= 0) close(err[1]);
    if (!(flags & DUP_OUT)) close(out[1]);
    children[i] = (struct process){pid, flags & TTY ? -1 : in[1], out[0], err[0],
                                  flags & DUP_OUT ? out[1] : -1, flags & TTY ? in[1] : -1};
    return i;
}

int lab_input(int app) {
    if (!app) return 1;
    return children[app].master >= 0 ? children[app].master : children[app].in;
}
int lab_pid(int app) { return children[app].pid; }
void lab_shutdown_write(int fd) { OK(shutdown(fd, SHUT_WR)); }
void lab_proof(int fd, STR(path)) {
    COPY(path);
    int marker = open(path_z, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    OK(marker);
    char byte = '!';
    struct iovec data = { &byte, 1 };
    union { struct cmsghdr align; char bytes[CMSG_SPACE(sizeof(int))]; } control = {0};
    struct msghdr msg = { .msg_iov = &data, .msg_iovlen = 1,
                          .msg_control = control.bytes, .msg_controllen = sizeof control.bytes };
    struct cmsghdr *header = CMSG_FIRSTHDR(&msg);
    header->cmsg_level = SOL_SOCKET;
    header->cmsg_type = SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof marker);
    memcpy(CMSG_DATA(header), &marker, sizeof marker);
    if (sendmsg(fd, &msg, 0) != 1) { perror("send terminal marker"); exit(1); }
    OK(close(marker));
}
int lab_output(int app) { return app ? children[app].out : 0; }
void lab_close(int fd) { OK(close(fd)); }
void lab_close_input(int app) {
    if (children[app].in >= 0) lab_close(children[app].in);
    children[app].in = -1;
}

int lab_running(int app) {
    siginfo_t info = {0};
    OK(waitid(P_PID, children[app].pid, &info, WEXITED | WNOWAIT | WNOHANG));
    return !info.si_pid;
}

void lab_pause(int app, int stop) {
    int status;
    pid_t pid = children[app].pid;
    OK(kill(pid, stop ? SIGSTOP : SIGCONT));
    if (stop) {
        OK(waitpid(pid, &status, WUNTRACED));
        if (!WIFSTOPPED(status)) abort();
    }
}

int lab_wait(int app, int terminate) {
    int status;
    pid_t pid = children[app].pid;
    if (pid <= 0) abort();
    if (terminate) OK(kill(pid, SIGKILL));
    OK(waitpid(pid, &status, 0));
    children[app].pid = -1;
    return WIFSIGNALED(status) ? -WTERMSIG(status) : WEXITSTATUS(status);
}

int lab_error(int app) { return children[app].err; }
void lab_release(int app) {
    struct process p = children[app];
    int fds[] = {p.in,p.out,p.err,p.duplicate,p.master};
    for (int i = 0; i < 5; i++) if (fds[i] >= 0) lab_close(fds[i]);
    children[app].pid = 0;
}

int lab_blocking(int app) {
    int flags = fcntl(children[app].duplicate, F_GETFL);
    OK(flags);
    return !(flags & O_NONBLOCK);
}

uint64_t lab_fill(int app, STR(data), int retain) {
    int fd = children[app].duplicate;
    int flags = fcntl(fd, F_GETFL);
    OK(flags);
    OK(fcntl(fd, F_SETFL, flags | O_NONBLOCK));
    uint64_t total = 0;
    size_t sizes[] = {data_len, 1};
    for (int i = 0; i < 2; i++) {
        ssize_t n;
        while ((n = write(fd, data, sizes[i])) > 0) total += n;
        if (errno != EAGAIN) abort();
    }
    OK(fcntl(fd, F_SETFL, flags));
    if (!retain) { lab_close(fd); children[app].duplicate = -1; }
    return total;
}

int lab_ready(int fd, int other, int ms) {
    struct pollfd fds[] = {{fd, POLLIN, 0}, {other, POLLIN, 0}};
    int n = poll(fds, 2, ms);
    OK(n);
    return n > 0;
}

int64_t lab_send(int fd, STR(data)) {
    size_t pos = 0;
    while (pos < data_len) {
        ssize_t n = write(fd, data + pos, data_len - pos);
        if (n < 0 && (errno == EPIPE || errno == ECONNRESET)) return -1;
        OK(n);
        pos += n;
    }
    return pos;
}

// Blood's bounded task pool caps a dispatch at 64 simultaneous workers.
struct writers {
    pthread_mutex_t mutex;
    pthread_cond_t gate;
    size_t pending;
    int fd;
    const char *bytes;
    size_t len;
    int64_t *counts;
};
static void *write_once(void *arg) {
    struct writers *w = arg;
    pthread_mutex_lock(&w->mutex);
    size_t i = --w->pending;
    if (!i) pthread_cond_broadcast(&w->gate);
    while (w->pending) pthread_cond_wait(&w->gate, &w->mutex);
    pthread_mutex_unlock(&w->mutex);
    w->counts[i] = write(w->fd, w->bytes, w->len);
    return NULL;
}
void lab_parallel_write(int fd, STR(data), int64_t *counts, size_t n) {
    struct writers w = {PTHREAD_MUTEX_INITIALIZER, PTHREAD_COND_INITIALIZER, n, fd, data, data_len, counts};
    pthread_t *threads = calloc(n, sizeof *threads);
    if (!threads) abort();
    for (size_t i = 0; i < n; i++)
        if (pthread_create(&threads[i], NULL, write_once, &w)) exit(1);
    for (size_t i = 0; i < n; i++) if (pthread_join(threads[i], NULL)) exit(1);
    free(threads);
    pthread_cond_destroy(&w.gate);
    pthread_mutex_destroy(&w.mutex);
}

static int peer_fd = -1;

uint64_t lab_read(int fd, char *out, size_t size, int line) {
    size_t pos = 0;
    while (pos < size) {
        ssize_t n = read(fd, out + pos, line ? 1 : size);
        if (n < 0 && errno == ECONNRESET && fd == peer_fd && !pos) break;
        OK(n);
        if (!n) break;
        pos += n;
        if (!line || out[pos-1] == '\n') break;
    }
    return pos;
}

int lab_unix(STR(path), int server) {
    struct sockaddr_un addr = {.sun_family = AF_UNIX};
    if (path_len >= sizeof addr.sun_path) abort();
    copy(addr.sun_path, path, path_len);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    OK(fd);
    if (server) {
        OK(bind(fd, (struct sockaddr *)&addr, sizeof addr));
        OK(listen(fd, SOMAXCONN));
    } else OK(connect(fd, (struct sockaddr *)&addr, sizeof addr));
    return fd;
}
int lab_port(int fd) {
    struct sockaddr_in addr;
    socklen_t size = sizeof addr;
    OK(getsockname(fd, (struct sockaddr *)&addr, &size));
    return ntohs(addr.sin_port);
}
int lab_accept(int fd, int allow_reset) {
    int c = accept(fd, NULL, NULL);
    OK(c);
    if (allow_reset) {
        signal(SIGPIPE, SIG_IGN);
        peer_fd = c;
    }
    return c;
}
int lab_lock(STR(path)) {
    COPY(path);
    int fd = open(path_z, O_RDONLY);
    OK(fd);
    OK(flock(fd, LOCK_EX));
    return fd;
}
int lab_namespace_root(void) {
#ifdef __linux__
    return getpid() == 1 && geteuid() == 0;
#else
    return 0;
#endif
}
void lab_tmpfs(STR(path), int attach) {
#ifdef __linux__
    COPY(path);
    if (attach) OK(mount("tmpfs", path_z, "tmpfs", MS_NOSUID | MS_NODEV, "mode=755"));
    else OK(umount(path_z));
#else
    abort();
#endif
}
