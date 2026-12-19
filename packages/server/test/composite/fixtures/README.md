# The joined signature's fixtures

Every value is base64.

- **`rfc10073.json`** is the test vector `id-MLDSA87-ECDSA-P384-SHA512` of
  [RFC 10073](https://www.rfc-editor.org/rfc/rfc10073.txt), Appendix E, as it is printed there. `signature` is its `s`, made with
  no context, and `signatureWithContext` its `sWithContext`, made with `context`.
- **`two-places.json`** is a pair whose halves were made apart, and signed apart. The ML-DSA-87 half was made in a Mac's Secure
  Enclave and signed there with CryptoKit, and the P-384 half was made and signed with OpenSSL. `prepared` is the one file both
  signed. Neither private half was kept.
