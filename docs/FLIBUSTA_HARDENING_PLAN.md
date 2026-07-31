# Flibusta profile hardening plan

Status: locally verified; remote cross-platform CI pending

## Outcome

The fork keeps the generic OPDS tools intact and adds an opt-in locked Flibusta
profile for callers that need predictable search and acquisition without
arbitrary URLs, credentials, or output paths.

```text
OPDS_PROFILE=flibusta
-> flibusta_search plus library_import/list/read/search are exposed
-> catalog origins and redirect hosts are fixed by policy
-> import accepts candidateId + advertised format, never a URL or source path
-> bytes are streamed into a temporary file
-> size, MIME, signature and SHA-256 are checked
-> the final file is published without overwriting an existing file
```

Generic mode remains the default for upstream compatibility. Its existing four
tools remain available when `OPDS_PROFILE` is unset or equals `generic`.

## Deep module

`FlibustaCatalog` is the product seam. MCP handlers know only two operations:

```ts
search(input): Promise<FlibustaSearchResult>
download(input): Promise<FlibustaDownloadResult>
```

The implementation hides title/author traversal, Atom parsing, pagination,
candidate retention, acquisition-link selection, redirect policy, content
validation and filesystem finalization.

## Search contract

Input:

- `title`: optional, 2-300 characters;
- `author`: optional, 2-200 characters;
- at least one is required;
- `limit`: 1-20, default 10;
- `maxPages`: 1-2, default 1.

Algorithms:

1. Title only: `/opds/search?searchType=books&searchTerm=...`, then bounded
   `rel=next` traversal.
2. Author only: search `searchType=authors`, retain at most three author
   matches, follow only advertised `/opds/author/{id}` links, then collect
   bounded book entries.
3. Title and author: title search first, filter normalized author names. If no
   match remains, run the bounded author flow and filter its books by title.

Discovery precedence:

1. Known relative `/opds/search` route for the locked profile.
2. Relative links advertised by the current HTTPS feed.
3. Never follow an absolute HTTP template from `opds-opensearch.xml`.

The result returns `candidateId`, catalog book id, title, authors, language,
date, bounded annotation and supported formats. Raw acquisition URLs are not
returned.

## Candidate lifecycle

- random opaque ids;
- 15 minute sliding-free TTL;
- maximum 500 candidates;
- eviction by earliest expiry;
- each candidate retains only acquisition links observed in a validated feed;
- restart or expiry returns `CANDIDATE_EXPIRED` and requires another search.

## Supported acquisition formats

v0.1 supports formats with deterministic validation:

| Format | Advertised media type | Stored suffix | Validation |
| --- | --- | --- | --- |
| EPUB | `application/epub+zip` | `.epub` | ZIP local-file signature |
| FB2 | `application/fb2+zip` | `.fb2.zip` | ZIP local-file signature |
| PDF | `application/pdf` | `.pdf` | `%PDF-` prefix |

Other acquisition links remain catalog metadata in generic mode but are not
issued as Flibusta candidates.

## Network invariants

- HTTPS and port 443 only;
- no URL credentials;
- exact hosts: `ru.flibusta.is`, `flibusta.is`, `staticru.flibusta.is`;
- initial acquisition path must match `/b/{digits}/...`;
- maximum three manual redirects;
- every hop repeats scheme, host, DNS and IP checks;
- DNS lookup rejects non-public IPv4/IPv6 and is pinned for the connection;
- feed cap 2 MiB, book cap 50 MiB;
- catalog request timeout 20 seconds, acquisition request timeout 60 seconds;
- cached feed responses.

## Filesystem invariants

- root comes only from `OPDS_DOWNLOAD_DIR` or the server default;
- tool input may suggest a basename but never a path;
- upstream filename is display metadata only;
- unique `.part` file, bounded streaming and SHA-256 during the write;
- invalid or cancelled downloads remove the partial file;
- finalization never overwrites a different file;
- same content returns `already_present`;
- containment and collision behavior is part of the pending cross-platform
  verification gate.

## MCP compatibility

The branch targets the official TypeScript SDK v2:

- Node >=20.18.1;
- `@modelcontextprotocol/server@2.0.0`;
- Zod v4 input and output schemas;
- `serveStdio(factory)` for modern MCP 2026 and legacy MCP 2025;
- structured content plus text fallback;
- tool execution errors use stable codes.

Streamable HTTP, resources and prompts are not part of this change.

## Implementation state

Implemented in the branch:

- generic and locked profile selection;
- locked title/author search with bounded traversal;
- opaque, expiring candidate retention;
- candidate-based EPUB, FB2.ZIP and PDF acquisition;
- allowlisted HTTPS networking, manual redirects, public-address checks and
  DNS pinning;
- bounded feed parsing and bounded streaming downloads;
- MIME/signature validation, SHA-256 and no-clobber publication;
- hostile network, content, XML, candidate and filesystem test cases;
- SDK v2 schemas and dual-era stdio entrypoint;
- persistent SQLite library with transactional chapter and FTS indexing;
- bounded EPUB, FB2.ZIP and PDF text extraction;
- local list, chapter reading and full-text search tools;
- fork-specific README and security policy.

Verified locally on Node 22, with a clean packed bootstrap on Node 20.18.1:

- typecheck and production build;
- 74 tests, including modern and 2025-era stdio child processes;
- coverage run at 82.13% statements and 86.31% lines;
- full and production-only audits with zero vulnerabilities;
- packed-tarball install smoke for both generic and locked tool surfaces;
- live Flibusta EPUB import, chapter extraction and SQLite FTS search.

Still pending before release can be declared complete:

- confirm Linux, macOS and Windows behavior in the branch CI matrix;
- commit and push the fork branch.

## Definition of done

- existing generic tests remain green;
- locked profile exposes only catalog search and local-library tools;
- no locked-profile tool accepts URL, credentials, or output directory;
- hostile XML, redirect, candidate and filesystem cases fail closed;
- no high or critical production dependency advisories;
- typecheck, build, unit tests, coverage and package smoke pass;
- fork branch is pushed with upstream attribution and AGPL-3.0 preserved.

The checklist above is the release gate, not a statement that the checks have
already passed.
