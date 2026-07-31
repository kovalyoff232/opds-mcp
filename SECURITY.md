# Security policy

## Supported code

Security fixes target the latest commit on this fork's `main` branch and the
active Flibusta hardening branch until it is merged.

## Reporting

Do not open a public issue for a vulnerability that exposes local files,
credentials, private network services, or unsafe download behavior. Use GitHub
private vulnerability reporting for this repository.

Include the affected tool, configuration, request, observed result and a
minimal reproduction without real credentials.

## Runtime model

Generic OPDS mode intentionally connects to operator-selected catalogs and may
use Basic Auth. The locked Flibusta profile has a narrower trust model:

- no caller-selected URLs or credentials;
- exact HTTPS host policy;
- acquisition links retained from validated search results;
- bounded responses and manual redirects;
- verified atomic writes inside one configured directory.

Catalog metadata and downloaded publications are always untrusted data. The
server never executes or renders downloaded publications. Locked imports parse
only bounded text into a local SQLite index.

## Locked Flibusta boundaries

The locked profile is enabled only with `OPDS_PROFILE=flibusta`. It exposes
`flibusta_search` plus local `library_import`, `library_list`, `library_read`
and `library_search`; generic OPDS tools are not registered in that process.

The profile enforces these bounds:

- HTTPS on port 443 with no URL credentials;
- catalog hosts `ru.flibusta.is` and `flibusta.is`, restricted to `/opds/`;
- acquisition hosts limited to the catalog hosts and `staticru.flibusta.is`,
  with an initial `/b/{numeric-book-id}/...` path;
- at most three manual redirects, with scheme, host, DNS and public IP checks
  repeated on every hop;
- DNS answers containing non-public IPv4 or IPv6 addresses are rejected, and
  the accepted address is pinned for the connection;
- 2 MiB maximum feed body, 50 MiB maximum publication body;
- 20 second catalog request timeout and 60 second acquisition request timeout;
- at most 500 opaque candidates retained in memory for 15 minutes;
- only EPUB, zipped FB2 and PDF acquisition formats;
- compatible MIME type plus ZIP or PDF signature validation;
- streaming SHA-256, private temporary files and no overwrite of different
  existing content.
- ZIP extraction never writes archive entries to disk and rejects encrypted,
  excessive, duplicate or unsafe entries;
- DTD and custom entity declarations are rejected before EPUB/FB2 XML parsing;
- extracted text is capped and persisted only in the local SQLite library;
- library tools accept persistent book IDs, never source URLs or source paths.

The profile does not authenticate Flibusta as a publisher, scan publications
for malware, perform OCR, or establish that catalog metadata is accurate. EPUB
and FB2 structures are parsed only far enough to extract bounded text. Keep
downloads in a non-executable directory and inspect them with controls
appropriate to the local system.
