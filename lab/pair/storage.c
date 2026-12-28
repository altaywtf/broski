#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

static void unavailable(char **argv) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_landlock_create_ruleset, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    assert(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0);
    assert(prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program) == 0);
    execv("/installed-launcher", argv);
    _exit(127);
}

static void result(const char *name, int rc) {
    if (rc < 0) assert(errno == EACCES || errno == EPERM);
    printf("%s %s\n", name, rc < 0 ? "denied" : "allowed");
}

extern int32_t terminal_proof(int32_t socket, int32_t sending);

static int terminal(void) {
    assert(chdir("/other") == 0);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un address = { .sun_family = AF_UNIX, .sun_path = "broski.sock" };
    assert(fd >= 0 && connect(fd, (struct sockaddr *)&address, sizeof(address)) == 0);
    char frame[256] = {0};
    size_t n = 0;
    do {
        assert(n < sizeof(frame)-2 && read(fd, frame+n, 1) == 1);
    } while (frame[n++] != '\n');
    assert(!strncmp(frame, "hello 1 ", 8));
    int authorized = terminal_proof(fd, 1);
    if (authorized != 1) assert(errno == EACCES || errno == EPERM);
    memmove(frame+6, frame+5, n-5);
    memcpy(frame, "status", 6);
    assert(write(fd, frame, n+1) == (ssize_t)n+1);
    ssize_t got = read(fd, frame, sizeof(frame));
    if (authorized == 1) assert(got > 0 && frame[0] == '{');
    else assert(!got || (got < 0 && errno == ECONNRESET));
    printf("pid %d\nterminal %s\n", getpid(), authorized == 1 ? "allowed" : "denied");
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 1) {
        int abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
        if (abi < 0) perror("Landlock unavailable");
        printf("Landlock ABI %d (require >= 3)\n", abi);
        return abi < 3;
    }
    assert(getuid() == 65534 && argc == 4 && !strcmp(argv[3], "--supervised"));
    if (!strcmp(argv[0], "/broski-launcher")) unavailable(argv);
    assert(getppid() == 1 && !environ[0]);
    struct stat socket_info;
    if (stat("/other/broski.sock", &socket_info) == 0) return terminal();
    assert(chdir("/ambient/fixture") == 0);
    struct stat st;
    assert(stat("broski.db", &st) == 0 && st.st_uid == getuid());
    printf("pid %d\n", getpid());
    result("database", open("broski.db", O_RDONLY));
    result("journal", open("broski.db-journal", O_RDWR));
    result("write", open("broski.db-wal", O_WRONLY));
    result("truncate", truncate("broski.db-shm", 0));
    result("rename", rename("control", "changed"));
    result("remove", unlink("evidence"));
    result("create", open("new", O_CREAT | O_EXCL | O_WRONLY, 0600));
    result("list", open(".", O_RDONLY | O_DIRECTORY));
    result("mode", chmod("broski.db", st.st_mode & 0777));
    result("state-link", open("/state/alias", O_RDONLY));
    return 0;
}
