#include <sqlite3.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

int64_t pair_open(const char *path, size_t len, int32_t flags) {
    sqlite3 *db = NULL;
    char *name = sqlite3_mprintf("%.*s", (int)len, path);
    int rc = sqlite3_open_v2(name, &db, flags, NULL);
    sqlite3_free(name);
    if (rc != SQLITE_OK || sqlite3_busy_timeout(db, 5000) != SQLITE_OK) {
        sqlite3_close(db);
        return 0;
    }
    return (intptr_t)db;
}

int32_t pair_close(int64_t handle) {
    return sqlite3_close((sqlite3 *)(intptr_t)handle);
}

int32_t pair_backup(int64_t dst, int64_t src) {
    sqlite3_backup *b = sqlite3_backup_init((sqlite3 *)(intptr_t)dst, "main", (sqlite3 *)(intptr_t)src, "main");
    if (!b) return -1;
    int rc = sqlite3_backup_step(b, -1);
    return sqlite3_backup_finish(b) == SQLITE_OK && rc == SQLITE_DONE ? 0 : -1;
}

static int count(void *data) {
    ++*(int64_t *)data;
    return 0;
}

int32_t pair_query(int64_t handle, const char *sql, size_t len, const char *a, size_t na,
                   const char *b, size_t nb, char *out, size_t cap, int64_t *steps) {
    sqlite3 *db = (sqlite3 *)(intptr_t)handle;
    sqlite3_stmt *s = NULL;
    int n = -3;
    if (sqlite3_prepare_v2(db, sql, (int)len, &s, NULL) != SQLITE_OK || !s) goto end;
    int params = sqlite3_bind_parameter_count(s);
    if (params > 2 ||
        (params && sqlite3_bind_text64(s, 1, a ? a : "", na, SQLITE_STATIC, SQLITE_UTF8) != SQLITE_OK) ||
        (params > 1 && sqlite3_bind_text64(s, 2, b ? b : "", nb, SQLITE_STATIC, SQLITE_UTF8) != SQLITE_OK)) goto end;
    if (*steps == 0) sqlite3_progress_handler(db, 1, count, steps);
    int rc = sqlite3_step(s);
    if (rc == SQLITE_DONE) n = -1;
    else if (rc == SQLITE_ROW && sqlite3_column_count(s) == 1) {
        if (sqlite3_column_type(s, 0) == SQLITE_NULL) n = -2;
        else {
            const unsigned char *text = sqlite3_column_text(s, 0);
            int size = sqlite3_column_bytes(s, 0);
            if (text && (size_t)size <= cap) {
                memcpy(out, text, size);
                n = size;
            }
        }
        if (sqlite3_step(s) != SQLITE_DONE) n = -3;
    }
end:
    sqlite3_progress_handler(db, 0, NULL, NULL);
    if (sqlite3_finalize(s) != SQLITE_OK) n = -3;
    if (n == -3) fprintf(stderr, "SQL: %.*s: %s\n", (int)len, sql, sqlite3_errmsg(db));
    return n;
}
