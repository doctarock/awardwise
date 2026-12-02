# Test-only TLS certificate

`localhost.crt` / `localhost.key` are a **self-signed certificate and private key
generated for the test suite only** (CN=localhost, SAN localhost and 127.0.0.1,
P-256). They let `tests/unit/smtp.test.js` exercise STARTTLS and implicit TLS
against the in-process SMTP server in `tests/helpers/smtp-server.js`, with
certificate verification switched on (the client trusts this certificate as
its CA).

They protect nothing and must never be used outside the tests. Regenerate with:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout localhost.key -out localhost.crt -days 36500 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
```
