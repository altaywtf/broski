#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <net/if.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

int32_t fixture_loopback(void) {
    struct if_nameindex *names = if_nameindex();
    if (!names) return -1;
    int only = names[0].if_index == 1 && !strcmp(names[0].if_name, "lo") && !names[1].if_index;
    if_freenameindex(names);
    if (!only) return -1;
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return -1;
    struct ifreq req = {.ifr_name = "lo", .ifr_flags = IFF_UP};
    int result = ioctl(fd, SIOCSIFFLAGS, &req);
    close(fd);
    return result;
}

struct child { int32_t pid, input, output, error; };

static int unpack(char **out, size_t cap, const char *data, size_t size) {
    size_t i = 0;
    while (size) {
        size_t n = strnlen(data, size);
        if (n == size || i + 1 >= cap) return -1;
        out[i++] = (char *)data;
        data += n + 1;
        size -= n + 1;
    }
    out[i] = NULL;
    return 0;
}

int32_t fixture_spawn(struct child *child, const char *root, size_t len,
                      const char *args, size_t argc, const char *env, size_t envc,
                      int32_t inherit, int32_t limit) {
    char *argv[16], *envp[32];
    if (!len || root[len-1] || unpack(argv, 16, args, argc) || !argv[0] ||
        unpack(envp, 32, env, envc)) return -1;
    int in[2], out[2], err[2];
    if (pipe2(in, O_CLOEXEC) || pipe2(out, O_CLOEXEC) || pipe2(err, O_CLOEXEC)) return -1;
    pid_t pid = fork();
    if (!pid) {
        if (dup2(in[0], 0) < 0 || dup2(out[1], 1) < 0 || dup2(err[1], 2) < 0 ||
            close_range(3, ~0U, 0) || chdir(root)) _exit(126);
        if (inherit && open("fixture", O_CREAT | O_TRUNC | O_WRONLY, 0600) < 0) _exit(126);
        if (chroot(".") || chdir("/ambient") || setgroups(0, NULL) ||
            setgid(65534) || setuid(65534) || prctl(PR_SET_PDEATHSIG, SIGKILL)) _exit(126);
        if (limit && setrlimit(RLIMIT_FSIZE, &(struct rlimit){0, 0})) _exit(126);
        execve(argv[0], argv, envp);
        _exit(127);
    }
    close(in[0]);
    close(out[1]);
    close(err[1]);
    if (pid < 0) return -1;
    *child = (struct child){pid, in[1], out[0], err[0]};
    return 0;
}

int32_t fixture_wait(int32_t pid) {
    int status;
    pid_t result;
    do result = waitpid(pid, &status, WNOHANG); while (result < 0 && errno == EINTR);
    if (result < 0) return -256;
    if (!result) return 256;
    return WIFSIGNALED(status) ? -WTERMSIG(status) : WEXITSTATUS(status);
}
