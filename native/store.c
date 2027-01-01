#define _POSIX_C_SOURCE 200809L
#define _XOPEN_SOURCE 700
#define _DARWIN_C_SOURCE
#include "sqlite/sqlite3.h"
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <unistd.h>
#include <limits.h>
#include <stdlib.h>
#include <time.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

int32_t broski_binary(unsigned char *out, size_t cap) {
    char path[PATH_MAX], resolved[PATH_MAX];
#ifdef __APPLE__
    uint32_t size = sizeof(path);
    if (_NSGetExecutablePath(path, &size)) return -1;
#else
    ssize_t len = readlink("/proc/self/exe", path, sizeof(path));
    if (len <= 0 || (size_t)len == sizeof(path)) return -1;
    path[len] = 0;
#endif
    if (!realpath(path, resolved) || strlen(resolved) > cap) return -1;
    memcpy(out, resolved, strlen(resolved));
    return (int32_t)strlen(resolved);
}

int32_t store_enter(const char *path, size_t len, int32_t create) {
    char dir[PATH_MAX];
    if (!len || len >= sizeof(dir) || path[0] != '/' || memchr(path, 0, len)) return 0;
    memcpy(dir, path, len);
    dir[len] = 0;
    if (create && mkdir(dir, 0700) && errno != EEXIST) return 0;
    int fd = open(dir, O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    int ok = fchdir(fd) == 0;
    close(fd);
    return ok;
}

typedef struct {
    uint64_t id;
    int32_t phase;
    int32_t revoked;
} Snapshot;

static sqlite3 *db;
static int writer = -1;
static int mutation = -1;
static uint64_t lock_deadline;

#define LOCK_WAIT_MS 500u

static int monotonic_ms(uint64_t *out) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    *out = (uint64_t)ts.tv_sec * 1000u + (uint64_t)ts.tv_nsec / 1000000u;
    return 1;
}

// Wait briefly for a contended lock. The monotonic deadline is shared by
// both locks in one CLI call and must stay well under the plugin's 1.5 second
// limit, so a write is not killed after waiting. EINTR is retried
// and real errors return -1, distinct from busy (0).
static int lock_wait(int fd, int wait) {
    unsigned delay = 5;
    for (;;) {
        if (flock(fd, LOCK_EX | LOCK_NB) == 0) return 1;
        int err = errno;
        if (err != EINTR && err != EWOULDBLOCK && err != EAGAIN) return -1;
        if (!wait && err != EINTR) return 0;
        uint64_t now;
        if (!monotonic_ms(&now)) return -1;
        if (!lock_deadline) lock_deadline = now + LOCK_WAIT_MS;
        if (now >= lock_deadline) return err == EINTR ? -1 : 0;
        if (err == EINTR) continue;
        uint64_t left = lock_deadline - now;
        unsigned ms = delay < left ? delay : (unsigned)left;
        if (!ms) ms = 1;
        struct timespec req = { .tv_sec = 0, .tv_nsec = (long)ms * 1000000L };
        struct timespec rem;
        while (nanosleep(&req, &rem) != 0) {
            if (errno != EINTR) break;
            req = rem;
        }
        if (delay < 50) delay = delay * 2 > 50 ? 50 : delay * 2;
    }
}

static int directory_lock(void) {
    int fd = open(".", O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    if (fd < 0) return -1;
    int locked = lock_wait(fd, 1);
    if (locked != 1) {
        close(fd);
        return locked;
    }
    mutation = fd;
    return 1;
}

int32_t store_exclusive(int32_t wait) {
    umask(0077);
    int fd;
    do {
        fd = open("broski.writer", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0600);
    } while (fd < 0 && errno == EINTR);
    if (fd < 0) return -1;
    int locked = lock_wait(fd, wait);
    if (locked != 1) {
        close(fd);
        return locked;
    }
    writer = fd;
    return 1;
}

// Returns the size, -1 for a failure, or -2 minus the size when `out` is too small for it.
int32_t store_read(const char *sql, size_t len, int64_t key, int64_t after, unsigned char *out, size_t cap) {
    sqlite3_stmt *s = NULL;
    int n = -1;
    if (sqlite3_prepare_v2(db, sql, (int)len, &s, NULL) == SQLITE_OK && s
        && sqlite3_bind_int64(s, 1, key) == SQLITE_OK && sqlite3_bind_int64(s, 2, after) == SQLITE_OK
        && sqlite3_step(s) == SQLITE_ROW) {
        const unsigned char *text = sqlite3_column_text(s, 0);
        int size = sqlite3_column_bytes(s, 0);
        if (text && (size_t)size <= cap) {
            memcpy(out, text, size);
            if (sqlite3_step(s) == SQLITE_DONE) n = size;
        } else if (text && size <= INT32_MAX - 2) {
            n = -2 - size;
        }
    }
    return sqlite3_finalize(s) == SQLITE_OK ? n : -1;
}

int64_t store_step(const char *sql, size_t len, const char *binding, size_t n,
                   const char *payload, size_t bytes) {
    sqlite3_stmt *s = NULL;
    int64_t result = -1;
    int prepared = sqlite3_prepare_v2(db, sql, (int)len, &s, NULL);
    if (prepared == SQLITE_BUSY) return -2;
    if (prepared == SQLITE_OK && s) {
        if (writer >= 0 && mutation < 0 && !sqlite3_stmt_readonly(s)) {
            int locked = directory_lock();
            if (locked != 1) {
                sqlite3_finalize(s);
                return locked == 0 ? -2 : -1;
            }
        }
        int count = sqlite3_bind_parameter_count(s);
        if ((!count || sqlite3_bind_text64(s, 1, binding, n, SQLITE_STATIC, SQLITE_UTF8) == SQLITE_OK)
            && (count < 2 || sqlite3_bind_text64(s, 2, payload, bytes, SQLITE_STATIC, SQLITE_UTF8) == SQLITE_OK)) {
            int rc = sqlite3_step(s);
            if (rc == SQLITE_DONE) result = 0;
            if (rc == SQLITE_ROW && sqlite3_column_type(s, 0) == SQLITE_INTEGER) {
                result = sqlite3_column_int64(s, 0);
                if (sqlite3_step(s) != SQLITE_DONE) result = -1;
            }
        }
    }
    int rc = sqlite3_finalize(s);
    if (mutation >= 0 && sqlite3_get_autocommit(db)) {
        close(mutation);
        mutation = -1;
    }
    if (rc == SQLITE_BUSY) return -2;
    return rc == SQLITE_OK ? result : -1;
}

int32_t store_reader(void) {
    struct stat info;
    if (lstat("broski.db", &info) != 0 || !S_ISREG(info.st_mode) || !info.st_size) return 0;
    return sqlite3_libversion_number() == SQLITE_VERSION_NUMBER && sqlite3_threadsafe() == 1
        && sqlite3_open_v2("broski.db", &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOFOLLOW, NULL) == SQLITE_OK
        && sqlite3_busy_timeout(db, 500) == SQLITE_OK;
}

static int exec(const char *sql) {
    return sqlite3_exec(db, sql, NULL, NULL, NULL) == SQLITE_OK;
}

static int check(const char *sql, const char *expected) {
    sqlite3_stmt *s = NULL;
    int ok = sqlite3_prepare_v2(db, sql, -1, &s, NULL) == SQLITE_OK
        && sqlite3_step(s) == SQLITE_ROW && sqlite3_column_text(s, 0)
        && !strcmp((const char *)sqlite3_column_text(s, 0), expected)
        && sqlite3_step(s) == SQLITE_DONE;
    return sqlite3_finalize(s) == SQLITE_OK && ok;
}

void store_close(void) {
    sqlite3_close(db);
    if (mutation >= 0) close(mutation);
    mutation = -1;
    db = NULL;
    if (writer >= 0) close(writer);
    writer = -1;
}

static int finish(int ok) {
    if (ok && exec("COMMIT")) return 1;
    if (!sqlite3_get_autocommit(db)) exec("ROLLBACK");
    return 0;
}

int32_t store_open(Snapshot *out, unsigned char *body, size_t cap, int32_t busy_ms) {
    const char *path = "broski.db";
    struct stat info;
    int create = lstat(path, &info) != 0;
    if (create && errno != ENOENT) return -1;
    if (!create && (!S_ISREG(info.st_mode) || info.st_size == 0)) return -1;
    int flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_NOFOLLOW;
    if (create) flags |= SQLITE_OPEN_CREATE;
    if (sqlite3_libversion_number() != SQLITE_VERSION_NUMBER || sqlite3_threadsafe() != 1
        || sqlite3_open_v2(path, &db, flags, NULL) != SQLITE_OK
        || (busy_ms && sqlite3_busy_timeout(db, busy_ms) != SQLITE_OK)
        || !check("PRAGMA journal_mode=WAL", "wal")
        || !exec("PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;")
        || !check("PRAGMA synchronous", "2") || !check("PRAGMA foreign_keys", "1")
#ifdef __APPLE__
        || !exec("PRAGMA fullfsync=ON") || !check("PRAGMA fullfsync", "1")
#endif
        || !exec(create ? "BEGIN IMMEDIATE" : "BEGIN")) return -1;

    // Earlier companion binaries require these tables even on a fresh store.
    if (create &&
        !exec("CREATE TABLE receipt(slot INTEGER PRIMARY KEY CHECK(slot=1), id INTEGER NOT NULL) STRICT;"
              "CREATE TABLE work(slot INTEGER PRIMARY KEY CHECK(slot=1), id INTEGER NOT NULL,"
              " phase INTEGER NOT NULL, revoked INTEGER NOT NULL, body TEXT NOT NULL) STRICT;"
              "INSERT INTO receipt VALUES(1,0); INSERT INTO work VALUES(1,0,0,0,'');"
              "CREATE VIRTUAL TABLE search USING fts5(body);"
              "INSERT INTO search(rowid,body) VALUES(1,'');")) {
        finish(0);
        return -1;
    }

    sqlite3_stmt *s = NULL;
    int n = -1;
    if (sqlite3_prepare_v2(db,
            "SELECT id,phase,revoked,work.body FROM work JOIN receipt USING(slot,id)"
            " JOIN search ON search.rowid=slot AND search.body=work.body"
            " WHERE slot=1 AND id>=0 AND phase BETWEEN 0 AND 2 AND revoked IN (0,1)",
            -1, &s, NULL) == SQLITE_OK && sqlite3_step(s) == SQLITE_ROW) {
        out->id = (uint64_t)sqlite3_column_int64(s, 0);
        out->phase = sqlite3_column_int(s, 1);
        out->revoked = sqlite3_column_int(s, 2);
        const unsigned char *text = sqlite3_column_text(s, 3);
        int len = sqlite3_column_bytes(s, 3);
        if (text && (size_t)len <= cap) {
            memcpy(body, text, len);
            if (sqlite3_step(s) == SQLITE_DONE) n = len;
        }
    }
    return finish(sqlite3_finalize(s) == SQLITE_OK && n >= 0) ? n : -1;
}
