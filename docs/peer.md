#define _GNU_SOURCE
#include <stdint.h>
#ifdef __linux__
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

// Landlock protects reads of the instance record, not connections to a pathname socket.
int32_t terminal_proof(int32_t socket, int32_t sending) {
    char byte = '!';
    struct iovec data = { &byte, 1 };
    union { struct cmsghdr align; char bytes[CMSG_SPACE(sizeof(int))]; } control = {0};
    struct msghdr msg = { .msg_iov = &data, .msg_iovlen = 1,
                          .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes) };
    if (sending) {
        int fd = open("broski.local", O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
        if (fd < 0) return -1;
        struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
        c->cmsg_level = SOL_SOCKET;
        c->cmsg_type = SCM_RIGHTS;
        c->cmsg_len = CMSG_LEN(sizeof(int));
        memcpy(CMSG_DATA(c), &fd, sizeof(fd));
        int ok = sendmsg(socket, &msg, MSG_DONTWAIT | MSG_NOSIGNAL) == 1;
        close(fd);
        return ok ? 1 : -1;
    }
    ssize_t n = recvmsg(socket, &msg, MSG_DONTWAIT | MSG_CMSG_CLOEXEC);
    if (n < 0) return errno == EAGAIN || errno == EINTR ? 0 : -1;
    int count = 0, valid = 0;
    for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
        if (c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) continue;
        for (size_t i = 0; i + sizeof(int) <= c->cmsg_len - CMSG_LEN(0); i += sizeof(int)) {
            int fd;
            memcpy(&fd, CMSG_DATA(c) + i, sizeof(fd));
            int flags = fcntl(fd, F_GETFL);
            struct stat got, expected;
            ++count;
            valid = flags >= 0 && !(flags & (O_PATH | O_ACCMODE)) && !fstat(fd, &got)
                && S_ISREG(got.st_mode) && !lstat("broski.local", &expected)
                && got.st_dev == expected.st_dev && got.st_ino == expected.st_ino;
            close(fd);
        }
    }
    return n == 1 && byte == '!' && !(msg.msg_flags & MSG_CTRUNC) && count == 1 && valid ? 1 : -1;
}
#else
int32_t terminal_proof(int32_t socket, int32_t sending) {
    (void)socket;
    (void)sending;
    return -1;
}
#endif
