#define _GNU_SOURCE
#include <fcntl.h>
#include <grp.h>
#include <signal.h>
#include <stdint.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <unistd.h>

struct child { int32_t pid, input, output, error; };

int32_t pair_terminal_spawn(struct child *child, const char *root, size_t len,
                            const char *args, size_t size, int32_t *sockets, size_t count) {
    char *argv[8] = {"/broski"}, *env[] = {NULL};
    if (!len || root[len-1] || !size || args[size-1] || count > 2) return -1;
    for (size_t i = 1; size; i++) {
        if (i >= 7) return -1;
        argv[i] = (char *)args;
        size_t n = strlen(args) + 1;
        args += n;
        size -= n;
    }
    if (argv[1] && !strcmp(argv[1], "reply-sink")) argv[0] = "/reply-sink";
    int chosen = argv[1] && !strcmp(argv[1], "chosen");
    if (chosen) argv[0] = "/broski-chosen";
    int in[2], out[2], err[2];
    if (pipe2(in, O_CLOEXEC) || pipe2(out, O_CLOEXEC) || pipe2(err, O_CLOEXEC) ||
        (count == 2 && socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sockets))) return -1;
    if (count == 1) {
        char block[4096];
        memset(block, 'x', sizeof block);
        if (fcntl(out[1], F_SETPIPE_SZ, 4096) != 4096 ||
            write(out[1], block, sizeof block) != sizeof block) return -1;
        sockets[0] = fcntl(out[1], F_DUPFD_CLOEXEC, 5);
        if (sockets[0] < 0) return -1;
        count = 0;
    }
    pid_t pid = fork();
    if (!pid) {
        if (dup2(in[0], 0) < 0 || dup2(out[1], 1) < 0 || dup2(err[1], 2) < 0 ||
            (count && (dup2(sockets[0], 3) < 0 || dup2(sockets[1], 4) < 0)) ||
            close_range(count ? 5 : 3, ~0U, 0) || chroot(root) || chdir(chosen ? "/tmp" : "/other") ||
            setgroups(0, NULL) || setgid(65534) || setuid(65534) ||
            prctl(PR_SET_PDEATHSIG, SIGKILL)) _exit(126);
        char *offline[] = {"HOME=/tmp", "TMPDIR=/tmp", "PATH=/tmp/bin", NULL};
        execve(argv[0], argv, chosen ? offline : env);
        _exit(127);
    }
    close(in[0]);
    close(out[1]);
    close(err[1]);
    if (pid < 0) return -1;
    *child = (struct child){pid, in[1], out[0], err[0]};
    return 0;
}
