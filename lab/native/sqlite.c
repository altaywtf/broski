
#include "sqlite/sqlite3.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

static sqlite3 *handles[32];

static void require(int rc, sqlite3 *db) {
    if (rc == SQLITE_OK) return;
    fprintf(stderr, "SQLite: %s\n", db ? sqlite3_errmsg(db) : sqlite3_errstr(rc));
    exit(1);
}

int lab_open(const char *path, size_t len, int readonly) {
    int i = 0;
    while (i < 32 && handles[i]) i++;
    if (i == 32) abort();
    char *name = strndup(path, len);
    int flags = readonly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    int rc = sqlite3_open_v2(name, &handles[i], flags | SQLITE_OPEN_URI, NULL);
    free(name);
    require(rc, handles[i]);
    require(sqlite3_busy_timeout(handles[i], 5000), handles[i]);
    return i;
}

void lab_close_db(int i) {
    require(sqlite3_close(handles[i]), NULL);
    handles[i] = NULL;
}

int lab_exec(int i, const char *sql, size_t len) {
    char *s = strndup(sql, len);
    int rc = sqlite3_exec(handles[i], s, NULL, NULL, NULL);
    free(s);
    return rc ? sqlite3_extended_errcode(handles[i]) : 0;
}

uintptr_t lab_prepare(int i, const char *sql, size_t len) {
    sqlite3_stmt *s = NULL;
    require(sqlite3_prepare_v2(handles[i], sql, (int)len, &s, NULL), handles[i]);
    if (!s) abort();
    return (uintptr_t)s;
}

void lab_column(uintptr_t stmt, int i, void *out, size_t size) {
    if (size) memcpy(out, sqlite3_column_text((sqlite3_stmt *)stmt, i), size);
}
