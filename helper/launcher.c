#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#if !defined(__x86_64__) || defined(__ILP32__)
#error "The installed pair requires Linux x86-64"
#endif

// Linux 6.13 x86-64 syscall numbers, absent from Ubuntu 24.04 build headers.
#ifndef SYS_setxattrat
#define SYS_setxattrat 463
#define SYS_getxattrat 464
#define SYS_listxattrat 465
#define SYS_removexattrat 466
#endif

static int allow(int rules, const char *path, uint64_t access, int flags) {
    int fd = open(path, O_PATH | O_CLOEXEC | O_NOFOLLOW | flags);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) || (flags != O_DIRECTORY && !S_ISREG(st.st_mode))) {
        close(fd);
        return -1;
    }
    struct landlock_path_beneath_attr rule = { .parent_fd = fd, .allowed_access = access };
    int result = syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(fd);
    return result;
}

static int confine(void) {
    if (syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 3) return -1;
    const char *loader = "/lib64/ld-linux-x86-64.so.2";
    char target[PATH_MAX];
    if (!realpath(loader, target) ||
        (strcmp(target, loader) && strcmp(target, "/usr/lib64/ld-linux-x86-64.so.2") &&
         strcmp(target, "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2") &&
         strcmp(target, "/usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2"))) return -1;
    const uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE;
    const uint64_t run = read | LANDLOCK_ACCESS_FS_EXECUTE;
    const uint64_t state = read | LANDLOCK_ACCESS_FS_READ_DIR | LANDLOCK_ACCESS_FS_WRITE_FILE |
        LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
        LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_REFER;
    struct landlock_ruleset_attr policy = {
        .handled_access_fs = state | LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
            LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
            LANDLOCK_ACCESS_FS_MAKE_SYM
    };
    int rules = syscall(SYS_landlock_create_ruleset, &policy, sizeof(policy), 0);
    if (rules < 0 ||
        allow(rules, "/state", state, O_DIRECTORY) ||
        allow(rules, "/broski-helper", run, 0) ||
        allow(rules, target, run, 0) ||
        allow(rules, "/lib/x86_64-linux-gnu/libc.so.6", read, 0) ||
        allow(rules, "/lib/x86_64-linux-gnu/libm.so.6", read, 0) ||
        allow(rules, "/lib/x86_64-linux-gnu/libpthread.so.0", read, 0) ||
        allow(rules, "/lib/x86_64-linux-gnu/libdl.so.2", read, 0) ||
        allow(rules, "/etc/passwd", read, 0) ||
        syscall(SYS_landlock_restrict_self, rules, 0)) return -1;
    return close(rules);
}

// Landlock ABI 3 leaves path-based metadata changes outside the filesystem rules.
#define DENY(name) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##name, 0, 1), \
                   BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
static int protect_metadata(void) {
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, __X32_SYSCALL_BIT, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        DENY(chmod), DENY(fchmodat), DENY(fchmodat2),
        DENY(chown), DENY(lchown), DENY(fchownat),
        DENY(utime), DENY(utimes), DENY(futimesat), DENY(utimensat),
        DENY(getxattr), DENY(lgetxattr), DENY(setxattr), DENY(lsetxattr),
        DENY(listxattr), DENY(llistxattr), DENY(removexattr), DENY(lremovexattr),
        DENY(setxattrat), DENY(getxattrat), DENY(listxattrat), DENY(removexattrat),
        DENY(link), DENY(linkat), DENY(io_uring_setup),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
    };
    struct sock_fprog program = { .len = sizeof(filter) / sizeof(filter[0]), .filter = filter };
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

int main(int argc, char **argv) {
    if ((argc != 4 && argc != 5) || strcmp(argv[1], "/state") || strcmp(argv[3], "--supervised") ||
        (argc == 5 && (strlen(argv[4]) < 2 || !strchr("012", argv[4][0]) || !strchr("01", argv[4][1]) ||
            strlen(argv[4]) != 2u + 64u * ((argv[4][0] != '0') + (argv[4][1] != '0')) ||
            strspn(argv[4]+2, "0123456789abcdef") != strlen(argv[4]+2))) ||
        getuid() == 0 || getuid() != geteuid() || close_range(3, ~0U, 0)) return 125;
    for (int fd = 0; fd < 3; ++fd) {
        struct stat st;
        if (fstat(fd, &st) || !S_ISFIFO(st.st_mode)) return 125;
    }
    // procfs may recreate the interface file with a different inode across exec.
    if (open("/proc/net/dev", O_RDONLY | O_NOFOLLOW) != 3 ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || confine() || protect_metadata() || chdir("/state")) return 125;
    argv[0] = "/broski-helper";
    execve(argv[0], argv, (char *[]){ NULL });
    return 126;
}
