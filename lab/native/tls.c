#include <netinet/in.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <unistd.h>

static SSL_CTX *context;
static SSL *connection;
static int listener = -1, peer = -1;

int lab_tls_listen(const char *cert, const char *key) {
    struct sockaddr_in addr = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
    socklen_t len = sizeof addr;
    context = SSL_CTX_new(TLS_server_method());
    listener = socket(AF_INET, SOCK_STREAM, 0);
    if (!context || listener < 0 ||
        SSL_CTX_use_certificate_file(context, cert, SSL_FILETYPE_PEM) != 1 ||
        SSL_CTX_use_PrivateKey_file(context, key, SSL_FILETYPE_PEM) != 1 ||
        bind(listener, (struct sockaddr *)&addr, len) || listen(listener, 2) ||
        getsockname(listener, (struct sockaddr *)&addr, &len)) return -1;
    return ntohs(addr.sin_port);
}

int lab_tls_fd(void) { return listener; }

int lab_tls_no_tickets(void) { return SSL_CTX_set_num_tickets(context, 0); }

int lab_tls_accept(void) {
    peer = accept(listener, NULL, NULL);
    connection = SSL_new(context);
    if (peer < 0 || !connection || !SSL_set_fd(connection, peer)) return -1;
    return SSL_accept(connection) == 1;
}

static int peer_alert;

static void record_alert(const SSL *ssl, int where, int value) {
    (void)ssl;
    if (where == SSL_CB_READ_ALERT) peer_alert = value;
}

int lab_tls_unknown_ca(void) {
    peer_alert = 0;
    SSL_CTX_set_info_callback(context, record_alert);
    return lab_tls_accept() == 0 && peer_alert == ((SSL3_AL_FATAL << 8) | SSL_AD_UNKNOWN_CA);
}

int lab_tls_peer_close(void) {
    unsigned char byte;
    ERR_clear_error();
    int n = SSL_read(connection, &byte, 1);
    if (n > 0) return 0;
    int error = SSL_get_error(connection, n);
    if (error == SSL_ERROR_ZERO_RETURN) return 1;
#ifdef SSL_R_UNEXPECTED_EOF_WHILE_READING
    // OpenSSL 3 reports a TCP close without close_notify as an SSL error.
    unsigned long reason = ERR_peek_last_error();
    return error == SSL_ERROR_SSL && ERR_GET_LIB(reason) == ERR_LIB_SSL &&
           ERR_GET_REASON(reason) == SSL_R_UNEXPECTED_EOF_WHILE_READING;
#else
    return 0;
#endif
}

int lab_tls_read(unsigned char *data, size_t len) {
    return SSL_read(connection, data, (int)len);
}

int lab_tls_write(const char *data, size_t len) {
    return SSL_write(connection, data, (int)len);
}

void lab_tls_close(int stop) {
    if (connection) {
        SSL_free(connection);
        connection = NULL;
        close(peer);
    }
    if (stop) {
        close(listener);
        listener = -1;
        SSL_CTX_free(context);
        context = NULL;
    }
}
