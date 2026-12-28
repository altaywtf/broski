#include "sqlite/sqlite3.h"
#include <stdint.h>
#include <string.h>

static sqlite3 *db;

int32_t up_open(void) {
    return sqlite3_libversion_number() == 3055000 &&
        sqlite3_open("events.db", &db) == SQLITE_OK &&
        sqlite3_busy_timeout(db, 50) == SQLITE_OK;
}

int32_t up_close(void) {
    return sqlite3_close(db);
}

int32_t up_step(const char *sql, size_t len, int32_t scalar, unsigned char *out, size_t cap) {
    sqlite3_stmt *stmt = NULL;
    int rc = sqlite3_prepare_v2(db, sql, (int)len, &stmt, NULL);
    if (rc != SQLITE_OK) return -sqlite3_extended_errcode(db);
    if (!stmt) return -SQLITE_MISUSE;
    int result = 0;
    while ((rc = sqlite3_step(stmt)) == SQLITE_ROW) {
        if (!scalar) continue;
        const unsigned char *value = sqlite3_column_text(stmt, 0);
        int n = sqlite3_column_bytes(stmt, 0);
        if (result || sqlite3_column_count(stmt) != 1 || !value || !n || (size_t)n > cap) {
            sqlite3_finalize(stmt);
            return -SQLITE_MISMATCH;
        }
        memcpy(out, value, n);
        result = n;
    }
    if (rc != SQLITE_DONE) result = -sqlite3_extended_errcode(db);
    else if (scalar && !result) result = -SQLITE_MISMATCH;
    sqlite3_finalize(stmt);
    return result;
}
