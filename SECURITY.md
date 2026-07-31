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
server does not execute, render, unpack, or index downloaded publications.

## Locked Flibusta boundaries

The locked profile is enabled only with `OPDS_PROFILE=flibusta`. It exposes
`flibusta_search` and `flibusta_download`; generic OPDS tools are not registered
in that process.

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

The profile does not authenticate Flibusta as a publisher, scan publications
for malware, verify EPUB/FB2 archive internals, or establish that catalog
metadata is accurate. Keep downloads in a non-executable directory and inspect
them with the reader or security controls appropriate to the local system.
