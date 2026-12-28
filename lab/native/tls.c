#include <netinet/in.h>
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
